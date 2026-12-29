# @agntn/sessions

[![npm version](https://npmx.dev/api/registry/badge/version/@agntn/sessions)](https://npmx.dev/package/@agntn/sessions)
[![npm downloads](https://npmx.dev/api/registry/badge/downloads/@agntn/sessions)](https://npmx.dev/package/@agntn/sessions)
[![license](https://npmx.dev/api/registry/badge/license/@agntn/sessions)](https://npmx.dev/package/@agntn/sessions)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/agntn/sessions)

📚 Read conversations from fourteen AI coding harnesses through one TypeScript API. Your agent can read them too.

## Why?

The conversation you need is in another harness. Of course it is. `@agntn/sessions` reads each native store where it already sits and returns the same `Session`, `Message` and `Block` shapes. Build your viewer, export, or index without collecting parsers as a side hobby.

## ✨ Features

- 🧩 **Fourteen harnesses, one shape.** Stop juggling fourteen session formats.
- 🤖 **Agents included.** Read-only tools, written once and wired into five hosts.
- 📖 **Bounded reads.** Continue where you left off, even in the middle of a block.
- 📁 **Directory filter.** Match a working directory and everything below it with `cwd`.
- 🚦 **Honest errors.** Tool results keep the harness's own `isError`. No flag means unknown, not success.
- 🛑 **Visible stops.** A Pi, OMP, Vibe, Hermes, Antigravity or DeepSeek Harness turn that ended early says so: `[stop error] Connection error.`
- 🧾 **No paying twice.** `knownToolResults` swaps output you already read for digest references.

## 📦 Install

```bash
pnpm add @agntn/sessions
```

You'll need Node.js 26 or later.

## 🚀 First call

Want to see what happened in the last day? Run this:

```bash
npx @agntn/sessions list --last-hours 24
```

```tsv
Sources: claude. Last activity: since=2026-11-24T16:41:41.269Z (inclusive). Reuse these bounds instead of lastHours when paging.
claude	7f3c2a10-5b8e-4d21-9c6a-0e4f1b2d3a91	4 messages	2026-11-25T16:02:40.935Z	/work/shop	Why is CI red again?
```

After a local install, `pnpm exec sessions` gives you the bare `sessions` command below. Or run `pnpm add -g @agntn/sessions` once and keep it around.

```bash
sessions read claude 7f3c2a10-5b8e-4d21-9c6a-0e4f1b2d3a91
```

```text
[2026-11-25T15:59:40.935Z] user
Why is CI red again?

[2026-11-25T16:00:40.935Z] assistant
[tool_call Bash toolu_1] {"command":"pnpm test"}

[2026-11-25T16:01:40.935Z] user
[tool_result toolu_1 isError=true] FAIL test/cart.test.ts > applies the discount
expected 90 to be 81

[2026-11-25T16:02:40.935Z] assistant
The discount gets applied twice. Fixing `applyDiscount`.
```

No key and no config. It reads what's already on disk. And yes, CI had a point.

## 🧠 Library

```js
import { create } from "@agntn/sessions";

const reader = create("claude");
if (reader.available()) {
  for (const session of await reader.list()) {
    console.log(session.id, session.updatedAt, session.messages.length);
  }
}
```

And you're off. Moved your archive? Pass `create("claude", { path: "/custom/claude/projects" })`. Spread over a few folders? `paths` reads them all. Mind the archive size, though. `list()` hauls every message into memory. For big ones, `listSourceSessions` and `readSourceSession` read a page at a time. Only after the newest messages? `readSourceSessionTail` skips the paging.

Waiting for the next reply? No need to catch up on yesterday. Call `createSource("claude").resume(path, { from: "end" })` and pass the returned `position` to the next `resume(path, { position })`. With Codex, a skipped turn can leave the model unknown until the next `turn_context`.

`pendingEnd: true`? Even the next reply could count as yesterday. Pass `position` to skip the first readable snapshot, or call `resume(path)` to keep the whole chat.

Which harness was that again? `await lastSession(process.cwd())` finds the latest session here or below, even if it lives in a database.

More in the [public exports](./src/index.ts), [window types](./src/tool-reader.ts), [session contract](./src/core/session.ts) and [message types](./src/core/types.ts).

## 🗂️ Which harnesses?

| Harness          | Source name   |
| ---------------- | ------------- |
| Antigravity CLI  | `antigravity` |
| Claude Code      | `claude`      |
| Codex            | `codex`       |
| DeepSeek Harness | `dsh`         |
| Gemini CLI       | `gemini`      |
| Grok             | `grok`        |
| Hermes Agent     | `hermes`      |
| Mastra           | `mastra`      |
| Mistral Vibe     | `vibe`        |
| OMP              | `omp`         |
| OpenBot          | `openbot`     |
| OpenClaw         | `openclaw`    |
| OpenCode         | `opencode`    |
| Pi               | `pi`          |

OpenBot keeps no tool calls. Each message's `context` names the `providerSessionId` instead, so hand it to the `codex` or `claude` reader. Vibe and DeepSeek Harness subagent runs show up as sessions of their own. Overrides and parsers live in the [source registry](./src/sources/index.ts).

## 🤖 Agent tools

The same read-only tools in MCP, [Pi](https://pi.dev), [OMP](https://omp.sh), the AI SDK and the CLI:

| Tool               | What you get                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `sessions_sources` | Supported harnesses and local data availability                                                     |
| `sessions_list`    | Session IDs, message counts, last activity, working directories, owners, and snippets, newest first |
| `sessions_read`    | A bounded message window from one exact session ID                                                  |
| `sessions_skills`  | One skill listing as Claude saw it, in recorded order                                               |

One `sessions_list` call with `{ "lastHours": 24 }` covers every available harness. Read the interesting conversation, not the whole haystack. Same prompt in four repos? Four identical snippets. A fine collection of mystery twins. Filter with `{ "cwd": "/work/project" }`. Sessions without a recorded directory never match.

`sessions skills SESSION_ID` or `readClaudeSkillListing(sessionId)` reads the menu, not the order. A listing doesn't say which skills Claude opened. No record? The tool reports `unknown`, the library returns `undefined`.

Set `maxChars` to fit the whole JSON reply in the tool (minimum 1,000). The library counts only the listing text. To continue, pass `next.listing` and `next.offset` as `--listing` and `--offset` or spread `next` into the library options.

### MCP

```json
{
  "mcpServers": {
    "sessions": {
      "command": "npx",
      "args": [
        "-y",
        "-p",
        "@agntn/sessions",
        "-p",
        "@modelcontextprotocol/server",
        "sessions",
        "mcp"
      ]
    }
  }
}
```

The server speaks stdio and works with 2025 and 2026 MCP clients. For your own transport, take `createMcpServer()` from `@agntn/sessions/mcp`. Running `sessions mcp` locally? Add `@modelcontextprotocol/server` yourself. Library users don't have to carry a server they never start.

### Pi and OMP

```bash
pi install npm:@agntn/sessions
omp install @agntn/sessions
```

Both load the [same tool definitions](./src/tools.ts) as MCP and the CLI.

Picking up where you left off? Pi and OMP add `last_session` to the prompt when they find a previous conversation here or in a subdirectory. It gives the agent a `sessions_read` call, not the transcript. OMP subagents skip it.

### AI SDK

One import gives your `generateText` loop all the session tools. No wrappers.

```bash
pnpm add @agntn/sessions ai @ai-sdk/anthropic
```

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { sessionsAiTools } from "@agntn/sessions/ai";
import { generateText, isStepCount } from "ai";

const { text } = await generateText({
  model: anthropic("claude-sonnet-5-5"),
  tools: sessionsAiTools,
  stopWhen: isStepCount(5),
  prompt: "What was I working on yesterday?",
});
```

Your model can catch up on yesterday's conversations with other models. It gets the same text an MCP client reads. All the tools only read, so none waits for approval.

### CLI

```bash
sessions list --source pi --last-hours 24 --limit 500
sessions read pi SESSION_ID --max-chars 4000
sessions list --sources '["pi","codex"]' --json
```

Your terminal prints exactly what the model gets from the tool. Agent says a session doesn't exist? Check it yourself with the same call. Prefer structured details? Pass `--json`.

Collecting sessions, not pages? `sessions list` and `sessions_list` default to 20 summaries. Ask for up to 500 to cut down on repeat scans. Each page still reads the source. Look above the first row for the next `offset`, even if the client clips the tail.

### Long sessions

Copy the returned `position` to continue, and set `maxChars` to fit your budget. `since` and `until` cut a time window. Pass `knownToolResults` to swap tool output you already read for digest references. Every limit is in the [tool schemas](./src/tools.ts).

Just catching up? Set `fromEnd` for the last `limit` messages, oldest first. No counting, no offset arithmetic, and a session that's still growing can't move the tail on you.

A failed command buried in a 17 MB transcript? Skip the scrolling with `errorsOnly` and `countOnly`, then jump straight to it. `roles` and `toolNames` cut a read down the same way.

Session text can contain private data. Only connect clients you trust with it.

## 🚫 Just the reader

No database of its own, no sync cursors, watchers, search, analytics or long-term agent memory. Your application owns storage, indexing, rendering and export. Reading a conversation also doesn't resume it in the original harness.

## 🛠️ Development

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.mjs --help
```

```bash
pnpm fmt        # Format and apply lint fixes
pnpm lint       # Check lint and formatting
pnpm typecheck  # Check the library and extensions
pnpm test:run   # Run the fixture and integration tests
```

Adding a harness? Start with the [adapter contract](./CONTRIBUTING.md#adapters) and [parser tests](./test/unit). Keep native format quirks in the adapter, not in your caller.

## 💛 Thanks

Built with support from [Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) and [Codex for Open Source](https://developers.openai.com/community/codex-for-oss). More room to build things like this. Much appreciated.

## 📄 License

[MIT](./LICENSE)
