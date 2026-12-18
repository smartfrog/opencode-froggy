import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createKnowledgeTool } from "./knowledge"
import { createTaskBoardTool } from "./task-board"

const directories: string[] = []
const writer = { agent: "memory-manager", sessionID: "ses_writer" }
const orchestrator = { agent: "orchestrator", sessionID: "ses_orchestrator" }
const reader = { agent: "general" }
const kinds = ["task", "knowledge"] as const

function fixture(kind: typeof kinds[number], budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const directory = createTemporaryDirectory("froggy-targeted-")
  directories.push(directory)
  const tool = kind === "task" ? createTaskBoardTool(directory, budgets) : createKnowledgeTool(directory, budgets)
  const body = kind === "task" ? "description" : "content"
  const seed = (content: string) => tool.execute({ action: "save", id: "R", title: "Record", ...(kind === "knowledge" ? { topic: "build" } : {}), [body]: content }, writer)
  const snapshot = () => {
    const { store } = openProjectMemory(directory, { readonly: true, budgets })
    try {
      return {
        record: kind === "task" ? store.getTask("R") : store.getNote("R"),
        history: store.listRevisions(kind, "R"),
        search: store.listNotes({ query: "original" }),
      }
    } finally { store.close() }
  }
  return { directory, tool, seed, snapshot }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe.each(kinds)("%s literal grep", (kind) => {
  it("returns merged body context and version without changing persistent files", async () => {
    const { directory, tool, seed } = fixture(kind)
    await seed("one\r\n😀 .*\r\nthree\r\nfour .*\r\nfive\r\nsix\r\nseven\r\neight\r\nnine .*\r\n")
    const path = join(directory, ".opencode", "memory")
    const persistentFiles = readdirSync(path).filter((file) => !file.endsWith("-shm") && !file.endsWith("-wal")).sort()
    const before = persistentFiles.map((file) => readFileSync(join(path, file)))
    const result = await tool.execute({ action: "grep", id: "R", pattern: ".*", context: 1 }, reader)
    expect(result.content).toBe("**R** — Record\n\nVersion: 1\nMatching lines: 3 (complete)\n\n1: one\r\n2: 😀 .*\r\n3: three\r\n4: four .*\r\n5: five\r\n--\n8: eight\r\n9: nine .*\r\n10: ")
    expect(readdirSync(path).filter((file) => !file.endsWith("-shm") && !file.endsWith("-wal")).sort()).toEqual(persistentFiles)
    expect(persistentFiles.map((file) => readFileSync(join(path, file)))).toEqual(before)
  })

  it("defaults to two context lines", async () => {
    const { tool, seed } = fixture(kind)
    await seed("zero\none\nNeedle\nthree\nfour\nfive")
    const result = await tool.execute({ action: "grep", id: "R", pattern: "Needle" }, reader)
    expect(result.content).toContain("1: zero\n2: one\n3: Needle\n4: three\n5: four")
    expect(result.content).not.toContain("6: five")
  })

  it("reports no matches for a differently cased literal", async () => {
    const { tool, seed } = fixture(kind)
    await seed("Needle")
    expect((await tool.execute({ action: "grep", id: "R", pattern: "needle" }, reader)).content).toBe("**R** — Record\n\nVersion: 1\nNo matches (complete)")
  })

  it("merges adjacent context windows without duplicate lines", async () => {
    const { tool, seed } = fixture(kind)
    await seed("one\nmatch match\nthree\nfour\nmatch\nsix")
    const result = await tool.execute({ action: "grep", id: "R", pattern: "match", context: 1 }, reader)
    expect(result.content).toBe("**R** — Record\n\nVersion: 1\nMatching lines: 2 (complete)\n\n1: one\n2: match match\n3: three\n4: four\n5: match\n6: six")
  })

  it("does not clip large matching output on grandfathered records", async () => {
    const { tool, seed } = fixture(kind, { ...DEFAULT_MEMORY_BUDGETS, taskHardChars: 80_000, taskSoftChars: 75_000, knowledgeHardChars: 80_000, knowledgeSoftChars: 75_000 })
    const content = "x".repeat(70_000) + "END"
    await seed(content)
    expect((await tool.execute({ action: "grep", id: "R", pattern: "END", context: 0 }, reader)).content).toContain(`1: ${content}`)
  })

  it("does not create a missing store", async () => {
    const { tool, directory } = fixture(kind)
    await expect(tool.execute({ action: "grep", id: "R", pattern: "x" }, reader)).rejects.toThrow("No project memory database")
    expect(existsSync(join(directory, ".opencode"))).toBe(false)
  })
})

describe.each(kinds)("%s guarded edit", (kind) => {
  it("matches the original only and preserves untouched literal text", async () => {
    const { tool, seed } = fixture(kind)
    await seed("  😀\r\nalpha\nbeta\r\n$&\\ tail\n")
    const editor = kind === "task" ? orchestrator : writer
    const result = JSON.parse((await tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits: [
      { oldText: "alpha", newText: "beta" }, { oldText: "beta", newText: "$&\\😀\n" },
    ] }, editor)).content)
    expect(result).toMatchObject({ id: "R", version: 2, created: false })
    expect(result).not.toHaveProperty("content")
    expect(result).not.toHaveProperty("description")
    expect((await tool.execute({ action: "get", id: "R" }, reader)).content).toContain("  😀\r\nbeta\n$&\\😀\n\r\n$&\\ tail\n")
  })

  it.each([
    ["original alpha", [{ oldText: "alpha", newText: "created" }, { oldText: "created", newText: "wrong" }]],
    ["original alpha", [{ oldText: "alpha", newText: "ok" }, { oldText: "absent", newText: "wrong" }]],
    ["original aa aa", [{ oldText: "aa", newText: "wrong" }]],
    ["original aaa", [{ oldText: "aa", newText: "wrong" }]],
    ["original abc", [{ oldText: "ab", newText: "one" }, { oldText: "bc", newText: "two" }]],
    ["original abc", [{ oldText: "abc", newText: "one" }, { oldText: "abc", newText: "two" }]],
  ] as const)("rejects the whole ambiguous or missing batch %j %j", async (content, edits) => {
    const { tool, seed, snapshot } = fixture(kind)
    await seed(content)
    const before = snapshot()
    await expect(tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits }, writer)).rejects.toThrow()
    expect(snapshot()).toEqual(before)
  })

  it("preserves timestamp, history and search for effective no-ops", async () => {
    const { tool, seed, snapshot } = fixture(kind)
    await seed("original alpha beta")
    await tool.execute({ action: "save", id: "R", expectedVersion: 1, title: "Current title" }, writer)
    const before = snapshot()
    const receipt = JSON.parse((await tool.execute({ action: "edit", id: "R", expectedVersion: 2, edits: [
      { oldText: "alpha ", newText: "alpha" }, { oldText: "beta", newText: " beta" },
    ] }, writer)).content)
    expect(receipt.version).toBe(2)
    expect(snapshot()).toEqual(before)
  })

  it("checks stale versions before matching even identical edits", async () => {
    const { tool, seed, snapshot } = fixture(kind)
    await seed("original")
    const before = snapshot()
    await expect(tool.execute({ action: "edit", id: "R", expectedVersion: 2, edits: [{ oldText: "absent", newText: "absent" }] }, writer)).rejects.toThrow("expected version 2, current 1")
    expect(snapshot()).toEqual(before)
  })

  it("does not migrate outdated memory for grep or edit", async () => {
    const { tool, directory, seed } = fixture(kind)
    await seed("original")
    const memoryDirectory = join(directory, ".opencode", "memory")
    const path = join(memoryDirectory, "memory.db")
    const database = openSqlite(path)
    try { database.exec("PRAGMA user_version=5") } finally { database.close() }
    const before = readFileSync(path)
    const files = readdirSync(memoryDirectory)
    await expect(tool.execute({ action: "grep", id: "R", pattern: "original" }, reader)).rejects.toThrow("current memory schema")
    await expect(tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits: [{ oldText: "original", newText: "revised" }] }, writer)).rejects.toThrow("current memory schema")
    expect(readFileSync(path)).toEqual(before)
    expect(readdirSync(memoryDirectory)).toEqual(files)
  })

  it.each([undefined, "", "general", "explore", "code-reviewer", "memory-reviewer", "Memory-manager"])("rejects worker edit identity %j", async (agent) => {
    const { tool, directory } = fixture(kind)
    await expect(tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits: [{ oldText: "x", newText: "y" }] }, { agent, sessionID: "ses_test" })).rejects.toThrow("Only")
    expect(existsSync(join(directory, ".opencode"))).toBe(false)
  })
})

it("updates knowledge full-text search after an edit", async () => {
  const { tool, seed } = fixture("knowledge")
  await seed("original searchable")
  await tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits: [{ oldText: "searchable", newText: "replacementtoken" }] }, writer)
  expect((await tool.execute({ action: "search", query: "searchable" }, reader)).content).not.toContain("| R |")
  expect((await tool.execute({ action: "search", query: "replacementtoken" }, reader)).content).toContain("| R |")
})

it("rejects blank knowledge content without changing its state", async () => {
  const { tool, seed, snapshot } = fixture("knowledge")
  await seed("original")
  const before = snapshot()
  await expect(tool.execute({ action: "edit", id: "R", expectedVersion: 1, edits: [{ oldText: "original", newText: "" }] }, writer)).rejects.toThrow("content is required")
  expect(snapshot()).toEqual(before)
})
