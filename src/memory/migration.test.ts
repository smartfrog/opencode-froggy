import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { migrateMemoryToV6 } from "./migration"
import { migrateProjectMemoryToV6, openProjectMemory } from "./project"
import { openSqlite } from "./sqlite"

const directories: string[] = []

function legacy() {
  const directory = createTemporaryDirectory("froggy-migration-")
  directories.push(directory)
  const memory = join(directory, ".opencode", "memory")
  mkdirSync(memory, { recursive: true })
  const path = join(memory, "memory.db")
  const database = openSqlite(path)
  database.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT, status TEXT, objective TEXT, acceptance TEXT,
      current_state TEXT, next_action TEXT, blockers TEXT, knowledge_refs TEXT,
      evidence TEXT, assignments TEXT, revision INTEGER, updated_at INTEGER,
      updated_by TEXT, updated_session TEXT
    );
    CREATE TABLE notes (
      id TEXT PRIMARY KEY, topic TEXT, kind TEXT, title TEXT, content TEXT,
      sources TEXT, status TEXT, superseded_by TEXT, revision INTEGER,
      updated_at INTEGER, updated_by TEXT, updated_session TEXT
    );
    CREATE TABLE history (entity TEXT, entity_id TEXT, revision INTEGER, snapshot TEXT);
  `)
  database.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "GAMEPLAY", "Reach gameplay", "review", "Run the game", "Reach playable state", "Worker dispatched; run unconfirmed",
    "Inspect evidence", "Private input custody unresolved", '["memory-limit"]', '["reports/trial.md"]',
    '["general ses_worker /worktree abc123"]', 7, 1234, "memory-manager", "ses_old",
  )
  database.prepare("INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "memory-limit", "constraints", "constraint", "Memory ceiling", "Keep usage below 6 GiB.", '["reports/memory.md"]',
    "active", null, 3, 1234, "memory-manager", "ses_old",
  )
  database.prepare("INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "old-limit", "constraints", "fact", "Old ceiling", "Refuted ceiling.", "[]", "superseded", "memory-limit", 2, 1000, "memory-manager", "ses_old",
  )
  database.prepare("INSERT INTO history VALUES (?, ?, ?, ?)").run("note", "memory-limit", 1, '{"content":"Earlier evidence"}')
  return { directory, memory, path, database }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("manual legacy v1 to v6 migration", () => {
  it("refuses automatic migration on openProjectMemory", () => {
    const fixture = legacy()
    fixture.database.close()
    expect(() => openProjectMemory(fixture.directory)).toThrow("Automatic migration is disabled")
    expect(readdirSync(fixture.memory).some((name) => name.endsWith(".bak"))).toBe(false)
  })

  it("keeps backups self-contained without WAL sidecars", () => {
    const fixture = legacy()
    fixture.database.close()
    const result = migrateProjectMemoryToV6(fixture.directory)
    const backup = result.backupPath!
    expect(existsSync(`${backup}-wal`)).toBe(false)
    expect(existsSync(`${backup}-shm`)).toBe(false)
    const copy = openSqlite(backup, true)
    expect(copy.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" })
    copy.close()
  })

  it("preserves oversized legacy labels in readable content", () => {
    const fixture = legacy()
    const title = "Original title ".repeat(300)
    const topic = "Original topic ".repeat(300)
    fixture.database.prepare("UPDATE tasks SET title = ?").run(title)
    fixture.database.prepare("UPDATE notes SET title = ?, topic = ?").run(title, topic)
    fixture.database.close()
    migrateProjectMemoryToV6(fixture.directory)
    const migrated = openProjectMemory(fixture.directory, { readonly: true })
    try {
      const task = migrated.store.getTask("GAMEPLAY")!
      const note = migrated.store.getNote("memory-limit")!
      expect(Array.from(task.title).length).toBeLessThanOrEqual(200)
      expect(task.description).toContain(title)
      expect(Array.from(note.topic).length).toBeLessThanOrEqual(80)
      expect(note.content).toContain(title)
      expect(note.content).toContain(topic)
    } finally {
      migrated.store.close()
    }
  })

  it("preserves task details, refs, and both active and superseded knowledge", () => {
    const fixture = legacy()
    fixture.database.close()
    migrateProjectMemoryToV6(fixture.directory)
    const migrated = openProjectMemory(fixture.directory, { readonly: true })
    try {
      const task = migrated.store.getTask("GAMEPLAY")!
      expect(task.status).toBe("review")
      expect(task.refs.evidencePaths).toEqual(["reports/trial.md"])
      for (const value of ["Run the game", "Reach playable state", "Worker dispatched; run unconfirmed", "Inspect evidence", "Private input custody unresolved"]) {
        expect(task.description).toContain(value)
      }
      const active = migrated.store.getNote("memory-limit")!
      expect(active).toMatchObject({ title: "Memory ceiling", topic: "constraints", status: "active", sources: ["reports/memory.md"] })
      const superseded = migrated.store.getNote("old-limit")!
      expect(superseded).toMatchObject({ status: "superseded", supersededBy: "memory-limit" })
      expect(migrated.store.listNotes().items.map((n) => n.id)).toEqual(["memory-limit"])
      expect(migrated.store.listNotes({ includeSuperseded: true }).items.map((n) => n.id)).toEqual(["memory-limit", "old-limit"])
    } finally {
      migrated.store.close()
    }
  })

  it("rolls back conversion when legacy references are invalid", () => {
    const fixture = legacy()
    fixture.database.exec("UPDATE tasks SET evidence = 'not JSON'")
    fixture.database.close()
    expect(() => migrateProjectMemoryToV6(fixture.directory)).toThrow()
    const original = openSqlite(fixture.path)
    try {
      expect(original.prepare("SELECT revision, evidence FROM tasks").get()).toEqual({ revision: 7, evidence: "not JSON" })
      expect(original.prepare("SELECT count(*) AS count FROM history").get()).toEqual({ count: 1 })
    } finally {
      original.close()
    }
  })

  it("keeps the source schema when backup creation fails", () => {
    const fixture = legacy()
    expect(() => migrateMemoryToV6(fixture.database, join(fixture.directory, "missing", "memory.db"))).toThrow()
    expect(fixture.database.prepare("SELECT revision FROM tasks").get()).toEqual({ revision: 7 })
    fixture.database.close()
  })

  it("maps an archived legacy task to done with archivedAt set", () => {
    const fixture = legacy()
    fixture.database.exec("UPDATE tasks SET status = 'archived'")
    fixture.database.close()
    migrateProjectMemoryToV6(fixture.directory)
    const migrated = openProjectMemory(fixture.directory, { readonly: true })
    try {
      const task = migrated.store.getTask("GAMEPLAY")!
      expect(task).toMatchObject({ status: "done", archivedAt: 1234 })
      expect(task.description).toContain("Previously archived")
    } finally {
      migrated.store.close()
    }
  })
})
