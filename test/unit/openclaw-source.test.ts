import { describe, it, expect, beforeEach, afterEach } from "vite-plus/test";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OpenClawSource } from "../../src/sources/openclaw.ts";
import type { Message, SourceReadOptions, SourceRecord } from "../../src/core/types.ts";

let tempDir: string;

function writeJsonl(filename: string, lines: readonly Readonly<Record<string, unknown>>[]): void {
  writeFileSync(join(tempDir, filename), lines.map((l) => JSON.stringify(l)).join("\n"));
}

async function collect(
  source: Readonly<OpenClawSource>,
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

describe("OpenClawSource basic parsing", () => {
  it("parses user and assistant messages", async () => {
    writeJsonl("session-1.jsonl", [
      { type: "session", timestamp: "2026-03-10T10:00:00Z" },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "hello from user" }] },
      },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:02Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "hello from assistant" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].blocks[0].text).toBe("hello from user");
    expect(msgs[1].role).toBe("assistant");
    expect(msgs[1].blocks[0].text).toBe("hello from assistant");
    expect(msgs[0].source).toBe("openclaw");
    expect(msgs[0].sessionId).toBe("session-1");
  });

  it("keeps a record whose text holds U+2028 and U+2029", async () => {
    writeJsonl("session-1.jsonl", [
      { type: "session", timestamp: "2026-03-10T10:00:00Z" },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "one two three" }] },
      },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:02Z",
        message: { role: "assistant", content: [{ type: "text", text: "after" }] },
      },
    ]);
    const msgs = await collect(new OpenClawSource([tempDir]));

    expect(msgs.map((m) => m.blocks[0].text)).toEqual(["one two three", "after"]);
  });

  it("parses toolCall block", async () => {
    writeJsonl("session-tc.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "search", id: "tc-1", input: "query text" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_call",
      toolName: "search",
      toolCallId: "tc-1",
      toolInput: "query text",
    });
  });

  it("parses toolResult block with string content", async () => {
    writeJsonl("session-tr.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "toolResult", id: "tc-1", content: "search results" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_result",
      toolCallId: "tc-1",
      text: "search results",
    });
  });

  it("parses toolResult block with array content", async () => {
    writeJsonl("session-tra.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolResult",
              id: "tc-2",
              content: [
                { type: "text", text: "result line 1" },
                { type: "text", text: "result line 2" },
              ],
            },
          ],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_result",
      toolCallId: "tc-2",
      text: "result line 1\nresult line 2",
    });
  });

  it("uses session timestamp as fallback when message has no timestamp", async () => {
    writeJsonl("session-fallback.jsonl", [
      { type: "session", timestamp: "2026-03-10T10:00:00Z" },
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "no timestamp" }] },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].timestamp).toBe(new Date("2026-03-10T10:00:00Z").getTime());
  });

  it("skips unknown roles", async () => {
    writeJsonl("session-roles.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: { role: "system", content: [{ type: "text", text: "skip" }] },
      },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "keep" }] },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("keep");
  });
});

describe("OpenClawSource Discord header parsing", () => {
  it("parses Discord DM header", async () => {
    writeJsonl("session-dm.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Discord alice user id:12345 some stuff] hello there",
            },
          ],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].context?.origin).toBe("discord:dm");
    expect(msgs[0].context?.username).toBe("alice");
    expect(msgs[0].context?.userId).toBe("12345");
    expect(msgs[0].channel).toEqual({ platform: "discord", type: "dm" });
    expect(msgs[0].author?.platform).toBe("discord");
    expect(msgs[0].author?.name).toBe("alice");
    expect(msgs[0].author?.platformId).toBe("12345");
  });

  it("parses Discord Guild header", async () => {
    writeJsonl("session-guild.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Discord Guild #general channel id:67890 guildname] alice: hello",
            },
          ],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].context?.origin).toBe("discord:guild");
    expect(msgs[0].context?.channel).toBe("general");
    expect(msgs[0].context?.channelId).toBe("67890");
    expect(msgs[0].channel).toEqual({
      platform: "discord",
      type: "guild",
      platformId: "67890",
      name: "general",
    });
  });

  it("extracts [from: user (id)] within guild messages", async () => {
    writeJsonl("session-from.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "[Discord Guild #dev channel id:111 server] bob (222): [from: charlie (333)] hey",
            },
          ],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].context?.username).toBe("charlie");
    expect(msgs[0].context?.userId).toBe("333");
    expect(msgs[0].author?.name).toBe("charlie");
    expect(msgs[0].author?.platformId).toBe("333");
  });
});

describe("OpenClawSource session classification", () => {
  it("classifies cron sessions", async () => {
    writeJsonl("session-cron.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "[cron:abc-123 daily-check] run the check" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs[0].context?.origin).toBe("cron");
    expect(msgs[0].context?.cronId).toBe("abc-123");
    expect(msgs[0].context?.cronTask).toBe("daily-check");
    expect(msgs[0].channel).toEqual({ platform: "system", type: "cron" });
  });

  it("classifies heartbeat sessions", async () => {
    writeJsonl("session-hb.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "HEARTBEAT check status" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs[0].context?.origin).toBe("heartbeat");
    expect(msgs[0].channel).toEqual({ platform: "system", type: "heartbeat" });
  });

  it("classifies interactive sessions as default", async () => {
    writeJsonl("session-int.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "just a normal message" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs[0].context?.origin).toBe("interactive");
    expect(msgs[0].channel).toEqual({ platform: "cli", type: "interactive" });
  });
});

describe("OpenClawSource session filter", () => {
  it("opens only the transcript named after the requested session", async () => {
    const message = {
      type: "message",
      timestamp: "2026-03-10T10:00:00Z",
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    };
    writeJsonl("wanted.jsonl", [message]);
    writeJsonl("other.jsonl", [message]);
    symlinkSync(join(tempDir, "missing.jsonl"), join(tempDir, "trap.jsonl"));
    const source = new OpenClawSource([tempDir]);

    await expect(collect(source)).rejects.toThrow(/ENOENT/);

    const msgs = await collect(source, { sessionId: "wanted" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].sessionId).toBe("wanted");
  });
});

describe("OpenClawSource multi-dir support", () => {
  it("accepts multiple sessionsDirs and reads from both", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "memxa-test-"));
    try {
      writeJsonl("session-a.jsonl", [
        {
          type: "message",
          timestamp: "2026-03-10T10:00:00Z",
          message: { role: "user", content: [{ type: "text", text: "from dir 1" }] },
        },
      ]);
      writeFileSync(
        join(dir2, "session-b.jsonl"),
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-10T10:00:01Z",
          message: { role: "user", content: [{ type: "text", text: "from dir 2" }] },
        }),
      );

      const source = new OpenClawSource([tempDir, dir2]);
      const msgs = await collect(source);

      expect(msgs).toHaveLength(2);
      const texts = msgs.map((m) => m.blocks[0].text);
      expect(texts).toContain("from dir 1");
      expect(texts).toContain("from dir 2");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe("OpenClawSource error handling", () => {
  it("skips malformed JSONL lines and continues", async () => {
    writeFileSync(
      join(tempDir, "mixed.jsonl"),
      [
        "not valid json",
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-10T10:00:00Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "survived" }],
          },
        }),
      ].join("\n"),
    );

    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("survived");
  });

  it("skips messages with empty content array", async () => {
    writeJsonl("empty-content.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: { role: "user", content: [] },
      },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:01Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "has content" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("has content");
  });

  it("skips messages with missing message field", async () => {
    writeJsonl("no-message.jsonl", [
      { type: "message", timestamp: "2026-03-10T10:00:00Z" },
      {
        type: "message",
        timestamp: "2026-03-10T10:00:01Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "valid" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("valid");
  });

  it("handles toolResult role correctly", async () => {
    writeJsonl("tool-result.jsonl", [
      {
        type: "message",
        timestamp: "2026-03-10T10:00:00Z",
        message: {
          role: "toolResult",
          content: [{ type: "toolResult", id: "tc-1", content: "result text" }],
        },
      },
    ]);
    const source = new OpenClawSource([tempDir]);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("tool");
  });

  it("available() returns false for non-existent directories", () => {
    const fakePath = join(tmpdir(), `nonexistent-${Date.now()}-${Math.random()}`);
    const source = new OpenClawSource([fakePath]);
    expect(source.available()).toBe(false);
  });
});

describe("OpenClawSource files", () => {
  it("lists transcripts from every directory", async () => {
    const second = mkdtempSync(join(tmpdir(), "memxa-test-"));
    try {
      writeJsonl("first.jsonl", [{ type: "session" }]);
      writeFileSync(join(second, "second.jsonl"), "{}");
      utimesSync(join(tempDir, "first.jsonl"), 1_700_000_100, 1_700_000_100);
      utimesSync(join(second, "second.jsonl"), 1_700_000_000, 1_700_000_000);
      const files = await new OpenClawSource([tempDir, second]).files();
      expect(files).toEqual([
        {
          path: join(second, "second.jsonl"),
          sessionId: "second",
          size: 2,
          mtime: 1_700_000_000_000,
        },
        {
          path: join(tempDir, "first.jsonl"),
          sessionId: "first",
          size: JSON.stringify({ type: "session" }).length,
          mtime: 1_700_000_100_000,
        },
      ]);
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
  });
});

describe("OpenClawSource onRecord", () => {
  it("hands over the session header and every skipped record before each message", async () => {
    const header = { type: "session", timestamp: "2026-03-10T10:00:00Z", cwd: "/work" };
    const change = { type: "model_change", model: "gpt" };
    const reply = {
      type: "message",
      timestamp: "2026-03-10T10:00:01Z",
      message: { role: "assistant", content: [{ type: "text", text: "hey" }] },
    };
    writeJsonl("chat.jsonl", [header, change, reply]);

    const seen: (SourceRecord | Message)[] = [];
    for await (const message of new OpenClawSource([tempDir]).read({
      onRecord: (record) => seen.push(record),
    })) {
      seen.push(message);
    }

    const message = seen.find((entry) => !("raw" in entry));
    const record = { source: "openclaw", sessionId: "chat", file: join(tempDir, "chat.jsonl") };
    expect(seen).toEqual([
      { ...record, raw: header },
      { ...record, raw: change },
      { ...record, raw: reply, message },
      message,
    ]);
    expect(message).toMatchObject({ role: "assistant", context: { cwd: "/work" } });
  });
});
