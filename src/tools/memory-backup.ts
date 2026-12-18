import { DEFAULT_MEMORY_BUDGETS, response, type MemoryBudgets } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { inputRecord, requireTaskWriter } from "../memory/tool-input"

function keepInput(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 100) {
    throw new Error("keep must be an integer from 0 to 100")
  }
  return value
}

export function createMemoryBackupTool(directory: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  return {
    name: "memory-backup",
    options: { codemode: false },
    description: "Create and verify a standalone local SQLite backup, then prune older manual backups beyond keep (default 3; 0 disables pruning; pre-migration backups are never pruned). Coordinators and memory-manager only.",
    input: {
      type: "object",
      properties: {
        keep: { type: "integer", minimum: 0, maximum: 100, description: "Number of recent manual backups to retain (default 3; 0 keeps all)" },
      },
      additionalProperties: false,
    },
    async execute(input: unknown, context: unknown) {
      const args = inputRecord(input, ["keep"])
      requireTaskWriter(context)
      const keep = keepInput(args.keep, budgets.maxBackups)
      const { store } = openProjectMemory(directory, { readonly: true, budgets })
      try {
        return response(store.backup(keep))
      } finally {
        store.close()
      }
    },
  }
}
