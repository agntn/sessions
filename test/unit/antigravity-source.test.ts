import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Message } from "../../src/core/types.ts";
import { AntigravitySource } from "../../src/sources/antigravity.ts";
import { wireFields } from "../../src/sources/protobuf.ts";
import { listSourceSessions, readSourceSession } from "../../src/tool-reader.ts";

/* The columns the reader touches, as Antigravity CLI 1.5.11 declares them. */
const STEPS = `CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0,
  status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx));`;
const SUMMARIES = `CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL
  DEFAULT "", workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT "",
  PRIMARY KEY (conversation_id));`;

/* 2026-11-29T14:00:00Z in the seconds a protobuf Timestamp stores. */
const T0 = 1_795_960_800;

/* A protobuf field: a number becomes a varint, a string or bytes a length-delimited value. */
type Field = readonly [number, number | string | readonly number[]];

/* Encodes a varint the way protobuf does. */
function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
}

/* Encodes one message from its fields, in the order given. */
function message(...fields: readonly Field[]): number[] {
  return fields.flatMap(([number, value]) => {
    if (typeof value === "number") return [...varint(number * 8), ...varint(value)];
    const body = typeof value === "string" ? [...new TextEncoder().encode(value)] : value;
    return [...varint(number * 8 + 2), ...varint(body.length), ...body];
  });
}

/* `metadata` with `created_at` set to T0 plus some seconds, and an optional tool call. */
function metadata(second: number, call?: readonly number[]): number[] {
  const created = message([1, T0 + second], [2, 250_000_000]);
  return message([1, created], ...(call ? [[4, call] as const] : []));
}

/* A `ChatToolCall`. */
function toolCall(id: string, name: string, input: string): number[] {
  return message([1, id], [2, name], [3, input]);
}

interface Step {
  readonly type: number;
  readonly status?: number;
  readonly payload: readonly number[];
}

function userInput(second: number, text: string): Step {
  return {
    type: 14,
    payload: message(
      [1, 14],
      [5, metadata(second)],
      [19, message([2, text], [3, message([1, text])])],
    ),
  };
}

function reply(second: number, ...fields: readonly Field[]): Step {
  return { type: 15, payload: message([1, 15], [5, metadata(second)], [20, message(...fields)]) };
}

/* A tool step's result text, if it has one, and its native status, 3 when done. */
interface ToolOutcome {
  readonly result?: string;
  readonly status?: number;
}

function tool(second: number, call: readonly number[], outcome: ToolOutcome = {}): Step {
  const { result, status = 3 } = outcome;
  const generic = result === undefined ? message() : message([2, message([1, result])]);
  const error = status === 7 ? [[31, message([2, "file does not exist"])] as const] : [];
  const payload = message([1, 132], [5, metadata(second, call)], [140, generic], ...error);
  return { type: 132, status, payload };
}

function failure(second: number, text: string, shown: boolean): Step {
  const details = message([2, text], [3, `API error: ${text}`]);
  const error = message([3, details], ...(shown ? [[5, 1] as const] : []));
  return { type: 17, payload: message([1, 17], [5, metadata(second)], [24, error]) };
}

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sessions-antigravity-"));
  mkdirSync(join(directory, "conversations"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/* Writes one conversation database with these steps, in order. */
function conversation(id: string, steps: readonly Step[]): string {
  const path = join(directory, "conversations", `${id}.db`);
  const db = new DatabaseSync(path);
  try {
    db.exec(STEPS);
    const insert = db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
    );
    steps.forEach((step, index) =>
      insert.run(index, step.type, step.status ?? 3, Uint8Array.from(step.payload)),
    );
  } finally {
    db.close();
  }
  return path;
}

/* Adds steps after the existing ones, or sets one step's status. */
function append(
  path: string,
  steps: readonly Step[],
  update?: { readonly index: number; readonly status: number },
): void {
  const db = new DatabaseSync(path);
  try {
    const start = Number(db.prepare("SELECT count(*) AS n FROM steps").get()?.n);
    const insert = db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
    );
    steps.forEach((step, index) =>
      insert.run(start + index, step.type, step.status ?? 3, Uint8Array.from(step.payload)),
    );
    if (update)
      db.prepare("UPDATE steps SET status = ? WHERE idx = ?").run(update.status, update.index);
  } finally {
    db.close();
  }
}

/* Writes the summaries database with one row per conversation. */
function summaries(rows: readonly (readonly [string, string, readonly string[], string?])[]): void {
  const db = new DatabaseSync(join(directory, "conversation_summaries.db"));
  try {
    db.exec(SUMMARIES);
    const insert = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)",
    );
    for (const [id, title, uris, parent] of rows)
      insert.run(id, title, JSON.stringify(uris), parent ?? "");
  } finally {
    db.close();
  }
}

/* Every message the reader yields for these options. */
async function read(options?: Parameters<AntigravitySource["read"]>[0]): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const item of new AntigravitySource(directory).read(options)) messages.push(item);
  return messages;
}

describe("Antigravity source", () => {
  it("reads a turn with thinking, tool calls and their results", async () => {
    const read1 = toolCall("call_1", "read_file", '{"Path":"/work/shop/a.txt"}');
    const run = toolCall("call_2", "run_command", '{"CommandLine":"ls"}');
    conversation("c1", [
      userInput(0, "Why is CI red?"),
      reply(1, [3, "Check the file first."], [7, read1], [7, run], [12, 10]),
      tool(2, read1, { result: "line one" }),
      tool(3, run, { result: "a.txt" }),
      reply(4, [1, "The test expects 81."], [8, "The test expects 81."], [12, 2]),
    ]);
    summaries([["c1", "Fix CI", ["file:///work/shop"]]]);

    const messages = await read();
    expect(messages.map((item) => item.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
    ]);
    expect(messages[0]).toMatchObject({
      source: "antigravity",
      sessionId: "c1",
      timestamp: T0 * 1000 + 250,
      timestampSource: "message",
      date: "2026-11-29",
      blocks: [{ type: "text", text: "Why is CI red?" }],
      context: { title: "Fix CI", cwd: "/work/shop" },
      channel: { platform: "cli", name: "antigravity" },
    });
    expect(messages[0]?.author?.isBot).toBeUndefined();
    expect(messages[1]?.author).toEqual({ platform: "cli", name: "antigravity", isBot: true });
    expect(messages[1]?.blocks).toEqual([
      { type: "thinking", text: "Check the file first." },
      {
        type: "tool_call",
        toolName: "read_file",
        toolCallId: "call_1",
        toolInput: '{"Path":"/work/shop/a.txt"}',
      },
      {
        type: "tool_call",
        toolName: "run_command",
        toolCallId: "call_2",
        toolInput: '{"CommandLine":"ls"}',
      },
    ]);
    expect(messages[2]?.blocks).toEqual([
      {
        type: "tool_result",
        toolCallId: "call_1",
        toolName: "read_file",
        text: "line one",
        isError: false,
      },
    ]);
    expect(messages[4]?.blocks).toEqual([{ type: "text", text: "The test expects 81." }]);
  });

  it("keeps a failed tool step as an error result with the CLI's reason", async () => {
    const call = toolCall("call_1", "read_file", '{"Path":"/missing"}');
    conversation("c1", [
      userInput(0, "Read it"),
      reply(1, [7, call]),
      tool(2, call, { status: 7 }),
    ]);

    const [, , result] = await read();
    expect(result?.blocks).toEqual([
      {
        type: "tool_result",
        toolCallId: "call_1",
        toolName: "read_file",
        text: "file does not exist",
        isError: true,
      },
    ]);
  });

  it("says a canceled tool step has no known outcome", async () => {
    const call = toolCall("call_1", "list_dir", "{}");
    conversation("c1", [userInput(0, "List"), reply(1, [7, call]), tool(2, call, { status: 6 })]);

    const [, , result] = await read();
    expect(result?.blocks).toEqual([
      { type: "tool_result", toolCallId: "call_1", toolName: "list_dir", text: "" },
    ]);
  });

  it("stops on an error the user saw and skips retries the CLI only logged", async () => {
    conversation("c1", [
      userInput(0, "Go"),
      failure(1, "UNAVAILABLE (code 503)", false),
      reply(2, [1, "Half an answer"], [12, 18]),
      failure(3, "Individual quota reached.", true),
    ]);

    const messages = await read();
    expect(messages.map((item) => item.blocks)).toEqual([
      [{ type: "text", text: "Go" }],
      [
        { type: "text", text: "Half an answer" },
        { type: "stop", stopReason: "client_stream_error" },
      ],
      [{ type: "stop", stopReason: "error", text: "Individual quota reached." }],
    ]);
  });

  it("reads a system note as a user turn from the CLI", async () => {
    const note = message([1, "[Message] Task task-59 finished"], [3, "task_notification"]);
    conversation("c1", [{ type: 101, payload: message([1, 101], [5, metadata(0)], [114, note]) }]);

    const [item] = await read();
    expect(item).toMatchObject({
      role: "user",
      blocks: [{ type: "text", text: "[Message] Task task-59 finished" }],
      author: { platform: "cli", name: "antigravity", isBot: true },
    });
  });

  it("skips steps without a time and kinds it doesn't read", async () => {
    conversation("c1", [
      { type: 14, payload: message([1, 14], [19, message([2, "no metadata"])]) },
      { type: 30, payload: message([1, 30], [5, metadata(1)]) },
      { type: 14, payload: [0xff, 0xff] },
      userInput(1e15 - T0, "past the end of Date"),
      userInput(2, "kept"),
    ]);

    expect((await read()).map((item) => item.blocks[0]?.text)).toEqual(["kept"]);
  });

  it("names the parent of a subagent conversation and skips a remote workspace", async () => {
    conversation("child", [userInput(0, "sub task")]);
    summaries([["child", "", ["vscode-remote://ssh/box"], "parent"]]);

    const [item] = await read();
    expect(item?.context).toEqual({ parentSessionId: "parent" });
  });

  it.each([
    ["missing", undefined],
    ["unreadable", "not sqlite"],
  ])("reads messages with the summaries database %s", async (_, contents) => {
    conversation("c1", [userInput(0, "alone")]);
    if (contents) writeFileSync(join(directory, "conversation_summaries.db"), contents);

    const [item] = await read();
    expect(item?.context).toBeUndefined();
    expect(item?.blocks).toEqual([{ type: "text", text: "alone" }]);
  });

  it("reads one conversation by id and skips a broken file next to it", async () => {
    conversation("a", [userInput(0, "first")]);
    conversation("b", [userInput(1, "second")]);
    writeFileSync(join(directory, "conversations", "broken.db"), "not sqlite");
    new DatabaseSync(join(directory, "conversations", "empty.db")).close();
    const other = new DatabaseSync(join(directory, "conversations", "other.db"));
    other.exec("CREATE TABLE steps (idx integer PRIMARY KEY, kind integer)");
    other.close();

    expect((await read()).map((item) => item.sessionId)).toEqual(["a", "b"]);
    expect((await read({ sessionId: "b" })).map((item) => item.blocks[0]?.text)).toEqual([
      "second",
    ]);
  });

  it("leaves out conversations last written before activeSince", async () => {
    const old = conversation("old", [userInput(0, "old")]);
    conversation("new", [userInput(1, "new")]);
    const before = new Date((T0 - 3600) * 1000);
    utimesSync(old, before, before);
    writeFileSync(`${old}-wal`, "");

    const since = (T0 - 60) * 1000;
    expect((await read({ activeSince: since })).map((item) => item.sessionId)).toEqual(["new"]);
  });

  it("filters by workspace but keeps a conversation without one", async () => {
    conversation("in", [userInput(0, "in")]);
    conversation("out", [userInput(1, "out")]);
    conversation("unknown", [userInput(2, "unknown")]);
    summaries([
      ["in", "", ["file:///work/shop/api"]],
      ["out", "", ["file:///work/shop-two"]],
    ]);

    const ids = (await read({ cwd: "/work/shop" })).map((item) => item.sessionId);
    expect(ids).toEqual(["in", "unknown"]);
  });

  it("lists and pages sessions through the tool reader", async () => {
    const call = toolCall("call_1", "read_file", "{}");
    conversation("c1", [
      userInput(0, "Why is CI red?"),
      reply(1, [7, call]),
      tool(2, call, { result: "ok" }),
    ]);
    summaries([["c1", "Fix CI", ["file:///work/shop"]]]);
    const source = new AntigravitySource(directory);

    const page = await listSourceSessions(source, {
      offset: 0,
      limit: 10,
      range: { cwd: "/work" },
    });
    expect(page.total).toBe(1);
    expect(page.sessions[0]).toMatchObject({
      id: "c1",
      messageCount: 3,
      cwd: "/work/shop",
      title: "Fix CI",
    });
    const window = await readSourceSession(source, "c1", { offset: 1, limit: 1 });
    expect(window.total).toBe(3);
    expect(window.messages[0]?.blocks[0]).toMatchObject({
      type: "tool_call",
      toolName: "read_file",
    });
  });

  it("lists one file per conversation and names its workspace", async () => {
    const path = conversation("c1", [userInput(0, "hi")]);
    summaries([["c1", "", ["file:///work/shop"]]]);
    const source = new AntigravitySource(directory);

    const files = await source.files();
    expect(files.map((file) => [file.path, file.sessionId])).toEqual([[path, "c1"]]);
    expect(await source.directory(path)).toBe("/work/shop");
  });

  it("resumes past the steps it handed out and waits for an unfinished one", async () => {
    const call = toolCall("call_1", "read_file", "{}");
    const path = conversation("c1", [userInput(0, "Read it")]);
    const source = new AntigravitySource(directory);
    const first = await source.resume(path);

    append(path, [reply(1, [7, call]), { ...tool(2, call, { result: "ok" }), status: 2 }]);
    const second = await source.resume(path, { position: first.position });
    append(path, [], { index: 2, status: 3 });
    const third = await source.resume(path, { position: second.position });
    const again = await source.resume(path, { position: third.position });

    expect(first.messages.map((item) => item.role)).toEqual(["user"]);
    expect(second.messages.map((item) => item.role)).toEqual(["assistant"]);
    expect(third).toMatchObject({ restarted: false, messages: [{ role: "tool" }] });
    expect(again).toEqual({ messages: [], position: third.position, restarted: false });
    expect([...first.messages, ...second.messages, ...third.messages]).toEqual(await read());
  });

  it("starts over when a step before the position changed", async () => {
    const path = conversation("c1", [userInput(0, "first"), userInput(1, "second")]);
    const source = new AntigravitySource(directory);
    const first = await source.resume(path);

    rmSync(path);
    conversation("c1", [userInput(0, "edited"), userInput(1, "second")]);
    const second = await source.resume(path, { position: first.position });

    expect(second.restarted).toBe(true);
    expect(second.messages.map((item) => item.blocks[0]?.text)).toEqual(["edited", "second"]);
  });

  it("starts at the end when asked, and over once a step it passed changes", async () => {
    const path = conversation("c1", [userInput(0, "first"), userInput(1, "second")]);
    const source = new AntigravitySource(directory);

    const end = await source.resume(path, { from: "end" });
    append(path, [userInput(2, "third")]);
    const after = await source.resume(path, { position: end.position });
    rmSync(path);
    conversation("c1", [userInput(0, "edited"), userInput(1, "second"), userInput(2, "third")]);
    const edited = await source.resume(path, { position: after.position });

    expect(end).toMatchObject({ messages: [], restarted: false });
    expect(after.restarted).toBe(false);
    expect(after.messages.map((item) => item.blocks[0]?.text)).toEqual(["third"]);
    expect(edited.restarted).toBe(true);
    expect(edited.messages).toHaveLength(3);
  });

  it("rejects a resume of a conversation that is gone", async () => {
    const source = new AntigravitySource(directory);
    await expect(source.resume(join(directory, "conversations", "gone.db"))).rejects.toThrow();
  });

  it("is unavailable without a conversations directory", () => {
    rmSync(join(directory, "conversations"), { recursive: true });
    expect(new AntigravitySource(directory).available()).toBe(false);
  });
});

describe("protobuf wire reader", () => {
  it("refuses bytes that run past the end instead of reading garbage", () => {
    expect(wireFields(Uint8Array.of(0x0a, 0x05, 0x61))).toEqual([]);
    expect(
      wireFields(Uint8Array.of(0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)),
    ).toEqual([]);
    expect(wireFields("not bytes")).toEqual([]);
  });

  it("skips fixed width fields between the ones it reads", () => {
    const bytes = Uint8Array.of(0x09, 1, 2, 3, 4, 5, 6, 7, 8, 0x15, 1, 2, 3, 4, 0x18, 0x2a);
    expect(wireFields(bytes)).toEqual([
      { number: 1, value: undefined },
      { number: 2, value: undefined },
      { number: 3, value: 42 },
    ]);
  });
});
