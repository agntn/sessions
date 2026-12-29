import { existsSync } from "node:fs";
import type * as LastSession from "../../src/last-session.ts";

interface SessionContext {
  readonly cwd: string;
  readonly sessionManager: { readonly getSessionId: () => string };
}

/**
 * A missing or unreadable history shouldn't cost the first turn.
 *
 * @param cwd - Directory to search.
 * @param exclude - The current session would otherwise win.
 * @returns {Promise<string | undefined>} A read hint, if there's a previous session.
 */
async function lookup(cwd: string, exclude: string): Promise<string | undefined> {
  try {
    // The tarball has no src/, and a checkout can have yesterday's dist/.
    const entry = existsSync(new URL("../../src/last-session.ts", import.meta.url))
      ? import("../../src/last-session.ts")
      : import("@agntn/sessions");
    const { lastSession, lastSessionPrompt } = await (entry as Promise<typeof LastSession>);
    const session = await lastSession(cwd, { exclude });
    return session && lastSessionPrompt(session, cwd);
  } catch {
    return undefined;
  }
}

/**
 * Keep the hint steady across turns, even if another conversation starts next door.
 *
 * @returns {Function} A section builder scoped to one extension instance.
 */
export function lastSessionSection() {
  let pending: { cwd: string; id: string; text: Promise<string | undefined> } | undefined;
  return ({ cwd, sessionManager }: SessionContext) => {
    const id = sessionManager.getSessionId();
    if (pending?.id !== id || pending.cwd !== cwd) {
      pending = { cwd, id, text: lookup(cwd, id) };
    }
    return pending.text;
  };
}
