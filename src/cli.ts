#!/usr/bin/env node

/** Sessions CLI: a command per tool and the MCP server, all from the same definitions. */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { createMcpServer } from "./mcp.ts";

/** Built at runtime, so the bundler leaves `src` out. The npm package ships only `dist`. */
const sourceMcp = new URL("../src/mcp.ts", import.meta.url);
const sourceMcpPath = fileURLToPath(sourceMcp);

/**
 * Narrows what a runtime URL import returned, which TypeScript types as `any`.
 *
 * @param value - The imported module.
 * @returns {boolean} Whether it exports `createMcpServer`.
 */
function isMcpModule(value: unknown): value is { createMcpServer: typeof createMcpServer } {
  return typeof value === "object" && value !== null && "createMcpServer" in value;
}

/**
 * In a checkout a bare `sessions mcp` serves `src/` live. `SESSIONS_DIST=1` keeps the bundle.
 *
 * @param argv - Arguments after the binary.
 * @returns {boolean} Whether to serve `src/`.
 */
function servesSource(argv: readonly string[]): boolean {
  return (
    argv.length === 1 &&
    argv[0] === "mcp" &&
    !import.meta.url.endsWith(".ts") &&
    process.env["SESSIONS_DIST"] !== "1" &&
    Boolean(process.features.typescript) &&
    !sourceMcpPath.includes(`${sep}node_modules${sep}`) &&
    existsSync(sourceMcpPath)
  );
}

/** The optional peer behind `sessions mcp`. */
const mcpServer = "@modelcontextprotocol/server";

/**
 * Whether `sessions mcp` would start without its peer, looked up where `@agntn/tools` imports it.
 *
 * @param argv - Arguments after the binary.
 * @returns {boolean} Whether the MCP server package is missing.
 */
function lacksMcpServer(argv: readonly string[]): boolean {
  if (argv.length !== 1 || argv[0] !== "mcp") return false;
  try {
    createRequire(import.meta.resolve("@agntn/tools/mcp")).resolve(mcpServer);
    return false;
  } catch {
    return true;
  }
}

/** Serves `src/mcp.ts` over stdio, to 2025 and 2026 clients alike. */
async function serveSource(): Promise<void> {
  const module: unknown = await import(sourceMcp.href);
  if (!isMcpModule(module)) throw new TypeError(`${sourceMcpPath} has no createMcpServer`);
  const { serveStdio } = await import("@agntn/tools/stdio");
  serveStdio(() => module.createMcpServer());
}

const argv = process.argv.slice(2);
if (lacksMcpServer(argv)) {
  process.stderr.write(
    `sessions mcp needs ${mcpServer}. Install it next to @agntn/sessions, or run: npx -y -p @agntn/sessions -p ${mcpServer} sessions mcp\n`,
  );
  process.exitCode = 1;
} else if (servesSource(argv)) {
  await serveSource();
} else {
  await (await import("./cli-run.ts")).runSessionsCli(argv);
}
