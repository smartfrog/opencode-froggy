import { asRecord } from "../record"
import { response } from "../memory/bounds"
import { initializeMemory } from "../memory/migration"
import { openProjectMemoryDatabase } from "../memory/project"
import { MEMORY_SCHEMA_VERSION } from "../memory/reliability-schema"
import { inputRecord, requireMemoryWriter } from "../memory/tool-input"

export function createMemoryUpgradeTool(directory: string) {
  return {
    name: "memory-upgrade",
    options: { codemode: false },
    description: "Explicit project-memory activation without a record write. Status inspects an existing database schema read-only, even when ordinary memory reads are blocked. Only memory-manager may upgrade schema 4 to 5 with expectedSchemaVersion: 4, a verified pre-upgrade backup and transactional integrity checks. Preserves record contents, versions, history and search; starts consolidation tracking at zero. Never creates a store or upgrades older layouts.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "upgrade"] },
        expectedSchemaVersion: { type: "integer", enum: [4], description: "Required for the explicitly authorized schema-only upgrade; obtain the current version with status first" },
      },
      required: ["action"], additionalProperties: false,
    },
    async execute(input: unknown, context: unknown) {
      const args = inputRecord(input, ["action", "expectedSchemaVersion"])
      if (args.action !== "status" && args.action !== "upgrade") throw new Error("action must be status or upgrade")
      const upgrading = args.action === "upgrade"
      if (upgrading) {
        requireMemoryWriter(context)
        if (args.expectedSchemaVersion !== 4) throw new Error("expectedSchemaVersion must be 4; inspect status first")
      } else if (args.expectedSchemaVersion !== undefined) throw new Error("expectedSchemaVersion is only valid for upgrade")
      const { path, database } = openProjectMemoryDatabase(directory, { readonly: !upgrading, existing: true })
      try {
        if (!upgrading) {
          const schemaVersion = Number(asRecord(database.prepare("PRAGMA user_version").get()).user_version)
          return response({ path, schemaVersion, targetSchemaVersion: MEMORY_SCHEMA_VERSION, upgradeAvailable: schemaVersion === 4 })
        }
        const backupPath = initializeMemory(database, path, false, 4)
        return response({ path, schemaVersion: MEMORY_SCHEMA_VERSION, upgraded: true, backupPath, pendingMutations: 0 })
      } finally { database.close() }
    },
  }
}
