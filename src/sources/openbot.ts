import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { directoryPrefix, inDirectory } from "../core/cwd.ts";
import { latestRow, openDatabase } from "../core/db.ts";
import { home } from "../core/env.ts";
import type {
  Block,
  Channel,
  LastSession,
  Message,
  Participant,
  Source,
  SourceReadOptions,
} from "../core/types.ts";
import { isRecord, parseJsonRecord, scalarText } from "./parsing.ts";

/** Rows carry whole message JSON, so a page stays small enough to hold. */
const WINDOW = 1000;

type Row = Readonly<Record<string, unknown>>;
type Native = Readonly<Record<string, unknown>>;

/** What `projection_agents` says about one agent. */
interface Agent {
  readonly name?: string;
  /** `workspacePath`, the `cwd` its Claude Code runs report. */
  readonly cwd?: string;
}

type Agents = Readonly<Record<string, Readonly<Agent>>>;

interface StreamScope extends SourceReadOptions {
  readonly agents: Agents;
}

interface Conditions {
  readonly sql: string;
  readonly args: readonly (string | number)[];
}

/** Last row of a page, compared as a row value so equal ordinals never repeat or vanish. */
interface Cursor {
  readonly sid: string;
  readonly position: number;
  readonly mid: string;
}

/** Everything one native message needs besides its own JSON. */
interface Origin {
  readonly sessionId: string;
  readonly channel: Readonly<Channel>;
  readonly agent?: Readonly<Participant>;
  /** The thread's agent under its own id, kept on every message of the thread. */
  readonly owner?: Readonly<Participant>;
  readonly context: Readonly<Record<string, string>>;
}

/** One OpenBot conversation table: agent threads or team channels. */
interface Stream {
  readonly tables: readonly string[];
  readonly where: string;
  readonly select: string;
  readonly messages: string;
  readonly createdAt: string;
  readonly joins: string;
  readonly agentId?: string;
  readonly filter: string;
  readonly order: string;
  readonly toMessage: (row: Row, agents: Agents) => Message | undefined;
}

function text(value: unknown): string | undefined {
  const result = scalarText(value);
  return result === "" ? undefined : result;
}

function attachmentLine(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name) ?? "attachment";
  const url = text(value.previewUrl);
  return url ? `[${name}](${url})` : name;
}

/**
 * Turns one native message into blocks: its text, then a link per attachment.
 * @param native - Parsed `message_json`, or the `message` inside a channel row.
 * @returns {Block[]} Empty when OpenBot kept nothing readable, such as encrypted reasoning.
 */
function blocksOf(native: Native): Block[] {
  const lines = Array.isArray(native.attachments)
    ? native.attachments.flatMap((item: unknown) => attachmentLine(item) ?? [])
    : [];
  const body = text(native.text);
  const parts = body === undefined ? lines : [body, ...lines];
  return parts.length > 0 ? [{ type: "text", text: parts.join("\n") }] : [];
}

/**
 * System notices such as memory saves and routing are app events, not conversation turns.
 * @param author - Native `author` of the message.
 * @returns {Message["role"] | undefined} The role, or nothing for a system notice.
 */
function roleOf(author: unknown): Message["role"] | undefined {
  if (author === "user" || author === "agent") return "user";
  return author === "assistant" ? "assistant" : undefined;
}

function contextOf(native: Native, base: Readonly<Record<string, string>>): Record<string, string> {
  const context: Record<string, string> = { ...base };
  const turnId = text(native.turnId);
  const itemType = text(native.itemType);
  const status = text(native.status);
  if (turnId) context.turnId = turnId;
  if (itemType) context.itemType = itemType;
  if (status && status !== "completed") context.status = status;
  return context;
}

function member(value: unknown): Participant | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  return name ? { platform: "openbot", platformId: text(value.id), name } : undefined;
}

function routineAuthor(native: Native): Participant | undefined {
  if (native.source !== "routine") return undefined;
  const routine = isRecord(native.routine) ? native.routine : {};
  return {
    platform: "openbot",
    platformId: text(routine.id),
    name: text(routine.name) ?? "routine",
    isBot: true,
  };
}

function agentOf(agents: Agents, id: string | undefined): Readonly<Agent> | undefined {
  return id && Object.hasOwn(agents, id) ? agents[id] : undefined;
}

function senderAgent(native: Native, agents: Agents): Participant | undefined {
  const id = text(native.senderAgentId);
  if (!id) return undefined;
  const name = agentOf(agents, id)?.name;
  return { platform: "openbot", platformId: id, name: name ?? id, isBot: true };
}

/**
 * Names who wrote a thread message: the agent itself, a routine, another agent or a member.
 * @param native - Parsed `message_json` of a thread row.
 * @param origin - Thread metadata, including its agent.
 * @param agents - Agents by id, for messages one agent sent another.
 * @returns {Participant | undefined} The author, when OpenBot recorded one.
 */
function threadAuthor(
  native: Native,
  origin: Readonly<Origin>,
  agents: Agents,
): Participant | undefined {
  if (native.author === "assistant") return origin.agent;
  if (native.author === "agent") return senderAgent(native, agents);
  return routineAuthor(native) ?? member(native.senderMember);
}

function message(
  native: Native,
  origin: Readonly<Origin>,
  author: Readonly<Participant> | undefined,
): Message | undefined {
  const role = roleOf(native.author);
  const timestamp = Date.parse(text(native.createdAt) ?? "");
  const blocks = blocksOf(native);
  if (!role || !Number.isFinite(timestamp) || blocks.length === 0) return undefined;
  return {
    source: "openbot",
    sessionId: origin.sessionId,
    role,
    timestamp,
    timestampSource: "message",
    date: new Date(timestamp).toISOString().slice(0, 10),
    blocks,
    context: contextOf(native, origin.context),
    channel: origin.channel,
    ...(author ? { author } : {}),
    ...(origin.owner ? { owner: origin.owner } : {}),
  };
}

function threadContext(row: Row): Record<string, string> {
  const context: Record<string, string> = {};
  for (const key of ["title", "provider", "providerSessionId", "model"]) {
    const value = text(row[key]);
    if (value) context[key] = value;
  }
  return context;
}

function ownerOf(agentId: string | undefined, name: string | undefined): Participant | undefined {
  return agentId
    ? { platform: "openbot", platformId: agentId, name: name ?? agentId, isBot: true }
    : undefined;
}

function threadMessage(row: Row, agents: Agents): Message | undefined {
  const native = parseJsonRecord(scalarText(row.body) ?? "");
  const sessionId = text(row.sid);
  if (!native || !sessionId) return undefined;
  const agentId = text(row.agentId);
  const { name, cwd } = agentOf(agents, agentId) ?? {};
  const origin: Origin = {
    sessionId,
    channel: { platform: "openbot", platformId: agentId, name: name ?? agentId, type: "thread" },
    agent: { platform: "openbot", platformId: agentId, name: name ?? "openbot", isBot: true },
    owner: ownerOf(agentId, name),
    context: { ...threadContext(row), ...(cwd ? { cwd } : {}) },
  };
  return message(native, origin, threadAuthor(native, origin, agents));
}

function channelAuthor(value: unknown): Participant | undefined {
  const author = member(value);
  if (!author || !isRecord(value) || value.kind === "member") return author;
  return { ...author, isBot: true };
}

function channelMessage(row: Row): Message | undefined {
  const outer = parseJsonRecord(scalarText(row.body) ?? "");
  const sessionId = text(row.sid);
  if (!outer || !isRecord(outer.message) || !sessionId) return undefined;
  const taskId = text(outer.taskId);
  const origin: Origin = {
    sessionId,
    channel: { platform: "openbot", platformId: sessionId, name: text(row.name), type: "channel" },
    context: taskId ? { taskId } : {},
  };
  return message(outer.message, origin, channelAuthor(outer.author));
}

const THREADS: Stream = {
  tables: [
    "projection_thread_messages",
    "projection_threads",
    "projection_turns",
    "projection_provider_sessions",
  ],
  where: "1",
  select: `m.thread_id AS sid, m.ordinal AS position, m.message_id AS mid, m.message_json AS body,
      t.agent_id AS agentId, t.title AS title, p.provider AS provider,
      p.external_session_id AS providerSessionId, p.model AS model`,
  messages: "projection_thread_messages m",
  createdAt: "json_extract(m.message_json, '$.createdAt')",
  agentId: "t.agent_id",
  joins: `JOIN projection_threads t ON t.thread_id = m.thread_id
      LEFT JOIN projection_turns u ON u.turn_id = m.turn_id
      LEFT JOIN projection_provider_sessions p ON p.id = u.provider_session_id`,
  filter: "m.thread_id",
  order: "m.thread_id, m.ordinal, m.message_id",
  toMessage: threadMessage,
};

/** Replaced channel revisions still sit in the agent's thread. */
const STREAMS: readonly Stream[] = [
  THREADS,
  {
    tables: ["projection_channel_messages", "projection_channels"],
    where: "coalesce(json_extract(c.message_json, '$.superseded'), 0) <> 1",
    select: `c.channel_id AS sid, c.sequence AS position, c.message_id AS mid, c.message_json AS body,
      json_extract(h.channel_json, '$.name') AS name`,
    messages: "projection_channel_messages c",
    createdAt: "json_extract(c.message_json, '$.message.createdAt')",
    joins: "JOIN projection_channels h ON h.channel_id = c.channel_id",
    filter: "c.channel_id",
    order: "c.channel_id, c.sequence, c.message_id",
    toMessage: (row) => channelMessage(row),
  },
];

function conditions(
  db: Readonly<DatabaseSync>,
  stream: Readonly<Stream>,
  scope: StreamScope,
): Conditions {
  const predicates = [stream.where];
  const args: (string | number)[] = [];
  if (scope.sessionId !== undefined) {
    predicates.push(`${stream.filter} = ?`);
    args.push(scope.sessionId);
  }
  if (scope.activeSince !== undefined) {
    /** The first page of an active session can predate the cutoff. */
    const row = db
      .prepare(
        `SELECT json_group_array(DISTINCT ${stream.filter}) AS ids FROM ${stream.messages}
         WHERE ${predicates.join(" AND ")}
           AND coalesce(round(unixepoch(${stream.createdAt}, 'subsec') * 1000) >= ?, 1)`,
      )
      .get(...args, scope.activeSince);
    predicates.push(`${stream.filter} IN (SELECT value FROM json_each(?))`);
    args.push(String(row?.ids));
  }
  if (stream.agentId && scope.cwd !== undefined) {
    const prefix = directoryPrefix(scope.cwd);
    const elsewhere = Object.entries(scope.agents).flatMap(([id, agent]) =>
      agent.cwd && !inDirectory(agent.cwd, prefix) ? [id] : [],
    );
    predicates.push(`${stream.agentId} NOT IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(elsewhere));
  }
  return { sql: predicates.join(" AND "), args };
}

function cursorOf(row: Row | undefined): Cursor | undefined {
  const sid = text(row?.sid);
  const mid = text(row?.mid);
  const position = Number(row?.position);
  return sid && mid && Number.isFinite(position) ? { sid, position, mid } : undefined;
}

function tables(db: Readonly<DatabaseSync>): ReadonlySet<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.flatMap((row) => scalarText(row.name) ?? []));
}

function agentsOf(db: Readonly<DatabaseSync>, present: boolean): Agents {
  const agents: Record<string, Agent> = {};
  if (!present) return agents;
  const rows = db
    .prepare(`SELECT agent_id AS id, json_extract(agent_json, '$.name') AS name,
    json_extract(agent_json, '$.workspacePath') AS cwd FROM projection_agents`)
    .all();
  for (const row of rows) {
    const id = scalarText(row.id);
    const name = text(row.name);
    const cwd = text(row.cwd);
    if (id && (name || cwd)) agents[id] = { ...(name ? { name } : {}), ...(cwd ? { cwd } : {}) };
  }
  return agents;
}

function appData(): string {
  if (process.platform === "darwin") return join(home(), "Library", "Application Support");
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA;
    return roaming && isAbsolute(roaming) ? roaming : join(home(), "AppData", "Roaming");
  }
  const config = process.env.XDG_CONFIG_HOME;
  return config && isAbsolute(config) ? config : join(home(), ".config");
}

/**
 * OpenBot agent threads and team channels, one session each. Tool calls stay with the provider:
 * `providerSessionId` is the Codex or Claude Code session id, and for Pi its session file.
 */
export class OpenBotSource implements Source {
  name = "openbot";
  private dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? join(appData(), "OpenBot", "openbot.db");
  }

  available(): boolean {
    return existsSync(this.dbPath);
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    const db = await openDatabase(this.dbPath);
    try {
      const known = tables(db);
      const agents = agentsOf(db, known.has("projection_agents"));
      for (const stream of STREAMS) {
        if (stream.tables.every((table) => known.has(table)))
          yield* this.stream(db, stream, { ...options, agents });
      }
    } finally {
      db.close();
    }
  }

  /**
   * Threads inherit their agent's workspace. Channels have none.
   * @param cwd - Absolute directory.
   * @param exclude - Thread to skip.
   * @returns {Promise<LastSession | undefined>} Newest match.
   */
  async lastSession(cwd: string, exclude?: string): Promise<LastSession | undefined> {
    const db = await openDatabase(this.dbPath);
    try {
      const known = tables(db);
      if (!known.has("projection_agents") || !THREADS.tables.every((table) => known.has(table))) {
        return undefined;
      }
      const messages = db.prepare(`
        SELECT ${THREADS.select} FROM ${THREADS.messages} ${THREADS.joins}
        WHERE ${THREADS.filter} = ?`);
      return latestRow(db, {
        source: this.name,
        cwd,
        exclude,
        readable: (id) => messages.iterate(id).some((row) => threadMessage(row, {}) !== undefined),
        sql: `SELECT t.thread_id AS id, round(unixepoch(t.updated_at, 'subsec') * 1000) AS updatedAt,
                CASE WHEN json_valid(a.agent_json) THEN json_extract(a.agent_json, '$.workspacePath') END AS cwd
              FROM projection_threads t JOIN projection_agents a ON a.agent_id = t.agent_id
              ORDER BY updatedAt DESC, id ASC`,
      });
    } finally {
      db.close();
    }
  }

  private async *stream(
    db: Readonly<DatabaseSync>,
    stream: Readonly<Stream>,
    scope: StreamScope,
  ): AsyncGenerator<Message> {
    const filter = conditions(db, stream, scope);
    let cursor: Cursor | undefined;
    while (true) {
      const args = [
        ...filter.args,
        ...(cursor ? [cursor.sid, cursor.position, cursor.mid] : []),
        WINDOW,
      ];
      const after = cursor ? ` AND (${stream.order}) > (?, ?, ?)` : "";
      const sql = `SELECT ${stream.select} FROM ${stream.messages} ${stream.joins}
        WHERE ${filter.sql}${after} ORDER BY ${stream.order} LIMIT ?`;
      const rows = db.prepare(sql).all(...args);
      for (const row of rows) {
        const result = stream.toMessage(row, scope.agents);
        if (result) yield result;
      }
      cursor = cursorOf(rows.at(-1));
      if (!cursor || rows.length < WINDOW) return;
    }
  }
}
