import { readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { initializeMemory } from "./migration"
import { activateProjectMemory, openProjectMemory } from "./project"
import { openSqlite } from "./sqlite"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createMemoryOverviewTool } from "../tools/memory-overview"

const directories: string[] = []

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
  return { directory, path, before }
}

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe("automatic memory activation", () => {
  it("keeps ordinary reads read-only before plugin activation", async () => {
    const { directory, path } = fixture()
    const bytes = readFileSync(path)
    const files = readdirSync(join(directory, ".opencode", "memory"))
    await expect(createMemoryOverviewTool(directory).execute({})).rejects.toThrow("current memory schema")
    expect(readFileSync(path)).toEqual(bytes)
    expect(readdirSync(join(directory, ".opencode", "memory"))).toEqual(files)
  })

  it("upgrades without a fabricated record write and unblocks ordinary reads", async () => {
    const { directory, path, before } = fixture()
    const result = activateProjectMemory(directory)!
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

  it.each([3, 6])("refuses unsupported schema %s without modifying it", (schema) => {
    const { path, directory } = fixture(schema)
    const bytes = readFileSync(path)
    expect(() => activateProjectMemory(directory)).toThrow("Automatic activation")
    expect(readFileSync(path)).toEqual(bytes)
    expect(readdirSync(join(directory, ".opencode", "memory")).some((file) => file.endsWith(".bak"))).toBe(false)
  })

  it("does not create another backup or reset tracking on subsequent loads", () => {
    const { directory } = fixture()
    activateProjectMemory(directory)
    const memory = openProjectMemory(directory)
    memory.store.saveTask("new", { title: "Real mutation" })
    memory.store.close()
    expect(activateProjectMemory(directory)).toBeNull()
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
    const check = openProjectMemory(directory, { readonly: true })
    try { expect(check.store.consolidation.status().pendingMutations).toBe(1) } finally { check.store.close() }
  })

  it("accepts another plugin copy having already activated under the write lock", () => {
    const { path, directory } = fixture()
    activateProjectMemory(directory)
    const database = openSqlite(path)
    try { expect(initializeMemory(database, path, false, true)).toBeNull() } finally { database.close() }
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
  })

  it("never creates a missing store", () => {
    const directory = createTemporaryDirectory("froggy-no-upgrade-")
    directories.push(directory)
    expect(activateProjectMemory(directory)).toBeNull()
    expect(readdirSync(directory)).toEqual([])
  })

  it("rolls back a failed activation and retains the verified original backup", () => {
    const { directory, path } = fixture()
    const database = openSqlite(path)
    database.exec("CREATE TABLE memory_dirty (custom TEXT)")
    database.close()
    expect(() => activateProjectMemory(directory)).toThrow("already exists")
    const unchanged = openSqlite(path, true)
    try {
      expect(unchanged.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 })
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_mutation_sequence'").get()).toBeNull()
      expect(unchanged.prepare("SELECT status FROM tasks WHERE id = 'T'").get()).toEqual({ status: "blocked" })
    } finally { unchanged.close() }
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
  })
})
