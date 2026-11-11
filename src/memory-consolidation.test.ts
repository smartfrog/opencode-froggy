import { rmSync } from "node:fs"
import { afterEach, describe, expect, it, mock } from "bun:test"
import { createMemoryConsolidator } from "./memory-consolidation"
import { openProjectMemory } from "./memory/project"
import { createTemporaryDirectory } from "./test-fixtures/temporary-directory"
import { createMemoryConsolidationTool } from "./tools/memory-consolidation"
import { createTaskBoardTool } from "./tools/task-board"

const directories: string[] = []

function fixture(count = 30) {
  const directory = createTemporaryDirectory("froggy-consolidation-")
  directories.push(directory)
  const { store } = openProjectMemory(directory)
  for (let index = 0; index < count; index++) store.saveTask(`T${index}`, { title: `Task ${index}`, description: "Original." })
  store.close()
  const session = {
    get: mock(async (_input: { sessionID: string }) => ({ projectID: "project", agent: "memory-manager" })),
    create: mock(async () => ({ id: "ses_fresh" })),
    prompt: mock(async (_input: { sessionID: string; text: string }) => ({ id: "msg_prompt" })),
    interrupt: mock(async () => ({ interrupted: true })),
    wait: mock(async () => {}),
  }
  const runner = createMemoryConsolidator({ directory, projectID: "project", session })
  const tool = createMemoryConsolidationTool(directory, runner)
  return { directory, session, runner, tool }
}

afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

describe("consolidation dispatch", () => {
  it("creates one fresh manager at the handback after thirty mutations", async () => {
    const { runner, session } = fixture()
    await runner.onIdle("ses_writer")
    expect(session.create).toHaveBeenCalledWith(expect.objectContaining({ agent: "memory-manager", parentID: "ses_writer" }))
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(session.prompt.mock.calls[0]![0].text).toContain("Selected records: 30")
  })

  it("does not dispatch below the threshold", async () => {
    const { runner, session } = fixture(29)
    await runner.onIdle("ses_writer")
    expect(session.create).not.toHaveBeenCalled()
  })

  it("can disable dispatch without losing accumulated work", async () => {
    const { directory, session, tool } = fixture()
    const disabled = createMemoryConsolidator({ directory, projectID: "project", session, enabled: false })
    await disabled.onIdle("ses_writer")
    await expect(disabled.start("ses_writer")).rejects.toThrow("disabled")
    expect(session.create).not.toHaveBeenCalled()
    expect(JSON.parse((await tool.execute({ action: "status" }, {})).content).pendingMutations).toBe(30)
  })

  it("coalesces simultaneous dispatches across plugin instances", async () => {
    const { directory, session, runner } = fixture()
    const other = createMemoryConsolidator({ directory, projectID: "project", session })
    await Promise.all([runner.onIdle("ses_writer"), other.onIdle("ses_other")])
    expect(session.create).toHaveBeenCalledTimes(1)
  })

  it("ignores events from another project", async () => {
    const { runner, session } = fixture()
    session.get.mockResolvedValue({ projectID: "other-project", agent: "memory-manager" })
    await runner.onIdle("ses_writer")
    expect(session.create).not.toHaveBeenCalled()
  })

  it("does not launch from a read-only planning session", async () => {
    const { runner, session } = fixture()
    session.get.mockResolvedValue({ projectID: "project", agent: "plan" })
    await runner.onIdle("ses_plan")
    expect(session.create).not.toHaveBeenCalled()
  })

  it("retains admission and surfaces ambiguous delivery failure instead of retrying", async () => {
    const { runner, session, tool } = fixture()
    session.prompt.mockRejectedValue(new Error("Delivery uncertain"))
    await expect(runner.start("ses_writer")).rejects.toThrow("Delivery uncertain")
    const status = JSON.parse((await tool.execute({ action: "status" }, {})).content)
    expect(status.active).toMatchObject({ sessionID: "ses_fresh", error: expect.stringContaining("Delivery uncertain") })
    await runner.start("ses_writer")
    expect(session.create).toHaveBeenCalledTimes(1)
  })
})

describe("consolidation tools", () => {
  it("binds tagged record edits to the admitted fresh session", async () => {
    const { directory, runner, tool } = fixture()
    const pass = await runner.start("ses_writer")
    const writer = { agent: "memory-manager", sessionID: "ses_fresh" }
    const tasks = createTaskBoardTool(directory)
    const saved = JSON.parse((await tasks.execute({ action: "edit", id: "T0", expectedVersion: 1, consolidationToken: pass!.token, edits: [{ oldText: "Original", newText: "Current" }] }, writer)).content)
    await tool.execute({ action: "ack", token: pass!.token, entity: "task", id: "T0", expectedVersion: saved.version }, writer)
    const status = JSON.parse((await tool.execute({ action: "status" }, {})).content)
    expect(status.pendingMutations).toBe(29)
  })

  it("rejects acknowledgements by a read-only agent", async () => {
    const { runner, tool } = fixture()
    const pass = await runner.start("ses_writer")
    await expect(tool.execute({ action: "ack", token: pass!.token, entity: "task", id: "T0", expectedVersion: 1 }, { agent: "memory-reviewer", sessionID: "ses_fresh" })).rejects.toThrow("Only memory-manager")
  })

  it("does not launch a new pass when a consolidation session hands back", async () => {
    const { runner, tool, session } = fixture()
    const pass = await runner.start("ses_writer")
    await tool.execute({ action: "finish", token: pass!.token }, { agent: "memory-manager", sessionID: "ses_fresh" })
    await runner.onIdle("ses_fresh")
    expect(session.create).toHaveBeenCalledTimes(1)
  })

  it("interrupts and waits for a session before cancelling admission", async () => {
    const { runner, session, tool } = fixture()
    const pass = await runner.start("ses_writer")
    await tool.execute({ action: "cancel", token: pass!.token }, { agent: "orchestrator", sessionID: "ses_parent" })
    expect(session.interrupt).toHaveBeenCalledWith({ sessionID: "ses_fresh", resume: false })
    expect(session.wait).toHaveBeenCalledWith({ sessionID: "ses_fresh" })
    expect(JSON.parse((await tool.execute({ action: "status" }, {})).content)).toMatchObject({ pendingMutations: 30, active: null })
  })

  it("recovers admission after the bound session was deleted", async () => {
    const { runner, session, tool } = fixture()
    const pass = await runner.start("ses_writer")
    session.interrupt.mockRejectedValue(Object.assign(new Error("Deleted"), { _tag: "SessionNotFoundError" }))
    await tool.execute({ action: "cancel", token: pass!.token }, { agent: "orchestrator", sessionID: "ses_parent" })
    session.create.mockResolvedValue({ id: "ses_recovery" })
    const recovered = await runner.start("ses_writer")
    expect(recovered?.sessionID).toBe("ses_recovery")
    expect(JSON.parse((await tool.execute({ action: "status" }, {})).content).pendingMutations).toBe(30)
  })

  it("does not release admission after an unconfirmed interruption failure", async () => {
    const { runner, session, tool } = fixture()
    const pass = await runner.start("ses_writer")
    session.interrupt.mockRejectedValue(new Error("Service unavailable"))
    await expect(tool.execute({ action: "cancel", token: pass!.token }, { agent: "orchestrator", sessionID: "ses_parent" })).rejects.toThrow("Service unavailable")
    expect(JSON.parse((await tool.execute({ action: "status" }, {})).content).active.token).toBe(pass!.token)
  })

  it("processes oversized scopes in pages without skipping records after acknowledgements", async () => {
    const { directory, runner, tool } = fixture(0)
    const { store } = openProjectMemory(directory)
    for (let index = 0; index < 110; index++) store.saveTask(`T${String(index).padStart(3, "0")}${"x".repeat(124)}`, { title: "Task" })
    store.close()
    const pass = await runner.start("ses_writer")
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const page = JSON.parse((await tool.execute({ action: "status", ...(cursor ? { cursor } : {}) }, {})).content)
      for (const item of page.items) {
        seen.add(item.id)
        const receipt = await tool.execute({ action: "ack", token: pass!.token, entity: item.entity, id: item.id, expectedVersion: item.version }, { agent: "memory-manager", sessionID: "ses_fresh" })
        expect(receipt.content.length).toBeLessThan(2_000)
      }
      cursor = page.nextCursor
    } while (cursor)
    expect(seen.size).toBe(110)
    expect(JSON.parse((await tool.execute({ action: "status" }, {})).content).pendingMutations).toBe(0)
  })
})
