---
name: backlog-management
description: Token-efficient task tracking and durable Knowledge Items through SQLite Froggy Brain (schema v6) or an explicitly chosen external tracker.
---

# Backlog Management

Use tracking to coordinate, resume, and verify delivery — never as a run-by-run prose journal.

## Source of truth

Default to `.opencode/memory/memory.db` shared across canonical worktrees via `task-board`, `knowledge`, and `memory-overview` (unless Linear/Trello is explicitly requested, in which case discover its MCP tools first and never maintain two authoritative backlogs).

## Four-layer memory model (schema v6)

1. **Core rules (`knowledge` with `pinned: true`, max 15):** project-wide invariants exposed at L0 in `memory-overview`. Keep them in one place; never copy them into task descriptions.
2. **Task working state (`task-board save`/`edit`):** strictly the *present* state (`summary` <= 240 chars, `description` <= 4,000 chars, latest-only `refs` for `branch`/`workspace`/`baseSha`/`sessionID`/`evidencePaths`). Use `parentId` to link sub-tickets instead of cramming an entire epic into one task. Marking `status: "done"` automatically archives the task out of active views.
3. **Cold checkpoint log (`task-board log` / `events`):** append-only O(1) audit trail (`kind`: `delivery|review|build|decision|blocker|note`, `summary` <= 500 chars, `sha`, `sessionID`, `evidencePath`). Never loaded by `task-board get`; searchable in <1 ms via `task-board search`. Log every review verdict, validated SHA, build artifact, and workspace cleanup here.
4. **Knowledge Items (`knowledge`):** durable technical conclusions (<= 5,000 chars) with a trigger-ready `summary` ("conclusion + when to read"), `sources` for file paths, and `status: "superseded"` + `supersededBy` when replaced.

## Progressive disclosure & ownership

- **Mandatory first step:** call `memory-overview` once on start/resume/compaction (<1.2k tokens), then `search`/`get` only what you need. Check `~tok` size badges before calling `get`; use `grep` on large legacy records.
- **Direct task writes:** `orchestrator`, `product-owner`, and `build` write `task-board` directly (`save`, `edit`, `log`, `restore`) — no `memory-manager` round-trip for tasks.
- **On-demand knowledge curation:** delegate durable `knowledge` updates and `/memory-review` applications to `memory-manager` on the `normal` (economy) model pool. Ask *what future decision this changes* before curating; passing tests or status transitions alone are not knowledge.
- **Workers stay read-only** on project memory and return concise evidence + file paths.
- **Recovery & backups:** `history` retains current + 1 previous version (`restore` writes a new version). `memory-backup` verifies a standalone copy and prunes older manual backups beyond `keep` (default 3). Memory stays local and uncommitted.
