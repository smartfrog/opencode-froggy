---
description: Audit project memory health and knowledge, and propose bounded cleanup for user validation without modifying memory
agent: memory-reviewer
subagent: true
---

# Memory review — report only

Audit project memory on explicit user request as the read-only `memory-reviewer`. Produce proposals only; never mutate records, create backups, edit files, or delegate. Invoking this command is not approval to apply changes — approved proposals are applied later in a separate `memory-manager` pass with fresh versions.

## Prioritized inspection

1. Call `memory-review` (following `nextPage` if needed). Page 0 includes the zero-token SQL `health` report (oversized tasks/knowledge, stale active tasks, backup stats) and active topic counts. If no database exists or schema migration is required, report the blocker and stop.
2. Start with health anomalies: inspect oversized records (checking `~tok` badges; use `grep` or sliced `get` for huge legacy entries), stale active tasks, and entries flagged for checkpoint/SHA contamination.
3. For each topic, use `knowledge list` (paginated) to inspect titles, summaries, and `~tok` sizes. Read full entries with `knowledge get` where duplicates, contradictions, missing trigger summaries, or obsolete claims are suspected — or read all scoped entries when the user asks for a full audit.
4. Check whether global invariants should be `pinned: true`, obsolete claims marked `status: "superseded"` with `supersededBy`, and checkpoint chronologies moved out of descriptions/knowledge.

## Return proposals, not changes

Return a concise report with:
- **Coverage & SQL health**: topics/entries read vs inventory totals, oversized records, stale active tasks, and backup footprint.
- **Numbered proposals (`P1`, `P2`, ...)**: compactions, supersessions, merges, pins, archives, or removals with affected IDs, read versions, and concrete reasons.
- **Uncertain items**: distinguish missing evidence from confirmed defects.
- **Clear statement** that nothing was modified and proposals await user validation.
