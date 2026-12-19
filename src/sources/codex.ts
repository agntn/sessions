import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { home, osUser } from "../core/env.ts";
import type {
  Block,
  Message,
  Source,
  SourceFile,
  SourceFileRead,
  SourceReadOptions,
  SourceResumeOptions,
} from "../core/types.ts";
import { activeFiles } from "./activity.ts";
import { listedFiles, fileName } from "./files.ts";
import {
  isRecord,
  jsonlLines,
  modelOf,
  parseJson,
  parseJsonRecord,
  scalarText,
  tokenCount,
  usageOf,
} from "./parsing.ts";
import { type LineState, resumeItems, resumeLines } from "./resume.ts";
import { RecordHold, ReplyHold } from "./usage.ts";

interface SessionFile {
  readonly path: string;
  readonly mtime: number;
  readonly format: "jsonl" | "json";
}

type RecordHook = SourceReadOptions["onRecord"];

interface ParsedPayload {
  readonly role: "user" | "assistant" | "tool";
  readonly blocks: Block[];
}

interface ParsedTimestamp {
  readonly timestamp: number;
  readonly native?: number;
}

function extractSessionId(filename: string): string {
  const match = filename.match(
    /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl?(?:\.zst)?$/,
  );
  return match?.[1] ?? filename.replace(/\.jsonl?(?:\.zst)?$/, "");
}

/**
 * Codex zstd compresses cold rollouts and keeps the plain file when it reopens one.
 *
 * @param path - Directory entry to check.
 * @returns {boolean} Whether the entry is a rollout to read.
 */
function isRollout(path: string): boolean {
  if (path.endsWith(".jsonl")) return true;
  return path.endsWith(".jsonl.zst") && !existsSync(path.slice(0, -".zst".length));
}

/**
 * A JSONL rollout is named after its session, so an exact filter skips the
 * others unopened; a legacy JSON rollout carries its id inside and is settled
 * by `readJsonSession`.
 *
 * @param dir - Directory to walk recursively.
 * @param sessionId - Exact session filter.
 * @yields {Pick<SessionFile, "path" | "format">} Rollout files that can hold the session.
 */
function* walkSessions(
  dir: string,
  sessionId?: string,
): Generator<Pick<SessionFile, "path" | "format">> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walkSessions(path, sessionId);
    else if (isRollout(path)) {
      if (!sessionId || extractSessionId(entry.name) === sessionId) yield { path, format: "jsonl" };
    } else if (entry.name.endsWith(".json")) yield { path, format: "json" };
  }
}

function textBlocks(content: unknown): Block[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((value) => {
    if (!isRecord(value)) return [];
    if (value.type !== "input_text" && value.type !== "output_text") return [];
    const text = scalarText(value.text);
    return text ? [{ type: "text" as const, text }] : [];
  });
}

function thinkingBlocks(entries: unknown): Block[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((value) => {
    if (!isRecord(value)) return [];
    const text = scalarText(value.text);
    return text ? [{ type: "thinking" as const, text }] : [];
  });
}

/**
 * Reads a reasoning item's summary entries, then the raw text some models add.
 *
 * @param payload - Native `reasoning` response item.
 * @returns {ParsedPayload | undefined} Thinking blocks, or `undefined` when only encrypted content is left.
 */
function reasoningPayload(payload: Readonly<Record<string, unknown>>): ParsedPayload | undefined {
  const blocks = [...thinkingBlocks(payload.summary), ...thinkingBlocks(payload.content)];
  if (blocks.length === 0) return undefined;
  return { role: "assistant", blocks };
}

function messagePayload(payload: Readonly<Record<string, unknown>>): ParsedPayload | undefined {
  const nativeRole = scalarText(payload.role) ?? "";
  if (nativeRole === "developer") return undefined;
  const blocks = textBlocks(payload.content);
  if (blocks.length === 0) return undefined;
  return { role: nativeRole === "assistant" ? "assistant" : "user", blocks };
}

function toolCallPayload(
  payload: Readonly<Record<string, unknown>>,
  input: unknown,
): ParsedPayload {
  return {
    role: "assistant",
    blocks: [
      {
        type: "tool_call",
        toolName: scalarText(payload.name) ?? "",
        toolCallId: scalarText(payload.call_id) ?? "",
        toolInput: scalarText(input) ?? "",
      },
    ],
  };
}

function toolOutputText(output: unknown): string {
  const scalar = scalarText(output);
  if (scalar !== undefined) return scalar;
  return textBlocks(output)
    .map((block) => block.text ?? "")
    .filter(Boolean)
    .join("\n");
}

function toolOutputPayload(payload: Readonly<Record<string, unknown>>): ParsedPayload | undefined {
  const output = toolOutputText(payload.output);
  if (!output) return undefined;
  return {
    role: "tool",
    blocks: [
      {
        type: "tool_result",
        toolCallId: scalarText(payload.call_id) ?? "",
        text: output,
      },
    ],
  };
}

function parsePayload(payload: Readonly<Record<string, unknown>>): ParsedPayload | undefined {
  switch (payload.type) {
    case "message":
      return messagePayload(payload);
    case "reasoning":
      return reasoningPayload(payload);
    case "function_call":
      return toolCallPayload(payload, payload.arguments);
    case "custom_tool_call":
      return toolCallPayload(payload, payload.input);
    case "function_call_output":
    case "custom_tool_call_output":
      return toolOutputPayload(payload);
    default:
      return undefined;
  }
}

function userRecord(entry: Readonly<Record<string, unknown>>): boolean {
  const { payload } = entry;
  if (!isRecord(payload)) return false;
  if (entry.type === "event_msg") return payload.type === "user_message";
  return (
    entry.type === "response_item" &&
    payload.type === "message" &&
    payload.role !== "assistant" &&
    payload.role !== "developer"
  );
}

function parsedTimestamp(
  entry: Readonly<Record<string, unknown>>,
  fallback: number,
): ParsedTimestamp {
  const text = scalarText(entry.timestamp);
  const native = text ? new Date(text).getTime() : Number.NaN;
  return Number.isFinite(native) ? { timestamp: native, native } : { timestamp: fallback };
}

function sessionIdFromPath(path: string): string {
  return extractSessionId(fileName(path));
}

/** Chunk size for a header peek, so a foreign rollout costs one small read. */
const PEEK_BYTES = 4096;

/**
 * The directory a rollout's first record names, read without the rest of the file.
 * @param path - JSONL rollout, plain or zstd.
 * @returns {Promise<string | undefined>} `session_meta.cwd`, or nothing when it can't tell.
 */
async function headerDirectory(path: string): Promise<string | undefined> {
  try {
    for await (const line of jsonlLines(path, PEEK_BYTES)) {
      const entry = parseJsonRecord(line);
      if (entry?.type !== "session_meta" || !isRecord(entry.payload)) return undefined;
      return scalarText(entry.payload.cwd) || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Keeps whole sessions that may have run under `cwd`. No header directory rules nothing out.
 * @param files - Rollouts in read order.
 * @param cwd - Absolute directory filter.
 * @returns {Promise<SessionFile[]>} The rollouts to read, in read order.
 */
async function filesInDirectory(
  files: readonly SessionFile[],
  cwd: string,
): Promise<SessionFile[]> {
  const prefix = directoryPrefix(cwd);
  const kept = new Set<string>();
  for (const file of files) {
    const header = file.format === "jsonl" ? await headerDirectory(file.path) : undefined;
    if (header === undefined || inDirectory(header, prefix)) kept.add(sessionIdFromPath(file.path));
  }
  return files.filter((file) => kept.has(sessionIdFromPath(file.path)));
}

/**
 * A short key for one turn, so a saved position doesn't carry its text.
 * @param timestamp - Native timestamp.
 * @param text - Turn text.
 * @returns {string} The key.
 */
function mirrorKey(timestamp: number, text: string): string {
  return createHash("sha256").update(`${timestamp}\0${text}`).digest("base64url");
}

/** What a resumed read needs of {@link MirrorTracker}. */
interface MirrorState {
  readonly events: [string, number][];
  readonly responses: [string, number][];
  readonly timestamp?: number;
}

/**
 * Count entries from a saved state.
 * @param value - Untrusted saved entries.
 * @returns {Map<string, number>} The counts it holds.
 */
function savedCounts(value: unknown): Map<string, number> {
  if (!Array.isArray(value)) return new Map();
  return new Map(
    value.flatMap((entry) =>
      Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number"
        ? [[entry[0], entry[1]] as const]
        : [],
    ),
  );
}

class MirrorTracker {
  private eventKeys: Map<string, number>;
  private responseKeys: Map<string, number>;
  private timestamp: number | undefined;

  constructor(state?: unknown) {
    const saved = isRecord(state) ? state : {};
    this.eventKeys = savedCounts(saved.events);
    this.responseKeys = savedCounts(saved.responses);
    this.timestamp = typeof saved.timestamp === "number" ? saved.timestamp : undefined;
  }

  save(): MirrorState {
    return {
      events: [...this.eventKeys],
      responses: [...this.responseKeys],
      ...(this.timestamp === undefined ? {} : { timestamp: this.timestamp }),
    };
  }

  private start(timestamp: number): void {
    if (timestamp === this.timestamp) return;
    this.eventKeys.clear();
    this.responseKeys.clear();
    this.timestamp = timestamp;
  }

  private consumeEvent(key: string): boolean {
    const count = this.eventKeys.get(key);
    if (!count) return false;
    if (count === 1) this.eventKeys.delete(key);
    else this.eventKeys.set(key, count - 1);
    return true;
  }

  private consumeResponse(key: string): boolean {
    const count = this.responseKeys.get(key);
    if (!count) return false;
    if (count === 1) this.responseKeys.delete(key);
    else this.responseKeys.set(key, count - 1);
    return true;
  }

  private rememberEvent(key: string): void {
    this.eventKeys.set(key, (this.eventKeys.get(key) ?? 0) + 1);
  }

  private rememberResponse(key: string): void {
    this.responseKeys.set(key, (this.responseKeys.get(key) ?? 0) + 1);
  }

  event(nativeTimestamp: number | undefined, text: string): boolean {
    if (nativeTimestamp === undefined) return false;
    this.start(nativeTimestamp);
    const key = mirrorKey(nativeTimestamp, text);
    if (this.consumeResponse(key)) return true;
    this.rememberEvent(key);
    return false;
  }

  response(nativeTimestamp: number | undefined, text: string): boolean {
    if (nativeTimestamp === undefined) return false;
    this.start(nativeTimestamp);
    const key = mirrorKey(nativeTimestamp, text);
    if (this.consumeEvent(key)) return true;
    this.rememberResponse(key);
    return false;
  }
}

/**
 * A copy an earlier read saved.
 * @param value - Saved state.
 * @returns {Copy | undefined} The copy, if one was still playing back.
 */
function savedCopy(value: unknown): Copy | undefined {
  if (!isRecord(value)) return undefined;
  const { until, since } = value;
  if (typeof until === "number") return typeof since === "number" ? { until, since } : { until };
  return typeof since === "number" ? { since } : undefined;
}

/**
 * A request's `TokenUsage`. Codex counts cache reads and writes inside `input_tokens`,
 * so they come out of `input` here.
 * @param usage - Native `TokenUsage`.
 * @returns {Pick<Message, "usage">} `usage`, or nothing.
 */
function codexUsage(usage: unknown): Pick<Message, "usage"> {
  if (!isRecord(usage)) return {};
  const { cached_input_tokens: read, cache_write_input_tokens: write } = usage;
  const input = tokenCount(usage.input_tokens);
  const cached = (tokenCount(read) ?? 0) + (tokenCount(write) ?? 0);
  return usageOf("assistant", {
    input: input === undefined ? undefined : Math.max(0, input - cached),
    output: usage.output_tokens,
    cacheRead: read,
    cacheWrite: write,
    reasoning: usage.reasoning_output_tokens,
  });
}

/** What one rollout record gives: the message it makes, and the ones it lets out. */
interface Normalized {
  readonly message?: Message;
  readonly out: readonly Message[];
}

const NOTHING: Normalized = { out: [] };

/** The rollout a {@link JsonlNormalizer} reads, and where an earlier read left it. */
interface NormalizerRollout {
  readonly sessionId: string;
  readonly mtime: number;
  readonly userName: string;
  readonly state?: unknown;
}

/**
 * The parent's history a forked or spawned rollout starts with, which Codex copies in and stamps
 * with the fork's time.
 */
interface Copy {
  /** The first ordinal the rollout wrote itself, when Codex records it. */
  readonly until?: number;
  /** When the rollout began, in milliseconds: its own first turn starts no earlier. */
  readonly since?: number;
}

/**
 * The copy a rollout's first `session_meta` announces, if it is a fork or a spawned subagent.
 * @param payload - The first `session_meta` payload.
 * @param written - The record's own timestamp, for a payload without one.
 * @returns {Copy | undefined} Where the copy ends.
 */
function copyOf(payload: Readonly<Record<string, unknown>>, written: unknown): Copy | undefined {
  const forked = typeof payload.forked_from_id === "string" && payload.forked_from_id !== "";
  const spawned = isRecord(payload.source) && payload.source.subagent !== undefined;
  if (!forked && !spawned) return undefined;
  const until = payload.subagent_history_start_ordinal;
  const since = Date.parse(String(payload.timestamp ?? written));
  if (typeof until === "number") return Number.isFinite(since) ? { until, since } : { until };
  return Number.isFinite(since) ? { since } : undefined;
}

/**
 * When a turn started, in milliseconds. `started_at` counts whole seconds, so a copied parent
 * turn begun earlier in the fork's second would tie with it; Codex's `turn_id` is a UUIDv7, whose
 * first 48 bits carry the same moment in milliseconds. Without one the tie stays: a strict
 * comparison would drop a child turn begun in the fork's second instead.
 * @param payload - A `task_started` payload.
 * @returns {{ at: number; exact: boolean } | undefined} The start, and whether it has milliseconds.
 */
function turnStart(
  payload: Readonly<Record<string, unknown>>,
): { at: number; exact: boolean } | undefined {
  const id = typeof payload.turn_id === "string" ? payload.turn_id : "";
  const uuidv7 = /^([\da-f]{8})-([\da-f]{4})-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.exec(id);
  if (uuidv7) return { at: Number.parseInt(uuidv7[1]! + uuidv7[2]!, 16), exact: true };
  if (typeof payload.started_at !== "number") return undefined;
  return { at: payload.started_at * 1000, exact: false };
}

/**
 * Whether a record is the rollout's own, which ends the copy.
 * @param entry - Native record.
 * @param copy - The copy being read.
 * @returns {boolean} True from the first record the rollout wrote itself.
 */
function endsCopy(entry: Readonly<Record<string, unknown>>, copy: Readonly<Copy>): boolean {
  if (copy.until !== undefined && typeof entry.ordinal === "number") {
    return entry.ordinal >= copy.until;
  }
  const payload = isRecord(entry.payload) ? entry.payload : {};
  if (entry.type !== "event_msg" || payload.type !== "task_started") return false;
  // A turn that can't be dated ends the copy: replaying parent history beats hiding the child's.
  const start = turnStart(payload);
  if (!start || copy.since === undefined) return true;
  return start.exact ? start.at >= copy.since : start.at >= Math.floor(copy.since / 1000) * 1000;
}

class JsonlNormalizer {
  private cwd: string | undefined;
  /** Whether the rollout's first `session_meta` has been read. */
  private opened: boolean;
  /** Set while the parent's copied history plays back. */
  private copy: Copy | undefined;
  /** Whatever the latest `turn_context` said. */
  private model: Pick<Message, "model"> = {};
  /** Replies wait here for the count Codex writes after them. */
  private hold = new ReplyHold<Message>();
  /** Which record counted last: newer Codex writes a request twice, a `token_count` second. */
  private lastCount: string | undefined;
  /** The running total the last `token_count` showed; one that didn't move repeats it. */
  private total: number | undefined;
  private mirrors: MirrorTracker;
  private source: string;
  private sessionId: string;
  private mtime: number;
  private userName: string;

  constructor(source: string, rollout: Readonly<NormalizerRollout>) {
    this.source = source;
    this.sessionId = rollout.sessionId;
    this.mtime = rollout.mtime;
    this.userName = rollout.userName;
    const saved = isRecord(rollout.state) ? rollout.state : {};
    this.cwd = scalarText(saved.cwd) || undefined;
    this.model = modelOf("assistant", { id: saved.model });
    this.mirrors = new MirrorTracker(saved.mirrors);
    // Only a `session_meta` sets `cwd`, so a position saved before `opened` existed is past it.
    this.opened = saved.opened === true || this.cwd !== undefined;
    this.copy = savedCopy(saved.copy);
    this.lastCount = scalarText(saved.lastCount);
    this.total = typeof saved.total === "number" ? saved.total : undefined;
  }

  /** @returns {Record<string, unknown>} Plain JSON a later read resumes from. */
  save(): Record<string, unknown> {
    return {
      ...(this.cwd ? { cwd: this.cwd } : {}),
      ...(this.model.model ? { model: this.model.model.id } : {}),
      mirrors: this.mirrors.save(),
      ...(this.opened ? { opened: true } : {}),
      ...(this.copy ? { copy: this.copy } : {}),
      ...(this.lastCount ? { lastCount: this.lastCount } : {}),
      ...(this.total === undefined ? {} : { total: this.total }),
    };
  }

  /**
   * Puts a request's count on the reply it belongs to.
   * @param entry - Native record.
   * @param payload - Its payload.
   * @returns {boolean} Whether the record was a count.
   */
  private counted(
    entry: Readonly<Record<string, unknown>>,
    payload: Readonly<Record<string, unknown>>,
  ): boolean {
    if (entry.type === "token_usage_record") {
      this.lastCount = "record";
      this.hold.count(codexUsage(payload.usage).usage);
      return true;
    }
    if (entry.type !== "event_msg" || payload.type !== "token_count") return false;
    if (isRecord(payload.info)) this.event(payload.info);
    return true;
  }

  /**
   * Counts a `token_count` event unless it only repeats the last count.
   * @param info - Its `info`.
   */
  private event(info: Readonly<Record<string, unknown>>): void {
    const running = isRecord(info.total_token_usage)
      ? info.total_token_usage.total_tokens
      : undefined;
    const total = typeof running === "number" ? running : undefined;
    const repeat = this.lastCount === "record" || (total !== undefined && total === this.total);
    this.lastCount = "event";
    this.total = total;
    if (!repeat) this.hold.count(codexUsage(info.last_token_usage).usage);
  }

  /** A fork's first ordinal still counts after a seek. */
  skip(): void {
    this.mirrors = new MirrorTracker();
    if (this.copy?.until === undefined) this.copy = undefined;
    this.model = {};
    this.lastCount = undefined;
    this.total = undefined;
  }

  /**
   * A skipped turn can finish a pair or start one.
   * @param line - A new line after the seek.
   * @returns {((past: string) => void) | undefined} A reader for missing pairs.
   */
  revisit(line: string): ((past: string) => void) | undefined {
    const next = parseJsonRecord(line);
    if (!next || !userRecord(next)) return undefined;
    const history = new JsonlNormalizer(this.source, {
      sessionId: this.sessionId,
      mtime: this.mtime,
      userName: this.userName,
    });
    this.mirrors = history.mirrors;
    return (past) => {
      const entry = parseJsonRecord(past);
      if (entry && (history.copy || entry.type === "session_meta" || userRecord(entry))) {
        history.normalize(entry);
      }
    };
  }

  /** @returns {boolean} Whether a reply still waits for its count. */
  holding(): boolean {
    return this.hold.holding;
  }

  /**
   * A resume that stops between a reply and its count hands the reply out bare,
   * and the count has nowhere to land on the next one.
   * @returns {Message[]} The replies still waiting, once the rollout runs out.
   */
  end(): Message[] {
    return this.hold.release();
  }

  private eventMessage(
    entry: Readonly<Record<string, unknown>>,
    payload: Readonly<Record<string, unknown>>,
  ): Message | undefined {
    if (payload.type !== "user_message") return undefined;
    const text = scalarText(payload.message) ?? "";
    if (!text) return undefined;
    const timestamp = parsedTimestamp(entry, this.mtime);
    if (this.mirrors.event(timestamp.native, text)) return undefined;
    return {
      source: this.source,
      sessionId: this.sessionId,
      role: "user",
      timestampSource: timestamp.native === undefined ? "file" : "message",
      timestamp: timestamp.timestamp,
      date: new Date(timestamp.timestamp).toISOString().split("T")[0],
      blocks: [{ type: "text", text }],
      context: this.cwd ? { cwd: this.cwd } : undefined,
      channel: { platform: "cli", name: "codex" },
      author: { platform: "cli", name: this.userName },
    };
  }

  private responseMessage(
    entry: Readonly<Record<string, unknown>>,
    payload: Readonly<Record<string, unknown>>,
  ): Message | undefined {
    const parsed = parsePayload(payload);
    if (!parsed) return undefined;
    const timestamp = parsedTimestamp(entry, this.mtime);
    if (parsed.role === "user") {
      const text = parsed.blocks.map((block) => block.text || "").join("\n");
      if (this.mirrors.response(timestamp.native, text)) return undefined;
    }
    return {
      source: this.source,
      sessionId: this.sessionId,
      role: parsed.role,
      timestampSource: timestamp.native === undefined ? "file" : "message",
      timestamp: timestamp.timestamp,
      date: new Date(timestamp.timestamp).toISOString().split("T")[0],
      blocks: parsed.blocks,
      context: this.cwd ? { cwd: this.cwd } : undefined,
      channel: { platform: "cli", name: "codex" },
      author:
        parsed.role === "user"
          ? { platform: "cli", name: this.userName }
          : { platform: "cli", name: "codex", isBot: true },
      ...(parsed.role === "assistant" ? this.model : {}),
    };
  }

  /**
   * Takes in the directory, model and copy a header record sets.
   * @param entry - Native record.
   * @param payload - Its payload.
   * @returns {boolean} Whether the record was a header.
   */
  private header(
    entry: Readonly<Record<string, unknown>>,
    payload: Readonly<Record<string, unknown>>,
  ): boolean {
    if (entry.type === "turn_context") {
      this.model = modelOf("assistant", { id: payload.model });
      return true;
    }
    if (entry.type !== "session_meta") return false;
    this.cwd = scalarText(payload.cwd) || this.cwd;
    if (!this.opened) this.copy = copyOf(payload, entry.timestamp);
    this.opened = true;
    return true;
  }

  normalize(entry: Readonly<Record<string, unknown>>): Normalized {
    if (this.copy && endsCopy(entry, this.copy)) this.copy = undefined;
    if (this.copy || !isRecord(entry.payload)) return NOTHING;
    const { payload } = entry;
    if (this.header(entry, payload) || this.counted(entry, payload)) return NOTHING;
    const message = this.message(entry, payload);
    return message ? { message, out: this.hold.take(message) } : NOTHING;
  }

  /**
   * The message a record makes, if it makes one.
   * @param entry - Native record.
   * @param payload - Its payload.
   * @returns {Message | undefined} The message.
   */
  private message(
    entry: Readonly<Record<string, unknown>>,
    payload: Readonly<Record<string, unknown>>,
  ): Message | undefined {
    if (entry.type === "event_msg") return this.eventMessage(entry, payload);
    return entry.type === "response_item" ? this.responseMessage(entry, payload) : undefined;
  }
}

interface JsonSessionInfo {
  readonly id: string;
  readonly timestamp: number;
  readonly timestampSource: "session" | "file";
}

function readJsonObject(path: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const data = parseJson(readFileSync(path, "utf-8"));
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A legacy JSON rollout's own id, or its file name when it has none.
 * @param data - Parsed rollout.
 * @param path - Rollout path.
 * @returns {string} The session id.
 */
function jsonSessionId(data: Readonly<Record<string, unknown>>, path: string): string {
  const session = isRecord(data.session) ? data.session : undefined;
  return scalarText(session?.id) || sessionIdFromPath(path);
}

function jsonSessionInfo(
  data: Readonly<Record<string, unknown>>,
  file: SessionFile,
): JsonSessionInfo {
  const session = isRecord(data.session) ? data.session : undefined;
  const id = jsonSessionId(data, file.path);
  const timestampText = scalarText(session?.timestamp);
  const nativeTimestamp = timestampText ? new Date(timestampText).getTime() : Number.NaN;
  const timestamp = Number.isFinite(nativeTimestamp) ? nativeTimestamp : file.mtime;
  return { id, timestamp, timestampSource: Number.isFinite(nativeTimestamp) ? "session" : "file" };
}

/**
 * A legacy JSON rollout's session and items, unless it holds none or another session.
 * @param file - Legacy JSON rollout.
 * @param sessionId - Exact session filter.
 * @returns {{ session: JsonSessionInfo; items: unknown[] } | undefined} What a read walks.
 */
function legacyRollout(
  file: Readonly<SessionFile>,
  sessionId?: string,
): { readonly session: JsonSessionInfo; readonly items: readonly unknown[] } | undefined {
  const data = readJsonObject(file.path);
  if (!data || !Array.isArray(data.items)) return undefined;
  const session = jsonSessionInfo(data, file);
  if (sessionId && session.id !== sessionId) return undefined;
  return { session, items: data.items };
}

/** A legacy rollout opens with a flat `session` object, which its first bytes usually hold. */
const LEGACY_SESSION = /^\s*\{\s*"session"\s*:\s*(\{[^{}]*\})/u;

/**
 * The first bytes of a file, or nothing when it won't open.
 * @param path - File to peek.
 * @returns {string} Up to `PEEK_BYTES` of text.
 */
function fileHead(path: string): string {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(PEEK_BYTES);
      return head.toString("utf8", 0, readSync(fd, head));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * A legacy rollout's id from its first bytes; only an odd layout costs a full parse.
 * @param path - Legacy JSON rollout.
 * @returns {string} The id `read()` gives its messages.
 */
function legacySessionId(path: string): string {
  const session = parseJsonRecord(LEGACY_SESSION.exec(fileHead(path))?.[1] ?? "");
  return jsonSessionId(session ? { session } : (readJsonObject(path) ?? {}), path);
}

/**
 * The dated tree plus the flat folder Codex hides archived threads in, both under `$CODEX_HOME`.
 *
 * @param sessionsDirs - Directory overrides.
 * @returns {readonly string[]} Directories to walk.
 */
function sessionDirs(sessionsDirs?: string | readonly string[]): readonly string[] {
  if (typeof sessionsDirs === "string") return [sessionsDirs];
  if (sessionsDirs?.length) return sessionsDirs;
  const codexHome = process.env.CODEX_HOME?.trim() || join(home(), ".codex");
  return [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
}

export class CodexSource implements Source {
  name = "codex";
  private sessionsDirs: readonly string[];
  private userName: string;

  constructor(sessionsDirs?: string | readonly string[]) {
    this.sessionsDirs = sessionDirs(sessionsDirs);
    this.userName = osUser();
  }

  available(): boolean {
    return this.sessionsDirs.some((dir) => existsSync(dir));
  }

  private *readJsonSession(file: SessionFile, options?: SourceReadOptions): Generator<Message> {
    const rollout = legacyRollout(file, options?.sessionId);
    if (rollout) yield* this.jsonMessages(file, { rollout, onRecord: options?.onRecord, start: 0 });
  }

  /**
   * Messages of a legacy rollout's items from `start` on.
   * @param file - Legacy JSON rollout.
   * @param options - Parsed rollout, record hook and first item.
   * @param options.rollout - Its session and items.
   * @param options.onRecord - Gets every native record.
   * @param options.start - Items already handed out.
   * @yields {Message} Each message.
   */
  private *jsonMessages(
    file: Readonly<SessionFile>,
    options: {
      readonly rollout: NonNullable<ReturnType<typeof legacyRollout>>;
      readonly onRecord?: RecordHook;
      readonly start: number;
    },
  ): Generator<Message> {
    const { session, items } = options.rollout;
    for (const [index, item] of items.entries()) {
      if (index < options.start || !isRecord(item)) continue;
      const message = this.jsonItemMessage(item, session, session.timestamp + index);
      options.onRecord?.({
        source: this.name,
        sessionId: session.id,
        file: file.path,
        raw: item,
        ...(message && { message }),
      });
      if (message) yield message;
    }
  }

  private jsonItemMessage(
    item: Readonly<Record<string, unknown>>,
    session: Readonly<JsonSessionInfo>,
    timestamp: number,
  ): Message | undefined {
    const parsed = parsePayload(item);
    if (!parsed) return undefined;
    return {
      source: this.name,
      sessionId: session.id,
      role: parsed.role,
      timestamp,
      timestampSource: session.timestampSource,
      date: new Date(timestamp).toISOString().split("T")[0],
      blocks: parsed.blocks,
      channel: { platform: "cli", name: "codex" },
      author:
        parsed.role === "user"
          ? { platform: "cli", name: this.userName }
          : { platform: "cli", name: "codex", isBot: true },
    };
  }

  /**
   * Turns a rollout's lines into messages.
   * @param file - JSONL rollout.
   * @param options - Record hook and the state an earlier read ended on.
   * @param options.onRecord - Gets every native record.
   * @param options.state - Saved normalizer state.
   * @returns {Required<LineState>} The parser.
   */
  private lines(
    file: Readonly<SessionFile>,
    { onRecord, state }: { readonly onRecord?: RecordHook; readonly state?: unknown },
  ): Required<LineState> {
    const sessionId = sessionIdFromPath(file.path);
    const normalizer = new JsonlNormalizer(this.name, {
      sessionId,
      mtime: file.mtime,
      userName: this.userName,
      state,
    });
    const records = new RecordHold(onRecord);
    const take = (line: string): readonly Message[] => {
      const entry = parseJsonRecord(line);
      if (!entry) return [];
      const { message, out } = normalizer.normalize(entry);
      records.push({
        source: this.name,
        sessionId,
        file: file.path,
        raw: entry,
        ...(message && { message }),
      });
      /** A reply that just started waiting keeps its own record back with it. */
      if (!normalizer.holding()) records.flush();
      else if (out.length > 0) records.flush(1);
      return out;
    };
    const end = (): readonly Message[] => {
      const out = normalizer.end();
      records.flush();
      return out;
    };
    return {
      take,
      end,
      skip: () => normalizer.skip(),
      revisit: (line) => normalizer.revisit(line),
      save: () => normalizer.save(),
    };
  }

  private async *readJsonlSession(
    file: SessionFile,
    onRecord?: RecordHook,
  ): AsyncGenerator<Message> {
    const lines = this.lines(file, { onRecord });
    for await (const line of jsonlLines(file.path)) yield* lines.take(line);
    yield* lines.end();
  }

  /**
   * A legacy JSON rollout is rewritten whole, so its position counts items.
   * @param file - Legacy JSON rollout.
   * @param options - Position and record hook.
   * @returns {SourceFileRead} The items past the position.
   */
  private resumeJson(
    file: Readonly<SessionFile>,
    options?: Readonly<SourceResumeOptions>,
  ): SourceFileRead {
    const rollout = legacyRollout(file);
    const { start, ...resume } = resumeItems(rollout?.items, options);
    const messages = rollout
      ? [...this.jsonMessages(file, { rollout, onRecord: options?.onRecord, start })]
      : [];
    return { messages, ...resume };
  }

  /**
   * Rollouts a read needs, oldest first.
   * @param options - Session, activity and directory filters.
   * @returns {Promise<SessionFile[]>} Files the filters can't rule out.
   */
  private async rollouts(options?: SourceReadOptions): Promise<SessionFile[]> {
    const files: SessionFile[] = [];
    for (const dir of this.sessionsDirs) {
      for (const file of walkSessions(dir, options?.sessionId || undefined)) {
        files.push({ ...file, mtime: statSync(file.path).mtimeMs });
      }
    }
    files.sort((left, right) => left.mtime - right.mtime);
    const active = activeFiles(files, (file) => sessionIdFromPath(file.path), options?.activeSince);
    return options?.cwd ? filesInDirectory(active, options.cwd) : active;
  }

  /**
   * A legacy JSON rollout keeps its id inside, so only those files get peeked.
   * @returns {Promise<SourceFile[]>} Rollouts from every directory, oldest write first.
   */
  files(): Promise<SourceFile[]> {
    const walked = this.sessionsDirs.flatMap((dir) => [...walkSessions(dir)]);
    const formats = new Map(walked.map((file) => [file.path, file.format]));
    const sessionOf = (path: string): string =>
      formats.get(path) === "json" ? legacySessionId(path) : sessionIdFromPath(path);
    return Promise.resolve(listedFiles([...formats.keys()], sessionOf));
  }

  /**
   * A legacy JSON rollout records no directory, so only JSONL ones answer.
   * @param path - Rollout from `files()`.
   * @returns {Promise<string | undefined>} `session_meta.cwd`.
   */
  directory(path: string): Promise<string | undefined> {
    return path.endsWith(".json") ? Promise.resolve(undefined) : headerDirectory(path);
  }

  /**
   * A zstd rollout decodes from the top every time, but hands out only what is new.
   * @param path - Rollout from `files()`.
   * @param options - Position and record hook.
   * @returns {Promise<SourceFileRead>} New messages and the next position.
   */
  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    const mtime = (await stat(path)).mtimeMs;
    if (path.endsWith(".json")) {
      return this.resumeJson({ path, mtime, format: "json" }, options);
    }
    const file = { path, mtime, format: "jsonl" } as const;
    return resumeLines(path, {
      revisitLegacy: true,
      position: options?.position,
      from: options?.from,
      onRecord: options?.onRecord,
      open: (state, onRecord) => this.lines(file, { onRecord, state }),
    });
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    for (const file of await this.rollouts(options)) {
      if (file.format === "json") yield* this.readJsonSession(file, options);
      else yield* this.readJsonlSession(file, options?.onRecord);
    }
  }
}
