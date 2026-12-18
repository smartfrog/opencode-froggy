import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { migrateProjectMemoryToV6, openProjectMemory } from "./project"
import { openSqlite } from "./sqlite"

const directories: string[] = []

function project() {
  const directory = createTemporaryDirectory("froggy-reliability-")
  directories.push(directory)
  return directory
}

function withStore(test: (store: ReturnType<typeof openProjectMemory>["store"]) => void) {
  const memory = openProjectMemory(project())
  try {
    test(memory.store)
  } finally {
    memory.store.close()
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("ranked knowledge search", () => {
  it("matches terms separated in the content", () => withStore((store) => {
    store.saveNote("heap", { title: "Build", topic: "runtime", content: "The heap has a ceiling of 6 GiB." })
    expect(store.listNotes({ query: "heap GiB" }).items.map((note) => note.id)).toEqual(["heap"])
  }))

  it("ranks a title match above a content-only match", () => withStore((store) => {
    store.saveNote("a", { title: "Background", topic: "build", content: "Authentication needs verification." })
    store.saveNote("z", { title: "Authentication", topic: "build", content: "Verify the caller." })
    expect(store.listNotes({ query: "authentication" }).items[0].id).toBe("z")
  }))

  it("matches accented text without requiring accents", () => withStore((store) => {
    store.saveNote("memoire", { title: "Mémoire", topic: "runtime", content: "Conserver les contraintes." })
    expect(store.listNotes({ query: "memoire" }).items.map((note) => note.id)).toEqual(["memoire"])
  }))

  it("searches technical paths as literal text", () => withStore((store) => {
    store.saveNote("path", { title: "Location", topic: "build", content: "Check src/memory/store.ts first." })
    expect(store.listNotes({ query: "src/memory/store.ts" }).items.map((note) => note.id)).toEqual(["path"])
  }))

  it("updates the index when knowledge changes", () => withStore((store) => {
    const saved = store.saveNote("rule", { title: "Rule", topic: "build", content: "Obsolete workaround." })
    store.saveNote("rule", { content: "Current solution." }, saved.version)
    expect(store.listNotes({ query: "obsolete" }).items).toEqual([])
  }))

  it.each(["\"", "*", "-", "NOT", "foo OR bar", "a:b"])("treats query %j as data", (query) => withStore((store) => {
    expect(() => store.listNotes({ query })).not.toThrow()
  }))
})

describe("restorable record history", () => {
  it("keeps only the last saved knowledge when it is removed", () => withStore((store) => {
    const first = store.saveNote("rule", { title: "Rule", topic: "build", content: "First." })
    store.saveNote("other", { title: "Other", topic: "build", content: "Unrelated." })
    const next = store.saveNote("rule", { content: "Second." }, first.version)
    const removed = store.removeNote("rule", next.version)
    expect(store.listRevisions("knowledge", "rule").map(({ version, operation }) => ({ version, operation }))).toEqual([
      { version: removed.version, operation: "remove" },
      { version: next.version, operation: "save" },
    ])
    expect(() => store.getNoteRevision("rule", first.version)).toThrow("version not found")
  }))

  it("lists only the requested task's revisions newest first", () => withStore((store) => {
    const first = store.saveTask("T", { title: "Task" })
    store.saveTask("other", { title: "Other" })
    const next = store.saveTask("T", { description: "Updated." }, first.version)
    const restored = store.restoreTask("T", first.version, next.version)
    expect(store.listRevisions("task", "T").map(({ version }) => version)).toEqual([
      restored.version, next.version,
    ])
  }))

  it("keeps only current and previous knowledge across repeated saves", () => withStore((store) => {
    const first = store.saveNote("rule", { title: "Rule", topic: "build", content: "First." })
    const second = store.saveNote("rule", { content: "Second." }, first.version)
    const third = store.saveNote("rule", { content: "Third." }, second.version)
    expect(store.listRevisions("knowledge", "rule").map(({ version }) => version)).toEqual([third.version, second.version])
    expect(store.getNoteRevision("rule", second.version).content).toBe("Second.")
    expect(() => store.getNoteRevision("rule", first.version)).toThrow("version not found")
  }))

  it("restores removed knowledge with its deletion version", () => withStore((store) => {
    const first = store.saveNote("rule", { title: "Rule", topic: "constraints", content: "Unique recovery information." })
    const removed = store.removeNote("rule", first.version)
    store.restoreNote("rule", first.version, removed.version)
    expect(store.getNote("rule")?.content).toBe("Unique recovery information.")
  }))

  it("rejects restoration over a competing update", () => withStore((store) => {
    const first = store.saveNote("rule", { title: "Rule", topic: "build", content: "First." })
    store.saveNote("rule", { content: "Second." }, first.version)
    expect(() => store.restoreNote("rule", first.version, first.version)).toThrow("changed")
  }))

  it("restores task metadata and description together", () => withStore((store) => {
    const first = store.saveTask("T", { title: "Original", status: "blocked", description: "Keep the blocker." })
    const next = store.saveTask("T", { title: "Wrong", status: "done", description: "Lost." }, first.version)
    store.restoreTask("T", first.version, next.version)
    expect(store.getTask("T")).toMatchObject({ title: "Original", status: "blocked", description: "Keep the blocker.", version: 3, archivedAt: null })
  }))

  it.each([false, true])("restores identical task content as a new version (previous=%j)", (previous) => withStore((store) => {
    const first = store.saveTask("T", { title: "Task", description: "Keep." })
    const current = previous ? store.restoreTask("T", first.version, first.version) : first
    const restored = store.restoreTask("T", first.version, current.version)
    expect(restored.version).toBeGreaterThan(current.version)
    expect(restored.created).toBe(false)
    expect(store.getTask("T")).toMatchObject({ title: "Task", description: "Keep.", version: restored.version })
    expect(store.listRevisions("task", "T").map(({ version }) => version)).toEqual([restored.version, current.version])
  }))

  it.each([false, true])("restores identical knowledge content as a new version (previous=%j)", (previous) => withStore((store) => {
    const first = store.saveNote("rule", { topic: "build", title: "Rule", content: "Keep." })
    const current = previous ? store.restoreNote("rule", first.version, first.version) : first
    const restored = store.restoreNote("rule", first.version, current.version)
    expect(restored.version).toBeGreaterThan(current.version)
    expect(restored.created).toBe(false)
    expect(store.getNote("rule")).toMatchObject({ topic: "build", title: "Rule", content: "Keep.", version: restored.version })
    expect(store.listRevisions("knowledge", "rule").map(({ version }) => version)).toEqual([restored.version, current.version])
  }))
})

describe("verified standalone backups", () => {
  it("restores current state and history from a backup while the source is open", () => {
    const source = openProjectMemory(project())
    try {
      const first = source.store.saveNote("rule", { title: "Rule", topic: "build", content: "First." })
      const next = source.store.saveNote("rule", { content: "Second." }, first.version)
      const backup = source.store.backup()
      const target = project()
      mkdirSync(join(target, ".opencode", "memory"), { recursive: true })
      copyFileSync(backup.path, join(target, ".opencode", "memory", "memory.db"))
      const recovered = openProjectMemory(target)
      try {
        recovered.store.restoreNote("rule", first.version, next.version)
        expect(recovered.store.getNote("rule")?.content).toBe("First.")
      } finally {
        recovered.store.close()
      }
    } finally {
      source.store.close()
    }
  })

  it("creates a standalone backup without WAL sidecars", () => withStore((store) => {
    store.saveTask("T", { title: "Task" })
    const backup = store.backup()
    expect(existsSync(`${backup.path}-wal`)).toBe(false)
    expect(existsSync(`${backup.path}-shm`)).toBe(false)
    const copy = openSqlite(backup.path, true)
    try {
      expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
    } finally {
      copy.close()
    }
  }))
})

describe("manual schema 2 to 6 migration", () => {
  it("backs up existing data and seeds restorable history and search", () => {
    const directory = project()
    const path = join(directory, ".opencode", "memory")
    mkdirSync(path, { recursive: true })
    const database = openSqlite(join(path, "memory.db"))
    database.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT, description TEXT, version INTEGER, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE knowledge (version INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, topic TEXT, title TEXT, content TEXT, updated_at INTEGER);
      INSERT INTO tasks VALUES ('T', 'Task', 'blocked', 'Original', 7, 1, 2);
      INSERT INTO knowledge VALUES (12, 'rule', 'build', 'Original', 'Heap ceiling is 6 GiB.', 2);
      PRAGMA user_version=2;
    `)
    database.close()

    const result = migrateProjectMemoryToV6(directory)
    expect(result.backupPath).not.toBeNull()
    const upgraded = openProjectMemory(directory)
    try {
      expect(upgraded.store.listNotes({ query: "heap GiB" }).items[0].version).toBe(12)
      const next = upgraded.store.saveTask("T", { description: "Changed" }, 7)
      upgraded.store.restoreTask("T", 7, next.version)
      expect(upgraded.store.getTask("T")?.description).toBe("Original")
    } finally {
      upgraded.store.close()
    }
    expect(readdirSync(path).filter((name) => name.endsWith(".bak"))).toHaveLength(1)
  })
})
