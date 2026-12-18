# Project memory (Froggy Brain — Schema v6)

Froggy stores project memory in a single local SQLite database shared across worktrees (`<canonical-project>/.opencode/memory/memory.db`), structured into **four distinct lifetimes** so active context stays compact while keeping full audit traceability:

```mermaid
flowchart LR
    C["Coordinators\n(orchestrator / product-owner / build)"] -->|"1-call direct task writes\n(<=4k working state)"| T[(tasks L1)]
    C -->|"O(1) append-only log\n(SHAs, reviews, builds)"| E[(task_events L2 cold)]
    C -.->|"On-demand durable learnings\n(normal/economy model)"| M[memory-manager]
    M -->|"Curated KIs <=5k\n(summary triggers, pinned, supersededBy)"| K[(knowledge L0/L2)]
    A[All agents] -->|"1. memory-overview L0 (<1.2k tok)\n2. search/list (~tok badges)\n3. targeted get/grep/events"| T
    A -->|read| K
    A -->|read/search| E
```

## Four-layer memory model

### 1. Core rules (`knowledge` with `pinned: true`)
Project-wide invariants (up to 15 active entries) shown directly at L0 in `memory-overview`. Keep global constraints, routing rules, and workspace policies in one pinned entry instead of copying them into task descriptions.

### 2. Task working state (`task-board`)
A task holds **only its present operational state**:
- `id`, `title` (≤ 200 chars), `summary` (≤ 240 chars, 1-line L0 index), `status` (`todo`, `in-progress`, `review`, `blocked`, `done`), optional `parentId` (for sub-tasks), and `description` (**soft warning at 2,500 chars, hard budget at 4,000 chars**).
- `refs` (latest-only structured JSON, merged on update, empty string/null clears a field): `branch`, `workspace`, `baseSha`, `sessionID`, `evidencePaths` (up to 10 paths).
- Marking a task `status: "done"` **automatically archives** it (`archived_at`) out of active lists while keeping it searchable via `task-board search` or `status: "done"`. Reopening clears `archived_at`.

### 3. Cold checkpoint log (`task-board log` / `events`)
Append-only O(1) episodic trail stored in `task_events` (`kind`: `delivery`, `review`, `build`, `decision`, `blocker`, `note`; `summary` ≤ 500 chars; optional `sha`, `sessionID`, `evidencePath`):
- `task-board log` requires **no prior read, no `expectedVersion`, and no subagent delegation** (~150 tokens).
- `task-board get` never dumps the full log — it shows only the count plus the latest 3 events as 1-liners.
- `task-board events` paginates history on demand, and `task-board search` runs FTS5 BM25 across both `tasks` and `task_events` (including exact commit SHAs, session IDs, and `.audit/` paths) in <1 ms.

### 4. Knowledge Items (`knowledge`)
Durable, reusable project lessons organized by topic:
- `summary` (≤ 240 chars): actionable takeaway **plus when-to-read triggers**, displayed at L0 in `memory-overview`, `list`, and `search`.
- `content` (**soft warning at 3,000 chars, hard budget at 5,000 chars**): conclusions, conditions, pitfalls, and recovery steps — never checkpoint chronologies. Creating/updating knowledge warns if many long SHAs or `ses_*` IDs appear inline, and returns up to 3 `similarEntries` via FTS5 on creation to prevent duplicates.
- `sources` (up to 8 file paths/links): separates provenance from prose.
- `status` (`active` | `superseded`) + `supersededBy`: replaces obsolete entries cleanly instead of appending supersession ladders. Superseded entries are excluded from default lists/searches (`includeSuperseded: true` inspects them).

## Progressive disclosure (L0 → L1 → L2) & token discipline

1. **L0 — `memory-overview`**: returns a compact **Brain Brief** (<1,200 tokens): task counts (active + archived), pinned core rules, top 10 active tasks, knowledge topics, recent knowledge triggers, and a **zero-token SQL Health report** (oversized records, stale active tasks >7 days, accumulated backups).
2. **L1 — paginated discovery with `~tok` badges**: `task-board list` (default 25), `task-board search` (default 10), `knowledge list` (default 25), and `knowledge search` (default 10) display `summary` and estimated token size (`~tok`) *before* opening full bodies.
3. **L2 — targeted reads**: call `get`, `events`, or single-ID literal `grep` only on relevant records. For oversized legacy records, use `grep` or version-checked `get` slices (`offset`, `limit` up to 16,000 chars, continuation `version`).

To preserve **Prompt Caching**, Froggy never mutates `event.system` dynamically between turns. Instead, `ctx.session.hook("context")` deterministically filters admin tool schemas (`memory-backup`, `memory-review`) out of worker sessions, and `ctx.session.hook("compaction")` adds a short static reminder to reload state via `memory-overview` if needed.

## Ownership & write permissions

- **All agents** have read-only access to `memory-overview`, `task-board`, and `knowledge`.
- **Coordinators (`orchestrator`, `product-owner`, `build`) and `memory-manager`** write `task-board` directly (`save`, `edit`, `log`, `restore`) and may run `memory-backup`.
- **`memory-manager`** is the default curator for `knowledge` (`save`, `edit`, `remove`, `restore`), invoked on demand (recommended on the `normal` economy model pool) for durable learnings, `/memory-review` application, or compacting legacy oversized records. Set `options.memory.directKnowledgeWrites: true` if you also want coordinators to write `knowledge` directly.
- **Workers** (`general`, `explore`, `code-reviewer`, `code-simplifier`, `memory-reviewer`, `doc-writer`) remain strictly read-only.

## Budgets & grandfathering

Hard budgets prevent unbounded growth (`4,000` chars for task descriptions, `5,000` chars for knowledge content by default; configurable via `options.memory`). Existing migrated records that already exceed the budget are **grandfathered**:
- Metadata/status/refs updates and `task-board log` always succeed.
- Any body update that **strictly reduces** length is allowed (with a warning until under budget).
- Any body update that **increases** length above the budget is rejected with actionable guidance.

## Recovery history, backups & on-demand review

- **One-step recovery buffer**: `history` retains the current version + one previous version per task/knowledge ID (`restore` writes a new version). Removed knowledge retains its last saved snapshot plus a removal token.
- **Bounded verified backups**: `memory-backup` verifies a standalone SQLite snapshot (no WAL sidecars) and prunes older manual `memory.db.backup-*.bak` files beyond `keep` (default `3`; `0` keeps all). Pre-migration `pre-*.bak` backups are never pruned automatically.
- **On-demand `/memory-review`**: runs through read-only `memory-reviewer`, starting from the SQL `health` report in `memory-review` (page 0) to prioritize oversized records, stale tasks, and duplicates before proposing changes for user validation.
- **No automatic 30-mutation consolidation**: the former `memory-consolidation` background pass has been removed. `options.memoryConsolidation` is accepted as a deprecated no-op.

## Tool reference

| Tool | Actions | Key fields |
|---|---|---|
| `memory-overview` | none (`brief?`, `staleDays?`) | L0 Brain Brief (<1.2k tok) + SQL health alerts + backup stats |
| `task-board` | `list`, `search`, `get`, `events`, `grep`, `history`, `save`, `edit`, `log`, `restore` | `id`, `parentId`, `title`, `summary`, `status`, `description`, `refs`, `kind`, `sha`, `sessionID`, `evidencePath`, `expectedVersion` |
| `knowledge` | `topics`, `list`, `search`, `get`, `grep`, `history`, `save`, `edit`, `remove`, `restore` | `id`, `topic`, `title`, `summary`, `content`, `sources`, `pinned`, `status`, `supersededBy`, `expectedVersion` |
| `memory-review` | `page?`, `staleDays?` | Read-only topic inventory + SQL `health` report + `backups` stats |
| `memory-backup` | `keep?` | Verified standalone backup + rotation of manual `.bak` files (default `keep: 3`) |

## Configuration

Optional plugin settings under `options.memory`:

```json
{
  "memory": {
    "maxTaskChars": 4000,
    "maxKnowledgeChars": 5000,
    "maxBackups": 3,
    "directKnowledgeWrites": false
  }
}
```

## Storage & manual migration (v5 → v6)

- Brand-new project stores are initialized directly at **schema v6** with conditional FTS5 triggers (`tasks_search` skips reindexing when only `status`/`refs`/`archived_at`/`updated_at` change, avoiding SQLite write amplification).
- **Existing pre-v6 databases are NEVER migrated automatically.** On plugin startup, an outdated database logs a warning with the manual migration command and remains untouched.
- Run the manual migration script explicitly (supports `--dry-run` on an isolated temp copy first):

```bash
# Dry run (copies memory.db to temp dir, verifies integrity, prints before/after L0/L1 sizes)
bun run scripts/migrate-memory-v6.ts --dry-run /path/to/project

# Actual migration (creates verified pre-brain-<uuid>.bak before transactional upgrade)
bun run scripts/migrate-memory-v6.ts /path/to/project

# Optional: also prune old manual memory.db.backup-*.bak files down to 3
bun run scripts/migrate-memory-v6.ts --prune-backups=3 /path/to/project
```

Migration preserves every task, knowledge entry, and bounded recovery revision, deterministically derives L0 `summary` fields (0 LLM tokens), archives existing `done` tasks, drops retired consolidation tables, and verifies `PRAGMA integrity_check` before committing.
