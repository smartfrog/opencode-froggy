import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createMemoryOverviewTool } from "../tools/memory-overview"
import { runManualMigration } from "./migrate-cli"
import { inspectProjectMemorySchema, migrateProjectMemoryToV6, openProjectMemory } from "./project"
import { openSqlite } from "./sqlite"

const directories: string[] = []

function createV5Fixture(schema = 5) {
  const directory = createTemporaryDirectory("froggy-upgrade-")
  directories.push(directory)
  const memoryDir = join(directory, ".opencode", "memory")
  mkdirSync(memoryDir, { recursive: true })
  const path = join(memoryDir, "memory.db")
  const database = openSqlite(path)
  database.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('todo', 'in-progress', 'blocked', 'review', 'done')),
      description TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE knowledge (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      entity TEXT NOT NULL CHECK(entity IN ('task', 'knowledge')),
      entity_id TEXT NOT NULL, version INTEGER NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('save', 'remove')),
      snapshot TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      UNIQUE(entity, entity_id, version, operation)
    );
    CREATE TABLE memory_mutation_sequence (value INTEGER NOT NULL);
    INSERT INTO memory_mutation_sequence VALUES (12);
    CREATE TABLE memory_dirty (
      entity TEXT NOT NULL CHECK(entity IN ('task', 'knowledge')), id TEXT NOT NULL,
      generation INTEGER NOT NULL, version INTEGER NOT NULL, mutations INTEGER NOT NULL,
      PRIMARY KEY(entity, id)
    );
    CREATE TABLE memory_consolidation_passes (
      token TEXT PRIMARY KEY, session_id TEXT UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'cancelled')),
      started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT
    );
    CREATE TABLE memory_consolidation_items (
      token TEXT NOT NULL REFERENCES memory_consolidation_passes(token),
      entity TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
      version INTEGER NOT NULL, mutations INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(token, entity, id)
    );
    INSERT INTO tasks VALUES ('T-ACTIVE', 'Active task', 'blocked', 'CPU verified. Physical proof pending.', 2, 1000, 2000);
    INSERT INTO tasks VALUES ('T-DONE', 'Done task', 'done', 'Shipped and verified.', 5, 1000, 3000);
    INSERT INTO knowledge VALUES (7, 'rule', 'safety', 'Keep local', 'Do not commit project memory.', 2000);
    INSERT INTO memory_revisions VALUES ('task', 'T-ACTIVE', 1, 'save', '{"id":"T-ACTIVE","title":"Active task","status":"blocked","description":"CPU only.","version":1,"created_at":1000,"updated_at":1000}', 1000);
    INSERT INTO memory_revisions VALUES ('task', 'T-ACTIVE', 2, 'save', '{"id":"T-ACTIVE","title":"Active task","status":"blocked","description":"CPU verified. Physical proof pending.","version":2,"created_at":1000,"updated_at":2000}', 2000);
    PRAGMA user_version=${schema};
  `)
  database.close()
  return { directory, path }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("manual schema v6 migration policy", () => {
  it("never auto-migrates an outdated store on inspection, read, or write", async () => {
    const { directory, path } = createV5Fixture(5)
    const bytes = readFileSync(path)
    const persistentFiles = () =>
      readdirSync(join(directory, ".opencode", "memory"))
        .filter((file) => !file.endsWith("-shm") && !file.endsWith("-wal"))
        .sort()
    const files = persistentFiles()

    expect(inspectProjectMemorySchema(directory)).toEqual({ path, foundVersion: 5, expectedVersion: 6 })
    await expect(createMemoryOverviewTool(directory).execute({})).rejects.toThrow("migrate-memory-v6.ts")
    expect(() => openProjectMemory(directory)).toThrow("Automatic migration is disabled")

    expect(readFileSync(path)).toEqual(bytes)
    expect(persistentFiles()).toEqual(files)
  })

  it("migrates v5 to v6 manually with verified backup, summary backfill, done archival, and consolidation cleanup", async () => {
    const { directory, path } = createV5Fixture(5)
    const result = migrateProjectMemoryToV6(directory)
    expect(result).toMatchObject({
      migrated: true,
      fromVersion: 5,
      toVersion: 6,
      tasksMigrated: 2,
      tasksArchived: 1,
      knowledgeMigrated: 1,
    })
    expect(result.backupPath).toContain("pre-brain")

    const backup = openSqlite(result.backupPath!, true)
    try {
      expect(backup.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
      expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 5 })
    } finally {
      backup.close()
    }

    expect(inspectProjectMemorySchema(directory)).toBeNull()
    const memory = openProjectMemory(directory, { readonly: true })
    try {
      const active = memory.store.getTask("T-ACTIVE")!
      expect(active).toMatchObject({
        id: "T-ACTIVE",
        status: "blocked",
        version: 2,
        archivedAt: null,
        summary: "CPU verified. Physical proof pending.",
      })
      const done = memory.store.getTask("T-DONE")!
      expect(done.archivedAt).toBe(3000)
      expect(memory.store.getNote("rule")).toMatchObject({
        id: "rule",
        version: 7,
        topic: "safety",
        summary: "Do not commit project memory.",
        status: "active",
      })
      expect(memory.store.listRevisions("task", "T-ACTIVE").map((r) => r.version)).toEqual([2, 1])
      expect(memory.store.getTaskRevision("T-ACTIVE", 1).description).toBe("CPU only.")
      expect(memory.store.searchTasks({ query: "Physical proof" }).items.map((t) => t.id)).toEqual(["T-ACTIVE"])
    } finally {
      memory.store.close()
    }

    const raw = openSqlite(path, true)
    try {
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'memory_consolidation%' OR name = 'memory_dirty'").all()).toEqual([])
    } finally {
      raw.close()
    }

    expect((await createMemoryOverviewTool(directory).execute({})).content).toContain(path)
  })

  it("supports --dry-run without modifying the source database", () => {
    const { directory, path } = createV5Fixture(5)
    const beforeBytes = readFileSync(path)
    const persistentFiles = () =>
      readdirSync(join(directory, ".opencode", "memory"))
        .filter((file) => !file.endsWith("-shm") && !file.endsWith("-wal"))
        .sort()
    const beforeFiles = persistentFiles()

    const report = runManualMigration({ projectDirectory: directory, dryRun: true })
    expect(report.dryRun).toBe(true)
    expect(report.migration.migrated).toBe(true)
    expect(report.metrics.activeTasks).toBe(1)
    expect(report.metrics.archivedTasks).toBe(1)

    expect(readFileSync(path)).toEqual(beforeBytes)
    expect(persistentFiles()).toEqual(beforeFiles)
  })

  it("refuses future schema 7 without modifying it", () => {
    const { directory, path } = createV5Fixture(7)
    const bytes = readFileSync(path)
    expect(inspectProjectMemorySchema(directory)).toEqual({ path, foundVersion: 7, expectedVersion: 6 })
    expect(() => migrateProjectMemoryToV6(directory)).toThrow("Unsupported future memory schema")
    expect(readFileSync(path)).toEqual(bytes)
    expect(readdirSync(join(directory, ".opencode", "memory")).some((file) => file.endsWith(".bak"))).toBe(false)
  })

  it("is idempotent on an already migrated v6 store", () => {
    const { directory } = createV5Fixture(5)
    migrateProjectMemoryToV6(directory)
    const second = migrateProjectMemoryToV6(directory)
    expect(second).toMatchObject({ migrated: false, fromVersion: 6, toVersion: 6, backupPath: null })
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((file) => file.endsWith(".bak"))).toHaveLength(1)
  })

  it("never creates a missing store during schema inspection", () => {
    const directory = createTemporaryDirectory("froggy-no-upgrade-")
    directories.push(directory)
    expect(inspectProjectMemorySchema(directory)).toBeNull()
    expect(readdirSync(directory)).toEqual([])
  })
})
