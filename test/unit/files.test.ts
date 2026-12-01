import { posix, win32 } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { fileName } from "../../src/sources/files.ts";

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
