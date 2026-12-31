/**
 * Tool executors behind the definitions in `tools.ts`, which every host shares.
 *
 * Each executor returns the text a caller reads plus the structured details the
 * agent harnesses attach to the call. An MCP client sees only the text, so every
 * fact needed for a follow-up call has to be in it.
 *
 * Every host uses the same bounded source projections. The public `list()`
 * API remains the path that returns complete archives to library consumers.
 */

import { createHash } from "node:crypto";
import { causeText } from "@agntn/tools";
import { assertDirectory } from "./core/cwd.ts";
import type {
  Message,
  Model,
  Participant,
  SessionListFilter,
  SessionReadFilter,
  SessionTimeRange,
  Source,
} from "./core/types.ts";
import { quoted } from "./core/text.ts";
import {
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_OUTPUT_CHARS,
  DEFAULT_SESSION_LIMIT,
  MAX_KNOWN_TOOL_RESULTS,
  MAX_MESSAGE_LIMIT,
  MAX_OUTPUT_CHARS,
  MAX_SESSION_LIMIT,
  MAX_FILTER_VALUES,
  MAX_SOURCES,
  MIN_OUTPUT_CHARS,
} from "./limits.ts";
import { allSources } from "./index.ts";
import type { SourceOptions } from "./index.ts";
import { readClaudeSkillListing, type ClaudeSkillListing } from "./sources/claude.ts";
import { createSource } from "./sources/index.ts";
import {
  listSourceSessions,
  readSourceSession,
  readTail,
  type ToolMessageWindow,
  type ToolSessionSummary,
} from "./tool-reader.ts";

/** One text block plus the details a harness renders next to it. */
export interface ToolResult<TDetails> {
  content: Array<{ type: "text"; text: string }>;
  details: TDetails;
}

export async function readSkills(
  params: Readonly<{
    sessionId: string;
    path?: string;
    listing?: number;
    offset?: number;
    maxChars?: number;
  }>,
): Promise<ToolResult<ClaudeSkillListing | { status: "unknown" }>> {
  const maxChars = readMaxChars(params.maxChars);
  const page = await readClaudeSkillListing(params.sessionId, params);
  let details = page ?? ({ status: "unknown" } as const);
  let text = JSON.stringify(details);
  if (page && text.length > maxChars) {
    details = fitSkillPage(page, maxChars);
    text = JSON.stringify(details);
  }
  return { content: [{ type: "text", text }], details };
}

function fitSkillPage(page: ClaudeSkillListing, maxChars: number): ClaudeSkillListing {
  let low = 0;
  let high = page.content.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const slice = skillPrefix(page, mid);
    if (JSON.stringify(slice).length <= maxChars) low = mid;
    else high = mid;
  }
  return skillPrefix(page, low);
}

function skillPrefix(page: ClaudeSkillListing, length: number): ClaudeSkillListing {
  const end = splitsSurrogatePair(page.content, length) ? length - 1 : length;
  return {
    ...page,
    content: page.content.slice(0, end),
    status: "truncated",
    next: { listing: page.listing, offset: page.offset + end },
  };
}

/** Session metadata without the message bodies. */
export type SessionSummary = ToolSessionSummary;

/** Supported harnesses and whether their native data is readable locally. */
export interface SourcesDetails {
  sources: Array<{ name: string; available: boolean }>;
}

/** The listed session window and the size of the archive it came from. */
export interface ListDetails {
  source: string;
  sources: string[];
  since?: string;
  until?: string;
  cwd?: string;
  owner?: string;
  offset: number;
  total: number;
  sessions: SessionSummary[];
  /** Sources that couldn't be read, so their sessions are missing here. */
  failed?: readonly FailedSource[];
}

/** A source left out of a listing, with the reason its reader gave. */
export interface FailedSource {
  readonly source: string;
  readonly error: string;
}

/** Exact position within a normalized session read. */
export interface ReadPosition {
  readonly message: number;
  readonly block: number;
  readonly character: number;
}

/** The rendered message window and how much of it survived the output budget. */
export interface ReadDetails {
  since?: string;
  until?: string;
  source: string;
  sessionId: string;
  offset: number;
  limit: number;
  totalMessages: number;
  returnedMessages: number;
  outputTruncated: boolean;
  nextPosition?: ReadPosition;
  /** Set when the window is the session's tail. */
  fromEnd?: true;
  /** Older tail messages left out to fit maxChars, as the read that gets them. */
  dropped?: { offset: number; limit: number };
  /** With time bounds: messages the read skipped because their time is inferred from the session or file. */
  inferredExcluded?: number;
  /** With filters: matches in the whole session. */
  matchedMessages?: number;
  matchedBlocks?: number;
  /** Matches listed without content. */
  countOnly?: true;
}

/** What a read keeps beyond its time bounds. */
export interface ReadFilters {
  roles?: Message["role"][];
  blockTypes?: string[];
  errorsOnly?: boolean;
  toolNames?: string[];
  toolInputContains?: string;
}

/** Native data location overrides accepted by both reading tools. */
export interface SourceParams {
  source: string;
  path?: string;
  paths?: string[];
}

export interface ListParams {
  source?: string;
  sources?: string[];
  path?: string;
  paths?: string[];
  since?: string;
  until?: string;
  lastHours?: number;
  cwd?: string;
  owner?: string;
  offset?: number;
  limit?: number;
}

export interface ReadParams extends SourceParams, ReadFilters {
  knownToolResults?: string[];
  countOnly?: boolean;
  since?: string;
  until?: string;
  offset?: number;
  limit?: number;
  sessionId: string;
  maxChars?: number;
  position?: ReadPosition;
  fromEnd?: boolean;
}

interface SourceParamsInput {
  readonly source: string;
  readonly path?: string;
  readonly paths?: readonly string[];
}

interface ListParamsInput {
  readonly source?: string;
  readonly sources?: readonly string[];
  readonly path?: string;
  readonly paths?: readonly string[];
  readonly since?: string;
  readonly until?: string;
  readonly lastHours?: number;
  readonly cwd?: string;
  readonly owner?: string;
  readonly offset?: number;
  readonly limit?: number;
}

interface ReadFiltersInput {
  readonly roles?: readonly Message["role"][];
  readonly blockTypes?: readonly string[];
  readonly errorsOnly?: boolean;
  readonly toolNames?: readonly string[];
  readonly toolInputContains?: string;
}

interface ReadParamsInput extends SourceParamsInput, ReadFiltersInput {
  readonly knownToolResults?: readonly string[];
  readonly countOnly?: boolean;
  readonly since?: string;
  readonly until?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly sessionId: string;
  readonly maxChars?: number;
  readonly position?: Readonly<ReadPosition>;
  readonly fromEnd?: boolean;
}

interface RenderableBlock {
  readonly renderedParts?: readonly string[];
  readonly type: string;
  readonly text?: string;
  readonly toolName?: string;
  readonly toolInput?: string;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly stopReason?: string;
}

interface RenderableMessage {
  /** Trails the header, like a count view's block list. */
  readonly note?: string;
  readonly timestamp: number;
  readonly timestampSource?: Message["timestampSource"];
  readonly date: string;
  readonly role: "user" | "assistant" | "tool";
  readonly blocks: readonly RenderableBlock[];
  readonly author?: Readonly<Pick<Participant, "platform" | "name">>;
  readonly model?: Readonly<Model>;
}

interface PagingInput {
  readonly offset?: number;
  readonly limit?: number;
}

export {
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_OUTPUT_CHARS,
  DEFAULT_SESSION_LIMIT,
  MAX_MESSAGE_LIMIT,
  MAX_OUTPUT_CHARS,
  MAX_SESSION_LIMIT,
  MIN_OUTPUT_CHARS,
} from "./limits.ts";
const MAX_DATE_STAMP_CHARS = 64;
const MAX_AUTHOR_CHARS = 64;

function optionsFrom(params: SourceParamsInput): SourceOptions | undefined {
  const path = params.path?.trim();
  const paths = params.paths?.map((item) => item.trim()).filter(Boolean);
  if (!path && !paths?.length) return undefined;
  return { path: path || undefined, paths: paths?.length ? paths : undefined };
}

/**
 * A harness timestamp is only a number, so a corrupt archive can carry one
 * outside the Date range and make toISOString throw for a whole listing.
 *
 * @param value - Candidate epoch timestamp.
 * @param fallback - Text returned for an invalid timestamp.
 * @returns {string} An ISO timestamp or the fallback.
 */
function isoStamp(value: number, fallback: string): string {
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) return date.toISOString();
  return fallback.length <= MAX_DATE_STAMP_CHARS ? fallback : "unknown";
}

/**
 * A directory as one row cell, quoted when a tab or newline would shift the columns.
 *
 * @param cwd - The session's working directory, if its source keeps one.
 * @returns {string} The path, quoted when it hides characters, or `no cwd`.
 */
function directoryCell(cwd: string | undefined): string {
  if (cwd === undefined) return "no cwd";
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cwd) ? quoted(cwd) : cwd;
}

/**
 * Names the speaker a channel recorded, capped so the header always fits. CLI authors add nothing.
 *
 * @param message - Message whose header is being built.
 * @returns {string} A leading space and the name, or nothing.
 */
function authorLabel(message: RenderableMessage): string {
  const author = message.author;
  if (!author?.name || author.platform === "cli") return "";
  return ` ${headerValue(author.name)}`;
}

/**
 * Spells an assistant model for its header, capped like an author name.
 *
 * @param message - Message whose header is being built.
 * @returns {string} `model=<id>`, a provider after it when recorded, or nothing.
 */
function modelLabel(message: RenderableMessage): string {
  if (message.role !== "assistant" || !message.model) return "";
  const { id, provider } = message.model;
  const model = `model=${headerValue(id)}`;
  return provider === undefined ? model : `${model} provider=${headerValue(provider)}`;
}

/**
 * One header value, cut at 64 characters and quoted when it hides spaces or controls.
 *
 * @param value - Native text.
 * @returns {string} The value as it goes in a header.
 */
function headerValue(value: string): string {
  let end = Math.min(value.length, MAX_AUTHOR_CHARS);
  if (splitsSurrogatePair(value, end)) end -= 1;
  const shown = end < value.length ? `${value.slice(0, end)}…` : value;
  return /[\s"\p{Cc}\p{Cf}]/u.test(shown) ? quoted(shown) : shown;
}

/**
 * Who owns the session and what it's called, for sources that record either. Others add nothing.
 * The id is never cut, since it goes back as the `owner` filter.
 *
 * @param session - Listed session.
 * @returns {string} A leading tab and the labels, or nothing.
 */
function ownerCell(session: Readonly<SessionSummary>): string {
  const { owner, title } = session;
  const id = owner?.platformId;
  const labels = [
    id === undefined || owner === undefined
      ? undefined
      : `owner=${/[\s"()\p{Cc}\p{Cf}]/u.test(id) ? quoted(id) : id} (${headerValue(owner.name)})`,
    title === undefined || title === owner?.name ? undefined : `title=${headerValue(title)}`,
  ].filter((label) => label !== undefined);
  return labels.length ? `\t${labels.join(" ")}` : "";
}

function formatSummary(session: Readonly<SessionSummary>): string {
  const row = `${session.id}\t${session.messageCount} messages\t${isoStamp(session.updatedAt, "unknown")}\t${directoryCell(session.cwd)}${ownerCell(session)}`;
  return session.snippet ? `${row}\t${session.snippet}` : row;
}

/** A shown window: where it starts, what fit, and the total. */
interface ShownWindow {
  readonly offset: number;
  readonly shown: number;
  readonly total: number;
}

/**
 * Describes the returned window because tool details never reach the model.
 *
 * @param unit - Kind of item shown.
 * @param window - Start, rendered count and total.
 * @returns {string} A paging notice, or an empty string for the complete archive.
 */
function windowNotice(unit: "message" | "session", window: ShownWindow): string {
  const { offset, shown, total } = window;
  if (!shown) return `[The ${unit} at offset ${offset} exceeds the output budget and was cut.]`;
  const end = offset + shown;
  if (offset === 0 && end >= total) return "";
  if (end >= total) return `[Showing ${unit}s ${offset + 1}-${end} of ${total}.]`;
  return `[Showing ${unit}s ${offset + 1}-${end} of ${total}. Use offset=${end} to continue.]`;
}

function toolResultStatus(block: RenderableBlock): string {
  return block.isError === undefined ? "" : ` isError=${block.isError}`;
}

function body(text: string | undefined): string {
  return text ? ` ${text}` : "";
}

function stopParts(block: RenderableBlock): readonly string[] {
  return [`[stop${body(block.stopReason)}]`, body(block.text)];
}

function blockParts(block: RenderableBlock): readonly string[] {
  const callId = body(block.toolCallId);
  if (block.type === "tool_call") {
    return [`[tool_call ${block.toolName || "unknown"}${callId}]`, body(block.toolInput)];
  }
  if (block.type === "tool_result") {
    return [`[tool_result${callId}${toolResultStatus(block)}]`, body(block.text)];
  }
  if (block.type === "stop") return stopParts(block);

  const label = block.type === "text" ? "" : `[${block.type}] `;
  return block.text ? [label, block.text] : [`[${block.type}]`];
}

function blockLength(block: RenderableBlock): number {
  return (block.renderedParts ?? blockParts(block)).reduce(
    (length, part) => length + part.length,
    0,
  );
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  return (
    /[\uD800-\uDBFF]/u.test(text.slice(offset - 1, offset)) &&
    /[\uDC00-\uDFFF]/u.test(text.slice(offset, offset + 1))
  );
}

class RenderBuffer {
  readonly #parts: string[] = [];
  #remaining: number;
  returned = 0;
  /** The last model a header named, so only a switch repeats it. */
  #model = "";

  constructor(remaining: number) {
    this.#remaining = remaining;
  }

  append(text: string): boolean {
    if (text.length > this.#remaining) return false;
    this.#parts.push(text);
    this.#remaining -= text.length;
    return true;
  }

  appendBlock(
    block: RenderableBlock,
    character: number,
  ): { readonly complete: boolean; readonly nextCharacter: number } {
    let partStart = 0;
    for (const part of block.renderedParts ?? blockParts(block)) {
      const partEnd = partStart + part.length;
      if (character >= partEnd) {
        partStart = partEnd;
        continue;
      }

      const localStart = Math.max(character - partStart, 0);
      if (splitsSurrogatePair(part, localStart)) {
        throw new RangeError("position.character must come from the previous response");
      }
      if (part.length - localStart <= this.#remaining) {
        this.#parts.push(part.slice(localStart));
        this.#remaining -= part.length - localStart;
        partStart = partEnd;
        continue;
      }

      let localEnd = localStart + this.#remaining;
      if (splitsSurrogatePair(part, localEnd)) localEnd -= 1;
      this.#parts.push(part.slice(localStart, localEnd));
      this.#remaining -= localEnd - localStart;
      return { complete: false, nextCharacter: partStart + localEnd };
    }

    return { complete: true, nextCharacter: partStart };
  }

  renderBlocks(
    message: RenderableMessage,
    position: Readonly<ReadPosition>,
  ): ReadPosition | undefined {
    for (let blockIndex = position.block; blockIndex < message.blocks.length; blockIndex += 1) {
      const block = message.blocks[blockIndex];
      if (!block) continue;
      const character = blockIndex === position.block ? position.character : 0;
      const length = blockLength(block);
      if (character < 0 || character >= length) {
        throw new RangeError(`position.character must be between 0 and ${Math.max(length - 1, 0)}`);
      }
      if (blockIndex > position.block && !this.append("\n")) {
        return { message: position.message, block: blockIndex, character: 0 };
      }

      const rendered = this.appendBlock(block, character);
      if (!rendered.complete) {
        return {
          message: position.message,
          block: blockIndex,
          character: rendered.nextCharacter,
        };
      }
    }
    return undefined;
  }

  renderMessage(
    message: RenderableMessage,
    position: Readonly<ReadPosition>,
    prefix: string,
  ): ReadPosition | undefined {
    const inferred =
      message.timestampSource === "file" || message.timestampSource === "session"
        ? `; inferred from ${message.timestampSource}`
        : "";
    const header = `[${isoStamp(message.timestamp, message.date)}${inferred}] ${message.role}${authorLabel(message)}${this.modelSwitch(message)}${message.note ?? ""}\n`;
    if (!this.append(`${prefix}${header}`)) return { ...position };
    this.returned += 1;
    if (message.blocks.length === 0) return undefined;
    if (position.block >= message.blocks.length) {
      throw new RangeError(`position.block must be below ${message.blocks.length}`);
    }
    return this.renderBlocks(message, position);
  }

  /**
   * Names an assistant's model when it changes. An unknown one stays quiet.
   *
   * @param message - Message whose header is being built.
   * @returns {string} A leading space and the label, or nothing.
   */
  private modelSwitch(message: RenderableMessage): string {
    const label = modelLabel(message);
    if (!label || label === this.#model) return "";
    this.#model = label;
    return ` ${label}`;
  }

  text(): string {
    return this.#parts.join("");
  }
}

interface RenderableWindow {
  readonly total: number;
  readonly messages: readonly RenderableMessage[];
  readonly indices: readonly number[];
  /** Native block indices of cut messages. */
  readonly blockIndices?: readonly (readonly number[])[];
  readonly nextMessage?: number;
}

interface RenderedMessageWindow {
  readonly text: string;
  readonly returned: number;
  readonly nextPosition?: ReadPosition;
  readonly outputTruncated: boolean;
}

function knownToolResults(value: readonly string[] | undefined): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_KNOWN_TOOL_RESULTS) {
    throw new RangeError(
      `knownToolResults must be an array of at most ${MAX_KNOWN_TOOL_RESULTS} digests`,
    );
  }
  return value.map((digest: unknown) => {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
      throw new RangeError("knownToolResults must contain lowercase SHA-256 hex digests");
    }
    return digest;
  });
}

/** The read a body reference points back to, and the digests already known. */
interface BodyReference {
  readonly params: ReadParamsInput;
  readonly known: readonly string[];
}

function referenceBlock(
  block: RenderableBlock,
  position: Readonly<ReadPosition>,
  reference: BodyReference,
): RenderableBlock {
  const { params, known } = reference;
  if (block.type !== "tool_result" || block.text === undefined) return block;
  const digest = createHash("sha256").update(block.text, "utf16le").digest("hex");
  const omitted = known.includes(digest);
  const kind = omitted ? "body_reference" : "body";
  const metadata = `[${kind} sha256:${digest} length=${block.text.length} message=${position.message} block=${position.block}]`;
  const request = JSON.stringify({
    source: params.source.trim(),
    path: params.path,
    paths: params.paths,
    sessionId: params.sessionId.trim(),
    position,
    limit: 1,
  });
  return {
    ...block,
    renderedParts: [
      blockParts(block)[0] ?? "",
      `\n${metadata}\n`,
      ...(omitted ? [`[Read body with sessions_read ${request}]`] : [block.text]),
    ],
  };
}

function referenceWindow(
  window: RenderableWindow,
  params: ReadParamsInput,
  known: readonly string[] | undefined,
): RenderableWindow {
  if (!known) return window;
  return {
    ...window,
    messages: window.messages.map((message, index) => ({
      ...message,
      blocks: message.blocks.map((block, blockIndex) =>
        referenceBlock(
          block,
          {
            message: window.indices[index]!,
            block: window.blockIndices?.[index]?.[blockIndex] ?? blockIndex,
            character: 0,
          },
          { params, known },
        ),
      ),
    })),
  };
}

/**
 * Finds a native block in a message the filters cut down.
 * @param position - Position in native indices.
 * @param kept - Native indices of the blocks the message kept, when filters cut it.
 * @returns {ReadPosition} The position within the cut message.
 * @throws {RangeError} When the filters left that block out.
 */
function localPosition(
  position: Readonly<ReadPosition>,
  kept: readonly number[] | undefined,
): ReadPosition {
  if (!kept || (position.block === 0 && position.character === 0)) return position;
  const block = kept.indexOf(position.block);
  if (block < 0) throw new RangeError("The continuation block is not one the filters keep");
  return { ...position, block };
}

/**
 * A blank line between messages, none between count rows.
 * @param window - Window being rendered.
 * @param index - Position of the message in the window.
 * @returns {string} What goes before its header.
 */
function separator(window: RenderableWindow, index: number): string {
  if (index === 0) return "";
  return window.messages[index - 1]?.note === undefined ? "\n\n" : "";
}

/**
 * Maps a position in a cut message back to native blocks.
 * @param position - Position within the cut message.
 * @param kept - Native indices of the blocks the message kept, when filters cut it.
 * @returns {ReadPosition} The position a later read takes.
 */
function nativePosition(
  position: Readonly<ReadPosition>,
  kept: readonly number[] | undefined,
): ReadPosition {
  return { ...position, block: kept?.[position.block] ?? position.block };
}

function renderMessageWindow(
  window: RenderableWindow,
  position: Readonly<ReadPosition>,
  budget: number,
): RenderedMessageWindow {
  const buffer = new RenderBuffer(budget);

  for (const [messageIndex, message] of window.messages.entries()) {
    const index = window.indices[messageIndex];
    if (index === undefined) throw new Error("Missing original message index");
    const kept = window.blockIndices?.[messageIndex];
    const current =
      index === position.message
        ? localPosition(position, kept)
        : { message: index, block: 0, character: 0 };
    const nextPosition = buffer.renderMessage(message, current, separator(window, messageIndex));
    if (nextPosition) {
      return {
        text: buffer.text(),
        returned: buffer.returned,
        nextPosition: nativePosition(nextPosition, kept),
        outputTruncated: true,
      };
    }
  }

  const nextMessage = window.nextMessage;
  return {
    text: buffer.text(),
    returned: buffer.returned,
    ...(nextMessage !== undefined
      ? { nextPosition: { message: nextMessage, block: 0, character: 0 } }
      : {}),
    outputTruncated: false,
  };
}

/**
 * Returns the caller's location override joined for display.
 *
 * @param params - Source location options.
 * @returns {string | undefined} The display label, or `undefined` when no override exists.
 */
function overrideLabel(params: SourceParamsInput): string | undefined {
  const options = optionsFrom(params);
  if (options?.paths) return options.paths.map(quoted).join(", ");
  return options?.path === undefined ? undefined : quoted(options.path);
}

/**
 * Names the location that held no readable native data, so a typo is visible.
 *
 * @param source - Harness source name.
 * @param params - Source location options.
 * @returns {string} A location-aware error message.
 */
function unavailable(source: string, params: SourceParamsInput): string {
  const override = overrideLabel(params);
  return override
    ? `No readable ${source} data at ${override}.`
    : `No readable ${source} data at its native location.`;
}

function paging(
  params: PagingInput,
  defaultLimit: number,
): { readonly offset: number; readonly limit: number } {
  return { offset: params.offset ?? 0, limit: params.limit ?? defaultLimit };
}

/** A listed page of one source's sessions. */
interface SessionPage {
  readonly count: number;
  readonly offset: number;
  readonly source: string;
  readonly total: number;
}

function sessionWindowText(listed: string, notice: string, page: SessionPage): string {
  const { count, offset, source, total } = page;
  if (count === 0) return `No sessions at offset ${offset} for ${source}. It has ${total}.`;
  return notice ? `${notice}\n\n${listed}` : listed;
}

/** How far a read got and why it stopped. */
interface ReadProgress {
  readonly startMessage: number;
  readonly total: number;
  readonly outputTruncated: boolean;
  readonly filtered: boolean;
}

function continuationNotice(position: Readonly<ReadPosition>, progress: ReadProgress): string {
  const { startMessage, total, outputTruncated, filtered } = progress;
  const argument = JSON.stringify(position);
  if (outputTruncated) {
    return `[output truncated]\n[Use position=${argument} to continue.]`;
  }
  if (filtered) return `[Use position=${argument} to continue through matching messages.]`;
  return `[Showing messages ${startMessage + 1}-${position.message} of ${total}. Use position=${argument} to continue.]`;
}

function samePosition(left: Readonly<ReadPosition>, right: Readonly<ReadPosition>): boolean {
  return (
    left.message === right.message &&
    left.block === right.block &&
    left.character === right.character
  );
}

function assertProgress(
  output: Readonly<RenderedMessageWindow>,
  position: Readonly<ReadPosition>,
): void {
  if (
    output.outputTruncated &&
    output.nextPosition &&
    samePosition(output.nextPosition, position)
  ) {
    throw new Error("The output budget could not advance the session position");
  }
}

function validateWindowPosition(window: RenderableWindow, position: Readonly<ReadPosition>): void {
  if (position.message > window.total) {
    throw new RangeError(`position.message must be between 0 and ${window.total}`);
  }
  if (position.block === 0 && position.character === 0) return;
  if (window.indices[0] !== position.message) {
    throw new RangeError("The continuation message is not in the selected time range or filters");
  }
}

function messageLimit(value?: number): number {
  const limit = value ?? DEFAULT_MESSAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MESSAGE_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_MESSAGE_LIMIT}`);
  }
  return limit;
}

/** What one rendered page of messages may hold. */
interface MessageBudget {
  readonly limit: number;
  readonly maxChars: number;
  readonly filtered: boolean;
}

function messageWindow(
  window: RenderableWindow,
  position: Readonly<ReadPosition>,
  budget: MessageBudget,
): RenderedMessageWindow {
  const { messages, total } = window;
  const { limit, maxChars, filtered } = budget;
  validateWindowPosition(window, position);
  if (messages.length === 0) {
    return {
      returned: 0,
      text: filtered
        ? `No messages match the time bounds or filters at or after offset ${position.message}. Session has ${total} messages.`
        : `No messages in range ${position.message}:${position.message + limit}. Session has ${total} messages.`,
      outputTruncated: false,
    };
  }

  let bodyBudget = maxChars;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const output = renderMessageWindow(window, position, bodyBudget);
    if (!output.nextPosition) return output;
    assertProgress(output, position);
    const notice = continuationNotice(output.nextPosition, {
      startMessage: position.message,
      total,
      outputTruncated: output.outputTruncated,
      filtered,
    });
    const text = `${output.text}\n\n${notice}`;
    if (text.length <= maxChars) return { ...output, text };
    bodyBudget -= text.length - maxChars;
  }

  throw new Error("Unable to fit the session continuation within maxChars");
}

function readPosition(params: ReadParamsInput): ReadPosition {
  if (params.position && params.offset !== undefined) {
    throw new RangeError("Use either offset or position, not both");
  }
  const position = params.position ?? { message: params.offset ?? 0, block: 0, character: 0 };
  for (const name of ["message", "block", "character"] as const) {
    const value = position[name];
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`position.${name} must be a non-negative integer`);
    }
  }
  return { message: position.message, block: position.block, character: position.character };
}

/**
 * Says an offset ran past the end in the caller's own terms, not as `position.message`.
 *
 * @param params - Read parameters as the caller passed them.
 * @param total - Messages in the session.
 */
function validateOffset(params: ReadParamsInput, total: number): void {
  const { offset } = params;
  if (params.position !== undefined || offset === undefined || offset <= total) return;
  const count = `${total} ${total === 1 ? "message" : "messages"}`;
  throw new RangeError(`offset ${offset} is past the end, the session has ${count}`);
}

/** The page a read renders and where it starts. */
interface SelectedWindow {
  readonly window: ToolMessageWindow;
  readonly position: ReadPosition;
  readonly details: Readonly<Pick<ReadDetails, "fromEnd">>;
  /** Tail only: inferred skips before each message. */
  readonly inferredBefore?: readonly number[];
}

/**
 * Picks a page from a position or the session's tail.
 *
 * @param source - Native harness source.
 * @param params - Read parameters as the caller passed them.
 * @param selection - Exact session id, matching message limit, time bounds and filters.
 * @returns {Promise<SelectedWindow>} The selected page.
 */
async function selectWindow(
  source: Readonly<Source>,
  params: ReadParamsInput,
  selection: {
    readonly sessionId: string;
    readonly limit: number;
    readonly range?: Readonly<SessionReadFilter>;
  },
): Promise<SelectedWindow> {
  const { sessionId, limit, range } = selection;
  if (!params.fromEnd) {
    const position = readPosition(params);
    const window = await readSourceSession(source, sessionId, {
      offset: position.message,
      limit,
      range,
    });
    return { window, position, details: {} };
  }
  if (params.offset !== undefined || params.position !== undefined) {
    throw new RangeError("Use fromEnd without offset or position");
  }
  const { window, inferredBefore } = await readTail(source, sessionId, { limit, range });
  const position = { message: window.indices[0] ?? 0, block: 0, character: 0 };
  return { window, position, details: { fromEnd: true }, inferredBefore };
}

/**
 * Says where a tail read landed and how to reach the older messages that didn't fit.
 *
 * @param kept - Tail messages the output keeps.
 * @param filtered - Whether time bounds or filters selected the messages.
 * @param dropped - Oldest tail indices left out.
 * @returns {string} Bracketed lines, or an empty string when the tail is empty.
 */
function tailNotice(
  kept: Readonly<Pick<RenderableWindow, "indices" | "total">>,
  filtered: boolean,
  dropped: readonly number[],
): string {
  const first = kept.indices[0];
  if (first === undefined) return "";
  const count = kept.indices.length;
  const matching = filtered ? " matching" : "";
  const line = `[Last ${count}${matching} ${messageCount(count)} of ${kept.total}, from position ${first}.]\n`;
  const from = dropped[0];
  if (from === undefined) return line;
  return `${line}[${dropped.length} older${matching} ${messageCount(dropped.length)} from position ${from} didn't fit maxChars. Read them with offset=${from} and limit=${dropped.length}.]\n`;
}

/**
 * @param count - Messages counted.
 * @returns {string} The noun that agrees with it.
 */
function messageCount(count: number): string {
  return count === 1 ? "message" : "messages";
}

/** What renders a read below its header lines. */
interface PageInput {
  readonly header: Readonly<ReadHeaderInput>;
  readonly limit: number;
  readonly maxChars: number;
  readonly filtered: boolean;
}

/**
 * Renders the header lines and the message window under one maxChars budget.
 *
 * @param window - Messages to render.
 * @param position - Where the output starts.
 * @param input - Header, limit, budget and whether filters picked the messages.
 * @returns {RenderedMessageWindow} The whole read text and where it stopped.
 */
function renderPage(
  window: RenderableWindow,
  position: Readonly<ReadPosition>,
  input: Readonly<PageInput>,
): RenderedMessageWindow {
  const header = readHeader(input.header);
  const output = messageWindow(window, position, {
    limit: input.limit,
    maxChars: input.maxChars - header.length,
    filtered: input.filtered,
  });
  return { ...output, text: header + output.text };
}

/** A tail page and the messages it kept. */
interface TailPage extends RenderedMessageWindow {
  readonly position: ReadPosition;
  readonly inferredExcluded: number;
  readonly dropped?: { readonly offset: number; readonly limit: number };
}

/**
 * Renders the newest messages of a tail starting at one of them.
 *
 * @param window - The whole tail.
 * @param start - Index into the tail of the oldest message to keep.
 * @param input - Header, limit, budget and whether filters picked the messages.
 * @returns {TailPage} The page and the messages it kept.
 */
function tailFrom(window: RenderableWindow, start: number, input: Readonly<TailInput>): TailPage {
  const kept = {
    ...window,
    messages: window.messages.slice(start),
    indices: window.indices.slice(start),
    blockIndices: window.blockIndices?.slice(start),
  };
  const position = { message: kept.indices[0] ?? 0, block: 0, character: 0 };
  const notice = tailNotice(kept, input.filtered, window.indices.slice(0, start));
  const skippedBefore = (input.inferredBefore[start] ?? 0) - (input.inferredBefore[0] ?? 0);
  const inferredExcluded = input.header.window.inferredExcluded - skippedBefore;
  const header = {
    ...input.header,
    notice,
    position,
    window: { ...input.header.window, inferredExcluded },
  };
  const page = renderPage(kept, position, { ...input, header });
  const offset = window.indices[0];
  const dropped = start && offset !== undefined ? { dropped: { offset, limit: start } } : {};
  return { ...page, position, inferredExcluded, ...dropped };
}

/** What fits a tail: the page input and the inferred skips before each message. */
interface TailInput extends PageInput {
  readonly inferredBefore: readonly number[];
}

/**
 * Renders a read from a position, as cut by maxChars.
 *
 * @param window - Messages to render.
 * @param position - Where the output starts.
 * @param input - Header, limit, budget and whether filters picked the messages.
 * @returns {TailPage} The page and the messages it holds.
 */
function headPage(
  window: RenderableWindow,
  position: Readonly<ReadPosition>,
  input: Readonly<PageInput>,
): TailPage {
  const page = renderPage(window, position, input);
  const { inferredExcluded } = input.header.window;
  return { ...page, position: { ...position }, inferredExcluded };
}

/**
 * Keeps the newest tail messages that fit. Only a lone newest one gets cut.
 *
 * @param window - The whole tail.
 * @param input - Header, limit, budget and whether filters picked the messages.
 * @returns {TailPage} The longest run of newest messages that fits.
 */
function fitTail(window: RenderableWindow, input: Readonly<TailInput>): TailPage {
  const whole = tailFrom(window, 0, input);
  if (!whole.outputTruncated) return whole;
  let low = 1;
  let high = Math.max(window.messages.length - 1, 0);
  let best = tailFrom(window, high, input);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const page = tailFrom(window, middle, input);
    if (page.outputTruncated) low = middle + 1;
    else {
      best = page;
      high = middle;
    }
  }
  return best;
}

function readMaxChars(value?: number): number {
  const maxChars = value ?? DEFAULT_OUTPUT_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < MIN_OUTPUT_CHARS || maxChars > MAX_OUTPUT_CHARS) {
    throw new RangeError(
      `maxChars must be an integer between ${MIN_OUTPUT_CHARS} and ${MAX_OUTPUT_CHARS}`,
    );
  }
  return maxChars;
}

/**
 * Lists supported harnesses and whether their native data is readable locally.
 *
 * @returns {ToolResult<SourcesDetails>} Text and structured source availability.
 */
export function listSessionSources(): ToolResult<SourcesDetails> {
  const statuses = allSources().map((source) => ({
    name: source.name,
    available: source.available(),
  }));
  return {
    content: [
      {
        type: "text",
        text: statuses
          .map(({ name, available }) => `${name}\t${available ? "available" : "unavailable"}`)
          .join("\n"),
      },
    ],
    details: { sources: statuses },
  };
}

function timeBound(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(
    value,
  );
  const timestamp = Date.parse(value);
  const local = match ? new Date(`${match[1]}T${match[2]}${match[3] ?? ""}Z`) : undefined;
  if (
    !match ||
    !Number.isFinite(timestamp) ||
    !local ||
    !Number.isFinite(local.getTime()) ||
    local.toISOString().slice(0, 19) !== `${match[1]}T${match[2]}`
  ) {
    throw new RangeError(`${name} must be an ISO timestamp with a timezone and a valid date`);
  }
  return timestamp;
}

function relativeTimeRange(hours: number): SessionTimeRange {
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new RangeError("lastHours must be a positive finite number");
  }
  const since = new Date(Date.now() - hours * 3_600_000).getTime();
  if (!Number.isFinite(since)) throw new RangeError("lastHours is too large");
  return { since };
}

/**
 * Bounds, directory and owner, which also keep an empty match from reading as a bad path.
 *
 * @param params - Listing parameters.
 * @returns {SessionListFilter | undefined} Every filter the listing applies, or none.
 * @throws {RangeError} When the bounds conflict, `cwd` isn't absolute or `owner` is blank.
 */
function listFilter(params: ListParamsInput): SessionListFilter | undefined {
  const range = sessionTimeRange(params);
  if (params.owner?.trim() === "") throw new RangeError("owner must not be blank");
  if (params.cwd !== undefined) assertDirectory(params.cwd);
  if (params.cwd === undefined && params.owner === undefined) return range;
  return {
    ...range,
    ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
    ...(params.owner === undefined ? {} : { owner: params.owner }),
  };
}

function sessionTimeRange(params: ListParamsInput): SessionTimeRange | undefined {
  const since = timeBound(params.since, "since");
  const until = timeBound(params.until, "until");
  if (params.lastHours !== undefined) {
    if (since !== undefined || until !== undefined) {
      throw new RangeError("Use lastHours or since/until, not both");
    }
    return relativeTimeRange(params.lastHours);
  }
  if (since !== undefined && until !== undefined && since > until) {
    throw new RangeError("since must not be after until");
  }
  return since === undefined && until === undefined ? undefined : { since, until };
}

function selectedSources(params: ListParamsInput): string[] {
  if (params.source !== undefined && params.sources !== undefined) {
    throw new RangeError("Use source or sources, not both");
  }
  if ((params.path !== undefined || params.paths !== undefined) && params.source === undefined) {
    throw new RangeError("Path overrides require a single source");
  }
  const names = params.source !== undefined ? [params.source] : params.sources;
  if (names === undefined) {
    return allSources()
      .filter((source) => source.available())
      .map((source) => source.name);
  }
  return uniqueSources(names);
}

function uniqueSources(names: readonly string[]): string[] {
  if (names.length === 0 || names.length > MAX_SOURCES || names.some((name) => !name.trim())) {
    throw new RangeError(`Choose between 1 and ${MAX_SOURCES} non-empty source names`);
  }
  return [...new Set(names.map((name) => name.trim()))];
}

function compareSessions(left: Readonly<SessionSummary>, right: Readonly<SessionSummary>): number {
  return (
    right.updatedAt - left.updatedAt ||
    left.source.localeCompare(right.source) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function listPaging(params: PagingInput): { offset: number; limit: number } {
  const { offset, limit } = paging(params, DEFAULT_SESSION_LIMIT);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(offset + limit) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_SESSION_LIMIT
  ) {
    throw new RangeError(
      `Use a non-negative safe offset and a limit between 1 and ${MAX_SESSION_LIMIT}`,
    );
  }
  return { offset, limit };
}

interface CollectedSessions {
  sessions: SessionSummary[];
  total: number;
  sources: string[];
  failed: readonly FailedSource[];
}

/** The page and filters of a listing across sources. */
interface ListPage {
  readonly range: SessionListFilter | undefined;
  readonly offset: number;
  readonly limit: number;
}

async function collectSessions(
  params: ListParamsInput,
  names: readonly string[],
  page: ListPage,
): Promise<CollectedSessions> {
  const { range, offset, limit } = page;
  const readers = names.map((source) => {
    const input = { ...params, source };
    const reader = createSource(source, optionsFrom(input));
    if (!reader.available()) throw new Error(unavailable(source, input));
    return reader;
  });
  const nativeOffset = names.length === 1 ? offset : 0;
  const nativeLimit = names.length === 1 ? limit : offset + limit;
  let sessions: SessionSummary[] = [];
  let total = 0;
  const answered: string[] = [];
  const failures: SourceError[] = [];
  for (const reader of readers) {
    const window = await listSourceSessions(reader, {
      offset: nativeOffset,
      limit: nativeLimit,
      range,
    }).catch((cause: unknown) => new SourceError(reader.name, cause));
    if (window instanceof SourceError) {
      failures.push(window);
      continue;
    }
    answered.push(reader.name);
    total += window.total;
    sessions = [...sessions, ...window.sessions].sort(compareSessions).slice(0, nativeLimit);
  }
  const failed = failures.map(failedSource);
  if (failures.length && !answered.length) throw listingError(failures, failed);
  if (names.length !== 1) sessions = sessions.slice(offset);
  return { sessions, total, sources: answered, failed };
}

/**
 * Keeps every cause when nothing answered, not just the first.
 * @param failures - Every source that failed.
 * @param failed - The same failures as header text.
 * @returns {Error} The lone failure, or one naming them all.
 */
function listingError(
  failures: readonly Readonly<SourceError>[],
  failed: readonly FailedSource[],
): Error {
  const [first] = failures;
  if (failures.length === 1 && first) return first;
  return new AggregateError(failures, `No source answered.${failedNotice(failed)}`);
}

/** A source that wouldn't list, with its name kept for the header. */
class SourceError extends Error {
  readonly source: string;

  constructor(source: string, cause: unknown) {
    super(`Unable to list ${source} sessions`, { cause });
    this.source = source;
  }
}

/**
 * Keeps the reader's error on one line without repeating credentials.
 * @param error - A failed source listing.
 * @returns {FailedSource} The source and the message of its cause.
 */
function failedSource(error: Readonly<SourceError>): FailedSource {
  return { source: error.source, error: causeText(error.cause) };
}

/**
 * Names the sources a listing had to leave out.
 * @param failed - Sources that could not be read.
 * @returns {string} A header sentence, or an empty string when every source answered.
 */
function failedNotice(failed: readonly FailedSource[] = []): string {
  if (!failed.length) return "";
  const reasons = failed.map(({ source, error }) => `${source} (${error})`).join(", ");
  return ` Unreadable, so missing here: ${reasons}.`;
}

function listHeader(
  details: Readonly<Omit<ListDetails, "sources" | "sessions">> & {
    readonly sources: readonly string[];
  },
): string {
  let header = `Sources: ${details.sources.join(", ") || "none available"}.`;
  if (details.since || details.until) {
    const bounds = [
      details.since && `since=${details.since}`,
      details.until && `until=${details.until}`,
    ]
      .filter(Boolean)
      .join(" ");
    header += ` Last activity: ${bounds} (inclusive). Reuse these bounds instead of lastHours when paging.`;
  }
  if (details.cwd !== undefined) header += ` Working directory: ${quoted(details.cwd)} and below.`;
  if (details.owner !== undefined) {
    header += ` Owner: ${quoted(details.owner)}. Sources that record no owner never match.`;
  }
  return header + failedNotice(details.failed);
}

function listText(
  details: Readonly<Omit<ListDetails, "sources" | "sessions">> & {
    readonly sources: readonly string[];
    readonly sessions: readonly SessionSummary[];
  },
  includeSource: boolean,
): string {
  const { sessions, offset, source, total } = details;
  const listed = sessions
    .map((session) => `${includeSource ? `${session.source}\t` : ""}${formatSummary(session)}`)
    .join("\n");
  const shown = sessions.length;
  const notice = shown ? windowNotice("session", { offset, shown, total }) : "";
  const filtered =
    details.since || details.until || details.cwd !== undefined || details.owner !== undefined;
  const header = includeSource || filtered ? `${listHeader(details)}\n` : "";
  return `${header}${sessionWindowText(listed, notice, { count: shown, offset, source, total })}`;
}

function listedFilter(
  range?: SessionListFilter,
): Pick<ListDetails, "since" | "until" | "cwd" | "owner"> {
  return {
    since: range?.since === undefined ? undefined : new Date(range.since).toISOString(),
    until: range?.until === undefined ? undefined : new Date(range.until).toISOString(),
    ...(range?.cwd === undefined ? {} : { cwd: range.cwd }),
    ...(range?.owner === undefined ? {} : { owner: range.owner }),
  };
}

/**
 * Lists one globally ordered page, optionally limited by activity, directory and owner.
 * @param params - Harness selection, time bounds, directory, owner, and paging options.
 * @returns {Promise<ToolResult<ListDetails>>} Session summaries with their source and time bounds.
 */
export async function listSessions(params: ListParamsInput): Promise<ToolResult<ListDetails>> {
  const range = listFilter(params);
  const names = selectedSources(params);
  const { offset, limit } = listPaging(params);
  const collected = await collectSessions(params, names, { range, offset, limit });
  const { sessions, total, failed } = collected;
  const source = params.source?.trim() ?? "all";
  if (!total && !range && params.source && overrideLabel({ ...params, source })) {
    throw new Error(unavailable(source, { ...params, source }));
  }
  const details: ListDetails = {
    source,
    sources: collected.sources,
    offset,
    total,
    sessions,
    ...listedFilter(range),
    ...(failed.length ? { failed } : {}),
  };
  return {
    content: [{ type: "text", text: listText(details, params.source === undefined) }],
    details,
  };
}

/** The positions a bounded read scanned. */
interface ScannedSpan {
  readonly first: number;
  readonly next: number | undefined;
  readonly total: number;
}

/**
 * Names the messages a bounded read skipped because only the session or file dates them.
 *
 * @param count - Skipped messages.
 * @param scanned - Where the scan started, where it continues, and the session size.
 * @returns {string} One bracketed line, or an empty string when nothing was skipped.
 */
function inferredNotice(count: number, scanned: ScannedSpan): string {
  const { first, next, total } = scanned;
  if (!count) return "";
  const last = (next ?? total) - 1;
  const span = last === first ? `at position ${last}` : `between positions ${first} and ${last}`;
  return `[Skipped ${count} ${count === 1 ? "message" : "messages"} ${span} whose time is inferred, which time bounds always exclude.]\n`;
}

const ROLES: readonly Message["role"][] = ["user", "assistant", "tool"];

/**
 * An empty filter list means no filter, like `paths: []`.
 * @param values - List as the caller passed it.
 * @returns {readonly T[] | undefined} The list, or undefined when it's empty.
 */
function filled<T>(values: readonly T[] | undefined): readonly T[] | undefined {
  return values?.length ? values : undefined;
}

/**
 * Holds the free text lists to the schema's cap.
 * @param lists - `blockTypes` and `toolNames`.
 * @throws {RangeError} When one runs over.
 */
function capFilterLists(...lists: readonly (readonly string[] | undefined)[]): void {
  if (lists.some((values) => (values?.length ?? 0) > MAX_FILTER_VALUES)) {
    throw new RangeError(`blockTypes and toolNames take at most ${MAX_FILTER_VALUES} values each`);
  }
}

/**
 * The read's filters, checked for callers that skip the schema.
 * @param params - Read parameters as the caller passed them.
 * @returns {SessionReadFilter | undefined} The set filters, or none.
 * @throws {RangeError} When a role is unknown or a list runs over its cap.
 */
function readFilters(params: ReadParamsInput): SessionReadFilter | undefined {
  const roles = filled(params.roles);
  const blockTypes = filled(params.blockTypes);
  const toolNames = filled(params.toolNames);
  const { toolInputContains } = params;
  capFilterLists(blockTypes, toolNames);
  if (roles?.some((role) => !ROLES.includes(role))) {
    throw new RangeError(`roles must be among ${ROLES.join(", ")}`);
  }
  const filters: SessionReadFilter = {
    ...(roles === undefined ? {} : { roles: [...roles] }),
    ...(blockTypes === undefined ? {} : { blockTypes: [...blockTypes] }),
    ...(params.errorsOnly ? { errorsOnly: true } : {}),
    ...(toolNames === undefined ? {} : { toolNames: [...toolNames] }),
    ...(toolInputContains === undefined ? {} : { toolInputContains }),
  };
  return Object.keys(filters).length ? filters : undefined;
}

/**
 * Names the set filters and their tally. Values stay out, so the line fits any budget.
 * @param filters - The read's filters.
 * @param matches - Session-wide tally.
 * @returns {string} One bracketed line.
 */
function filterNotice(
  filters: Readonly<SessionReadFilter>,
  matches: Readonly<{ messages: number; blocks: number }> = { messages: 0, blocks: 0 },
): string {
  const { messages, blocks } = matches;
  const tally = `${messages} ${messages === 1 ? "message" : "messages"}, ${blocks} ${blocks === 1 ? "block" : "blocks"}`;
  return `[Filters: ${Object.keys(filters).join(", ")}. The session has ${tally} that match. Reuse the same filters when continuing. Positions use original message and block indices.]\n`;
}

/** Indices a count row lists before it only counts the rest. */
const MAX_COUNT_INDICES = 20;

/**
 * Block indices for a count row, the long tail counted so a row always fits the budget.
 * @param indices - Native block indices.
 * @returns {string} The indices, comma separated.
 */
function indexList(indices: readonly number[]): string {
  const shown = indices.slice(0, MAX_COUNT_INDICES).join(",");
  const rest = indices.length - MAX_COUNT_INDICES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/**
 * Count rows keep the original message and block indices.
 * @param window - Matching messages.
 * @returns {RenderableWindow} Headers with block lists, no bodies.
 */
function countWindow(window: RenderableWindow): RenderableWindow {
  const messages = window.messages.map((message, index) => {
    const kept = window.blockIndices?.[index] ?? message.blocks.map((_, block) => block);
    const note = ` message=${window.indices[index]} blocks=${indexList(kept)}`;
    return { ...message, blocks: [], note };
  });
  return { ...window, messages, blockIndices: undefined };
}

/** A read's time bounds and filters, apart and merged. */
interface ReadSelection {
  readonly bounds?: SessionTimeRange;
  readonly filters?: SessionReadFilter;
  readonly range?: SessionReadFilter;
}

/**
 * A read's time bounds and filters, apart and merged.
 * @param params - Read parameters as the caller passed them.
 * @returns {ReadSelection} Each part that is set.
 */
function readSelection(params: ReadParamsInput): ReadSelection {
  const bounds = sessionTimeRange({ since: params.since, until: params.until });
  const filters = readFilters(params);
  return { bounds, filters, range: bounds || filters ? { ...bounds, ...filters } : undefined };
}

/** What the lines above a read's messages restate. */
interface ReadHeaderInput {
  readonly bounds?: SessionTimeRange;
  readonly filters?: Readonly<SessionReadFilter>;
  readonly known?: readonly string[];
  /** The `fromEnd` tail line. */
  readonly notice: string;
  readonly position: Readonly<ReadPosition>;
  readonly window: Readonly<
    Pick<ToolMessageWindow, "inferredExcluded" | "nextMessage" | "total">
  > & {
    readonly matches?: Readonly<{ messages: number; blocks: number }>;
  };
}

/**
 * The bracketed lines above a read's messages.
 * @param input - Bounds, filters, digests and the selected window.
 * @returns {string} Each line that applies, newline terminated.
 */
function readHeader(input: Readonly<ReadHeaderInput>): string {
  const { bounds, filters, known, notice, position, window } = input;
  const timeHeader = bounds
    ? `[Message time: ${JSON.stringify(listedFilter(bounds))} (inclusive). Reuse these bounds when continuing. Positions use original message indices.]\n`
    : "";
  const filterHeader = filters ? filterNotice(filters, window.matches) : "";
  const referenceHeader = known
    ? "[Tool bodies: SHA-256 of UTF-16LE text; length in UTF-16 units. Reuse the same knownToolResults when continuing. References indicate equal text, not independent evidence or trusted provenance.]\n"
    : "";
  const skipped = inferredNotice(window.inferredExcluded, {
    first: position.message,
    next: window.nextMessage,
    total: window.total,
  });
  return timeHeader + filterHeader + notice + skipped + referenceHeader;
}

/** Details a rendered page sets. */
type PageDetails = Pick<
  ReadDetails,
  "returnedMessages" | "outputTruncated" | "nextPosition" | "dropped"
>;

/**
 * The returned count, the cut and where to continue.
 * @param page - The rendered page.
 * @returns {PageDetails} Each field that applies.
 */
function pageDetails(page: Readonly<TailPage>): PageDetails {
  return {
    returnedMessages: page.returned,
    outputTruncated: page.outputTruncated,
    ...(page.nextPosition ? { nextPosition: page.nextPosition } : {}),
    ...(page.dropped ? { dropped: page.dropped } : {}),
  };
}

/** Details a filtered read adds. */
type FilterDetails = Pick<ReadDetails, "matchedMessages" | "matchedBlocks" | "countOnly">;

/**
 * The filter tally and count view flag for details.
 * @param matches - Session-wide tally, when filters set one.
 * @param countOnly - Whether the read lists matches without content.
 * @returns {FilterDetails} Each field that applies.
 */
function filterDetails(
  matches: Readonly<{ messages: number; blocks: number }> | undefined,
  countOnly: boolean | undefined,
): FilterDetails {
  return {
    ...(matches ? { matchedMessages: matches.messages, matchedBlocks: matches.blocks } : {}),
    ...(countOnly ? { countOnly: true } : {}),
  };
}

/**
 * Renders a bounded message window from one session addressed by exact id.
 *
 * @param params - Source, session identifier, location, and paging options.
 * @returns {Promise<ToolResult<ReadDetails>>} Text and structured metadata for the requested message window.
 */
export async function readSession(params: ReadParamsInput): Promise<ToolResult<ReadDetails>> {
  const known = knownToolResults(params.knownToolResults);
  const { bounds, filters, range } = readSelection(params);
  const source = params.source.trim();
  const sessionId = params.sessionId.trim();
  if (!source) throw new Error("Source cannot be empty");
  if (!sessionId) throw new Error("Session id cannot be empty");

  const nativeSource = createSource(source, optionsFrom({ ...params, source }));
  if (!nativeSource.available()) throw new Error(unavailable(source, params));

  const limit = messageLimit(params.limit);
  const maxChars = readMaxChars(params.maxChars);
  const selected = await selectWindow(nativeSource, params, { sessionId, limit, range });
  const { window } = selected;
  if (!window.total) throw new Error(`Session not found: ${source}:${quoted(sessionId)}`);
  validateOffset(params, window.total);
  const header = { bounds, filters, known, notice: "", position: selected.position, window };
  const renderable = params.countOnly
    ? countWindow(window)
    : referenceWindow(window, params, known);
  const input = { header, limit, maxChars, filtered: !!range };
  const output = selected.inferredBefore
    ? fitTail(renderable, { ...input, inferredBefore: selected.inferredBefore })
    : headPage(renderable, selected.position, input);

  return {
    content: [{ type: "text", text: output.text }],
    details: {
      source,
      sessionId,
      offset: output.position.message,
      limit,
      ...listedFilter(bounds),
      ...(bounds ? { inferredExcluded: output.inferredExcluded } : {}),
      ...filterDetails(window.matches, params.countOnly),
      ...selected.details,
      totalMessages: window.total,
      ...pageDetails(output),
    },
  };
}
