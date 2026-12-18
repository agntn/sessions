import { existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { home } from "../core/env.ts";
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
import { isRecord, jsonlLines, modelOf, parseJsonRecord, scalarText } from "./parsing.ts";
import { piUsage } from "./pi.ts";
import { type LineState, resumeLines, savedText } from "./resume.ts";

type RecordHook = SourceReadOptions["onRecord"];

const RE_DISCORD_DM = /^\[Discord (\S+) user id:(\d+)/;
const RE_DISCORD_GUILD = /^\[Discord Guild #(\S+) channel id:(\d+)[^\]]*\] (.+?)(?:: | \()/;
const RE_DISCORD_FROM = /\[from: (.+?) \((\d+)\)\]/;
const RE_CRON = /^\[cron:([a-f0-9-]+)\s+([a-zA-Z0-9_-]+)\]/;

interface DiscordContext {
  readonly origin: string;
  readonly channel?: string;
  readonly channelId?: string;
  readonly userId?: string;
  readonly username?: string;
}

interface StringContext {
  readonly [key: string]: string;
}

interface SessionFile {
  readonly path: string;
  readonly mtime: number;
}

/** What a session's header and file say about every entry in it. */
interface EntrySession {
  readonly sessionId: string;
  readonly sessionTimestamp: string;
  readonly sessionContext: StringContext | undefined;
  readonly mtime: number;
}

interface NormalizedEntry {
  readonly message: Message;
  readonly sessionContext?: StringContext;
}

function parseDiscordHeader(text: string): DiscordContext | undefined {
  const dm = text.match(RE_DISCORD_DM);
  if (dm) return { origin: "discord:dm", username: dm[1], userId: dm[2] };

  const guild = text.match(RE_DISCORD_GUILD);
  if (!guild) return undefined;
  const from = text.match(RE_DISCORD_FROM);
  return {
    origin: "discord:guild",
    channel: guild[1],
    channelId: guild[2],
    username: from?.[1] ?? guild[3].trim(),
    userId: from?.[2],
  };
}

function discordRecord(context: DiscordContext): Record<string, string> {
  const result: Record<string, string> = { origin: context.origin };
  if (context.channel) result.channel = context.channel;
  if (context.channelId) result.channelId = context.channelId;
  if (context.username) result.username = context.username;
  if (context.userId) result.userId = context.userId;
  return result;
}

function classifySession(firstUserText: string): Record<string, string> {
  const cron = firstUserText.match(RE_CRON);
  if (cron) return { origin: "cron", cronId: cron[1], cronTask: cron[2] };
  if (firstUserText.includes("HEARTBEAT") || firstUserText.startsWith("Przeczytaj HEARTBEAT")) {
    return { origin: "heartbeat" };
  }
  const discord = parseDiscordHeader(firstUserText);
  return discord ? discordRecord(discord) : { origin: "interactive" };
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
        typeof value.input === "string" ? value.input : (JSON.stringify(value.input) ?? ""),
    },
  ];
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

function toolResultBlock(value: Readonly<Record<string, unknown>>): Block[] {
  return [
    {
      type: "tool_result",
      toolCallId: scalarText(value.id) ?? "",
      text: toolResultText(value.content),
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
    case "toolResult":
      return toolResultBlock(value);
    default:
      return [];
  }
}

function parseBlocks(content: unknown): Block[] {
  return Array.isArray(content) ? content.flatMap(parseBlock) : [];
}

/** Read size for a header peek. */
const HEADER_BYTES = 4096;

function sessionIdFromPath(path: string): string {
  return fileName(path).replace(".jsonl", "");
}

function* walkJsonl(dirs: readonly string[], sessionId?: string): Generator<string> {
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".jsonl")) continue;
      if (!sessionId || sessionIdFromPath(entry.name) === sessionId) yield join(dir, entry.name);
    }
  }
}

function nativeRole(value: unknown): Message["role"] | undefined {
  if (value === "toolResult") return "tool";
  if (value === "user") return "user";
  if (value === "assistant") return "assistant";
  return undefined;
}

function messageContext(
  sessionContext: StringContext | undefined,
  role: "user" | "assistant" | "tool",
  firstText: string | undefined,
): StringContext | undefined {
  if (role !== "user" || !firstText) return sessionContext;
  const discord = parseDiscordHeader(firstText);
  if (!discord) return sessionContext;
  return {
    ...sessionContext,
    ...(discord.username ? { username: discord.username } : {}),
    ...(discord.userId ? { userId: discord.userId } : {}),
    ...(discord.channel ? { channel: discord.channel } : {}),
  };
}

/**
 * The Discord sender behind a user message. Replies inherit its context, not its name.
 *
 * @param context - Context of a user message.
 * @returns {Participant | undefined} The sender, when the header named one.
 */
function authorFromContext(context: StringContext | undefined): Participant | undefined {
  const username = context?.username;
  if (!username) return undefined;
  const origin = context.origin;
  const platform = origin?.startsWith("discord") ? "discord" : (origin ?? "unknown");
  return { platform, name: username, platformId: context.userId };
}

function channelFromContext(context: StringContext | undefined): Channel | undefined {
  switch (context?.origin) {
    case "discord:dm":
      return { platform: "discord", type: "dm" };
    case "discord:guild":
      return {
        platform: "discord",
        type: "guild",
        platformId: context.channelId,
        name: context.channel,
      };
    case "interactive":
      return { platform: "cli", type: "interactive" };
    case "cron":
      return { platform: "system", type: "cron" };
    case "heartbeat":
      return { platform: "system", type: "heartbeat" };
    default:
      return undefined;
  }
}

/**
 * The session context a saved state carries, text fields only.
 * @param state - State from a position.
 * @returns {StringContext | undefined} The context, when there was one.
 */
function savedContext(state: unknown): StringContext | undefined {
  const saved = isRecord(state) ? state.sessionContext : undefined;
  if (!isRecord(saved)) return undefined;
  return Object.fromEntries(
    Object.entries(saved).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : [],
    ),
  );
}

function timestampForEntry(
  entry: Readonly<Record<string, unknown>>,
  sessionTimestamp: string,
  mtime: number,
): Pick<Message, "timestamp" | "timestampSource"> {
  const entryTimestamp = scalarText(entry.timestamp);
  const raw = entryTimestamp || sessionTimestamp;
  const parsed = raw ? new Date(raw).getTime() : Number.NaN;
  if (!Number.isFinite(parsed)) return { timestamp: mtime, timestampSource: "file" };
  return { timestamp: parsed, timestampSource: entryTimestamp ? "message" : "session" };
}

export class OpenClawSource implements Source {
  name = "openclaw";
  private sessionsDirs: readonly string[];

  constructor(sessionsDirs?: readonly string[]) {
    const base = process.env.AEI_HOME || join(home(), ".config", "aei");
    this.sessionsDirs = sessionsDirs ?? [
      join(base, "external", "openclaw-sessions"),
      join(base, "external", "moltbot-sessions"),
    ];
  }

  available(): boolean {
    return this.sessionsDirs.some((dir) => existsSync(dir));
  }

  private normalizeEntry(
    entry: Readonly<Record<string, unknown>>,
    session: EntrySession,
  ): NormalizedEntry | undefined {
    const { sessionId, sessionTimestamp, sessionContext, mtime } = session;
    if (!isRecord(entry.message)) return undefined;
    const role = nativeRole(entry.message.role);
    if (!role) return undefined;
    const blocks = parseBlocks(entry.message.content);
    if (blocks.length === 0) return undefined;

    const firstText = blocks[0]?.text;
    const nextSessionContext =
      sessionContext ?? (role === "user" && firstText ? classifySession(firstText) : undefined);
    const context = messageContext(nextSessionContext, role, firstText);
    const time = timestampForEntry(entry, sessionTimestamp, mtime);
    return {
      sessionContext: nextSessionContext,
      message: {
        source: this.name,
        sessionId,
        role,
        ...time,
        date: new Date(time.timestamp).toISOString().split("T")[0],
        blocks,
        context,
        author: role === "user" ? authorFromContext(context) : undefined,
        channel: channelFromContext(nextSessionContext),
        ...modelOf(role, { id: entry.message.model, provider: entry.message.provider }),
        ...piUsage(role, entry.message.usage),
      },
    };
  }

  /**
   * Turns a transcript's lines into messages, carrying the session header and context.
   * @param file - Transcript.
   * @param options - Record hook and what an earlier read ended on.
   * @param options.onRecord - Gets every native record.
   * @param options.state - Saved state.
   * @returns {LineState} The parser.
   */
  private lines(
    file: Readonly<SessionFile>,
    { onRecord, state }: { readonly onRecord?: RecordHook; readonly state?: unknown } = {},
  ): LineState {
    const sessionId = sessionIdFromPath(file.path);
    let sessionTimestamp = savedText(state, "sessionTimestamp") ?? "";
    let cwd = savedText(state, "cwd");
    let sessionContext = savedContext(state);
    const parse = (entry: Readonly<Record<string, unknown>>): Message | undefined => {
      if (entry.type === "session") {
        sessionTimestamp = scalarText(entry.timestamp) ?? sessionTimestamp;
        cwd = scalarText(entry.cwd) || cwd;
      }
      if (entry.type !== "message") return undefined;
      const normalized = this.normalizeEntry(entry, {
        sessionId,
        sessionTimestamp,
        sessionContext,
        mtime: file.mtime,
      });
      if (!normalized) return undefined;
      sessionContext = normalized.sessionContext;
      const { message } = normalized;
      return cwd ? { ...message, context: { ...message.context, cwd } } : message;
    };
    const take = (line: string): Message[] => {
      const entry = parseJsonRecord(line);
      if (!entry) return [];
      const message = parse(entry);
      onRecord?.({
        source: this.name,
        sessionId,
        file: file.path,
        raw: entry,
        ...(message && { message }),
      });
      return message ? [message] : [];
    };
    return { take, save: () => ({ sessionTimestamp, cwd, sessionContext }) };
  }

  private async *readFile(file: SessionFile, onRecord?: RecordHook): AsyncGenerator<Message> {
    const lines = this.lines(file, { onRecord });
    for await (const line of jsonlLines(file.path)) yield* lines.take(line);
  }

  /**
   * Picks up a transcript with the session context an earlier read settled.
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

  files(): Promise<SourceFile[]> {
    return Promise.resolve(listedFiles([...walkJsonl(this.sessionsDirs)], sessionIdFromPath));
  }

  /**
   * The `session` header opens a transcript, so the first record answers.
   * @param path - Transcript from `files()`.
   * @returns {Promise<string | undefined>} The header's `cwd`.
   */
  async directory(path: string): Promise<string | undefined> {
    try {
      for await (const line of jsonlLines(path, HEADER_BYTES)) {
        const entry = parseJsonRecord(line);
        return entry?.type === "session" ? scalarText(entry.cwd) || undefined : undefined;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const files: SessionFile[] = [];
    for (const path of walkJsonl(this.sessionsDirs, options?.sessionId || undefined)) {
      files.push({ path, mtime: statSync(path).mtimeMs });
    }
    files.sort((left, right) => left.mtime - right.mtime);
    for (const file of files) yield* this.readFile(file, options?.onRecord);
  }
}
