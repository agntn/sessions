---
name: sessions-library
description: "Use @agntn/sessions in JavaScript or TypeScript to build a session picker, page through normalized messages or show the latest turns from a native archive."
license: MIT
compatibility: "Requires @agntn/sessions, a Node.js version matching its engines.node and local access to the chosen archive. The example runs as an ES module."
---

# Build a session picker

For a small archive, `create("claude").list()` gives you whole conversations. That's a lot of transcript for a dropdown. Use `createSource` for a page of summaries and read messages only for the selected row.

Run this as an `.mjs` file in a project with `@agntn/sessions` installed. It previews the newest Claude conversation in the current directory or below it.

```js
import { createSource, listSourceSessions, readSourceSessionTail } from "@agntn/sessions";

const source = createSource("claude");
if (!source.available()) throw new Error("Claude archive not found");

const page = await listSourceSessions(source, {
  offset: 0,
  limit: 10,
  range: { cwd: process.cwd() },
});
const [latest] = page.sessions;
if (latest) {
  const tail = await readSourceSessionTail(source, latest.id, { limit: 3 });
  for (const [i, message] of tail.messages.entries()) {
    console.log(tail.indices[i], message.role, message.timestamp);
  }
}
```

No rows? A project filter skips sessions without a recorded directory. That's different from a missing archive. For a custom location, pass `{ path }` as the second argument to `createSource`.

For the next summary page, advance `offset` by `page.sessions.length` and stop at `page.total`. For messages in forward order, call `readSourceSession(source, latest.id, { offset: 0, limit: 20 })` from the same package. Use `nextMessage` as the next offset until it's absent. Keep `range` unchanged. Filtered messages can sit hundreds of indices apart.

These limits bound what you retain. A source may still scan the archive on each call. Keep private message bodies out of logs.
