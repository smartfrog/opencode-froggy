import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, jest, mock } from "bun:test"
import { Agent, type Plugin } from "@opencode/plugin"
import plugin from "./index"
import { openProjectMemory } from "./memory/project"
import { openSqlite } from "./memory/sqlite"
import { createTemporaryDirectory } from "./test-fixtures/temporary-directory"

type AgentEditor = Parameters<Parameters<Plugin.Context["agent"]["transform"]>[0]>[0]
type AgentDraft = Parameters<Parameters<AgentEditor["update"]>[1]>[0]
type SkillEditor = Parameters<Parameters<Plugin.Context["skill"]["transform"]>[0]>[0]
type RegisteredTool = {
  name: string
  execute(input: unknown, context: unknown): Promise<{ content: string }>
}
type SessionEvent = { type: string; data: { sessionID: string; parentID?: string; title?: string } }
type ContextDraft = {
  agent?: string
  system: { type: "text"; text: string }[]
  tools?: Record<string, { description: string; input: unknown }>
}

const originalConfigHome = process.env.XDG_CONFIG_HOME
const directories: string[] = []
const cleanups: Plugin.Cleanup[] = []

function fixture(events: SessionEvent[] = [], options: Record<string, unknown> = {}) {
  const directory = createTemporaryDirectory("froggy-plugin-")
  directories.push(directory)
  process.env.XDG_CONFIG_HOME = join(directory, "config")
  const tools = new Map<string, RegisteredTool>()
  const agents = new Map<string, AgentDraft>()
  const skills: string[] = []
  const sessionHooks = new Map<string, (event: ContextDraft) => void>()
  const registration = { dispose: async () => {} }
  const toolHook = mock(async () => registration)
  const command = mock(async () => {})
  const getSession = mock(async (): Promise<unknown> => { throw Object.assign(new Error("Session removed"), { _tag: "SessionNotFoundError" }) })
  const createSession = mock(async () => ({ id: "ses-child" }))
  const prompt = mock(async () => ({ id: "msg-child" }))
  const remove = mock(async (_key: string) => {})
  let finishEvents!: () => void
  const eventsFinished = new Promise<void>((resolve) => { finishEvents = resolve })
  const context = {
    location: { directory, project: { id: "project-test", canonical: directory } },
    options,
    agent: {
      transform: async (transform: (editor: Pick<AgentEditor, "update" | "remove">) => void) => {
        transform({
          update: (name, update) => {
            const agent = agents.get(name) ?? structuredClone(Agent.Info.default(Agent.ID.make(name)))
            update(agent)
            agents.set(name, agent)
          },
          remove: (name) => { agents.delete(name) },
        })
        return registration
      },
      reload: async () => {},
    },
    command: { reload: async () => {} },
    skill: {
      transform: async (transform: (editor: Pick<SkillEditor, "add">) => void) => {
        transform({ add: (skill) => { skills.push(skill.id) } })
        return registration
      },
    },
    tool: {
      transform: async (transform: (editor: { add(tool: RegisteredTool): void }) => void) => {
        transform({ add: (tool) => { tools.set(tool.name, tool) } })
        return registration
      },
      hook: toolHook,
    },
    session: {
      get: getSession,
      create: createSession,
      prompt,
      command,
      hook: async (name: string, callback: (event: ContextDraft) => void) => {
        sessionHooks.set(name, callback)
        return registration
      },
    },
    storage: { scan: async () => ({ entries: [] }), remove },
    event: {
      async *subscribe() {
        for (const event of events) yield event
        finishEvents()
      },
    },
  }
  return {
    directory, tools, agents, skills, sessionHooks, toolHook, command, remove, eventsFinished, getSession, createSession, prompt,
    async start() {
      const cleanup = await plugin.setup(context as unknown as Plugin.Context)
      if (cleanup) cleanups.push(cleanup)
    },
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = originalConfigHome
  jest.restoreAllMocks()
})

describe("plugin setup", () => {
  it("registers the v6 memory and utility tools without retired memory-consolidation", async () => {
    const state = fixture()
    await state.start()
    expect([...state.tools.keys()].sort()).toEqual([
      "agent-promote", "gitingest", "knowledge", "list-child-sessions", "memory-backup", "memory-overview",
      "memory-review", "orchestrator-status", "pdf-to-markdown", "session-context",
      "start-orchestrator-loop", "stop-orchestrator-loop", "task-board",
    ])
  })

  it("does not register the removed tool automation hooks", async () => {
    const state = fixture()
    await state.start()
    expect(state.toolHook).not.toHaveBeenCalled()
  })

  it.each(["global", "project"] as const)("ignores legacy %s hook configuration", async (scope) => {
    const state = fixture([{ type: "session.idle", data: { sessionID: "ses-root" } }])
    const hookDirectory = scope === "global"
      ? join(state.directory, "config", "opencode", "hook")
      : join(state.directory, ".opencode", "hook")
    mkdirSync(hookDirectory, { recursive: true })
    writeFileSync(join(hookDirectory, "hooks.md"), `---
hooks:
  - event: session.idle
    actions:
      - command: legacy-hook
---
`)
    await state.start()
    await state.eventsFinished
    expect(state.command).not.toHaveBeenCalled()
  })

  it("keeps the bundled agents and skills available", async () => {
    const state = fixture()
    await state.start()
    expect(state.agents.get("orchestrator")?.mode).toBe("primary")
    expect(state.agents.get("memory-manager")?.mode).toBe("subagent")
    expect(state.skills).toContain("tdd")
  })

  it("filters admin memory tools by agent role in context hook without breaking prompt cache", async () => {
    const state = fixture()
    await state.start()
    const hook = state.sessionHooks.get("context")!
    expect(hook).toBeDefined()

    const workerEvent: ContextDraft = {
      agent: "general",
      system: [],
      tools: {
        "task-board": { description: "", input: {} },
        "memory-backup": { description: "", input: {} },
        "memory-review": { description: "", input: {} },
      },
    }
    hook(workerEvent)
    expect(workerEvent.system.some((part) => part.text.includes("MANDATORY: Call skill"))).toBe(true)
    expect(workerEvent.tools).toHaveProperty("task-board")
    expect(workerEvent.tools).not.toHaveProperty("memory-backup")
    expect(workerEvent.tools).not.toHaveProperty("memory-review")

    const reviewerEvent: ContextDraft = {
      agent: "memory-reviewer",
      system: [],
      tools: {
        "memory-backup": { description: "", input: {} },
        "memory-review": { description: "", input: {} },
      },
    }
    hook(reviewerEvent)
    expect(reviewerEvent.tools).not.toHaveProperty("memory-backup")
    expect(reviewerEvent.tools).toHaveProperty("memory-review")

    const orchEvent: ContextDraft = {
      agent: "orchestrator",
      system: [],
      tools: {
        "memory-backup": { description: "", input: {} },
        "memory-review": { description: "", input: {} },
      },
    }
    hook(orchEvent)
    expect(orchEvent.tools).toHaveProperty("memory-backup")
    expect(orchEvent.tools).toHaveProperty("memory-review")
  })

  it("registers a static compaction reminder hook", async () => {
    const state = fixture()
    await state.start()
    const hook = state.sessionHooks.get("compaction")!
    expect(hook).toBeDefined()
    const event: ContextDraft = { system: [] }
    hook(event)
    expect(event.system.some((part) => part.text.includes("memory-overview"))).toBe(true)
  })

  it("supports direct coordinator task writes and curated knowledge writes", async () => {
    const state = fixture()
    await state.start()
    await state.tools.get("task-board")!.execute({
      action: "save", id: "T1", title: "Direct task", summary: "Ship v6", description: "Working state.",
    }, { agent: "orchestrator", sessionID: "ses-orch" })
    await state.tools.get("task-board")!.execute({
      action: "log", id: "T1", kind: "delivery", summary: "Merged abc123", sha: "abc123",
    }, { agent: "orchestrator", sessionID: "ses-orch" })

    const know = state.tools.get("knowledge")!
    await know.execute({
      action: "save", id: "scope", topic: "architecture", title: "Core scope",
      summary: "Keep memory bounded", content: "Keep orchestration, memory and general utilities.",
    }, { agent: "memory-manager", sessionID: "ses-memory-manager" })
    const result = await know.execute({ action: "get", id: "scope" }, {})
    expect(result.content).toContain("Keep orchestration, memory and general utilities.")
  })

  it("does not auto-migrate an existing schema 5 database at startup", async () => {
    const state = fixture()
    const memDir = join(state.directory, ".opencode", "memory")
    mkdirSync(memDir, { recursive: true })
    const dbPath = join(memDir, "memory.db")
    const db = openSqlite(dbPath)
    db.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, description TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO tasks VALUES ('T', 'Legacy', 'todo', 'Keep me untouched', 1, 1, 1);
      PRAGMA user_version=5;
    `)
    db.close()
    const bytesBefore = readFileSync(dbPath)

    await state.start()
    expect(readFileSync(dbPath)).toEqual(bytesBefore)
    await expect(state.tools.get("task-board")!.execute({ action: "get", id: "T" }, {})).rejects.toThrow("migrate-memory-v6.ts")
  })

  it("tolerates deprecated options.memoryConsolidation and applies options.memory budgets", async () => {
    const state = fixture([], { memoryConsolidation: false, memory: { maxTaskChars: 500, directKnowledgeWrites: true } })
    await state.start()
    await expect(state.tools.get("task-board")!.execute({
      action: "save", id: "BIG", title: "Big", description: "x".repeat(600),
    }, { agent: "orchestrator", sessionID: "ses-orch" })).rejects.toThrow("exceeds the 500-char budget")

    const saved = JSON.parse((await state.tools.get("knowledge")!.execute({
      action: "save", id: "K", topic: "rules", title: "Direct", content: "Allowed via option.",
    }, { agent: "orchestrator", sessionID: "ses-orch" })).content)
    expect(saved).toMatchObject({ id: "K", created: true })
  })

  it("does not dispatch background consolidation on session.idle", async () => {
    const state = fixture([{ type: "session.idle", data: { sessionID: "ses-writer" } }])
    state.getSession.mockResolvedValue({ projectID: "project-test", agent: "memory-manager" })
    const { store } = openProjectMemory(state.directory)
    for (let index = 0; index < 35; index++) store.saveTask(`T${index}`, { title: `Task ${index}` })
    store.close()
    await state.start()
    await state.eventsFinished
    expect(state.createSession).not.toHaveBeenCalled()
    expect(state.prompt).not.toHaveBeenCalled()
  })

  it("still clears coordination state for a deleted session", async () => {
    const state = fixture([{ type: "session.deleted", data: { sessionID: "ses-child" } }])
    await state.start()
    await state.eventsFinished
    expect(state.remove).toHaveBeenCalledWith("orchestrator-loop/ses-child")
    expect(state.remove).toHaveBeenCalledWith("orchestrator-diagnostics/ses-child")
  })
})
