import { describe, it, expect, beforeEach, afterEach } from "vite-plus/test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GeminiSource } from "../../src/sources/gemini.ts";
import { listSourceSessions } from "../../src/tool-reader.ts";
import { osUser } from "../../src/core/env.ts";
import type { Message, SourceReadOptions, SourceRecord } from "../../src/core/types.ts";

let tempDir: string;

function writeChat(
  project: string,
  filename: string,
  data: Readonly<Record<string, unknown>>,
): void {
  const dir = join(tempDir, project, "chats");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), JSON.stringify(data));
}

async function collect(
  source: Readonly<GeminiSource>,
  options?: SourceReadOptions,
): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const m of source.read(options)) messages.push(m);
  return messages;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "memxa-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("GeminiSource", () => {
  it("parses user message with string content", async () => {
    writeChat("project-1", "chat-001.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "what is 2+2" }],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].blocks).toEqual([{ type: "text", text: "what is 2+2" }]);
    expect(msgs[0].source).toBe("gemini");
    expect(msgs[0].sessionId).toBe("chat-001");
  });

  it("reads user text Gemini CLI stored as parts", async () => {
    writeChat("project-1", "chat-001.json", {
      messages: [
        { type: "user", content: [{ text: "first" }, { inlineData: {} }, { text: "second" }] },
      ],
    });

    expect((await collect(new GeminiSource(tempDir)))[0]?.blocks).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
  });

  it("parses gemini message with content", async () => {
    writeChat("project-2", "chat-002.json", {
      messages: [{ type: "gemini", timestamp: "2026-03-10T10:00:00Z", content: "the answer is 4" }],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("assistant");
    expect(msgs[0].blocks[0]).toEqual({ type: "text", text: "the answer is 4" });
  });

  it("parses thoughts as thinking blocks", async () => {
    writeChat("project-3", "chat-003.json", {
      messages: [
        {
          type: "gemini",
          timestamp: "2026-03-10T10:00:00Z",
          content: "result",
          thoughts: [{ subject: "math", description: "simple addition" }],
        },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks).toHaveLength(2);
    expect(msgs[0].blocks[0]).toEqual({ type: "thinking", text: "math: simple addition" });
    expect(msgs[0].blocks[1]).toEqual({ type: "text", text: "result" });
  });

  it("parses toolCalls as tool_call blocks", async () => {
    writeChat("project-4", "chat-004.json", {
      messages: [
        {
          type: "gemini",
          timestamp: "2026-03-10T10:00:00Z",
          content: "",
          toolCalls: [{ name: "calculator", id: "tc-1", args: { expr: "2+2" } }],
        },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_call",
      toolName: "calculator",
      toolCallId: "tc-1",
      toolInput: '{"expr":"2+2"}',
    });
  });

  it("parses nested tool result from functionResponse", async () => {
    writeChat("project-5", "chat-005.json", {
      messages: [
        {
          type: "gemini",
          timestamp: "2026-03-10T10:00:00Z",
          content: "",
          toolCalls: [
            {
              name: "calculator",
              id: "tc-1",
              args: { expr: "2+2" },
              result: [{ functionResponse: { response: { output: "4" } } }],
            },
          ],
        },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks).toHaveLength(2);
    expect(msgs[0].blocks[0].type).toBe("tool_call");
    expect(msgs[0].blocks[1]).toEqual({
      type: "tool_result",
      toolCallId: "tc-1",
      text: "4",
    });
  });

  it.each([
    { status: "success", response: { output: "4" }, expected: { text: "4", isError: false } },
    {
      status: "error",
      response: { error: "params must have required property 'file_path'" },
      expected: { text: "params must have required property 'file_path'", isError: true },
    },
    {
      status: "cancelled",
      response: { error: "[Operation Cancelled] Reason: User cancelled the operation." },
      expected: {
        text: "[Operation Cancelled] Reason: User cancelled the operation.",
        isError: true,
      },
    },
    { status: undefined, response: { output: "4" }, expected: { text: "4" } },
    { status: "success", response: { output: "" }, expected: { text: "", isError: false } },
    {
      status: "error",
      response: { output: "", error: "failed" },
      expected: { text: "failed", isError: true },
    },
  ])("preserves native tool status: $status", async ({ status, response, expected }) => {
    writeChat("project-status", "chat-status.json", {
      messages: [
        {
          type: "gemini",
          timestamp: "2026-03-10T10:00:00Z",
          content: "",
          toolCalls: [
            {
              name: "replace",
              id: "tc-1",
              args: {},
              result: [{ functionResponse: { id: "tc-1", name: "replace", response } }],
              status,
            },
          ],
        },
      ],
    });

    const msgs = await collect(new GeminiSource(tempDir));

    expect(msgs[0].blocks[1]).toEqual({ type: "tool_result", toolCallId: "tc-1", ...expected });
  });

  it("skips non-user/non-gemini types", async () => {
    writeChat("project-6", "chat-006.json", {
      messages: [
        { type: "system", timestamp: "2026-03-10T10:00:00Z", content: "skip" },
        { type: "user", timestamp: "2026-03-10T10:00:01Z", content: "keep" },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("keep");
  });

  it("skips entries with empty content and no tool calls", async () => {
    writeChat("project-7", "chat-007.json", {
      messages: [
        { type: "gemini", timestamp: "2026-03-10T10:00:00Z", content: "" },
        { type: "user", timestamp: "2026-03-10T10:00:01Z", content: "" },
        { type: "user", timestamp: "2026-03-10T10:00:02Z", content: "valid" },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("valid");
  });

  it("opens only the chat file named after the requested session", async () => {
    writeChat("alpha", "wanted.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "wanted" }],
    });
    writeChat("alpha", "other.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:01Z", content: "other" }],
    });
    symlinkSync(join(tempDir, "missing.json"), join(tempDir, "alpha", "chats", "trap.json"));
    const source = new GeminiSource(tempDir);

    await expect(collect(source)).rejects.toThrow(/ENOENT/);

    const msgs = await collect(source, { sessionId: "wanted" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].sessionId).toBe("wanted");
    expect(msgs[0].blocks[0].text).toBe("wanted");
  });

  it("handles multiple projects with separate chat dirs", async () => {
    writeChat("alpha", "chat-a.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "from alpha" }],
    });
    writeChat("beta", "chat-b.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:01Z", content: "from beta" }],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(2);
    const texts = msgs.map((m) => m.blocks[0].text);
    expect(texts).toContain("from alpha");
    expect(texts).toContain("from beta");
  });

  it("assigns correct author for user and gemini", async () => {
    writeChat("project-9", "chat-009.json", {
      messages: [
        { type: "user", timestamp: "2026-03-10T10:00:00Z", content: "from user" },
        { type: "gemini", timestamp: "2026-03-10T10:00:01Z", content: "from gemini" },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs[0].author).toEqual({ platform: "cli", name: osUser() });
    expect(msgs[1].author).toEqual({ platform: "cli", name: "gemini", isBot: true });
  });

  it("skips invalid JSON files gracefully", async () => {
    const dir = join(tempDir, "bad-project", "chats");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bad.json"), "not valid json");
    writeChat("good-project", "good.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "valid" }],
    });

    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("valid");
  });

  it("preserves long content", async () => {
    writeChat("project-trunc", "chat-trunc.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "x".repeat(10000) }],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs[0].blocks[0].text).toHaveLength(10000);
  });

  it("uses displayName as toolName fallback", async () => {
    writeChat("project-dn", "chat-dn.json", {
      messages: [
        {
          type: "gemini",
          timestamp: "2026-03-10T10:00:00Z",
          content: "",
          toolCalls: [{ displayName: "myTool", id: "tc-dn", args: {} }],
        },
      ],
    });
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs[0].blocks[0].toolName).toBe("myTool");
  });

  it("available() returns false for nonexistent directory", () => {
    const source = new GeminiSource(join(tempDir, "does-not-exist"));
    expect(source.available()).toBe(false);
  });

  it("available() returns true for existing directory", () => {
    const source = new GeminiSource(tempDir);
    expect(source.available()).toBe(true);
  });

  it("skips files that are not .json", async () => {
    const dir = join(tempDir, "project-txt", "chats");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "not a json file");
    writeChat("project-txt", "real.json", {
      messages: [{ type: "user", timestamp: "2026-03-10T10:00:00Z", content: "json file" }],
    });

    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("json file");
  });

  it("falls back to file mtime when message has no timestamp", async () => {
    writeChat("project-nots", "chat-nots.json", {
      messages: [{ type: "user", content: "no timestamp" }],
    });
    const chatPath = join(tempDir, "project-nots", "chats", "chat-nots.json");
    const mtimeMs = statSync(chatPath).mtimeMs;
    const source = new GeminiSource(tempDir);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].timestamp).toBe(mtimeMs);
  });
});

describe("GeminiSource files", () => {
  it("lists chat files with the session read() gives them", async () => {
    writeChat("project-1", "chat-001.json", { messages: [] });
    writeChat("project-2", "chat-002.json", { messages: [] });
    const first = join(tempDir, "project-1", "chats", "chat-001.json");
    const second = join(tempDir, "project-2", "chats", "chat-002.json");
    utimesSync(first, 1_700_000_100, 1_700_000_100);
    utimesSync(second, 1_700_000_000, 1_700_000_000);
    symlinkSync(join(tempDir, "gone.json"), join(tempDir, "project-1", "chats", "dangling.json"));
    writeFileSync(join(tempDir, "project-1", "chats", "broken.json"), "not json");
    utimesSync(join(tempDir, "project-1", "chats", "broken.json"), 1_700_000_200, 1_700_000_200);
    const size = JSON.stringify({ messages: [] }).length;

    expect(await new GeminiSource(tempDir).files()).toEqual([
      { path: second, sessionId: "chat-002", size, mtime: 1_700_000_000_000 },
      { path: first, sessionId: "chat-001", size, mtime: 1_700_000_100_000 },
      {
        path: join(tempDir, "project-1", "chats", "broken.json"),
        sessionId: "broken",
        size: 8,
        mtime: 1_700_000_200_000,
      },
    ]);
  });
});

describe("GeminiSource storage migration", () => {
  const project = "/work/app";
  const hashed = createHash("sha256").update(project).digest("hex");
  const chat = {
    messages: [
      { type: "user", timestamp: "2026-03-10T10:00:00Z", content: "hi" },
      { type: "gemini", timestamp: "2026-03-10T10:00:01Z", content: "hello" },
    ],
  };

  /* What Gemini CLI's migration leaves: the hashed folder and its named copy. */
  function migrate(): void {
    writeChat(hashed, "session-abc.json", chat);
    writeChat("app", "session-abc.json", chat);
    writeFileSync(join(tempDir, "app", ".project_root"), project);
  }

  it("reads a migrated chat once, from the folder that knows its cwd", async () => {
    migrate();
    const source = new GeminiSource(tempDir);

    const msgs = await collect(source);
    expect(msgs.map((m) => m.blocks[0].text)).toEqual(["hi", "hello"]);
    expect(msgs.every((m) => m.context?.cwd === project)).toBe(true);
    expect(await collect(source, { sessionId: "session-abc" })).toHaveLength(2);
    expect((await source.files()).map((file) => file.path)).toEqual([
      join(tempDir, "app", "chats", "session-abc.json"),
    ]);
  });

  it("keeps a hashed chat the named folder never got", async () => {
    migrate();
    writeChat(hashed, "session-old.json", chat);

    const files = await new GeminiSource(tempDir).files();
    expect(files.map((file) => file.sessionId).sort()).toEqual(["session-abc", "session-old"]);
  });

  it("matches a project root written with a trailing newline", async () => {
    migrate();
    writeFileSync(join(tempDir, "app", ".project_root"), `${project}\n`);
    const source = new GeminiSource(tempDir);

    expect(await source.files()).toHaveLength(1);
    expect((await collect(source)).map((m) => m.context?.cwd)).toEqual([project, project]);
  });

  it("keeps a hashed folder no sibling claims", async () => {
    writeChat(hashed, "session-abc.json", chat);
    writeFileSync(join(tempDir, hashed, ".project_root"), project);
    writeChat("other", "session-abc.json", chat);
    writeFileSync(join(tempDir, "other", ".project_root"), "/work/other");

    expect(await new GeminiSource(tempDir).files()).toHaveLength(2);
  });
});

describe("GeminiSource storage migration on Windows", () => {
  const windowsHash = createHash("sha256").update("C:\\Work\\App").digest("hex");
  const chat = (messages: readonly string[], projectHash = windowsHash) => ({
    projectHash,
    messages: messages.map((content, index) => ({
      type: index % 2 ? "gemini" : "user",
      timestamp: `2026-03-10T10:00:0${index}Z`,
      content,
    })),
  });

  /* The hash keeps the path's case, `.project_root` doesn't. */
  function migrate(named = chat(["hi", "hello"])): void {
    writeChat(windowsHash, "session-abc.json", chat(["hi", "hello"]));
    writeChat("app", "session-abc.json", named);
    writeFileSync(join(tempDir, "app", ".project_root"), "c:\\work\\app");
  }

  it("reads the copy once when its chat records the hashed folder", async () => {
    migrate();
    const source = new GeminiSource(tempDir);

    expect((await collect(source)).map((m) => m.context?.cwd)).toEqual([
      "c:\\work\\app",
      "c:\\work\\app",
    ]);
    expect((await source.files()).map((file) => file.path)).toEqual([
      join(tempDir, "app", "chats", "session-abc.json"),
    ]);
  });

  it("still skips the stale hashed chat after the session went on in the copy", async () => {
    migrate(chat(["hi", "hello", "more", "sure"]));

    const msgs = await collect(new GeminiSource(tempDir));
    expect(msgs.map((m) => m.blocks[0].text)).toEqual(["hi", "hello", "more", "sure"]);
  });

  it("matches a copy without a recorded hash by its bytes", async () => {
    const { projectHash: _, ...bare } = chat(["hi", "hello"]);
    writeChat(windowsHash, "session-abc.json", bare);
    writeChat("app", "session-abc.json", bare);

    expect((await new GeminiSource(tempDir).files()).map((file) => file.path)).toEqual([
      join(tempDir, "app", "chats", "session-abc.json"),
    ]);
  });

  it("lists past a hashed chat it can't read", async () => {
    const { projectHash: _, ...bare } = chat(["hi", "hello"]);
    writeChat("app", "session-abc.json", bare);
    mkdirSync(join(tempDir, windowsHash, "chats"), { recursive: true });
    symlinkSync(
      join(tempDir, "gone.json"),
      join(tempDir, windowsHash, "chats", "session-abc.json"),
    );

    expect((await new GeminiSource(tempDir).files()).map((file) => file.sessionId)).toEqual([
      "session-abc",
    ]);
  });

  it("keeps both when the named chat belongs to another project", async () => {
    migrate(chat(["hi", "hello"], "f".repeat(64)));

    expect(await new GeminiSource(tempDir).files()).toHaveLength(2);
  });
});

describe("GeminiSource onRecord", () => {
  it("hands over info entries it skips, each before its message", async () => {
    const info = { type: "info", content: "Switched model" };
    const reply = { type: "gemini", timestamp: "2026-03-10T10:00:01Z", content: "hello" };
    writeChat("project", "chat.json", { messages: [info, reply] });

    const seen: (SourceRecord | Message)[] = [];
    for await (const message of new GeminiSource(tempDir).read({
      onRecord: (record) => seen.push(record),
    })) {
      seen.push(message);
    }

    const message = seen.find((entry) => !("raw" in entry));
    const record = {
      source: "gemini",
      sessionId: "chat",
      file: join(tempDir, "project", "chats", "chat.json"),
    };
    expect(seen).toEqual([{ ...record, raw: info }, { ...record, raw: reply, message }, message]);
    expect(message).toMatchObject({ role: "assistant", blocks: [{ text: "hello" }] });
  });
});

describe("GeminiSource .jsonl chats", () => {
  const header = {
    sessionId: "abc",
    projectHash: "0".repeat(64),
    startTime: "2026-05-10T11:14:57Z",
  };
  const user = {
    id: "1",
    type: "user",
    timestamp: "2026-05-10T11:15:00Z",
    content: [{ text: "hi" }],
  };
  const reply = { id: "2", type: "gemini", timestamp: "2026-05-10T11:15:01Z", content: "hello" };

  /* One line per record, the way Gemini CLI appends them. */
  function writeLog(name: string, lines: readonly unknown[]): string {
    const dir = join(tempDir, "app", "chats");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    return path;
  }

  /* Text of every message read, in order. */
  async function texts(): Promise<(string | undefined)[]> {
    return (await collect(new GeminiSource(tempDir))).map((m) => m.blocks[0]?.text);
  }

  it("reads a chat Gemini CLI wrote line by line", async () => {
    const path = writeLog("session-2026-05-10T11-14-abc.jsonl", [header, user, reply]);
    const source = new GeminiSource(tempDir);

    expect((await collect(source)).map((m) => [m.role, m.blocks])).toEqual([
      ["user", [{ type: "text", text: "hi" }]],
      ["assistant", [{ type: "text", text: "hello" }]],
    ]);
    expect((await source.files()).map((file) => [file.path, file.sessionId])).toEqual([
      [path, "session-2026-05-10T11-14-abc"],
    ]);
    expect(await collect(source, { sessionId: "session-2026-05-10T11-14-abc" })).toHaveLength(2);
  });

  it("keeps the last copy of a message written twice", async () => {
    writeLog("chat.jsonl", [header, user, { ...reply, content: "hel" }, { $set: {} }, reply]);

    expect(await texts()).toEqual(["hi", "hello"]);
  });

  it("drops what a rewind took back", async () => {
    const more = { ...reply, id: "3", content: "more" };
    writeLog("chat.jsonl", [header, user, reply, more, { $rewindTo: "2" }, { ...user, id: "4" }]);

    expect(await texts()).toEqual(["hi", "hi"]);
  });

  it("applies patches to text, tool results, removals and order", async () => {
    const call = { id: "c", name: "ls", args: {}, status: "success" };
    const tool = { ...reply, content: "", toolCalls: [call] };
    const result = [{ functionResponse: { response: { output: "a.txt" } } }];
    const patch = {
      id: "1",
      content: [{ text: "edited" }],
      updates: [{ id: "2", toolCalls: [{ id: "c", result }] }],
    };
    writeLog("chat.jsonl", [
      header,
      user,
      tool,
      { ...reply, id: "3", content: "gone" },
      { $patch: patch },
      { $patch: { removeIds: ["3"], orderIds: ["1"] } },
    ]);

    const msgs = await collect(new GeminiSource(tempDir));
    expect(msgs.map((m) => m.blocks)).toEqual([
      [
        { type: "tool_call", toolName: "ls", toolCallId: "c", toolInput: "{}" },
        { type: "tool_result", toolCallId: "c", text: "a.txt", isError: false },
      ],
      [{ type: "text", text: "edited" }],
    ]);
  });

  it("starts over from a full message list in $set", async () => {
    writeLog("chat.jsonl", [header, user, { $set: { messages: [reply] } }]);

    expect(await texts()).toEqual(["hello"]);
  });

  it("reads a resumed chat from its .jsonl, not the .json it left behind", async () => {
    writeChat("app", "chat.json", { ...header, messages: [user] });
    writeLog("chat.jsonl", [header, user, reply]);

    expect((await new GeminiSource(tempDir).files()).map((file) => file.path)).toEqual([
      join(tempDir, "app", "chats", "chat.jsonl"),
    ]);
    expect(await texts()).toEqual(["hi", "hello"]);
  });

  it("resumes past appended lines and restarts after a rewind", async () => {
    const path = writeLog("chat.jsonl", [header, user]);
    const source = new GeminiSource(tempDir);
    const first = await source.resume(path);
    writeFileSync(path, `${JSON.stringify(reply)}\n`, { flag: "a" });
    const second = await source.resume(path, { position: first.position });
    writeFileSync(path, `${JSON.stringify({ $rewindTo: "2" })}\n`, { flag: "a" });
    const third = await source.resume(path, { position: second.position });

    expect([first, second, third].map((read) => [read.messages.length, read.restarted])).toEqual([
      [1, false],
      [1, false],
      [1, true],
    ]);
    expect(second.messages[0]?.blocks).toEqual([{ type: "text", text: "hello" }]);
  });

  it("hands every line to onRecord, each message on the line that wrote it", async () => {
    const stale = { ...reply, content: "hel" };
    const set = { $set: { lastUpdated: "2026-05-10T11:15:02Z" } };
    const path = writeLog("chat.jsonl", [header, user, stale, set, reply]);

    const seen: (SourceRecord | Message)[] = [];
    for await (const message of new GeminiSource(tempDir).read({
      onRecord: (record) => seen.push(record),
    })) {
      seen.push(message);
    }

    const [hi, hello] = seen.filter((entry) => !("raw" in entry));
    const record = { source: "gemini", sessionId: "chat", file: path };
    expect(seen).toEqual([
      { ...record, raw: header },
      { ...record, raw: user, message: hi },
      { ...record, raw: stale },
      { ...record, raw: set },
      { ...record, raw: reply, message: hello },
      hi,
      hello,
    ]);
  });

  it("doesn't call a first resume a restart", async () => {
    const path = writeLog("chat.jsonl", [header, user, { $patch: { id: "1", content: "hey" } }]);

    const read = await new GeminiSource(tempDir).resume(path);
    expect(read.restarted).toBe(false);
    expect(read.messages.map((m) => m.blocks[0]?.text)).toEqual(["hey"]);
  });

  it("resumes past a patch or rewind that only touches new messages", async () => {
    const path = writeLog("chat.jsonl", [header, user]);
    const source = new GeminiSource(tempDir);
    const first = await source.resume(path);
    const more = { ...reply, id: "3", content: "more" };
    const tail = [reply, { $patch: { id: "2", content: "hey" } }, more, { $rewindTo: "3" }];
    writeFileSync(path, tail.map((line) => `${JSON.stringify(line)}\n`).join(""), { flag: "a" });
    const second = await source.resume(path, { position: first.position });

    expect(second.restarted).toBe(false);
    expect(second.messages.map((m) => m.blocks[0]?.text)).toEqual(["hey"]);
  });

  it("resumes a rewritten message from the top", async () => {
    const path = writeLog("chat.jsonl", [header, user, reply]);
    const source = new GeminiSource(tempDir);
    const first = await source.resume(path);
    writeFileSync(path, `${JSON.stringify({ ...reply, content: "bye" })}\n`, { flag: "a" });
    const second = await source.resume(path, { position: first.position });

    expect(second.restarted).toBe(true);
    expect(second.messages.map((m) => m.blocks[0]?.text)).toEqual(["hi", "bye"]);
  });

  it("skips the context Gemini CLI injects when picking the snippet", async () => {
    const injected = ["<session_context>\nThis is the Gemini CLI.", "<hook_context>extra"];
    writeLog("chat.jsonl", [
      header,
      ...injected.map((text, i) => ({ ...user, id: `c${i}`, content: [{ text }] })),
      { ...user, id: "3", content: [{ text: "fix the login test" }] },
    ]);
    const page = await listSourceSessions(new GeminiSource(tempDir), { offset: 0, limit: 10 });

    expect(page.sessions[0]?.snippet).toBe("fix the login test");
  });

  it("skips lines that won't parse", async () => {
    const path = writeLog("chat.jsonl", [header, user]);
    writeFileSync(path, `${JSON.stringify(user).slice(0, 10)}\n${JSON.stringify(reply)}`, {
      flag: "a",
    });

    expect(await texts()).toEqual(["hi", "hello"]);
  });
});
