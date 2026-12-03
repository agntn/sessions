import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { openDatabase } from "../core/db.ts";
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
import { parseJson, scalarText } from "./parsing.ts";
import { resumeItems } from "./resume.ts";
import {
  type WireField,
  wireFields,
  wireMessage,
  wireMessages,
  wireNumber,
  wireText,
} from "./protobuf.ts";

/** `CortexStepType` values the CLI writes for a conversation's turns. */
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;
const SYSTEM_MESSAGE = 101;
const GENERIC = 132;

/** `CortexStepStatus`: a tool step that finished, or one that failed. */
const DONE = 3;
const ERROR = 7;

/** Statuses of a step the CLI is still writing, so a resume waits for it. */
const UNFINISHED = new Set([1, 2, 8, 9, 11]);

/** `StopReason` names by number, from the CLI's own descriptor. */
const STOP_REASONS: Readonly<Record<number, string>> = {
  1: "incomplete",
  3: "max_tokens",
  4: "min_log_prob",
  5: "max_newlines",
  6: "exit_scope",
  7: "nonfinite_logit_or_prob",
  8: "first_non_whitespace_line",
  9: "partial",
  11: "content_filter",
  12: "non_insertion",
  13: "error",
  14: "improper_format",
  15: "other",
  16: "client_canceled",
  17: "client_tool_parse_error",
  18: "client_stream_error",
  19: "client_looping",
  20: "client_invalid_message_order",
};

const BOT: Participant = { platform: "cli", name: "antigravity", isBot: true };

/** What `conversation_summaries` knows about one conversation. */
interface Summary {
  readonly title?: string;
  readonly cwd?: string;
  readonly parent?: string;
}

/** One row of a conversation's `steps` table. */
interface Step {
  readonly type: number;
  readonly status: number;
  readonly fields: readonly WireField[];
  /** Type, status and payload hash, so a resume sees a step rewritten in place. */
  readonly digest: string;
}

/** The conversation every message of one database belongs to. */
interface Conversation {
  readonly id: string;
  readonly context: Readonly<Record<string, string>>;
}

/**
 * The first workspace, since the CLI stores them as a JSON array of `file:` URIs.
 * @param value - The `workspace_uris` column.
 * @returns {string | undefined} An absolute path, or nothing for a remote or missing workspace.
 */
function workspace(value: unknown): string | undefined {
  try {
    const uris = parseJson(scalarText(value) ?? "[]");
    const first: unknown = Array.isArray(uris) ? uris[0] : undefined;
    return typeof first === "string" ? fileURLToPath(first) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Titles, working directories and parents by conversation id.
 * @param path - `conversation_summaries.db`.
 * @returns {Promise<Readonly<Record<string, Summary>>>} Empty when missing or unreadable.
 */
async function summaries(path: string): Promise<Readonly<Record<string, Summary>>> {
  if (!existsSync(path)) return {};
  const db = await openDatabase(path).catch(() => undefined);
  if (!db) return {};
  try {
    const rows = db
      .prepare(
        "SELECT conversation_id AS id, title, workspace_uris AS uris, parent_conversation_id AS parent FROM conversation_summaries",
      )
      .all();
    return Object.fromEntries(
      rows.map((row) => [
        scalarText(row.id) ?? "",
        {
          title: scalarText(row.title) || undefined,
          cwd: workspace(row.uris),
          parent: scalarText(row.parent) || undefined,
        },
      ]),
    );
  } catch {
    return {};
  } finally {
    db.close();
  }
}

/**
 * The context every message of a conversation carries.
 * @param summary - Its row in the summaries database.
 * @returns {Record<string, string>} `title`, `cwd` and `parentSessionId` when recorded.
 */
function contextOf(summary: Readonly<Summary> | undefined): Record<string, string> {
  const context: Record<string, string> = {};
  if (summary?.title) context.title = summary.title;
  if (summary?.cwd) context.cwd = summary.cwd;
  if (summary?.parent) context.parentSessionId = summary.parent;
  return context;
}

/**
 * When a step happened, from `metadata.created_at`.
 * @param step - The decoded step.
 * @returns {number | undefined} Epoch milliseconds, or nothing when the CLI left it out.
 */
function createdAt(step: Readonly<Step>): number | undefined {
  const time = wireMessage(wireMessage(step.fields, 5), 1);
  const seconds = wireNumber(time, 1);
  if (seconds === undefined) return undefined;
  return seconds * 1000 + Math.floor((wireNumber(time, 2) ?? 0) / 1_000_000);
}

/**
 * The prompt as the user sent it, from `user_response`.
 * @param input - `CortexStepUserInput`.
 * @returns {Block[]} One text block, or none for an empty prompt.
 */
function userBlocks(input: readonly WireField[]): Block[] {
  const text = wireText(input, 2);
  return text ? [{ type: "text", text }] : [];
}

/**
 * One tool call as the model asked for it.
 * @param call - `ChatToolCall`.
 * @returns {Block} A `tool_call` block.
 */
function toolCall(call: readonly WireField[]): Block {
  return {
    type: "tool_call",
    toolName: wireText(call, 2) ?? "",
    toolCallId: wireText(call, 1) ?? "",
    toolInput: wireText(call, 3) ?? "",
  };
}

/**
 * Why a reply ended, when it didn't end on its own or on a tool call.
 * @param response - `CortexStepPlannerResponse`.
 * @returns {Block[]} One `stop` block, or nothing.
 */
function stopBlocks(response: readonly WireField[]): Block[] {
  const reason = wireNumber(response, 12);
  if (reason === undefined) return [];
  const stopReason = STOP_REASONS[reason];
  return stopReason ? [{ type: "stop", stopReason }] : [];
}

/**
 * Thinking, the reply and its tool calls, in the order the model produced them.
 * @param response - `CortexStepPlannerResponse`.
 * @returns {Block[]} The blocks.
 */
function plannerBlocks(response: readonly WireField[]): Block[] {
  const thinking = wireText(response, 3);
  const text = wireText(response, 1) ?? wireText(response, 8);
  return [
    ...(thinking ? [{ type: "thinking" as const, text: thinking }] : []),
    ...(text ? [{ type: "text" as const, text }] : []),
    ...wireMessages(response, 7).map(toolCall),
    ...stopBlocks(response),
  ];
}

/**
 * The text of `CortexErrorDetails`, the user's version first.
 * @param details - The error.
 * @returns {string | undefined} The message, or nothing when it has none.
 */
function errorText(details: readonly WireField[]): string | undefined {
  return wireText(details, 1) ?? wireText(details, 2) ?? wireText(details, 3);
}

/**
 * An error the CLI showed the user ended the turn. Retries it only logged did not, so they go.
 * @param error - `CortexStepErrorMessage`.
 * @returns {Block[]} One `stop` block, or nothing for a retry.
 */
function errorBlocks(error: readonly WireField[]): Block[] {
  if (wireNumber(error, 5) !== 1) return [];
  const text = errorText(wireMessage(error, 3));
  return [{ type: "stop", stopReason: "error", ...(text ? { text } : {}) }];
}

/**
 * Whether a tool step failed. A status that is neither done nor failed says nothing.
 * @param status - `CortexStepStatus`.
 * @returns {{ isError?: boolean }} The flag, or nothing.
 */
function outcome(status: number): { isError?: boolean } {
  if (status === DONE) return { isError: false };
  return status === ERROR ? { isError: true } : {};
}

/**
 * A finished tool step: the result the model saw, or the error it got instead.
 * @param step - A `GENERIC` step.
 * @returns {Block[]} One `tool_result` block, or nothing for a step without a call.
 */
function toolBlocks(step: Readonly<Step>): Block[] {
  const call = wireMessage(wireMessage(step.fields, 5), 4);
  const toolCallId = wireText(call, 1);
  if (!toolCallId) return [];
  const result = wireText(wireMessage(wireMessage(step.fields, 140), 2), 1);
  const toolName = wireText(call, 2);
  return [
    {
      type: "tool_result",
      toolCallId,
      text: result ?? errorText(wireMessage(step.fields, 31)) ?? "",
      ...(toolName ? { toolName } : {}),
      ...outcome(step.status),
    },
  ];
}

/**
 * A note the CLI put in the conversation, such as a background task finishing.
 * @param message - `CortexStepSystemMessage`.
 * @returns {Block[]} One text block, or none.
 */
function systemBlocks(message: readonly WireField[]): Block[] {
  const text = wireText(message, 1);
  return text ? [{ type: "text", text }] : [];
}

/**
 * The role and blocks of one step, or nothing for a step that isn't part of the transcript.
 * @param step - The decoded step.
 * @returns {readonly [Message["role"], Block[]] | undefined} What the message holds.
 */
function turnOf(step: Readonly<Step>): readonly [Message["role"], Block[]] | undefined {
  switch (step.type) {
    case USER_INPUT:
      return ["user", userBlocks(wireMessage(step.fields, 19))];
    case PLANNER_RESPONSE:
      return ["assistant", plannerBlocks(wireMessage(step.fields, 20))];
    case ERROR_MESSAGE:
      return ["assistant", errorBlocks(wireMessage(step.fields, 24))];
    case SYSTEM_MESSAGE:
      return ["user", systemBlocks(wireMessage(step.fields, 114))];
    case GENERIC:
      return ["tool", toolBlocks(step)];
    default:
      return undefined;
  }
}

/**
 * Last write to a conversation. An empty WAL is just a reader opening it.
 * @param path - The conversation database.
 * @returns {number} Epoch milliseconds, or zero for a file that is gone.
 */
function writtenAt(path: string): number {
  const times = ["", "-wal"].map((suffix) => {
    const stats = statSync(path + suffix, { throwIfNoEntry: false });
    return stats && (suffix === "" || stats.size > 0) ? stats.mtimeMs : 0;
  });
  return Math.max(...times);
}

/**
 * Opens a conversation, skipping a broken file instead of failing the whole archive.
 * @param path - The conversation database.
 * @returns {Promise<DatabaseSync | undefined>} The database, or nothing without `steps`.
 */
async function openSteps(path: string): Promise<DatabaseSync | undefined> {
  const db = await openDatabase(path).catch(() => undefined);
  if (!db || hasSteps(db)) return db;
  db.close();
  return undefined;
}

/** Every column a conversation is read from, so a different schema fails before any step. */
const STEPS = "SELECT step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx";

/**
 * Whether the steps query compiles. A non-SQLite file or another schema fails here.
 * @param db - An open database.
 * @returns {boolean} Whether the conversation can be read.
 */
function hasSteps(db: Readonly<DatabaseSync>): boolean {
  try {
    db.prepare(STEPS);
    return true;
  } catch {
    return false;
  }
}

/**
 * The steps of one conversation in order, decoded as they are read.
 * @param db - An open conversation database.
 * @yields {Step} Each step.
 */
function* steps(db: Readonly<DatabaseSync>): Generator<Step> {
  for (const row of db.prepare(STEPS).iterate()) {
    const payload = row.payload instanceof Uint8Array ? row.payload : new Uint8Array();
    const hash = createHash("sha256").update(payload).digest("base64url").slice(0, 22);
    yield {
      type: Number(row.type),
      status: Number(row.status),
      fields: wireFields(payload),
      digest: `${String(row.type)}:${String(row.status)}:${hash}`,
    };
  }
}

/**
 * The steps up to the first one the CLI hasn't finished writing.
 * @param db - An open conversation database.
 * @returns {Step[]} Finished steps in order.
 */
function finishedSteps(db: Readonly<DatabaseSync>): Step[] {
  const finished: Step[] = [];
  for (const step of steps(db)) {
    if (UNFINISHED.has(step.status)) break;
    finished.push(step);
  }
  return finished;
}

/** Antigravity CLI conversations: a SQLite file of protobuf steps each. */
export class AntigravitySource implements Source {
  name = "antigravity";
  private dataDir: string;
  private user: Participant;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? join(home(), ".gemini", "antigravity-cli");
    this.user = { platform: "cli", name: osUser() };
  }

  available(): boolean {
    return existsSync(join(this.dataDir, "conversations"));
  }

  /**
   * One database per conversation, listed without opening any.
   * @returns {Promise<SourceFile[]>} The databases, oldest write first.
   */
  files(): Promise<SourceFile[]> {
    const directory = join(this.dataDir, "conversations");
    const names = existsSync(directory) ? readdirSync(directory) : [];
    const files = names
      .filter((name) => name.endsWith(".db"))
      .flatMap((name) => {
        const path = join(directory, name);
        const stats = statSync(path, { throwIfNoEntry: false });
        if (!stats?.isFile()) return [];
        const sessionId = name.slice(0, -3);
        return [{ path, sessionId, size: stats.size, mtime: writtenAt(path) }];
      });
    return Promise.resolve(files.toSorted((left, right) => left.mtime - right.mtime));
  }

  /**
   * The workspace the summaries database next to the file records.
   * @param path - Conversation database from `files()`.
   * @returns {Promise<string | undefined>} Its first workspace.
   */
  async directory(path: string): Promise<string | undefined> {
    const known = await summaries(join(dirname(dirname(path)), "conversation_summaries.db"));
    const id = basename(path, ".db");
    return Object.hasOwn(known, id) ? known[id]?.cwd : undefined;
  }

  /**
   * Steps past the position. A step rewritten before it restarts, an unfinished one waits.
   * @param path - Conversation database from `files()`.
   * @param options - Position from the last read.
   * @returns {Promise<SourceFileRead>} New messages and the next position.
   * @throws {Error} When the file is gone.
   */
  async resume(path: string, options?: SourceResumeOptions): Promise<SourceFileRead> {
    await stat(path);
    const id = basename(path, ".db");
    const known = await summaries(join(dirname(dirname(path)), "conversation_summaries.db"));
    const context = contextOf(Object.hasOwn(known, id) ? known[id] : undefined);
    const db = await openSteps(path);
    if (!db) {
      const { position, restarted } = resumeItems(undefined, options?.position);
      return { messages: [], position, restarted };
    }
    try {
      const finished = finishedSteps(db);
      const items = finished.map((step) => step.digest);
      const { start, position, restarted } = resumeItems(items, options?.position);
      const conversation = { id, context };
      const messages = finished
        .slice(start)
        .flatMap((step) => this.message(step, conversation) ?? []);
      return { messages, position, restarted };
    } finally {
      db.close();
    }
  }

  /**
   * Reads every conversation the options don't rule out, one database at a time.
   * @param options - Exact conversation, activity bound and working directory.
   * @yields {Message} Messages in step order, conversation after conversation.
   */
  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const known = await summaries(join(this.dataDir, "conversation_summaries.db"));
    for (const id of this.conversations(options, known)) {
      const context = contextOf(Object.hasOwn(known, id) ? known[id] : undefined);
      yield* this.conversation({ id, context });
    }
  }

  /**
   * Conversation ids in name order, without those the options prove irrelevant.
   * @param options - Exact conversation, activity bound and working directory.
   * @param known - Summaries by conversation id.
   * @returns {string[]} The ids to read.
   */
  private conversations(
    options: SourceReadOptions | undefined,
    known: Readonly<Record<string, Summary>>,
  ): string[] {
    const directory = join(this.dataDir, "conversations");
    if (!existsSync(directory)) return [];
    const prefix = options?.cwd === undefined ? undefined : directoryPrefix(options.cwd);
    return readdirSync(directory)
      .filter((name) => name.endsWith(".db"))
      .map((name) => name.slice(0, -3))
      .toSorted()
      .filter((id) => options?.sessionId === undefined || id === options.sessionId)
      .filter((id) => {
        const since = options?.activeSince;
        return since === undefined || writtenAt(join(directory, `${id}.db`)) >= since;
      })
      .filter((id) => {
        const cwd = Object.hasOwn(known, id) ? known[id]?.cwd : undefined;
        return prefix === undefined || cwd === undefined || inDirectory(cwd, prefix);
      });
  }

  /**
   * One conversation, a step at a time. A database the CLI is still creating gives nothing.
   * @param conversation - Its id and shared context.
   * @yields {Message} Messages in step order.
   */
  private async *conversation(conversation: Readonly<Conversation>): AsyncGenerator<Message> {
    const db = await openSteps(join(this.dataDir, "conversations", `${conversation.id}.db`));
    if (!db) return;
    try {
      for (const step of steps(db)) {
        const message = this.message(step, conversation);
        if (message) yield message;
      }
    } finally {
      db.close();
    }
  }

  private message(step: Readonly<Step>, conversation: Readonly<Conversation>): Message | undefined {
    const turn = turnOf(step);
    const timestamp = createdAt(step);
    const date = new Date(timestamp ?? Number.NaN);
    if (!turn || turn[1].length === 0 || timestamp === undefined || Number.isNaN(date.getTime())) {
      return undefined;
    }
    const [role, blocks] = turn;
    const user = role === "user" && step.type === USER_INPUT;
    return {
      source: this.name,
      sessionId: conversation.id,
      role,
      timestamp,
      timestampSource: "message",
      date: date.toISOString().slice(0, 10),
      blocks,
      channel: { platform: "cli", name: "antigravity" },
      author: user ? this.user : BOT,
      ...(Object.keys(conversation.context).length > 0 ? { context: conversation.context } : {}),
    };
  }
}
