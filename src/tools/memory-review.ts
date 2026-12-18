import { backupStats } from "../memory/backup"
import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMITS, response, type MemoryBudgets } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { inputRecord, pageNumber } from "../memory/tool-input"

const TOPICS_PER_PAGE = 20

function staleDaysInput(value: unknown): number {
  if (value === undefined) return MEMORY_LIMITS.defaultStaleDays
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 365) {
    throw new Error("staleDays must be an integer from 1 to 365")
  }
  return value
}

export function createMemoryReviewTool(directory: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  return {
    name: "memory-review",
    options: { codemode: false },
    description: "Read-only inventory and SQL health report for an on-demand memory audit: paginated topic counts, oversized tasks/knowledge, stale active tasks, and backup stats. Never mutates memory.",
    input: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 0, description: "Use nextPage from the previous inventory response" },
        staleDays: { type: "integer", minimum: 1, maximum: 365, description: "Inactivity threshold in days for stale task alerts (default 7)" },
      },
      additionalProperties: false,
    },
    async execute(input: unknown) {
      const args = inputRecord(input, ["page", "staleDays"])
      const page = pageNumber(args.page)
      const staleDays = staleDaysInput(args.staleDays)
      const { path, store } = openProjectMemory(directory, { readonly: true, budgets })
      try {
        const inventory = store.knowledgeInventory(TOPICS_PER_PAGE, page * TOPICS_PER_PAGE)
        return response({
          path,
          ...inventory,
          ...(page === 0 ? { health: store.healthReport(staleDays), backups: backupStats(path) } : {}),
          nextPage: (page + 1) * TOPICS_PER_PAGE < inventory.topicCount ? page + 1 : null,
        })
      } finally {
        store.close()
      }
    },
  }
}
