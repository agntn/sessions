#!/usr/bin/env node

/** Sessions CLI: a command per tool and the MCP server, all from the same definitions. */

import { existsSync } from "node:fs";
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

/**
 * A checkout installed without devDependencies has no MCP server peer, and `runCli` names it.
 *
 * @param error - What importing the server threw.
 * @returns {boolean} Whether the peer itself was missing.
 */
function lacksMcpServer(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ERR_MODULE_NOT_FOUND" &&
    error.message.includes("'@modelcontextprotocol/server'")
  );
}

/**
 * Serves `src/mcp.ts` over stdio, to 2025 and 2026 clients alike.
 *
 * @returns {Promise<boolean>} Whether it started, which it can't without the MCP peer.
 */
async function serveSource(): Promise<boolean> {
  try {
    const module: unknown = await import(sourceMcp.href);
    if (!isMcpModule(module)) throw new TypeError(`${sourceMcpPath} has no createMcpServer`);
    const { serveStdio } = await import("@agntn/tools/stdio");
    serveStdio(() => module.createMcpServer());
    return true;
  } catch (error) {
    if (lacksMcpServer(error)) return false;
    throw error;
  }
}

const argv = process.argv.slice(2);
if (!servesSource(argv) || !(await serveSource())) {
  await (await import("./cli-run.ts")).runSessionsCli(argv);
}
