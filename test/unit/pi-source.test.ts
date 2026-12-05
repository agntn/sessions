import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Message, SourceReadOptions, SourceRecord } from "../../src/core/types.ts";
import { OmpSource } from "../../src/sources/omp.ts";
import { PiSource } from "../../src/sources/pi.ts";
import { listSourceSessions } from "../../src/tool-reader.ts";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("PiSource", () => {
  it("owns the session format used by OMP", () => {
    expect(new OmpSource("/tmp")).toBeInstanceOf(PiSource);
  });

  it("reads native Pi records with Pi identity", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const entries = [
      {
        type: "session",
        version: 3,
        id: "session-pi",
        timestamp: "2026-09-04T10:00:00.000Z",
        cwd: "/tmp/project",
      },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-09-04T10:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
      },
    ];
    writeFileSync(
      join(directory, "2026-09-04T10-00-00-000Z_session-pi.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const messages: Message[] = [];
    for await (const message of new PiSource(directory).read()) messages.push(message);

    expect(messages).toEqual([
      expect.objectContaining({
        source: "pi",
        sessionId: "session-pi",
        role: "assistant",
        channel: { platform: "cli", name: "pi" },
        author: { platform: "cli", name: "pi", isBot: true },
        blocks: [{ type: "text", text: "hello" }],
      }),
    ]);
  });

  it("keeps a record whose text holds U+2028 and U+2029", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const entries = [
      { type: "session", id: "session-pi", timestamp: "2026-09-04T10:00:00.000Z" },
      ...["one two three", "after"].map((text) => ({
        type: "message",
        timestamp: "2026-09-04T10:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text }] },
      })),
    ];
    writeFileSync(
      join(directory, "2026-09-04T10-00-00-000Z_session-pi.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const texts: (string | undefined)[] = [];
    for await (const message of new PiSource(directory).read({ sessionId: "session-pi" })) {
      texts.push(message.blocks[0]?.text);
    }

    expect(texts).toEqual(["one two three", "after"]);
  });

  it("reads a user message whose content is a plain string", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const entries = [
      { type: "session", version: 3, id: "session-pi", timestamp: "2026-09-04T10:00:00.000Z" },
      ...["Same request.", [{ type: "text", text: "Same request." }], ""].map((content) => ({
        type: "message",
        timestamp: "2026-09-04T10:00:01.000Z",
        message: { role: "user", content },
      })),
    ];
    writeFileSync(
      join(directory, "2026-09-04T10-00-00-000Z_session-pi.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const messages: Message[] = [];
    for await (const message of new PiSource(directory).read()) messages.push(message);

    expect(messages.map((message) => [message.role, message.blocks])).toEqual([
      ["user", [{ type: "text", text: "Same request." }]],
      ["user", [{ type: "text", text: "Same request." }]],
    ]);
  });

  it("reads a visible extension message between turns, signed by the extension", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const entries = [
      { type: "session", version: 3, id: "sample", timestamp: "2026-01-03T10:00:00Z" },
      {
        type: "message",
        timestamp: "2026-01-03T10:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "before" }] },
      },
      {
        type: "custom_message",
        timestamp: "2026-01-03T10:00:02Z",
        customType: "review",
        display: true,
        content: "Please revise.",
      },
      {
        type: "custom_message",
        timestamp: "2026-01-03T10:00:03Z",
        customType: "notes",
        display: true,
        content: [{ type: "text", text: "Blocks too." }],
      },
      {
        type: "custom_message",
        timestamp: "2026-01-03T10:00:04Z",
        customType: "memory",
        display: false,
        content: "Hidden context.",
      },
      { type: "custom", timestamp: "2026-01-03T10:00:05Z", customType: "state", data: { n: 1 } },
      {
        type: "message",
        timestamp: "2026-01-03T10:00:06Z",
        message: { role: "assistant", content: [{ type: "text", text: "after" }] },
      },
    ];
    writeFileSync(
      join(directory, "2026-01-03T10-00-00-000Z_sample.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const messages: Message[] = [];
    for await (const message of new PiSource(directory).read()) messages.push(message);

    expect(
      messages.map((message) => [message.role, message.blocks[0]?.text, message.author?.name]),
    ).toEqual([
      ["user", "before", expect.any(String)],
      ["user", "Please revise.", "review"],
      ["user", "Blocks too.", "notes"],
      ["assistant", "after", "pi"],
    ]);
    expect(messages[1]).toMatchObject({
      sessionId: "sample",
      timestamp: Date.parse("2026-01-03T10:00:02Z"),
      author: { platform: "extension", name: "review", isBot: true },
    });
  });

  it("settles the header past an extension message written before it", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const project = join(directory, "--project--");
    mkdirSync(project);
    const entries = [
      { type: "custom_message", customType: "goal-event", display: true, content: "Goal active" },
      { type: "session", version: 3, id: "header-id", cwd: "/work/app" },
      {
        type: "message",
        timestamp: "2026-01-03T10:00:02Z",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      },
    ];
    writeFileSync(
      join(project, "2026-01-03T10-00-00-000Z_file-id.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
    const source = new PiSource(directory);

    const read = async (options: SourceReadOptions): Promise<unknown[]> => {
      const found: unknown[] = [];
      for await (const message of source.read(options)) {
        found.push([message.sessionId, message.context?.cwd, message.blocks[0]?.text]);
      }
      return found;
    };
    const expected = [
      ["header-id", "/work/app", "Goal active"],
      ["header-id", "/work/app", "hello"],
    ];

    expect((await source.files())[0]?.sessionId).toBe("header-id");
    expect(await read({ sessionId: "header-id" })).toEqual(expected);
    expect(await read({ cwd: "/work/app" })).toEqual(expected);
    expect(await read({ sessionId: "file-id" })).toEqual([]);
  });

  it("names a session by its user's words, not an extension banner ahead of them", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const entries = [
      { type: "session", version: 3, id: "goal", timestamp: "2026-01-03T10:00:00Z" },
      {
        type: "custom_message",
        timestamp: "2026-01-03T10:00:01Z",
        customType: "goal-event",
        display: true,
        content: "Goal active",
      },
      {
        type: "message",
        timestamp: "2026-01-03T10:00:02Z",
        message: { role: "user", content: [{ type: "text", text: "fix the retry test" }] },
      },
    ];
    writeFileSync(
      join(directory, "2026-01-03T10-00-00-000Z_goal.jsonl"),
      `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const { sessions } = await listSourceSessions(new PiSource(directory), {
      offset: 0,
      limit: 10,
    });

    expect(sessions.map((session) => [session.messageCount, session.snippet])).toEqual([
      [2, "fix the retry test"],
    ]);
  });

  it.each([
    {
      status: { isError: true },
      content: [{ type: "text", text: "same payload" }],
      expected: { text: "same payload", isError: true },
    },
    {
      status: { isError: false },
      content: [{ type: "text", text: "same payload" }],
      expected: { text: "same payload", isError: false },
    },
    {
      status: {},
      content: [{ type: "text", text: "same payload" }],
      expected: { text: "same payload" },
    },
    {
      status: { isError: "false" },
      content: [{ type: "text", text: "same payload" }],
      expected: { text: "same payload" },
    },
    { status: { isError: true }, content: [], expected: { text: "", isError: true } },
    { status: { isError: false }, content: [], expected: { text: "", isError: false } },
    { status: { isError: true }, content: undefined, expected: { text: "", isError: true } },
  ])("preserves native tool status: $status, $content", async ({ status, content, expected }) => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    writeFileSync(
      join(directory, "session.jsonl"),
      JSON.stringify({
        type: "message",
        timestamp: "2026-09-20T10:00:00.000Z",
        message: { role: "toolResult", toolCallId: "call-1", content, ...status },
      }),
    );

    const messages: Message[] = [];
    for await (const message of new PiSource(directory).read()) messages.push(message);

    expect(messages.map((message) => message.blocks)).toEqual([
      [{ type: "tool_result", toolCallId: "call-1", ...expected }],
    ]);
  });

  it("settles a session filter from the header rather than the file name", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const transcript = (id: string | undefined, text: string): string =>
      [
        ...(id ? [{ type: "session", version: 3, id, timestamp: "2026-09-04T10:00:00.000Z" }] : []),
        {
          type: "message",
          id: "m1",
          timestamp: "2026-09-04T10:00:01.000Z",
          message: { role: "user", content: [{ type: "text", text }] },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
    const parent = join(directory, "2026-09-04T10-00-00-000Z_parent");
    mkdirSync(join(parent, "run-0"), { recursive: true });
    writeFileSync(`${parent}.jsonl`, transcript("parent", "parent turn"));
    writeFileSync(join(parent, "run-0", "session.jsonl"), transcript("child", "child turn"));
    writeFileSync(
      join(directory, "2026-09-04T10-00-02-000Z_headerless.jsonl"),
      transcript(undefined, "no header"),
    );
    const source = new PiSource(directory);

    const collect = async (sessionId?: string): Promise<string[]> => {
      const texts: string[] = [];
      for await (const message of source.read({ sessionId })) {
        texts.push(`${message.sessionId}: ${message.blocks[0]?.text}`);
      }
      return texts;
    };

    expect(await collect("child")).toEqual(["child: child turn"]);
    expect(await collect("headerless")).toEqual(["headerless: no header"]);
    expect(await collect("session")).toEqual([]);
    expect((await collect()).sort()).toEqual([
      "child: child turn",
      "headerless: no header",
      "parent: parent turn",
    ]);
  });

  it("opens a project transcript by file name and still reads a nested run", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const project = join(directory, "project");
    mkdirSync(join(project, "2026-09-04T10-00-00-000Z_wanted", "run-0"), { recursive: true });
    const line = (text: string): string =>
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-09-04T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text }] },
      });
    const header = (id: string): string =>
      JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-09-04T10:00:00.000Z" });
    writeFileSync(
      join(project, "2026-09-04T10-00-00-000Z_wanted.jsonl"),
      `${header("wanted")}\n${line("wanted turn")}\n`,
    );
    writeFileSync(
      join(project, "2026-09-04T10-00-00-000Z_other.jsonl"),
      `${header("other")}\n${line("sibling secret")}\n`,
    );
    writeFileSync(
      join(project, "2026-09-04T10-00-00-000Z_wanted", "run-0", "session.jsonl"),
      `${header("child")}\n${line("nested run")}\n`,
    );
    const source = new PiSource(directory);
    const texts = async (sessionId?: string): Promise<string[]> => {
      const found: string[] = [];
      for await (const message of source.read({ sessionId })) {
        found.push(message.blocks[0]?.text ?? "");
      }
      return found;
    };

    expect(await texts("wanted")).toEqual(["wanted turn"]);
    expect(await texts("child")).toEqual(["nested run"]);
    expect((await texts()).sort()).toEqual(["nested run", "sibling secret", "wanted turn"]);
  });

  it("skips sessions whose header names another directory", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const transcript = (id: string, cwd: string | undefined, text: string): string =>
      [
        { type: "session", version: 3, id, timestamp: "2026-11-26T10:00:00.000Z", cwd },
        {
          type: "message",
          id: "m1",
          timestamp: "2026-11-26T10:00:01.000Z",
          message: { role: "user", content: [{ type: "text", text }] },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
    const write = (dir: string, name: string, content: string): void => {
      mkdirSync(join(directory ?? "", dir), { recursive: true });
      writeFileSync(join(directory ?? "", dir, name), content);
    };
    write("--work-app--", "a_here.jsonl", transcript("here", "/work/app", "here"));
    write("--work-app--", "b_below.jsonl", transcript("below", "/work/app/web", "below"));
    write("--work-app-two--", "c_sibling.jsonl", transcript("sibling", "/work/app-two", "sibling"));
    write(
      "--work-app--/d_parent/run-0",
      "e_moved.jsonl",
      transcript("moved", "/elsewhere", "moved"),
    );
    write("--other--", "f_bare.jsonl", transcript("bare", undefined, "no directory"));
    const source = new PiSource(directory);
    const texts = async (cwd?: string): Promise<string[]> => {
      const found: string[] = [];
      for await (const message of source.read({ cwd })) found.push(message.blocks[0]?.text ?? "");
      return found.sort();
    };

    expect(await texts("/work/app")).toEqual(["below", "here", "no directory"]);
    expect(await texts("/elsewhere/")).toEqual(["moved", "no directory"]);
    expect(await texts()).toHaveLength(5);
  });

  it("reads a project session by the header id when the file name carries another", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const project = join(directory, "--work--");
    mkdirSync(project);
    const transcript = (id: string, text: string): string =>
      [
        { type: "session", version: 3, id, timestamp: "2026-11-14T21:45:59.162Z", cwd: "/work" },
        {
          type: "message",
          id: "m1",
          timestamp: "2026-11-14T21:46:00.000Z",
          message: { role: "user", content: [{ type: "text", text }] },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
    writeFileSync(
      join(project, "2026-11-14T21-45-58-342Z_aaaa1111.jsonl"),
      transcript("bbbb2222", "hello"),
    );
    writeFileSync(
      join(project, "2026-11-14T21-50-00-000Z_cccc3333.jsonl"),
      transcript("cccc3333", "sibling secret"),
    );
    const source = new PiSource(directory);
    const texts = async (sessionId: string): Promise<string[]> => {
      const found: string[] = [];
      for await (const message of source.read({ sessionId })) {
        found.push(`${message.sessionId}: ${message.blocks[0]?.text}`);
      }
      return found;
    };

    expect(await texts("bbbb2222")).toEqual(["bbbb2222: hello"]);
    expect(await texts("cccc3333")).toEqual(["cccc3333: sibling secret"]);
  });

  it.each<[string, (dir: string) => string]>([
    ["trailing slash", (dir) => `${dir}/`],
    ["leading dot", (dir) => `./${relative(process.cwd(), dir)}`],
    ["parent segment", (dir) => `${dir}/../${basename(dir)}`],
  ])("opens one project session when the root has a %s", async (_shape, sessionsRoot) => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const project = join(directory, "project");
    mkdirSync(join(project, "2026-09-04T10-00-00-000Z_wanted", "run-0"), { recursive: true });
    const transcript = (id: string, text: string): string =>
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          timestamp: "2026-09-04T10:00:00.000Z",
        }),
        JSON.stringify({
          type: "message",
          id: "m1",
          timestamp: "2026-09-04T10:00:01.000Z",
          message: { role: "user", content: [{ type: "text", text }] },
        }),
      ].join("\n");
    writeFileSync(
      join(project, "2026-09-04T10-00-00-000Z_wanted.jsonl"),
      transcript("wanted", "wanted turn"),
    );
    symlinkSync(
      join(project, "missing.jsonl"),
      join(project, "2026-09-04T10-00-00-000Z_other.jsonl"),
    );
    writeFileSync(
      join(project, "2026-09-04T10-00-00-000Z_wanted", "run-0", "session.jsonl"),
      transcript("child", "nested run"),
    );
    const source = new PiSource(sessionsRoot(directory));
    const texts = async (sessionId: string): Promise<string[]> => {
      const found: string[] = [];
      for await (const message of source.read({ sessionId })) {
        found.push(message.blocks[0]?.text ?? "");
      }
      return found;
    };

    expect(await texts("wanted")).toEqual(["wanted turn"]);
    expect(await texts("child")).toEqual(["nested run"]);
  });
});

describe("PiSource files", () => {
  it("names a nested run by the session its header carries", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const project = join(directory, "--project--");
    mkdirSync(join(project, "2026-09-04T10-00-00-000Z_parent", "run-0"), { recursive: true });
    const header = (id: string): string => `${JSON.stringify({ type: "session", id })}\n`;
    const parent = join(project, "2026-09-04T10-00-00-000Z_parent.jsonl");
    const child = join(project, "2026-09-04T10-00-00-000Z_parent", "run-0", "session.jsonl");
    writeFileSync(parent, header("parent"));
    writeFileSync(child, header("child"));
    utimesSync(child, 1_700_000_000, 1_700_000_000);
    utimesSync(parent, 1_700_000_100, 1_700_000_100);

    const files = await new PiSource(directory).files();

    expect(files).toEqual([
      { path: child, sessionId: "child", size: header("child").length, mtime: 1_700_000_000_000 },
      {
        path: parent,
        sessionId: "parent",
        size: header("parent").length,
        mtime: 1_700_000_100_000,
      },
    ]);
  });
});

describe("PiSource onRecord", () => {
  it("hands over usage and compaction records it skips, each before its message", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const title = { type: "title", title: "Fix the discount" };
    const header = { type: "session", id: "header-id", timestamp: "2026-09-04T10:00:00.000Z" };
    const usage = { type: "usage", input: 40, output: 3 };
    const reply = {
      type: "message",
      timestamp: "2026-09-04T10:00:01.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "On it." }] },
    };
    const compaction = { type: "compaction", summary: "earlier turns" };
    const file = join(directory, "2026-09-04T10-00-00-000Z_file-stem.jsonl");
    const lines = [title, header, usage, reply, compaction].map((entry) => JSON.stringify(entry));
    writeFileSync(file, `${[...lines.slice(0, 2), "{broken", ...lines.slice(2)].join("\n")}\n`);

    const seen: (SourceRecord | Message)[] = [];
    for await (const message of new PiSource(directory).read({
      onRecord: (record) => seen.push(record),
    })) {
      seen.push(message);
    }

    const message = seen.find((entry) => !("raw" in entry));
    const record = { source: "pi", sessionId: "header-id", file };
    expect(seen).toEqual([
      { ...record, raw: title },
      { ...record, raw: header },
      { ...record, raw: usage },
      { ...record, raw: reply, message },
      message,
      { ...record, raw: compaction },
    ]);
    expect(message).toMatchObject({ role: "assistant", blocks: [{ text: "On it." }] });
  });

  it("hands over only the wanted session's records when a read names one", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-pi-"));
    const transcript = (id: string): string =>
      [
        { type: "session", id },
        { type: "usage", input: id.length },
        { type: "message", message: { role: "user", content: id } },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
    writeFileSync(join(directory, "2026-09-04T10-00-00-000Z_wanted.jsonl"), transcript("wanted"));
    writeFileSync(
      join(directory, "2026-09-04T10-00-00-000Z_wanted-run.jsonl"),
      transcript("other"),
    );

    const seen: SourceRecord[] = [];
    const texts: string[] = [];
    for await (const message of new PiSource(directory).read({
      sessionId: "wanted",
      onRecord: (record) => seen.push(record),
    })) {
      texts.push(message.blocks[0]?.text ?? "");
    }

    expect(texts).toEqual(["wanted"]);
    expect(seen.map((record) => [record.sessionId, record.raw.type])).toEqual([
      ["wanted", "session"],
      ["wanted", "usage"],
      ["wanted", "message"],
    ]);
  });
});
