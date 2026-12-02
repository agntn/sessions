import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createEventBus,
  discoverAndLoadExtensions,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const extensionPath = fileURLToPath(new URL("../../extensions/pi/sessions.ts", import.meta.url));

let home: string;

/**
 * Writes a Pi transcript header.
 * @param id - Session id.
 * @param cwd - Its directory.
 * @param mtime - Last write, in seconds since the epoch.
 */
function transcript(id: string, cwd: string, mtime: number): void {
  const dir = join(home, ".pi/agent/sessions/project");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026_${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "session", id, cwd }));
  utimesSync(path, mtime, mtime);
}

/**
 * Starts a session through Pi's loader and runner, then its first run.
 * @param cwd - Where the session runs.
 * @returns {Promise<Readonly<Record<string, string>> | undefined>} The run's prompt sections.
 */
async function firstRun(cwd: string): Promise<Readonly<Record<string, string>> | undefined> {
  const root = join(home, "pi-host");
  mkdirSync(root, { recursive: true });
  const loaded = await discoverAndLoadExtensions([extensionPath], root, root, createEventBus());
  expect(loaded.errors).toEqual([]);
  const models = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models"),
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    cwd,
    SessionManager.inMemory(cwd),
    new ModelRegistry(models),
  );
  await runner.emit({ type: "session_start", reason: "startup" });
  const result = await runner.emitBeforeAgentStart("hi", undefined, { cwd, sections: {} });
  return result.systemPromptOptions.sections;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sessions-prompt-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  vi.stubEnv("CODEX_HOME", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("Pi extension prompt", () => {
  it("names the directory's previous session in a prompt section", async () => {
    transcript("before", "/work/app", Date.UTC(2026, 11, 1) / 1000);
    transcript("elsewhere", "/work/other", Date.UTC(2026, 11, 2) / 1000);

    const sections = await firstRun("/work/app");

    expect(sections?.["last_session"]).toBe(
      [
        "Harness: pi",
        'Session id: "before"',
        "Last active: 2026-12-01T00:00:00.000Z",
        "Read it with sessions_read: the harness is its source, fromEnd for the latest turns.",
      ].join("\n"),
    );
  });

  it("adds no section to a directory without sessions", async () => {
    transcript("elsewhere", "/work/other", Date.UTC(2026, 11, 2) / 1000);

    expect(await firstRun("/work/app")).not.toHaveProperty("last_session");
  });
});
