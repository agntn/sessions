import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { jsonlLines } from "../../src/sources/parsing.ts";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/* One zstd frame per text, the way dsh flushes, as base64. */
function frames(...texts: readonly string[]): string {
  return Buffer.concat(texts.map((text) => zstdCompressSync(text))).toString("base64");
}

/* A skippable frame, which carries no lines, as base64. */
function skippable(size: number): string {
  const frame = Buffer.alloc(8 + size);
  frame.writeUInt32LE(0x184d2a53, 0);
  frame.writeUInt32LE(size, 4);
  return frame.toString("base64");
}

/* Every line of a compressed base64 file, read in steps of this many bytes. */
async function lines(base64: string, highWaterMark?: number, slow = false): Promise<string[]> {
  directory ??= mkdtempSync(join(tmpdir(), "sessions-jsonl-"));
  const path = join(directory, "log.jsonl.zstd");
  writeFileSync(path, base64, { encoding: "base64" });
  const out: string[] = [];
  for await (const line of jsonlLines(path, highWaterMark)) {
    out.push(line);
    if (slow) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return out;
}

describe("jsonlLines over zstd frames", () => {
  it.each([undefined, 1, 7])("reads every frame with reads of %s bytes", async (size) => {
    expect(await lines(frames("a\n", "bb\n", "ccc\n"), size)).toEqual(["a", "bb", "ccc"]);
  });

  it("reads past checksummed and skippable frames", async () => {
    const checked = zstdCompressSync("a\n", { params: { [constants.ZSTD_c_checksumFlag]: 1 } });

    const log = Buffer.concat([
      checked,
      ...[skippable(5), frames("b\n")].map((part) => Buffer.from(part, "base64")),
    ]);

    expect(await lines(log.toString("base64"), 3)).toEqual(["a", "b"]);
  });

  it("keeps every whole line before a cut last frame, however slow the reader", async () => {
    const records = Array.from({ length: 300 }, (_, index) => `${index} ${"p".repeat(200)}\n`);
    const log = Buffer.from(frames(...records), "base64");

    const read = await lines(log.subarray(0, -5).toString("base64"), 4096, true);

    expect(read.slice(0, 299)).toEqual(records.slice(0, 299).map((record) => record.trim()));
  });

  it("reads a frame whose blocks span many reads", async () => {
    const long = randomBytes(300_000).toString("base64");

    expect(await lines(frames(`${long}\n`, "z\n"), 4096)).toEqual([long, "z"]);
  });
});
