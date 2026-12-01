/** Every command but a bare `mcp` in a checkout: `runCli` over the bundled tool list. */

import { runCli } from "@agntn/tools/cli";
import { SessionsError } from "./core/errors.ts";
import { serverInfo } from "./server-info.ts";
import { sessionsTools } from "./tools.ts";

/**
 * The refusals the executors throw on purpose: a bad argument, a missing source or session.
 *
 * @param error - What a command threw.
 * @returns {boolean} Whether it prints as one line instead of a stack trace.
 */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof RangeError ||
    error instanceof SessionsError ||
    (error instanceof Error && error.constructor === Error)
  );
}

/** The optional peer behind `sessions mcp`. */
const mcpServer = "@modelcontextprotocol/server";

/**
 * Whether `sessions mcp` is about to start without its optional peer.
 *
 * @param argv - Arguments after the binary.
 * @returns {boolean} Whether the MCP server package is missing.
 */
function lacksMcpServer(argv: readonly string[]): boolean {
  if (argv.length !== 1 || argv[0] !== "mcp") return false;
  try {
    import.meta.resolve(mcpServer);
    return false;
  } catch {
    return true;
  }
}

/**
 * Runs one command line.
 *
 * @param argv - Arguments after the binary.
 */
export async function runSessionsCli(argv: readonly string[]): Promise<void> {
  if (lacksMcpServer(argv)) {
    process.stderr.write(
      `sessions mcp needs ${mcpServer}. Install it next to @agntn/sessions, or run: npx -y -p @agntn/sessions -p ${mcpServer} sessions mcp\n`,
    );
    process.exitCode = 1;
    return;
  }
  await runCli({ ...serverInfo, tools: sessionsTools, mcp: true, expected: isRefusal }, argv);
}
