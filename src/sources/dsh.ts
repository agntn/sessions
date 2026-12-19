import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { home, osUser } from "../core/env.ts";
import type {
  Block,
  Message,
  Participant,
  Source,
  SourceReadOptions,
  Usage,
} from "../core/types.ts";
import { activeFiles } from "./activity.ts";
import { isRecord, jsonlLines, modelOf, parseJsonRecord, scalarText, usageOf } from "./parsing.ts";
import { added } from "./usage.ts";

type Native = Readonly<Record<string, unknown>>;
type RecordHook = SourceReadOptions["onRecord"];

/** The log generation this reader knows. dsh upgrades older ones on open. */
const VERSION = 4;

/** That generation's log, zstd by default or plain with compression off. */
const LOGS = ["session.v4.jsonl.zstd", "session.v4.jsonl"] as const;

/** Enough for the header, which dsh flushes in a frame of its own. */
const PEEK_BYTES = 4096;

/** Turn endings nobody needs to hear about. */
const QUIET_ENDS = new Set(["completed", "forked"]);

const BOT: Participant = { platform: "cli", name: "dsh", isBot: true };

interface SessionLog {
  readonly path: string;
  readonly mtime: number;
}

/** What the first line of a log settles for every message after it. */
interface Header {
  readonly sessionId: string;
  readonly createdAt?: number;
  readonly cwd?: string;
  readonly parent?: string;
  /** A run some agent delegated, whether or not it names the parent. */
  readonly delegated: boolean;
}

interface Transcript extends Header {
  readonly mtime: number;
}

function record(value: unknown): Native {
  return isRecord(value) ? value : {};
}

function records(value: unknown): Native[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string | undefined {
  return scalarText(value) || undefined;
}

function defaultRoot(): string {
  const override = process.env.DSH_HOME?.trim();
  return join(override || join(home(), ".dsh"), "sessions");
}

/**
 * Logs sit under a project slug, one session directory each.
 * @param root - Sessions directory.
 * @yields {string} One log per session directory.
 */
function* logPaths(root: string): Generator<string> {
  if (!existsSync(root)) return;
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const session of readdirSync(dir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const log = LOGS.map((name) => join(dir, session.name, name)).find((path) =>
        existsSync(path),
      );
      if (log) yield log;
    }
  }
}

/**
 * The header, or nothing for another generation.
 * @param line - First line of a log.
 * @returns {Header | undefined} What it settles.
 */
function headerOf(line: string): Header | undefined {
  const entry = parseJsonRecord(line);
  const sessionId = text(entry?.id);
  if (entry?.type !== "session" || entry.version !== VERSION || !sessionId) return undefined;
  const depth = typeof entry.delegationDepth === "number" ? entry.delegationDepth : 0;
  const parent = text(entry.parentSession);
  return {
    sessionId,
    createdAt: nativeTime(entry.createdAt),
    cwd: text(entry.cwd),
    parent,
    delegated: depth > 0 || entry.origin === "subagent" || Boolean(parent),
  };
}

async function peekHeader(path: string): Promise<Header | undefined> {
  try {
    for await (const line of jsonlLines(path, PEEK_BYTES)) return headerOf(line);
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Image bytes stay in dsh's attachment store.
 * @param part - One native content block.
 * @returns {string | undefined} Its readable text.
 */
function partText(part: Native): string | undefined {
  if (part.type === "text") return text(part.text);
  if (part.type !== "image") return undefined;
  const mime = text(record(part.attachment).mediaType);
  return mime ? `[image ${mime}]` : "[image]";
}

function toolCall(part: Native): Block {
  const input = part.arguments;
  return {
    type: "tool_call",
    toolName: text(part.name) ?? "",
    toolCallId: text(part.id) ?? "",
    toolInput: typeof input === "string" ? input : (JSON.stringify(input) ?? ""),
  };
}

function contentBlocks(content: unknown): Block[] {
  return records(content).flatMap((part): Block[] => {
    if (part.type === "tool-call") return [toolCall(part)];
    if (part.type === "reasoning") {
      const thought = text(part.text);
      return thought ? [{ type: "thinking", text: thought }] : [];
    }
    const said = partText(part);
    return said ? [{ type: "text", text: said }] : [];
  });
}

function resultBlocks(message: Native): Block[] {
  const said = records(message.content).flatMap((part) => partText(part) ?? []);
  const isError = typeof message.isError === "boolean" ? { isError: message.isError } : {};
  return [
    {
      type: "tool_result",
      toolCallId: text(message.toolCallId) ?? "",
      text: said.join("\n"),
      ...isError,
    },
  ];
}

function streamUsage(stream: unknown): unknown {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i--) {
    const item = record(stream[i]);
    if (item.type !== "chunk") continue;
    const chunk = record(item.chunk);
    if (chunk.type === "usage") return chunk.usage;
  }
  return undefined;
}

function dshUsage(usage: unknown): Usage | undefined {
  const counts = record(usage);
  return usageOf("assistant", {
    input: counts.inputTokens,
    output: counts.outputTokens,
    cacheRead: counts.cacheReadTokens,
    cacheWrite: counts.cacheWriteTokens,
    reasoning: counts.reasoningTokens,
  }).usage;
}

/** A retry keeps the tokens. Only the reply gets a voice. */
class StepUsage {
  private turn?: number;
  private step?: number;
  private pending?: Usage;
  private retries?: Usage;

  private total(): Usage | undefined {
    if (!this.retries) return this.pending;
    return this.pending ? added(this.retries, this.pending) : this.retries;
  }

  take(entry: Native): Usage | undefined {
    const data = record(entry.data);
    const same = this.turn === data.turn && this.step === data.step;
    if (entry.type === "llm/retry-started" && same) {
      this.retries = this.total();
      this.pending = undefined;
    }
    if (entry.type === "turn/end") this.reset();
    if (entry.type !== "assistant/attempt" && entry.type !== "assistant/message") return undefined;
    if (!same) this.reset();
    return this.settle(entry.type, data);
  }

  private reset(): void {
    this.pending = undefined;
    this.retries = undefined;
  }

  private settle(type: string, data: Native): Usage | undefined {
    if (type === "assistant/attempt") {
      if (typeof data.turn !== "number" || typeof data.step !== "number") return undefined;
      this.turn = data.turn;
      this.step = data.step;
      const sample = streamUsage(data.stream);
      if (sample !== undefined) this.pending = dshUsage(sample);
      return undefined;
    }
    const sample = data.usage ?? streamUsage(data.stream);
    if (sample !== undefined) this.pending = dshUsage(sample);
    const usage = this.total();
    this.reset();
    return usage;
  }
}

/**
 * A turn that ended early says why.
 * @param reason - Native `TurnEndReason`.
 * @returns {Block[]} One stop block, or none.
 */
function stopBlocks(reason: Native): Block[] {
  const stopReason = text(reason.kind);
  if (!stopReason || QUIET_ENDS.has(stopReason)) return [];
  const said = text(record(reason.error).message) ?? text(reason.reason);
  return [{ type: "stop", stopReason, ...(said ? { text: said } : {}) }];
}

function contextOf(transcript: Readonly<Transcript>): Pick<Message, "context"> {
  const { cwd, parent } = transcript;
  if (!cwd && !parent) return {};
  return { context: { ...(cwd ? { cwd } : {}), ...(parent ? { parentSessionId: parent } : {}) } };
}

/**
 * A number `Date` can't hold counts as no time at all.
 * @param value - Native event `time`.
 * @returns {number | undefined} Epoch milliseconds, when they make a date.
 */
function nativeTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime())
    ? value
    : undefined;
}

/** The parts of a message that come from one native event. */
type Draft = Pick<Message, "role" | "blocks" | "author" | "model">;

/** Reads DeepSeek Harness session logs, one per session or subagent run. */
export class DshSource implements Source {
  readonly name = "dsh";
  private readonly root: string;
  private readonly user: Participant;

  constructor(root?: string) {
    this.root = root ?? defaultRoot();
    this.user = { platform: "cli", name: osUser() };
  }

  available(): boolean {
    return existsSync(this.root);
  }

  /**
   * Injected context goes by its `source.kind`. A subagent's prompt comes from its parent.
   * @param message - Native user message.
   * @param transcript - What the log shares.
   * @returns {Participant} Who wrote it.
   */
  private userAuthor(message: Native, transcript: Readonly<Transcript>): Participant {
    const kind = text(record(message.source).kind) ?? "user";
    if (kind !== "user") return { platform: "extension", name: kind, isBot: true };
    return transcript.delegated ? BOT : this.user;
  }

  private draft(entry: Native, transcript: Readonly<Transcript>): Draft | undefined {
    const data = record(entry.data);
    switch (entry.type) {
      case "user/message":
        return {
          role: "user",
          blocks: contentBlocks(data.content),
          author: this.userAuthor(data, transcript),
        };
      case "assistant/message": {
        const source = record(record(data.message).source);
        return {
          role: "assistant",
          blocks: contentBlocks(record(data.message).content),
          author: BOT,
          ...modelOf("assistant", { id: source.model, provider: source.provider }),
        };
      }
      case "tool/result":
        return { role: "tool", blocks: resultBlocks(record(data.message)), author: BOT };
      case "turn/end":
        return { role: "assistant", blocks: stopBlocks(record(data.reason)), author: BOT };
      default:
        return undefined;
    }
  }

  private message(entry: Native, transcript: Readonly<Transcript>): Message | undefined {
    const draft = this.draft(entry, transcript);
    if (!draft || draft.blocks.length === 0) return undefined;
    const native = nativeTime(entry.time);
    const timestamp = native ?? transcript.mtime;
    return {
      source: this.name,
      sessionId: transcript.sessionId,
      timestamp,
      timestampSource: native === undefined ? "file" : "message",
      ...(transcript.createdAt !== undefined &&
        transcript.createdAt !== timestamp && { sessionCreatedAt: transcript.createdAt }),
      date: new Date(timestamp).toISOString().split("T")[0],
      ...draft,
      channel: { platform: "cli", name: this.name },
      ...contextOf(transcript),
    };
  }

  private async *readLog(
    transcript: Readonly<Transcript>,
    path: string,
    onRecord: RecordHook,
  ): AsyncGenerator<Message> {
    const counts = new StepUsage();
    for await (const line of jsonlLines(path)) {
      const entry = parseJsonRecord(line);
      if (!entry) continue;
      const usage = counts.take(entry);
      const message = this.message(entry, transcript);
      if (message && usage) message.usage = usage;
      onRecord?.({
        source: this.name,
        sessionId: transcript.sessionId,
        file: path,
        raw: entry,
        ...(message && { message }),
      });
      if (message) yield message;
    }
  }

  private logs(): SessionLog[] {
    const logs = [...logPaths(this.root)].flatMap((path) => {
      const stats = statSync(path, { throwIfNoEntry: false });
      return stats?.isFile() ? [{ path, mtime: stats.mtimeMs }] : [];
    });
    return logs.toSorted((left, right) => left.mtime - right.mtime);
  }

  /**
   * The header, when the log passes the filters it holds.
   * @param log - Session log.
   * @param options - Exact session and directory filters.
   * @returns {Promise<Header | undefined>} Its header, or nothing for a log to skip.
   */
  private async kept(
    log: Readonly<SessionLog>,
    options?: Readonly<SourceReadOptions>,
  ): Promise<Header | undefined> {
    const header = await peekHeader(log.path);
    if (!header || (options?.sessionId && header.sessionId !== options.sessionId)) return undefined;
    if (!options?.cwd) return header;
    return header.cwd && inDirectory(header.cwd, directoryPrefix(options.cwd)) ? header : undefined;
  }

  /**
   * A live log ends in a cut frame, which ends that session, not the read.
   * @param options - Exact session, activity and directory filters.
   * @yields {Message} Messages of each session, oldest log write first.
   */
  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    for (const log of activeFiles(this.logs(), (file) => file.path, options?.activeSince)) {
      const header = await this.kept(log, options);
      if (!header) continue;
      try {
        yield* this.readLog({ ...header, mtime: log.mtime }, log.path, options?.onRecord);
      } catch {
        continue;
      }
    }
  }
}
