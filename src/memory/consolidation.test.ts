import { afterEach, describe, expect, it } from "bun:test"
import { openSqlite, type SqliteDatabase } from "./sqlite"
import { MemoryStore } from "./store"

const databases: SqliteDatabase[] = []

function fixture() {
  const database = openSqlite(":memory:")
  databases.push(database)
  const store = new MemoryStore(database)
  const fill = (count = 30) => {
    for (let index = 0; index < count; index++) store.saveTask(`T${index}`, { title: `Task ${index}`, description: "Original." })
  }
  const begin = () => {
    const pass = store.consolidation.reserve()!
    store.consolidation.attach(pass.token, "ses_consolidation")
    const writer = new MemoryStore(database, undefined, true, { sessionID: "ses_consolidation", consolidationToken: pass.token })
    return { ...pass, writer }
  }
  return { database, store, fill, begin }
}

afterEach(() => { for (const database of databases.splice(0)) database.close() })

describe("useful memory mutations", () => {
  it("becomes due at exactly thirty committed mutations", () => {
    const { store, fill } = fixture()
    fill(29)
    expect(store.consolidation.status()).toMatchObject({ pendingMutations: 29, due: false })
    store.saveNote("rule", { title: "Rule", topic: "build", content: "Constraint." })
    expect(store.consolidation.status()).toMatchObject({ pendingMutations: 30, due: true })
  })

  it("counts a batch edit once rather than once per replacement", () => {
    const { store } = fixture()
    store.saveTask("T", { title: "Task", description: "First. Second." })
    store.editTask("T", [{ oldText: "First", newText: "Current" }, { oldText: "Second", newText: "Next" }], 1)
    expect(store.consolidation.status().pendingMutations).toBe(2)
  })

  it("does not count reads, no-ops or errors", () => {
    const { store } = fixture()
    store.saveTask("T", { title: "Task", description: "Original." })
    store.getTask("T")
    store.saveTask("T", {}, 1)
    store.editTask("T", [{ oldText: "Original", newText: "Original" }], 1)
    expect(() => store.saveTask("T", { status: "done" }, 9)).toThrow("changed")
    expect(() => store.editTask("T", [{ oldText: "missing", newText: "New" }], 1)).toThrow("not found")
    expect(store.consolidation.status().pendingMutations).toBe(1)
  })

  it("counts removal and a restore that changes fields", () => {
    const { store } = fixture()
    const first = store.saveNote("rule", { title: "Rule", topic: "build", content: "Original." })
    const removed = store.removeNote("rule", first.version)
    store.restoreNote("rule", first.version, removed.version)
    expect(store.consolidation.status().pendingMutations).toBe(3)
  })

  it("excludes a restore with identical fields despite its new recovery version", () => {
    const { store } = fixture()
    const first = store.saveTask("T", { title: "Task" })
    store.restoreTask("T", first.version, first.version)
    expect(store.consolidation.status().pendingMutations).toBe(1)
  })

  it("tracks repeated mutations independently of bounded recovery history", () => {
    const { store } = fixture()
    let saved = store.saveTask("T", { title: "Task" })
    for (let index = 1; index < 35; index++) saved = store.saveTask("T", { description: String(index) }, saved.version)
    expect(store.listRevisions("task", "T")).toHaveLength(2)
    expect(store.consolidation.status().pendingMutations).toBe(35)
    expect(store.consolidation.reserve()!.items).toHaveLength(1)
  })

  it("rolls back content and recovery when tracking fails", () => {
    const { database, store } = fixture()
    store.saveTask("T", { title: "Task", description: "Original." })
    database.exec("CREATE TRIGGER reject_tracking BEFORE UPDATE ON memory_dirty BEGIN SELECT RAISE(ABORT, 'Tracking failed'); END")
    expect(() => store.saveTask("T", { description: "Changed." }, 1)).toThrow("Tracking failed")
    expect(store.getTask("T")).toMatchObject({ description: "Original.", version: 1 })
    expect(store.listRevisions("task", "T")).toHaveLength(1)
    expect(store.consolidation.status().pendingMutations).toBe(1)
  })
})

describe("targeted consolidation", () => {
  it("coalesces admission into a single active pass", () => {
    const { store, fill } = fixture()
    fill()
    const first = store.consolidation.reserve()!
    expect(store.consolidation.reserve()).toBeNull()
    expect(store.consolidation.status().active?.token).toBe(first.token)
  })

  it("does not admit work below the threshold", () => {
    const { store, fill } = fixture()
    fill(29)
    expect(store.consolidation.reserve()).toBeNull()
  })

  it("excludes its own writes and acknowledges their resulting version", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer, token } = begin()
    const saved = writer.saveTask("T0", { description: "Current synthesis." }, 1)
    expect(store.consolidation.status().pendingMutations).toBe(30)
    writer.consolidation.ack(token, "ses_consolidation", "task", "T0", saved.version)
    expect(store.consolidation.status().pendingMutations).toBe(29)
  })

  it("does not let fresh rereads absorb concurrent changes after the snapshot", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer, token } = begin()
    store.saveTask("T0", { description: "Concurrent decision." }, 1)
    expect(() => writer.saveTask("T0", { description: "Rewrite." }, 2)).toThrow("changed during consolidation")
    expect(() => writer.consolidation.ack(token, "ses_consolidation", "task", "T0", 2)).toThrow()
    expect(store.consolidation.status().pendingMutations).toBe(31)
  })

  it("does not acknowledge arrivals after a consolidation rewrite", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer, token } = begin()
    const saved = writer.saveTask("T0", { description: "Synthesis." }, 1)
    store.saveTask("T0", { description: "New execution decision." }, saved.version)
    expect(() => writer.consolidation.ack(token, "ses_consolidation", "task", "T0", saved.version)).toThrow()
    expect(store.consolidation.status().pendingMutations).toBe(31)
  })

  it("keeps a different concurrent record due when the pass finishes", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer, token, items } = begin()
    store.saveTask("later", { title: "Arrived during review" })
    for (const item of items) writer.consolidation.ack(token, "ses_consolidation", item.entity, item.id, item.version)
    writer.consolidation.finish(token, "ses_consolidation")
    expect(store.consolidation.status()).toMatchObject({ pendingMutations: 1, due: false, active: null })
  })

  it("requires the bound session and pass token for writes", () => {
    const { database, store, fill, begin } = fixture()
    fill()
    begin()
    const untagged = new MemoryStore(database, undefined, true, { sessionID: "ses_consolidation" })
    expect(() => untagged.saveTask("T0", { description: "Unattributed rewrite." }, 1)).toThrow("consolidation token")
    expect(store.getTask("T0")?.description).toBe("Original.")
  })

  it("cannot change task status during consolidation", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer } = begin()
    expect(() => writer.saveTask("T0", { status: "done" }, 1)).toThrow("cannot change task status")
    expect(store.getTask("T0")?.status).toBe("todo")
  })

  it("can include an existing pertinent dependency without counting its own edit", () => {
    const { database, store, fill, begin } = fixture()
    const note = store.saveNote("rule", { title: "Rule", topic: "build", content: "Original." })
    fill(29)
    const { writer, token } = begin()
    writer.consolidation.ack(token, "ses_consolidation", "knowledge", "rule", note.version)
    writer.consolidation.finish(token, "ses_consolidation")
    store.saveTask("another", { title: "Next mutation" })
    const next = store.consolidation.reserve()!
    store.consolidation.attach(next.token, "ses_next")
    store.consolidation.include(next.token, "ses_next", "knowledge", "rule")
    const nextWriter = new MemoryStore(database, undefined, true, { sessionID: "ses_next", consolidationToken: next.token })
    const saved = nextWriter.editNote("rule", [{ oldText: "Original", newText: "Current" }], note.version)
    nextWriter.consolidation.ack(next.token, "ses_next", "knowledge", "rule", saved.version)
    expect(store.consolidation.status().pendingMutations).toBe(30)
  })

  it("rejects writes from a completed consolidation session", () => {
    const { fill, begin } = fixture()
    fill()
    const { writer, token } = begin()
    writer.consolidation.finish(token, "ses_consolidation")
    expect(() => writer.saveTask("T0", { description: "Late rewrite." }, 1)).toThrow("not active")
  })

  it("leaves unacknowledged work recoverable after cancellation", () => {
    const { store, fill, begin } = fixture()
    fill()
    const { writer, token } = begin()
    const saved = writer.saveTask("T0", { description: "Partially consolidated." }, 1)
    store.consolidation.cancel(token)
    expect(() => writer.saveTask("T0", { description: "Late rewrite." }, saved.version)).toThrow("not active")
    const next = store.consolidation.reserve()!
    expect(next.items.find((item) => item.id === "T0")?.version).toBe(saved.version)
    expect(store.consolidation.status().pendingMutations).toBe(30)
  })
})
