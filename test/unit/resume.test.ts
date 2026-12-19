import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Message, Source, SourceFileRead, SourceResumeOptions } from "../../src/core/types.ts";
import { ClaudeSource } from "../../src/sources/claude.ts";
import { CodexSource } from "../../src/sources/codex.ts";
import { GeminiSource } from "../../src/sources/gemini.ts";
import { OpenClawSource } from "../../src/sources/openclaw.ts";
import { PiSource } from "../../src/sources/pi.ts";

let directory: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/* A fresh temporary root. */
function root(): string {
  directory = mkdtempSync(join(tmpdir(), "sessions-resume-"));
  return directory;
}

/* Every message a full read gives. */
async function readAll(source: Readonly<Source>): Promise<Message[]> {
  const messages: Message[] = [];
  for await (const message of source.read()) messages.push(message);
  return messages;
}

/* A read of one file by a source that has `resume`, as every one here does. */
async function resume(
  source: Readonly<Source>,
  path: string,
  options?: SourceResumeOptions,
): Promise<SourceFileRead> {
  const read = await source.resume?.(path, options);
  if (!read) throw new Error(`${source.name} has no resume`);
  return read;
}

function legacyPosition(position: string): unknown {
  return JSON.parse(Buffer.from(position, "base64url").toString());
}

/* JSONL text of records. */
function jsonl(records: readonly unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

interface Fixture {
  readonly name: string;
  readonly source: (root: string) => Source;
  readonly file: readonly string[];
  /* Records whose messages lean on the ones before them: a header, a context, a mirror. */
  readonly records: readonly unknown[];
}

const at = (second: number): string => `2026-03-10T10:00:${String(second).padStart(2, "0")}.000Z`;

/* History no harness makes a message of, longer than the opening a read from the end parses. */
const history: readonly unknown[] = Array.from({ length: 3000 }, (_, index) => ({
  type: "noise",
  index,
  text: "x".repeat(200),
}));

const fixtures: readonly Fixture[] = [
  {
    name: "claude",
    source: (path) => new ClaudeSource(path),
    file: ["project", "chat.jsonl"],
    records: [
      { type: "user", cwd: "/work", timestamp: at(1), message: { content: "fix it" } },
      { type: "summary", summary: "nothing to show" },
      {
        type: "assistant",
        timestamp: at(2),
        message: { model: "claude", content: [{ type: "text", text: "done" }] },
      },
      { type: "user", timestamp: at(3), message: { content: "thanks" } },
    ],
  },
  {
    name: "codex",
    source: (path) => new CodexSource(path),
    file: ["rollout-2026-03-10T10-00-00-abc.jsonl"],
    records: [
      { type: "session_meta", payload: { id: "abc", cwd: "/work" } },
      { type: "turn_context", payload: { model: "gpt" } },
      { type: "event_msg", timestamp: at(1), payload: { type: "user_message", message: "go" } },
      {
        type: "response_item",
        timestamp: at(1),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      },
      {
        type: "response_item",
        timestamp: at(2),
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "went" }],
        },
      },
    ],
  },
  {
    name: "pi",
    source: (path) => new PiSource(path),
    file: ["2026-03-10T10-00-00-000Z_file-stem.jsonl"],
    records: [
      { type: "session", id: "header-id", timestamp: at(0), cwd: "/work" },
      { type: "message", timestamp: at(1), message: { role: "user", content: "hi" } },
      {
        type: "message",
        timestamp: at(2),
        message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
      },
    ],
  },
  {
    name: "openclaw",
    source: (path) => new OpenClawSource([path]),
    file: ["chat.jsonl"],
    records: [
      { type: "session", timestamp: at(0), cwd: "/work" },
      {
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "[Discord Guild #general channel id:42 x] ana: hi" }],
        },
      },
      {
        type: "message",
        timestamp: at(2),
        message: { role: "assistant", content: [{ type: "text", text: "hey" }] },
      },
    ],
  },
];

describe.each(fixtures)("$name resume", ({ source, file, records }) => {
  /* Writes the fixture's records up to `count`, as the harness would have by then. */
  function write(base: string, count: number): string {
    const path = join(base, ...file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl(records.slice(0, count)));
    return path;
  }

  it("hands out the same messages a full read does, one appended line at a time", async () => {
    const base = root();
    const path = write(base, 0);
    const reader = source(base);
    const resumed: Message[] = [];
    let position: string | undefined;
    for (const record of records) {
      appendFileSync(path, jsonl([record]));
      const read = await reader.resume?.(path, { position });
      expect(read?.restarted).toBe(false);
      resumed.push(...(read?.messages ?? []));
      position = read?.position;
    }

    const full = await readAll(reader);
    expect(full.length).toBeGreaterThan(1);
    expect(resumed).toEqual(full);
  });

  it("leaves a cut last line for the next read", async () => {
    const base = root();
    const path = write(base, records.length - 1);
    const last = JSON.stringify(records.at(-1));
    appendFileSync(path, last.slice(0, 10));
    const reader = source(base);

    const first = await reader.resume?.(path);
    appendFileSync(path, `${last.slice(10)}\n`);
    const second = await reader.resume?.(path, { position: first?.position });

    const full = await readAll(reader);
    expect([...(first?.messages ?? []), ...(second?.messages ?? [])]).toEqual(full);
    expect(second?.messages).toEqual(full.slice(-1));
  });

  it("returns nothing new from an unchanged file", async () => {
    const base = root();
    const path = write(base, records.length);
    const reader = source(base);

    const first = await reader.resume?.(path);
    const again = await reader.resume?.(path, { position: first?.position });

    expect(again).toEqual({ messages: [], position: first?.position, restarted: false });
  });

  it("starts over and says so when the file shrank", async () => {
    const base = root();
    const path = write(base, records.length);
    const reader = source(base);
    const first = await reader.resume?.(path);

    write(base, 1);
    const read = await reader.resume?.(path, { position: first?.position });

    expect(read?.restarted).toBe(true);
    expect(read?.messages).toEqual(await readAll(reader));
  });

  it("starts over when the bytes before the position changed", async () => {
    const base = root();
    const path = write(base, records.length);
    const reader = source(base);
    const first = await reader.resume?.(path);

    const text = jsonl(records);
    writeFileSync(path, `${text.slice(0, -2).replace(/"/u, ' "')}${text.slice(-2)}`);
    const read = await reader.resume?.(path, { position: first?.position });

    expect(read?.restarted).toBe(true);
    expect(read?.messages).toEqual(await readAll(reader));
  });

  it("hands the hook only the records past the position", async () => {
    const base = root();
    const path = write(base, 2);
    const reader = source(base);
    const first = await reader.resume?.(path);

    appendFileSync(path, jsonl(records.slice(2)));
    const seen: unknown[] = [];
    await reader.resume?.(path, {
      position: first?.position,
      onRecord: (record) => seen.push(record.raw),
    });

    expect(seen).toEqual(records.slice(2));
  });

  it("starts over from a position it never gave", async () => {
    const base = root();
    const path = write(base, records.length);
    const reader = source(base);

    const read = await reader.resume?.(path, { position: "not a position" });

    expect(read?.restarted).toBe(true);
    expect(read?.messages).toEqual(await readAll(reader));
  });

  it("starts at the end when asked, on the position a full read stops at", async () => {
    const base = root();
    const reader = source(base);
    for (const count of records.keys()) {
      const path = write(base, count);
      const before = await resume(reader, path);
      const seen: unknown[] = [];
      const end = await resume(reader, path, {
        from: "end",
        onRecord: (record) => seen.push(record.raw),
      });
      appendFileSync(path, jsonl(records.slice(count)));
      const after = await resume(reader, path, { position: end.position });

      expect(end).toEqual({ messages: [], position: before.position, restarted: false });
      expect(seen).toEqual([]);
      expect(after.restarted).toBe(false);
      expect([...before.messages, ...after.messages]).toEqual(await readAll(reader));
    }
  });

  it("parses no further than the opening lines of a long file it starts at the end of", async () => {
    const base = root();
    const path = write(base, records.length - 1);
    const last = JSON.stringify(records.at(-1));
    appendFileSync(path, `${jsonl(history)}${last.slice(0, 10)}`);
    const reader = source(base);
    const parse = vi.spyOn(JSON, "parse");

    const end = await resume(reader, path, { from: "end" });
    const parsed = parse.mock.calls.length;
    appendFileSync(path, `${last.slice(10)}\n`);
    const after = await resume(reader, path, { position: end.position });

    const { model: _unread, ...message } = (await readAll(reader)).at(-1) ?? {};
    if (reader.name === "claude") delete message.context;
    expect(end).toMatchObject({ messages: [], restarted: false });
    expect(parsed).toBeLessThan(history.length / 2);
    expect(after.restarted).toBe(false);
    expect(after.messages).toEqual([message]);
  });

  it("still starts over after starting at the end of a file that then shrank or changed", async () => {
    const base = root();
    const path = write(base, records.length);
    appendFileSync(path, jsonl(history));
    const reader = source(base);
    const end = await resume(reader, path, { from: "end" });
    expect(end.messages).toEqual([]);

    const text = jsonl([...records, ...history]);
    writeFileSync(path, `${text.slice(0, -2).replace(/"/u, ' "')}${text.slice(-2)}`);
    const changed = await resume(reader, path, { position: end.position });
    expect(changed.restarted).toBe(true);
    expect(changed.messages).toEqual(await readAll(reader));

    write(base, 1);
    const shrunk = await resume(reader, path, { position: end.position });
    expect(shrunk.restarted).toBe(true);
    expect(shrunk.messages).toEqual(await readAll(reader));
  });

  it("goes by the position, not by `from`, once it has one", async () => {
    const base = root();
    const path = write(base, 2);
    const reader = source(base);
    const before = await readAll(reader);
    const end = await resume(reader, path, { from: "end" });

    appendFileSync(path, jsonl(records.slice(2)));
    const read = await resume(reader, path, { position: end.position, from: "end" });
    const lost = await resume(reader, path, { position: "not a position", from: "end" });

    const full = await readAll(reader);
    expect(end.messages).toEqual([]);
    expect(read.restarted).toBe(false);
    expect([...before, ...read.messages]).toEqual(full);
    expect(lost).toMatchObject({ restarted: true, messages: full });
  });
});

describe("pi resume", () => {
  it.each(["complete", "unfinished"])(
    "finds the header after a long %s extension message when starting at the end",
    async (status) => {
      const base = root();
      const path = join(base, "2026-01-03T10-00-00-000Z_file-id.jsonl");
      const reader = new PiSource(base);
      const history = jsonl([
        {
          type: "custom_message",
          customType: "goal-event",
          display: true,
          content: "x".repeat(300_000),
        },
        { type: "session", id: "header-id", cwd: "/work/app" },
      ]);
      const cut = status === "complete" ? history.length : 290_000;
      writeFileSync(path, history.slice(0, cut));

      const end = await reader.resume(path, { from: "end" });
      const next = jsonl([
        { type: "message", timestamp: at(1), message: { role: "user", content: "hello" } },
      ]);
      appendFileSync(path, history.slice(cut) + next);
      const read = await reader.resume(path, { position: end.position });

      expect(end.messages).toEqual([]);
      expect(read.restarted).toBe(false);
      const full = await reader.resume(path);
      expect(read.messages).toEqual(full.messages.slice(status === "complete" ? 1 : 0));
      expect(read.messages.at(-1)).toMatchObject({
        sessionId: "header-id",
        context: { cwd: "/work/app" },
        blocks: [{ text: "hello" }],
      });
    },
  );
});

describe("claude resume", () => {
  it("starts over when a replacement keeps the same tail during a seek", async () => {
    const base = root();
    const path = join(base, "project", "chat.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const reader = new ClaudeSource(base);
    const turn = (cwd?: string) => ({
      type: "user",
      timestamp: at(1),
      cwd,
      message: { content: "go" },
    });
    const tail = { noise: "x".repeat(300_000) };
    writeFileSync(path, jsonl([turn("/a"), tail]));
    writeFileSync(`${path}.next`, jsonl([turn("/b"), tail]));

    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementationOnce((text) => {
      renameSync(`${path}.next`, path);
      return parse(text) as unknown;
    });
    const end = await reader.resume(path, { from: "end" });
    appendFileSync(path, jsonl([turn()]));
    const read = await reader.resume(path, { position: end.position });

    expect(read.restarted).toBe(true);
    expect(read.messages.map((message) => message.context?.cwd)).toEqual(["/b", "/b"]);
    expect(read.messages).toEqual(await readAll(reader));
  });

  it("inherits the last directory only if the end seek read every record", async () => {
    const base = root();
    const path = join(base, "chat.jsonl");
    const reader = new ClaudeSource(base);
    const turn = (cwd?: string) => ({
      type: "user",
      timestamp: at(1),
      cwd,
      message: { content: "go" },
    });

    for (const size of [0, 300_000]) {
      writeFileSync(path, jsonl([turn("/a"), { noise: "x".repeat(size) }, turn("/b")]));
      const end = await reader.resume(path, { from: "end" });
      appendFileSync(path, jsonl([turn(), turn("/c"), turn()]));
      const read = await reader.resume(path, { position: end.position });

      expect(read.messages.map((message) => message.context?.cwd)).toEqual([
        size === 0 ? "/b" : undefined,
        "/c",
        "/c",
      ]);
    }
  });

  it("starts over when the file shrank past the position but kept what it covered", async () => {
    const base = root();
    const path = join(base, "project", "chat.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const turn = (text: string): string =>
      jsonl([{ type: "user", timestamp: at(1), message: { content: text } }]);
    writeFileSync(path, `${turn("one")}${turn("two").slice(0, 20)}`);
    const reader = new ClaudeSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, `${turn("one")}${turn("two").slice(0, 10)}`);
    const read = await reader.resume(path, { position: first.position });

    expect(first.messages).toHaveLength(1);
    expect(read).toMatchObject({ restarted: true, messages: [{ blocks: [{ text: "one" }] }] });
  });

  it("rejects instead of throwing when the file is gone", async () => {
    const base = root();
    const read = new ClaudeSource(base).resume(join(base, "gone.jsonl"));
    await expect(read).rejects.toThrow(/ENOENT/u);
  });

  it("stops at the last complete line when a long one after it is still being written", async () => {
    const base = root();
    const path = join(base, "project", "long.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const turn = (text: string): string =>
      JSON.stringify({ type: "user", timestamp: at(1), message: { content: text } });
    const long = turn("z".repeat(150_000));
    writeFileSync(path, `${jsonl(history)}${turn("old")}\n${long.slice(0, 140_000)}`);
    const reader = new ClaudeSource(base);

    const end = await reader.resume(path, { from: "end" });
    expect(legacyPosition(end.position)).not.toHaveProperty("offset");
    expect(await reader.resume(path, { position: end.position })).toEqual(end);
    appendFileSync(path, `${long.slice(140_000)}\n${turn("new")}\n`);
    const after = await reader.resume(path, { position: end.position });

    expect(end).toMatchObject({ messages: [], restarted: false });
    expect(after.restarted).toBe(false);
    expect(after.messages.map((message) => message.blocks[0]?.text?.slice(0, 3))).toEqual([
      "zzz",
      "new",
    ]);

    writeFileSync(path, `${jsonl(history)}${turn("edited")}\n${turn("a".repeat(150_000))}\n`);
    const changed = await reader.resume(path, { position: end.position });
    expect(changed.restarted).toBe(true);
    expect(changed.messages[0]?.blocks[0]?.text).toBe("edited");
  });

  it("carries lines and the guard across read chunks", async () => {
    const base = root();
    const path = join(base, "project", "long.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    const turn = (text: string): unknown => ({
      type: "user",
      timestamp: at(1),
      message: { content: text },
    });
    const texts = ["a".repeat(200_000), "short", "b".repeat(70_000), "c".repeat(63), "end"];
    writeFileSync(path, "");
    const reader = new ClaudeSource(base);
    const resumed: Message[] = [];
    let position: string | undefined;
    for (const text of texts) {
      const line = JSON.stringify(turn(text));
      appendFileSync(path, line.slice(0, 100_000));
      const cut = await reader.resume(path, { position });
      appendFileSync(path, `${line.slice(100_000)}\n`);
      const read = await reader.resume(path, { position: cut.position });
      expect([cut.restarted, read.restarted]).toEqual([false, false]);
      resumed.push(...cut.messages, ...read.messages);
      position = read.position;
    }

    expect(resumed.map((message) => message.blocks[0]?.text)).toEqual(texts);
  });
});

describe("codex resume", () => {
  it("keeps the first two zstd frames while the third is still being written", async () => {
    const base = root();
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl.zst");
    const frames = ["one", "two", "three"].map((message, index) => {
      const payload = { type: "user_message", message };
      return zstdCompressSync(jsonl([{ type: "event_msg", timestamp: at(index), payload }]));
    });
    const bytes = Buffer.concat(frames);
    const reader = new CodexSource(base);

    writeFileSync(path, bytes.subarray(0, -3));
    const first = await reader.resume(path);
    expect(first.messages.map((message) => message.blocks[0]?.text)).toEqual(["one", "two"]);
    const end = await reader.resume(path, { from: "end" });
    expect(end).toEqual({ messages: [], restarted: false, position: first.position });

    writeFileSync(path, bytes);
    const next = await reader.resume(path, { position: first.position });
    expect(next.restarted).toBe(false);
    expect(next.messages.map((message) => message.blocks[0]?.text)).toEqual(["three"]);
  });

  describe.each([".jsonl", ".jsonl.zst"])("user mirrors across a seek in %s", (extension) => {
    const [header, , event, response] = fixtures[1]?.records ?? [];
    const gap = { type: "noise", text: "x".repeat(300_000) };
    const neutral = {
      type: "other_msg",
      timestamp: at(1),
      payload: { type: "user_message", message: "go" },
    };
    const bytes = (records: readonly unknown[]): string | Buffer => {
      const text = jsonl(records);
      return extension === ".jsonl" ? text : zstdCompressSync(text);
    };

    it.each([
      {
        name: "spent",
        before: [response, gap, event],
        offset: 300350,
        guard: "W_VEQ6nOWdhVU2H0b1NjOe",
        responses: [["DoMTmH-XI_ndy8uZSMG-y-a-mQMOGnNXmW7VPtfK0p8", 1]],
        expected: ["go"],
      },
      {
        name: "skipped",
        before: [gap, response],
        offset: 300241,
        guard: "k88vsebZS2lITxNvuH8WqU",
        responses: [],
        expected: [],
      },
    ])("pairs a $name mirror from a 70c8594 seek", async (fixture) => {
      const base = root();
      const path = join(base, `rollout-2026-03-10T10-00-00-abc${extension}`);
      const reader = new CodexSource(base);
      const { offset, guard, responses } = fixture;
      const mirrors = {
        events: [],
        responses,
        timestamp: responses.length ? Date.parse(at(1)) : undefined,
      };
      const state = { cwd: "/work", mirrors, opened: true };
      const position = Buffer.from(JSON.stringify({ offset, guard, size: offset, state })).toString(
        "base64url",
      );
      writeFileSync(path, bytes([header, ...fixture.before]));
      const idle = await reader.resume(path, { position });
      expect(idle.restarted).toBe(false);
      appendFileSync(path, bytes([event]));
      const seen: unknown[] = [];
      const next = await reader.resume(path, {
        position: idle.position,
        onRecord: (record) => seen.push(record.raw),
      });
      expect(next.restarted).toBe(false);
      expect(next.messages.map((message) => message.blocks[0]?.text)).toEqual(fixture.expected);
      expect(seen).toEqual([event]);
    });

    it.each([
      { name: "still waiting", before: [response, gap], after: [event, event], expected: ["go"] },
      { name: "unpaired", before: [response, gap, neutral, gap], after: [event], expected: [] },
      { name: "spent", before: [response, gap, event, gap], after: [event], expected: ["go"] },
      { name: "reversed", before: [event, gap, response], after: [response], expected: ["go"] },
      { name: "skipped", before: [gap, response], after: [event], expected: [] },
      {
        name: "one of two spent",
        before: [response, response, gap, event],
        after: [event, event],
        expected: ["go"],
      },
    ])("counts a mirror once: $name", async ({ before, after, expected }) => {
      const base = root();
      const path = join(base, `rollout-2026-03-10T10-00-00-abc${extension}`);
      const reader = new CodexSource(base);
      writeFileSync(path, bytes([header, ...before]));
      const prior = await reader.resume(path);
      const end = await reader.resume(path, { from: "end" });
      const idle = await reader.resume(path, { position: end.position });
      expect(idle).toEqual(end);

      appendFileSync(path, bytes(after));
      const seen: unknown[] = [];
      const next = await reader.resume(path, {
        position: idle.position,
        onRecord: (record) => seen.push(record.raw),
      });

      expect(next.restarted).toBe(false);
      expect(next.messages.map((message) => message.blocks[0]?.text)).toEqual(expected);
      const full = await reader.resume(path);
      expect(next.messages).toEqual(full.messages.slice(prior.messages.length));
      expect(seen).toEqual(after);
    });
  });

  it("skips the rest of the parent's messages after seeking into a fork", async () => {
    const base = root();
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl");
    const reader = new CodexSource(base);
    const say = (ordinal: number, message: string) => ({
      type: "event_msg",
      timestamp: at(ordinal),
      ordinal,
      payload: { type: "user_message", message },
    });
    const header = {
      type: "session_meta",
      ordinal: 0,
      payload: { id: "abc", forked_from_id: "parent", subagent_history_start_ordinal: 3 },
    };
    writeFileSync(path, jsonl([header, say(1, "x".repeat(300_000))]));
    const end = await reader.resume(path, { from: "end" });

    appendFileSync(path, jsonl([say(2, "parent"), say(3, "child")]));
    const next = await reader.resume(path, { position: end.position });
    expect(next.restarted).toBe(false);
    expect(next.messages.map((message) => message.blocks[0]?.text)).toEqual(["child"]);
  });

  it.each([".jsonl", ".jsonl.zst"])(
    "forgets the model and the copy unread lines of a %s rollout may have ended",
    async (extension) => {
      const base = root();
      const path = join(base, `rollout-2026-03-10T10-00-00-abc${extension}`);
      const put = (lines: readonly unknown[]): void =>
        writeFileSync(
          path,
          extension.endsWith(".zst") ? zstdCompressSync(jsonl(lines)) : jsonl(lines),
        );
      const reply = (second: number, text: string): unknown => ({
        type: "response_item",
        timestamp: at(second),
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
      });
      const lines = [
        {
          type: "session_meta",
          payload: { id: "abc", cwd: "/work", forked_from_id: "parent", timestamp: at(5) },
        },
        { type: "turn_context", payload: { model: "gpt" } },
        reply(1, "the parent's"),
        ...history,
        {
          type: "event_msg",
          payload: { type: "task_started", started_at: Date.parse(at(6)) / 1000 },
        },
        { type: "turn_context", payload: { model: "unread" } },
      ];
      put(lines);
      const reader = new CodexSource(base);

      const end = await reader.resume(path, { from: "end" });
      put([...lines, reply(7, "mine")]);
      const first = await reader.resume(path, { position: end.position });
      const next = [{ type: "turn_context", payload: { model: "new" } }, reply(8, "next")];
      put([...lines, reply(7, "mine"), ...next]);
      const second = await reader.resume(path, { position: first.position });

      expect(end).toMatchObject({ messages: [], restarted: false });
      expect([first.restarted, second.restarted]).toEqual([false, false]);
      expect(first.messages).toHaveLength(1);
      expect(first.messages[0]).toMatchObject({
        blocks: [{ text: "mine" }],
        context: { cwd: "/work" },
      });
      expect(first.messages[0]?.model).toBeUndefined();
      expect(second.messages).toMatchObject([{ blocks: [{ text: "next" }], model: { id: "new" } }]);
    },
  );

  it("starts a legacy JSON rollout at its end, and over once an item it passed changes", async () => {
    const base = root();
    const path = join(base, "legacy.json");
    const item = (text: string): unknown => ({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
    const put = (texts: readonly string[]): void =>
      writeFileSync(path, JSON.stringify({ session: { id: "old" }, items: texts.map(item) }));
    put(["one", "two"]);
    const reader = new CodexSource(base);

    const end = await reader.resume(path, { from: "end" });
    put(["one", "two", "three"]);
    const after = await reader.resume(path, { position: end.position });
    put(["edited", "two", "three"]);
    const edited = await reader.resume(path, { position: after.position });

    expect(end).toMatchObject({ messages: [], restarted: false });
    expect(after).toMatchObject({ restarted: false, messages: [{ blocks: [{ text: "three" }] }] });
    expect(after.messages).toHaveLength(1);
    expect(edited.restarted).toBe(true);
    expect(edited.messages).toHaveLength(3);
  });

  it("skips what a zstd rollout already handed out, though it decodes from the top", async () => {
    const base = root();
    const records = fixtures[1]?.records ?? [];
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl.zst");
    writeFileSync(path, zstdCompressSync(jsonl(records.slice(0, 4))));
    const reader = new CodexSource(base);

    const before = await reader.resume(path);
    writeFileSync(path, zstdCompressSync(jsonl(records)));
    const after = await reader.resume(path, { position: before.position });

    const full = await readAll(reader);
    expect(before.messages).toEqual(full.slice(0, 1));
    expect(after.restarted).toBe(false);
    expect(after.messages).toEqual(full.slice(1));
  });

  it("hands the hook nothing from a read it threw away", async () => {
    const base = root();
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl");
    const say = (text: string): unknown => ({
      type: "event_msg",
      timestamp: at(1),
      payload: { type: "user_message", message: text },
    });
    writeFileSync(path, `${jsonl([say("one")])}${JSON.stringify(say("x".repeat(500)))}`);
    const reader = new CodexSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, jsonl([say("one"), say("two")]));
    const seen: unknown[] = [];
    const read = await reader.resume(path, {
      position: first.position,
      onRecord: (record) => seen.push(record.raw),
    });

    expect(read.restarted).toBe(true);
    expect(seen).toEqual([say("one"), say("two")]);
  });

  it("hands the hook nothing from a zstd read it threw away", async () => {
    const base = root();
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl.zst");
    const say = (text: string): unknown => ({
      type: "event_msg",
      timestamp: at(1),
      payload: { type: "user_message", message: text },
    });
    const cut = JSON.stringify(say("x".repeat(500)));
    writeFileSync(path, zstdCompressSync(`${jsonl([say("one")])}${cut}`));
    const reader = new CodexSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, zstdCompressSync(jsonl([say("one"), say("two")])));
    const seen: unknown[] = [];
    const read = await reader.resume(path, {
      position: first.position,
      onRecord: (record) => seen.push(record.raw),
    });

    expect(read.restarted).toBe(true);
    expect(seen).toEqual([say("one"), say("two")]);
  });

  it("calls the hook with one argument per record", async () => {
    const base = root();
    const records = fixtures[1]?.records ?? [];
    const path = join(base, "rollout-2026-03-10T10-00-00-abc.jsonl");
    writeFileSync(path, jsonl(records.slice(0, 2)));
    const reader = new CodexSource(base);
    const first = await reader.resume(path);

    appendFileSync(path, jsonl(records.slice(2)));
    const calls: unknown[][] = [];
    await reader.resume(path, {
      position: first.position,
      onRecord: (...args: readonly unknown[]) => calls.push([...args]),
    });

    expect(calls.map((args) => args.length)).toEqual([1, 1, 1]);
  });

  it("counts the items of a legacy JSON rollout, which Codex rewrites whole", async () => {
    const base = root();
    const path = join(base, "legacy.json");
    const item = (text: string): unknown => ({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
    writeFileSync(path, JSON.stringify({ session: { id: "old" }, items: [item("one")] }));
    const reader = new CodexSource(base);
    const first = await reader.resume(path);

    writeFileSync(
      path,
      JSON.stringify({ session: { id: "old" }, items: [item("one"), item("two")] }),
    );
    const second = await reader.resume(path, { position: first.position });

    expect(first.messages.map((message) => message.blocks[0]?.text)).toEqual(["one"]);
    expect(second.messages.map((message) => message.blocks[0]?.text)).toEqual(["two"]);
    expect(second.restarted).toBe(false);

    writeFileSync(path, '{"session": {"id": "old"}, "items": [');
    const torn = await reader.resume(path, { position: second.position });
    expect(torn).toEqual({ messages: [], position: second.position, restarted: false });
  });
});

describe("gemini resume", () => {
  it("counts the entries of a chat file, which Gemini rewrites whole", async () => {
    const base = root();
    const project = join(base, "project");
    const path = join(project, "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(join(project, ".project_root"), "/work");
    const user = { type: "user", timestamp: at(1), content: "hi" };
    const reply = { type: "gemini", timestamp: at(2), content: "hello" };
    writeFileSync(path, JSON.stringify({ messages: [user] }));
    const reader = new GeminiSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, JSON.stringify({ messages: [user, reply] }));
    const second = await reader.resume(path, { position: first.position });

    expect([...first.messages, ...second.messages]).toEqual(await readAll(reader));
    expect(second.messages).toHaveLength(1);

    writeFileSync(path, JSON.stringify({ messages: [reply] }));
    const third = await reader.resume(path, { position: second.position });
    expect(third.restarted).toBe(true);
  });

  it("keeps the position through a file caught mid-rewrite", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const user = { type: "user", timestamp: at(1), content: "hi" };
    const reply = { type: "gemini", timestamp: at(2), content: "hello" };
    writeFileSync(path, JSON.stringify({ messages: [user] }));
    const reader = new GeminiSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, '{"messages": [');
    const torn = await reader.resume(path, { position: first.position });
    expect(torn.pendingEnd).toBeUndefined();
    writeFileSync(path, JSON.stringify({ messages: [user, reply] }));
    const after = await reader.resume(path, { position: torn.position });

    expect(torn).toEqual({ messages: [], position: first.position, restarted: false });
    expect(after.restarted).toBe(false);
    expect(after.messages.map((message) => message.blocks[0]?.text)).toEqual(["hello"]);
  });

  it("starts over when a rewrite edits an entry before the last one", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const reply = { type: "gemini", timestamp: at(2), content: "same" };
    writeFileSync(path, JSON.stringify({ messages: [{ type: "user", content: "a" }, reply] }));
    const reader = new GeminiSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, JSON.stringify({ messages: [{ type: "user", content: "b" }, reply] }));
    const second = await reader.resume(path, { position: first.position });

    expect(second.restarted).toBe(true);
    expect(second.messages.map((message) => message.blocks[0]?.text)).toEqual(["b", "same"]);
  });

  it("starts over when a rewrite keeps the count but not the entries", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const user = { type: "user", timestamp: at(1), content: "hi" };
    writeFileSync(path, JSON.stringify({ messages: [user, { type: "gemini", content: "a" }] }));
    const reader = new GeminiSource(base);
    const first = await reader.resume(path);

    writeFileSync(path, JSON.stringify({ messages: [user, { type: "gemini", content: "b" }] }));
    const second = await reader.resume(path, { position: first.position });

    expect(second.restarted).toBe(true);
    expect(second.messages.map((message) => message.blocks[0]?.text)).toEqual(["hi", "b"]);
  });

  it.each([
    {
      file: "chat.json",
      text: (entries: readonly unknown[]): string => JSON.stringify({ messages: entries }),
    },
    { file: "chat.jsonl", text: jsonl },
  ])(
    "starts $file at its end, and over once an entry it passed changes",
    async ({ file, text }) => {
      const base = root();
      const path = join(base, "project", "chats", file);
      mkdirSync(dirname(path), { recursive: true });
      const say = (id: string, content: string): unknown => ({ id, type: "user", content });
      writeFileSync(path, text([say("1", "one"), say("2", "two")]));
      const reader = new GeminiSource(base);

      const end = await reader.resume(path, { from: "end" });
      writeFileSync(path, text([say("1", "one"), say("2", "two"), say("3", "three")]));
      const after = await reader.resume(path, { position: end.position });
      writeFileSync(path, text([say("1", "edited"), say("2", "two"), say("3", "three")]));
      const edited = await reader.resume(path, { position: after.position });

      expect(end).toMatchObject({ messages: [], restarted: false });
      expect(after.restarted).toBe(false);
      expect(after.messages.map((message) => message.blocks[0]?.text)).toEqual(["three"]);
      expect(edited.restarted).toBe(true);
      expect(edited.messages.map((message) => message.blocks[0]?.text)).toEqual([
        "edited",
        "two",
        "three",
      ]);
    },
  );

  it("flags a pending end before reusing it would skip a new reply", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const reader = new GeminiSource(base);
    writeFileSync(path, '{"messages":[');

    const torn = await reader.resume(path, { from: "end" });
    const retry = await reader.resume(path, { position: torn.position });
    expect(torn.pendingEnd).toBe(true);
    expect(retry.pendingEnd).toBe(true);
    expect(legacyPosition(retry.position)).not.toHaveProperty("offset");

    const user = { type: "user", content: "hi" };
    const reply = { type: "gemini", content: "hello" };
    writeFileSync(path, JSON.stringify({ messages: [user, reply] }));
    const replay = await reader.resume(path);
    expect(replay.messages.map((message) => message.blocks[0]?.text)).toEqual(["hi", "hello"]);

    const skip = await reader.resume(path, { position: retry.position });
    expect(skip).toMatchObject({ messages: [], restarted: false });
    expect(skip.pendingEnd).toBeUndefined();
  });

  it("can follow an empty chat right away", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const reader = new GeminiSource(base);
    writeFileSync(path, '{"messages":[]}');
    const end = await reader.resume(path, { from: "end" });
    expect(end.pendingEnd).toBeUndefined();
    expect(legacyPosition(end.position)).toHaveProperty("offset", 0);

    writeFileSync(path, JSON.stringify({ messages: [{ type: "user", content: "hi" }] }));
    const after = await reader.resume(path, { position: end.position });
    expect(after.messages.map((message) => message.blocks[0]?.text)).toEqual(["hi"]);
  });

  it("still starts at the end of a file caught mid-rewrite when asked to", async () => {
    const base = root();
    const path = join(base, "project", "chats", "chat.json");
    mkdirSync(dirname(path), { recursive: true });
    const user = { type: "user", timestamp: at(1), content: "hi" };
    const reply = { type: "gemini", timestamp: at(2), content: "hello" };
    writeFileSync(path, '{"messages": [');
    const reader = new GeminiSource(base);

    const torn = await reader.resume(path, { from: "end" });
    writeFileSync(path, JSON.stringify({ messages: [user] }));
    const end = await reader.resume(path, { position: torn.position });
    writeFileSync(path, JSON.stringify({ messages: [user, reply] }));
    const after = await reader.resume(path, { position: end.position });

    expect([torn, end].map((read) => [read.messages, read.restarted])).toEqual([
      [[], false],
      [[], false],
    ]);
    expect(after.restarted).toBe(false);
    expect(after.messages.map((message) => message.blocks[0]?.text)).toEqual(["hello"]);
  });
});
