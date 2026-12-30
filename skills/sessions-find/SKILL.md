---
name: sessions-find
description: "Find a past coding conversation with @agntn/sessions when the session ID or harness is unknown. Use a project directory, time window or agent ID to narrow the search."
license: MIT
compatibility: "Requires local session data and either the sessions CLI from @agntn/sessions or its sessions_list tool."
---

# Find the right conversation

Start in the project directory. With `sessions_list`, pass its absolute path as `cwd` and set `lastHours` to 24 for the past day. No need to guess the harness.

```sh
sessions list --cwd "$PWD" --last-hours 24
```

The rows run newest first. Check the directory and last activity against the request, then the owner and snippet. A snippet is usually the opening prompt. Five chats that start with “continue” are still five different chats.

- Too many matches? Use the ID from `owner=` with `--owner`. To page back, keep the filters and use the returned `--offset` with the printed time bounds instead of `--last-hours`. Otherwise the window moves between calls.
- Nothing here? The directory filter includes subdirectories but drops sessions with no recorded directory. If the request covers those too, retry without `--cwd` for the relevant source. Check `sessions sources` or `sessions_sources` if the store itself seems missing.
- Archive elsewhere? Pair `--path` with a single `--source`. Check `sessions list --help` for the kind of path that source expects.

Keep the source name and exact ID together for `sessions_read` or `sessions read`. If two rows still fit, ask which one to open. Leave unrelated snippets out of the answer.
