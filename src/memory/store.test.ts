import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "./bounds"
import { openSqlite } from "./sqlite"
import { MemoryStore } from "./store"

const directories: string[] = []
const stores: MemoryStore[] = []

function store(budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const directory = createTemporaryDirectory("froggy-memory-")
  directories.push(directory)
  const path = join(directory, "memory.db")
  const database = openSqlite(path)
  const memory = new MemoryStore(database, path, false, budgets)
  stores.push(memory)
  return { directory, path, database, memory }
}

afterEach(() => {
  for (const instance of stores.splice(0)) instance.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("memory store v6", () => {
  it("updates task status, summary, refs, and description together", () => {
    const { memory } = store()
    memory.saveTask("T", {
      title: "Task",
      status: "blocked",
      summary: "Waiting on input",
      description: "Coordinator hold.",
      refs: { branch: "task/T", evidencePaths: [".audit/a.log"] },
    })
    memory.saveTask("T", {
      status: "in-progress",
      summary: "Active work",
      description: "Hold released.",
      refs: { sessionID: "ses_1" },
    }, 1)
    expect(memory.getTask("T")).toMatchObject({
      version: 2,
      status: "in-progress",
      summary: "Active work",
      description: "Hold released.",
      refs: { branch: "task/T", sessionID: "ses_1", evidencePaths: [".audit/a.log"] },
      archivedAt: null,
    })
  })

  it("keeps unrelated task fields when saving a patch", () => {
    const { memory } = store()
    memory.saveTask("T", { title: "Task", description: "Scope and acceptance." })
    memory.saveTask("T", { status: "review" }, 1)
    expect(memory.getTask("T")).toMatchObject({ title: "Task", description: "Scope and acceptance.", status: "review" })
  })

  it("auto-archives done tasks and unarchives them when reopened", () => {
    const { memory } = store()
    const created = memory.saveTask("T", { title: "Task", status: "in-progress" })
    const done = memory.saveTask("T", { status: "done" }, created.version)
    expect(done.archived).toBe(true)
    expect(memory.getTask("T")?.archivedAt).not.toBeNull()
    expect(memory.listTasks().items).toEqual([])
    expect(memory.listTasks({ statuses: ["done"] }).items.map((t) => t.id)).toEqual(["T"])

    const reopened = memory.saveTask("T", { status: "in-progress" }, done.version)
    expect(reopened.archived).toBeUndefined()
    expect(memory.getTask("T")?.archivedAt).toBeNull()
    expect(memory.listTasks().items.map((t) => t.id)).toEqual(["T"])
  })

  it("supports parentId hierarchy and rejects cycles", () => {
    const { memory } = store()
    memory.saveTask("EPIC", { title: "Epic" })
    memory.saveTask("CHILD", { title: "Child", parentId: "EPIC" })
    expect(() => memory.saveTask("EPIC", { parentId: "CHILD" }, 1)).toThrow("cycle")
    expect(() => memory.saveTask("SELF", { title: "Self", parentId: "SELF" })).toThrow("own parent")
    expect(memory.getTaskContext("EPIC")?.children.map((c) => c.id)).toEqual(["CHILD"])
    expect(memory.listTasks({ parentId: "EPIC" }).items.map((t) => t.id)).toEqual(["CHILD"])
  })

  it("logs O(1) cold task events without bumping task version or reindexing tasks_search", () => {
    const { memory, database } = store()
    memory.saveTask("T", { title: "Epic", description: "Current working state only." })
    const versionBefore = memory.getTask("T")!.version
    const revisionsBefore = memory.listRevisions("task", "T")

    database.exec("CREATE TEMP TABLE fts_audit (hit INTEGER);")
    database.exec(`
      CREATE TEMP TRIGGER track_tasks_search AFTER UPDATE OF title, summary, description ON tasks
      WHEN old.title != new.title OR old.summary != new.summary OR old.description != new.description
      BEGIN INSERT INTO fts_audit VALUES (1); END;
    `)

    // Status/refs update and event logging must NOT trigger FTS reindexing of tasks_search.
    memory.saveTask("T", { status: "review", refs: { branch: "task/T" } }, versionBefore)
    const logged = memory.logTaskEvent("T", {
      kind: "review",
      summary: "Reviewer ACCEPT after 224/224 pass",
      sha: "a1bd0fab1b921af5463845f0b211c15cc80d003b",
      sessionID: "ses_review_42",
      evidencePath: ".audit/T/review.json",
    })
    expect(logged.id).toBeGreaterThan(0)
    expect(database.prepare("SELECT count(*) AS count FROM fts_audit").get()).toEqual({ count: 0 })

    // Logging an event did not create an extra task version or revision beyond the status update.
    expect(memory.getTask("T")!.version).toBe(versionBefore + 1)
    expect(memory.listRevisions("task", "T").length).toBe(revisionsBefore.length + 1)

    // Cold event is NOT injected into description, yet IS searchable via task-board search.
    expect(memory.getTask("T")!.description).toBe("Current working state only.")
    expect(memory.getTaskContext("T")!.eventCount).toBe(1)
    expect(memory.searchTasks({ query: "ses_review_42" }).items.map((t) => t.id)).toEqual(["T"])
    expect(memory.searchTasks({ query: "a1bd0fab1b921af5463845f0b211c15cc80d003b" }).items.map((t) => t.id)).toEqual(["T"])
    expect(memory.listTaskEvents("T", { kind: "review" }).items).toHaveLength(1)
  })

  it("paginates tasks and knowledge cleanly with nextOffset", () => {
    const { memory } = store()
    for (let index = 0; index < 30; index++) {
      memory.saveTask(`T${String(index).padStart(2, "0")}`, { title: `Task ${index}` })
      memory.saveNote(`K${String(index).padStart(2, "0")}`, { title: `Entry ${index}`, topic: "build", content: "Keep." })
    }
    const firstTasks = memory.listTasks({ limit: 10, offset: 0 })
    expect(firstTasks).toMatchObject({ total: 30, offset: 0, limit: 10, nextOffset: 10 })
    expect(firstTasks.items).toHaveLength(10)

    const lastTasks = memory.listTasks({ limit: 10, offset: 20 })
    expect(lastTasks.nextOffset).toBeNull()

    const firstNotes = memory.listNotes({ topic: "build", limit: 12, offset: 0 })
    expect(firstNotes).toMatchObject({ total: 30, nextOffset: 12 })
    expect(firstNotes.items).toHaveLength(12)
  })

  it("orders task results by latest update then ID", () => {
    const { memory, database } = store()
    for (const id of ["C", "B", "A"]) memory.saveTask(id, { title: id })
    database.exec("UPDATE tasks SET updated_at = CASE WHEN id = 'C' THEN 20 ELSE 10 END")
    expect(memory.listTasks().items.map(({ id }) => id)).toEqual(["C", "A", "B"])
  })

  it("keeps inventory totals and topics in one read snapshot", () => {
    const { memory, database, path } = store()
    memory.saveNote("first", { title: "First", topic: "build", content: "Keep." })
    const writer = new MemoryStore(openSqlite(path), path)
    stores.push(writer)
    const reader = new MemoryStore({
      exec: (sql) => database.exec(sql),
      prepare: (sql) => {
        if (sql.startsWith("SELECT topic, count(*)")) {
          writer.saveNote("second", { title: "Second", topic: "runtime", content: "Keep." })
        }
        return database.prepare(sql)
      },
      serialize: () => database.serialize(),
      close: () => {},
    }, undefined, true)

    expect(reader.knowledgeInventory()).toEqual({
      knowledgeCount: 1,
      supersededCount: 0,
      topicCount: 1,
      topics: [{ topic: "build", count: 1 }],
    })
  })

  it("supports pinned core rules, supersession, sources, and duplicate hints on knowledge", () => {
    const { memory } = store()
    const first = memory.saveNote("old-routing", {
      topic: "orchestration",
      title: "Model routing policy",
      summary: "Use normal pool for routine work.",
      content: "Route normal tasks to DeepSeek.",
      sources: [".opencode/orchestrator.md"],
      pinned: true,
    })
    expect(memory.getNote("old-routing")).toMatchObject({ pinned: true, status: "active", sources: [".opencode/orchestrator.md"] })

    const replacement = memory.saveNote("new-routing", {
      topic: "orchestration",
      title: "Updated model routing policy",
      summary: "Use GLM-5.4 for complex and DeepSeek for normal.",
      content: "Updated routing table.",
      pinned: true,
    })
    expect(replacement.similarEntries?.some((entry) => entry.id === "old-routing")).toBe(true)

    memory.saveNote("old-routing", { pinned: false, status: "superseded", supersededBy: "new-routing" }, first.version)
    expect(memory.listNotes({ query: "routing" }).items.map((n) => n.id)).toEqual(["new-routing"])
    expect(memory.listNotes({ query: "routing", includeSuperseded: true }).items.map((n) => n.id)).toContain("old-routing")
    expect(memory.listNotes({ pinnedOnly: true }).items.map((n) => n.id)).toEqual(["new-routing"])
  })

  it("enforces hard budgets and grandfathering on existing oversized records", () => {
    const { memory, database } = store({ ...DEFAULT_MEMORY_BUDGETS, taskSoftChars: 50, taskHardChars: 100, knowledgeSoftChars: 50, knowledgeHardChars: 100 })
    expect(() => memory.saveTask("BIG", { title: "Big", description: "x".repeat(120) })).toThrow("exceeds the 100-char budget")
    expect(() => memory.saveNote("KBIG", { topic: "build", title: "Big", content: "x".repeat(120) })).toThrow("exceeds the 100-char budget")

    // Simulate a legacy grandfathered task exceeding budget.
    memory.saveTask("LEGACY", { title: "Legacy", description: "short" })
    database.prepare("UPDATE tasks SET description = ? WHERE id = 'LEGACY'").run("x".repeat(200))

    // Status update without changing description succeeds.
    const statusUpdate = memory.saveTask("LEGACY", { status: "review" }, 1)
    expect(statusUpdate.version).toBe(2)

    // Growing above 200 fails.
    expect(() => memory.saveTask("LEGACY", { description: "x".repeat(220) }, 2)).toThrow("exceeds the 100-char budget")

    // Strictly shrinking from 200 to 150 succeeds with warning.
    const shrunk = memory.saveTask("LEGACY", { description: "x".repeat(150) }, 2)
    expect(shrunk.warning).toContain("reduced from 200")
  })

  it("computes zero-token SQL health report and brain brief", () => {
    const { memory, database } = store({ ...DEFAULT_MEMORY_BUDGETS, taskSoftChars: 50, taskHardChars: 100 })
    memory.saveTask("STALE", { title: "Stale work", status: "in-progress", description: "Old" })
    database.prepare("UPDATE tasks SET updated_at = ? WHERE id = 'STALE'").run(Date.now() - 10 * 86_400_000)
    memory.saveTask("OVER", { title: "Over", status: "review", description: "ok" })
    database.prepare("UPDATE tasks SET description = ? WHERE id = 'OVER'").run("x".repeat(200))
    memory.saveNote("PIN", { topic: "rules", title: "Disk rule", summary: "Always build on disk", content: "No /tmp builds.", pinned: true })

    const brief = memory.brainBrief({ staleDays: 7 })
    expect(brief.pinnedKnowledge.map((k) => k.id)).toEqual(["PIN"])
    expect(brief.health.oversizedTaskCount).toBe(1)
    expect(brief.health.staleActiveTaskCount).toBe(1)
    expect(brief.health.staleActiveTasks[0].id).toBe("STALE")
  })

  it("rotates manual backups beyond keep while preserving pre-migration backups", () => {
    const { memory, directory } = store({ ...DEFAULT_MEMORY_BUDGETS, maxBackups: 2 })
    memory.saveTask("T", { title: "Task" })
    const b1 = memory.backup(2)
    const b2 = memory.backup(2)
    const b3 = memory.backup(2)
    expect(b1.pruned).toHaveLength(0)
    expect(b2.pruned).toHaveLength(0)
    expect(b3.pruned).toHaveLength(1)
    expect(existsSync(b3.path)).toBe(true)
    expect(readdirSync(directory).filter((name) => name.includes(".backup-"))).toHaveLength(2)
  })

  it.each(["archived", "unknown"])("rejects unsupported task status %s", (status) => {
    const { memory } = store()
    expect(() => memory.saveTask("T", { title: "Task", status })).toThrow("Invalid task status")
    expect(memory.getTask("T")).toBeNull()
  })

  it("rejects a competing connection's task update", () => {
    const { memory: first, database, path } = store()
    first.saveTask("T", { title: "Task" })
    const second = new MemoryStore(openSqlite(path), path)
    stores.push(second)
    second.saveTask("T", { description: "Second writer" }, 1)
    expect(() => first.saveTask("T", { description: "Stale writer" }, 1)).toThrow("expected version 1, current 2")
    expect(database.prepare("SELECT description FROM tasks WHERE id = 'T'").get()).toEqual({ description: "Second writer" })
  })

  it("searches knowledge by content and topic", () => {
    const { memory } = store()
    memory.saveNote("idle", { title: "Idle scheduling", topic: "performance", content: "Measure cycle accounting." })
    expect(memory.listNotes({ query: "accounting", topic: "performance" }).items.map(({ id }) => id)).toEqual(["idle"])
    expect(memory.listNotes({ query: "accounting", topic: "build" }).items).toEqual([])
  })

  it("does not reuse a deleted knowledge version when its ID is recreated", () => {
    const { memory } = store()
    const first = memory.saveNote("rule", { title: "Rule", topic: "constraints", content: "Original." })
    memory.removeNote("rule", first.version)
    const replacement = memory.saveNote("rule", { title: "Rule", topic: "constraints", content: "Replacement." })
    expect(replacement.version).toBeGreaterThan(first.version)
    expect(() => memory.removeNote("rule", first.version)).toThrow("changed")
  })

  it.each(["", " "])("rejects blank knowledge content %j", (content) => {
    const { memory } = store()
    expect(() => memory.saveNote("rule", { title: "Rule", topic: "constraints", content })).toThrow("content is required")
  })
})

describe("unchanged saves", () => {
  it.each([
    {},
    { description: "Second." },
    { title: "Task", status: "review", description: "Second." },
    { title: " Task " },
  ])("preserves task state and recovery without storage writes for patch %j", (patch) => {
    const { memory, database } = store()
    const clock = spyOn(Date, "now").mockReturnValue(1_000)
    try {
      const first = memory.saveTask("T", { title: "Task", status: "review", description: "First." })
      const previous = memory.getTask("T")
      if (!previous) throw new Error("Expected saved task")
      clock.mockReturnValue(2_000)
      const second = memory.saveTask("T", { description: "Second." }, first.version)
      const current = memory.getTask("T")
      const history = memory.listRevisions("task", "T")
      const changes = database.prepare("SELECT total_changes() AS count").get()
      const bytes = Buffer.from(database.serialize())

      clock.mockReturnValue(3_000)
      const repeated = memory.saveTask("T", patch, second.version)

      expect({ receipt: repeated, current: memory.getTask("T"), history: memory.listRevisions("task", "T") }).toEqual({
        receipt: { id: "T", version: second.version, created: false }, current, history,
      })
      expect(memory.getTaskRevision("T", first.version)).toEqual(previous)
      expect(database.prepare("SELECT total_changes() AS count").get()).toEqual(changes)
      expect(Buffer.from(database.serialize()).equals(bytes)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it.each([
    {},
    { content: "Second." },
    { topic: "build", title: "Rule", content: "Second." },
    { topic: " build ", title: " Rule " },
  ])("preserves knowledge state, recovery and search without storage writes for patch %j", (patch) => {
    const { memory, database } = store()
    const clock = spyOn(Date, "now").mockReturnValue(1_000)
    try {
      const first = memory.saveNote("rule", { topic: "build", title: "Rule", content: "First." })
      const previous = memory.getNote("rule")
      if (!previous) throw new Error("Expected saved knowledge")
      clock.mockReturnValue(2_000)
      const second = memory.saveNote("rule", { content: "Second." }, first.version)
      const current = memory.getNote("rule")
      const history = memory.listRevisions("knowledge", "rule")
      const search = memory.listNotes({ query: "Second" })
      const changes = database.prepare("SELECT total_changes() AS count").get()
      const bytes = Buffer.from(database.serialize())

      clock.mockReturnValue(3_000)
      const repeated = memory.saveNote("rule", patch, second.version)

      expect({ receipt: repeated, current: memory.getNote("rule"), history: memory.listRevisions("knowledge", "rule") }).toEqual({
        receipt: { id: "rule", version: second.version, created: false }, current, history,
      })
      expect(memory.getNoteRevision("rule", first.version)).toEqual(previous)
      expect(memory.listNotes({ query: "Second" })).toEqual(search)
      expect(database.prepare("SELECT total_changes() AS count").get()).toEqual(changes)
      expect(Buffer.from(database.serialize()).equals(bytes)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })
})
