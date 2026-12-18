import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../memory/bounds"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createKnowledgeTool } from "./knowledge"

const directories: string[] = []
const manager = { agent: "memory-manager", sessionID: "ses_manager" }
const orchestrator = { agent: "orchestrator", sessionID: "ses_orchestrator" }
const reader = { agent: "general", sessionID: "ses_reader" }

function tool(budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const directory = createTemporaryDirectory("froggy-knowledge-")
  directories.push(directory)
  return createKnowledgeTool(directory, budgets)
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("knowledge read safety", () => {
  it.each([
    { action: "topics" },
    { action: "list" },
    { action: "search", query: "anything" },
    { action: "get", id: "K" },
  ])("does not create a database for %j", async (input) => {
    const memory = tool()
    await expect(memory.execute(input, manager)).rejects.toThrow("No project memory database exists")
    expect(existsSync(join(directories[0], ".opencode"))).toBe(false)
  })
})

describe("knowledge L0/L2 reads and pagination", () => {
  it("preserves indentation and Unicode content", async () => {
    const memory = tool()
    const content = "    bun test\n    😀 check\n"
    await memory.execute({ action: "save", id: "K", title: "Checks", topic: "build", content }, manager)
    expect((await memory.execute({ action: "get", id: "K" }, reader)).content).toContain(content)
  })

  it("paginates search results with default limit 10 and supports explicit limit", async () => {
    const memory = tool()
    for (let index = 0; index < 17; index++) {
      await memory.execute({ action: "save", id: `K${index}`, title: `Note ${index}`, topic: "build", content: "Find me" }, manager)
    }
    const defaultPage = (await memory.execute({ action: "search", query: "Find me" }, reader)).content
    expect(defaultPage).toContain("Showing 1–10 of 17 matching knowledge entries (nextOffset: 10).")
    const fullPage = (await memory.execute({ action: "search", query: "Find me", limit: 20 }, reader)).content
    expect(fullPage.match(/\| K\d+ \|/g)).toHaveLength(17)
  })

  it("lists titles, summaries, and ~tok badges without returning full bodies", async () => {
    const memory = tool()
    await memory.execute({
      action: "save",
      id: "K",
      title: "Checks",
      topic: "build",
      summary: "Read before running test matrix",
      content: "Secret detailed body content.",
      pinned: true,
    }, manager)
    const content = (await memory.execute({ action: "list" }, reader)).content
    expect(content).toContain("| K | build |")
    expect(content).toContain("tok |")
    expect(content).toContain("[pinned] Checks — Read before running test matrix")
    expect(content).not.toContain("Secret detailed body content.")
  })

  it("renders sources, status, pinned flag, and content in get", async () => {
    const memory = tool()
    await memory.execute({
      action: "save",
      id: "K",
      title: "Build notes",
      topic: "build",
      summary: "Copy folders cleanly",
      content: "Folders and files are copied.",
      sources: ["docs/build.md"],
      pinned: true,
    }, manager)
    const content = (await memory.execute({ action: "get", id: "K" }, reader)).content
    expect(content).toContain("**K** — Build notes")
    expect(content).toContain("Status: active · pinned")
    expect(content).toContain("Summary: Copy folders cleanly")
    expect(content).toContain("Sources: `docs/build.md`")
    expect(content).toContain("Folders and files are copied.")
  })

  it("hides superseded entries from default list and search unless requested", async () => {
    const memory = tool()
    const first = JSON.parse((await memory.execute({
      action: "save", id: "old", topic: "build", title: "Old rule", content: "Legacy shared keyword.",
    }, manager)).content)
    await memory.execute({
      action: "save", id: "new", topic: "build", title: "New rule", content: "Modern shared keyword.",
    }, manager)
    await memory.execute({
      action: "save", id: "old", expectedVersion: first.version, status: "superseded", supersededBy: "new",
    }, manager)

    expect((await memory.execute({ action: "search", query: "shared" }, reader)).content).not.toContain("| old |")
    expect((await memory.execute({ action: "search", query: "shared", includeSuperseded: true }, reader)).content).toContain("| old |")
  })

  it("rejects expectedVersion on reads and misplaced parameters", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "K", title: "Knowledge", topic: "constraints", content: "Keep." }, manager)
    await expect(memory.execute({ action: "get", id: "K", expectedVersion: 1 }, manager)).rejects.toThrow("only valid for writes")
    await expect(memory.execute({ action: "list", status: "active" }, manager)).rejects.toThrow("not valid for list")
    await expect(memory.execute({ action: "list", kind: "old" }, manager)).rejects.toThrow("Unsupported memory parameter")
  })
})

describe("knowledge writes, curation roles, and guardrails", () => {
  it("restricts knowledge writes to memory-manager by default, and allows coordinators when directKnowledgeWrites is enabled", async () => {
    const strictTool = tool({ ...DEFAULT_MEMORY_BUDGETS, directKnowledgeWrites: false })
    await expect(strictTool.execute({
      action: "save", id: "rule", title: "Rule", topic: "constraints", content: "Keep.",
    }, orchestrator)).rejects.toThrow("Only memory-manager")

    const directTool = tool({ ...DEFAULT_MEMORY_BUDGETS, directKnowledgeWrites: true })
    const saved = JSON.parse((await directTool.execute({
      action: "save", id: "rule", title: "Rule", topic: "constraints", content: "Keep.",
    }, orchestrator)).content)
    expect(saved).toMatchObject({ id: "rule", created: true })
    await expect(directTool.execute({
      action: "save", id: "rule2", title: "Rule2", topic: "constraints", content: "Keep.",
    }, reader)).rejects.toThrow("Only coordinators or memory-manager")
  })

  it("returns duplicate hints and contamination warnings in write receipts", async () => {
    const memory = tool()
    await memory.execute({
      action: "save", id: "vita-stdio", topic: "toolchain", title: "VitaSDK stdio refill buffer",
      summary: "Check before optimizing Vita file reads", content: "Buffer is 1 KiB by default.",
    }, manager)
    const second = JSON.parse((await memory.execute({
      action: "save", id: "vita-stdio-2", topic: "toolchain", title: "VitaSDK stdio buffer note",
      content: `See ${"a".repeat(64)} ${"b".repeat(40)} ${"c".repeat(40)} ${"d".repeat(40)} ses_1 ses_2 ses_3`,
    }, manager)).content)
    expect(second.similarEntries?.some((entry: { id: string }) => entry.id === "vita-stdio")).toBe(true)
    expect(second.warning).toContain("long SHA(s)")
  })

  it("removes knowledge from current reads and search with version checks", async () => {
    const memory = tool()
    await memory.execute({ action: "save", id: "wrong", title: "Refuted trick", topic: "performance", content: "Unnecessary workaround." }, manager)
    expect(JSON.parse((await memory.execute({ action: "remove", id: "wrong", expectedVersion: 1 }, manager)).content)).toMatchObject({ id: "wrong", removed: true })
    await expect(memory.execute({ action: "get", id: "wrong" }, reader)).rejects.toThrow("not found")
    expect((await memory.execute({ action: "search", query: "workaround" }, reader)).content).not.toContain("| wrong |")
  })
})
