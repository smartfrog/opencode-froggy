import { backupStats } from "../memory/backup"
import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMITS, textResponse, type MemoryBudgets } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { inputRecord, optionalBoolean } from "../memory/tool-input"
import { formatOverview } from "../memory/views"

function staleDaysInput(value: unknown): number {
  if (value === undefined) return MEMORY_LIMITS.defaultStaleDays
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 365) {
    throw new Error("staleDays must be an integer from 1 to 365")
  }
  return value
}

export function createMemoryOverviewTool(directory: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  return {
    name: "memory-overview",
    options: { codemode: false },
    description: "Read-only L0 Brain Brief as Markdown (<1.2k tok): task/knowledge counts, pinned core rules, top active tasks, recent knowledge triggers with ~tok sizes, and zero-token SQL health alerts. Call once on session start or resume.",
    input: {
      type: "object",
      properties: {
        brief: { type: "boolean", description: "Include pinned rules, active tasks, recent knowledge and health alerts (default true)" },
        staleDays: { type: "integer", minimum: 1, maximum: 365, description: "Inactivity threshold in days for stale task alerts (default 7)" },
      },
      additionalProperties: false,
    },
    async execute(input: unknown) {
      const args = inputRecord(input, ["brief", "staleDays"])
      const brief = optionalBoolean(args.brief, "brief") ?? true
      const staleDays = staleDaysInput(args.staleDays)
      const { path, store } = openProjectMemory(directory, { readonly: true, budgets })
      try {
        return textResponse(formatOverview(path, store.brainBrief({ staleDays }), { brief, backups: backupStats(path) }))
      } finally {
        store.close()
      }
    },
  }
}
