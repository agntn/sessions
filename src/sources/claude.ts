import { existsSync, readdirSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { home, osUser } from "../core/env.ts";
import { SourcePathError } from "../core/errors.ts";
import { DEFAULT_OUTPUT_CHARS, MAX_OUTPUT_CHARS } from "../limits.ts";
import type {
  Block,
  Channel,
  Message,
  Participant,
  Source,
  SourceFile,
  SourceFileRead,
  SourceReadOptions,
  SourceResumeOptions,
  Usage,
} from "../core/types.ts";
import { activeFiles } from "./activity.ts";
import { listedFiles, fileName } from "./files.ts";
import { isRecord, jsonlLines, modelOf, parseJsonRecord, scalarText, usageOf } from "./parsing.ts";
import { type LineState, resumeLines, savedText } from "./resume.ts";

interface SessionFile {
  readonly path: string;
  readonly mtime: number;
}

type RecordHook = SourceReadOptions["onRecord"];

/** What a message takes from its transcript. `cwd` sits on each entry. */
interface Transcript {
  readonly sessionId: string;
  readonly mtime: number;
  readonly cwd?: string;
}

function textBlock(type: "text" | "thinking", value: unknown): Block[] {
  const text = scalarText(value);
  return text ? [{ type, text }] : [];
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => {
      if (!isRecord(item) || item.type !== "text") return [];
      const text = scalarText(item.text);
      return text ? [text] : [];
    })
    .join("\n");
}

function toolCallBlock(value: Readonly<Record<string, unknown>>): Block[] {
  return [
    {
      type: "tool_call",
      toolName: scalarText(value.name) ?? "",
      toolCallId: scalarText(value.id) ?? "",
      toolInput:
        typeof value.input === "string" ? value.input : (JSON.stringify(value.input) ?? ""),
    },
  ];
}

function toolResultBlock(value: Readonly<Record<string, unknown>>): Block[] {
  const isError = typeof value.is_error === "boolean" ? value.is_error : undefined;
  return [
    {
      type: "tool_result",
      toolCallId: scalarText(value.tool_use_id) ?? "",
      text: toolResultText(value.content),
      ...(isError === undefined ? {} : { isError }),
    },
  ];
}

function parseBlock(value: unknown): Block[] {
  if (!isRecord(value)) return [];
  switch (value.type) {
    case "text":
      return textBlock("text", value.text);
    case "thinking":
      return textBlock("thinking", value.thinking);
    case "tool_use":
      return toolCallBlock(value);
    case "tool_result":
      return toolResultBlock(value);
    default:
      return [];
  }
}

function parseBlocks(content: unknown): Block[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  return Array.isArray(content) ? content.flatMap(parseBlock) : [];
}

function sessionIdFromPath(path: string): string {
  return fileName(path).replace(".jsonl", "");
}

/** Read size for the `cwd` scan. */
const SCAN_BYTES = 1 << 20;
/** How far the first `cwd` may sit; the furthest in a real archive was 93 KB. */
const PEEK_BYTES = 1 << 18;
const CHUNK_BYTES = 1 << 14;
const CWD_KEY = Buffer.from('"cwd"');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
/** No real path is this long. */
const LITERAL_BYTES = 1 << 16;
/** {@link DirectoryScan.valueStart} ran out of bytes. */
const MORE = -1;
/** {@link DirectoryScan.valueStart} found no string after the key. */
const NO_STRING = -2;

/**
 * Whether a byte is JSON whitespace.
 * @param byte - Byte to check.
 * @returns {boolean} Space, tab, line feed or carriage return.
 */
function isBlank(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/** Every `"cwd"` string in a transcript. Message text escapes its quotes, so it can't match. */
class DirectoryScan {
  /** The read chunk `drain()` works through next. */
  chunk: Buffer = Buffer.alloc(0);
  readonly found = new Set<string>();
  /** A literal outgrew {@link LITERAL_BYTES}, so nothing is ruled out. */
  lost = false;
  private bytes: Buffer = Buffer.alloc(0);

  /** Scans `chunk`, carrying a cut field into the next one. */
  drain(): void {
    this.bytes = Buffer.concat([this.bytes, this.chunk]);
    let from = 0;
    for (
      let key = this.bytes.indexOf(CWD_KEY);
      key !== -1;
      key = this.bytes.indexOf(CWD_KEY, from)
    ) {
      const open = this.valueStart(key + CWD_KEY.length);
      const close = open < 0 ? open : this.closingQuote(open);
      if (close === MORE) {
        this.carry(key);
        return;
      }
      if (open >= 0) this.add(this.bytes.toString("utf8", open, close + 1));
      from = Math.max(close, key) + 1;
    }
    this.bytes = this.bytes.subarray(Math.max(from, this.bytes.length - CWD_KEY.length + 1));
  }

  /**
   * Keeps a field cut by the chunk end, unless it is too long to be a path.
   * @param key - Offset of its key.
   */
  private carry(key: number): void {
    this.lost ||= this.bytes.length - key > LITERAL_BYTES;
    this.bytes = this.lost ? Buffer.alloc(0) : this.bytes.subarray(key);
  }

  /**
   * The opening quote of the string after a key, past legal whitespace.
   * @param after - Offset just past the key.
   * @returns {number} The quote, {@link MORE} or {@link NO_STRING}.
   */
  private valueStart(after: number): number {
    let index = after;
    while (isBlank(this.bytes[index])) index += 1;
    if (index >= this.bytes.length) return MORE;
    if (this.bytes[index] !== COLON) return NO_STRING;
    index += 1;
    while (isBlank(this.bytes[index])) index += 1;
    if (index >= this.bytes.length) return MORE;
    return this.bytes[index] === QUOTE ? index : NO_STRING;
  }

  /**
   * Where the string literal opened at `open` closes.
   * @param open - Offset of its opening quote.
   * @returns {number} Its closing quote, or {@link MORE}.
   */
  private closingQuote(open: number): number {
    let index = open + 1;
    while (index < this.bytes.length && this.bytes[index] !== QUOTE) {
      index += this.bytes[index] === BACKSLASH ? 2 : 1;
    }
    return index < this.bytes.length ? index : MORE;
  }

  private add(literal: string): void {
    const cwd = parseJsonRecord(`{"cwd":${literal}}`)?.cwd;
    if (typeof cwd === "string" && cwd) this.found.add(cwd);
  }
}

/**
 * Every directory a transcript names, without parsing it.
 * @param path - Transcript path.
 * @param prefix - Result of {@link directoryPrefix}; a match stops early.
 * @returns {Promise<Set<string> | undefined>} The directories, or nothing when it can't tell.
 */
async function transcriptDirectories(
  path: string,
  prefix: string,
): Promise<Set<string> | undefined> {
  const scan = new DirectoryScan();
  try {
    const handle = await open(path);
    try {
      const chunk = Buffer.alloc(SCAN_BYTES);
      for (
        let read = await handle.read(chunk);
        read.bytesRead > 0;
        read = await handle.read(chunk)
      ) {
        scan.chunk = chunk.subarray(0, read.bytesRead);
        scan.drain();
        if (scan.lost || [...scan.found].some((cwd) => inDirectory(cwd, prefix))) break;
      }
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  return scan.lost ? undefined : scan.found;
}

/**
 * The top-level `cwd` of the first record that has one; tool input can nest its own.
 * @param path - Transcript path.
 * @returns {Promise<string | undefined>} That `cwd`, or nothing within {@link PEEK_BYTES}.
 */
async function firstDirectory(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path);
    try {
      const decoder = new StringDecoder("utf8");
      const chunk = Buffer.alloc(CHUNK_BYTES);
      let pending = "";
      for (let read = 0; read < PEEK_BYTES;) {
        const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, read);
        read += bytesRead;
        const text =
          pending + (bytesRead ? decoder.write(chunk.subarray(0, bytesRead)) : decoder.end());
        const lines = text.split("\n");
        pending = bytesRead ? (lines.pop() ?? "") : "";
        const cwd = lines.map((line) => scalarText(parseJsonRecord(line)?.cwd)).find(Boolean);
        if (cwd || !bytesRead) return cwd;
      }
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Keeps whole sessions that may have run under `cwd`. No directory rules nothing out.
 * @param files - Transcripts in read order.
 * @param cwd - Absolute directory filter.
 * @returns {Promise<SessionFile[]>} The transcripts to read, in read order.
 */
async function filesInDirectory(
  files: readonly SessionFile[],
  cwd: string,
): Promise<SessionFile[]> {
  const prefix = directoryPrefix(cwd);
  const kept = new Set<string>();
  for (const file of files) {
    const found = await transcriptDirectories(file.path, prefix);
    const near = !found?.size || [...found].some((directory) => inDirectory(directory, prefix));
    if (near) kept.add(sessionIdFromPath(file.path));
  }
  return files.filter((file) => kept.has(sessionIdFromPath(file.path)));
}

function* walkJsonl(dir: string, sessionId?: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkJsonl(full, sessionId);
    } else if (entry.name.endsWith(".jsonl")) {
      if (!sessionId || sessionIdFromPath(entry.name) === sessionId) yield full;
    }
  }
}

/**
 * A reply's model, minus the `<synthetic>` Claude Code stamps on records no model wrote.
 *
 * @param role - Normalized role of the message.
 * @param model - Native `message.model`.
 * @returns {Pick<Message, "model">} `model`, or nothing.
 */
function replyModel(role: Message["role"], model: unknown): Pick<Message, "model"> {
  return model === "<synthetic>" ? {} : modelOf(role, { id: model });
}

/**
 * A reply's `message.usage`. Claude's `input_tokens` already leave the cache out.
 * @param usage - Native `message.usage`.
 * @returns {Pick<Message, "usage">} `usage`, or nothing.
 */
function replyUsage(usage: unknown): Pick<Message, "usage"> {
  if (!isRecord(usage)) return {};
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return usageOf("assistant", {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    reasoning: details.thinking_tokens,
  });
}

/**
 * A reply line's usage, unless an earlier line of the same reply already counted it.
 * @param entry - Native line.
 * @param counted - Id of the reply counted last.
 * @returns {{ id?: string; usage: Usage } | undefined} The reply's id and usage, or nothing.
 */
function freshUsage(
  entry: Readonly<Record<string, unknown>>,
  counted: string | undefined,
): { readonly id?: string; readonly usage: Usage } | undefined {
  if (nativeRole(entry.type) !== "assistant" || !isRecord(entry.message)) return undefined;
  const id = scalarText(entry.message.id);
  const { usage } = replyUsage(entry.message.usage);
  return usage && (id === undefined || id !== counted) ? { id, usage } : undefined;
}

function nativeRole(type: unknown): Message["role"] | undefined {
  if (type === "assistant") return "assistant";
  if (type === "user" || type === "human") return "user";
  return undefined;
}

function defaultProjectsDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim();
  return join(override || join(home(), ".claude"), "projects");
}

function sessionFiles(directory: string, sessionId?: string): SessionFile[] {
  const files: SessionFile[] = [];
  for (const path of walkJsonl(directory, sessionId)) {
    files.push({ path, mtime: statSync(path).mtimeMs });
  }
  return files.sort((left, right) => left.mtime - right.mtime);
}

export interface SkillListingPosition {
  readonly listing: number;
  readonly offset: number;
}

export interface ClaudeSkillListing extends SkillListingPosition {
  readonly type: "skill_listing";
  readonly timestamp?: number;
  readonly content: string;
  readonly status: "complete" | "truncated";
  readonly next?: SkillListingPosition;
}

function checkListingBounds(listing: number, offset: number, maxChars: number): void {
  if (!Number.isSafeInteger(listing) || listing < 0 || !Number.isSafeInteger(offset) || offset < 0)
    throw new RangeError("listing and offset must be non-negative integers");
  if (!Number.isInteger(maxChars) || maxChars < 2 || maxChars > MAX_OUTPUT_CHARS)
    throw new RangeError(`maxChars must be between 2 and ${MAX_OUTPUT_CHARS}`);
}

function listingDirectory(sessionId: string, path?: string): string {
  if (!sessionId.trim()) throw new RangeError("Expected a Claude session ID");
  const directory = path?.trim() || defaultProjectsDir();
  const stats = statSync(directory, { throwIfNoEntry: false });
  if (stats && !stats.isDirectory()) throw new SourcePathError("claude", directory, "directory");
  return directory;
}

async function* recordedListings(directory: string, sessionId: string) {
  for (const file of sessionFiles(directory, sessionId)) {
    for await (const line of jsonlLines(file.path)) {
      const entry = parseJsonRecord(line);
      if (entry?.type !== "attachment" || !isRecord(entry.attachment)) continue;
      const { type, content } = entry.attachment;
      if (type !== "skill_listing" || typeof content !== "string") continue;
      yield { content, timestamp: entry.timestamp };
    }
  }
}

function listingPage(
  record: Readonly<{ content: string; timestamp: unknown }>,
  { listing, offset }: SkillListingPosition,
  maxChars: number,
): ClaudeSkillListing {
  const { content } = record;
  if (offset > content.length || splitsPair(content, offset))
    throw new RangeError("offset must point to a character boundary within the listing");
  const limit = offset + maxChars;
  const end = splitsPair(content, limit) ? limit - 1 : limit;
  const timestamp = Date.parse(scalarText(record.timestamp) ?? "");
  const truncated = end < content.length;
  return {
    type: "skill_listing",
    listing,
    offset,
    ...(Number.isFinite(timestamp) && { timestamp }),
    content: content.slice(offset, end),
    status: truncated ? "truncated" : "complete",
    ...(truncated && { next: { listing, offset: end } }),
  };
}

/**
 * Read one recorded catalog, not the skills installed today.
 *
 * @param sessionId - Exact Claude session ID.
 * @param options - Projects path, zero-based listing, UTF-16 offset and content budget.
 * @returns {Promise<ClaudeSkillListing | undefined>} One slice, or undefined if unrecorded.
 */
export async function readClaudeSkillListing(
  sessionId: string,
  options: Partial<SkillListingPosition> & {
    readonly path?: string;
    readonly maxChars?: number;
  } = {},
): Promise<ClaudeSkillListing | undefined> {
  const { listing = 0, offset = 0, maxChars = DEFAULT_OUTPUT_CHARS } = options;
  checkListingBounds(listing, offset, maxChars);
  const directory = listingDirectory(sessionId, options.path);
  let index = 0;
  let page: ClaudeSkillListing | undefined;
  for await (const record of recordedListings(directory, sessionId)) {
    if (index++ < listing) continue;
    if (page) return { ...page, next: { listing: listing + 1, offset: 0 } };
    page = listingPage(record, { listing, offset }, maxChars);
    if (page.next) return page;
  }
  return page;
}

function splitsPair(text: string, index: number): boolean {
  return (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

export class ClaudeSource implements Source {
  name = "claude";
  private projectsDir: string;
  private channel: Channel = { platform: "cli", name: "claude-code" };
  private user: Participant;

  constructor(projectsDir?: string) {
    this.projectsDir = projectsDir ?? defaultProjectsDir();
    this.user = { platform: "cli", name: osUser() };
  }

  available(): boolean {
    return existsSync(this.projectsDir);
  }

  private messageFromEntry(
    entry: Readonly<Record<string, unknown>>,
    transcript: Readonly<Transcript>,
  ): Message | undefined {
    const role = nativeRole(entry.type);
    if (!role || !isRecord(entry.message)) return undefined;
    const blocks = parseBlocks(entry.message.content);
    if (blocks.length === 0) return undefined;

    const parsed = scalarText(entry.timestamp);
    const nativeTimestamp = parsed ? new Date(parsed).getTime() : Number.NaN;
    const timestamp = Number.isFinite(nativeTimestamp) ? nativeTimestamp : transcript.mtime;
    return {
      source: this.name,
      sessionId: transcript.sessionId,
      role,
      timestamp,
      timestampSource: Number.isFinite(nativeTimestamp) ? "message" : "file",
      date: new Date(timestamp).toISOString().split("T")[0],
      blocks,
      channel: this.channel,
      author: role === "user" ? this.user : { platform: "cli", name: "claude-code", isBot: true },
      ...replyModel(role, entry.message.model),
      ...(transcript.cwd ? { context: { cwd: transcript.cwd } } : {}),
    };
  }

  /**
   * Turns a transcript's lines into messages, carrying `cwd` along.
   * @param file - Transcript.
   * @param options - Record hook and the `cwd` an earlier read ended on.
   * @param options.onRecord - Gets every native record.
   * @param options.state - Saved state.
   * @returns {LineState} The parser.
   */
  private lines(
    file: Readonly<SessionFile>,
    { onRecord, state }: { readonly onRecord?: RecordHook; readonly state?: unknown },
  ): LineState {
    const sessionId = sessionIdFromPath(file.path);
    let cwd = savedText(state, "cwd");
    /** Every block of a reply gets its own line, all with the same usage, so one counts. */
    let counted = savedText(state, "counted");
    const take = (line: string): Message[] => {
      const entry = parseJsonRecord(line);
      if (!entry) return [];
      cwd = scalarText(entry.cwd) || cwd;
      const message = this.messageFromEntry(entry, { sessionId, mtime: file.mtime, cwd });
      const fresh = freshUsage(entry, counted);
      if (message && fresh) {
        counted = fresh.id;
        message.usage = fresh.usage;
      }
      onRecord?.({
        source: this.name,
        sessionId,
        file: file.path,
        raw: entry,
        ...(message && { message }),
      });
      return message ? [message] : [];
    };
    return {
      take,
      skip: () => {
        cwd = undefined;
      },
      save: () => ({ ...(cwd && { cwd }), ...(counted && { counted }) }),
    };
  }

  private async *readFile(file: SessionFile, onRecord?: RecordHook): AsyncGenerator<Message> {
    const lines = this.lines(file, { onRecord });
    for await (const line of jsonlLines(file.path)) yield* lines.take(line);
  }

  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    const file = { path, mtime: (await stat(path)).mtimeMs };
    return resumeLines(path, {
      position: options?.position,
      from: options?.from,
      onRecord: options?.onRecord,
      open: (state, onRecord) => this.lines(file, { onRecord, state }),
    });
  }

  files(): Promise<SourceFile[]> {
    return Promise.resolve(listedFiles([...walkJsonl(this.projectsDir)], sessionIdFromPath));
  }

  directory(path: string): Promise<string | undefined> {
    return firstDirectory(path);
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const files = sessionFiles(this.projectsDir, options?.sessionId);
    const active = activeFiles(files, (file) => sessionIdFromPath(file.path), options?.activeSince);
    const chosen = options?.cwd ? await filesInDirectory(active, options.cwd) : active;
    for (const file of chosen) yield* this.readFile(file, options?.onRecord);
  }
}
