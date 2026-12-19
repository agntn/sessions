import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Message, SourceReadOptions, SourceRecord } from "../../src/core/types.ts";
import { create } from "../../src/index.ts";
import { DshSource } from "../../src/sources/dsh.ts";

type Event = Readonly<Record<string, unknown>>;

const AT = Date.parse("2026-12-05T19:00:00Z");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sessions-dsh-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

interface Log {
  readonly id: string;
  readonly cwd?: string;
  readonly parent?: string;
  /** Delegation depth without a parent id, as a seeded run writes it. */
  readonly depth?: number;
  readonly version?: number;
  /** Compression off. */
  readonly plain?: boolean;
  /** Bytes cut off the end, for a frame dsh is still writing. */
  readonly cut?: number;
}

/* One session log under its project slug, the way dsh lays them out. */
function writeLog(log: Log, events: readonly Event[]): string {
  const cwd = log.cwd ?? "/work/project";
  const dir = join(root, `--${cwd.replaceAll("/", "-").slice(1)}--`, log.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.lock"), "");
  const header = {
    type: "session",
    version: log.version ?? 4,
    id: log.id,
    createdAt: AT,
    cwd,
    delegationDepth: log.depth ?? (log.parent ? 1 : 0),
    ...(log.parent ? { parentSession: log.parent, origin: "subagent" } : {}),
  };
  const lines = [header, ...events].map((event) => `${JSON.stringify(event)}\n`);
  if (log.plain) {
    writeFileSync(join(dir, "session.v4.jsonl"), lines.join(""));
    return dir;
  }
  const frames = Buffer.concat(lines.map((line) => zstdCompressSync(line)));
  writeFileSync(
    join(dir, "session.v4.jsonl.zstd"),
    frames.subarray(0, frames.length - (log.cut ?? 0)),
  );
  return dir;
}

function event(seq: number, type: string, data: Event): Event {
  return { type, seq, time: AT + seq * 1000, data };
}

function prompt(seq: number, text: string, kind = "user"): Event {
  return event(seq, "user/message", {
    role: "user",
    id: `u${seq}`,
    content: [{ type: "text", text }],
    source: { kind },
  });
}

function reply(seq: number, content: readonly Event[], usage?: Event): Event {
  return event(seq, "assistant/message", {
    turn: 1,
    step: seq,
    message: {
      role: "assistant",
      id: `a${seq}`,
      content,
      source: { kind: "model", provider: "tokenrouter", model: "deepseek/deepseek-v4-flash" },
    },
    stream: [{ type: "chunk", time: AT, chunk: { type: "block-start", index: 0 } }],
    ...(usage ? { usage } : {}),
  });
}

/* A tool result; a text starting with `Error:` failed. */
function result(seq: number, callId: string, text: string): Event {
  return event(seq, "tool/result", {
    turn: 1,
    step: seq,
    message: {
      role: "tool",
      id: `r${seq}`,
      toolCallId: callId,
      content: [{ type: "text", text }],
      isError: text.startsWith("Error:"),
      source: { kind: "tool", callId },
    },
  });
}

function turnEnd(seq: number, reason: Event): Event {
  return event(seq, "turn/end", { turn: 1, reason });
}

async function read(options?: SourceReadOptions): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of new DshSource(root).read(options)) messages.push(message);
  return messages;
}

/* Every block text, sorted when two logs share a write time. */
async function texts(options?: SourceReadOptions, sorted = false): Promise<string[]> {
  const all = (await read(options)).flatMap((message) =>
    message.blocks.map((block) => block.text ?? ""),
  );
  return sorted ? all.sort() : all;
}

describe("DshSource", () => {
  it("reads a turn: prompt, reasoning, tool call, its result and the reply", async () => {
    writeLog({ id: "session-a" }, [
      event(0, "permission/preset", { preset: "danger-full-access" }),
      event(1, "system/message", {
        turn: 1,
        step: 1,
        message: { role: "system", content: [{ type: "text", text: "You are dsh" }] },
      }),
      prompt(2, "list the files"),
      reply(3, [
        { type: "reasoning", text: "ls will do" },
        { type: "tool-call", id: "call-1", name: "bash", arguments: '{"command":"ls"}' },
      ]),
      event(4, "tool/call", { callId: "call-1", name: "bash", arguments: '{"command":"ls"}' }),
      result(5, "call-1", "a.txt"),
      reply(6, [{ type: "text", text: "One file: a.txt" }]),
      turnEnd(7, { kind: "completed" }),
    ]);

    const messages = await read();

    expect(messages.map((message) => [message.role, message.blocks])).toEqual([
      ["user", [{ type: "text", text: "list the files" }]],
      [
        "assistant",
        [
          { type: "thinking", text: "ls will do" },
          {
            type: "tool_call",
            toolName: "bash",
            toolCallId: "call-1",
            toolInput: '{"command":"ls"}',
          },
        ],
      ],
      ["tool", [{ type: "tool_result", toolCallId: "call-1", text: "a.txt", isError: false }]],
      ["assistant", [{ type: "text", text: "One file: a.txt" }]],
    ]);
    expect(messages[0]).toMatchObject({
      source: "dsh",
      sessionId: "session-a",
      timestamp: AT + 2000,
      timestampSource: "message",
      context: { cwd: "/work/project" },
      channel: { platform: "cli", name: "dsh" },
    });
    expect(messages[1]?.model).toEqual({
      id: "deepseek/deepseek-v4-flash",
      provider: "tokenrouter",
    });
  });

  it("keeps the disjoint counts dsh writes, reasoning inside the output", async () => {
    writeLog({ id: "session-a" }, [
      reply(1, [{ type: "text", text: "hi" }], {
        inputTokens: 6,
        outputTokens: 4,
        totalTokens: 15,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        reasoningTokens: 1,
      }),
      reply(2, [{ type: "text", text: "again" }], { inputTokens: 0, outputTokens: 0 }),
    ]);

    const [counted, empty] = await read();

    expect(counted?.usage).toEqual({
      input: 6,
      output: 4,
      cache: { read: 3, write: 2 },
      reasoning: 1,
    });
    expect(empty?.usage).toBeUndefined();
  });

  it("counts retries on the one visible reply, including in the record hook", async () => {
    const step = { turn: 1, step: 6 };
    const chunk = (usage: Event) => ({ type: "chunk", time: AT, chunk: { type: "usage", usage } });
    const first = chunk({ inputTokens: 11, outputTokens: 2, cacheReadTokens: 3 });
    const last = { inputTokens: 13, outputTokens: 3, reasoningTokens: 1 };
    writeLog({ id: "retry" }, [
      event(1, "assistant/attempt", { ...step, stream: [chunk(last), first] }),
      event(2, "llm/retry-started", step),
      event(3, "compaction/summary", { ...step, usage: last }),
      event(4, "assistant/attempt", { ...step, stream: [] }),
      event(5, "llm/retry-started", step),
      reply(6, [{ type: "text", text: "done" }], last),
    ]);

    const hooks: unknown[] = [];
    const messages = await read({
      onRecord: ({ message }) => {
        if (message) hooks.push(message.usage);
      },
    });
    const total = { input: 24, output: 5, cache: { read: 3 }, reasoning: 1 };
    expect(messages.map((message) => message.usage)).toEqual([total]);
    expect(hooks).toEqual([total]);
  });

  it("adds successive attempts to the final stream sample and stops at that step", async () => {
    const step = { turn: 1, step: 1 };
    const chunk = (inputTokens: number) => ({
      type: "chunk",
      time: AT,
      chunk: { type: "usage", usage: { inputTokens, outputTokens: 1 } },
    });
    writeLog({ id: "streams" }, [
      event(1, "assistant/attempt", { ...step, stream: [chunk(2)] }),
      event(2, "llm/retry-started", step),
      event(3, "assistant/attempt", { ...step, stream: [chunk(3)] }),
      event(4, "llm/retry-started", step),
      event(5, "assistant/message", {
        ...step,
        message: { content: [{ type: "text", text: "ok" }] },
        stream: [chunk(5)],
      }),
      reply(6, [{ type: "text", text: "next" }]),
    ]);

    expect((await read()).map((message) => message.usage)).toEqual([
      { input: 10, output: 3 },
      undefined,
    ]);
  });

  it("leaves an abandoned step's tokens out of the next reply", async () => {
    const step = { turn: 1, step: 1 };
    const usage = { inputTokens: 11, outputTokens: 2 };
    const stream = [{ type: "chunk", time: AT, chunk: { type: "usage", usage } }];
    writeLog({ id: "abandoned" }, [
      event(1, "assistant/attempt", { ...step, stream }),
      event(2, "llm/retry-started", step),
      reply(3, [{ type: "text", text: "next" }]),
    ]);

    expect((await read()).map((message) => message.usage)).toEqual([undefined]);
  });

  it.each([
    { turn: 2, step: 3 },
    { turn: 1, step: 4 },
  ])("replaces a sample despite an unrelated retry at $turn/$step", async (other) => {
    const usage = { inputTokens: 11, outputTokens: 2 };
    const stream = [{ type: "chunk", time: AT, chunk: { type: "usage", usage } }];
    writeLog({ id: "replace" }, [
      event(1, "assistant/attempt", { turn: 1, step: 3, stream }),
      event(2, "llm/retry-started", other),
      reply(3, [{ type: "text", text: "done" }], { inputTokens: 13, outputTokens: 3 }),
    ]);

    expect((await read()).map((message) => message.usage)).toEqual([{ input: 13, output: 3 }]);
  });

  it("names injected context after its kind, so only typed prompts read as the user", async () => {
    writeLog({ id: "session-a" }, [
      prompt(1, "solve it"),
      prompt(2, "<system-reminder>workspace instructions", "agent-instructions"),
      prompt(3, "Time sampled while preparing turn 1", "time-context"),
    ]);

    const messages = await read();

    expect(messages.map((message) => message.author)).toEqual([
      { platform: "cli", name: expect.any(String) as string },
      { platform: "extension", name: "agent-instructions", isBot: true },
      { platform: "extension", name: "time-context", isBot: true },
    ]);
    expect(messages[0]?.author?.isBot).toBeUndefined();
  });

  it("gives a subagent run its parent, and its prompt to the parent agent", async () => {
    writeLog({ id: "b5a85cae", parent: "session-lead" }, [prompt(1, "dig into the carrier")]);
    writeLog({ id: "c6b96dbf", depth: 2, cwd: "/work/other" }, [prompt(1, "and this one")]);

    const messages = await read();

    expect(messages.map((message) => [message.sessionId, message.context])).toEqual(
      expect.arrayContaining([
        ["b5a85cae", { cwd: "/work/project", parentSessionId: "session-lead" }],
        ["c6b96dbf", { cwd: "/work/other" }],
      ]),
    );
    expect(messages.map((message) => message.author)).toEqual([
      { platform: "cli", name: "dsh", isBot: true },
      { platform: "cli", name: "dsh", isBot: true },
    ]);
  });

  it("opens the session when the header says, not at the first message", async () => {
    writeLog({ id: "session-a" }, [prompt(5, "late start")]);

    const [message] = await read();

    expect([message?.timestamp, message?.sessionCreatedAt]).toEqual([AT + 5000, AT]);
    expect((await create("dsh", { path: root }).list())[0]?.createdAt).toBe(AT);
  });

  it("says when a turn ended early, and keeps quiet when it just finished", async () => {
    writeLog({ id: "session-a" }, [
      turnEnd(1, { kind: "completed" }),
      turnEnd(2, { kind: "error", error: { message: "no API key", code: "MISSING_CREDENTIAL" } }),
      turnEnd(3, { kind: "interrupted" }),
      turnEnd(4, { kind: "aborted", reason: "user" }),
    ]);

    const messages = await read();

    expect(messages.map((message) => message.blocks)).toEqual([
      [{ type: "stop", stopReason: "error", text: "no API key" }],
      [{ type: "stop", stopReason: "interrupted" }],
      [{ type: "stop", stopReason: "aborted", text: "user" }],
    ]);
  });

  it("keeps a failed tool result's flag and says an image was there", async () => {
    writeLog({ id: "session-a" }, [
      result(1, "call-1", "Error: no such file"),
      event(2, "user/message", {
        role: "user",
        id: "u2",
        content: [
          { type: "text", text: "look" },
          { type: "image", attachment: { attachmentId: "x", mediaType: "image/png" } },
        ],
        source: { kind: "user" },
      }),
    ]);

    const messages = await read();

    expect(messages[0]?.blocks).toEqual([
      { type: "tool_result", toolCallId: "call-1", text: "Error: no such file", isError: true },
    ]);
    expect(messages[1]?.blocks.map((block) => block.text)).toEqual(["look", "[image image/png]"]);
  });

  it("skips attempts and log events, which repeat or never reach the model", async () => {
    writeLog({ id: "session-a" }, [
      event(1, "assistant/attempt", { turn: 1, step: 1, stream: [] }),
      event(2, "session/title", { title: "Files", source: { kind: "provider" } }),
      event(3, "agent/inbox/spliced", { inserted: [{ role: "user", content: [] }] }),
      event(4, "something/new", { content: [{ type: "text", text: "unknown" }] }),
      prompt(5, "only me"),
    ]);

    expect(await texts()).toEqual(["only me"]);
  });

  it("reads what a log holds before a frame dsh is still writing", async () => {
    writeLog({ id: "session-live", cut: 3 }, [prompt(1, "written"), prompt(2, "half written")]);
    writeLog({ id: "session-next", cwd: "/work/other" }, [prompt(1, "next")]);

    expect(await texts(undefined, true)).toEqual(["next", "written"]);
  });

  it("reads every frame of a log small enough for one read", async () => {
    writeLog({ id: "session-small" }, [prompt(1, "one"), prompt(2, "two"), prompt(3, "three")]);

    expect(await texts()).toEqual(["one", "two", "three"]);
  });

  it("reads a log dsh wrote with compression off", async () => {
    writeLog({ id: "session-plain", plain: true }, [prompt(1, "plain text")]);

    expect(await texts()).toEqual(["plain text"]);
  });

  it("leaves out a log of a generation it doesn't know", async () => {
    writeLog({ id: "session-v5", version: 5 }, [prompt(1, "future")]);
    writeLog({ id: "session-v4", cwd: "/work/other" }, [prompt(1, "today")]);

    expect(await texts()).toEqual(["today"]);
  });

  it("opens one session by the id in its header", async () => {
    writeLog({ id: "session-a" }, [prompt(1, "a")]);
    writeLog({ id: "session-b", cwd: "/work/other" }, [prompt(1, "b")]);

    expect(await texts({ sessionId: "session-b" })).toEqual(["b"]);
  });

  it("keeps sessions that ran in a directory or below it", async () => {
    writeLog({ id: "session-a", cwd: "/work/project" }, [prompt(1, "here")]);
    writeLog({ id: "session-b", cwd: "/work/project/sub" }, [prompt(1, "below")]);
    writeLog({ id: "session-c", cwd: "/work/project-two" }, [prompt(1, "sibling")]);

    expect(await texts({ cwd: "/work/project" }, true)).toEqual(["below", "here"]);
  });

  it("drops a log last written before activeSince", async () => {
    const since = AT + 60_000;
    const idle = writeLog({ id: "session-idle" }, [prompt(1, "idle")]);
    const live = writeLog({ id: "session-live", cwd: "/work/other" }, [prompt(1, "live")]);
    const [old, fresh] = [new Date(since - 1000), new Date(since + 1000)];
    utimesSync(join(idle, "session.v4.jsonl.zstd"), old, old);
    utimesSync(join(live, "session.v4.jsonl.zstd"), fresh, fresh);

    expect(await texts({ activeSince: since })).toEqual(["live"]);
  });

  it("hands every native line to onRecord, the header included", async () => {
    writeLog({ id: "session-a" }, [event(1, "step/start", { turn: 1, step: 1 }), prompt(2, "hi")]);
    const seen: SourceRecord[] = [];

    await read({ onRecord: (record) => seen.push(record) });

    expect(seen.map((record) => [record.raw.type, record.message?.role])).toEqual([
      ["session", undefined],
      ["step/start", undefined],
      ["user/message", "user"],
    ]);
  });

  it("reads $DSH_HOME/sessions when no path is passed", async () => {
    vi.stubEnv("DSH_HOME", root);
    expect(create("dsh").available()).toBe(false);
    const home = root;
    root = join(home, "sessions");
    writeLog({ id: "session-home" }, [prompt(1, "from home")]);
    root = home;

    const sessions = await create("dsh").list();

    expect(sessions.map((session) => session.id)).toEqual(["session-home"]);
  });
});
