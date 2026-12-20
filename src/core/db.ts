import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { directoryPrefix, inDirectory } from "./cwd.ts";
import type { LastSession } from "./types.ts";

/**
 * Opens a local SQLite database read-only and loads `node:sqlite` on first read.
 *
 * @param path - Local database path.
 * @returns {Promise<DatabaseSync>} The open database. We only look.
 */
export async function openDatabase(path: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(resolve(path), { readOnly: true });
}

/** Native rows ordered by activity, newest first. */
interface SessionQuery {
  readonly source: string;
  readonly cwd: string;
  readonly exclude: string | undefined;
  readonly sql: string;
  readonly readable?: (id: string) => boolean;
}

function recorded(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= 8_640_000_000_000_000;
}

/**
 * Stop at the first match, not the first row.
 * @param db - Open archive.
 * @param query - Native projection and directory filter.
 * @returns {LastSession | undefined} Newest match.
 */
export function latestRow(
  db: Readonly<DatabaseSync>,
  query: SessionQuery,
): LastSession | undefined {
  const prefix = directoryPrefix(query.cwd);
  for (const { id, cwd, updatedAt } of db.prepare(query.sql).iterate()) {
    if (!recorded(id) || id === query.exclude) continue;
    if (!recorded(cwd) || !inDirectory(cwd, prefix)) continue;
    if (!validTime(updatedAt) || query.readable?.(id) === false) continue;
    return { source: query.source, sessionId: id, cwd, updatedAt };
  }
  return undefined;
}
