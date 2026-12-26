# Orchestration

Froggy turns an objective into coordinated work: the product owner clarifies what matters, primary agents decide what should happen, workers execute bounded assignments, reviewers challenge the result, and the orchestrator integrates only what has been verified.

This page explains the working model. It intentionally avoids plugin internals.

[Back to README](../README.md)

## Contents

- [Roles](#roles)
- [Product owner](#product-owner)
- [Git flow](#git-flow)
- [The delivery loop](#the-delivery-loop)
- [Delegation and sessions](#delegation-and-sessions)
- [Review and integration](#review-and-integration)
- [Workspaces](#workspaces)
- [Coordination loop](#coordination-loop)
- [Model configuration](#model-configuration)
- [Autonomy and authorization](#autonomy-and-authorization)
- [Common failure modes](#common-failure-modes)

## Roles

| Role | Owns | Does not own |
|---|---|---|
| `product-owner` | Product intent, scope, priorities, acceptance | Implementation or delivery claims |
| `orchestrator` | Execution decisions, task state, delegation, integration, final reporting | Product commitments or unverified acceptance |
| Workers | A bounded deliverable, checks, evidence, blockers | Coordination state or independent approval |
| `code-reviewer` | Independent review of a non-trivial change set | Implementing the change |
| `memory-manager` | Knowledge curation, applying validated `/memory-review` proposals, legacy compaction, backups and recovery | Routine task updates, execution decisions, authorization, acceptance |
| `memory-reviewer` | Read-only memory health and knowledge audit | Any mutation, backup or delegation |

The separation is deliberate:

- **Coordinators (`orchestrator`, `product-owner`, `build`) write `task-board` directly** in a single tool call: bounded working state (`save`/`edit`, ≤ 4,000 chars, latest-only `refs`) plus O(1) cold checkpoint logs (`task-board log` for deliveries, reviews, builds, SHAs and evidence paths).
- **`memory-manager` curates durable `knowledge` on demand** (recommended on the `normal` economy model pool), applies user-validated `/memory-review` proposals, and compacts oversized legacy records when asked.
- **All agents read project memory directly**, starting with the compact L0 brief (`memory-overview`) before targeted `search`/`get`/`grep`. Workers remain read-only.

Before delegating knowledge curation, ask what future decision it improves. Group available durable learnings in one bounded pass on the `normal` model pool; status transitions, test runs, and review verdicts belong in `task-board log`, not `knowledge`. See [Project memory](memory.md) for the four-layer schema v6 model, budgets and manual migration.

## Product owner

The `product-owner` is the primary agent for the **problem and the commitment**, before execution starts or when it must be reshaped.

It:

- challenges unnecessary complexity and assumptions;
- clarifies the user's intent, scope, priorities, and acceptance criteria;
- investigates existing context instead of inventing requirements;
- turns the result into a proportionate brief or backlog;
- states explicitly when a decision needs user input.

It does **not** own implementation, independent review, integration, or delivery claims. It hands the clarified intent and execution context to the `orchestrator`. The orchestrator may adjust technical ticket boundaries and sequencing while preserving the product commitments.

Publishing a backlog does not authorize development. A product decision becomes execution work only when the user's mandate and the project's authorization rules allow it.

```mermaid
flowchart LR
    U[User intent] --> P[Product owner: clarify and prioritize]
    P -->|product intent, scope, acceptance| O[Orchestrator: plan and execute]
    O -->|evidence, limits, unresolved questions| P
```

Use the product owner when the objective is ambiguous, when priorities or acceptance criteria are missing, or when the work needs a meaningful scope decision. Use the orchestrator when the objective is actionable and the remaining choices are execution details.

The product owner writes initial tasks directly into `task-board` (with concise `summary` and description ≤ 4,000 chars) and hands execution context to the orchestrator. Durable project knowledge curation may be delegated to `memory-manager`. Publishing tasks still does not authorize development.

## Git flow

The orchestrator uses a simplified Git flow: `development` is the long-lived integration branch, and every code-changing task starts on `task/<id>` from its verified current head. `main` is left unchanged. This workflow does not authorize pushes or releases.

Before dispatching implementation, verify that `development` exists and record its SHA. If it is missing, establish the intended base from project evidence and the user's mandate before creating it; do not guess. Record each task's base SHA, branch, and workspace in the reference backlog. On resume, verify the recorded state rather than recreating or resetting branches.

Implementation stays on task branches, with one writer per branch and workspace. Existing POCs are evidence to port selectively onto a task branch, not bases for new tasks; preserve their original work and refs.

Merge into `development` serially, only after acceptance, required independent review, and checks at the exact delivery revision. If `development` advances, synchronize and revalidate first. After integration, verify `git merge-base --is-ancestor <validated-task-tip> refs/heads/development` and check the resulting integrated revision. Record the task tip, integration SHA, review, and check results before marking the task `done`. A finished implementation alone is not a finished task; read-only assignments do not need a merge.

A saved policy is not proof of execution: report branches and merges as completed only after verifying their actual refs and SHAs. These are agent instructions, not a technical lock on Git operations.

## The delivery loop

```mermaid
flowchart LR
    U[User objective] --> P[Product owner clarifies intent]
    P --> O[Orchestrator plans and organizes]
    O --> W[Bounded workers]
    W --> R[Independent review]
    R -->|corrections| W
    R --> I[Integrate and verify exact revision]
    I --> O
    O --> T[Direct task-board update & O(1) log]
    T --> O
    O --> F[Report outcome and remaining gaps]
```

The loop is not a fixed waterfall. Work can move backward when evidence changes, but authorization, review, and exact-revision checks are not skipped.

### 1. Understand and organize

Read the request, relevant project state, and existing evidence. Establish observable success criteria, real dependencies, and useful execution units. Do not invent requirements when the project can answer them.

### 2. Prepare the workspace

For code-changing tasks, prepare `task/<id>` from the verified `development` head using the Git flow above. Sequential tasks may reuse a workspace only after preserving existing work and switching to the assigned task branch. Use separate worktrees for concurrent or conflicting work. Record the starting revision and keep one writer per branch and workspace; workers verify their assigned branch and SHA before changes.

### 3. Delegate

Choose `explore` for bounded read-only discovery and `general` when a worker must save a report; `explore` cannot write files.

Give each worker:

- the objective and acceptance examples;
- relevant findings and constraints;
- the workspace and starting revision when applicable;
- the exact scope and expected evidence;
- the safety and authorization limits that still apply.

Workers return a result, changes, checks tied to a revision, blockers, and evidence paths. They do not edit coordination state.

### 4. Validate and review

Check acceptance and real test evidence. A non-trivial change set needs an independent `code-reviewer` before integration or completion — including changes to logic, behavior, configuration, or agent instructions. Passing tests and implementer self-review do not replace independent review.

The reviewer receives the acceptance criteria, workspace, base and target revisions or working-tree scope, full diff, and test evidence. Confirmed blocking findings must be resolved or explicitly rejected with evidence.

### 5. Integrate incrementally

Integrate serially into `development`, preferably a fast-forward of a validated revision that includes its current head. Never force, reset, or overwrite another contributor's work. Re-run relevant checks after every synchronization, even when there are no conflicts. Verify task-tip ancestry and the resulting integrated revision before recording completion.

### 6. Finish

Verify the combined result against the user's objective. Report what was delivered, what was not, and any remaining uncertainty. Integration is not deployment.

## Delegation and sessions

Use a fresh session for each independent assignment. Reuse a session only for clarification, correction, synchronization, or validation of that same deliverable — not merely because the role, model, repository, or objective is the same.

```mermaid
flowchart TD
    A[Independent assignment] --> B[Fresh child session]
    B --> C[Bounded deliverable]
    C --> D{Correction or clarification?}
    D -- Yes --> B
    D -- No --> E[New independent assignment]
    E --> F[Fresh child session]
```

A useful worker handoff is short and evidence-based:

- result;
- changes;
- checks and the exact tested revision;
- blockers;
- evidence paths.

Detailed reports and logs stay in files. The handoff should not replay the whole investigation.

## Review and integration

Review is a gate, not a formality.

- Start a fresh reviewer for each independent change set.
- Review the actual diff, not only the implementer's summary.
- Separate correctness findings from optional polish.
- Reuse the original implementer and reviewer for corrections to that change set.
- Broaden the review if the design changes.
- Record the reviewer, reviewed revision or diff, findings, and disposition.

Checks attributed to a commit require that exact revision, with no staged, unstaged, or untracked code, tests, or configuration that could affect the result. Verify the revision and working-tree state before and after the checks. Use a clean validation worktree when existing changes would interfere.

## Workspaces

Temporary worktrees are part of delivery, not permanent project state. Release them incrementally when the associated work is genuinely finished.

Before removing a workspace:

1. verify every user of the directory has finished;
2. check running shells, background tools, and other processes;
3. preserve branches, recovery refs, and durable evidence outside the workspace;
4. move sessions to an existing checkout;
5. remove with a non-forcing strategy;
6. verify the resulting inventory and preserved refs.

```mermaid
stateDiagram-v2
    [*] --> Active
    Active --> Retained: review or recovery still needs it
    Active --> Removed: all users finished and evidence preserved
    Retained --> Removed: dependency resolved
```

Unknown ownership, unknown activity, failed preservation, or unsafe removal behavior means **retain**, not force. A completed worker execution alone is not proof that the workspace is free: pending review, corrections, integration, or another background process may still need it.

## Coordination loop

For sustained background work, the root `orchestrator` session can schedule periodic reminders using **OpenCode's native Automations** (OpenCode v2.4+, enabled by default) rather than plugin-managed timers.

```mermaid
sequenceDiagram
    participant Auto as OpenCode Automation
    participant O as Orchestrator
    participant W as Workers
    participant T as Task board
    participant M as Memory manager
    Auto->>O: Short coordination check prompt
    O->>W: Inspect activity and results
    W-->>O: Evidence, blockers, next facts
    opt Changed operational state
        O->>T: Direct task-board save/edit/log
        T-->>O: Updated task version or event receipt
    end
    opt Durable knowledge worth keeping
        O->>M: Delegate one bounded knowledge pass
        M-->>O: Compact result and versions, or No change
    end
    O->>O: Choose next useful action
```

Recommended setup for the orchestrator:

- check `automation_list` for the current session before creating one, and update an existing automation with `automation_update` rather than stacking duplicates;
- use a short name (e.g., `orchestrator-coordination`), an interval trigger such as `{ type: "every", every: "10 minutes" }` (or a `cron` trigger when useful), and an explicit `expires` safety bound (e.g., `"in 8 hours"`);
- send a concise `prompt` action targeting the current session that asks to:
  - inspect current worker and background activity;
  - reconcile results, reviews, and blockers in `task-board` (and delegate durable `knowledge` curation to `memory-manager` only when justified);
  - release eligible workspaces;
  - advance the next useful action without waiting for another user prompt.

Because scheduling is owned by OpenCode, you can inspect, pause, resume, edit, run now, or delete active coordination reminders directly via `/automation`, the session Details panel, or the Automations Workbench.

Keep these native behaviors in mind:

- A `fired` outcome only records that the prompt was enqueued — it does not prove that work progressed.
- Prompt automations target the session regardless of the currently selected agent and enqueue while the session is busy; coalesce multiple queued reminders into a single pass, and pause or delete the automation if orchestration is no longer active.
- Deleting a session in OpenCode does **not** delete its automations. Delete the automation with `automation_delete` (or via `/automation`) when the objective is achieved, before deleting the session, or when the user asks to stop reminders; `expires` acts as a fallback safety bound.
- If `"automations": false` is configured (or on OpenCode `< 2.4.0`), the orchestrator continues coordinating via native background subagent completion notifications without polling loops.

## Model configuration

Models are configured in the first existing file:

1. project `.opencode/orchestrator.md`;
2. `~/.config/opencode/orchestrator.md`.

```markdown
complex: provider/model-a#max, provider/model-b#xhigh
normal: provider/model-c
```

- A model reference is `provider/model`, optionally with a variant such as `#max` or `#xhigh`.
- Each level is a comma-separated pool. Round-robin is the default; the orchestrator may choose another configured model when useful.
- `complex` and `normal` apply across ticket kinds.
- Reviewers and simplifiers default to the orchestrator's session model.
- Missing `complex` uses `normal`; missing `normal` or no configuration uses the session model.
- Commit the project file for a team standard, or keep it local for personal preferences.

## Autonomy and authorization

Routine technical choices, ticket adjustments, scheduling, and recovery do not need renewed approval. The orchestrator adapts after failures rather than stopping at a fixed retry count.

Irreversible, destructive, or costly actions need clear authorization, even inside the objective. Existing authorization does not need to be repeated, but it must be real and must cover the action.

With `orchestrator` selected, say **“Automatic mode”** to delegate remaining choices for the established objective without routine confirmation. Automatic mode belongs only to the orchestrator; the product owner and workers do not inherit it.

## Common failure modes

| Failure | Correction |
|---|---|
| Reusing a session because the role matches | Start fresh unless it is the same deliverable |
| Treating a dispatched worker as a finished run | Wait for evidence and distinguish dispatch from execution |
| Relying on an implementer's summary | Review the diff and checks |
| Running checks on a different revision | Verify exact SHA and working-tree state |
| Keeping a workspace because a session is inactive | Check background users and evidence, then reconcile explicitly |
| Writing task metadata directly as orchestrator | Send IDs, changed fields, decisions and evidence to the sole memory-manager writer |
| Recording a chronology in every ticket | Keep a current snapshot and link detailed evidence |
| Skipping review for agent/configuration changes | Review non-trivial changes of every kind |

## Related

- [Project memory](memory.md)
- [Reference](reference.md)
- [Orchestrator guidance](../agent/orchestrator.md)
- [Backlog management](../skill/backlog-management/SKILL.md)
