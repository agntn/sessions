import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireSchema } from "@agntn/tools";
import type { ExtensionAPI, Theme, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import sessionsExtension from "../../extensions/omp/sessions";
import { sessionsTools } from "../../src/tools.ts";
import * as history from "../../src/last-session.ts";

const sessionsMock = vi.hoisted(() => ({
  allSources: vi.fn(),
}));

vi.mock("../../src/index.ts", () => ({
  allSources: sessionsMock.allSources,
}));

/** Compiled OMP gives an extension only the package root, so loading the TUI barrel has to fail. */
vi.mock("@oh-my-pi/pi-coding-agent/tui", () => {
  throw new Error("The OMP host does not inject the TUI barrel");
});

/** Writes its styling calls into the output, so a test sees what went where. */
const theme = {
  fg: (color: string, text: string) => `${color}(${text})`,
  symbol: (key: string) => key,
  spinnerFrames: ["frame-0"],
} as unknown as Theme;

/** What `hostContext` in `@agntn/tools` reads off OMP's `ctx`, for a host without a UI. */
const context = { hasUI: false, ui: undefined };

async function registerExtension() {
  const tools = new Map<string, ToolDefinition>();
  let label: string | undefined;
  const on = vi.fn<
    (
      event: string,
      handler: (
        event: { readonly systemPrompt: readonly string[] },
        ctx: {
          readonly agent: { readonly kind: string };
          readonly cwd: string;
          readonly sessionManager: { readonly getSessionId: () => string };
        },
      ) => Promise<{ systemPrompt: string[] } | undefined>,
    ) => void
  >();
  const api = {
    on,
    typebox: { Type: { Unsafe: (schema: unknown) => schema } },
    pi: {},
    setLabel(value: string) {
      label = value;
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
  };

  // SAFETY: the test host implements every capability the extension uses during registration.
  await sessionsExtension(api as unknown as ExtensionAPI);
  return { label, tools, on };
}

/**
 * The rows a renderer draws at a roomy width.
 * @param drawn - What `renderCall` or `renderResult` returned.
 * @returns {string[]} One string per row.
 */
function rowsOf(drawn: unknown): string[] {
  return (drawn as { render: (width: number) => string[] }).render(200);
}

function requireTool(tools: Readonly<Map<string, ToolDefinition>>, name: string): ToolDefinition {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool;
}

async function run(name: string, params: unknown) {
  const tool = requireTool((await registerExtension()).tools, name);
  return tool.execute("test", params as never, undefined, undefined, context as never);
}

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("OMP extension", () => {
  it("registers the session readers with the shared schemas", async () => {
    const { label, tools } = await registerExtension();

    expect(label).toBe("Sessions");
    expect([...tools.keys()]).toEqual([
      "sessions_sources",
      "sessions_list",
      "sessions_read",
      "sessions_skills",
    ]);
    for (const definition of sessionsTools) {
      const tool = requireTool(tools, definition.name);
      expect(tool.approval).toBe("read");
      expect(tool.label).toBe(definition.title);
      expect(tool.parameters).toEqual(wireSchema(definition));
    }
  });

  it("refuses a list limit over the bound before reading anything", async () => {
    await expect(run("sessions_list", { source: "codex", limit: 501 })).rejects.toThrow(
      "Invalid arguments at /limit: must be <= 500",
    );
    await expect(
      run("sessions_list", { sources: Array.from({ length: 15 }, (_, index) => `s${index}`) }),
    ).rejects.toThrow("Invalid arguments at /sources: must not have more than 14 items");
  });

  it("reads a time interval through the registered tool", async () => {
    const path = mkdtempSync(join(tmpdir(), "omp-time-"));
    directories.push(path);
    writeFileSync(
      join(path, "session.jsonl"),
      [
        { type: "session", id: "interval" },
        ...[1, 2].map((day) => ({
          type: "message",
          timestamp: `2026-01-0${day}T00:00:00Z`,
          message: { role: "user", content: [{ type: "text", text: `day${day}` }] },
        })),
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const result = await run("sessions_read", {
      source: "pi",
      path,
      sessionId: "interval",
      since: "2026-01-02T00:00:00Z",
      until: "2026-01-02T00:00:00Z",
    });
    expect((result.content[0] as { text: string }).text).toContain("day2");
    expect(result.details).toMatchObject({ returnedMessages: 1 });
    expect(JSON.stringify(result)).not.toContain("day1");
  });

  it("reads OMP's empty filter fillers as unset", async () => {
    const path = mkdtempSync(join(tmpdir(), "omp-filters-"));
    directories.push(path);
    writeFileSync(
      join(path, "session.jsonl"),
      [
        { type: "session", id: "fillers" },
        { type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const result = await run("sessions_read", {
      source: "pi",
      path,
      sessionId: "fillers",
      roles: [],
      blockTypes: [],
      toolNames: [],
      errorsOnly: false,
      countOnly: false,
    });
    const spaced = await run("sessions_read", {
      source: "pi",
      path,
      sessionId: "fillers",
      toolInputContains: " ",
    });
    expect(spaced.details).toMatchObject({ returnedMessages: 0, matchedMessages: 0 });
    expect((result.content[0] as { text: string }).text).toContain("hello");
    expect(result.details).toMatchObject({ returnedMessages: 1 });
    expect(result.details).not.toHaveProperty("matchedMessages");
  });

  it("delegates execution to the shared session operations", async () => {
    sessionsMock.allSources.mockReturnValue([
      { name: "codex", available: () => true },
      { name: "claude", available: () => false },
    ]);

    await expect(run("sessions_sources", {})).resolves.toMatchObject({
      details: {
        sources: [
          { name: "codex", available: true },
          { name: "claude", available: false },
        ],
      },
    });
  });

  it("names the harness and the session on the call line", async () => {
    const { tools } = await registerExtension();
    const line = (name: string, args: Readonly<Record<string, unknown>>) => {
      const { renderCall } = requireTool(tools, name);
      if (!renderCall) throw new Error(`${name} draws no call line`);
      const drawn = renderCall(args as never, { expanded: false, isPartial: false }, theme);
      return (drawn as unknown as { render: (width: number) => string[] }).render(200).join("\n");
    };

    expect(line("sessions_list", { sources: ["pi", "codex"] })).toBe(
      "success(status.done) accent(List Sessions): muted(pi, codex)",
    );
    expect(line("sessions_read", { source: "pi", sessionId: "a\u001B[31m\nb" })).toBe(
      "success(status.done) accent(Read Session): muted(pi:a b)",
    );
  });

  /** OMP 19.2 injects no `Text`, so every row has to draw without it. */
  it("draws a cut answer under the status line until it's expanded", async () => {
    const { renderResult } = requireTool((await registerExtension()).tools, "sessions_list");
    if (!renderResult) throw new Error("sessions_list draws no result row");
    const result = {
      content: [{ type: "text", text: Array.from({ length: 6 }, (_, i) => `row ${i}`).join("\n") }],
    };
    const draw = (expanded: boolean) =>
      rowsOf(renderResult(result as never, { expanded, isPartial: false }, theme, {}));

    expect(draw(false)).toEqual([
      "success(status.done) accent(List Sessions) accent(format.bracketLeftreadformat.bracketRight)",
      ...Array.from({ length: 4 }, (_, i) => `toolOutput(row ${i})`),
      "dim(… 2 more lines)",
    ]);
    expect(draw(true)).toHaveLength(7);
  });

  it("keeps the previous session hint for the main agent and refreshes it on switch", async () => {
    const { on } = await registerExtension();
    const before = on.mock.calls.find(([event]) => event === "before_agent_start")?.[1];
    if (!before) throw new Error("Missing before_agent_start handler");
    const lookup = vi.spyOn(history, "lastSession");
    lookup.mockResolvedValue({
      source: "pi",
      sessionId: "previous",
      cwd: "/project",
      updatedAt: Date.UTC(2026, 11, 1),
    });
    try {
      const start = (kind: string, id: string) =>
        before(
          { systemPrompt: ["base"] },
          {
            agent: { kind },
            cwd: "/project",
            sessionManager: { getSessionId: () => id },
          },
        );
      expect(await start("sub", "child")).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
      const first = await start("main", "current");
      expect(first?.systemPrompt).toEqual([
        "base",
        expect.stringContaining(
          '<last_session>\nLast active: 2026-12-01T00:00:00.000Z\nRead its latest turns: sessions_read({ source: "pi", sessionId: "previous"',
        ),
      ]);
      expect(lookup).toHaveBeenCalledWith("/project", { exclude: "current" });
      lookup.mockResolvedValue(undefined);
      expect(await start("main", "current")).toEqual(first);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(await start("main", "next")).toBeUndefined();
      expect(lookup).toHaveBeenLastCalledWith("/project", { exclude: "next" });
    } finally {
      lookup.mockRestore();
    }
  });

  it("draws a pending read without the host Text", async () => {
    const { renderResult } = requireTool((await registerExtension()).tools, "sessions_read");
    if (!renderResult) throw new Error("sessions_read draws no result row");
    const drawn = renderResult(
      { content: [] } as never,
      { expanded: false, isPartial: true },
      theme,
      {},
    );

    expect(rowsOf(drawn)).toEqual(["muted(status.pending) accent(Read Session)"]);
  });

  it("strips terminal escapes a transcript carries before the row draws them", async () => {
    const { renderResult } = requireTool((await registerExtension()).tools, "sessions_read");
    if (!renderResult) throw new Error("sessions_read draws no result row");
    const result = { content: [{ type: "text", text: "\u001B[2J\u001B]0;owned\u0007ls\nok" }] };
    const drawn = renderResult(result as never, { expanded: true, isPartial: false }, theme, {});

    expect(rowsOf(drawn).slice(1)).toEqual(["toolOutput(ls)", "toolOutput(ok)"]);
  });

  it("loads the definitions through literal specifiers the host can rewrite", () => {
    const source = readFileSync(
      new URL("../../extensions/omp/sessions.ts", import.meta.url),
      "utf8",
    );
    const specifiers = [...source.matchAll(/\bimport\(\s*([^)]*?)\s*\)/g)].map((match) => match[1]);
    const { exports } = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, unknown> };

    expect(specifiers).toEqual(['"../../src/tools.ts"', '"@agntn/sessions/tools"']);
    expect(exports).toHaveProperty("./tools");
  });
});
