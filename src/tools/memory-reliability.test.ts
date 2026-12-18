import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "bun:test"
import { loadAgents } from "../loaders"
import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from "../memory/bounds"
import { createTemporaryDirectory } from "../test-fixtures/temporary-directory"
import { createKnowledgeTool } from "./knowledge"
import { createMemoryBackupTool } from "./memory-backup"
import { createTaskBoardTool } from "./task-board"

const directories: string[] = []
const writer = { agent: "memory-manager", sessionID: "ses_writer" }
const orchestrator = { agent: "orchestrator", sessionID: "ses_orchestrator" }
const reviewer = { agent: "memory-reviewer", sessionID: "ses_review" }

const taskMutations = [
  { tool: "tasks", input: { action: "save", id: "T", expectedVersion: 2, description: "Unintended update." } },
  { tool: "tasks", input: { action: "edit", id: "T", expectedVersion: 2, edits: [{ oldText: "Current", newText: "Wrong" }] } },
  { tool: "tasks", input: { action: "log", id: "T", kind: "note", summary: "Unintended log." } },
  { tool: "tasks", input: { action: "restore", id: "T", expectedVersion: 2, restoreVersion: 1 } },
  { tool: "backup", input: {} },
] as const

const knowledgeMutations = [
  { tool: "knowledge", input: { action: "save", id: "K", expectedVersion: 2, content: "Unintended update." } },
  { tool: "knowledge", input: { action: "edit", id: "K", expectedVersion: 2, edits: [{ oldText: "Current", newText: "Wrong" }] } },
  { tool: "knowledge", input: { action: "remove", id: "K", expectedVersion: 2 } },
  { tool: "knowledge", input: { action: "restore", id: "K", expectedVersion: 2, restoreVersion: 1 } },
] as const

function fixture(budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const directory = createTemporaryDirectory("froggy-memory-tools-")
  directories.push(directory)
  return {
    directory,
    knowledge: createKnowledgeTool(directory, budgets),
    tasks: createTaskBoardTool(directory, budgets),
    backup: createMemoryBackupTool(directory, budgets),
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("memory search excerpts and versioned slices", () => {
  it("shows the matching passage instead of the start of a long note", async () => {
    const { knowledge } = fixture()
    await knowledge.execute({ action: "save", id: "K", title: "Build", topic: "build", content: "Unrelated introduction. ".repeat(100) + "Unique recovery marker: ceiling." }, writer)
    const result = await knowledge.execute({ action: "search", query: "ceiling" }, reviewer)
    expect(result.content).toContain("Unique recovery marker")
  })

  it("reconstructs Unicode knowledge without losing any characters", async () => {
    const { knowledge } = fixture({ ...DEFAULT_MEMORY_BUDGETS, knowledgeSoftChars: 10_000, knowledgeHardChars: 25_000 })
    const content = "    😀\n".repeat(1_000) + "END\n"
    const saved = JSON.parse((await knowledge.execute({ action: "save", id: "K", title: "Large", topic: "build", content }, writer)).content)
    let reconstructed = ""
    for (let offset = 0; offset < Array.from(content).length; offset += 1_003) {
      const result = await knowledge.execute({ action: "get", id: "K", offset, limit: 1_003, version: saved.version }, reviewer)
      reconstructed += result.content.split("\n\n--- content ---\n")[1]
    }
    expect(reconstructed).toBe(content)
  })

  it("rejects a continuation when the knowledge version changed", async () => {
    const { knowledge } = fixture()
    const first = JSON.parse((await knowledge.execute({ action: "save", id: "K", title: "Note", topic: "build", content: "First content." }, writer)).content)
    await knowledge.execute({ action: "save", id: "K", content: "Second content.", expectedVersion: first.version }, writer)
    await expect(knowledge.execute({ action: "get", id: "K", offset: 5, limit: 5, version: first.version }, reviewer)).rejects.toThrow("changed")
  })

  it("slices task descriptions without removing indentation", async () => {
    const { tasks } = fixture()
    await tasks.execute({ action: "save", id: "T", title: "Task", description: "    command\nnext\n" }, orchestrator)
    const result = await tasks.execute({ action: "get", id: "T", offset: 0, limit: 12 }, reviewer)
    expect(result.content.split("\n\n--- content ---\n")[1]).toBe("    command\n")
  })
})

describe("history tools", () => {
  it("lets coordinators or memory-manager restore a task", async () => {
    const { tasks } = fixture()
    const first = JSON.parse((await tasks.execute({ action: "save", id: "T", title: "Task", description: "Keep recovery references." }, orchestrator)).content)
    const second = JSON.parse((await tasks.execute({ action: "save", id: "T", description: "Wrong.", expectedVersion: first.version }, orchestrator)).content)
    const restored = JSON.parse((await tasks.execute({ action: "restore", id: "T", restoreVersion: first.version, expectedVersion: second.version }, orchestrator)).content)
    expect(restored.version).toBeGreaterThan(second.version)
    expect((await tasks.execute({ action: "get", id: "T" }, reviewer)).content).toContain("Keep recovery references.")
  })

  it("restores removed knowledge using a fresh removal receipt", async () => {
    const { knowledge } = fixture()
    const saved = JSON.parse((await knowledge.execute({ action: "save", id: "K", title: "Note", topic: "build", content: "Keep." }, writer)).content)
    const removed = JSON.parse((await knowledge.execute({ action: "remove", id: "K", expectedVersion: saved.version }, writer)).content)
    expect(removed.version).toBeGreaterThan(saved.version)
    await knowledge.execute({ action: "restore", id: "K", restoreVersion: saved.version, expectedVersion: removed.version }, writer)
    expect((await knowledge.execute({ action: "get", id: "K" }, reviewer)).content).toContain("Keep.")
  })
})

describe("read-only audit and worker identities", () => {
  it.each(["shell", "edit", "execute", "subagent", "memory-backup", "agent-promote"])("denies %s to memory-reviewer", (action) => {
    const agent = loadAgents(fileURLToPath(new URL("../../agent/", import.meta.url)))["memory-reviewer"]
    const rules = agent.permissions
    if (!Array.isArray(rules)) throw new Error("Expected ordered permission rules")
    const rule = [...rules].reverse().find((item) => item.action === action || item.action === "*")
    expect(rule?.effect).toBe("deny")
  })

  describe.each(["general", "explore", "code-reviewer", "memory-reviewer"])("read-only worker %s", (agent) => {
    const caller = { agent, sessionID: "ses_caller" }
    const allMutations = [...taskMutations, ...knowledgeMutations]

    it.each(allMutations)("rejects %j without creating or mutating memory", async ({ tool, input }) => {
      const state = fixture()
      await expect(state[tool].execute(input, caller)).rejects.toThrow("Only")
      expect(existsSync(join(state.directory, ".opencode"))).toBe(false)
    })
  })

  describe.each(["orchestrator", "product-owner", "build"])("coordinator %s default knowledge boundary", (agent) => {
    const caller = { agent, sessionID: "ses_coord" }

    it.each(knowledgeMutations)("rejects default knowledge mutation %j without changing memory", async ({ tool, input }) => {
      const state = fixture()
      await state.knowledge.execute({ action: "save", id: "K", title: "Note", topic: "build", content: "Original finding." }, writer)
      await state.knowledge.execute({ action: "save", id: "K", expectedVersion: 1, content: "Current finding." }, writer)
      const directory = join(state.directory, ".opencode", "memory")
      const files = readdirSync(directory)
      const contents = files.map((file) => readFileSync(join(directory, file)))

      await expect(state[tool].execute(input, caller)).rejects.toThrow("Only memory-manager")
      expect(readdirSync(directory)).toEqual(files)
      expect(files.map((file) => readFileSync(join(directory, file)))).toEqual(contents)
    })
  })
})

describe("backup tool with bounded rotation", () => {
  it("creates a verified backup and rotates older manual backups beyond keep", async () => {
    const { directory, tasks, backup } = fixture()
    await tasks.execute({ action: "save", id: "T", title: "Task" }, orchestrator)
    const r1 = JSON.parse((await backup.execute({ keep: 2 }, orchestrator)).content)
    const r2 = JSON.parse((await backup.execute({ keep: 2 }, orchestrator)).content)
    const r3 = JSON.parse((await backup.execute({ keep: 2 }, orchestrator)).content)
    expect(existsSync(r3.path)).toBe(true)
    expect(r3.bytes).toBeGreaterThan(0)
    expect(r3.pruned).toHaveLength(1)
    expect([r1.path, r2.path]).toContain(r3.pruned[0])
    expect(readdirSync(join(directory, ".opencode", "memory")).filter((f) => f.includes(".backup-"))).toHaveLength(2)
  })

  it("does not create a missing database", async () => {
    const { directory, backup } = fixture()
    await expect(backup.execute({}, orchestrator)).rejects.toThrow("No project memory database")
    expect(existsSync(join(directory, ".opencode"))).toBe(false)
  })

  it("rejects caller-selected backup destinations", async () => {
    await expect(fixture().backup.execute({ path: "/outside" }, writer)).rejects.toThrow("Unsupported memory parameter")
  })
})
