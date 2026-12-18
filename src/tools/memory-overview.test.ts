import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { DEFAULT_MEMORY_BUDGETS } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createKnowledgeTool } from "./knowledge"
import { createMemoryOverviewTool } from "./memory-overview"
import { createTaskBoardTool } from "./task-board"

const directories: string[] = []
const writer = { agent: "memory-manager", sessionID: "ses_test" }

function setup() {
  const directory = createTemporaryDirectory("froggy-overview-")
  directories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("memory overview L0 Brain Brief", () => {
  it("does not create a database for an empty project", async () => {
    const directory = setup()
    await expect(createMemoryOverviewTool(directory).execute({})).rejects.toThrow("No project memory database exists")
    expect(existsSync(join(directory, ".opencode"))).toBe(false)
  })

  it("renders counts, pinned core rules, active tasks, recent knowledge, and SQL health alerts", async () => {
    const directory = setup()
    const budgets = { ...DEFAULT_MEMORY_BUDGETS, taskSoftChars: 50, taskHardChars: 100 }
    const tasks = createTaskBoardTool(directory, budgets)
    const knowledge = createKnowledgeTool(directory, budgets)
    await tasks.execute({ action: "save", id: "T1", title: "One", summary: "Ready to review", status: "review" }, writer)
    await tasks.execute({ action: "save", id: "T2", title: "Two", status: "done" }, writer)
    await knowledge.execute({
      action: "save", id: "K-PIN", title: "Disk rule", topic: "rules", summary: "Always build on disk", content: "Never use /tmp.", pinned: true,
    }, writer)
    await knowledge.execute({
      action: "save", id: "K1", title: "Note", topic: "build", summary: "Check folders", content: "Folders are copied.",
    }, writer)

    // Inject an oversized legacy task to trigger SQL health alert.
    const db = openSqlite(join(directory, ".opencode", "memory", "memory.db"))
    db.prepare("UPDATE tasks SET description = ? WHERE id = 'T1'").run("x".repeat(200))
    db.close()

    const content = (await createMemoryOverviewTool(directory, budgets).execute({})).content
    expect(content).toContain("Store: `")
    expect(content).toContain("| review | 1 | 0 |")
    expect(content).toContain("| done | 1 | 1 |")
    expect(content).toContain("## Core rules (1)")
    expect(content).toContain("**K-PIN**")
    expect(content).toContain("## Active tasks (top 1 of 1)")
    expect(content).toContain("**T1**")
    expect(content).toContain("## Recent knowledge (1 of 1)")
    expect(content).toContain("## Health")
    expect(content).toContain("Oversized active tasks (1 > budget): `T1`")

    const countsOnly = (await createMemoryOverviewTool(directory, budgets).execute({ brief: false })).content
    expect(countsOnly).not.toContain("## Core rules")
    expect(countsOnly).not.toContain("## Health")
  })

  it("does not change an existing store", async () => {
    const directory = setup()
    await createTaskBoardTool(directory).execute({ action: "save", id: "T1", title: "One" }, writer)
    const memoryDirectory = join(directory, ".opencode", "memory")
    const files = () => readdirSync(memoryDirectory).filter((file) => !file.endsWith("-shm") && !file.endsWith("-wal")).sort()
    const task = () => {
      const memory = openProjectMemory(directory, { readonly: true })
      try {
        return memory.store.getTask("T1")
      } finally {
        memory.store.close()
      }
    }
    const before = { files: files(), task: task() }
    await createMemoryOverviewTool(directory).execute({})
    expect({ files: files(), task: task() }).toEqual(before)
  })
})
