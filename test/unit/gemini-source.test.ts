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
