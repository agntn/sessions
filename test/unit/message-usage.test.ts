import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Message, SourceRecord } from "../../src/core/types.ts";
import { CodexSource } from "../../src/sources/codex.ts";
import { createSource } from "../../src/sources/index.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sessions-usage-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/* Writes one JSONL transcript under the temporary directory and returns its path. */
function transcript(path: string, entries: readonly unknown[]): string {
  const file = join(directory, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return file;
}

/* Role and usage of each message one source reads, in order. */
async function read(source: string, path = directory): Promise<Array<[string, Message["usage"]]>> {
  const usages: Array<[string, Message["usage"]]> = [];
  for await (const message of createSource(source, { path }).read()) {
    usages.push([message.role, message.usage]);
  }
  return usages;
}

const piReply = (time: string, usage: object) => ({
  type: "message",
  timestamp: `2026-03-10T10:00:0${time}Z`,
  message: { role: "assistant", content: [{ type: "text", text: time }], usage },
});

const piTranscript = [
  { type: "session", id: "fixture", timestamp: "2026-03-10T10:00:00Z" },
  {
    type: "message",
    timestamp: "2026-03-10T10:00:01Z",
    message: { role: "user", content: [{ type: "text", text: "hi" }] },
  },
  piReply("2", {
    input: 10,
    output: 5,
    cacheRead: 100,
    cacheWrite: 20,
    reasoning: 3,
    totalTokens: 135,
    cost: { total: 0.01 },
  }),
  piReply("3", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }),
  piReply("4", { input: 1, output: 2 }),
];

const piUsages = [
  ["user", undefined],
  ["assistant", { input: 10, output: 5, cache: { read: 100, write: 20 }, reasoning: 3 }],
  ["assistant", undefined],
  ["assistant", { input: 1, output: 2 }],
];

const codexReply = (time: string, text: string) => ({
  type: "response_item",
  timestamp: `2026-03-10T10:00:0${time}Z`,
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});

const tokenCount = (total: number, last: object | null) => ({
  type: "event_msg",
  payload: {
    type: "token_count",
    info: last && { last_token_usage: last, total_token_usage: { total_tokens: total } },
  },
});

describe("message usage", () => {
  it("keeps each Pi reply's usage and drops one that spent nothing", async () => {
    transcript("project/2026-03-10T10-00-00-000Z_fixture.jsonl", piTranscript);

    expect(await read("pi")).toEqual(piUsages);
  });

  it("keeps each OpenClaw reply's usage", async () => {
    transcript("fixture.jsonl", [
      { type: "session", timestamp: "2026-03-10T10:00:00Z" },
      ...piTranscript.slice(1),
    ]);

    expect(await read("openclaw")).toEqual(piUsages);
  });

  it("counts a Claude reply once though every block repeats its usage", async () => {
    const usage = {
      input_tokens: 7,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 30,
      output_tokens: 12,
      output_tokens_details: { thinking_tokens: 4 },
    };
    const reply = (time: string, message: object) => ({
      type: "assistant",
      timestamp: `2026-03-10T10:00:0${time}Z`,
      message: { role: "assistant", content: [{ type: "text", text: time }], ...message },
    });
    transcript("project/fixture.jsonl", [
      { type: "user", timestamp: "2026-03-10T10:00:01Z", message: { role: "user", content: "hi" } },
      reply("2", { id: "r1", usage }),
      reply("3", { id: "r1", usage }),
      reply("4", { id: "r2", usage: { input_tokens: 1, output_tokens: 2 } }),
      reply("5", { usage: { input_tokens: 3, output_tokens: 4 } }),
      reply("6", { usage: { input_tokens: 3, output_tokens: 4 } }),
    ]);

    expect(await read("claude")).toEqual([
      ["user", undefined],
      ["assistant", { input: 7, output: 12, cache: { read: 50, write: 30 }, reasoning: 4 }],
      ["assistant", undefined],
      ["assistant", { input: 1, output: 2 }],
      ["assistant", { input: 3, output: 4 }],
      ["assistant", { input: 3, output: 4 }],
    ]);
  });

  it("puts each Codex request's count on its last reply, once", async () => {
    transcript("2026/03/10/rollout-2026-03-10T10-00-00-fixture.jsonl", [
      { type: "session_meta", payload: { id: "fixture", cwd: "/tmp" } },
      codexReply("1", "looking"),
      {
        type: "response_item",
        timestamp: "2026-03-10T10:00:02Z",
        payload: { type: "function_call", name: "ls", call_id: "c1", arguments: "{}" },
      },
      {
        type: "response_item",
        timestamp: "2026-03-10T10:00:03Z",
        payload: { type: "function_call_output", call_id: "c1", output: "ok" },
      },
      tokenCount(110, {
        input_tokens: 100,
        cached_input_tokens: 60,
        output_tokens: 10,
        reasoning_output_tokens: 4,
        total_tokens: 110,
      }),
      tokenCount(110, { input_tokens: 100, output_tokens: 10, total_tokens: 110 }),
      codexReply("4", "done"),
      {
        type: "token_usage_record",
        payload: {
          usage: {
            input_tokens: 50,
            cached_input_tokens: 20,
            cache_write_input_tokens: 10,
            output_tokens: 5,
            reasoning_output_tokens: 0,
            total_tokens: 55,
          },
        },
      },
      tokenCount(165, { input_tokens: 50, output_tokens: 5, total_tokens: 55 }),
      tokenCount(165, null),
    ]);

    expect(await read("codex")).toEqual([
      ["assistant", undefined],
      ["assistant", { input: 40, output: 10, cache: { read: 60 }, reasoning: 4 }],
      ["tool", undefined],
      ["assistant", { input: 20, output: 5, cache: { read: 20, write: 10 } }],
    ]);
  });

  it("lands a Codex count with no reply of its own on the reply before it, within the turn", async () => {
    transcript("2026/03/10/rollout-2026-03-10T10-00-00-fixture.jsonl", [
      { type: "session_meta", payload: { id: "fixture", cwd: "/tmp" } },
      codexReply("1", "answer"),
      tokenCount(10, { input_tokens: 6, output_tokens: 4, total_tokens: 10 }),
      tokenCount(13, { input_tokens: 2, output_tokens: 1, total_tokens: 3 }),
      {
        type: "event_msg",
        timestamp: "2026-03-10T10:00:02Z",
        payload: { type: "user_message", message: "next" },
      },
      tokenCount(20, { input_tokens: 5, output_tokens: 2, total_tokens: 7 }),
    ]);

    expect(await read("codex")).toEqual([
      ["assistant", { input: 8, output: 5 }],
      ["user", undefined],
    ]);
  });

  it("hands a Codex resume its held reply when the file ends", async () => {
    const file = transcript("2026/03/10/rollout-2026-03-10T10-00-00-fixture.jsonl", [
      { type: "session_meta", payload: { id: "fixture", cwd: "/tmp" } },
      codexReply("1", "first"),
      tokenCount(10, { input_tokens: 6, output_tokens: 4, total_tokens: 10 }),
    ]);
    const source = new CodexSource(directory);

    const first = await source.resume(file);
    appendFileSync(
      file,
      [codexReply("2", "second"), tokenCount(13, { input_tokens: 2, output_tokens: 1 })]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(""),
    );
    const second = await source.resume(file, { position: first.position });

    expect(first.messages.map((message) => message.usage)).toEqual([{ input: 6, output: 4 }]);
    expect(second.messages.map((message) => message.usage)).toEqual([{ input: 2, output: 1 }]);
  });

  it("hands a Codex record its reply only once the count landed, still before the reply", async () => {
    transcript("2026/03/10/rollout-2026-03-10T10-00-00-fixture.jsonl", [
      { type: "session_meta", payload: { id: "fixture", cwd: "/tmp" } },
      codexReply("1", "answer"),
      tokenCount(10, { input_tokens: 6, output_tokens: 4, total_tokens: 10 }),
    ]);
    const seen: Array<string | Message["usage"]> = [];
    for await (const message of createSource("codex", { path: directory }).read({
      onRecord: (record: SourceRecord) => {
        if (record.message) seen.push(`record ${JSON.stringify(record.message.usage)}`);
      },
    })) {
      seen.push(message.usage);
    }

    expect(seen).toEqual(['record {"input":6,"output":4}', { input: 6, output: 4 }]);
  });

  it("ignores negative counts instead of turning them into tokens", async () => {
    mkdirSync(join(directory, "project", "chats"), { recursive: true });
    writeFileSync(
      join(directory, "project", "chats", "chat-001.json"),
      JSON.stringify({
        messages: [
          {
            id: "g1",
            type: "gemini",
            timestamp: "2026-03-10T10:00:01Z",
            content: "hello",
            tokens: { input: 100, output: 10, cached: -5, thoughts: -2, total: 110 },
          },
        ],
      }),
    );

    expect(await read("gemini")).toEqual([["assistant", { input: 100, output: 10 }]]);
  });

  it("splits Gemini's prompt into cached and fresh tokens, adding up to its total", async () => {
    mkdirSync(join(directory, "project", "chats"), { recursive: true });
    writeFileSync(
      join(directory, "project", "chats", "chat-001.json"),
      JSON.stringify({
        messages: [
          { id: "u1", type: "user", timestamp: "2026-03-10T10:00:00Z", content: "hi" },
          {
            id: "g1",
            type: "gemini",
            timestamp: "2026-03-10T10:00:01Z",
            content: "hello",
            tokens: { input: 100, output: 10, cached: 40, thoughts: 5, tool: 3, total: 115 },
          },
        ],
      }),
    );

    expect(await read("gemini")).toEqual([
      ["user", undefined],
      ["assistant", { input: 60, output: 15, cache: { read: 40 }, reasoning: 5 }],
    ]);
  });

  it("puts an OpenCode message's tokens on its first part only, reasoning inside output once", async () => {
    const path = join(directory, "opencode.db");
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE part (session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
    `);
    const tokens = { input: 10, output: 5, reasoning: 2, total: 51, cache: { read: 30, write: 4 } };
    const inside = {
      input: 100,
      output: 10,
      reasoning: 4,
      total: 110,
      cache: { read: 0, write: 0 },
    };
    const apart = { input: 100, output: 3, reasoning: 4, cache: { read: 0, write: 0 } };
    const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const messages: Array<[string, object]> = [
      ["m1", { role: "user" }],
      ["m2", { role: "assistant", tokens }],
      ["m3", { role: "assistant", tokens: zero }],
      ["m4", { role: "assistant", tokens: { input: 1, output: 1 } }],
      ["m5", { role: "assistant", tokens: inside }],
      ["m6", { role: "assistant", tokens: apart }],
    ];
    for (const [id, data] of messages) {
      db.prepare("INSERT INTO message VALUES (?, ?)").run(id, JSON.stringify(data));
    }
    for (const [index, id] of ["m1", "m2", "m4", "m2", "m3", "m5", "m6"].entries()) {
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run(
        "fixture",
        id,
        1_700_000_000_000 + index,
        JSON.stringify({ type: "text", text: `${id} ${index}` }),
      );
    }
    db.close();

    expect(await read("opencode", path)).toEqual([
      ["user", undefined],
      ["assistant", { input: 10, output: 7, cache: { read: 30, write: 4 }, reasoning: 2 }],
      ["assistant", { input: 1, output: 1 }],
      ["assistant", undefined],
      ["assistant", undefined],
      ["assistant", { input: 100, output: 10, reasoning: 4 }],
      ["assistant", { input: 100, output: 7, reasoning: 4 }],
    ]);
  });
});
