---
description: Show project tasks, search tasks and checkpoints, or inspect one task
---

Call the `task-board` tool once and map these arguments:

- empty: `action: "list"`.
- `done`: `action: "list"`, `status: "done"`.
- `list <status>`: `action: "list"`, `status: "<status>"`.
- `search <text>`: `action: "search"`, `query: "<text>"`.
- `events <ID>`: `action: "events"`, `id: "<ID>"`.
- `get <ID>`: `action: "get"`, `id: "<ID>"`.
- anything else: reply with `Usage: /task-board [list <status>|done|search <text>|events <ID>|get <ID>]`.

Arguments: `$ARGUMENTS`

Return the tool's `content` exactly as-is: no code fence, summary, translation or added commentary. If it fails because no project memory database exists, say so in one sentence.
