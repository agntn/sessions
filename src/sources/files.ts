import { statSync } from "node:fs";
import type { SourceFile } from "../core/types.ts";

/**
 * The last path segment, cut at `/` or a backslash, since no harness puts either in a file name.
 * @param path - A session file path or bare file name.
 * @returns {string} The file name with its extension.
 */
export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/**
 * Stats session files without opening them; a file gone since the walk drops out.
 * @param paths - Session files from a directory walk.
 * @param sessionOf - The session a file holds, as `read()` names it.
 * @returns {SourceFile[]} The files, oldest write first.
 */
export function listedFiles(
  paths: readonly string[],
  sessionOf: (path: string) => string,
): SourceFile[] {
  const files = paths.flatMap((path) => {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats?.isFile()) return [];
    return [{ path, sessionId: sessionOf(path), size: stats.size, mtime: stats.mtimeMs }];
  });
  return files.toSorted((left, right) => left.mtime - right.mtime);
}
