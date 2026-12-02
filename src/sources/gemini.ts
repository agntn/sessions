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
import { isRecord, parseJson, scalarText } from "./parsing.ts";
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

function parseGeminiBlocks(entry: Readonly<Record<string, unknown>>): Block[] {
  const thoughts = Array.isArray(entry.thoughts) ? entry.thoughts.flatMap(thoughtBlock) : [];
  const content =
    typeof entry.content === "string" && entry.content.length > 0
      ? [{ type: "text" as const, text: entry.content }]
      : [];
  const tools = Array.isArray(entry.toolCalls) ? entry.toolCalls.flatMap(toolCallBlocks) : [];
  return [...thoughts, ...content, ...tools];
}

function sessionIdFromPath(path: string): string {
  return fileName(path).replace(".json", "");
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

function* walkChatPaths(dir: string): Generator<{ project: ProjectDir; path: string }> {
  if (!existsSync(dir)) return;
  const projects = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
    .map((path) => ({ path, root: projectRoot(path) }));
  const migrated = migratedFolders(dir, projects);
  for (const project of projects) {
    const chatsDir = join(project.path, "chats");
    if (!existsSync(chatsDir)) continue;
    const copy = migrated.get(project.path);
    for (const file of readdirSync(chatsDir, { withFileTypes: true })) {
      if (!file.name.endsWith(".json")) continue;
      if (copy && existsSync(join(copy, "chats", file.name))) continue;
      yield { project, path: join(chatsDir, file.name) };
    }
  }
}

function* walkChatFiles(dir: string, sessionId?: string): Generator<ChatFile> {
  for (const { project, path } of walkChatPaths(dir)) {
    if (sessionId && sessionIdFromPath(path) !== sessionId) continue;
    yield { path, mtime: statSync(path).mtimeMs, ...project.root };
  }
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

function userBlocks(content: unknown): Block[] {
  return typeof content === "string" && content.length > 0 ? [{ type: "text", text: content }] : [];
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
    const blocks = role === "user" ? userBlocks(entry.content) : parseGeminiBlocks(entry);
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
   * Gemini rewrites a chat file whole, so its position counts entries.
   * @param path - Chat file from `files()`.
   * @param options - Position and record hook.
   * @returns {Promise<SourceFileRead>} New messages and the next position.
   */
  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    const entries = chatEntries(path);
    const { start, position, restarted } = resumeItems(entries, options?.position);
    const file = {
      path,
      mtime: (await stat(path)).mtimeMs,
      ...projectRoot(dirname(dirname(path))),
    };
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
    for (const file of files) yield* this.readFile(file, { onRecord: options?.onRecord });
  }
}
