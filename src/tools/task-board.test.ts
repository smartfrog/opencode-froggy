import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { MemoryStore } from "../memory/store"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createTaskBoardTool } from "./task-board"

const directories: string[] = []
const manager = { agent: "memory-manager", sessionID: "ses_manager" }
const orchestrator = { agent: "orchestrator", sessionID: "ses_orchestrator" }
const productOwner = { agent: "product-owner", sessionID: "ses_po" }
const build = { agent: "build", sessionID: "ses_build" }
const worker = { agent: "general", sessionID: "ses_worker" }

function tool(budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const directory = createTemporaryDirectory("froggy-tasks-")
  directories.push(directory)
  return createTaskBoardTool(directory, budgets)
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("task-board schema and validation", () => {
  it("exposes v6 actions including search, events, and O(1) log", () => {
    expect(tool().input.properties.action.enum).toEqual([
      "list", "search", "get", "events", "grep", "history", "save", "edit", "log", "restore",
    ])
  })

  it.each(["note", "noteId", "noteIds"])("does not expose the retired %s field", (field) => {
    expect(tool().input.properties).not.toHaveProperty(field)
  })

  it.each(["note", "edit-note", "remove-notes"])("rejects retired action %s before opening memory", async (action) => {
    const memory = tool()
    await expect(memory.execute({ action, id: "T" }, orchestrator)).rejects.toThrow("action must be")
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })

  it.each([{ action: "list" }, { action: "search", query: "x" }, { action: "get", id: "T" }])("does not create a database for %j", async (input) => {
    const memory = tool()
    await expect(memory.execute(input, orchestrator)).rejects.toThrow("No project memory database exists")
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })

  it.each(["objective", "expectedRevision", "field", "item", "page", "format", "note", "noteId", "noteIds"])("rejects removed parameter %s", async (field) => {
    const memory = tool()
    await expect(memory.execute({ action: "save", id: "T", title: "Task", [field]: "old" }, orchestrator)).rejects.toThrow("Unsupported memory parameter")
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })

  it("rejects expectedVersion on reads", async () => {
    await expect(tool().execute({ action: "get", id: "T", expectedVersion: 1 }, orchestrator)).rejects.toThrow("only valid for writes")
  })

  it.each([undefined, "", null, 7, [], {}])("requires a current session for task writes with %j", async (sessionID) => {
    const memory = tool()
    await expect(memory.execute({ action: "save", id: "T", title: "Task" }, { agent: "orchestrator", sessionID })).rejects.toThrow("A current session is required")
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })

  it.each([undefined, "", "general", "explore", "code-reviewer", "memory-reviewer", "Orchestrator", "orchestrator "])("rejects task writes by read-only or non-exact agent %j", async (agent) => {
    const memory = tool()
    await expect(memory.execute({ action: "save", id: "T", title: "Task" }, { agent, sessionID: "ses_test" })).rejects.toThrow("Only coordinators or memory-manager")
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })

  it.each([
    { agent: "orchestrator" },
    { sessionID: "ses_orchestrator" },
    { context: orchestrator },
  ])("rejects forged task-save identity in input %j", async (identity) => {
    const memory = tool()
    const expected = "agent" in identity ? "Unsupported memory parameter" : "Only coordinators"
    await expect(memory.execute({ action: "save", id: "T", title: "Task", ...identity }, worker)).rejects.toThrow(expected)
    expect(existsSync(join(directories.at(-1)!, ".opencode"))).toBe(false)
  })
})

describe("direct coordinator task writes and O(1) cold event log", () => {
  it.each([
    ["orchestrator", orchestrator],
    ["product-owner", productOwner],
    ["build", build],
    ["memory-manager", manager],
  ])("allows %s to save tasks directly", async (_name, caller) => {
    const memory = tool()
    const receipt = JSON.parse((await memory.execute({
      action: "save",
      id: "T",
      title: "Task",
      summary: "Deliver vertical slice",
      status: "in-progress",
      description: "Scope and recovery references.",
      refs: { branch: "task/T", evidencePaths: [".audit/T/check.log"] },
    }, caller)).content)
    expect(receipt).toMatchObject({ id: "T", version: 1, created: true })
    const detail = (await memory.execute({ action: "get", id: "T" }, worker)).content
    expect(detail).toContain("**T** — Task")
    expect(detail).toContain("Summary: Deliver vertical slice")
    expect(detail).toContain("branch=`task/T`")
    expect(detail).toContain("`.audit/T/check.log`")
    expect(detail).toContain("Scope and recovery references.")
  })

  it("logs O(1) events without touching description or requiring expectedVersion and searches them via FTS5", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "T", title: "Chapter 2", description: "Current working state." }, orchestrator)
    const logged = JSON.parse((await memory.execute({
      action: "log",
      id: "T",
      kind: "review",
      summary: "Independent review GO on sync revision",
      sha: "d4205990deadbeef",
      sessionID: "ses_rev_99",
      evidencePath: ".audit/ch2/review.json",
    }, orchestrator)).content)
    expect(logged).toMatchObject({ taskId: "T", kind: "review" })

    const detail = (await memory.execute({ action: "get", id: "T" }, worker)).content
    expect(detail).toContain("Version: 1")
    expect(detail).toContain("Recent events (1 of 1")
    expect(detail).toContain("sha:d4205990deadbeef")

    const events = (await memory.execute({ action: "events", id: "T", kind: "review" }, worker)).content
    expect(events).toContain("Independent review GO on sync revision")

    const found = (await memory.execute({ action: "search", query: "d4205990deadbeef" }, worker)).content
    expect(found).toContain("| T |")
    expect(found).toContain("ses:ses_rev_99")
  })

  it("enforces body budget and supports grandfathering shrink on oversized legacy records", async () => {
    const memory = tool({ ...DEFAULT_MEMORY_BUDGETS, taskSoftChars: 50, taskHardChars: 100 })
    await expect(memory.execute({
      action: "save", id: "BIG", title: "Big", description: "x".repeat(120),
    }, orchestrator)).rejects.toThrow("exceeds the 100-char budget")

    // Seed a legacy oversized record directly in SQLite.
    await memory.execute({ action: "save", id: "OLD", title: "Old", description: "short" }, orchestrator)
    const db = openSqlite(join(directories.at(-1)!, ".opencode", "memory", "memory.db"))
    db.prepare("UPDATE tasks SET description = ? WHERE id = 'OLD'").run("x".repeat(250))
    db.close()

    // Status-only update succeeds without touching description.
    const statusOnly = JSON.parse((await memory.execute({ action: "save", id: "OLD", expectedVersion: 1, status: "review" }, orchestrator)).content)
    expect(statusOnly.version).toBe(2)

    // Shrinking succeeds with a warning; growing fails.
    const shrunk = JSON.parse((await memory.execute({ action: "save", id: "OLD", expectedVersion: 2, description: "x".repeat(180) }, orchestrator)).content)
    expect(shrunk.warning).toContain("reduced from 250")
    await expect(memory.execute({ action: "save", id: "OLD", expectedVersion: 3, description: "x".repeat(190) }, orchestrator)).rejects.toThrow("exceeds the 100-char budget")
  })
})

describe("task-board paginated L0/L1 reads", () => {
  it("groups active tasks with ~tok badges and hides archived done tasks by default", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "T1", title: "Open task", summary: "Waiting on review", status: "review" }, orchestrator)
    await memory.execute({ action: "save", id: "T2", title: "Done task", status: "done" }, orchestrator)
    const content = (await memory.execute({ action: "list" }, worker)).content
    expect(content).toContain("### review (1)")
    expect(content).toContain("**T1**")
    expect(content).toContain("tok)")
    expect(content).toContain("Waiting on review")
    expect(content).not.toContain("T2")
  })

  it("shows archived done tasks when filtered by status=done", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "T", title: "Done task", status: "done" }, orchestrator)
    await memory.execute({ action: "save", id: "open", title: "Open task" }, orchestrator)
    const content = (await memory.execute({ action: "list", status: "done" }, worker)).content
    expect(content).toContain("### done (1)")
    expect(content).toContain("**T**")
    expect(content).not.toContain("open")
  })

  it("paginates lists with default limit 25 and reports nextOffset", async () => {
    const memory = tool()
    for (let index = 0; index < 30; index++) {
      await memory.execute({ action: "save", id: `T${String(index).padStart(2, "0")}`, title: `Task ${index}` }, orchestrator)
    }
    const page1 = (await memory.execute({ action: "list" }, worker)).content
    expect(page1).toContain("Showing 1–25 of 30 tasks (nextOffset: 25).")
    const page2 = (await memory.execute({ action: "list", offset: 25 }, worker)).content
    expect(page2).toContain("Showing 26–30 of 30 tasks.")
  })

  it("reads the task version and description consistently from one snapshot", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "T", title: "Task", description: "Original state." }, orchestrator)
    const writer = openProjectMemory(directories.at(-1)!)
    const original = MemoryStore.prototype.getTaskContext
    const read = spyOn(MemoryStore.prototype, "getTaskContext").mockImplementation(function (this: MemoryStore, id: string) {
      const ctx = original.call(this, id)
      read.mockRestore()
      writer.store.saveTask(id, { description: "Concurrent state." }, 1)
      return ctx
    })
    try {
      const content = (await memory.execute({ action: "get", id: "T" }, worker)).content
      expect(content).toContain("Version: 1")
      expect(content).toContain("Original state.")
      expect(content).not.toContain("Concurrent state.")
    } finally {
      read.mockRestore()
      writer.store.close()
    }
  })

  it("keeps the version and recovery buffer for an identical save", async () => {
    const memory = tool()
    const first = JSON.parse((await memory.execute({ action: "save", id: "T", title: "Task", description: "Original scope." }, orchestrator)).content)
    const current = JSON.parse((await memory.execute({ action: "save", id: "T", expectedVersion: first.version, status: "review", description: "Ready for review." }, orchestrator)).content)
    const history = await memory.execute({ action: "history", id: "T" }, worker)

    const repeated = JSON.parse((await memory.execute({ action: "save", id: "T", expectedVersion: current.version, title: "Task", status: "review", description: "Ready for review." }, orchestrator)).content)
    expect(repeated).toEqual(current)
    expect(await memory.execute({ action: "history", id: "T" }, worker)).toEqual(history)
  })
})
