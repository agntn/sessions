import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { Message, SourceFileRead, SourceRecord, SourceResumeOptions } from "../core/types.ts";
import { isRecord, parseJsonRecord, zstdChunks } from "./parsing.ts";

/** Bytes before a position that must still match. Harnesses append, so the rest isn't rehashed. */
const GUARD_BYTES = 64;
/** Opening bytes a read from the end still parses, for the header every later line leans on. */
const HEAD_BYTES = 1 << 18;
/** Read size for the search back from the end. */
const CHUNK_BYTES = 1 << 16;
const NEWLINE = 0x0a;

/** What the caller's opaque `position` holds. */
interface FilePosition {
  /** Bytes already handed out, or items for a file read whole. */
  readonly offset: number;
  /** Hash of what `offset` covered: its last bytes, or every item. A rewritten file shows. */
  readonly guard: string;
  /** Decoded bytes the file held, cut last line too, so any shrink shows. */
  readonly size?: number;
  /** The last line started before the tail we checked. */
  readonly pending?: boolean;
  /** A later line may still need the history this read skipped. */
  readonly revisit?: boolean;
  readonly state?: unknown;
}

const START: FilePosition = { offset: 0, guard: "" };
/** For a file read whole that didn't parse when its first read asked for the end: still the end. */
const END: FilePosition = { ...START, state: "end" };

/** One file read's parser, from line to line and from read to read. */
export interface LineState {
  /** Parses one complete line into the messages it lets out. */
  readonly take: (line: string) => readonly Message[];
  /** Lets out whatever the parser still holds once the lines run out. */
  readonly end?: () => readonly Message[];
  /** Told that lines went by unread, so it drops whatever they could have changed. */
  readonly skip?: () => void;
  /** Read back old lines only when a new one needs them. */
  readonly revisit?: (line: string) => ((past: string) => void) | undefined;
  /** Plain JSON the next read starts from. */
  readonly save: () => unknown;
}

/**
 * Short digest of a guard window.
 * @param bytes - Bytes as latin1 text, one character each.
 * @returns {string} The digest.
 */
function digest(bytes: string): string {
  return createHash("sha256").update(bytes, "latin1").digest("base64url").slice(0, 22);
}

/**
 * A text field of a saved parser state.
 * @param state - State from a position.
 * @param key - Field name.
 * @returns {string | undefined} The text, when the state has it.
 */
export function savedText(state: unknown, key: string): string | undefined {
  if (!isRecord(state)) return undefined;
  const value = state[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Older readers must restart rather than trust an offset with unfinished state.
 * @param position - Where the read stopped.
 * @returns {string} The opaque position.
 */
function encodePosition(position: Readonly<FilePosition>): string {
  const { offset, revisit, pending } = position;
  const key = revisit ? "revisit" : "pendingOffset";
  const data =
    revisit || pending || position === END
      ? { ...position, offset: undefined, [key]: offset }
      : position;
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

/**
 * Opens a caller's position; anything else reads as no position at all.
 * @param text - Position from an earlier read.
 * @returns {FilePosition | undefined} The position, when it is one.
 */
function decodePosition(text: string | undefined): FilePosition | undefined {
  const value = parseJsonRecord(Buffer.from(text ?? "", "base64url").toString("utf8"));
  if (!value || typeof value.guard !== "string") return undefined;
  const offset = savedOffset(value);
  if (!isOffset(offset)) return undefined;
  const size = isOffset(value.size) ? value.size : undefined;
  const pending = value.pending === true && offset === size;
  const revisit = value.revisit === undefined ? undefined : value.offset === undefined;
  return { offset, guard: value.guard, size, pending, revisit, state: value.state };
}

function savedOffset(value: Readonly<Record<string, unknown>>): unknown {
  if (value.offset !== undefined) return value.offset;
  return value.revisit ?? value.pendingOffset;
}

/**
 * Whether a value can be a byte or item offset.
 * @param value - Untrusted value.
 * @returns {boolean} A non-negative safe integer.
 */
function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Whether a read starts past everything the file holds: asked to with no position to go by,
 * or still holding {@link END}.
 * @param options - The caller's options.
 * @returns {boolean} True when nothing the file holds now is handed out.
 */
function startsAtEnd(options: Readonly<SourceResumeOptions>): boolean {
  if (!options.position) return options.from === "end";
  return decodePosition(options.position)?.state === END.state;
}

/** Splits decoded bytes into complete lines, keeping the bytes right before the last one. */
class LineSplitter {
  /** Bytes `drain()` and `skip()` work through next. */
  chunk: Buffer = Buffer.alloc(0);
  /** Absolute offset of the first byte of `chunk`. */
  at: number;
  /** Offset just past the last complete line. */
  end: number;
  private tail: Buffer = Buffer.alloc(0);
  private line: Buffer[] = [];

  constructor(start: number) {
    this.at = start;
    this.end = start;
  }

  /** @returns {string} Hash of the bytes before `end`. */
  guard(): string {
    return digest(this.tail.toString("latin1"));
  }

  /**
   * Passes over bytes a previous read already handed out.
   * @param count - Bytes of `chunk` to pass.
   */
  skip(count: number): void {
    const passed = this.chunk.subarray(0, count);
    this.tail = Buffer.concat([this.tail, passed.subarray(-GUARD_BYTES)]).subarray(-GUARD_BYTES);
    this.chunk = this.chunk.subarray(count);
    this.at += count;
    this.end = this.at;
  }

  /**
   * The complete lines in `chunk`; a cut one waits for the next.
   * @returns {string[]} Lines without their newline.
   */
  drain(): string[] {
    const { chunk } = this;
    const carried = this.line;
    const lines: string[] = [];
    let from = 0;
    for (let cut = chunk.indexOf(NEWLINE); cut !== -1; cut = chunk.indexOf(NEWLINE, from)) {
      const piece = chunk.subarray(from, cut);
      lines.push((from === 0 ? Buffer.concat([...carried, piece]) : piece).toString("utf8"));
      this.line = [];
      from = cut + 1;
    }
    if (from > 0) {
      const before = from < GUARD_BYTES ? [this.tail, ...carried] : [];
      const done = chunk.subarray(Math.max(0, from - GUARD_BYTES), from);
      this.tail = Buffer.concat([...before, done]).subarray(-GUARD_BYTES);
      this.end = this.at + from;
    }
    this.line.push(chunk.subarray(from));
    this.at += chunk.length;
    return lines;
  }
}

/** Complete JSONL lines after a position, plain or zstd. */
class FileLines {
  /** Whether the bytes before the position are still there and unchanged. */
  held = true;
  private readonly path: string;
  private readonly position: FilePosition;
  private readonly split: LineSplitter;
  private checked: boolean;

  constructor(path: string, position: Readonly<FilePosition>) {
    this.path = path;
    this.position = position;
    this.checked = position.offset === 0;
    this.split = new LineSplitter(this.zstd() ? 0 : Math.max(0, position.offset - GUARD_BYTES));
  }

  /** @returns {Omit<FilePosition, "state">} Where the next read starts. */
  end(): Omit<FilePosition, "state"> {
    return { offset: this.split.end, guard: this.split.guard(), size: this.split.at };
  }

  /** @returns {boolean} Zstd, which can't seek, so it decodes from the top and skips. */
  private zstd(): boolean {
    return this.path.endsWith(".zst");
  }

  /**
   * Skips to the position, then checks what sits before it.
   * @returns {boolean} Whether lines may follow.
   */
  private reached(): boolean {
    if (this.checked) return this.held;
    const { split, position } = this;
    split.skip(Math.min(split.chunk.length, position.offset - split.at));
    if (split.at < position.offset) return false;
    this.checked = true;
    this.held = split.guard() === position.guard;
    return this.held;
  }

  /**
   * The boundary can fall inside a zstd frame.
   * @param take - Reads old lines without the record hook.
   */
  async revisit(take: (line: string) => void): Promise<void> {
    const { offset } = this.position;
    if (offset === 0) return;
    const input = this.zstd()
      ? zstdChunks(this.path)
      : createReadStream(this.path, { end: offset - 1 });
    const split = new LineSplitter(0);
    for await (const chunk of input as AsyncIterable<Buffer>) {
      const left = offset - split.at;
      split.chunk = chunk.length > left ? chunk.subarray(0, left) : chunk;
      for (const line of split.drain()) take(line);
      if (split.at === offset) break;
    }
    this.held = split.end === offset && split.guard() === this.position.guard;
  }

  /**
   * @param last - Last byte of the file to read; all of it when omitted.
   * @yields {string} Each complete line after the position.
   */
  async *lines(last?: number): AsyncGenerator<string> {
    const input = this.zstd()
      ? zstdChunks(this.path)
      : createReadStream(this.path, { start: this.split.at, end: last });
    try {
      for await (const chunk of input as AsyncIterable<Buffer>) {
        this.split.chunk = chunk;
        if (this.reached()) yield* this.split.drain();
        else if (!this.held) return;
      }
      this.held &&= this.checked && (!this.zstd() || this.split.at >= (this.position.size ?? 0));
    } finally {
      input.destroy();
    }
  }
}

/**
 * Reads the complete lines after a position.
 * @param path - JSONL file, zstd compressed when it ends in `.zst`.
 * @param options - Where to start and the parser state there.
 * @param options.position - Decoded position.
 * @param options.state - Parser for this read.
 * @returns {Promise<{ held: boolean; read: Omit<SourceFileRead, "restarted"> }>} What it found.
 */
async function readLines(
  path: string,
  { position, state }: { readonly position: FilePosition; readonly state: LineState },
): Promise<{ held: boolean; read: Omit<SourceFileRead, "restarted"> }> {
  const messages: Message[] = [];
  if (position.pending)
    return { held: true, read: { messages, position: encodePosition(position) } };
  const lines = new FileLines(path, position);
  let revisit = position.revisit ? state.revisit : undefined;
  for await (const line of lines.lines()) {
    const take = revisit?.(line);
    if (take) {
      await lines.revisit(take);
      if (!lines.held) break;
      revisit = undefined;
    }
    messages.push(...state.take(line));
  }
  messages.push(...(state.end?.() ?? []));
  const next = saveLines({ ...lines.end(), revisit: Boolean(revisit) }, state);
  return { held: lines.held, read: { messages, position: next } };
}

/**
 * A position the plain file on disk can still hold; zstd waits for its decoded size.
 * @param path - JSONL file.
 * @param position - Decoded position.
 * @returns {Promise<FilePosition | undefined>} The position, or none when the file shrank.
 */
async function standing(
  path: string,
  position: Readonly<FilePosition> | undefined,
): Promise<FilePosition | undefined> {
  if (!position || path.endsWith(".zst")) return position;
  const { size } = await stat(path);
  if (size < (position.size ?? 0)) return undefined;
  if (!position.pending) return position;
  const tail = await lastLine(path, { size: position.offset, floor: position.offset });
  if (tail.guard !== position.guard) return undefined;
  if (size === position.offset) return position;
  const start = await lastLine(path, { size: position.offset, floor: 0 });
  return { ...start, revisit: position.revisit, state: position.state };
}

/**
 * Only chase a long, unfinished line once the file grows.
 * @param path - Plain JSONL file.
 * @param options - Search bounds.
 * @param options.floor - Earliest possible line boundary.
 * @param options.size - Original EOF when revisiting a pending line.
 * @returns {Promise<FilePosition>} A line boundary or a guarded pending position.
 */
async function lastLine(
  path: string,
  options: { readonly floor: number; readonly size?: number },
): Promise<FilePosition> {
  const file = await open(path);
  try {
    const size = options.size ?? (await file.stat()).size;
    const floor = Math.min(size, options.floor);
    const chunk = Buffer.alloc(Math.min(size, floor === size ? GUARD_BYTES : CHUNK_BYTES));
    let offset = floor;
    let pending = false;
    for (let from = size; from > floor;) {
      const length = Math.min(chunk.length, from - floor);
      from -= length;
      const { bytesRead } = await file.read(chunk, 0, length, from);
      const cut = chunk.subarray(0, bytesRead).lastIndexOf(NEWLINE);
      if (cut !== -1) {
        offset = from + cut + 1;
        break;
      }
      if (options.size === undefined && from > floor) {
        offset = size;
        pending = true;
        break;
      }
    }
    const length = Math.min(GUARD_BYTES, offset);
    const { bytesRead } = await file.read(chunk, 0, length, offset - length);
    const guard = digest(chunk.toString("latin1", 0, bytesRead));
    return pending ? { offset, guard, size, pending } : { offset, guard, size };
  } finally {
    await file.close();
  }
}

async function plainEnd(path: string, opening: FilePosition): Promise<FilePosition> {
  if ((opening.size ?? 0) < HEAD_BYTES) return opening;
  return lastLine(path, { floor: opening.offset });
}

/**
 * Only parsers that can look back need to say when they're done.
 * @param position - Where the read stopped.
 * @param state - Parser at that boundary.
 * @returns {string} The next position.
 */
function saveLines(position: Readonly<FilePosition>, state: LineState): string {
  return encodePosition({
    ...position,
    revisit: state.revisit && position.revisit,
    state: state.save(),
  });
}

/**
 * A position at the end of a file, with nothing handed out. Only the opening lines are parsed.
 * A zstd file can't seek, so it still decodes whole, but the lines past the opening go unparsed.
 * @param path - JSONL file, zstd compressed when it ends in `.zst`.
 * @param state - A fresh parser.
 * @returns {Promise<SourceFileRead>} No history. An unfinished line still counts on the next read.
 */
async function seekLines(path: string, state: LineState): Promise<SourceFileRead> {
  const zstd = path.endsWith(".zst");
  const lines = new FileLines(path, START);
  let head = 0;
  for await (const line of lines.lines(zstd ? undefined : HEAD_BYTES - 1)) {
    head += Buffer.byteLength(line) + 1;
    if (head <= HEAD_BYTES) state.take(line);
  }
  state.end?.();
  const opening = lines.end();
  const end = zstd ? opening : await plainEnd(path, opening);
  const skipped = head > HEAD_BYTES || end.offset > opening.offset;
  if (skipped) state.skip?.();
  const position = saveLines({ ...end, revisit: skipped }, state);
  return { messages: [], position, restarted: false };
}

/** The caller's options and a parser factory. */
interface LinesResume extends SourceResumeOptions {
  /** Old seeks never said whether the parser saw the whole file. */
  readonly revisitLegacy?: boolean;
  /** Builds the parser from a saved state, or a fresh one. */
  readonly open: (state: unknown, onRecord?: (record: SourceRecord) => void) => LineState;
}

/**
 * Reads a JSONL session file from where the last read stopped, or from the end when a first
 * read asks for it.
 * @param path - Session file.
 * @param options - The caller's position, record hook and a parser factory.
 * @returns {Promise<SourceFileRead>} New messages and the next position.
 */
export function resumeLines(path: string, options: LinesResume): Promise<SourceFileRead> {
  return !options.position && options.from === "end"
    ? seekLines(path, options.open(undefined))
    : linesPast(path, options);
}

/**
 * Inside the opening even an old seek saw every complete line.
 * @param options - Position and parser options.
 * @returns {FilePosition | undefined} The boundary to check against the file.
 */
function linePosition(options: LinesResume): FilePosition | undefined {
  const saved = decodePosition(options.position);
  if (!options.revisitLegacy || !saved || saved.revisit !== undefined) return saved;
  return saved.offset > HEAD_BYTES ? { ...saved, revisit: true } : saved;
}

function canRestartLate(path: string, position: FilePosition | undefined): boolean {
  if (!position) return false;
  return position.revisit === true || path.endsWith(".zst");
}

/**
 * Reads the lines past a position, or all of them once the file no longer matches it.
 * @param path - Session file.
 * @param options - The caller's position, record hook and a parser factory.
 * @param options.position - Position from the previous read of this file.
 * @param options.onRecord - Gets the records of the read that counts, never of a discarded one.
 * @param options.open - Builds the parser from a saved state, or a fresh one.
 * @returns {Promise<SourceFileRead>} New messages and the next position.
 */
async function linesPast(path: string, options: LinesResume): Promise<SourceFileRead> {
  const position = await standing(path, linePosition(options));
  const held: SourceRecord[] = [];
  const late = options.onRecord && canRestartLate(path, position);
  const resumed = await readLines(path, {
    position: position ?? START,
    state: options.open(position?.state, late ? (record) => held.push(record) : options.onRecord),
  });
  if (resumed.held) {
    for (const record of held) options.onRecord?.(record);
    return { ...resumed.read, restarted: Boolean(options.position) && !position };
  }
  const fresh = await readLines(path, {
    position: START,
    state: options.open(undefined, options.onRecord),
  });
  return { ...fresh.read, restarted: true };
}

/** Where {@link resumeItems} picks a file up. */
interface ItemsResume extends Omit<SourceFileRead, "messages"> {
  /** First item the position didn't cover. */
  readonly start: number;
}

/**
 * @param options - Last position or initial seek.
 * @returns {ItemsResume} The same boundary, still waiting for a readable file.
 */
function unreadItems(options: Readonly<SourceResumeOptions>): ItemsResume {
  const end = startsAtEnd(options);
  const position = options.position ?? encodePosition(end ? END : START);
  return { start: 0, restarted: false, position, ...(end && { pendingEnd: true }) };
}

/**
 * Hash of every item a position covered, in a file read whole.
 * @param items - Native items in file order.
 * @param offset - Items already handed out.
 * @returns {string} The guard.
 */
function itemsGuard(items: readonly unknown[], offset: number): string {
  if (offset === 0) return "";
  const covered = JSON.stringify(items.slice(0, offset));
  return digest(Buffer.from(covered).toString("latin1"));
}

/**
 * Where a file read whole picks up: past the items an unchanged position covered.
 * @param items - Native items in file order, or none when the file didn't parse this time.
 * @param options - Position from the previous read of this file, or where a first read starts.
 * @returns {ItemsResume} First new item and the next position.
 */
export function resumeItems(
  items: readonly unknown[] | undefined,
  options: Readonly<SourceResumeOptions> = {},
): ItemsResume {
  if (!items) return unreadItems(options);
  const { position } = options;
  const next = encodePosition({ offset: items.length, guard: itemsGuard(items, items.length) });
  if (startsAtEnd(options)) return { start: items.length, restarted: false, position: next };
  const decoded = decodePosition(position);
  if (!decoded) return { start: 0, restarted: Boolean(position), position: next };
  const { offset, guard } = decoded;
  const held = offset <= items.length && itemsGuard(items, offset) === guard;
  return { start: held ? offset : 0, restarted: !held, position: next };
}
