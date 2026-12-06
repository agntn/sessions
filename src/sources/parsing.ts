import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { pipeline, Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createZstdDecompress, zstdCompressSync, zstdDecompressSync } from "node:zlib";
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

let everyFrame: boolean | undefined;

/** @returns {boolean} Whether a zstd decoder reads past the first frame, as Node does from 26.10. */
function decodesEveryFrame(): boolean {
  everyFrame ??=
    zstdDecompressSync(Buffer.concat([zstdCompressSync("a"), zstdCompressSync("b")])).length === 2;
  return everyFrame;
}

/**
 * One frame per decoder, from the file read once, for a Node that stops at the first frame.
 * @param path - Compressed file.
 * @yields {Buffer} Decoded bytes of every frame, in order.
 */
async function* frameByFrame(path: string): AsyncGenerator<Buffer> {
  const bytes = await readFile(path);
  for (let start = 0; start < bytes.length;) {
    const decompress = createZstdDecompress();
    const output = pipeline(Readable.from([bytes.subarray(start)]), decompress, () => {});
    yield* output as AsyncIterable<Buffer>;
    if (decompress.bytesWritten === 0) return;
    start += decompress.bytesWritten;
  }
}

/**
 * Decoded zstd bytes, every frame of them.
 * @param path - Compressed file.
 * @param highWaterMark - Read size, when the caller wants small reads.
 * @returns {AsyncIterable<Buffer> & Partial<Pick<Readable, "destroy">>} The bytes.
 */
function zstdChunks(
  path: string,
  highWaterMark?: number,
): AsyncIterable<Buffer> & Partial<Pick<Readable, "destroy">> {
  if (!decodesEveryFrame()) return frameByFrame(path);
  const file = createReadStream(path, highWaterMark === undefined ? {} : { highWaterMark });
  return pipeline(file, createZstdDecompress(), () => {});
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
