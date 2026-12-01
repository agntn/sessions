import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, sep, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Source } from "../../src/core/types.ts";
import { ClaudeSource } from "../../src/sources/claude.ts";
import { CodexSource } from "../../src/sources/codex.ts";
import { fileName } from "../../src/sources/files.ts";
import { GeminiSource } from "../../src/sources/gemini.ts";
import { OpenClawSource } from "../../src/sources/openclaw.ts";
import { PiSource } from "../../src/sources/pi.ts";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("fileName", () => {
  it("names the file in a Windows path, wherever the reader runs", () => {
    const path = win32.join("C:\\Users\\me\\.claude\\projects", "proj", "abc.jsonl");
    expect(fileName(path)).toBe("abc.jsonl");
  });

  it("names the file in a POSIX path", () => {
    expect(fileName(posix.join("/home/me/.claude/projects", "proj", "abc.jsonl"))).toBe(
      "abc.jsonl",
    );
  });

  it("takes the last separator when a path mixes both", () => {
    expect(fileName("C:/Users/me\\.codex/sessions\\rollout.jsonl")).toBe("rollout.jsonl");
  });

  it("keeps a bare file name whole", () => {
    expect(fileName("abc.jsonl")).toBe("abc.jsonl");
  });
});

/** Windows paths carry backslashes already; POSIX takes one inside the file name instead. */
const prefix = sep === "\\" ? "" : "proj\\";

const adapters: readonly {
  readonly name: string;
  readonly source: (root: string) => Source;
  readonly directory: readonly string[];
  readonly extension: string;
}[] = [
  {
    name: "claude",
    source: (root) => new ClaudeSource(root),
    directory: ["project"],
    extension: ".jsonl",
  },
  { name: "codex", source: (root) => new CodexSource(root), directory: [], extension: ".jsonl" },
  {
    name: "gemini",
    source: (root) => new GeminiSource(root),
    directory: ["project", "chats"],
    extension: ".json",
  },
  {
    name: "openclaw",
    source: (root) => new OpenClawSource([root]),
    directory: [],
    extension: ".jsonl",
  },
  { name: "pi", source: (root) => new PiSource(root), directory: [], extension: ".jsonl" },
];

describe.each(adapters)("$name session files", ({ source, directory: parts, extension }) => {
  it("names a session after the file, not the path before a backslash", async () => {
    directory = mkdtempSync(join(tmpdir(), "sessions-files-"));
    const path = join(directory, ...parts, `${prefix}abc${extension}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");

    const files = await source(directory).files?.();

    expect(files?.map((entry) => entry.sessionId)).toEqual(["abc"]);
  });
});
