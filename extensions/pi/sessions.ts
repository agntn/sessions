import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerPiTools } from "@agntn/tools/pi";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type * as LastSession from "../../src/last-session.ts";
import type * as SessionsTools from "../../src/tools.ts";

const sourceModuleUrl = new URL("../../src/tools.ts", import.meta.url);
const distributionModuleUrl = new URL("../../dist/tools.mjs", import.meta.url);
const inCheckout = existsSync(fileURLToPath(sourceModuleUrl));

/** The prompt section's tag, which Pi also uses as its key. */
const LAST_SESSION_SECTION = "last_session";

/**
 * Source in a checkout, since its `dist/` can be stale; the build in the package.
 *
 * @returns {Promise<typeof SessionsTools>} The tool definitions.
 */
function loadTools(): Promise<typeof SessionsTools> {
  return import(inCheckout ? sourceModuleUrl.href : distributionModuleUrl.href) as Promise<
    typeof SessionsTools
  >;
}

/**
 * The last session lookup, from the same layout as the tools.
 *
 * @returns {Promise<typeof LastSession>} The lookup and its prompt text.
 */
function loadLastSession(): Promise<typeof LastSession> {
  const url = inCheckout
    ? new URL("../../src/last-session.ts", import.meta.url)
    : new URL("../../dist/index.mjs", import.meta.url);
  return import(url.href) as Promise<typeof LastSession>;
}

type Args = Readonly<Record<string, unknown>>;

/**
 * The harnesses a listing asked for, as the call line names them.
 *
 * @param args - Raw arguments from the model.
 * @returns {string} One source, the joined list or `all`.
 */
function harnessLabel(args: Args): string {
  const { source, sources } = args;
  if (typeof source === "string") return source;
  return Array.isArray(sources) ? sources.map(String).join(", ") : "all";
}

/**
 * The section for a directory's previous session, or nothing when it never had one.
 *
 * @param cwd - Where Pi runs.
 * @param exclude - The current session, which would always be the newest.
 * @returns {Promise<string | undefined>} Prompt text, never a throw.
 */
async function lastSessionSection(cwd: string, exclude: string): Promise<string | undefined> {
  try {
    const { lastSession, lastSessionPrompt } = await loadLastSession();
    const session = await lastSession(cwd, { exclude });
    return session && lastSessionPrompt(session, cwd);
  } catch {
    return undefined;
  }
}

/**
 * Register the session tools, plus the directory's previous session in the system prompt.
 *
 * @param pi - The Pi extension API.
 */
export default async function sessionsExtension(pi: ExtensionAPI): Promise<void> {
  const { sessionsTools } = await loadTools();
  registerPiTools(pi, sessionsTools, {
    Text,
    renderers: {
      sessions_list: { describeCall: harnessLabel },
      sessions_read: {
        describeCall: (args) => `${harnessLabel(args)}:${String(args["sessionId"])}`,
      },
    },
  });
  /** One lookup per session, started before the first prompt. */
  let pending: Promise<string | undefined> | undefined;
  pi.on("session_start", (_event, ctx) => {
    pending = lastSessionSection(ctx.cwd, ctx.sessionManager.getSessionId());
  });
  /** A section, not a new prompt: Pi patches only what changed and the cache stays warm. */
  pi.on("before_agent_start", async (event, ctx) => {
    pending ??= lastSessionSection(ctx.cwd, ctx.sessionManager.getSessionId());
    const section = await pending;
    const sections = event.systemPromptOptions?.sections;
    if (sections === undefined) {
      if (section === undefined) return undefined;
      const tagged = `<${LAST_SESSION_SECTION}>\n${section}\n</${LAST_SESSION_SECTION}>`;
      return { systemPrompt: `${event.systemPrompt}\n\n${tagged}` };
    }
    if (section === undefined) delete sections[LAST_SESSION_SECTION];
    else sections[LAST_SESSION_SECTION] = section;
    return undefined;
  });
}
