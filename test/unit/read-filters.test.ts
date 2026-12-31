import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createMcpServer } from "../../src/mcp.ts";
import { readSession, type ReadParams } from "../../src/tool-operations.ts";

const directories: string[] = [];
const connections: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const CONTEXT = "context ".repeat(2000);
const GOOD = "ok ".repeat(3000);
const NOTES = "research/references/team-research.md";
const TRACE = `exit 1\n${"trace ".repeat(400)}`;

/* Claude: long context, two calls, one good and one failed result, an answer. */
function fixture(): ReadParams {
  const path = mkdtempSync(join(tmpdir(), "sessions-filters-"));
  directories.push(path);
  mkdirSync(join(path, "project"));
  const at = (minute: number) => `2026-03-01T10:0${minute}:00.000Z`;
  const records = [
    { type: "user", timestamp: at(0), message: { role: "user", content: CONTEXT } },
    {
      type: "assistant",
      timestamp: at(1),
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading two files." },
          { type: "tool_use", id: "call-read", name: "read", input: { path: NOTES } },
          { type: "tool_use", id: "call-bash", name: "bash", input: { command: "false" } },
        ],
      },
    },
    {
      type: "user",
      timestamp: at(2),
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-read", content: GOOD, is_error: false },
          { type: "tool_result", tool_use_id: "call-bash", content: TRACE, is_error: true },
          { type: "text", text: "injected reminder" },
        ],
      },
    },
    {
      type: "assistant",
      timestamp: at(3),
      message: { role: "assistant", content: [{ type: "text", text: "The command failed." }] },
    },
  ];
  writeFileSync(
    join(path, "project", "filters.jsonl"),
    records.map((record) => JSON.stringify(record)).join("\n"),
  );
  return { source: "claude", path, sessionId: "filters" };
}

describe("session read filters", () => {
  it("finds the failed result without rendering the large bodies around it", async () => {
    const result = await readSession({ ...fixture(), errorsOnly: true });
    const text = result.content[0]?.text ?? "";

    expect(text).toContain("[tool_result call-bash isError=true] exit 1");
    expect(text).not.toContain("context context");
    expect(text).not.toContain("ok ok");
    expect(text).not.toContain("injected reminder");
    expect(text.length).toBeLessThan(TRACE.length + 500);
    expect(result.details).toMatchObject({
      totalMessages: 4,
      returnedMessages: 1,
      matchedMessages: 1,
      matchedBlocks: 1,
    });
  });

  it("keeps roles, then narrows to block types, and ANDs them with errorsOnly", async () => {
    const params = fixture();
    const users = await readSession({ ...params, roles: ["user"], blockTypes: ["text"] });
    expect(users.details).toMatchObject({ returnedMessages: 2, matchedBlocks: 2 });
    expect(users.content[0]?.text).toContain("injected reminder");
    expect(users.content[0]?.text).not.toContain("exit 1");

    const none = await readSession({ ...params, roles: ["assistant"], errorsOnly: true });
    expect(none.details).toMatchObject({ returnedMessages: 0, matchedMessages: 0 });
    expect(none.content[0]?.text).toContain("No messages match the time bounds or filters");
  });

  it("pairs a matched call with the result that answers it in a later message", async () => {
    const result = await readSession({ ...fixture(), toolInputContains: NOTES, countOnly: true });
    const text = result.content[0]?.text ?? "";

    expect(text).toContain(
      "[2026-03-01T10:01:00.000Z] assistant message=1 blocks=1\n[2026-03-01T10:02:00.000Z] user message=2 blocks=0",
    );
    expect(text).not.toContain(NOTES.repeat(2));
    expect(text).not.toContain("ok ok");
    expect(result.details).toMatchObject({ matchedMessages: 2, matchedBlocks: 2, countOnly: true });

    const byName = await readSession({
      ...fixture(),
      toolNames: ["bash"],
      blockTypes: ["tool_result"],
    });
    expect(byName.content[0]?.text).toContain("[tool_result call-bash isError=true] exit 1");
    expect(byName.content[0]?.text).not.toContain("call-read");
  });

  it("opens a failed command at the message offset printed in a filtered tail", async () => {
    const params = fixture();
    const counts = await readSession({
      ...params,
      errorsOnly: true,
      countOnly: true,
      fromEnd: true,
      limit: 1,
    });
    const text = counts.content[0]?.text ?? "";
    const offset = /message=(\d+) blocks=1\b/u.exec(text)?.[1];
    expect(offset).toBe("2");
    expect(text).not.toContain("exit 1");

    const result = await readSession({ ...params, offset: Number(offset), limit: 1 });
    expect(result.content[0]?.text).toContain("[tool_result call-bash isError=true] exit 1");
  });

  it("counts a partial message once and leaves unseen matches for the next page", async () => {
    const params = { ...fixture(), roles: ["user"] as const, blockTypes: ["text"] as const };
    const first = await readSession({ ...params, maxChars: 1000 });
    expect(first.content[0]?.text).toContain("context context");
    expect(first.content[0]?.text).not.toContain("injected reminder");
    expect(first.details).toMatchObject({
      returnedMessages: 1,
      matchedMessages: 2,
      nextPosition: { message: 0, block: 0 },
    });

    const rest = await readSession({ ...params, position: first.details.nextPosition });
    expect(rest.content[0]?.text).toContain("injected reminder");
    expect(rest.details.returnedMessages).toBe(2);
  });

  it("continues a cut block under its native index", async () => {
    const params = { ...fixture(), errorsOnly: true, maxChars: 1000 };
    const first = await readSession(params);
    const next = first.details.nextPosition;
    expect(next?.message).toBe(2);
    expect(next?.block).toBe(1);

    const second = await readSession({ ...params, position: next });
    expect(second.content[0]?.text).toContain("trace trace");
    expect(second.content[0]?.text).not.toContain("ok ok");
    expect(second.details.matchedBlocks).toBe(1);
  });

  it("names a continuation into a block the filters leave out", async () => {
    await expect(
      readSession({
        ...fixture(),
        errorsOnly: true,
        position: { message: 2, block: 0, character: 3 },
      }),
    ).rejects.toThrow("The continuation block is not one the filters keep");
  });

  it("reads the newest matches from the end and still counts the whole session", async () => {
    const result = await readSession({
      ...fixture(),
      roles: ["assistant"],
      fromEnd: true,
      limit: 1,
    });
    expect(result.content[0]?.text).toContain("The command failed.");
    expect(result.content[0]?.text).not.toContain("Reading two files.");
    expect(result.details).toMatchObject({
      returnedMessages: 1,
      matchedMessages: 2,
      fromEnd: true,
    });
  });

  it("keeps a long filter out of the header, so the smallest budget still shows the match", async () => {
    const long = `${NOTES}${"x".repeat(1100)}`;
    const result = await readSession({ ...fixture(), toolInputContains: long, maxChars: 1000 });
    const text = result.content[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain(
      "[Filters: toolInputContains. The session has 0 messages, 0 blocks that match.",
    );

    const found = await readSession({ ...fixture(), toolInputContains: NOTES, maxChars: 1000 });
    expect(found.content[0]?.text).toContain("[tool_call read call-read]");
  });

  it("counts the indices past the first twenty in a count row", async () => {
    const path = mkdtempSync(join(tmpdir(), "sessions-filters-"));
    directories.push(path);
    mkdirSync(join(path, "project"));
    const content = Array.from({ length: 300 }, (_, index) => ({
      type: "text",
      text: `t${index}`,
    }));
    const record = {
      type: "assistant",
      timestamp: "2026-03-01T10:00:00.000Z",
      message: { role: "assistant", content },
    };
    writeFileSync(join(path, "project", "wide.jsonl"), JSON.stringify(record));
    const params = { source: "claude", path, sessionId: "wide", maxChars: 1000 };
    const result = await readSession({ ...params, blockTypes: ["text"], countOnly: true });
    expect(result.content[0]?.text).toContain(
      "blocks=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19 and 280 more",
    );
    expect(result.details.nextPosition).toBeUndefined();
  });

  it("caps filter lists for callers that skip the schema", async () => {
    const toolNames = Array.from({ length: 51 }, (_, index) => `tool${index}`);
    await expect(readSession({ ...fixture(), toolNames })).rejects.toThrow(
      "blockTypes and toolNames take at most 50 values each",
    );
  });

  it("refuses a role the normalized messages never carry", async () => {
    await expect(readSession({ ...fixture(), roles: ["system" as "user"] })).rejects.toThrow(
      "roles must be among user, assistant, tool",
    );
  });

  it("serves the same filtered text over MCP, which reads only content", async () => {
    const params = { ...fixture(), errorsOnly: true };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer();
    const client = new Client({ name: "filters-test", version: "1.0.0" });
    connections.push(client, server);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const response = await client.callTool({ name: "sessions_read", arguments: params });
    const text = (response.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(response.isError).not.toBe(true);
    expect(text).toContain("[Filters: errorsOnly. The session has 1 message, 1 block that match.");
    expect(text).toContain("exit 1");
  });
});
