import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Message } from "../../src/core/types.ts";

vi.mock("../../src/core/env.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/env.ts")>();
  return { ...actual, osUser: () => "testuser" };
});

import { OpenCodeSource } from "../../src/sources/opencode.ts";

/** One OpenCode part as the reader selects it, with `rid` as its rowid. */
interface Part {
  readonly pdata: string;
  readonly role: string;
  readonly tc: number | string;
  readonly sid: string;
  readonly rid: number;
}

let directory: string;
let dbPath: string;

/* Writes the parts into a real OpenCode database, one native message per part. */
function database(
  parts: readonly Part[],
  sessions: readonly (readonly [id: string, directory: string, updatedAt?: number])[] = [],
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session (
        id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS part (session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.exec("BEGIN");
    const message = db.prepare("INSERT INTO message VALUES (?, ?)");
    const part = db.prepare(
      "INSERT INTO part (rowid, session_id, message_id, time_created, data) VALUES (?, ?, ?, ?, ?)",
    );
    for (const { pdata, role, tc, sid, rid } of parts) {
      message.run(`m${rid}`, JSON.stringify({ role }));
      part.run(rid, sid, `m${rid}`, tc, pdata);
    }
    const session = db.prepare(
      "INSERT INTO session (id, directory, time_updated) VALUES (?, ?, ?)",
    );
    for (const [id, cwd, updatedAt = 0] of sessions) session.run(id, cwd, updatedAt);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function v2Database(): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT
      );
      CREATE TABLE session_part (
        message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, time_created INTEGER, data TEXT,
        PRIMARY KEY (message_id, ordinal)
      );
      INSERT INTO session_v2 VALUES ('shared', '/work/new', 300), ('new', '/elsewhere', 100);
      INSERT INTO session_message VALUES
        ('m1', 'shared', 'user', 1, 100, '{"text":"question","files":[]}'),
        ('m2', 'shared', 'assistant', 2, 100,
          '{"model":{"id":"a","providerID":"b"},"tokens":{"input":10,"output":5,"reasoning":2},"content":[]}'),
        ('m3', 'shared', 'idle', 3, 300, '{"outcome":"completed"}'),
        ('m4', 'new', 'user', 1, 100, '{"text":"another prompt"}');
      INSERT INTO session_part VALUES
        ('m2', 'shared', 2, 'text', 200, '{"type":"text","text":"answer"}'),
        ('m2', 'shared', 1, 'tool', 200,
          '{"type":"tool","id":"c","name":"read","state":{"status":"completed","input":{},"content":[{"type":"text","text":"ok"}]}}'),
        ('m2', 'shared', 0, 'reasoning', 200, '{"type":"reasoning","text":"idea"}');
    `);
  } finally {
    db.close();
  }
}

const text = (at: Pick<Part, "sid" | "rid" | "tc">, body: string): Part => ({
  pdata: JSON.stringify({ type: "text", text: body }),
  role: "user",
  ...at,
});

async function collect(
  source: Readonly<OpenCodeSource>,
  options?: Parameters<OpenCodeSource["read"]>[0],
): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of source.read(options)) messages.push(message);
  return messages;
}

describe("OpenCodeSource", () => {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "sessions-opencode-"));
    dbPath = join(directory, "opencode.db");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads v2 prompts without parts and puts reply parts in ordinal order", async () => {
    v2Database();
    const source = new OpenCodeSource(dbPath);
    const messages = await collect(source, { activeSince: 200 });
    expect(messages).toMatchObject([
      { role: "user", blocks: [{ text: "question" }], context: { cwd: "/work/new" } },
      {
        role: "assistant",
        blocks: [{ type: "thinking", text: "idea" }],
        model: { id: "a", provider: "b" },
        usage: { input: 10, output: 7, reasoning: 2 },
      },
      {
        blocks: [
          { type: "tool_call", toolCallId: "c", toolName: "read", toolInput: "{}" },
          { type: "tool_result", toolCallId: "c", text: '[{"type":"text","text":"ok"}]' },
        ],
      },
      { blocks: [{ text: "answer" }] },
    ]);
    expect(messages.filter((message) => message.usage)).toHaveLength(1);
    expect(
      await source.summaryWindow(0, 1, { cwd: "/work", since: 200, until: 200 }),
    ).toMatchObject({
      total: 1,
      sessions: [
        { id: "shared", createdAt: 100, updatedAt: 200, messageCount: 4, snippetText: "question" },
      ],
    });
  });

  it("lists both generations but reads a migrated session only once", async () => {
    database(
      [
        text({ sid: "shared", rid: 1, tc: 100 }, "question"),
        text({ sid: "old", rid: 2, tc: 250 }, "legacy"),
      ],
      [
        ["shared", "/old"],
        ["old", "/work/old"],
      ],
    );
    v2Database();
    const source = new OpenCodeSource(dbPath);
    expect(await source.summaryWindow(0, 3)).toMatchObject({
      total: 3,
      sessions: [
        { id: "old", snippetText: "legacy" },
        { id: "shared", messageCount: 4, cwd: "/work/new" },
        { id: "new", snippetText: "another prompt" },
      ],
    });
    expect((await collect(source)).map((message) => message.sessionId)).toEqual([
      "new",
      "shared",
      "shared",
      "shared",
      "shared",
      "old",
    ]);
    expect(await collect(source, { sessionId: "old" })).toMatchObject([
      { blocks: [{ text: "legacy" }], context: { cwd: "/work/old" } },
    ]);
  });

  it("finds the newest readable legacy session under the directory", async () => {
    database(
      [
        text({ sid: "root", rid: 1, tc: 100 }, "root"),
        text({ sid: "nested", rid: 2, tc: 200 }, "nested"),
        text({ sid: "sibling", rid: 3, tc: 100 }, "sibling"),
        text({ sid: "hidden", rid: 4, tc: 100 }, ""),
        text({ sid: "orphan", rid: 5, tc: 100 }, "orphan"),
        text({ sid: "blank", rid: 6, tc: 100 }, "blank"),
      ],
      [
        ["root", "/work/app", 100],
        ["nested", "/work/app/src", 800],
        ["sibling", "/work/app-two", 1000],
        ["hidden", "/work/app", 1200],
        ["blank", "", 1300],
      ],
    );
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/work/app")).toEqual({
      source: "opencode",
      sessionId: "nested",
      updatedAt: 800,
      cwd: "/work/app/src",
    });
  });

  it("skips the excluded session before picking the newest", async () => {
    database(
      [
        text({ sid: "current", rid: 1, tc: 100 }, "current"),
        text({ sid: "previous", rid: 2, tc: 100 }, "previous"),
        text({ sid: "only", rid: 3, tc: 100 }, "only"),
      ],
      [
        ["current", "/work/app", 300],
        ["previous", "/work/app", 200],
        ["only", "/work/other", 400],
      ],
    );
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/work/app", "current")).toEqual({
      source: "opencode",
      sessionId: "previous",
      updatedAt: 200,
      cwd: "/work/app",
    });
    expect(await source.lastSession("/work/app", "previous")).toMatchObject({
      sessionId: "current",
    });
    expect(await source.lastSession("/work/other", "only")).toBeUndefined();
  });

  it("finds v2 sessions by their native update time", async () => {
    v2Database();
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/work")).toEqual({
      source: "opencode",
      sessionId: "shared",
      updatedAt: 300,
      cwd: "/work/new",
    });
    expect(await source.lastSession("/work", "shared")).toBeUndefined();
    expect(await source.lastSession("/elsewhere")).toEqual({
      source: "opencode",
      sessionId: "new",
      updatedAt: 100,
      cwd: "/elsewhere",
    });
  });

  it("prefers v2 rows and masks legacy duplicates by session id", async () => {
    database([text({ sid: "shared", rid: 1, tc: 900 }, "legacy")], [["shared", "/old", 2000]]);
    v2Database();
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/old")).toBeUndefined();
    expect(await source.lastSession("/work")).toEqual({
      source: "opencode",
      sessionId: "shared",
      updatedAt: 300,
      cwd: "/work/new",
    });
  });

  it("skips a newer v2 session with no readable parts", async () => {
    database([text({ sid: "shared", rid: 1, tc: 900 }, "legacy")], [["shared", "/old", 2000]]);
    v2Database();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        DELETE FROM session_part;
        DELETE FROM session_message WHERE session_id = 'shared' AND seq = 1;
        UPDATE session_v2 SET directory = '/work/other' WHERE id = 'new';
      `);
    } finally {
      db.close();
    }
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/old")).toBeUndefined();
    expect(await source.lastSession("/work")).toEqual({
      source: "opencode",
      sessionId: "new",
      updatedAt: 100,
      cwd: "/work/other",
    });
  });

  it("breaks ties by session id", async () => {
    database(
      [
        text({ sid: "bravo", rid: 1, tc: 100 }, "bravo"),
        text({ sid: "alpha", rid: 2, tc: 100 }, "alpha"),
      ],
      [
        ["bravo", "/work/app", 500],
        ["alpha", "/work/app", 500],
      ],
    );
    const source = new OpenCodeSource(dbPath);
    expect(await source.lastSession("/work/app")).toEqual({
      source: "opencode",
      sessionId: "alpha",
      updatedAt: 500,
      cwd: "/work/app",
    });
    expect(await source.lastSession("/work/app", "alpha")).toMatchObject({ sessionId: "bravo" });
  });

  it.each([
    ["session_part", ["old"]],
    ["message", ["shared", "new"]],
  ] as const)("reads the complete schema when %s is missing", async (missing, expected) => {
    database([text({ sid: "old", rid: 1, tc: 100 }, "legacy")]);
    v2Database();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`DROP TABLE ${missing}`);
    } finally {
      db.close();
    }

    const source = new OpenCodeSource(dbPath);
    const page = await source.summaryWindow(0, 3);
    expect(page.sessions.map((session) => session.id)).toEqual(expected);
    expect(new Set((await collect(source)).map((message) => message.sessionId))).toEqual(
      new Set(expected),
    );
  });

  it("reports an incomplete archive instead of listing it as empty", async () => {
    database([]);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("DROP TABLE message");
    } finally {
      db.close();
    }
    const source = new OpenCodeSource(dbPath);
    await expect(collect(source)).rejects.toThrow("No complete OpenCode session schema");
    await expect(source.summaryWindow(0, 1)).rejects.toThrow("No complete OpenCode session schema");
    await expect(source.lastSession("/work")).rejects.toThrow(
      "No complete OpenCode session schema",
    );
  });

  it.each([
    ["empty session", 0, 0],
    ["prompt only", 1, 1],
    ["prompt and unfinished reply", 1, 3],
    ["unfinished reply alone", 2, 3],
  ] as const)(
    "does not bring back a legacy reply for a v2 session (%s)",
    async (_, firstSeq, lastSeq) => {
      database(
        [
          text({ sid: "shared", rid: 1, tc: 100 }, "question"),
          { ...text({ sid: "shared", rid: 2, tc: 150 }, "legacy reply"), role: "assistant" },
        ],
        [["shared", "/old"]],
      );
      v2Database();
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("DELETE FROM session_part");
        db.prepare(
          "DELETE FROM session_message WHERE session_id = 'shared' AND seq NOT BETWEEN ? AND ?",
        ).run(firstSeq, lastSeq);
      } finally {
        db.close();
      }

      const source = new OpenCodeSource(dbPath);
      const hasPrompt = firstSeq === 1;
      expect(await collect(source, { sessionId: "shared" })).toMatchObject(
        hasPrompt ? [{ blocks: [{ text: "question" }], context: { cwd: "/work/new" } }] : [],
      );
      expect(await source.summaryWindow(0, 2, { cwd: "/old" })).toMatchObject({
        total: 0,
        sessions: [],
      });
      const page = await source.summaryWindow(0, 2);
      expect(page.sessions.map((session) => session.id)).toEqual(
        hasPrompt ? ["new", "shared"] : ["new"],
      );
    },
  );

  it("parses user text message with correct author", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "hello from user" }),
        role: "user",
        tc: 1700000000000,
        sid: "session-1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].source).toBe("opencode");
    expect(msgs[0].sessionId).toBe("session-1");
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].timestamp).toBe(1700000000000);
    expect(msgs[0].date).toBe("2023-11-14");
    expect(msgs[0].blocks).toEqual([{ type: "text", text: "hello from user" }]);
    expect(msgs[0].author).toEqual({ platform: "cli", name: "testuser" });
    expect(msgs[0].channel?.name).toBe("opencode");
  });

  it("parses assistant text message with bot author", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "assistant reply" }),
        role: "assistant",
        tc: 1700000001000,
        sid: "session-1",
        rid: 2,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("assistant");
    expect(msgs[0].author).toEqual({ platform: "cli", name: "opencode", isBot: true });
  });

  it("parses tool-invocation blocks", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-invocation",
          toolName: "read_file",
          toolCallId: "tc-1",
          args: '{"path":"/foo"}',
        }),
        role: "assistant",
        tc: 1700000002000,
        sid: "s1",
        rid: 3,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_call",
      toolName: "read_file",
      toolCallId: "tc-1",
      toolInput: '{"path":"/foo"}',
    });
  });

  it("parses tool-call blocks with name and input fields", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-call",
          name: "write_file",
          id: "tc-2",
          input: '{"content":"hi"}',
        }),
        role: "assistant",
        tc: 1700000003000,
        sid: "s1",
        rid: 4,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_call",
      toolName: "write_file",
      toolCallId: "tc-2",
      toolInput: '{"content":"hi"}',
    });
  });

  it("parses current tool blocks with nested input and completed output", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool",
          callID: "tc-current",
          tool: "read",
          state: {
            status: "completed",
            input: { path: "/foo" },
            output: "file contents here",
          },
        }),
        role: "assistant",
        tc: 1700000003500,
        sid: "s1",
        rid: 5,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks).toEqual([
      {
        type: "tool_call",
        toolName: "read",
        toolCallId: "tc-current",
        toolInput: '{"path":"/foo"}',
      },
      {
        type: "tool_result",
        toolCallId: "tc-current",
        text: "file contents here",
        isError: false,
      },
    ]);
  });

  it.each([
    {
      state: { status: "completed", input: {}, output: "file contents here" },
      expected: { text: "file contents here", isError: false },
    },
    {
      state: { status: "error", input: {}, error: "File not found: /foo" },
      expected: { text: "File not found: /foo", isError: true },
    },
  ])("preserves native tool status: $state.status", async ({ state, expected }) => {
    database([
      {
        pdata: JSON.stringify({ type: "tool", callID: "tc-status", tool: "read", state }),
        role: "assistant",
        tc: 1700000003500,
        sid: "s1",
        rid: 5,
      },
    ]);

    const msgs = await collect(new OpenCodeSource(dbPath));

    expect(msgs[0].blocks[1]).toEqual({
      type: "tool_result",
      toolCallId: "tc-status",
      ...expected,
    });
  });

  it("parses tool-result blocks", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-result",
          toolCallId: "tc-1",
          result: "file contents here",
        }),
        role: "assistant",
        tc: 1700000004000,
        sid: "s1",
        rid: 5,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("tool");
    expect(msgs[0].blocks[0]).toEqual({
      type: "tool_result",
      toolCallId: "tc-1",
      text: "file contents here",
    });
  });

  it("serializes non-string tool-result to JSON", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-result",
          toolCallId: "tc-3",
          result: { ok: true, lines: 42 },
        }),
        role: "assistant",
        tc: 1700000005000,
        sid: "s1",
        rid: 6,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe('{"ok":true,"lines":42}');
  });

  it("skips rows with invalid timestamps instead of throwing", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "bad" }),
        role: "user",
        tc: "invalid",
        sid: "s1",
        rid: 1,
      },
      {
        pdata: JSON.stringify({ type: "text", text: "good message" }),
        role: "assistant",
        tc: 1700000000000,
        sid: "s1",
        rid: 2,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const messages = await collect(source);

    expect(messages).toHaveLength(1);
    expect(messages[0].timestamp).toBe(1700000000000);
  });

  it("skips non-user/non-assistant roles", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "system message" }),
        role: "system",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(0);
  });

  it("parses reasoning parts as thinking blocks", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "reasoning",
          text: "The user wants the parser fixed.",
          time: { start: 1700000001000, end: 1700000001500 },
        }),
        role: "assistant",
        tc: 1700000001000,
        sid: "session-1",
        rid: 2,
      },
      {
        pdata: JSON.stringify({ type: "text", text: "Fixing it now." }),
        role: "assistant",
        tc: 1700000002000,
        sid: "session-1",
        rid: 3,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("assistant");
    expect(msgs[0].blocks).toEqual([
      { type: "thinking", text: "The user wants the parser fixed." },
    ]);
    expect(msgs[0].author).toEqual({ platform: "cli", name: "opencode", isBot: true });
    expect(msgs[1].blocks).toEqual([{ type: "text", text: "Fixing it now." }]);
  });

  it("skips reasoning parts with empty text", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "reasoning", text: "", time: { start: 1700000000000 } }),
        role: "assistant",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(0);
  });

  it("skips text parts with empty text", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "" }),
        role: "user",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(0);
  });

  it("skips rows with malformed JSON pdata", async () => {
    database([
      {
        pdata: "not valid json {{{",
        role: "user",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
      {
        pdata: JSON.stringify({ type: "text", text: "valid" }),
        role: "user",
        tc: 1700000001000,
        sid: "s1",
        rid: 2,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text).toBe("valid");
  });

  it("skips unknown part types", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "image", url: "https://example.com/img.png" }),
        role: "assistant",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(0);
  });

  it("reads past one keyset window without repeating or dropping a part", async () => {
    database(
      Array.from({ length: 5002 }, (_, index) =>
        text({ sid: "s1", rid: index + 1, tc: 1000 + ((index + 1) >> 1) }, `part ${index}`),
      ),
    );

    const messages = await collect(new OpenCodeSource(dbPath));

    expect(messages).toHaveLength(5002);
    expect(messages.map(({ blocks }) => blocks[0]?.text)).toEqual(
      Array.from({ length: 5002 }, (_, index) => `part ${index}`),
    );
  });

  it("reads only the requested session", async () => {
    database([
      text({ sid: "other", rid: 1, tc: 1000 }, "not this one"),
      text({ sid: "wanted", rid: 2, tc: 1000 }, "only this session"),
    ]);

    const messages: Message[] = [];
    for await (const message of new OpenCodeSource(dbPath).read({ sessionId: "wanted" })) {
      messages.push(message);
    }

    expect(messages.map(({ sessionId, blocks }) => [sessionId, blocks[0]?.text])).toEqual([
      ["wanted", "only this session"],
    ]);
  });

  it.each([
    { live: 2, ended: 7 },
    { live: 7, ended: 2 },
  ])(
    "keeps the whole session that reaches activeSince with $live of 9 parts",
    async ({ live, ended }) => {
      database([
        ...Array.from({ length: ended }, (_, index) =>
          text({ sid: "ended", rid: index + 1, tc: 1 }, "ended"),
        ),
        ...Array.from({ length: live }, (_, index) =>
          text(
            { sid: "live", rid: ended + index + 1, tc: index === live - 1 ? 2 : 1 },
            `live ${index}`,
          ),
        ),
      ]);

      const texts: string[] = [];
      for await (const message of new OpenCodeSource(dbPath).read({ activeSince: 2 })) {
        texts.push(`${message.sessionId}: ${message.blocks[0]?.text ?? ""}`);
      }

      expect(texts).toEqual(Array.from({ length: live }, (_, index) => `live: live ${index}`));
    },
  );

  it("reads nothing when no session reaches activeSince", async () => {
    database([text({ sid: "ended", rid: 1, tc: 1 }, "old")]);

    const messages: Message[] = [];
    for await (const message of new OpenCodeSource(dbPath).read({ activeSince: 2 })) {
      messages.push(message);
    }

    expect(messages).toEqual([]);
  });

  it("leaves prompts outside the requested directory unread, even on an empty page", async () => {
    database([text({ sid: "old", rid: 1, tc: 1 }, "legacy")], [["old", "/work/old"]]);
    v2Database();
    const db = new DatabaseSync(dbPath);
    try {
      // The generated column throws only if SQLite reads the prompt in /elsewhere.
      db.exec(`
        CREATE INDEX parts_by_session ON part(session_id);
        CREATE INDEX messages_by_session ON session_message(session_id, seq);
        CREATE INDEX replies_by_session ON session_part(session_id, message_id, ordinal);
        ALTER TABLE session_message RENAME COLUMN data TO payload;
        UPDATE session_message SET payload = 'not JSON' WHERE session_id = 'new';
        ALTER TABLE session_message ADD COLUMN data TEXT AS (json(payload));
      `);
    } finally {
      db.close();
    }

    const source = new OpenCodeSource(dbPath);
    await expect(source.summaryWindow(0, 1, { cwd: "/missing" })).resolves.toEqual({
      total: 0,
      sessions: [],
    });
    await expect(source.summaryWindow(0, 1, { cwd: "/work" })).resolves.toMatchObject({
      total: 2,
      sessions: [{ id: "shared", snippetText: "question" }],
    });
    await expect(source.summaryWindow(2, 1, { cwd: "/work" })).resolves.toEqual({
      total: 2,
      sessions: [],
    });
    await expect(source.summaryWindow(0, 1, { cwd: "/elsewhere" })).rejects.toThrow(
      "malformed JSON",
    );
  });

  it("checks activity only in the requested directory", async () => {
    database(
      [
        text({ sid: "kept", rid: 1, tc: 100 }, "first"),
        text({ sid: "kept", rid: 2, tc: 200 }, "last"),
        text({ sid: "other", rid: 3, tc: 300 }, "elsewhere"),
      ],
      [
        ["kept", "/work/sub"],
        ["other", "/elsewhere"],
      ],
    );
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE INDEX parts_by_session ON part(session_id);
        ALTER TABLE part RENAME COLUMN time_created TO clock;
        UPDATE part SET clock = 'not JSON' WHERE session_id = 'other';
        ALTER TABLE part ADD COLUMN time_created INTEGER AS (json(clock));
      `);
    } finally {
      db.close();
    }

    const source = new OpenCodeSource(dbPath);
    await expect(source.summaryWindow(0, 1, { cwd: "/work", since: 200 })).resolves.toMatchObject({
      total: 1,
      sessions: [{ id: "kept", snippetText: "first", messageCount: 2 }],
    });
    await expect(source.summaryWindow(0, 1, { cwd: "/work", since: 201 })).resolves.toEqual({
      total: 0,
      sessions: [],
    });
  });

  it("returns a bounded session summary page from SQL", async () => {
    const tool = JSON.stringify({ type: "tool", callID: "c", tool: "read", state: {} });
    database(
      [
        text({ sid: "old", rid: 1, tc: 1000 }, "old session"),
        text({ sid: "middle", rid: 2, tc: 1500 }, "<system-reminder> injected"),
        text({ sid: "middle", rid: 3, tc: 1600 }, "fix the tool read"),
        { pdata: tool, role: "assistant", tc: 1700, sid: "middle", rid: 4 },
        {
          pdata: JSON.stringify({ type: "step-start" }),
          role: "assistant",
          tc: 2000,
          sid: "middle",
          rid: 5,
        },
        text({ sid: "middle", rid: 6, tc: 1800 }, ""),
        text({ sid: "new", rid: 7, tc: 3000 }, "newest session"),
      ],
      [["middle", "/work/project"]],
    );

    const result = await new OpenCodeSource(dbPath).summaryWindow(1, 1);

    expect(result).toEqual({
      total: 3,
      sessions: [
        {
          id: "middle",
          source: "opencode",
          createdAt: 1500,
          updatedAt: 1700,
          messageCount: 3,
          snippetText: "fix the tool read",
          cwd: "/work/project",
        },
      ],
    });
  });

  it("preserves complete tool_call input", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-invocation",
          toolName: "read",
          toolCallId: "tc1",
          args: "x".repeat(10000),
        }),
        role: "assistant",
        tc: 1000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const messages = await collect(source);

    expect(messages).toHaveLength(1);
    expect(messages[0].blocks[0].type).toBe("tool_call");
    const block = messages[0].blocks[0] as { toolInput: string };
    expect(block.toolInput.length).toBe(10000);
  });

  it("preserves complete text blocks", async () => {
    database([
      {
        pdata: JSON.stringify({ type: "text", text: "y".repeat(10000) }),
        role: "user",
        tc: 1000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].text!.length).toBe(10000);
  });

  it("prefers string input when args uses a non-string representation", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-call",
          name: "run",
          id: "tc1",
          args: { command: "stale" },
          input: '{"command":"current"}',
        }),
        role: "assistant",
        tc: 1000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const messages = await collect(new OpenCodeSource(dbPath));

    expect(messages[0].blocks[0].toolInput).toBe('{"command":"current"}');
  });

  it.each([0, false])("preserves falsy tool values: %j", async (value) => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-invocation",
          toolName: "run",
          toolCallId: "tc1",
          args: value,
        }),
        role: "assistant",
        tc: 1000,
        sid: "s1",
        rid: 1,
      },
      {
        pdata: JSON.stringify({ type: "tool-result", toolCallId: "tc1", result: value }),
        role: "assistant",
        tc: 1001,
        sid: "s1",
        rid: 2,
      },
    ]);

    const messages = await collect(new OpenCodeSource(dbPath));

    expect(messages[0].blocks[0].toolInput).toBe(JSON.stringify(value));
    expect(messages[1].blocks[0].text).toBe(JSON.stringify(value));
  });

  it("always closes database connection", async () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    new DatabaseSync(dbPath).close();
    close.mockClear();

    await expect(collect(new OpenCodeSource(dbPath))).rejects.toThrow(
      "No complete OpenCode session schema",
    );

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("serializes non-string args to JSON for tool_call", async () => {
    database([
      {
        pdata: JSON.stringify({
          type: "tool-invocation",
          toolName: "search",
          toolCallId: "tc-5",
          args: { query: "test", limit: 10 },
        }),
        role: "assistant",
        tc: 1700000000000,
        sid: "s1",
        rid: 1,
      },
    ]);

    const source = new OpenCodeSource(dbPath);
    const msgs = await collect(source);

    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks[0].toolInput).toBe('{"query":"test","limit":10}');
  });
});
