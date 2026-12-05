import { assertDirectory, directoryPrefix, inDirectory } from "./core/cwd.ts";
import type {
  Message,
  Participant,
  SessionListFilter,
  SessionReadFilter,
  Source,
  SourceReadOptions,
  SourceSessionSummary,
  SessionTimeRange,
} from "./core/types.ts";
import { snippetLine } from "./tool-snippet.ts";

/** Session metadata shared by bounded library and agent reads. */
export interface ToolSessionSummary {
  readonly id: string;
  readonly source: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly messageCount: number;
  readonly snippet?: string;
  /** The first working directory the session records. */
  readonly cwd?: string;
  /** The agent the session belongs to, when the source records one. */
  readonly owner?: Readonly<Participant>;
  /** The native session title, when the source keeps one. */
  readonly title?: string;
}

/**
 * Rejects unbounded windows before opening a native store.
 * @param offset - Original zero-based position.
 * @param limit - Maximum retained records.
 * @param range - Inclusive epoch millisecond bounds, and a directory and owner for listings.
 */
function validateWindow(offset: number, limit: number, range?: SessionListFilter): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError("offset must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive safe integer");
  }
  validateRange(range ?? {});
  if (range) validateFilter(range);
}

/**
 * Refuses a directory or owner that can't select anything.
 * @param filter - Listing filter.
 */
function validateFilter(filter: Readonly<SessionListFilter>): void {
  if (filter.cwd !== undefined) assertDirectory(filter.cwd);
  if (filter.owner?.trim() === "") throw new RangeError("owner must not be blank");
}

/**
 * Checks bounds without excluding open-ended windows.
 * @param range - Inclusive epoch millisecond bounds.
 */
function validateRange(range: SessionTimeRange): void {
  for (const value of [range.since, range.until]) {
    if (value !== undefined && !Number.isFinite(new Date(value).getTime())) {
      throw new RangeError("time bounds must be valid epoch milliseconds");
    }
  }
  if ((range.since ?? -Infinity) > (range.until ?? Infinity)) {
    throw new RangeError("since must not be after until");
  }
}

function inTimeRange(timestamp: number, range?: SessionTimeRange): boolean {
  if (!range) return true;
  return (
    (range.since === undefined || timestamp >= range.since) &&
    (range.until === undefined || timestamp <= range.until)
  );
}

function hasBounds(range?: SessionTimeRange): boolean {
  return range?.since !== undefined || range?.until !== undefined;
}

function hasInferredTime(message: Readonly<Pick<Message, "timestampSource">>): boolean {
  return message.timestampSource === "file" || message.timestampSource === "session";
}

function messageInTimeRange(
  message: Readonly<Pick<Message, "timestamp" | "timestampSource">>,
  range?: SessionTimeRange,
): boolean {
  if (!hasBounds(range)) return true;
  if (hasInferredTime(message)) return false;
  return (
    Number.isFinite(new Date(message.timestamp).getTime()) && inTimeRange(message.timestamp, range)
  );
}

/** One bounded summary page and the complete source session count. */
export interface ToolSummaryWindow {
  readonly total: number;
  readonly sessions: readonly ToolSessionSummary[];
}

/** What a filter reads off a block. */
interface FilteredBlock {
  readonly type: string;
  readonly toolName?: string;
  readonly toolInput?: string;
  readonly toolCallId?: string;
  readonly isError?: boolean;
}

/** What a filter reads off a message. */
type FilteredMessage = Readonly<Pick<Message, "role" | "timestamp" | "timestampSource">> & {
  readonly blocks: readonly FilteredBlock[];
};

/** A kept message by its kept native block indices. */
interface KeptMessage {
  readonly indices: readonly number[];
}

/** A bounded read skips a message whose time is only inferred. */
const INFERRED = "inferred";

/** What a filter matched in the whole session. */
interface MatchTally {
  readonly messages: number;
  readonly blocks: number;
}

/** Keeps what a read asks for; sees every message, so results pair with distant calls. */
class ReadSelection {
  readonly #range: Readonly<SessionReadFilter> | undefined;
  readonly #filter: Readonly<SessionReadFilter>;
  readonly #byBlock: boolean;
  readonly #byTool: boolean;
  /** Ids of matched calls, whose results match too. */
  readonly #calls = new Set<string>();
  #messages = 0;
  #blocks = 0;

  /**
   * @param range - Time bounds plus roles, block types, errors and tools.
   * @throws {RangeError} When a list is empty or the substring is, which would select nothing.
   */
  constructor(range?: Readonly<SessionReadFilter>) {
    const filter = range ?? {};
    for (const name of ["roles", "blockTypes", "toolNames"] as const) {
      if (filter[name]?.length === 0) throw new RangeError(`${name} must not be empty`);
    }
    if (filter.toolInputContains === "")
      throw new RangeError("toolInputContains must not be empty");
    this.#range = range;
    this.#filter = filter;
    this.#byTool = filter.toolNames !== undefined || filter.toolInputContains !== undefined;
    this.#byBlock = this.#byTool || filter.blockTypes !== undefined || filter.errorsOnly === true;
  }

  /**
   * Judges the next message and counts a match.
   * @param message - Next message of the session.
   * @returns {KeptMessage | typeof INFERRED | undefined} What it keeps, a skip, or nothing.
   */
  take(message: FilteredMessage): KeptMessage | typeof INFERRED | undefined {
    const kept = this.#kept(message);
    if (!kept) return undefined;
    if (hasBounds(this.#range) && hasInferredTime(message)) return INFERRED;
    if (!messageInTimeRange(message, this.#range)) return undefined;
    this.#messages += 1;
    this.#blocks += kept.indices.length;
    return kept;
  }

  /**
   * What a window reports beyond its messages.
   * @param blockIndices - Native block indices of the messages the window kept.
   * @returns {Pick<ToolMessageWindow, "blockIndices" | "matches">} Fields a filter sets.
   */
  details(
    blockIndices: readonly (readonly number[])[],
  ): Pick<ToolMessageWindow, "blockIndices" | "matches"> {
    const filtered = this.#byBlock || this.#filter.roles !== undefined;
    return {
      ...(this.#byBlock ? { blockIndices } : {}),
      ...(filtered ? { matches: { messages: this.#messages, blocks: this.#blocks } } : {}),
    };
  }

  #kept(message: FilteredMessage): KeptMessage | undefined {
    const indices = message.blocks.flatMap((block, index) =>
      !this.#byBlock || this.#keeps(block) ? [index] : [],
    );
    if (this.#filter.roles && !this.#filter.roles.includes(message.role)) return undefined;
    return !this.#byBlock || indices.length ? { indices } : undefined;
  }

  #keeps(block: FilteredBlock): boolean {
    const tool = !this.#byTool || this.#pairs(block);
    const { blockTypes, errorsOnly } = this.#filter;
    if (blockTypes && !blockTypes.includes(block.type)) return false;
    return tool && (!errorsOnly || (block.type === "tool_result" && block.isError === true));
  }

  #pairs(block: FilteredBlock): boolean {
    const id = block.toolCallId;
    if (block.type === "tool_result") return !!id && this.#calls.has(id);
    if (block.type !== "tool_call" || !this.#callMatches(block)) return false;
    if (id) this.#calls.add(id);
    return true;
  }

  #callMatches(block: FilteredBlock): boolean {
    const { toolNames, toolInputContains } = this.#filter;
    if (toolNames && !toolNames.includes(block.toolName ?? "")) return false;
    return toolInputContains === undefined || (block.toolInput ?? "").includes(toolInputContains);
  }
}

/** One bounded message page and the complete count for the selected session. */
export interface ToolMessageWindow {
  readonly total: number;
  /** Matching messages, cut to matching blocks under a block filter. */
  readonly messages: readonly Message[];
  readonly indices: readonly number[];
  /** With a block filter: native indices of kept blocks. */
  readonly blockIndices?: readonly (readonly number[])[];
  /** With a filter: matches in the whole session. */
  readonly matches?: MatchTally;
  readonly nextMessage?: number;
  /** Messages from `offset` up to `nextMessage` or the end that the bounds skipped because their time is inferred. */
  readonly inferredExcluded: number;
}

interface SnippetMessage {
  readonly role: Message["role"];
  readonly blocks: readonly { readonly type: string; readonly text?: string }[];
  readonly author?: Readonly<Pick<Participant, "isBot">>;
}

function firstSnippet(message: Readonly<SnippetMessage>): string | undefined {
  for (const block of message.blocks) {
    if (block.type !== "text" || !block.text) continue;
    const snippet = snippetLine(block.text);
    if (snippet) return snippet;
  }
  return undefined;
}

interface SessionClockMessage {
  readonly timestamp: number;
  readonly sessionCreatedAt?: number;
  readonly sessionUpdatedAt?: number;
}

/** What a summary reads from each message of its session. */
interface SummaryMessage extends SnippetMessage, SessionClockMessage {
  readonly context?: Readonly<Record<string, string>>;
  readonly owner?: Readonly<Participant>;
}

function openedAt(message: SessionClockMessage): number {
  return message.sessionCreatedAt ?? message.timestamp;
}

function closedAt(message: SessionClockMessage): number {
  return message.sessionUpdatedAt ?? message.timestamp;
}

/** One session's summary while its messages stream past. First directory, owner and title win. */
class SummaryDraft {
  private readonly id: string;
  private readonly source: string;
  private createdAt: number;
  private updatedAt: number;
  private messageCount = 0;
  private userSnippet?: string;
  private fallbackSnippet?: string;
  private cwd?: string;
  private owner?: Readonly<Participant>;
  private title?: string;

  constructor(first: Readonly<Pick<Message, "source" | "sessionId">> & SessionClockMessage) {
    this.id = first.sessionId;
    this.source = first.source;
    this.createdAt = openedAt(first);
    this.updatedAt = closedAt(first);
  }

  add(message: SummaryMessage): void {
    this.createdAt = Math.min(this.createdAt, openedAt(message));
    this.updatedAt = Math.max(this.updatedAt, closedAt(message));
    this.messageCount += 1;
    this.label(message);
    if (this.userSnippet) return;
    const snippet = firstSnippet(message);
    if (!snippet) return;
    if (message.role === "user" && !message.author?.isBot) this.userSnippet = snippet;
    else this.fallbackSnippet ??= snippet;
  }

  private label(message: SummaryMessage): void {
    this.cwd ??= message.context?.cwd || undefined;
    this.title ??= message.context?.title || undefined;
    this.owner ??= message.owner;
  }

  finish(): ToolSessionSummary {
    return {
      id: this.id,
      source: this.source,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messageCount: this.messageCount,
      snippet: this.userSnippet ?? this.fallbackSnippet,
      ...(this.cwd ? { cwd: this.cwd } : {}),
      ...(this.owner ? { owner: this.owner } : {}),
      ...(this.title ? { title: this.title } : {}),
    };
  }
}

function projectedSummary(summary: Readonly<SourceSessionSummary>): ToolSessionSummary {
  return {
    id: summary.id,
    source: summary.source,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messageCount: summary.messageCount,
    snippet: summary.snippetText ? snippetLine(summary.snippetText) : undefined,
    ...(summary.cwd ? { cwd: summary.cwd } : {}),
  };
}

/**
 * Keeps the sessions a listing asked for, before any window is cut.
 *
 * @param summary - One finished summary.
 * @param filter - Last activity bounds, an optional directory and an optional owner id.
 * @returns {boolean} Whether the summary stays.
 */
function kept(summary: Readonly<ToolSessionSummary>, filter?: SessionListFilter): boolean {
  if (!inTimeRange(summary.updatedAt, filter)) return false;
  if (filter?.owner !== undefined && summary.owner?.platformId !== filter.owner) return false;
  if (filter?.cwd === undefined) return true;
  return summary.cwd !== undefined && inDirectory(summary.cwd, directoryPrefix(filter.cwd));
}

/**
 * The parts of a listing filter a source may answer before parsing.
 * @param filter - Listing filter.
 * @returns {SourceReadOptions} Activity bound and directory, each only when set.
 */
function listingOptions(filter?: SessionListFilter): SourceReadOptions {
  return {
    ...(filter?.since === undefined ? {} : { activeSince: filter.since }),
    ...(filter?.cwd === undefined ? {} : { cwd: filter.cwd }),
  };
}

/** Page and filters of a session listing. */
export interface ToolListOptions {
  readonly offset: number;
  readonly limit: number;
  readonly range?: SessionListFilter;
}

/** Page, time bounds and filters of one session read. */
export interface ToolReadOptions {
  readonly offset: number;
  readonly limit: number;
  readonly range?: SessionReadFilter;
}

/**
 * Lists bounded summaries while retaining at most one short text per session.
 *
 * @param source - Native harness source.
 * @param options - Session offset, page size and filters.
 * @returns {Promise<ToolSummaryWindow>} Bounded summaries and the total session count.
 * @throws {RangeError} When the window, the bounds or the directory can't select anything.
 */
export async function listSourceSessions(
  source: Readonly<Source>,
  options: ToolListOptions,
): Promise<ToolSummaryWindow> {
  const { offset, limit, range } = options;
  validateWindow(offset, limit, range);
  if (source.summaryWindow) {
    const projected = await source.summaryWindow(offset, limit, range);
    return { total: projected.total, sessions: projected.sessions.map(projectedSummary) };
  }

  const summaries = new Map<string, SummaryDraft>();
  for await (const message of source.read(listingOptions(range))) {
    let summary = summaries.get(message.sessionId);
    if (!summary) {
      summary = new SummaryDraft({ ...message, source: source.name });
      summaries.set(message.sessionId, summary);
    }
    summary.add(message);
  }

  const sessions = [...summaries.values()]
    .map((summary) => summary.finish())
    .filter((summary) => kept(summary, range))
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  return { total: sessions.length, sessions: sessions.slice(offset, offset + limit) };
}

/**
 * Reads one bounded message page without retaining unrelated session payloads.
 *
 * @param source - Native harness source.
 * @param sessionId - Exact native session identifier.
 * @param options - Message offset, page size, time bounds and filters.
 * @returns {Promise<ToolMessageWindow>} Bounded messages, the total message count, and how many inferred times the bounds skipped.
 */
export async function readSourceSession(
  source: Readonly<Source>,
  sessionId: string,
  options: ToolReadOptions,
): Promise<ToolMessageWindow> {
  const { offset, limit, range } = options;
  validateWindow(offset, limit, range);
  const selection = new ReadSelection(range);
  const messages: Message[] = [];
  const indices: number[] = [];
  const blockIndices: (readonly number[])[] = [];
  let nextMessage: number | undefined;
  let total = 0;
  let inferredExcluded = 0;
  for await (const message of source.read({ sessionId })) {
    if (message.sessionId !== sessionId) continue;
    const index = total++;
    const kept = selection.take(message);
    if (index < offset || kept === undefined || nextMessage !== undefined) continue;
    if (kept === INFERRED) inferredExcluded += 1;
    else if (messages.length < limit) {
      messages.push({ ...message, blocks: kept.indices.map((block) => message.blocks[block]!) });
      indices.push(index);
      blockIndices.push(kept.indices);
    } else nextMessage = index;
  }
  const window = { total, messages, indices, nextMessage, inferredExcluded };
  return { ...window, ...selection.details(blockIndices) };
}

/** Size, time bounds and filters of a tail read. */
export interface ToolTailOptions {
  readonly limit: number;
  readonly range?: SessionReadFilter;
}

/** A tail message's index and the inferred skips before it. */
interface TailMark {
  readonly index: number;
  readonly inferred: number;
  readonly blocks: readonly number[];
}

/**
 * Inferred skips inside the tail.
 * @param marks - The kept messages, oldest first.
 * @param inferred - Inferred times skipped in the whole session.
 * @returns {number} The skips inside the tail.
 */
function tailInferred(marks: readonly TailMark[], inferred: number): number {
  return inferred - (marks[0]?.inferred ?? 0);
}

/**
 * Reads the newest matching messages of one session in one pass.
 *
 * @param source - Native harness source.
 * @param sessionId - Exact native session identifier.
 * @param options - Matching messages to keep, optional inclusive bounds and filters.
 * @returns {Promise<ToolMessageWindow>} The newest matches, oldest first, under original indices.
 */
export async function readSourceSessionTail(
  source: Readonly<Source>,
  sessionId: string,
  options: Readonly<ToolTailOptions>,
): Promise<ToolMessageWindow> {
  return (await readTail(source, sessionId, options)).window;
}

/** A tail and the inferred skips before each of its messages. */
export interface ToolTail {
  readonly window: ToolMessageWindow;
  /** Inferred skips in the whole session before each tail message. */
  readonly inferredBefore: readonly number[];
}

/**
 * Reads a tail with the inferred skips before each message.
 *
 * @param source - Native harness source.
 * @param sessionId - Exact native session identifier.
 * @param options - Matching messages to keep, optional inclusive bounds and filters.
 * @returns {Promise<ToolTail>} The tail and its running inferred counts.
 */
export async function readTail(
  source: Readonly<Source>,
  sessionId: string,
  options: Readonly<ToolTailOptions>,
): Promise<ToolTail> {
  const { limit, range } = options;
  validateWindow(0, limit, range);
  const selection = new ReadSelection(range);
  const messages: Message[] = [];
  const marks: TailMark[] = [];
  let total = 0;
  let inferred = 0;
  for await (const message of source.read({ sessionId })) {
    if (message.sessionId !== sessionId) continue;
    const index = total++;
    const kept = selection.take(message);
    if (kept === INFERRED) inferred += 1;
    else if (kept) {
      messages.push({ ...message, blocks: kept.indices.map((block) => message.blocks[block]!) });
      marks.push({ index, inferred, blocks: kept.indices });
      if (marks.length > limit) {
        marks.shift();
        messages.shift();
      }
    }
  }
  const window = {
    total,
    messages,
    indices: marks.map((mark) => mark.index),
    inferredExcluded: tailInferred(marks, inferred),
    ...selection.details(marks.map((mark) => mark.blocks)),
  };
  return { window, inferredBefore: marks.map((mark) => mark.inferred) };
}
