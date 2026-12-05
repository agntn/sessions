import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { home, osUser } from "../core/env.ts";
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
} from "../core/types.ts";
import { listedFiles, fileName } from "./files.ts";
import {
  isRecord,
  parseJson,
  parseJsonRecord,
  scalarText,
  tokenCount,
  usageOf,
} from "./parsing.ts";
import { resumeItems } from "./resume.ts";

interface ChatFile {
  readonly path: string;
  readonly mtime: number;
  readonly cwd?: string;
}

function thoughtBlock(value: unknown): Block[] {
  if (!isRecord(value)) return [];
  const text = [scalarText(value.subject), scalarText(value.description)]
    .filter(Boolean)
    .join(": ");
  return text ? [{ type: "thinking", text }] : [];
}

// Gemini CLI records a failed or cancelled call as `response.error` beside that status.
function nativeToolError(status: unknown): boolean | undefined {
  if (status === "success") return false;
  if (status === "error" || status === "cancelled") return true;
  return undefined;
}

function toolResultBlocks(toolCallId: string, results: unknown, status: unknown): Block[] {
  if (!Array.isArray(results)) return [];
  const isError = nativeToolError(status);
  return results.flatMap((result) => {
    if (!isRecord(result) || !isRecord(result.functionResponse)) return [];
    const response = result.functionResponse.response;
    if (!isRecord(response)) return [];
    const text = scalarText(response.output) || scalarText(response.error) || "";
    if (!text && isError === undefined) return [];
    return [
      {
        type: "tool_result" as const,
        toolCallId,
        text,
        ...(isError === undefined ? {} : { isError }),
      },
    ];
  });
}

function toolCallBlocks(value: unknown): Block[] {
  if (!isRecord(value)) return [];
  const toolCallId = scalarText(value.id) ?? "";
  return [
    {
      type: "tool_call",
      toolName: scalarText(value.name) ?? scalarText(value.displayName) ?? "",
      toolCallId,
      toolInput: typeof value.args === "string" ? value.args : (JSON.stringify(value.args) ?? ""),
    },
    ...toolResultBlocks(toolCallId, value.result, value.status),
  ];
}

/**
 * Text of a message, plain or as Gemini parts.
 * @param content - Native `content`.
 * @returns {Block[]} One text block per non-empty text.
 */
function textBlocks(content: unknown): Block[] {
  const parts = Array.isArray(content) ? content : [{ text: content }];
  return parts.flatMap((part) => {
    const text = isRecord(part) ? part.text : undefined;
    return typeof text === "string" && text.length > 0 ? [{ type: "text" as const, text }] : [];
  });
}

function parseGeminiBlocks(entry: Readonly<Record<string, unknown>>): Block[] {
  const thoughts = Array.isArray(entry.thoughts) ? entry.thoughts.flatMap(thoughtBlock) : [];
  const tools = Array.isArray(entry.toolCalls) ? entry.toolCalls.flatMap(toolCallBlocks) : [];
  return [...thoughts, ...textBlocks(entry.content), ...tools];
}

/** Old chats are `.json`, new and resumed ones `.jsonl`. */
const CHAT_FILE = /\.jsonl?$/;

function sessionIdFromPath(path: string): string {
  return fileName(path).replace(CHAT_FILE, "");
}

/**
 * The path in `.project_root`. Older folders named by a hash have none.
 * @param projectDir - One folder under `~/.gemini/tmp`.
 * @returns {Pick<ChatFile, "cwd">} The project path, when the folder recorded one.
 */
function projectRoot(projectDir: string): Pick<ChatFile, "cwd"> {
  try {
    const cwd = readFileSync(join(projectDir, ".project_root"), "utf-8").trim();
    return cwd ? { cwd } : {};
  } catch {
    return {};
  }
}

interface ProjectDir {
  readonly path: string;
  readonly root: Pick<ChatFile, "cwd">;
}

/**
 * Hashed folders Gemini CLI copied to a named one and never removed.
 * @param dir - `~/.gemini/tmp`.
 * @param projects - Its folders.
 * @returns {Map<string, string>} Each hashed folder mapped to its named copy.
 */
function migratedFolders(dir: string, projects: readonly ProjectDir[]): Map<string, string> {
  const copies = new Map<string, string>();
  for (const { path, root } of projects) {
    if (!root.cwd) continue;
    const hashed = join(dir, createHash("sha256").update(root.cwd).digest("hex"));
    if (hashed !== path) copies.set(hashed, path);
  }
  return copies;
}

/** A folder named by `sha256` of the project path, from before slugs. */
const HASHED_FOLDER = /^[0-9a-f]{64}$/;

/**
 * A file's bytes, or nothing when it won't read.
 * @param path - Any file.
 * @returns {Buffer | undefined} Its contents.
 */
function readBytes(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The `projectHash` a chat recorded, case as typed. A `.jsonl` chat keeps it on line one.
 * @param text - Chat file contents.
 * @returns {string | undefined} The hash, unless the chat won't parse.
 */
function chatProjectHash(text: string): string | undefined {
  const data = parseJsonRecord(text) ?? parseJsonRecord(text.split("\n", 1)[0] ?? "");
  return scalarText(data?.projectHash);
}

/**
 * Whether a slug folder holds a chat of that name with this folder's hash or identical bytes.
 * @param hashed - A legacy hashed folder none claimed.
 * @param name - Chat file name.
 * @param named - The slug folders.
 * @returns {boolean} True for a copy. A file that won't read is none.
 */
function copiedByChat(hashed: string, name: string, named: readonly ProjectDir[]): boolean {
  return named.some((project) => {
    const copy = readBytes(join(project.path, "chats", name));
    if (!copy) return false;
    if (chatProjectHash(copy.toString("utf-8")) === fileName(hashed)) return true;
    return readBytes(join(hashed, "chats", name))?.equals(copy) === true;
  });
}

/**
 * Whether Gemini CLI named this folder by hash, before slugs and `.project_root`.
 * @param project - One folder under `~/.gemini/tmp`.
 * @returns {boolean} False for a slug folder, even one that looks like a hash.
 */
function legacyHashed(project: Readonly<ProjectDir>): boolean {
  return !project.root.cwd && HASHED_FOLDER.test(fileName(project.path));
}

/**
 * Chats migration left behind. Windows lowercases `.project_root`, so there only the chat matches.
 * @param folder - One folder under `~/.gemini/tmp`.
 * @param copy - Its named copy by `.project_root`, if any.
 * @param named - The slug folders.
 * @returns {(name: string) => boolean} True for a chat the copy also holds.
 */
function copiedChats(
  folder: Readonly<ProjectDir>,
  copy: string | undefined,
  named: readonly ProjectDir[],
): (name: string) => boolean {
  if (copy) return (name) => existsSync(join(copy, "chats", name));
  if (!legacyHashed(folder)) return () => false;
  return (name) => copiedByChat(folder.path, name, named);
}

function* walkChatPaths(dir: string): Generator<{ project: ProjectDir; path: string }> {
  if (!existsSync(dir)) return;
  const projects = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
    .map((path) => ({ path, root: projectRoot(path) }));
  const migrated = migratedFolders(dir, projects);
  const named = projects.filter((project) => !legacyHashed(project));
  for (const project of projects) {
    const chatsDir = join(project.path, "chats");
    if (!existsSync(chatsDir)) continue;
    const copied = copiedChats(project, migrated.get(project.path), named);
    const names = new Set(readdirSync(chatsDir));
    for (const name of names) {
      if (!CHAT_FILE.test(name) || names.has(`${name}l`) || copied(name)) continue;
      yield { project, path: join(chatsDir, name) };
    }
  }
}

function* walkChatFiles(dir: string, sessionId?: string): Generator<ChatFile> {
  for (const { project, path } of walkChatPaths(dir)) {
    if (sessionId && sessionIdFromPath(path) !== sessionId) continue;
    yield { path, mtime: statSync(path).mtimeMs, ...project.root };
  }
}

type ChatRecord = Readonly<Record<string, unknown>>;

/** A message as the log holds it, with the line that last wrote it. */
interface LoggedMessage {
  readonly entry: ChatRecord;
  readonly line: number;
}

/** A `.jsonl` chat replayed the way Gemini CLI loads it: later lines edit earlier ones. */
class ChatLog {
  private readonly messages = new Map<string, LoggedMessage>();
  private line = -1;

  /**
   * Whether the next line changes a message written before a line.
   * @param line - The next parsed line.
   * @param before - First line not handed out yet.
   * @returns {boolean} True for a rewind, patch, full list or an older message written again.
   */
  edits(line: ChatRecord, before: number): boolean {
    if (messageList(line)) return true;
    if (typeof line.$rewindTo === "string") {
      const at = this.messages.get(line.$rewindTo);
      return at === undefined || at.line < before;
    }
    return patchTargets(line).some((id) => (this.messages.get(id)?.line ?? before) < before);
  }

  /**
   * Applies the next line.
   * @param line - A parsed line of the chat.
   */
  take(line: ChatRecord): void {
    this.line++;
    if (typeof line.$rewindTo === "string") this.rewind(line.$rewindTo);
    else if (isRecord(line.$patch)) this.patch(line.$patch);
    else if (typeof line.id === "string") this.set(line.id, line);
    else this.replace(messageList(line));
  }

  /**
   * @param from - First line that counts.
   * @returns {LoggedMessage[]} The messages left, in order, last written at or after that line.
   */
  logged(from: number): LoggedMessage[] {
    return [...this.messages.values()].filter((message) => message.line >= from);
  }

  private set(id: string, entry: ChatRecord): void {
    this.messages.set(id, { entry, line: this.line });
  }

  private replace(messages: readonly unknown[] | undefined): void {
    if (!messages) return;
    this.messages.clear();
    for (const message of messages) {
      if (isRecord(message) && typeof message.id === "string") this.set(message.id, message);
    }
  }

  /**
   * Drops the message and all after it, or everything when the id is gone.
   * @param id - First message to drop.
   */
  private rewind(id: string): void {
    const ids = [...this.messages.keys()];
    const from = ids.indexOf(id);
    for (const gone of ids.slice(Math.max(from, 0))) this.messages.delete(gone);
  }

  private patch(patch: ChatRecord): void {
    const updates: readonly unknown[] = Array.isArray(patch.updates) ? patch.updates : [];
    for (const update of [patch, ...updates]) if (isRecord(update)) this.update(update);
    if (Array.isArray(patch.removeIds)) {
      for (const id of patch.removeIds) if (typeof id === "string") this.messages.delete(id);
    }
    if (Array.isArray(patch.orderIds)) this.reorder(patch.orderIds);
  }

  private update(update: ChatRecord): void {
    const id = scalarText(update.id) ?? "";
    const message = this.messages.get(id)?.entry;
    if (!message) return;
    this.set(id, {
      ...message,
      ...(update.content === undefined ? {} : { content: update.content }),
      ...patchedToolCalls(message, update.toolCalls),
    });
  }

  /**
   * Listed ids move to the end in that order, the rest keep theirs.
   * @param ids - The patch's `orderIds`.
   */
  private reorder(ids: readonly unknown[]): void {
    const moved = ids.flatMap((value) => {
      const id = scalarText(value) ?? "";
      const message = this.messages.get(id);
      return message ? [[id, message] as const] : [];
    });
    for (const [id, message] of moved) {
      this.messages.delete(id);
      this.messages.set(id, message);
    }
  }
}

/**
 * Ids a line writes or a `$patch` touches.
 * @param line - A parsed line of the chat.
 * @returns {string[]} Message ids.
 */
function patchTargets(line: ChatRecord): string[] {
  if (!isRecord(line.$patch)) return typeof line.id === "string" ? [line.id] : [];
  const patch = line.$patch;
  const ids: unknown[] = [patch.id];
  for (const key of ["updates", "removeIds", "orderIds"]) {
    const list: unknown = patch[key];
    if (Array.isArray(list)) ids.push(...(list as readonly unknown[]));
  }
  return ids.flatMap((id) => scalarText(isRecord(id) ? id.id : id) ?? []);
}

/**
 * The full message list a header or `$set` line carries.
 * @param line - A parsed line of the chat.
 * @returns {readonly unknown[] | undefined} The list, when the line has one.
 */
function messageList(line: ChatRecord): readonly unknown[] | undefined {
  const holder = isRecord(line.$set) ? line.$set : line;
  if (holder === line && typeof line.sessionId !== "string") return undefined;
  return Array.isArray(holder.messages) ? holder.messages : undefined;
}

/**
 * Tool results a `$patch` filled in after the call was written.
 * @param message - The reply holding the calls.
 * @param patches - The patch's `toolCalls`.
 * @returns {Partial<ChatRecord>} New `toolCalls`, or nothing to change.
 */
function patchedToolCalls(message: ChatRecord, patches: unknown): Partial<ChatRecord> {
  if (message.type !== "gemini" || !Array.isArray(message.toolCalls)) return {};
  if (!Array.isArray(patches)) return {};
  const results = new Map<unknown, unknown>();
  for (const patch of patches as readonly unknown[]) {
    if (isRecord(patch) && "result" in patch) results.set(patch.id, patch.result);
  }
  const calls: readonly unknown[] = message.toolCalls;
  const toolCalls = calls.map((call) =>
    isRecord(call) && results.has(call.id) ? { ...call, result: results.get(call.id) } : call,
  );
  return { toolCalls };
}

/**
 * The lines of a `.jsonl` chat that parse, or nothing when it won't read.
 * @param path - Chat file.
 * @returns {ChatRecord[] | undefined} One record per line.
 */
function chatLines(path: string): ChatRecord[] | undefined {
  try {
    const lines = readFileSync(path, "utf-8").split("\n");
    return lines.flatMap((line): ChatRecord[] => {
      const record = parseJsonRecord(line);
      return record ? [record] : [];
    });
  } catch {
    return undefined;
  }
}

/** A `.jsonl` chat folded from a resume point. */
interface FoldedLog {
  /** Messages to hand out, in final order. */
  readonly kept: readonly LoggedMessage[];
  /** First line to hand to `onRecord`. */
  readonly from: number;
  /** Whether a new line changed a message handed out before, so the read starts over. */
  readonly edited: boolean;
}

/**
 * Folds a chat's lines, keeping what a read from line `from` hands out.
 * @param lines - The chat's lines.
 * @param from - First line a resume hasn't handed out, 0 for a full read.
 * @returns {FoldedLog} The messages, the first line and whether the read starts over.
 */
function foldLines(lines: readonly ChatRecord[], from: number): FoldedLog {
  const log = new ChatLog();
  let edited = false;
  for (const [index, line] of lines.entries()) {
    if (from > 0 && index >= from && !edited) edited = log.edits(line, from);
    log.take(line);
  }
  const start = edited ? 0 : from;
  return { kept: log.logged(start), from: start, edited };
}

/**
 * The entries of a chat file, or nothing when it won't parse, say mid-rewrite.
 * @param path - Chat file.
 * @returns {unknown[] | undefined} Its `messages`.
 */
function chatEntries(path: string): unknown[] | undefined {
  try {
    const data = parseJson(readFileSync(path, "utf-8"));
    return isRecord(data) && Array.isArray(data.messages) ? data.messages : undefined;
  } catch {
    return undefined;
  }
}

/** A chat file's entries, when the caller already parsed them, and the record hook. */
interface ChatRead {
  readonly entries?: readonly unknown[];
  readonly onRecord?: SourceReadOptions["onRecord"];
}

/**
 * A reply's `tokens`, straight from Gemini's usage metadata. The prompt count holds the
 * cached part and thoughts sit next to the output. Gemini's own `total` leaves `tool` out,
 * and so does this.
 * @param role - Normalized role of the message.
 * @param tokens - Native `tokens`.
 * @returns {Pick<Message, "usage">} `usage`, or nothing.
 */
function geminiUsage(role: Message["role"], tokens: unknown): Pick<Message, "usage"> {
  if (!isRecord(tokens)) return {};
  const { cached, thoughts } = tokens;
  const input = tokenCount(tokens.input);
  const output = tokenCount(tokens.output);
  return usageOf(role, {
    input: input === undefined ? undefined : Math.max(0, input - (tokenCount(cached) ?? 0)),
    output: output === undefined ? undefined : output + (tokenCount(thoughts) ?? 0),
    cacheRead: cached,
    reasoning: thoughts,
  });
}

function nativeRole(type: unknown): Message["role"] | undefined {
  if (type === "user") return "user";
  if (type === "gemini") return "assistant";
  return undefined;
}

export class GeminiSource implements Source {
  name = "gemini";
  private geminiDir: string;
  private channel: Channel = { platform: "cli", name: "gemini" };
  private user: Participant;

  constructor(geminiDir?: string) {
    this.geminiDir = geminiDir ?? join(home(), ".gemini", "tmp");
    this.user = { platform: "cli", name: osUser() };
  }

  available(): boolean {
    return existsSync(this.geminiDir);
  }

  private messageFromEntry(
    entry: Readonly<Record<string, unknown>>,
    sessionId: string,
    file: Readonly<ChatFile>,
  ): Message | undefined {
    const role = nativeRole(entry.type);
    if (!role) return undefined;
    const blocks = role === "user" ? textBlocks(entry.content) : parseGeminiBlocks(entry);
    if (blocks.length === 0) return undefined;

    const timestampText = scalarText(entry.timestamp);
    const nativeTimestamp = timestampText ? new Date(timestampText).getTime() : Number.NaN;
    const timestamp = Number.isFinite(nativeTimestamp) ? nativeTimestamp : file.mtime;
    return {
      source: this.name,
      sessionId,
      role,
      timestamp,
      timestampSource: Number.isFinite(nativeTimestamp) ? "message" : "file",
      date: new Date(timestamp).toISOString().split("T")[0],
      blocks,
      channel: this.channel,
      author: role === "user" ? this.user : { platform: "cli", name: "gemini", isBot: true },
      ...geminiUsage(role, entry.tokens),
      ...(file.cwd ? { context: { cwd: file.cwd } } : {}),
    };
  }

  private *readFile(
    file: ChatFile,
    { entries = chatEntries(file.path) ?? [], onRecord }: ChatRead = {},
  ): Generator<Message> {
    const sessionId = sessionIdFromPath(file.path);
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const message = this.messageFromEntry(entry, sessionId, file);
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
   * A `.jsonl` chat: every line to `onRecord` in file order, then the messages in final order.
   * @param file - The chat.
   * @param log - The chat folded from where the read starts.
   * @param onRecord - Record hook.
   * @returns {Message[]} The messages.
   */
  private readLog(
    file: ChatFile,
    log: Readonly<FoldedLog> & { readonly lines: readonly ChatRecord[] },
    onRecord?: SourceReadOptions["onRecord"],
  ): Message[] {
    const sessionId = sessionIdFromPath(file.path);
    const messages: Message[] = [];
    const written = new Map<number, Message>();
    for (const { entry, line } of log.kept) {
      const message = this.messageFromEntry(entry, sessionId, file);
      if (!message) continue;
      messages.push(message);
      if (log.lines[line] === entry) written.set(line, message);
    }
    for (const [index, raw] of log.lines.entries()) {
      if (index < log.from) continue;
      const message = written.get(index);
      onRecord?.({
        source: this.name,
        sessionId,
        file: file.path,
        raw,
        ...(message && { message }),
      });
    }
    return messages;
  }

  /**
   * A `.jsonl` chat restarts when a new line edits an old message, a `.json` one when it shrinks.
   * @param path - Chat file from `files()`.
   * @param options - Position and record hook.
   * @returns {Promise<SourceFileRead>} New messages and the next position.
   */
  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    const file = {
      path,
      mtime: (await stat(path)).mtimeMs,
      ...projectRoot(dirname(dirname(path))),
    };
    if (!path.endsWith(".jsonl")) return this.resumeJson(file, options);
    const lines = chatLines(path) ?? [];
    const { start, position, restarted } = resumeItems(lines, options?.position);
    const log = foldLines(lines, start);
    const messages = this.readLog(file, { ...log, lines }, options?.onRecord);
    return { messages, position, restarted: restarted || log.edited };
  }

  /**
   * Gemini rewrites a chat file whole, so its position counts entries.
   * @param file - Chat file from `files()`.
   * @param options - Position and record hook.
   * @returns {SourceFileRead} New messages and the next position.
   */
  private resumeJson(file: ChatFile, options?: SourceResumeOptions): SourceFileRead {
    const entries = chatEntries(file.path);
    const { start, position, restarted } = resumeItems(entries, options?.position);
    const messages = [
      ...this.readFile(file, { entries: entries?.slice(start) ?? [], onRecord: options?.onRecord }),
    ];
    return { messages, position, restarted };
  }

  /**
   * The project folder holds the directory, so the chat itself stays closed.
   * @param path - Chat file from `files()`.
   * @returns {Promise<string | undefined>} The path in `.project_root`.
   */
  directory(path: string): Promise<string | undefined> {
    return Promise.resolve(projectRoot(dirname(dirname(path))).cwd);
  }

  files(): Promise<SourceFile[]> {
    const paths = [...walkChatPaths(this.geminiDir)].map((file) => file.path);
    return Promise.resolve(listedFiles(paths, sessionIdFromPath));
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const files = [...walkChatFiles(this.geminiDir, options?.sessionId || undefined)].sort(
      (left, right) => left.mtime - right.mtime,
    );
    const onRecord = options?.onRecord;
    for (const file of files) {
      if (!file.path.endsWith(".jsonl")) {
        yield* this.readFile(file, { onRecord });
        continue;
      }
      const lines = chatLines(file.path) ?? [];
      yield* this.readLog(file, { ...foldLines(lines, 0), lines }, onRecord);
    }
  }
}
