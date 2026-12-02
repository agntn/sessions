import type {
  Message,
  Source,
  SourceFile,
  SourceFileRead,
  SourceReadOptions,
  SourceResumeOptions,
} from "../core/types.ts";

/**
 * One source over several native locations, each read by its own single-path adapter.
 *
 * Locations are interleaved by message time, each keeping its own order, so a session split
 * between an archive and a live folder reads oldest first whichever one comes first in `paths`.
 * A listing falls back to scanning `read()`, since a native summary window can't page across
 * two stores. Activity and directory pruning stay off, because one location can't prove a
 * session that also lives in another ended early.
 *
 * @param parts - Adapters of one harness, one per location.
 * @returns {Source} A source reading every location.
 */
export function mergedSource(parts: readonly Readonly<Source>[]): Source {
  const [first] = parts;
  if (!first) throw new RangeError("A merged source needs at least one location");
  const merged: Source = {
    name: first.name,
    available: () => parts.some((part) => part.available()),
    read: (options?: SourceReadOptions) => readAll(parts, wholeSessions(options)),
  };
  if (parts.every((part) => part.files !== undefined)) merged.files = () => filesOf(parts);
  /** Every part is the same adapter, so the first one reads the directory of any file. */
  const { directory } = first;
  if (directory !== undefined) {
    merged.directory = (path: string): Promise<string | undefined> => directory.call(first, path);
  }
  /** Every adapter resumes from the file path alone, so the first one serves files of all. */
  const { resume } = first;
  if (resume !== undefined) {
    merged.resume = (path: string, options?: SourceResumeOptions): Promise<SourceFileRead> =>
      resume.call(first, path, options);
  }
  return merged;
}

/**
 * Drops the filters an adapter answers by pruning sessions; the listing applies them after merging.
 * @param options - Filters from the caller.
 * @returns {SourceReadOptions | undefined} The session id and record hook only.
 */
function wholeSessions(options?: SourceReadOptions): SourceReadOptions | undefined {
  if (options === undefined) return undefined;
  return {
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.onRecord === undefined ? {} : { onRecord: options.onRecord }),
  };
}

/** One location's stream and the message it would hand out next. */
interface Head {
  readonly stream: AsyncGenerator<Message>;
  message: Message;
}

/**
 * Messages from every location, the earliest pending one first; ties go to the location listed first.
 * @param parts - Adapters, one per location.
 * @param options - Filters passed to each adapter.
 * @yields {Message} Each message.
 */
async function* readAll(
  parts: readonly Readonly<Source>[],
  options?: SourceReadOptions,
): AsyncGenerator<Message> {
  const streams = parts.filter((part) => part.available()).map((part) => part.read(options));
  try {
    const heads: Head[] = [];
    for (const stream of streams) {
      const first = await stream.next();
      if (!first.done) heads.push({ stream, message: first.value });
    }
    while (heads.length > 0) {
      const index = earliest(heads.map((head) => head.message.timestamp));
      const head = heads[index];
      if (!head) return;
      yield head.message;
      const next = await head.stream.next();
      if (next.done) heads.splice(index, 1);
      else head.message = next.value;
    }
  } finally {
    await Promise.allSettled(streams.map(async (stream) => stream.return(undefined)));
  }
}

/**
 * Position of the earliest time, the first one on a tie.
 * @param times - Time of each pending message, in location order.
 * @returns {number} Its index.
 */
function earliest(times: readonly number[]): number {
  let best = 0;
  for (const [index, time] of times.entries()) {
    if (time < (times[best] ?? Infinity)) best = index;
  }
  return best;
}

/**
 * Session files from every location, oldest write first like a single adapter lists them.
 * @param parts - Adapters, one per location, each with `files()`.
 * @returns {Promise<SourceFile[]>} All files.
 */
async function filesOf(parts: readonly Readonly<Source>[]): Promise<SourceFile[]> {
  const lists = await Promise.all(parts.map(async (part) => (await part.files?.()) ?? []));
  return lists.flat().toSorted((left, right) => left.mtime - right.mtime);
}
