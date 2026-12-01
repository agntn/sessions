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
 * Locations are read one after another in the given order, so message indices stay stable between
 * calls. A listing falls back to scanning `read()`, since a native summary window can't page
 * across two stores. Activity and directory pruning stay off, because one location can't prove a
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

/**
 * Messages from every location, in location order.
 * @param parts - Adapters, one per location.
 * @param options - Filters passed to each adapter unchanged.
 * @yields {Message} Each message.
 */
async function* readAll(
  parts: readonly Readonly<Source>[],
  options?: SourceReadOptions,
): AsyncGenerator<Message> {
  for (const part of parts) {
    if (part.available()) yield* part.read(options);
  }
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
