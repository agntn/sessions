import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { home, osUser } from "../core/env.ts";
import type {
  Block,
  Message,
  Participant,
  Source,
  SourceFile,
  SourceFileRead,
  SourceReadOptions,
  SourceResumeOptions,
} from "../core/types.ts";
import { activeFiles } from "./activity.ts";
import { listedFiles, fileName } from "./files.ts";
import { isRecord, jsonlLines, modelOf, parseJsonRecord, scalarText, usageOf } from "./parsing.ts";
import { type LineState, resumeLines, savedText } from "./resume.ts";

type RecordHook = SourceReadOptions["onRecord"];

interface SessionFile {
  readonly path: string;
  readonly mtime: number;
}

/** The session and directory a transcript's first entry settles. */
interface TranscriptHeader {
  readonly sessionId: string;
  readonly cwd?: string;
}

/** What every message of one transcript shares. */
interface Transcript {
  readonly sessionId: string;
  readonly mtime: number;
  readonly cwd?: string;
}

function textBlock(type: "text" | "thinking", value: unknown): Block[] {
  const text = scalarText(value);
  return text ? [{ type, text }] : [];
}

function toolCallBlock(value: Readonly<Record<string, unknown>>): Block[] {
  return [
    {
      type: "tool_call",
      toolName: scalarText(value.name) ?? "",
      toolCallId: scalarText(value.id) ?? "",
      toolInput:
        typeof value.arguments === "string"
          ? value.arguments
          : (JSON.stringify(value.arguments ?? "") ?? ""),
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
    case "toolCall":
      return toolCallBlock(value);
    default:
      return [];
  }
}

/**
 * Pi lets a user message carry its text as a bare string as well as in blocks.
 *
 * @param content - Native message content.
 * @returns {Block[]} The blocks it holds.
 */
function parseBlocks(content: unknown): Block[] {
  if (typeof content === "string") return textBlock("text", content);
  return Array.isArray(content) ? content.flatMap(parseBlock) : [];
}

function toolResultBlocks(message: Readonly<Record<string, unknown>>): Block[] {
  const isError = typeof message.isError === "boolean" ? message.isError : undefined;
  const content = Array.isArray(message.content) ? message.content : [];
  const text = content
    .flatMap((value) => {
      if (!isRecord(value) || value.type !== "text") return [];
      const content = scalarText(value.text);
      return content ? [content] : [];
    })
    .join("\n");
  if (!text && isError === undefined) return [];
  return [
    {
      type: "tool_result",
      toolCallId: scalarText(message.toolCallId) ?? "",
      text,
      ...(isError === undefined ? {} : { isError }),
    },
  ];
}

/**
 * A reply's `usage` as pi-ai writes it, already split and with reasoning inside `output`.
 * OpenClaw records the same shape.
 * @param role - Normalized role of the message.
 * @param usage - Native `message.usage`.
 * @returns {Pick<Message, "usage">} `usage`, or nothing.
 */
export function piUsage(role: Message["role"], usage: unknown): Pick<Message, "usage"> {
  if (!isRecord(usage)) return {};
  const { input, output, cacheRead, cacheWrite, reasoning } = usage;
  return usageOf(role, { input, output, cacheRead, cacheWrite, reasoning });
}

/** Turns that ended the way the model meant to, so they need no stop block. */
const PLANNED_STOPS = new Set(["stop", "toolUse"]);

function stopBlocks(message: Readonly<Record<string, unknown>>): Block[] {
  const stopReason = scalarText(message.stopReason);
  const text = scalarText(message.errorMessage);
  if (!text && (!stopReason || PLANNED_STOPS.has(stopReason))) return [];
  return [{ type: "stop", ...(stopReason ? { stopReason } : {}), ...(text ? { text } : {}) }];
}

function messageBlocks(role: Message["role"], message: Readonly<Record<string, unknown>>): Block[] {
  if (role === "tool") return toolResultBlocks(message);
  const blocks = parseBlocks(message.content);
  return role === "assistant" ? [...blocks, ...stopBlocks(message)] : blocks;
}

function nativeRole(value: unknown): Message["role"] | undefined {
  if (value === "assistant") return "assistant";
  if (value === "user") return "user";
  if (value === "toolResult") return "tool";
  return undefined;
}

function sessionIdFromPath(path: string): string {
  return fileName(path).split("_").pop()?.replace(".jsonl", "") || "";
}

/** Chunk size for a filtered read, so a foreign file costs one small read before it is dropped. */
const PEEK_BYTES = 4096;

function foreignSession(sessionId: string, wanted: string | undefined): boolean {
  return wanted !== undefined && sessionId !== wanted;
}

function stemHolds(stem: string, wanted: string): boolean {
  return stem.length > 0 && (stem === wanted || wanted.startsWith(`${stem}-`));
}

/**
 * A project filename carries the id or the shortened prefix OMP writes. Nested runs stay open for the header.
 * The walk stores `join(root, name)`, so the root is compared as `join(root, ".")`.
 * @param root - Sessions directory.
 * @param path - Transcript path.
 * @param wanted - Exact session id, or every transcript when omitted.
 * @returns {boolean} Whether this read should open the file.
 */
function selectedTranscript(root: string, path: string, wanted: string | undefined): boolean {
  if (!wanted || stemHolds(sessionIdFromPath(path), wanted)) return true;
  return dirname(dirname(path)) !== join(root, ".");
}

function settledSessionId(
  entry: Readonly<Record<string, unknown>>,
  current: string,
): string | undefined {
  if (entry.type === "session") return scalarText(entry.id) || current;
  return entry.type === "message" ? current : undefined;
}

function settledHeader(
  entry: Readonly<Record<string, unknown>>,
  stem: string,
): TranscriptHeader | undefined {
  const sessionId = settledSessionId(entry, stem);
  if (sessionId === undefined) return undefined;
  const cwd = entry.type === "session" ? scalarText(entry.cwd) : undefined;
  return cwd ? { sessionId, cwd } : { sessionId };
}

/**
 * Settles a transcript the way `readFile` does, reading only up to its first entry.
 * @param path - Transcript path.
 * @returns {TranscriptHeader} Its session id and header directory.
 */
function transcriptHeader(path: string): TranscriptHeader {
  return scanHeader(path, "archive") ?? { sessionId: sessionIdFromPath(path) };
}

/**
 * A live transcript can grow mid-record. Leave that line for the next read.
 * @param path - Transcript path.
 * @param mode - Only an archive can end a record at EOF.
 * @returns {TranscriptHeader | undefined} The first settled header, if any.
 */
function scanHeader(path: string, mode: "archive" | "live"): TranscriptHeader | undefined {
  const stem = sessionIdFromPath(path);
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(PEEK_BYTES);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
      const lines = (pending + decoder.write(chunk.subarray(0, read))).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const entry = parseJsonRecord(line);
        const settled = entry && settledHeader(entry, stem);
        if (settled) return settled;
      }
    }
    if (mode === "live") return undefined;
    const entry = parseJsonRecord(pending + decoder.end());
    return entry && settledHeader(entry, stem);
  } finally {
    closeSync(fd);
  }
}

/**
 * The header an entry reads under. An extension message ahead of the header asks the header.
 * @param entry - Transcript entry.
 * @param header - Header settled so far.
 * @param path - Transcript path.
 * @returns {TranscriptHeader | undefined} The header, or nothing before one settles.
 */
function entryHeader(
  entry: Readonly<Record<string, unknown>>,
  header: Readonly<TranscriptHeader> | undefined,
  path: string,
): TranscriptHeader | undefined {
  if (entry.type === "custom_message") return header ?? transcriptHeader(path);
  const next = settledHeader(entry, header?.sessionId ?? sessionIdFromPath(path));
  if (!next) return header;
  return entry.type === "session" ? { ...header, ...next } : (header ?? next);
}

/**
 * Peeks a transcript's header; a file gone since the walk holds nothing.
 * @param path - Transcript path.
 * @param wanted - Exact session id.
 * @returns {boolean} Whether its messages carry `wanted`.
 */
function headerHolds(path: string, wanted: string): boolean {
  try {
    return transcriptHeader(path).sessionId === wanted;
  } catch {
    return false;
  }
}

/**
 * The session a transcript's messages carry; a file that won't open keeps its stem.
 * @param path - Transcript path.
 * @returns {string} Its session id.
 */
function headerSession(path: string): string {
  try {
    return transcriptHeader(path).sessionId;
  } catch {
    return sessionIdFromPath(path);
  }
}

/**
 * Keeps whole sessions that may have run under `cwd`. A header without one rules nothing out.
 * @param files - Transcripts in read order.
 * @param headerOf - The settled header of a transcript.
 * @param cwd - Absolute directory filter.
 * @returns {SessionFile[]} The transcripts to read, in read order.
 */
function filesInDirectory(
  files: readonly SessionFile[],
  headerOf: (file: Readonly<SessionFile>) => TranscriptHeader,
  cwd: string,
): SessionFile[] {
  const prefix = directoryPrefix(cwd);
  const kept = new Set(
    files.flatMap((file) => {
      const header = headerOf(file);
      const near = header.cwd === undefined || inDirectory(header.cwd, prefix);
      return near ? [header.sessionId] : [];
    }),
  );
  return files.filter((file) => kept.has(headerOf(file).sessionId));
}

/**
 * Keeps a named read's hook off a foreign file's header and lines.
 * @param onRecord - Caller's hook.
 * @param wanted - Exact session id, or every record when omitted.
 * @returns {RecordHook} The hook to call.
 */
function sessionRecords(onRecord: RecordHook, wanted: string | undefined): RecordHook {
  if (!onRecord || wanted === undefined) return onRecord;
  return (record) => {
    if (record.sessionId === wanted) onRecord(record);
  };
}

function* walkJsonl(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walkJsonl(full);
    else if (entry.name.endsWith(".jsonl")) yield full;
  }
}

type PiFamilySourceName = "pi" | "omp";

/** Reads native Pi session JSONL, including the compatible format used by OMP. */
export class PiSource implements Source {
  readonly name: PiFamilySourceName = "pi";
  private readonly sessionsDir: string;
  private readonly user: Participant;

  constructor(sessionsDir?: string) {
    this.sessionsDir = sessionsDir ?? join(home(), ".pi/agent/sessions");
    this.user = { platform: "cli", name: osUser() };
  }

  available(): boolean {
    return existsSync(this.sessionsDir);
  }

  /**
   * A user turn the extension wrote, if the terminal showed it.
   * @param entry - A `custom_message` entry.
   * @param transcript - What the transcript shares.
   * @returns {Message | undefined} The turn, or nothing for hidden context.
   */
  private extensionMessage(
    entry: Readonly<Record<string, unknown>>,
    transcript: Readonly<Transcript>,
  ): Message | undefined {
    if (!entry.display) return undefined;
    const message = this.messageFromEntry(
      entry,
      { role: "user", content: entry.content },
      transcript,
    );
    const name = scalarText(entry.customType) || "extension";
    return message && { ...message, author: { platform: "extension", name, isBot: true } };
  }

  private nativeMessage(
    entry: Readonly<Record<string, unknown>>,
    transcript: Readonly<Transcript>,
  ): Message | undefined {
    if (entry.type === "custom_message") return this.extensionMessage(entry, transcript);
    return entry.type === "message" && isRecord(entry.message)
      ? this.messageFromEntry(entry, entry.message, transcript)
      : undefined;
  }

  private messageFromEntry(
    entry: Readonly<Record<string, unknown>>,
    native: Readonly<Record<string, unknown>>,
    transcript: Readonly<Transcript>,
  ): Message | undefined {
    const role = nativeRole(native.role);
    if (!role) return undefined;
    const blocks = messageBlocks(role, native);
    if (blocks.length === 0) return undefined;

    const timestampText = scalarText(entry.timestamp);
    const nativeTimestamp = timestampText ? new Date(timestampText).getTime() : Number.NaN;
    const timestamp = Number.isFinite(nativeTimestamp) ? nativeTimestamp : transcript.mtime;
    return {
      source: this.name,
      sessionId: transcript.sessionId,
      role,
      timestamp,
      timestampSource: Number.isFinite(nativeTimestamp) ? "message" : "file",
      date: new Date(timestamp).toISOString().split("T")[0],
      blocks,
      channel: { platform: "cli", name: this.name },
      author: role === "user" ? this.user : { platform: "cli", name: this.name, isBot: true },
      ...modelOf(role, { id: native.model, provider: native.provider }),
      ...piUsage(role, native.usage),
      ...(transcript.cwd ? { context: { cwd: transcript.cwd } } : {}),
    };
  }

  /**
   * Turns a transcript's lines into messages under the header they settle.
   * @param file - Transcript.
   * @param options - Record hook and the header an earlier read settled.
   * @param options.onRecord - Gets every native record.
   * @param options.state - Saved state.
   * @returns {LineState & { header: () => TranscriptHeader | undefined }} The parser.
   */
  private lines(
    file: Readonly<SessionFile>,
    { onRecord, state }: { readonly onRecord?: RecordHook; readonly state?: unknown } = {},
  ): LineState & { readonly header: () => TranscriptHeader | undefined } {
    const sessionId = savedText(state, "sessionId");
    let header: TranscriptHeader | undefined = sessionId
      ? { sessionId, cwd: savedText(state, "cwd") }
      : undefined;
    let peeked: string | undefined;
    const take = (line: string): Message[] => {
      const entry = parseJsonRecord(line);
      if (!entry) return [];
      header = entryHeader(entry, header, file.path);
      const message = header && this.nativeMessage(entry, { ...header, mtime: file.mtime });
      onRecord?.({
        source: this.name,
        sessionId: header?.sessionId ?? (peeked ??= headerSession(file.path)),
        file: file.path,
        raw: entry,
        ...(message && { message }),
      });
      return message ? [message] : [];
    };
    const skip = (): void => {
      header ??= scanHeader(file.path, "live");
    };
    return { take, skip, save: () => ({ ...header }), header: () => header };
  }

  private async *readFile(
    file: SessionFile,
    { wanted, onRecord }: { readonly wanted?: string; readonly onRecord?: RecordHook },
  ): AsyncGenerator<Message> {
    /**
     * The id lives in the `session` entry. It matches the file name of a
     * top-level session, while a subagent run sits under its parent's directory
     * with a name of its own, so an exact filter is settled from the header and
     * a foreign file is dropped there. A leading `title` entry can precede the
     * header, so the file stem remains the fallback for headerless or truncated
     * transcripts.
     */
    const lines = this.lines(file, { onRecord: sessionRecords(onRecord, wanted) });
    for await (const line of jsonlLines(file.path, wanted === undefined ? undefined : PEEK_BYTES)) {
      const messages = lines.take(line);
      const header = lines.header();
      if (header && foreignSession(header.sessionId, wanted)) return;
      yield* messages;
    }
  }

  /**
   * Picks up a transcript under the header an earlier read settled.
   * @param path - Transcript from `files()`.
   * @param options - Position and record hook.
   * @returns {Promise<SourceFileRead>} New messages and the next position.
   */
  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    const file = { path, mtime: (await stat(path)).mtimeMs };
    return resumeLines(path, {
      position: options?.position,
      from: options?.from,
      onRecord: options?.onRecord,
      open: (state, onRecord) => this.lines(file, { onRecord, state }),
    });
  }

  /**
   * Pi can name a transcript after one id and head it with another, so when no named file holds
   * the wanted session, the remaining project files get their headers peeked before giving up.
   * @param wanted - Exact session id, or every transcript when omitted.
   * @returns {SessionFile[]} Transcripts to read, oldest write first.
   */
  private sessionFiles(wanted?: string): SessionFile[] {
    const paths = [...walkJsonl(this.sessionsDir)];
    const named = new Set(
      paths.filter((path) => selectedTranscript(this.sessionsDir, path, wanted)),
    );
    const found = wanted === undefined || [...named].some((path) => headerHolds(path, wanted));
    const chosen = found
      ? [...named]
      : paths.filter((path) => named.has(path) || headerHolds(path, wanted));
    const files = chosen.map((path) => ({ path, mtime: statSync(path).mtimeMs }));
    files.sort((left, right) => left.mtime - right.mtime);
    return files;
  }

  /**
   * A subagent run can head its file with an id of its own, so each file's header gets peeked.
   * @returns {Promise<SourceFile[]>} Transcripts, oldest write first.
   */
  files(): Promise<SourceFile[]> {
    return Promise.resolve(listedFiles([...walkJsonl(this.sessionsDir)], headerSession));
  }

  /**
   * Only the header names a directory, so a file without one has none.
   * @param path - Transcript from `files()`.
   * @returns {Promise<string | undefined>} The header's `cwd`.
   */
  directory(path: string): Promise<string | undefined> {
    try {
      return Promise.resolve(transcriptHeader(path).cwd);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const wanted = options?.sessionId || undefined;
    const headers = new Map<string, TranscriptHeader>();
    const headerOf = (file: Readonly<SessionFile>): TranscriptHeader => {
      const known = headers.get(file.path) ?? transcriptHeader(file.path);
      headers.set(file.path, known);
      return known;
    };
    const active = activeFiles(
      this.sessionFiles(wanted),
      (file) => headerOf(file).sessionId,
      options?.activeSince,
    );
    const files = options?.cwd ? filesInDirectory(active, headerOf, options.cwd) : active;
    for (const file of files) yield* this.readFile(file, { wanted, onRecord: options?.onRecord });
  }
}
