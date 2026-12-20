/** Find the last session without replaying the archive. */

import { assertDirectory, directoryPrefix, inDirectory } from "./core/cwd.ts";
import { quoted } from "./core/text.ts";
import type { LastSession, Source, SourceFile } from "./core/types.ts";
import { createSource, sources } from "./sources/index.ts";

/** How {@link lastSession} looks. */
export interface LastSessionOptions {
  /** The session asking, so it doesn't find itself. */
  readonly exclude?: string;
  /** Harnesses to check. Defaults to all available sources. */
  readonly sources?: readonly string[];
}

/** A file and the adapter that reads its directory. */
interface Candidate {
  readonly file: SourceFile;
  readonly source: Source;
}

/**
 * An unreadable source shouldn't hide the rest.
 * @param call - The call.
 * @returns {Promise<T | undefined>} Its result.
 */
async function settle<T>(call: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await call();
  } catch {
    return undefined;
  }
}

/**
 * The best native match sets a cutoff for file reads.
 * @param matches - One result per native lookup.
 * @returns {LastSession | undefined} Newest match.
 */
function latest(matches: readonly (LastSession | undefined)[]): LastSession | undefined {
  let newest: LastSession | undefined;
  for (const match of matches) {
    if (match && (!newest || match.updatedAt > newest.updatedAt)) newest = match;
  }
  return newest;
}

/**
 * Newest writes first, across all file sources.
 * @param adapters - Sources with `files()`.
 * @returns {Promise<Candidate[]>} The files, each with its source.
 */
async function newestFirst(adapters: readonly Readonly<Source>[]): Promise<Candidate[]> {
  const lists = await Promise.all(
    adapters.map(async (source) => {
      const files = (await settle(() => source.files?.())) ?? [];
      return files.map((file) => ({ file, source }));
    }),
  );
  return lists.flat().toSorted((left, right) => right.file.mtime - left.file.mtime);
}

/**
 * The newest session in `cwd` or below, across harnesses.
 * @param cwd - Absolute directory.
 * @param options - Session to skip and harnesses to look in.
 * @returns {Promise<LastSession | undefined>} The session, or nothing when none ran there.
 * @throws {RangeError} When `cwd` isn't absolute.
 */
export async function lastSession(
  cwd: string,
  options: Readonly<LastSessionOptions> = {},
): Promise<LastSession | undefined> {
  assertDirectory(cwd);
  const prefix = directoryPrefix(cwd);
  const adapters = (options.sources ?? sources())
    .map((name) => createSource(name))
    .filter((source) => source.available());
  const [files, matches] = await Promise.all([
    newestFirst(adapters.filter((source) => source.files && source.directory !== undefined)),
    Promise.all(
      adapters
        .filter((source) => source.lastSession !== undefined)
        .map((source) => settle(() => source.lastSession?.(cwd, options.exclude))),
    ),
  ]);
  const newest = latest(matches);
  for (const { file, source } of files) {
    if (newest && file.mtime < newest.updatedAt) break;
    if (file.sessionId === options.exclude) continue;
    const directory = await settle(() => source.directory?.(file.path));
    if (directory !== undefined && inDirectory(directory, prefix)) {
      return {
        source: source.name,
        sessionId: file.sessionId,
        updatedAt: file.mtime,
        cwd: directory,
      };
    }
  }
  return newest;
}

/** Latest messages the hint reads, fewer than the tool's default window. */
const CATCH_UP_LIMIT = 20;

/**
 * Escape angle brackets too, or a name could close the section.
 * @param value - A harness name, session id or directory.
 * @returns {string} A one-line JSON string literal.
 */
function promptText(value: string): string {
  return quoted(value)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll(">", String.raw`\u003e`);
}

/**
 * A prompt section with a ready read call.
 * @param session - What {@link lastSession} found.
 * @param cwd - The directory the agent runs in now.
 * @returns {string} Lines for the system prompt.
 */
export function lastSessionPrompt(session: Readonly<LastSession>, cwd: string): string {
  const lines = [`Last active: ${new Date(session.updatedAt).toISOString()}`];
  if (directoryPrefix(session.cwd) !== directoryPrefix(cwd)) {
    lines.push(`Directory: ${promptText(session.cwd)}`);
  }
  const source = promptText(session.source);
  const sessionId = promptText(session.sessionId);
  lines.push(
    `Read its latest turns: sessions_read({ source: ${source}, sessionId: ${sessionId}, fromEnd: true, limit: ${CATCH_UP_LIMIT} })`,
  );
  return lines.join("\n");
}
