import type { Source } from "../core/types.ts";
import type { SessionReader } from "../core/session.ts";
import { createSessionReader } from "../core/session.ts";
import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SourceData } from "../core/errors.ts";
import { SourcePathError, UnknownSourceError } from "../core/errors.ts";
import { AntigravitySource } from "./antigravity.ts";
import { ClaudeSource } from "./claude.ts";
import { CodexSource } from "./codex.ts";
import { DshSource } from "./dsh.ts";
import { GeminiSource } from "./gemini.ts";
import { GrokSource } from "./grok.ts";
import { HermesSource } from "./hermes.ts";
import { MastraSource } from "./mastra.ts";
import { OmpSource } from "./omp.ts";
import { OpenBotSource } from "./openbot.ts";
import { OpenClawSource } from "./openclaw.ts";
import { OpenCodeSource } from "./opencode.ts";
import { PiSource } from "./pi.ts";
import { VibeSource } from "./vibe.ts";
import { mergedSource } from "./merged.ts";
/**
 * Optional native data locations for a harness reader. `paths` reads every entry and wins over
 * `path`: a directory each for file sources, a database file each for database sources.
 */
export interface SourceOptions {
  readonly path?: string;
  readonly paths?: string[];
}

type SourceOptionsInput = Readonly<Omit<SourceOptions, "paths">> & {
  readonly paths?: readonly string[];
};

type AdapterFactory = (options?: SourceOptionsInput) => Source;

const adapters: Record<string, AdapterFactory> = {
  antigravity: (options) => new AntigravitySource(options?.path),
  claude: (options) => new ClaudeSource(options?.path),
  codex: (options) => new CodexSource(options?.paths?.length ? options.paths : options?.path),
  dsh: (options) => new DshSource(options?.path),
  gemini: (options) => new GeminiSource(options?.path),
  grok: (options) => new GrokSource(options?.path),
  hermes: (options) => new HermesSource(options?.path),
  mastra: (options) => new MastraSource(options?.path),
  omp: (options) => new OmpSource(options?.path),
  openbot: (options) => new OpenBotSource(options?.path),
  openclaw: (options) =>
    new OpenClawSource(
      options?.paths?.length ? options.paths : options?.path ? [options.path] : undefined,
    ),
  opencode: (options) => new OpenCodeSource(options?.path),
  pi: (options) => new PiSource(options?.path),
  vibe: (options) => new VibeSource(options?.path),
};

/** Sources whose path is one database file; the rest read a directory of session files. */
const databaseSources = new Set(["hermes", "mastra", "openbot", "opencode"]);

function overridePaths(options?: SourceOptionsInput): readonly (string | undefined)[] {
  return options?.paths?.length ? options.paths : [options?.path];
}

/** Sources whose walk descends every subdirectory; the rest stop at a fixed depth. */
const recursiveSources = new Set(["claude", "codex", "omp", "pi"]);

/**
 * Drops repeats and, for sources that walk their directories recursively, any entry inside another
 * one, which that walk already covers. Without it a session under both would be read twice.
 *
 * @param name - Registered harness source name.
 * @param paths - Caller's paths, in order.
 * @returns {string[]} The paths to read, first occurrence kept.
 */
function distinctPaths(name: string, paths: readonly string[]): string[] {
  const resolved = paths.map((path) => ({ path, full: realPath(path) }));
  const unique = resolved.filter(
    (entry, index) => resolved.findIndex((other) => other.full === entry.full) === index,
  );
  if (!recursiveSources.has(name)) return unique.map((entry) => entry.path);
  return unique
    .filter((entry) => !unique.some((other) => inside(entry.full, other.full)))
    .map((entry) => entry.path);
}

/**
 * The path with every symlink followed, since a walk skips linked directories below its root.
 * @param path - Caller's path.
 * @returns {string} Its real location, or the resolved text when it doesn't exist yet.
 */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Whether one resolved path sits below another.
 * @param path - Candidate inner path.
 * @param directory - Candidate outer directory.
 * @returns {boolean} Whether `path` is strictly inside `directory`.
 */
function inside(path: string, directory: string): boolean {
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  return path !== directory && path.startsWith(prefix);
}

/** Adapters that walk a list of directories themselves, so their files sort as one archive. */
const multiDirectorySources = new Set(["codex", "openclaw"]);

/**
 * Codex and OpenClaw walk every directory themselves; any other adapter gets one per location.
 *
 * @param name - Registered harness source name.
 * @param factory - Its adapter factory.
 * @param options - Optional native data location overrides.
 * @returns {Source} One adapter, or a merged one for several locations.
 */
function sourceFor(name: string, factory: AdapterFactory, options?: SourceOptionsInput): Source {
  const paths = options?.paths?.length ? distinctPaths(name, options.paths) : undefined;
  if (!paths) return factory(options);
  if (multiDirectorySources.has(name)) return factory({ paths });
  if (paths.length === 1) return factory({ path: paths[0] });
  return mergedSource(paths.map((path) => factory({ path })));
}

function holds(path: string, expected: SourceData): boolean {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) return true;
    return expected === "directory" ? stats.isDirectory() : stats.isFile();
  } catch {
    return true;
  }
}

/**
 * Refuses an existing override of the wrong kind; a missing or unreadable one stays with `available()`.
 *
 * @param name - Registered harness source name.
 * @param options - Optional native data location overrides.
 * @throws {SourcePathError} When an existing override is the wrong kind of entry.
 */
function assertPathKind(name: string, options?: SourceOptionsInput): void {
  const expected: SourceData = databaseSources.has(name) ? "database file" : "directory";
  for (const path of overridePaths(options)) {
    if (path && !holds(path, expected)) throw new SourcePathError(name, path, expected);
  }
}

/**
 * Creates a session reader for a supported harness.
 *
 * @param name - Registered harness source name.
 * @param options - Optional native data location overrides.
 * @returns {SessionReader} A session-oriented reader for the harness.
 */
export function create(name: string, options?: SourceOptionsInput): SessionReader {
  return createSessionReader(createSource(name, options));
}

/**
 * Creates a native parser for streaming or bounded library reads.
 *
 * @param name - Registered harness source name.
 * @param options - Optional native data location overrides.
 * @returns {Source} The native harness parser.
 */
export function createSource(name: string, options?: SourceOptionsInput): Source {
  if (!Object.hasOwn(adapters, name)) throw new UnknownSourceError(name);
  const factory = adapters[name];
  if (!factory) throw new UnknownSourceError(name);
  assertPathKind(name, options);
  return sourceFor(name, factory, options);
}

/**
 * Lists supported harness source names.
 *
 * @returns {string[]} Registered source names.
 */
export function sources(): string[] {
  return Object.keys(adapters);
}

/**
 * Creates readers for all supported harnesses at their default locations.
 *
 * @returns {SessionReader[]} Readers in registry order.
 */
export function allSources(): SessionReader[] {
  return Object.values(adapters).map((factory) => createSessionReader(factory()));
}

/**
 * Returns whether a harness source is supported.
 *
 * @param name - Candidate source name.
 * @returns {boolean} Whether the source is registered.
 */
export function has(name: string): boolean {
  return Object.hasOwn(adapters, name);
}
