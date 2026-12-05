import { describe, expect, it } from "vite-plus/test";
import type {
  Message,
  Source,
  SourceReadOptions,
  SourceSummaryWindow,
} from "../../src/core/types.ts";
import {
  listSourceSessions,
  readSourceSession,
  readSourceSessionTail,
} from "../../src/tool-reader.ts";

function message(
  sessionId: string,
  fields: Readonly<Pick<Message, "role" | "timestamp">> & { readonly text: string },
): Message {
  const { role, timestamp, text } = fields;
  return {
    source: "fixture",
    sessionId,
    role,
    timestamp,
    date: "2026-01-01",
    blocks: [{ type: "text", text }],
  };
}

class FixtureSource implements Source {
  readonly name = "fixture";
  readonly messages: Message[] = [];
  readOptions: SourceReadOptions | undefined;

  available(): boolean {
    return true;
  }

  async *read(options?: SourceReadOptions): AsyncGenerator<Message> {
    this.readOptions = options;
    yield* this.messages;
  }
}

describe("tool session reader", () => {
  it("groups streamed messages into a bounded summary page", async () => {
    const source = new FixtureSource();
    source.messages.push(
      message("older", { role: "assistant", timestamp: 30, text: "fallback" }),
      message("newer", { role: "user", timestamp: 40, text: "# AGENTS.md instructions for /tmp" }),
      message("older", { role: "user", timestamp: 10, text: "actual question" }),
      message("newer", { role: "assistant", timestamp: 50, text: "useful reply" }),
    );

    const result = await listSourceSessions(source, { offset: 0, limit: 1 });

    expect(result).toEqual({
      total: 2,
      sessions: [
        {
          id: "newer",
          source: "fixture",
          createdAt: 40,
          updatedAt: 50,
          messageCount: 2,
          snippet: "useful reply",
        },
      ],
    });
  });

  it("uses a bounded native summary projection when available", async () => {
    const source = new FixtureSource() as FixtureSource & {
      summaryWindow(offset: number, limit: number): Promise<SourceSummaryWindow>;
    };
    source.summaryWindow = async (offset, limit) => {
      expect({ offset, limit }).toEqual({ offset: 20, limit: 10 });
      return {
        total: 30,
        sessions: [
          {
            id: "native",
            source: "fixture",
            createdAt: 1,
            updatedAt: 2,
            messageCount: 3,
            snippetText: `  compact\nthis ${"x".repeat(100)}`,
          },
        ],
      };
    };

    const result = await listSourceSessions(source, { offset: 20, limit: 10 });

    expect(result.total).toBe(30);
    expect(result.sessions[0]?.snippet).toHaveLength(80);
    expect(result.sessions[0]?.snippet?.startsWith("compact this")).toBe(true);
    expect(source.readOptions).toBeUndefined();
  });

  it("hands the listing directory and activity bound to the source", async () => {
    const source = new FixtureSource();
    source.messages.push({
      ...message("here", { role: "user", timestamp: 5, text: "hi" }),
      context: { cwd: "/work/app" },
    });

    const result = await listSourceSessions(source, {
      offset: 0,
      limit: 10,
      range: { since: 1, cwd: "/work/app" },
    });

    expect(source.readOptions).toEqual({ activeSince: 1, cwd: "/work/app" });
    expect(result.sessions.map((session) => session.id)).toEqual(["here"]);
  });

  it("excludes invalid timestamps only for filtered reads", async () => {
    const source = new FixtureSource();
    source.messages.push(
      message("wanted", { role: "user", timestamp: NaN, text: "invalid" }),
      message("wanted", { role: "user", timestamp: Infinity, text: "infinite" }),
      message("wanted", { role: "user", timestamp: 9e15, text: "outside Date" }),
      message("wanted", { role: "user", timestamp: 2, text: "valid" }),
    );
    expect(
      (await readSourceSession(source, "wanted", { offset: 0, limit: 10 })).messages,
    ).toHaveLength(4);
    const filtered = await readSourceSession(source, "wanted", {
      offset: 0,
      limit: 10,
      range: { since: 0 },
    });
    expect(filtered.indices).toEqual([3]);
    expect(filtered.total).toBe(4);
  });

  it("keeps only the requested message window while counting the exact session", async () => {
    const source = new FixtureSource();
    source.messages.push(
      message("other", { role: "user", timestamp: 1, text: "ignore" }),
      message("wanted", { role: "user", timestamp: 2, text: "first" }),
      message("wanted", { role: "assistant", timestamp: 3, text: "second" }),
      message("wanted", { role: "assistant", timestamp: 4, text: "third" }),
    );

    const result = await readSourceSession(source, "wanted", { offset: 1, limit: 1 });

    expect(source.readOptions).toEqual({ sessionId: "wanted" });
    expect(result.total).toBe(3);
    expect(result.messages.map((item) => item.blocks[0]?.text)).toEqual(["second"]);
  });
  it("keeps the newest matching messages under their original indices", async () => {
    const source = new FixtureSource();
    source.messages.push(
      message("wanted", { role: "user", timestamp: 1, text: "one" }),
      message("other", { role: "user", timestamp: 2, text: "ignore" }),
      {
        ...message("wanted", { role: "user", timestamp: 3, text: "guessed" }),
        timestampSource: "file",
      },
      message("wanted", { role: "assistant", timestamp: 4, text: "two" }),
      message("wanted", { role: "user", timestamp: 5, text: "three" }),
      message("wanted", { role: "assistant", timestamp: 6, text: "four" }),
    );

    const last = await readSourceSessionTail(source, "wanted", { limit: 2 });
    expect(source.readOptions).toEqual({ sessionId: "wanted" });
    expect(last).toEqual({
      total: 5,
      messages: [source.messages[4], source.messages[5]],
      indices: [3, 4],
      inferredExcluded: 0,
    });

    const bounded = await readSourceSessionTail(source, "wanted", {
      limit: 3,
      range: { until: 5 },
    });
    expect(bounded.indices).toEqual([0, 2, 3]);
    expect(bounded.inferredExcluded).toBe(1);

    const short = await readSourceSessionTail(source, "wanted", { limit: 50, range: { since: 4 } });
    expect(short.messages.map((item) => item.blocks[0]?.text)).toEqual(["two", "three", "four"]);
    expect(short.inferredExcluded).toBe(0);

    source.messages.push(message("wanted", { role: "user", timestamp: 7, text: "five" }));
    expect((await readSourceSessionTail(source, "wanted", { limit: 2 })).indices).toEqual([4, 5]);
    await expect(readSourceSessionTail(source, "wanted", { limit: 0 })).rejects.toThrow(RangeError);
  });
});
