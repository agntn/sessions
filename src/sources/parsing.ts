import { createReadStream } from "node:fs";
import { pipeline, Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { constants, createZstdDecompress } from "node:zlib";
import type { Message, Usage, UsageCache } from "../core/types.ts";

/**
 * Parses untrusted JSON without leaking `any` into adapter code.
 *
 * @param text - Serialized JSON.
 * @returns {unknown} The parsed value, still requiring structural narrowing.
 */
export function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

/**
 * Returns whether an untrusted value is a non-null object record.
 *
 * @param value - Value to inspect.
 * @returns {boolean} Whether the value can be read as an object record.
 */
export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts a scalar native value to text without object default stringification.
 *
 * @param value - Untrusted native value.
 * @returns {string | undefined} Scalar text, or `undefined` for objects and nullish values.
 */
export function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return undefined;
}

/**
 * A reply's model as the harness wrote it. Other roles get none.
 *
 * @param role - Normalized role of the message.
 * @param native - Native fields.
 * @param native.id - Native model identifier.
 * @param native.provider - Native provider name.
 * @returns {Pick<Message, "model">} `model`, or nothing.
 */
export function modelOf(
  role: Message["role"],
  { id, provider }: { readonly id: unknown; readonly provider?: unknown },
): Pick<Message, "model"> {
  if (role !== "assistant" || typeof id !== "string" || !id.trim()) return {};
  return {
    model: typeof provider === "string" && provider.trim() ? { id, provider } : { id },
  };
}

/** Native token counts, already split the way {@link Usage} splits them. */
export interface UsageCounts {
  readonly input: unknown;
  readonly output: unknown;
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
  readonly reasoning?: unknown;
}

/**
 * A count a harness wrote, if it is one.
 * @param value - Untrusted native value.
 * @returns {number | undefined} A non-negative safe integer, or nothing.
 */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A request's counts as plain numbers, cache sides apart. */
export interface FlatCounts {
  readonly input: number;
  readonly output: number;
  readonly read: number;
  readonly write: number;
  readonly reasoning: number;
}

/**
 * The one place a {@link Usage} takes its shape: zero sides and zero reasoning stay out.
 * @param counts - Plain counts.
 * @returns {Usage | undefined} The usage, or nothing when the request spent nothing.
 */
export function usageFrom(counts: FlatCounts): Usage | undefined {
  const { input, output, read, write, reasoning } = counts;
  if (input + output + read + write === 0) return undefined;
  const cache: UsageCache = { ...(read && { read }), ...(write && { write }) };
  return { input, output, ...((read || write) && { cache }), ...(reasoning && { reasoning }) };
}

/**
 * A reply's usage. A request that counted nothing, say an aborted one, gets none.
 *
 * @param role - Normalized role of the message.
 * @param counts - Native counts.
 * @returns {Pick<Message, "usage">} `usage`, or nothing.
 */
export function usageOf(
  role: Message["role"],
  counts: Readonly<UsageCounts>,
): Pick<Message, "usage"> {
  const input = tokenCount(counts.input);
  const output = tokenCount(counts.output);
  if (role !== "assistant" || input === undefined || output === undefined) return {};
  const usage = usageFrom({
    input,
    output,
    read: tokenCount(counts.cacheRead) ?? 0,
    write: tokenCount(counts.cacheWrite) ?? 0,
    reasoning: tokenCount(counts.reasoning) ?? 0,
  });
  return usage ? { usage } : {};
}

/**
 * Parses one untrusted JSON object while treating malformed or scalar input as absent.
 *
 * @param text - Serialized JSON.
 * @returns {Readonly<Record<string, unknown>> | undefined} The parsed record when valid.
 */
export function parseJsonRecord(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed = parseJson(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const ZSTD_MAGIC = 0xfd2fb528;
/** Skippable frames take the 16 magics from this one up. */
const SKIPPABLE_MAGIC = 0x184d2a50;
const DICT_ID_BYTES = [0, 1, 2, 4] as const;
const CONTENT_SIZE_BYTES = [0, 2, 4, 8] as const;

/** What the cutter reads next in a zstd stream. */
type FramePart = "frame" | "block" | "checksum" | "other";

/** Cuts zstd bytes at frame ends, where Node before 26.10 stops a write. Reads headers only. */
class FrameCutter {
  #pending: Buffer = Buffer.alloc(0);
  #known = 0;
  #part: FramePart = "frame";
  #checksum = false;
  #frameEnds = false;

  /** The next read, which `cut()` takes in. */
  chunk: Buffer = Buffer.alloc(0);

  /** @yields {Buffer} Writes from `chunk` on, none crossing a frame end. */
  *cut(): Generator<Buffer> {
    this.#pending = Buffer.concat([this.#pending, this.chunk]);
    let out: Buffer[] = [];
    for (;;) {
      if (this.#known === 0 && !this.#next()) break;
      const take = Math.min(this.#known, this.#pending.length);
      out.push(this.#pending.subarray(0, take));
      this.#pending = this.#pending.subarray(take);
      this.#known -= take;
      if (this.#known > 0) break;
      if (!this.#frameEnds) continue;
      this.#frameEnds = false;
      yield Buffer.concat(out);
      out = [];
    }
    if (out.length > 0) yield Buffer.concat(out);
  }

  /** @returns {Buffer} What never made a whole header, for the decoder to refuse. */
  rest(): Buffer {
    return this.#pending;
  }

  /** @returns {boolean} Whether the next header was there to read. */
  #next(): boolean {
    if (this.#part === "checksum") return this.#endFrame(this.#checksum ? 4 : 0);
    if (this.#part === "block") return this.#block();
    if (this.#part === "other") return this.#endFrame(this.#pending.length);
    return this.#frame();
  }

  #frame(): boolean {
    if (this.#pending.length < 8) return false;
    const magic = this.#pending.readUInt32LE(0);
    if (magic === ZSTD_MAGIC) return this.#frameHeader(this.#pending[4] ?? 0);
    if ((magic & 0xfffffff0) >>> 0 !== SKIPPABLE_MAGIC) this.#part = "other";
    else this.#known = 8 + this.#pending.readUInt32LE(4);
    this.#frameEnds = this.#part === "frame";
    return this.#part === "frame" || this.#next();
  }

  /**
   * Header bytes as the descriptor sizes them.
   * @param descriptor - The frame header descriptor byte.
   * @returns {boolean} Always true.
   */
  #frameHeader(descriptor: number): boolean {
    const single = (descriptor & 0x20) !== 0;
    const sizeBytes = CONTENT_SIZE_BYTES[descriptor >> 6] ?? 0;
    const dictBytes = DICT_ID_BYTES[descriptor & 3] ?? 0;
    this.#known = 5 + (single ? 0 : 1) + dictBytes + (single && sizeBytes === 0 ? 1 : sizeBytes);
    this.#checksum = (descriptor & 4) !== 0;
    this.#part = "block";
    return true;
  }

  #block(): boolean {
    if (this.#pending.length < 3) return false;
    const header = this.#pending.readUIntLE(0, 3);
    const rle = ((header >> 1) & 3) === 1;
    this.#known = 3 + (rle ? 1 : header >> 3);
    if (header & 1) this.#part = "checksum";
    return true;
  }

  #endFrame(bytes: number): boolean {
    this.#known = bytes;
    this.#frameEnds = this.#part !== "other";
    if (this.#part === "checksum") this.#part = "frame";
    return bytes > 0 || this.#frameEnds;
  }
}

/**
 * Compressed bytes cut at frame ends.
 * @param path - Compressed file.
 * @param highWaterMark - Read size, when the caller wants small reads.
 * @yields {Buffer} Writes for one decoder.
 */
async function* frameWrites(path: string, highWaterMark?: number): AsyncGenerator<Buffer> {
  const file = createReadStream(path, highWaterMark === undefined ? {} : { highWaterMark });
  const cutter = new FrameCutter();
  try {
    for await (const chunk of file as AsyncIterable<Buffer>) {
      cutter.chunk = chunk;
      yield* cutter.cut();
    }
  } finally {
    file.destroy();
  }
  const rest = cutter.rest();
  if (rest.length > 0) yield rest;
}

/**
 * Decoded zstd bytes, every frame of them. A cut last frame keeps what came before it.
 * @param path - Compressed file.
 * @param highWaterMark - Read size, when the caller wants small reads.
 * @returns {Readable} The bytes.
 */
export function zstdChunks(path: string, highWaterMark?: number): Readable {
  return pipeline(
    Readable.from(frameWrites(path, highWaterMark)),
    createZstdDecompress({ finishFlush: constants.ZSTD_e_flush }),
    () => {},
  );
}

/**
 * Streams JSONL split on `\n` alone, since readline also cuts at the U+2028 JSON leaves raw.
 *
 * @param path - JSONL file to read, zstd compressed when it ends in `.zst` or `.zstd`.
 * @param highWaterMark - Smaller reads for a caller that may stop after the header.
 * @yields {string} Each line without its `\n`; an empty last line is skipped.
 */
export async function* jsonlLines(path: string, highWaterMark?: number): AsyncGenerator<string> {
  const input: AsyncIterable<Buffer> & Partial<Pick<Readable, "destroy">> = /\.zstd?$/u.test(path)
    ? zstdChunks(path, highWaterMark)
    : createReadStream(path, highWaterMark === undefined ? {} : { highWaterMark });
  const decoder = new StringDecoder("utf8");
  let pending = "";
  try {
    for await (const chunk of input) {
      const parts = decoder.write(chunk).split("\n");
      const tail = parts.pop() ?? "";
      for (const part of parts) {
        yield pending + part;
        pending = "";
      }
      pending += tail;
    }
    const last = pending + decoder.end();
    if (last) yield last;
  } finally {
    input.destroy?.();
  }
}
