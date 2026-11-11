import { readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createMemoryOverviewTool } from "./memory-overview"
import { createMemoryUpgradeTool } from "./memory-upgrade"

const directories: string[] = []
const writer = { agent: "memory-manager", sessionID: "ses_upgrade" }

function fixture(schema = 4) {
  const directory = createTemporaryDirectory("froggy-upgrade-")
  directories.push(directory)
  const memory = openProjectMemory(directory)
  const first = memory.store.saveTask("T", { title: "Task", status: "blocked", description: "CPU only. Physical proof pending. Keep recovery/ref." })
  memory.store.saveTask("T", { description: "CPU verified. Physical proof pending. Keep recovery/ref." }, first.version)
  memory.store.saveNote("rule", { title: "Rule", topic: "safety", content: "Do not restore obsolete Git memory." })
  const before = { task: memory.store.getTask("T"), note: memory.store.getNote("rule"), history: memory.store.listRevisions("task", "T") }
  memory.store.close()
  const path = join(directory, ".opencode", "memory", "memory.db")
  const database = openSqlite(path)
  database.exec(`
    DROP TABLE memory_consolidation_items;
    DROP TABLE memory_consolidation_passes;
    DROP TABLE memory_dirty;
    DROP TABLE memory_mutation_sequence;
    PRAGMA user_version=${schema};
  `)
  database.close()
  return { directory, path, before, tool: createMemoryUpgradeTool(directory) }
}

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe("explicit memory activation", () => {
  it("diagnoses a blocked schema without upgrading or creating a backup", async () => {
    const { directory, path, tool } = fixture()
    const bytes = readFileSync(path)
    const files = readdirSync(join(directory, ".opencode", "memory"))
    await expect(createMemoryOverviewTool(directory).execute({})).rejects.toThrow("current memory schema")
    const status = JSON.parse((await tool.execute({ action: "status" }, {})).content)
    expect(status).toMatchObject({ schemaVersion: 4, targetSchemaVersion: 5, upgradeAvailable: true })
    expect(readFileSync(path)).toEqual(bytes)
    expect(readdirSync(join(directory, ".opencode", "memory"))).toEqual(files)
  })

  it("upgrades without a fabricated record write and unblocks ordinary reads", async () => {
    const { directory, path, before, tool } = fixture()
    const result = JSON.parse((await tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)).content)
    expect(result).toMatchObject({ schemaVersion: 5, upgraded: true, pendingMutations: 0 })
    expect(result.backupPath).toContain("pre-consolidation")
    const backup = openSqlite(result.backupPath, true)
    try {
      expect(backup.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
      expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 })
    } finally { backup.close() }
    const memory = openProjectMemory(directory, { readonly: true })
    try {
      expect(memory.store.getTask("T")).toEqual(before.task)
      expect(memory.store.getNote("rule")).toEqual(before.note)
      expect(memory.store.listRevisions("task", "T")).toEqual(before.history)
      expect(memory.store.consolidation.status()).toMatchObject({ pendingMutations: 0, due: false, active: null })
    } finally { memory.store.close() }
    expect((await createMemoryOverviewTool(directory).execute({})).content).toContain(path)
  })

  it.each(["plan", "orchestrator", "memory-reviewer"])("rejects upgrade by %s", async (agent) => {
    const { path, tool } = fixture()
    const bytes = readFileSync(path)
    await expect(tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, { agent, sessionID: "ses_reader" })).rejects.toThrow("Only memory-manager")
    expect(readFileSync(path)).toEqual(bytes)
  })

  it("rejects a stale expected schema instead of creating another backup", async () => {
    const { directory, tool } = fixture()
    await tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)
    await expect(tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)).rejects.toThrow("changed")
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
  })

  it("does not silently include history pruning in this schema-only upgrade", async () => {
    const { path, directory, tool } = fixture(3)
    await expect(tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)).rejects.toThrow("changed")
    const database = openSqlite(path, true)
    try { expect(database.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 }) } finally { database.close() }
    expect(readdirSync(join(directory, ".opencode", "memory")).some((file) => file.endsWith(".bak"))).toBe(false)
  })

  it("never creates a missing store", async () => {
    const directory = createTemporaryDirectory("froggy-no-upgrade-")
    directories.push(directory)
    const tool = createMemoryUpgradeTool(directory)
    await expect(tool.execute({ action: "status" }, {})).rejects.toThrow("No project memory")
    await expect(tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)).rejects.toThrow("No project memory")
    expect(readdirSync(directory)).toEqual([])
  })

  it("rolls back a failed activation and retains the verified original backup", async () => {
    const { directory, path, tool } = fixture()
    const database = openSqlite(path)
    database.exec("CREATE TABLE memory_dirty (custom TEXT)")
    database.close()
    await expect(tool.execute({ action: "upgrade", expectedSchemaVersion: 4 }, writer)).rejects.toThrow("already exists")
    const unchanged = openSqlite(path, true)
    try {
      expect(unchanged.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 })
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_mutation_sequence'").get()).toBeNull()
      expect(unchanged.prepare("SELECT status FROM tasks WHERE id = 'T'").get()).toEqual({ status: "blocked" })
    } finally { unchanged.close() }
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
  })
})
