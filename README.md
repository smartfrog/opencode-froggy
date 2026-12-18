<p align="center">
  <img src="images/logo.png" alt="opencode-froggy logo" width="300">
</p>

<p align="center">
  <a href="https://github.com/smartfrog/opencode-froggy/actions"><img src="https://github.com/smartfrog/opencode-froggy/workflows/CI/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/opencode-froggy"><img src="https://badge.fury.io/js/opencode-froggy.svg" alt="npm version"></a>
</p>

# OpenCode Froggy

OpenCode Froggy brings **multi-agent delegation**, **durable project memory**, and **general-purpose tools** to OpenCode, guided by Extreme Programming.

**Clear objectives. Focused agents. Simple solutions. Verified results.**

## Quick start

### Install

Add the plugin to your OpenCode configuration:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-froggy"]
}
```

Requires OpenCode V2.

For local development, clone or copy the plugin into:

- **Project-local:** `.opencode/plugins/opencode-froggy/`
- **Global:** `~/.config/opencode/plugins/opencode-froggy/`

### Start working

1. Select the `orchestrator` agent for coordinated delivery, or `product-owner` when the product direction is still being shaped.
2. State the objective and the acceptance criteria you care about.
3. Let the orchestrator delegate bounded work, review it, and integrate verified results.

Project memory needs no separate service. All agents read canonical SQLite memory directly (starting from a compact L0 brief); coordinators write bounded tasks and O(1) checkpoint logs directly, while `memory-manager` curates durable Knowledge Items on demand.

## Documentation map

| Guide | Read it for |
|---|---|
| [Orchestration](docs/orchestration.md) | Agents, delegation, review, integration, workspaces, coordination loop, model pools |
| [Project memory](docs/memory.md) | Task board, knowledge, revisions, discovery, ownership, legacy Markdown, diagrams |
| [Reference](docs/reference.md) | Commands, skills, utility tools, configuration |

## Orchestration

The `product-owner` clarifies intent, scope, priorities, and acceptance before execution. The orchestrator then turns that objective into a sequence of bounded assignments: it decides what to do, chooses workers and models, requests independent review, and integrates only verified revisions.

```mermaid
flowchart LR
    U[Objective] --> O[Orchestrator]
    O --> W[Bounded workers]
    W --> R[Independent review]
    R --> I[Integrate and verify]
    I --> O
```

Workers return results, checks tied to an exact revision, blockers, and evidence paths. A non-trivial change set needs independent review before completion. Temporary workspaces are released only after every user, background process, branch, and recovery reference has been checked.

The optional [coordination loop](docs/orchestration.md#coordination-loop) keeps sustained work moving with a short periodic reminder.

## Project memory (Froggy Brain — Schema v6)

Froggy separates project memory into **four lifetimes** inside one local SQLite database per canonical project (shared across worktrees, with FTS5 BM25 search):

| Layer | Tool / Scope | Purpose |
|---|---|---|
| **Core rules** | `knowledge` (`pinned: true`, max 15) | Project-wide invariants surfaced at L0 in `memory-overview` |
| **Task working state** | `task-board` (`save`/`edit`, ≤ 4k chars) | Present operational state, 1-line `summary`, latest-only `refs`, optional `parentId`; `done` auto-archives |
| **Cold checkpoint log** | `task-board` (`log`/`events`) | Append-only O(1) deliveries, reviews, builds, SHAs and `.audit/` paths; excluded from `get`, searchable via FTS5 |
| **Knowledge Items** | `knowledge` (≤ 5k chars) | Durable lessons with trigger-ready `summary`, `sources`, and `status: "superseded"` + `supersededBy` |

- **Progressive disclosure**: call `memory-overview` once (<1.2k tokens) for pinned rules, top active tasks, knowledge triggers (`~tok` size badges), and zero-token SQL health alerts before targeted `search`/`get`/`grep`.
- **Direct task writes, lightweight knowledge curation**: coordinators (`orchestrator`, `product-owner`, `build`) write `task-board` directly in one call; `memory-manager` curates `knowledge` on demand (recommended on the `normal` economy model pool) and applies user-validated `/memory-review` proposals. Workers stay read-only.
- **Hard budgets & bounded backups**: descriptions/content enforce configurable budgets with grandfathering for legacy records; `memory-backup` retains only the newest `keep` manual backups (default 3).
- **Manual migration**: existing pre-v6 stores are never modified automatically; run `bun run scripts/migrate-memory-v6.ts [--dry-run] <project-dir>` explicitly.

See [Project memory](docs/memory.md) for the full design, budgets, and migration workflow. Utility tool parameters are in [Reference](docs/reference.md#utility-tools).

## Agents

| Agent | Mode | Description |
|---|---|---|
| `product-owner` | primary | Clarifies product intent, scope, priorities, and acceptance; produces an actionable backlog. |
| `orchestrator` | primary | Coordinates execution, delegates work, requests review, integrates verified results, and reports honestly. |
| `architect` | subagent | Strategic technical advisor for architecture and complex trade-offs. Read-only. |
| `doc-writer` | subagent | Technical writer for README, API, architecture, and user documentation. |
| `code-reviewer` | subagent | Independent review of correctness, regressions, security, and maintainability. |
| `code-simplifier` | subagent | Simplifies recently modified code while preserving behavior. |
| `memory-manager` | subagent | Curates durable Knowledge Items, applies validated `/memory-review` proposals, compacts legacy records, and manages backups/recovery. |
| `memory-reviewer` | subagent | Read-only knowledge audit; proposes changes without mutation, backup or delegation access. |
| `partner` | subagent | Strategic ideation partner that expands solution spaces. Read-only. |
| `rubber-duck` | subagent | Thinking partner that listens, reflects, and asks focused questions. Read-only. |

### orchestrator

The `orchestrator` owns execution and acceptance decisions, writing bounded task state and O(1) checkpoint logs directly through `task-board` while delegating durable `knowledge` curation to `memory-manager` on the `normal` model pool. See [Orchestration](docs/orchestration.md).

## Commands

| Command | Description | Agent |
|---|---|---|
| `/agent-promote <name> [grade]` | Promote an agent to primary (default), subagent, or all. | — |
| `/agent-demote <name>` | Demote an agent to subagent. | — |
| `/commit-push` | Stage, commit, and push changes with confirmation. | `build` |
| `/diff-summary [source] [target]` | Show working-tree changes or branch diffs. | — |
| `/doc-changes` | Update documentation for new uncommitted features. | `doc-writer` |
| `/gh-create-pr` | Commit, push, and create a GitHub pull request. | `build` |
| `/knowledge [list\|search\|get] ...` | Browse or search project knowledge without modifying it. | — |
| `/linear-stale-check` | Review open Linear issues for likely relevance. | `plan` |
| `/memory` | Show L0 Brain Brief: counts, pinned rules, active tasks, recent knowledge and SQL health. | — |
| `/memory-review` | Audit memory health and knowledge, and propose cleanup for user validation. | `memory-reviewer` |
| `/release` | Prepare and execute a release with explicit confirmation. | — |
| `/review-changes` | Review staged, unstaged, and untracked changes. | `code-reviewer` |
| `/review-pr <source> <target>` | Review a branch diff into a target branch. | `code-reviewer` |
| `/send-to [agent] <message>` | Continue a child session through the native subagent tool. | — |
| `/session-context [limit]` | Analyze context usage for recent sessions. | — |
| `/simplify-changes` | Simplify uncommitted changes. | `code-simplifier` |
| `/task-board [list <status>\|done\|search <text>\|events <ID>\|get <ID>]` | Show active tasks (paginated), search tasks/checkpoints, inspect events, or show one task. | — |
| `/tests-coverage` | Run coverage and suggest fixes for failures. | `build` |

The `/memory`, `/task-board` and `/knowledge` commands call a tool that returns Markdown.
The tool does the formatting; the model only relays its output without reformatting it.

Selected command details are in [Reference](docs/reference.md#commands).

## Tools

| Domain | Tools | Guide |
|---|---|---|
| Memory | `memory-overview`, `task-board`, `knowledge`, `memory-review` | [Project memory](docs/memory.md) |
| Orchestration | `start-orchestrator-loop`, `stop-orchestrator-loop`, `orchestrator-status` | [Orchestration](docs/orchestration.md#coordination-loop) |
| Utilities | `gitingest`, `list-child-sessions`, `session-context`, `pdf-to-markdown`, `agent-promote` | [Reference](docs/reference.md#utility-tools) |

Session context reports are available through `/session-context` or its tool, in Markdown only; there is no standalone CLI.

## Configuration

The plugin loads agents, commands, and skills from its bundled directories.

Model pools are configured in the first existing file:

1. `.opencode/orchestrator.md` in the project;
2. `~/.config/opencode/orchestrator.md`.

```markdown
complex: provider/model-a#max, provider/model-b#xhigh
normal: provider/model-c
```

## License

MIT
