import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Message } from "../../src/core/types.ts";
import { create, listSourceSessions, readSourceSession } from "../../src/index.ts";
import { GrokSource, sessionIdFromDirectory } from "../../src/sources/grok.ts";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/* Where a fixture session lives: `<root>/<project>/<id>`. */
interface SessionDir {
  readonly root: string;
  readonly project: string;
  readonly id: string;
}

function writeSession(at: SessionDir, lines: readonly unknown[], summary?: unknown): string {
  const sessionDir = join(at.root, at.project, at.id);
  mkdirSync(sessionDir, { recursive: true });
  const chat = join(sessionDir, "chat_history.jsonl");
  writeFileSync(chat, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  if (summary !== undefined) {
    writeFileSync(join(sessionDir, "summary.json"), JSON.stringify(summary));
  }
  return chat;
}

interface Update {
  readonly at: string;
  readonly update: Readonly<Record<string, unknown>>;
  /** `false` leaves the agent time out, a string writes it as raw digits. */
  readonly agentMs?: false | string;
}

function writeUpdates(at: SessionDir, updates: readonly Update[]) {
  const { root, project, id } = at;
  const lines = updates.map(({ at, update, agentMs }) => {
    const ms = Date.parse(at);
    const line = JSON.stringify({
      timestamp: Math.floor(ms / 1000) + 1,
      method: "session/update",
      params: {
        sessionId: id,
        update,
        _meta:
          agentMs === false ? { eventId: `${id}-1` } : { eventId: `${id}-1`, agentTimestampMs: ms },
      },
    });
    return typeof agentMs === "string"
      ? line.replace(`"agentTimestampMs":${ms}`, `"agentTimestampMs":${agentMs}`)
      : line;
  });
  writeFileSync(join(root, project, id, "updates.jsonl"), `${lines.join("\n")}\n`);
}

const chunk = (kind: string, text: string) => ({
  sessionUpdate: kind,
  content: { type: "text", text },
});

async function collect(source: Readonly<GrokSource>, sessionId?: string): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of source.read(sessionId === undefined ? undefined : { sessionId })) {
    messages.push(message);
  }
  return messages;
}

describe("GrokSource", () => {
  it("keeps the directory name for this platform, including a backslash on POSIX", async () => {
    expect(sessionIdFromDirectory(join("project", "session-1"))).toBe("session-1");
    if (sep !== "/") return;
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const id = String.raw`run\alpha`;
    const sessionDir = join(directory, "project", id);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "chat_history.jsonl"),
      `${JSON.stringify({ type: "user", content: [{ type: "text", text: "kept" }] })}\r\n`,
    );
    const source = new GrokSource(directory);
    const messages = await collect(source, id);
    expect(messages.map((message) => message.sessionId)).toEqual([id]);
    expect(messages[0]).toMatchObject({ blocks: [{ type: "text", text: "kept" }] });
  });

  it("normalizes chat history and skips injected openers in the snippet", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const action = { type: "search", query: "pi" };
    const chat = writeSession(
      { root: directory, project: "project", id: "session-1" },
      [
        { type: "system", content: "secret system" },
        { type: "user", content: [{ type: "text", text: "<user_info> OS Version" }] },
        {
          type: "user",
          synthetic_reason: "system_reminder",
          content: [{ type: "text", text: "<system-reminder> rules" }],
        },
        { type: "user", prompt_index: 0, content: [{ type: "text", text: "fix the build" }] },
        { type: "reasoning", summary: [], encrypted_content: "ciphertext", status: "completed" },
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "look at the script" }],
          encrypted_content: "more ciphertext",
          status: "completed",
        },
        {
          type: "assistant",
          content: "",
          tool_calls: [{ id: "call-1", name: "read_file", arguments: '{ "target_file": "a.ts" }' }],
        },
        {
          type: "tool_result",
          tool_call_id: "call-1",
          content: "export const a = 1",
          images: [{ type: "image", url: "data:image/png;base64,aaaa" }],
        },
        {
          type: "backend_tool_call",
          kind: {
            tool_type: "x_search",
            name: "x_keyword_search",
            id: "xs-1",
            call_id: "xs_call",
            input: '{"query":"pi"}',
          },
        },
        {
          type: "backend_tool_call",
          kind: { tool_type: "web_search", id: "ws-1", status: "completed", action },
        },
      ],
      {
        created_at: "2026-09-01T00:00:00.000Z",
        updated_at: "2026-09-01T12:00:00.000Z",
        last_active_at: "2026-09-02T00:00:00.000Z",
        num_messages: 99,
        info: { id: "session-1" },
      },
    );
    writeFileSync(join(directory, "project", "prompt_history.jsonl"), '{"type":"user"}\n');
    writeFileSync(
      join(directory, "project", "session-1", "events.jsonl"),
      `${JSON.stringify({ type: "user", content: [{ type: "text", text: "event" }] })}\n`,
    );
    writeFileSync(chat, `not json\n${readFileSync(chat, "utf8")}`);

    const source = new GrokSource(directory);
    const messages = await collect(source);
    expect(
      messages.map((message) => [message.role, message.blocks.map((block) => block.type)]),
    ).toEqual([
      ["user", ["text"]],
      ["user", ["text"]],
      ["user", ["text"]],
      ["assistant", ["thinking"]],
      ["assistant", ["tool_call"]],
      ["tool", ["tool_result"]],
      ["assistant", ["tool_call"]],
      ["assistant", ["tool_call"]],
    ]);
    expect(JSON.stringify(messages)).not.toContain("secret system");
    expect(JSON.stringify(messages)).not.toContain("ciphertext");
    expect(JSON.stringify(messages)).not.toContain("event");
    expect(messages[1]).toMatchObject({ context: { syntheticReason: "system_reminder" } });
    expect(messages[3]).toMatchObject({
      blocks: [{ type: "thinking", text: "look at the script" }],
    });
    expect(messages[4]).toMatchObject({
      author: { platform: "cli", name: "grok", isBot: true },
      blocks: [
        {
          type: "tool_call",
          toolName: "read_file",
          toolCallId: "call-1",
          toolInput: '{ "target_file": "a.ts" }',
        },
      ],
    });
    expect(messages[5]).toMatchObject({
      blocks: [
        {
          type: "tool_result",
          toolCallId: "call-1",
          text: "export const a = 1\ndata:image/png;base64,aaaa",
        },
      ],
    });
    expect(messages[6]).toMatchObject({
      blocks: [
        {
          type: "tool_call",
          toolName: "x_keyword_search",
          toolCallId: "xs-1",
          toolInput: '{"query":"pi"}',
        },
      ],
    });
    expect(messages[7]).toMatchObject({
      blocks: [
        {
          type: "tool_call",
          toolName: "web_search",
          toolCallId: "ws-1",
          toolInput: JSON.stringify(action),
        },
      ],
    });
    expect(messages[0]).toMatchObject({
      source: "grok",
      sessionId: "session-1",
      timestamp: Date.parse("2026-09-01T00:00:00.000Z"),
      timestampSource: "session",
      channel: { platform: "cli", name: "grok" },
    });
    expect(messages[1]).toMatchObject({ timestamp: Date.parse("2026-09-01T00:00:00.000Z") });
    expect(messages[7]).toMatchObject({ timestamp: Date.parse("2026-09-02T00:00:00.000Z") });

    const page = await listSourceSessions(source, { offset: 0, limit: 10 });
    expect(page.sessions).toEqual([
      expect.objectContaining({ id: "session-1", snippet: "fix the build", messageCount: 8 }),
    ]);
    const filtered = await readSourceSession(source, "session-1", {
      offset: 0,
      limit: 20,
      range: {
        since: Date.parse("2026-09-01T00:00:00.000Z"),
        until: Date.parse("2026-09-02T00:00:00.000Z"),
      },
    });
    expect(filtered.total).toBe(8);
    expect(filtered.messages).toEqual([]);
  });

  it("dates messages from updates.jsonl so a time window finds them", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "dated" },
      [
        { type: "user", content: [{ type: "text", text: "<user_info> OS Version" }] },
        {
          type: "user",
          content: [{ type: "text", text: "<user_query>\nfix the build\n</user_query>" }],
        },
        { type: "reasoning", summary: [{ type: "summary_text", text: "check the script" }] },
        {
          type: "assistant",
          content: "Reading it.",
          tool_calls: [{ id: "call-1", name: "read_file", arguments: "{}" }],
        },
        { type: "tool_result", tool_call_id: "call-1", content: "export const a = 1" },
        {
          type: "user",
          synthetic_reason: "system_reminder",
          content: [{ type: "text", text: "<system-reminder> rules" }],
        },
        { type: "backend_tool_call", kind: { tool_type: "web_search", id: "ws-1", input: "pi" } },
        { type: "assistant", content: "Fixed it. Run the build again." },
      ],
      {
        created_at: "2026-09-30T08:00:00.000Z",
        last_active_at: "2026-09-30T08:10:00.000Z",
      },
    );
    writeUpdates({ root: directory, project: "project", id: "dated" }, [
      { at: "2026-09-30T08:01:00.000Z", update: chunk("user_message_chunk", "fix the build") },
      { at: "2026-09-30T08:01:02.000Z", update: chunk("agent_thought_chunk", "check the script") },
      { at: "2026-09-30T08:01:03.000Z", update: chunk("agent_message_chunk", "Reading") },
      { at: "2026-09-30T08:01:03.500Z", update: chunk("agent_message_chunk", " it.") },
      {
        at: "2026-09-30T08:01:04.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "read_file" },
      },
      {
        at: "2026-09-30T08:01:09.000Z",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" },
      },
      {
        at: "2026-09-30T08:01:20.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "ws-1", title: "web_search" },
      },
      { at: "2026-09-30T08:01:30.000Z", update: chunk("agent_message_chunk", "Fixed it.") },
      { at: "2026-09-30T08:01:31.000Z", update: chunk("agent_message_chunk", " Run the build") },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(
      messages.map((message) => [
        new Date(message.timestamp).toISOString(),
        message.timestampSource,
      ]),
    ).toEqual([
      ["2026-09-30T08:00:00.000Z", "session"],
      ["2026-09-30T08:01:00.000Z", "message"],
      ["2026-09-30T08:01:02.000Z", "message"],
      ["2026-09-30T08:01:03.000Z", "message"],
      ["2026-09-30T08:01:09.000Z", "message"],
      ["2026-09-30T08:01:09.000Z", "session"],
      ["2026-09-30T08:01:20.000Z", "message"],
      ["2026-09-30T08:01:30.000Z", "message"],
    ]);
    const window = await readSourceSession(new GrokSource(directory), "dated", {
      offset: 0,
      limit: 20,
      range: {
        since: Date.parse("2026-09-30T08:01:00.000Z"),
        until: Date.parse("2026-09-30T08:02:00.000Z"),
      },
    });
    expect(window.indices).toEqual([1, 2, 3, 4, 6, 7]);
    expect(window.inferredExcluded).toBe(2);
    const sessions = await create("grok", { path: directory }).list();
    expect(sessions[0]).toMatchObject({
      createdAt: Date.parse("2026-09-30T08:00:00.000Z"),
      updatedAt: Date.parse("2026-09-30T08:10:00.000Z"),
    });
  });

  it("matches only the chunk that opens a run and falls back to the write second", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "runs" },
      [
        { type: "assistant", content: "one two" },
        { type: "assistant", content: " two" },
        { type: "assistant", content: "three" },
        { type: "assistant", content: "four" },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "runs" }, [
      { at: "2026-09-30T08:05:00.000Z", update: chunk("agent_message_chunk", "one") },
      { at: "2026-09-30T08:05:01.000Z", update: chunk("agent_message_chunk", " two") },
      { at: "2026-09-30T08:06:00.000Z", update: { sessionUpdate: "turn_completed" } },
      {
        at: "2026-09-30T08:07:00.250Z",
        update: chunk("agent_message_chunk", "three"),
        agentMs: false,
      },
      { at: "2026-09-30T08:08:00.000Z", update: { sessionUpdate: "turn_completed" } },
      {
        at: "2026-09-30T08:09:00.000Z",
        update: chunk("agent_message_chunk", "four"),
        agentMs: "99999999999999999999",
      },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(
      messages.map((message) => [
        new Date(message.timestamp).toISOString(),
        message.timestampSource,
      ]),
    ).toEqual([
      ["2026-09-30T08:05:00.000Z", "message"],
      ["2026-09-30T08:05:00.000Z", "session"],
      ["2026-09-30T08:07:01.000Z", "message"],
      ["2026-09-30T08:09:01.000Z", "message"],
    ]);
  });

  it("reads a session as before when updates.jsonl can't be opened", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "locked" },
      [{ type: "assistant", content: "hi" }],
      {
        created_at: "2026-09-30T08:00:00.000Z",
      },
    );
    mkdirSync(join(directory, "project", "locked", "updates.jsonl"));

    const messages = await collect(new GrokSource(directory));
    expect(messages).toMatchObject([
      { timestamp: Date.parse("2026-09-30T08:00:00.000Z"), timestampSource: "session" },
    ]);
  });

  it("leaves text a rewind repeated undated and keeps the rest", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "rewound" },
      [
        { type: "user", prompt_index: 0, content: [{ type: "text", text: "fix the build" }] },
        {
          type: "assistant",
          content: "On it.",
          tool_calls: [{ id: "call-kept", name: "bash", arguments: "{}" }],
        },
        { type: "tool_result", tool_call_id: "call-kept", content: "ok" },
        { type: "user", prompt_index: 1, content: [{ type: "text", text: "same" }] },
        { type: "assistant", content: "Sure." },
        { type: "user", prompt_index: 2, content: [{ type: "text", text: "same" }] },
        { type: "assistant", content: "Again?" },
        { type: "user", prompt_index: 3, content: [{ type: "text", text: "new" }] },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    const at = (time: string, kind: string, text: string): Update => ({
      at: `2026-09-30T${time}.000Z`,
      update: chunk(kind, text),
    });
    writeUpdates({ root: directory, project: "project", id: "rewound" }, [
      at("08:01:00", "user_message_chunk", "fix the build"),
      at("08:01:05", "agent_message_chunk", "On it."),
      at("08:05:00", "user_message_chunk", "fix the build"),
      at("08:05:05", "agent_message_chunk", "On it."),
      {
        at: "2026-09-30T08:05:06.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "call-kept", title: "bash" },
      },
      {
        at: "2026-09-30T08:05:09.000Z",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-kept", status: "completed" },
      },
      at("08:06:00", "user_message_chunk", "same"),
      at("08:06:05", "agent_message_chunk", "Sure."),
      at("08:06:30", "user_message_chunk", "same"),
      at("08:06:35", "agent_message_chunk", "Again?"),
      at("08:07:00", "user_message_chunk", "same"),
      { at: "2026-09-30T08:07:30.000Z", update: { sessionUpdate: "turn_completed" } },
      at("08:08:00", "user_message_chunk", "new"),
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(
      messages.map((message) => [
        new Date(message.timestamp).toISOString(),
        message.timestampSource,
      ]),
    ).toEqual([
      ["2026-09-30T08:00:00.000Z", "session"],
      ["2026-09-30T08:05:06.000Z", "message"],
      ["2026-09-30T08:05:09.000Z", "message"],
      ["2026-09-30T08:05:09.000Z", "session"],
      ["2026-09-30T08:06:05.000Z", "message"],
      ["2026-09-30T08:06:05.000Z", "session"],
      ["2026-09-30T08:06:35.000Z", "message"],
      ["2026-09-30T08:08:00.000Z", "message"],
    ]);
  });

  it("dates a chunk too long to keep from its opening", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const long = `same${"y".repeat(70_000)}.`;
    writeSession(
      { root: directory, project: "project", id: "long-chunk" },
      [
        { type: "assistant", content: "same" },
        { type: "assistant", content: long },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "long-chunk" }, [
      { at: "2026-09-30T08:01:00.000Z", update: chunk("agent_message_chunk", "same") },
      { at: "2026-09-30T08:01:30.000Z", update: { sessionUpdate: "turn_completed" } },
      { at: "2026-09-30T08:02:00.000Z", update: chunk("agent_message_chunk", long) },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(
      messages.map((message) => [
        new Date(message.timestamp).toISOString(),
        message.timestampSource,
      ]),
    ).toEqual([
      ["2026-09-30T08:01:00.000Z", "message"],
      ["2026-09-30T08:02:00.000Z", "message"],
    ]);
  });

  it("leaves text undated next to a long chunk it can't read", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const long = `same${"y".repeat(70_000)}.`;
    writeSession(
      { root: directory, project: "project", id: "opaque" },
      [
        { type: "assistant", content: "same" },
        { type: "assistant", content: long },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "opaque" }, [
      { at: "2026-09-30T08:01:00.000Z", update: chunk("agent_message_chunk", "same") },
      { at: "2026-09-30T08:01:30.000Z", update: { sessionUpdate: "turn_completed" } },
      {
        at: "2026-09-30T08:02:00.000Z",
        update: { sessionUpdate: "agent_message_chunk", content: { text: long, type: "text" } },
      },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(messages.map((message) => message.timestampSource)).toEqual(["session", "session"]);
  });

  it("ignores a twin from before the tool call that precedes the entry", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "anchored" },
      [
        {
          type: "assistant",
          content: "Starting.",
          tool_calls: [{ id: "call-run", name: "bash", arguments: "{}" }],
        },
        { type: "tool_result", tool_call_id: "call-run", content: "ok" },
        { type: "assistant", content: "same" },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "anchored" }, [
      { at: "2026-09-30T08:00:30.000Z", update: chunk("agent_message_chunk", "same") },
      { at: "2026-09-30T08:00:40.000Z", update: { sessionUpdate: "turn_completed" } },
      { at: "2026-09-30T08:01:05.000Z", update: chunk("agent_message_chunk", "Starting.") },
      {
        at: "2026-09-30T08:01:06.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "call-run", title: "bash" },
      },
      {
        at: "2026-09-30T08:01:09.000Z",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-run", status: "completed" },
      },
      { at: "2026-09-30T08:02:00.000Z", update: chunk("agent_message_chunk", "same") },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(messages.at(-1)).toMatchObject({
      timestamp: Date.parse("2026-09-30T08:02:00.000Z"),
      timestampSource: "message",
    });
  });

  it("won't date text after a tool result with a run from before it", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "older" },
      [
        { type: "assistant", content: "", tool_calls: [{ id: "call-run", name: "bash" }] },
        { type: "tool_result", tool_call_id: "call-run", content: "ok" },
        { type: "assistant", content: "same, and then more" },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "older" }, [
      { at: "2026-09-30T08:00:30.000Z", update: chunk("agent_message_chunk", "same") },
      {
        at: "2026-09-30T08:01:06.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "call-run", title: "bash" },
      },
      {
        at: "2026-09-30T08:01:09.000Z",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-run", status: "completed" },
      },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(messages.at(-1)).toMatchObject({ timestampSource: "session" });
  });

  it("frees the run of a match it drops for being ambiguous", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "overlap" },
      [
        { type: "assistant", content: "abc" },
        { type: "assistant", content: "abx" },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates(
      { root: directory, project: "project", id: "overlap" },
      ["abc", "ab", "abx"].flatMap((text, index) => [
        { at: "2026-09-30T08:00:30.000Z", update: { sessionUpdate: "turn_completed" } },
        { at: `2026-09-30T08:0${index + 1}:00.000Z`, update: chunk("agent_message_chunk", text) },
      ]),
    );

    const messages = await collect(new GrokSource(directory));
    expect(messages.map((message) => message.timestampSource)).toEqual(["session", "session"]);
  });

  it("keeps a rewind from spreading over a long stretch without tools", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const replies = Array.from(
      { length: 300 },
      (_, index) => `reply ${index} from a long stretch.`,
    );
    writeSession(
      { root: directory, project: "project", id: "chatty" },
      replies.map((content) => ({ type: "assistant", content })),
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "chatty" }, [
      {
        at: "2026-09-30T07:59:00.000Z",
        update: chunk("agent_message_chunk", "reply 0 from a long stretch."),
      },
      ...replies.flatMap((reply, index) => [
        { at: "2026-09-30T08:59:00.000Z", update: { sessionUpdate: "turn_completed" } },
        {
          at: new Date(Date.parse("2026-09-30T08:00:00.000Z") + index * 1000).toISOString(),
          update: chunk("agent_message_chunk", reply),
        },
      ]),
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(messages.filter((message) => message.timestampSource === "message")).toHaveLength(299);
    expect(messages[0]?.timestampSource).toBe("session");
    expect(messages[1]?.timestamp).toBe(Date.parse("2026-09-30T08:00:01.000Z"));
    expect(messages.at(-1)?.timestamp).toBe(Date.parse("2026-09-30T08:04:59.000Z"));
  });

  it("finds the call id and time around a large tool output", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "large" },
      [
        { type: "assistant", content: "", tool_calls: [{ id: "call-big", name: "bash" }] },
        { type: "tool_result", tool_call_id: "call-big", content: "done" },
      ],
      { created_at: "2026-09-30T08:00:00.000Z", last_active_at: "2026-09-30T09:00:00.000Z" },
    );
    writeUpdates({ root: directory, project: "project", id: "large" }, [
      {
        at: "2026-09-30T08:01:00.000Z",
        update: { sessionUpdate: "tool_call", toolCallId: "call-big", title: "bash" },
      },
      {
        at: "2026-09-30T08:03:00.000Z",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-big",
          status: "completed",
          rawOutput: { stdout: "x".repeat(3 << 20) },
          _meta: { "x.ai/tool": { name: "bash" } },
        },
      },
    ]);

    const messages = await collect(new GrokSource(directory));
    expect(messages.map((message) => new Date(message.timestamp).toISOString())).toEqual([
      "2026-09-30T08:01:00.000Z",
      "2026-09-30T08:03:00.000Z",
    ]);
  });

  it("keeps creation and last activity when a session has one message", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "solo" },
      [{ type: "user", content: [{ type: "text", text: "only" }] }],
      {
        created_at: "2026-09-01T00:00:00.000Z",
        last_active_at: "2026-09-03T00:00:00.000Z",
      },
    );
    const sessions = await create("grok", { path: directory }).list();
    expect(sessions[0]).toMatchObject({
      createdAt: Date.parse("2026-09-01T00:00:00.000Z"),
      updatedAt: Date.parse("2026-09-03T00:00:00.000Z"),
    });
    expect(sessions[0]?.messages[0]).toMatchObject({
      timestamp: Date.parse("2026-09-03T00:00:00.000Z"),
      timestampSource: "session",
    });
    const page = await listSourceSessions(new GrokSource(directory), { offset: 0, limit: 10 });
    expect(page.sessions[0]).toMatchObject({
      createdAt: Date.parse("2026-09-01T00:00:00.000Z"),
      updatedAt: Date.parse("2026-09-03T00:00:00.000Z"),
    });
  });

  it("keeps a tool result that completed without text", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession(
      { root: directory, project: "project", id: "empty-result" },
      [
        {
          type: "assistant",
          content: "",
          tool_calls: [{ id: "call-empty", name: "bash", arguments: "{}" }],
        },
        { type: "tool_result", tool_call_id: "call-empty", content: "" },
      ],
      {
        created_at: "2026-09-01T00:00:00.000Z",
        last_active_at: "2026-09-02T00:00:00.000Z",
      },
    );
    const messages = await collect(new GrokSource(directory));
    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool"]);
    expect(messages[1]).toMatchObject({
      timestamp: Date.parse("2026-09-02T00:00:00.000Z"),
      blocks: [{ type: "tool_result", toolCallId: "call-empty", text: "" }],
    });
  });

  it("uses the file time when the summary is missing and ignores unsafe ids", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const chat = writeSession({ root: directory, project: "project", id: "real" }, [
      { type: "user", content: [{ type: "text", text: "kept" }] },
    ]);
    writeSession({ root: directory, project: "other", id: "other-id" }, [
      { type: "assistant", content: "elsewhere" },
    ]);
    writeFileSync(
      join(directory, "chat_history.jsonl"),
      `${JSON.stringify({ type: "user", content: [{ type: "text", text: "escaped" }] })}\n`,
    );
    const instant = "2026-09-20T12:00:00.000Z";
    utimesSync(chat, new Date(instant), new Date(instant));
    const source = new GrokSource(directory);

    expect(await collect(source, "..")).toEqual([]);
    expect(await collect(source, "other/real")).toEqual([]);
    expect(await collect(source, "project/../project/real")).toEqual([]);
    const selected = await collect(source, "real");
    expect(selected.map((message) => message.blocks[0]?.text)).toEqual(["kept"]);
    expect(selected[0]).toMatchObject({
      timestamp: Date.parse(instant),
      timestampSource: "file",
    });
    expect((await collect(source)).map((message) => message.sessionId).sort()).toEqual([
      "other-id",
      "real",
    ]);
    expect(new GrokSource(join(directory, "missing")).available()).toBe(false);
  });

  it("keeps a line whose text holds a line separator", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    writeSession({ root: directory, project: "project", id: "separator" }, [
      { type: "tool_result", tool_call_id: "call-ls", content: "before\u2028after" },
      { type: "assistant", content: "done" },
    ]);
    const messages = await collect(new GrokSource(directory));
    expect(messages.map((message) => message.blocks[0]?.text)).toEqual([
      "before\u2028after",
      "done",
    ]);
  });

  it("finds the newest session under cwd from summary metadata", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    for (const [id, cwd, day] of [
      ["older", "/work/app", "02"],
      ["newer", "/work/app/src", "03"],
      ["sibling", "/work/app-two", "04"],
    ] as const) {
      writeSession(
        { root: directory, project: "project", id },
        [{ type: "user", content: [{ type: "text", text: id }] }],
        {
          last_active_at: `2026-09-${day}T00:00:00.000Z`,
          info: { cwd },
        },
      );
    }
    const source = new GrokSource(directory);

    expect(await source.lastSession("/work/app")).toEqual({
      source: "grok",
      sessionId: "newer",
      cwd: "/work/app/src",
      updatedAt: Date.parse("2026-09-03T00:00:00.000Z"),
    });
    expect((await source.lastSession("/work/app", "newer"))?.sessionId).toBe("older");
    expect((await source.lastSession("/work/app-two"))?.sessionId).toBe("sibling");
  });

  it("shares the id, not the chat, across Grok projects", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    for (const project of ["app", "other project", "other%20project"]) {
      writeSession(
        { root: directory, project, id: "shared" },
        [{ type: "user", content: [{ type: "text", text: `turn-${project}` }] }],
        { info: { cwd: `/work/${project}` } },
      );
    }
    const source = new GrokSource(directory);
    const page = await listSourceSessions(source, { offset: 0, limit: 10 });
    expect(page.sessions.map(({ id }) => id).sort()).toEqual([
      "app/shared",
      "other%20project/shared",
      "other%2520project/shared",
    ]);
    for (const { id } of page.sessions) {
      const project = decodeURIComponent(id.slice(0, id.indexOf("/")));
      expect((await source.lastSession(`/work/${project}`))?.sessionId).toBe(id);
      const result = await readSourceSession(source, id, { offset: 0, limit: 10 });
      expect(result.messages).toMatchObject([
        { context: { cwd: `/work/${project}` }, blocks: [{ text: `turn-${project}` }] },
      ]);
    }
    await expect(collect(source, "shared")).rejects.toThrow("Ambiguous Grok session ID");
    expect(await collect(source, "../shared")).toEqual([]);
    expect(await collect(source, "missing/shared")).toEqual([]);
    rmSync(join(directory, "app"), { recursive: true });
    rmSync(join(directory, "other project"), { recursive: true });
    const saved = await readSourceSession(source, "other%2520project/shared", {
      offset: 0,
      limit: 10,
    });
    expect(saved.messages).toMatchObject([{ blocks: [{ text: "turn-other%20project" }] }]);
    expect(await collect(source, "app/shared")).toEqual([]);
    expect(await collect(source, "shared")).toMatchObject([{ sessionId: "shared" }]);
  });

  it("skips the empty chat, not the one with a namesake in another project", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const turn = [{ type: "user", content: [{ type: "text", text: "hi" }] }];
    for (const project of ["app", "elsewhere"]) {
      writeSession({ root: directory, project, id: "shared" }, turn, {
        info: { cwd: `/work/${project}` },
        last_active_at: "2026-10-03T00:00:00Z",
      });
    }
    writeSession({ root: directory, project: "app", id: "empty" }, [], {
      info: { cwd: "/work/app" },
      last_active_at: "2026-10-04T00:00:00Z",
    });
    writeSession({ root: directory, project: "app", id: "previous" }, turn, {
      info: { cwd: "/work/app" },
      last_active_at: "2026-10-02T00:00:00Z",
    });
    const source = new GrokSource(directory);
    expect((await source.lastSession("/work/app"))?.sessionId).toBe("app/shared");
    expect((await source.lastSession("/work/app", "app/shared"))?.sessionId).toBe("previous");
  });

  it("skips Grok sessions without a recorded cwd and breaks ties by id", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-"));
    const summary = {
      created_at: "2026-09-01T00:00:00.000Z",
      last_active_at: "2026-09-03T00:00:00.000Z",
      info: { cwd: "/work/app" },
    };
    const project = "encoded-%2Fwork%2Fapp";
    for (const id of ["b", "a", "bare"]) {
      writeSession(
        { root: directory, project, id },
        [{ type: "user", content: [{ type: "text", text: id }] }],
        id === "bare" ? { last_active_at: "2026-09-04T00:00:00.000Z" } : summary,
      );
    }
    const source = new GrokSource(directory);

    expect(await source.lastSession("/work/app")).toEqual({
      source: "grok",
      sessionId: "a",
      cwd: "/work/app",
      updatedAt: Date.parse("2026-09-03T00:00:00.000Z"),
    });
  });

  it("reads $GROK_HOME/sessions when no path is passed", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-grok-home-"));
    writeSession({ root: join(directory, "sessions"), project: "project", id: "home-id" }, [
      { type: "user", content: [{ type: "text", text: "from home" }] },
    ]);
    const previous = process.env.GROK_HOME;
    process.env.GROK_HOME = directory;
    try {
      const sessions = await create("grok").list();
      expect(sessions.map((session) => session.id)).toEqual(["home-id"]);
      expect(sessions[0]?.messages[0]?.blocks[0]?.text).toBe("from home");
    } finally {
      if (previous === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previous;
    }
  });
});
