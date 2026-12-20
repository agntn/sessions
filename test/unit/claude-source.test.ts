import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import type { Message, SourceReadOptions, SourceRecord } from "../../src/core/types.ts";
import { ClaudeSource } from "../../src/sources/claude.ts";
import { readClaudeSkillListing, type SkillListingPosition } from "../../src/index.ts";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../../src/mcp.ts";

let directory: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function userLine(text: string): string {
  return `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00.000Z", message: { content: text } })}\n`;
}

async function collect(
  source: Readonly<ClaudeSource>,
  options?: SourceReadOptions,
): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of source.read(options)) messages.push(message);
  return messages;
}

describe("ClaudeSource", () => {
  it("rejects invalid listing positions and budgets before reading", async () => {
    await expect(readClaudeSkillListing(" ", {})).rejects.toThrow("session ID");
    for (const options of [
      { listing: -1 },
      { offset: 0.5 },
      { maxChars: 1 },
      { maxChars: 100_001 },
    ]) {
      await expect(readClaudeSkillListing("chat", options)).rejects.toThrow(RangeError);
    }
  });

  it("pages recorded catalogs without numbering them as messages", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const listing = (content: string) =>
      JSON.stringify({
        type: "attachment",
        attachment: { type: "skill_listing", content },
        timestamp: "2026-01-01T00:00:00Z",
      });
    const text = "a𐐀\n ";
    writeFileSync(
      join(directory, "chat.jsonl"),
      [
        userLine("first"),
        listing(text),
        JSON.stringify({ type: "attachment", attachment: { type: "other", content: "private" } }),
        userLine("second"),
        listing("revised"),
      ].join("\n"),
    );
    const options = { path: directory, maxChars: 2 };
    const first = await readClaudeSkillListing(" chat ", options);
    expect(first).toEqual({
      type: "skill_listing",
      timestamp: Date.UTC(2026, 0),
      content: "a",
      status: "truncated",
      listing: 0,
      offset: 0,
      next: { listing: 0, offset: 1 },
    });
    const rest = await readClaudeSkillListing("chat", { path: directory, ...first?.next });
    expect(`${first?.content}${rest?.content}`).toBe(text);
    expect(rest).toMatchObject({ status: "complete", next: { listing: 1, offset: 0 } });
    expect(await readClaudeSkillListing("chat", { path: directory, ...rest?.next })).toEqual({
      type: "skill_listing",
      timestamp: Date.UTC(2026, 0),
      content: "revised",
      status: "complete",
      listing: 1,
      offset: 0,
    });
    await expect(readClaudeSkillListing("chat", { ...options, offset: 2 })).rejects.toThrow(
      "boundary",
    );
    const messages = await collect(new ClaudeSource(directory));
    expect(messages.map((message) => message.blocks)).toEqual([
      [{ type: "text", text: "first" }],
      [{ type: "text", text: "second" }],
    ]);
  });

  it("returns attachment-only slices and their continuation in MCP text", async () => {
    const text = 'a\n"\\𝄞\u0000'.repeat(120);
    const maxChars = 1_000;
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    writeFileSync(
      join(directory, "only.jsonl"),
      [text, "new"]
        .map((content) =>
          JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content } }),
        )
        .join("\n"),
    );
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer();
    const client = new Client({ name: "sessions-test", version: "1.0.0" });
    try {
      await Promise.all([server.connect(peer), client.connect(transport)]);
      const read = async (position?: SkillListingPosition) => {
        const result = await client.callTool({
          name: "sessions_skills",
          arguments: { path: directory, sessionId: " only ", maxChars, ...position },
        });
        const part = result.content[0];
        if (part?.type !== "text") throw new Error("Missing listing text");
        expect(part.text.length).toBeLessThanOrEqual(maxChars);
        return JSON.parse(part.text) as {
          content: string;
          status: string;
          next?: SkillListingPosition;
        };
      };
      let page = await read();
      expect(page.status).toBe("truncated");
      let assembled = "";
      while (page.status === "truncated") {
        expect(page.content.length).toBeGreaterThan(0);
        expect(page.content).not.toMatch(/[\uD800-\uDFFF]/u);
        assembled += page.content;
        expect(page.next).toEqual({ listing: 0, offset: assembled.length });
        page = await read(page.next);
      }
      expect(assembled + page.content).toBe(text);
      expect(page.status).toBe("complete");
      expect(page.next).toEqual({ listing: 1, offset: 0 });
      expect(await read(page.next)).toEqual({
        type: "skill_listing",
        listing: 1,
        offset: 0,
        content: "new",
        status: "complete",
      });
      const missing = await client.callTool({
        name: "sessions_skills",
        arguments: { path: directory, sessionId: "absent" },
      });
      expect(missing.content).toEqual([{ type: "text", text: '{"status":"unknown"}' }]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("reads $CLAUDE_CONFIG_DIR/projects when no path is passed", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    for (const [root, id] of [
      [".claude", "home"],
      ["work", "config"],
    ]) {
      mkdirSync(join(directory, root, "projects", "project"), { recursive: true });
      writeFileSync(join(directory, root, "projects", "project", `${id}.jsonl`), userLine(id));
    }
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, "work"));

    const messages = await collect(new ClaudeSource());

    expect(messages.map((message) => message.sessionId)).toEqual(["config"]);
  });

  it("falls back to ~/.claude/projects when $CLAUDE_CONFIG_DIR is blank", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    mkdirSync(join(directory, ".claude", "projects", "project"), { recursive: true });
    writeFileSync(
      join(directory, ".claude", "projects", "project", "home.jsonl"),
      userLine("home"),
    );
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", " ");

    const messages = await collect(new ClaudeSource());

    expect(messages.map((message) => message.sessionId)).toEqual(["home"]);
  });

  it("reads a native JSONL session without truncating message text", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    const text = "x".repeat(9000);
    writeFileSync(
      join(project, "session.jsonl"),
      `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00.000Z", message: { content: text } })}\n`,
    );

    const messages = [];
    for await (const message of new ClaudeSource(directory).read()) messages.push(message);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.sessionId).toBe("session");
    expect(messages[0]?.blocks[0]?.text).toBe(text);
  });

  it("keeps a record whose text holds U+2028 and U+2029", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    writeFileSync(
      join(project, "session.jsonl"),
      `${userLine("one two three")}${userLine("after")}`,
    );

    const messages = await collect(new ClaudeSource(directory));

    expect(messages.map((message) => message.blocks[0]?.text)).toEqual(["one two three", "after"]);
  });

  it("normalizes native roles, thinking, tool calls, tool results, and mtime fallback", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    const sessionPath = join(project, "tools.jsonl");
    const entries = [
      {
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          content: [
            { type: "thinking", thinking: "considering" },
            { type: "tool_use", id: "tool-1", name: "read", input: { path: "file.txt" } },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] },
      },
      {
        type: "human",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-2",
              content: [
                { type: "text", text: "first" },
                { type: "image", source: "ignored" },
                { type: "text", text: "second" },
              ],
            },
          ],
        },
      },
    ];
    writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    utimesSync(sessionPath, mtime, mtime);

    const messages = [];
    for await (const message of new ClaudeSource(directory).read()) messages.push(message);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      blocks: [
        { type: "thinking", text: "considering" },
        {
          type: "tool_call",
          toolName: "read",
          toolCallId: "tool-1",
          toolInput: '{"path":"file.txt"}',
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      role: "user",
      blocks: [{ type: "tool_result", toolCallId: "tool-1", text: "done" }],
    });
    expect(messages[2]).toMatchObject({
      role: "user",
      timestamp: mtime.getTime(),
      blocks: [{ type: "tool_result", toolCallId: "tool-2", text: "first\nsecond" }],
    });
  });

  it.each([
    { status: { is_error: true }, expected: { isError: true } },
    { status: { is_error: false }, expected: { isError: false } },
    { status: {}, expected: {} },
    { status: { is_error: "true" }, expected: {} },
  ])("preserves native tool status: $status", async ({ status, expected }) => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    writeFileSync(
      join(project, "session.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: "2026-09-24T10:00:01.000Z",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 1", ...status }],
        },
      }),
    );

    const messages = await collect(new ClaudeSource(directory));

    expect(messages.map((message) => message.blocks)).toEqual([
      [{ type: "tool_result", toolCallId: "t1", text: "Exit code 1", ...expected }],
    ]);
  });

  it("opens only the transcripts named after the requested session", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    for (const project of ["project-a", "project-b"]) {
      mkdirSync(join(directory, project));
      writeFileSync(join(directory, project, "wanted.jsonl"), userLine(`${project} wanted`));
    }
    writeFileSync(join(directory, "project-a", "other.jsonl"), userLine("other"));
    symlinkSync(join(directory, "missing.jsonl"), join(directory, "project-b", "trap.jsonl"));
    const source = new ClaudeSource(directory);

    await expect(collect(source)).rejects.toThrow(/ENOENT/);

    const messages = await collect(source, { sessionId: "wanted" });
    const turns = messages.map((message) => `${message.sessionId}: ${message.blocks[0]?.text}`);
    expect(turns.sort((left, right) => left.localeCompare(right))).toEqual([
      "wanted: project-a wanted",
      "wanted: project-b wanted",
    ]);
  });
  it("skips transcripts that never name a directory under the filter", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    const entry = (text: string, cwd?: string) =>
      JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:00.000Z",
        ...(cwd ? { cwd } : {}),
        message: { content: text },
      });
    const write = (name: string, ...lines: readonly string[]): void => {
      writeFileSync(join(project, `${name}.jsonl`), `${lines.join("\n")}\n`);
    };
    write("here", entry("here", "/work/app"));
    write("sibling", entry("sibling", "/work/app-two"));
    write("quoted", entry('"cwd":"/work/app"', "/elsewhere"));
    write("bare", entry("bare"));
    write("escaped", entry("escaped", "/elsewhere").replace("/elsewhere", "/work/\\u0061pp"));
    /* The second entry's `"cwd":"` starts `before` bytes ahead of the 1 MiB read boundary. */
    const straddling = (name: string, before: number) => {
      const later = entry(name, "/work/app/web");
      const head = entry("", "/elsewhere");
      const fill = (1 << 20) - before - head.length - 1 - later.indexOf('"cwd":"');
      write(name, entry("x".repeat(fill), "/elsewhere"), later);
    };
    straddling("key", 3);
    straddling("value", 10);
    const spaced = entry("spaced").replace('"type":', '"cwd" : "/work/app", "type":');
    write("spaced", spaced, entry("spaced later", "/elsewhere"));
    write("giant", entry("giant", `/elsewhere/${"y".repeat(1 << 21)}`));
    const source = new ClaudeSource(directory);
    const texts = async (cwd?: string): Promise<string[]> =>
      (await collect(source, cwd ? { cwd } : {}))
        .map((message) => message.blocks[0]?.text ?? "")
        .map((text) => (text.startsWith("xxx") ? "filler" : text))
        .sort((left, right) => left.localeCompare(right));

    const filler = ["filler", "filler"];
    expect(await texts("/work/app")).toEqual([
      "bare",
      "escaped",
      ...filler,
      "giant",
      "here",
      "key",
      "spaced",
      "spaced later",
      "value",
    ]);
    expect(await texts("/elsewhere/")).toEqual([
      '"cwd":"/work/app"',
      "bare",
      ...filler,
      "giant",
      "key",
      "spaced",
      "spaced later",
      "value",
    ]);
    expect(await texts()).toHaveLength(12);
  });
});

describe("ClaudeSource files", () => {
  it("lists each transcript with its size and write time, without opening it", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(join(project, "nested"), { recursive: true });
    const older = join(project, "older.jsonl");
    const newer = join(project, "nested", "newer.jsonl");
    writeFileSync(older, userLine("older"));
    writeFileSync(newer, userLine("newer turn"));
    writeFileSync(join(project, "notes.txt"), "not a session");
    symlinkSync(join(project, "nested"), join(project, "folder.jsonl"));
    symlinkSync(join(project, "gone"), join(project, "dangling.jsonl"));
    utimesSync(older, 1_700_000_000, 1_700_000_000);
    utimesSync(newer, 1_700_000_100, 1_700_000_100);
    chmodSync(newer, 0o000);

    const files = await new ClaudeSource(directory).files();
    chmodSync(newer, 0o600);

    expect(files).toEqual([
      { path: older, sessionId: "older", size: userLine("older").length, mtime: 1_700_000_000_000 },
      {
        path: newer,
        sessionId: "newer",
        size: userLine("newer turn").length,
        mtime: 1_700_000_100_000,
      },
    ]);
  });
});

describe("ClaudeSource onRecord", () => {
  it("hands over every record, the ones it drops included, before each message", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    const path = join(project, "session.jsonl");
    const title = { type: "summary", summary: "Fix the discount" };
    const listing = {
      type: "attachment",
      attachment: { type: "skill_listing", content: "- review: reads diffs" },
    };
    const reply = {
      type: "assistant",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { content: "On it.", usage: { input_tokens: 12, output_tokens: 3 } },
    };
    writeFileSync(
      path,
      [JSON.stringify(title), "{broken", JSON.stringify(listing), JSON.stringify(reply)].join("\n"),
    );

    const seen: (SourceRecord | Message)[] = [];
    for await (const message of new ClaudeSource(directory).read({
      onRecord: (record) => seen.push(record),
    })) {
      seen.push(message);
    }

    const [message] = seen.slice(-1);
    expect(seen).toEqual([
      { source: "claude", sessionId: "session", file: path, raw: title },
      { source: "claude", sessionId: "session", file: path, raw: listing },
      { source: "claude", sessionId: "session", file: path, raw: reply, message },
      message,
    ]);
    expect(message).toMatchObject({ role: "assistant", blocks: [{ text: "On it." }] });
  });

  it("lets an error thrown by the hook reach the caller", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-claude-"));
    const project = join(directory, "project");
    mkdirSync(project);
    writeFileSync(join(project, "session.jsonl"), userLine("hello"));

    await expect(
      collect(new ClaudeSource(directory), {
        onRecord: () => {
          throw new Error("caller broke");
        },
      }),
    ).rejects.toThrow("caller broke");
  });
});
