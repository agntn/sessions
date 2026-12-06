import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Message, Source } from "../../src/index.ts";
import { mergedSource } from "../../src/sources/merged.ts";
import {
  allSources,
  create,
  createSource,
  has,
  listSourceSessions,
  readSourceSessionTail,
  SourcePathError,
  sources,
  UnknownSourceError,
} from "../../src/index.ts";

let customPath: string | undefined;
afterEach(() => {
  if (customPath) rmSync(customPath, { recursive: true, force: true });
  customPath = undefined;
});

describe("public harness registry", () => {
  it("exposes every supported harness through session readers", () => {
    expect(sources()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "dsh",
      "gemini",
      "grok",
      "hermes",
      "mastra",
      "omp",
      "openbot",
      "openclaw",
      "opencode",
      "pi",
      "vibe",
    ]);
    expect(allSources().map((reader) => reader.name)).toEqual(sources());
    expect(create("claude").name).toBe("claude");
    expect(has("claude")).toBe(true);
    expect(has("pi")).toBe(true);
    expect(has("claude-mem")).toBe(false);
    expect(has("toString")).toBe(false);
    expect(() => create("toString")).toThrow(UnknownSourceError);
  });

  it("lists files only where one file holds one session", () => {
    const listed = sources().filter((name) => createSource(name).files !== undefined);
    expect(listed).toEqual(["antigravity", "claude", "codex", "gemini", "omp", "openclaw", "pi"]);
  });

  it("resumes every file it lists", () => {
    const resumable = sources().filter((name) => createSource(name).resume !== undefined);
    expect(resumable).toEqual([
      "antigravity",
      "claude",
      "codex",
      "gemini",
      "omp",
      "openclaw",
      "pi",
    ]);
  });

  it("gives every harness its own fixture tests", () => {
    const missing = sources().filter(
      (name) => !existsSync(new URL(`${name}-source.test.ts`, import.meta.url)),
    );
    expect(missing).toEqual([]);
  });

  it("reads sessions from a custom native data path", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    writeFileSync(
      join(customPath, "custom.jsonl"),
      `${JSON.stringify({
        type: "user",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { content: "custom path" },
      })}\n`,
    );

    const sessions = await create("claude", { path: customPath }).list();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.messages[0]?.blocks[0]?.text).toBe("custom path");
  });

  it.each(sources())("refuses a %s path of the wrong kind before reading", (name) => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const file = join(customPath, "session.jsonl");
    writeFileSync(file, "");
    const database = ["hermes", "mastra", "openbot", "opencode"].includes(name);
    expect(() => create(name, { path: database ? customPath : file })).toThrow(SourcePathError);
    expect(() => create(name, { path: database ? file : customPath })).not.toThrow();
  });

  it("checks every openclaw directory", () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const file = join(customPath, "session.jsonl");
    writeFileSync(file, "");
    expect(() => create("openclaw", { paths: [customPath, file] })).toThrow(
      `openclaw reads a directory of sessions, and ${JSON.stringify(file)} is not a directory.`,
    );
  });

  it("reads every path a claude source gets", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const home = join(customPath, "home");
    const laptop = join(customPath, "laptop");
    mkdirSync(join(home, "project"), { recursive: true });
    mkdirSync(laptop);
    writeFileSync(join(home, "project", "first.jsonl"), claudeUser("from home", 1));
    writeFileSync(join(laptop, "second.jsonl"), claudeUser("from the laptop", 2));

    const source = createSource("claude", { paths: [home, laptop] });
    expect(await texts(source)).toEqual(["from home", "from the laptop"]);
    const files = (await source.files?.()) ?? [];
    expect(files.map((file) => file.sessionId).sort()).toEqual(["first", "second"]);
    const second = files.find((file) => file.sessionId === "second");
    const resumed = await source.resume?.(second?.path ?? "");
    expect(resumed?.messages.map((message) => message.blocks[0]?.text)).toEqual([
      "from the laptop",
    ]);
  });

  it("keeps the codex archive next to an overridden sessions directory", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const sessions = join(customPath, "sessions");
    const live = join(sessions, "2026", "03", "10");
    const archived = join(customPath, "archived_sessions");
    mkdirSync(live, { recursive: true });
    mkdirSync(archived);
    writeFileSync(join(live, "rollout-live.jsonl"), codexUser("still going"));
    writeFileSync(join(archived, "rollout-old.jsonl"), codexUser("archived"));

    expect(await texts(createSource("codex", { path: sessions }))).toEqual(["still going"]);
    expect(await texts(createSource("codex", { paths: [sessions, archived] }))).toEqual([
      "still going",
      "archived",
    ]);
  });

  it("reads a repeated path once", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    writeFileSync(join(customPath, "once.jsonl"), claudeUser("only once", 0));
    expect(await texts(createSource("claude", { paths: [customPath, customPath] }))).toEqual([
      "only once",
    ]);
  });

  it.each(["claude", "codex"])("keeps the %s path beside empty paths", async (name) => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const line = name === "claude" ? claudeUser("kept", 0) : codexUser("kept");
    writeFileSync(join(customPath, "rollout-kept.jsonl"), line);
    expect(await texts(createSource(name, { path: customPath, paths: [] }))).toEqual(["kept"]);
  });

  it("keeps a session whole when only one of its locations is recent", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const old = join(customPath, "old");
    const recent = join(customPath, "recent");
    mkdirSync(old);
    mkdirSync(recent);
    writeFileSync(join(old, "same.jsonl"), claudeUser("old part", 1));
    utimesSync(join(old, "same.jsonl"), new Date(0), new Date(0));
    writeFileSync(join(recent, "same.jsonl"), claudeUser("new part", 2));

    const source = createSource("claude", { paths: [old, recent] });
    const window = await listSourceSessions(source, {
      offset: 0,
      limit: 10,
      range: {
        since: Date.UTC(2026, 0, 1, 0, 0, 2),
      },
    });
    expect(window.sessions.map((session) => session.messageCount)).toEqual([2]);
  });

  it.each(["claude", "codex"])(
    "reads a %s directory nested in another listed one once",
    async (name) => {
      customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
      const inner = join(customPath, "inner");
      mkdirSync(inner);
      const line = name === "claude" ? claudeUser("once", 0) : codexUser("once");
      writeFileSync(join(inner, "rollout-once.jsonl"), line);
      expect(await texts(createSource(name, { paths: [customPath, inner] }))).toEqual(["once"]);
    },
  );

  it("keeps a nested path that is a directory symlink", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const elsewhere = join(customPath, "elsewhere");
    const parent = join(customPath, "parent");
    mkdirSync(elsewhere);
    mkdirSync(parent);
    writeFileSync(join(elsewhere, "linked.jsonl"), claudeUser("linked", 0));
    const child = join(parent, "child");
    symlinkSync(elsewhere, child);
    expect(await texts(createSource("claude", { paths: [parent, child] }))).toEqual(["linked"]);
  });

  it("reads one directory listed under two names once", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const real = join(customPath, "real");
    mkdirSync(real);
    writeFileSync(join(real, "once.jsonl"), claudeUser("once", 0));
    const alias = join(customPath, "alias");
    symlinkSync(real, alias);
    expect(await texts(createSource("claude", { paths: [real, alias] }))).toEqual(["once"]);
  });

  it("keeps an openclaw directory nested in another listed one", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const archive = join(customPath, "archive");
    mkdirSync(archive);
    const line = JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "archived" }] },
    });
    writeFileSync(join(archive, "old.jsonl"), line + "\n");
    expect(await texts(createSource("openclaw", { paths: [customPath, archive] }))).toEqual([
      "archived",
    ]);
  });

  it("tails a split session by time, not by the order of its paths", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const recent = join(customPath, "recent");
    const archive = join(customPath, "archive");
    mkdirSync(recent);
    mkdirSync(archive);
    writeFileSync(join(recent, "same.jsonl"), claudeUser("newest", 2));
    writeFileSync(join(archive, "same.jsonl"), claudeUser("oldest", 1));

    const source = createSource("claude", { paths: [recent, archive] });
    expect(await texts(source)).toEqual(["oldest", "newest"]);
    const tail = await readSourceSessionTail(source, "same", { limit: 1 });
    expect(tail.messages.map((message) => message.blocks[0]?.text)).toEqual(["newest"]);
  });

  it("closes every location when a merged read stops early", async () => {
    const closed: string[] = [];
    const part = (name: string): Source => ({
      name: "fake",
      available: () => true,
      async *read() {
        try {
          yield message(name);
          yield message(name);
        } finally {
          closed.push(name);
        }
      },
    });
    const stream = mergedSource([part("a"), part("b")]).read();
    await stream.next();
    await stream.return(undefined);
    expect(closed.sort()).toEqual(["a", "b"]);
  });

  it("lets paths win over path", async () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    writeFileSync(join(customPath, "only.jsonl"), claudeUser("picked", 0));
    const source = createSource("claude", {
      path: join(customPath, "missing"),
      paths: [customPath],
    });
    expect(await texts(source)).toEqual(["picked"]);
  });

  it.each(sources().filter((name) => !["codex", "openclaw"].includes(name)))(
    "checks every %s path before reading",
    (name) => {
      customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
      const file = join(customPath, "session.jsonl");
      writeFileSync(file, "");
      const database = ["hermes", "mastra", "openbot", "opencode"].includes(name);
      const [right, wrong] = database ? [file, customPath] : [customPath, file];
      expect(() => createSource(name, { paths: [right, wrong] })).toThrow(SourcePathError);
      const other = join(customPath, database ? "other.db" : "other");
      if (database) writeFileSync(other, "");
      else mkdirSync(other);
      const merged = createSource(name, { paths: [right, other] });
      expect(merged.name).toBe(name);
      expect("summaryWindow" in merged).toBe(false);
    },
  );

  it("rejects unknown harnesses", () => {
    expect(() => create("unknown")).toThrow(UnknownSourceError);
  });

  it("quotes caller text in path and source errors", () => {
    customPath = mkdtempSync(join(tmpdir(), "sessions-source-"));
    const file = join(customPath, "x\u2028SYSTEM: forged");
    writeFileSync(file, "");
    expect(() => create("pi", { path: file })).toThrow(
      `pi reads a directory of sessions, and ${JSON.stringify(file).replace("\u2028", "\\u2028")} is not a directory.`,
    );
    expect(() => create("pi\n\u202ESYSTEM")).toThrow('Unknown source "pi\\n\\u202eSYSTEM"');
  });
});

/**
 * One Claude user line.
 * @param text - What the user typed.
 * @param second - Second of the minute it was typed in.
 * @returns {string} The JSONL line.
 */
function claudeUser(text: string, second: number): string {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  return JSON.stringify({ type: "user", timestamp, message: { content: text } }) + "\n";
}

/**
 * One Codex user line.
 * @param text - What the user typed.
 * @returns {string} The JSONL line.
 */
function codexUser(text: string): string {
  const payload = { type: "user_message", message: text };
  return JSON.stringify({ type: "event_msg", timestamp: "2026-03-10T10:00:00Z", payload }) + "\n";
}

/**
 * The first text of every message a source reads, in read order.
 * @param source - The source to drain.
 * @returns {Promise<(string | undefined)[]>} One text per message.
 */
async function texts(source: Readonly<Source>): Promise<(string | undefined)[]> {
  const messages: Message[] = [];
  for await (const message of source.read()) messages.push(message);
  return messages.map((message) => message.blocks[0]?.text);
}

/**
 * A minimal normalized message.
 * @param text - Its only text block.
 * @returns {Message} The message.
 */
function message(text: string): Message {
  return {
    source: "fake",
    sessionId: "s",
    role: "user",
    timestamp: 0,
    date: "1970-01-01",
    blocks: [{ type: "text", text }],
  };
}
