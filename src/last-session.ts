/** The newest session file that ran in a directory, found by file time instead of a full scan. */

import { assertDirectory, directoryPrefix, inDirectory } from "./core/cwd.ts";
import { quoted } from "./core/text.ts";
import type { Source, SourceFile } from "./core/types.ts";
import { createSource, sources } from "./sources/index.ts";

/** Where and when a directory last had a session. */
export interface LastSession {
  readonly source: string;
  readonly sessionId: string;
  /** Epoch milliseconds of the file's last write. */
  readonly updatedAt: number;
  readonly cwd: string;
}

/** How {@link lastSession} looks. */
export interface LastSessionOptions {
  /** The session asking, so it doesn't find itself. */
  readonly exclude?: string;
  /** Harnesses to look in. Defaults to every one that keeps a file per session. */
  readonly sources?: readonly string[];
}

/** A file and the adapter that reads its directory. */
interface Candidate {
  readonly file: SourceFile;
  readonly source: Source;
}

/**
 * Adapters that can name a file's directory, for the harnesses asked about.
 * @param names - Harness names, or undefined for all.
 * @returns {Source[]} The available ones with `files()` and `directory()`.
 */
function fileSources(names: readonly string[] | undefined): Source[] {
  return (names ?? sources())
    .map((name) => createSource(name))
    .filter((source) => source.files && source.directory && source.available());
}

/**
 * Runs a source call; an unreadable source, even one throwing synchronously, gives nothing.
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
 * Every session file of these harnesses, newest write first.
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
 * The newest session that ran in `cwd` or below, judged by file time and each file's first records.
 * Harnesses with one shared database keep no file per session, so they aren't looked at.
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
  for (const { file, source } of await newestFirst(fileSources(options.sources))) {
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
  return undefined;
}

/** Latest messages the hint reads, fewer than the tool's default window. */
const CATCH_UP_LIMIT = 20;

/**
 * Quotes file text for the prompt; angle brackets escape too, so it can't close the section tag.
 * @param value - A harness name, session id or directory.
 * @returns {string} A one-line JSON string literal.
 */
function promptText(value: string): string {
  return quoted(value)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll(">", String.raw`\u003e`);
}

/**
 * A prompt section with a ready read call, quoted, since its id and directory come from the file.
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
