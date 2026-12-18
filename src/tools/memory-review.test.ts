import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "bun:test"
import { loadCommands } from "../loaders"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import * as tools from "./index"

const directories: string[] = []

function project() {
  const directory = createTemporaryDirectory("froggy-memory-review-")
  directories.push(directory)
  return directory
}

function fixture() {
  const directory = project()
  const memory = openProjectMemory(directory)
  memory.store.close()
  return { directory, tool: tools.createMemoryReviewTool(directory) }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("memory review inventory and SQL health", () => {
  it("lists topics, counts, SQL health report, and backup stats on page 0 without loading content", async () => {
    const { directory, tool } = fixture()
    const memory = openProjectMemory(directory)
    try {
      memory.store.saveNote("limit", { title: "Memory ceiling", topic: "constraints", content: "6 GiB limit." })
      memory.store.saveNote("idle", { title: "Idle loop", topic: "performance", content: "Measure cycle accounting." })
      memory.store.saveNote("renderer", { title: "Renderer tip", topic: "performance", content: "Check the benchmark." })
    } finally {
      memory.store.close()
    }
    const response = JSON.parse((await tool.execute({})).content)
    expect(response).toMatchObject({
      knowledgeCount: 3,
      supersededCount: 0,
      topicCount: 2,
      topics: [{ topic: "constraints", count: 1 }, { topic: "performance", count: 2 }],
      health: { oversizedTaskCount: 0, oversizedKnowledgeCount: 0, staleActiveTaskCount: 0 },
      backups: { count: 0, preMigrationCount: 0, totalBytes: 0 },
      nextPage: null,
    })
    expect(response).not.toHaveProperty("content")
  })

  it("visits every topic through bounded pages", async () => {
    const { directory, tool } = fixture()
    const memory = openProjectMemory(directory)
    try {
      for (let index = 0; index < 45; index++) {
        memory.store.saveNote(`K${index}`, { title: `Entry ${index}`, topic: "\u0000".repeat(75) + String(index), content: "Keep." })
      }
    } finally {
      memory.store.close()
    }
    let page: number | null = 0
    const topics: string[] = []
    while (page !== null) {
      const result = await tool.execute({ page })
      expect(result.content.length).toBeLessThanOrEqual(20_000)
      const response = JSON.parse(result.content) as { topics: { topic: string }[]; nextPage: number | null }
      topics.push(...response.topics.map(({ topic }) => topic))
      page = response.nextPage
    }
    expect(new Set(topics).size).toBe(45)
  })

  it("does not create a missing project database or migrate older schemas", async () => {
    const missing = project()
    await expect(tools.createMemoryReviewTool(missing).execute({})).rejects.toThrow("No project memory database")
    expect(existsSync(join(missing, ".opencode"))).toBe(false)

    const outdated = project()
    const memoryDirectory = join(outdated, ".opencode", "memory")
    mkdirSync(memoryDirectory, { recursive: true })
    const database = openSqlite(join(memoryDirectory, "memory.db"))
    database.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, objective TEXT); INSERT INTO tasks VALUES ('T', 'Original scope')")
    database.close()
    await expect(tools.createMemoryReviewTool(outdated).execute({})).rejects.toThrow("current memory schema")
    expect(readdirSync(memoryDirectory).some((name) => name.endsWith(".bak"))).toBe(false)
  })

  it("rejects a memory directory symlinked outside the project", async () => {
    const target = fixture()
    const source = project()
    mkdirSync(join(source, ".opencode"))
    symlinkSync(join(target.directory, ".opencode", "memory"), join(source, ".opencode", "memory"))
    await expect(tools.createMemoryReviewTool(source).execute({})).rejects.toThrow("Symbolic links")
  })

  it.each([-1, 0.5, "0", null])("rejects invalid page %j", async (page) => {
    await expect(fixture().tool.execute({ page })).rejects.toThrow("page")
  })

  it("does not accept a mutation action", async () => {
    await expect(fixture().tool.execute({ action: "remove", id: "rule" })).rejects.toThrow("Unsupported memory parameter")
  })
})

describe("memory review command", () => {
  it("runs the report through the read-only reviewer in a child session", () => {
    const commands = loadCommands(fileURLToPath(new URL("../../command/", import.meta.url)))
    expect(commands["memory-review"]).toMatchObject({ agent: "memory-reviewer", subagent: true })
  })
})
