import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { home, osUser } from "../core/env.ts";
import type { Block, Message, Source, SourceFile, SourceReadOptions } from "../core/types.ts";
import { activeFiles } from "./activity.ts";
import { listedFiles } from "./files.ts";
import {
  isRecord,
  jsonlLines,
  modelOf,
  parseJson,
  parseJsonRecord,
  scalarText,
} from "./parsing.ts";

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
  const match = filename.match(/rollout-[\dT-]+-(.+)\.jsonl?(?:\.zst)?$/);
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

function parsedTimestamp(
  entry: Readonly<Record<string, unknown>>,
  fallback: number,
): ParsedTimestamp {
  const text = scalarText(entry.timestamp);
  const native = text ? new Date(text).getTime() : Number.NaN;
  return Number.isFinite(native) ? { timestamp: native, native } : { timestamp: fallback };
}

function sessionIdFromPath(path: string): string {
  return extractSessionId(path.split("/").pop() || "");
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

class MirrorTracker {
  private eventKeys = new Map<string, number>();
  private responseKeys = new Map<string, number>();
  private timestamp: number | undefined;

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
    const key = `${nativeTimestamp}\0${text}`;
    if (this.consumeResponse(key)) return true;
    this.rememberEvent(key);
    return false;
  }

  response(nativeTimestamp: number | undefined, text: string): boolean {
    if (nativeTimestamp === undefined) return false;
    this.start(nativeTimestamp);
    const key = `${nativeTimestamp}\0${text}`;
    if (this.consumeEvent(key)) return true;
    this.rememberResponse(key);
    return false;
  }
}

class JsonlNormalizer {
  private cwd: string | undefined;
  /** Whatever the latest `turn_context` said. */
  private model: Pick<Message, "model"> = {};
  private mirrors = new MirrorTracker();
  private source: string;
  private sessionId: string;
  private mtime: number;
  private userName: string;

  constructor(source: string, sessionId: string, mtime: number, userName: string) {
    this.source = source;
    this.sessionId = sessionId;
    this.mtime = mtime;
    this.userName = userName;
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

  normalize(entry: Readonly<Record<string, unknown>>): Message | undefined {
    if (entry.type === "session_meta") {
      if (isRecord(entry.payload)) this.cwd = scalarText(entry.payload.cwd) || this.cwd;
      return undefined;
    }
    if (entry.type === "turn_context") {
      if (isRecord(entry.payload)) this.model = modelOf("assistant", { id: entry.payload.model });
      return undefined;
    }
    if (!isRecord(entry.payload)) return undefined;
    if (entry.type === "event_msg") return this.eventMessage(entry, entry.payload);
    if (entry.type === "response_item") return this.responseMessage(entry, entry.payload);
    return undefined;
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
 * The dated tree plus the flat folder Codex hides archived threads in.
 *
 * @param sessionsDir - Directory override.
 * @returns {readonly string[]} Directories to walk.
 */
function sessionDirs(sessionsDir?: string): readonly string[] {
  if (sessionsDir !== undefined) return [sessionsDir];
  return [join(home(), ".codex/sessions"), join(home(), ".codex/archived_sessions")];
}

export class CodexSource implements Source {
  name = "codex";
  private sessionsDirs: readonly string[];
  private userName: string;

  constructor(sessionsDir?: string) {
    this.sessionsDirs = sessionDirs(sessionsDir);
    this.userName = osUser();
  }

  available(): boolean {
    return this.sessionsDirs.some((dir) => existsSync(dir));
  }

  private *readJsonSession(file: SessionFile, options?: SourceReadOptions): Generator<Message> {
    const rollout = legacyRollout(file, options?.sessionId);
    if (!rollout) return;
    const { session, items } = rollout;
    for (const [index, item] of items.entries()) {
      if (!isRecord(item)) continue;
      const message = this.jsonItemMessage(item, session, session.timestamp + index);
      options?.onRecord?.({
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

  private async *readJsonlSession(
    file: SessionFile,
    onRecord?: RecordHook,
  ): AsyncGenerator<Message> {
    const sessionId = sessionIdFromPath(file.path);
    const normalizer = new JsonlNormalizer(this.name, sessionId, file.mtime, this.userName);
    for await (const line of jsonlLines(file.path)) {
      const entry = parseJsonRecord(line);
      if (!entry) continue;
      const message = normalizer.normalize(entry);
      onRecord?.({
        source: this.name,
        sessionId,
        file: file.path,
        raw: entry,
        ...(message && { message }),
      });
      if (message) yield message;
    }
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

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    for (const file of await this.rollouts(options)) {
      if (file.format === "json") yield* this.readJsonSession(file, options);
      else yield* this.readJsonlSession(file, options?.onRecord);
    }
  }
}
