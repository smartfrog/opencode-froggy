import { existsSync } from "node:fs"
import { join } from "node:path"
import { asRecord } from "./record"
import { isMissingSession } from "./session-errors"
import { openProjectMemory } from "./memory/project"

interface ConsolidationSessions {
  get(input: { sessionID: string }): Promise<unknown>
  create(input: { title: string; agent: string; parentID: string; location: { directory: string }; metadata: Record<string, string> }): Promise<{ id: string }>
  prompt(input: { sessionID: string; text: string }): Promise<unknown>
  interrupt(input: { sessionID: string; resume: false }): Promise<unknown>
  wait(input: { sessionID: string }): Promise<void>
}

function consolidationPrompt(token: string, recordCount: number): string {
  return [
    "Run one targeted project-memory consolidation pass, not a global audit or an execution assignment.",
    `Your pass token is ${token}. Supply consolidationToken: "${token}" on EVERY task-board/knowledge mutation.`,
    "Use memory-consolidation status to inspect the pending snapshot; follow nextCursor using cursor until coverage is complete. Fully read each selected record with version-consistent get slices before replacing it or removing knowledge.",
    "Replace obsolete current-state prose and needless repetition; preserve useful technical evidence, operative constraints, uncertainty, checkpoint-specific CPU/emulator/physical/GPU proof boundaries and exact recovery/source references. Do not shorten merely for length or invent retrospective validation.",
    "Never change task status, acceptance, priorities or execution decisions in this pass. Report ambiguous or contradictory decisions instead. Do not create new records.",
    "Read pertinent dependencies; use memory-consolidation include with this token only when an existing dependency genuinely needs curation. Do not refresh an already captured snapshot. On any concurrent change defer that record; do not force or blindly retry.",
    "Before broad curation or destructive merging, obtain a verified memory-backup under the existing rules. If approval is required and missing, defer that work. Preserve unique constraints and reconcile references before removing duplicates.",
    "Batch coherent changes per record. Read back and verify each resulting record, then call memory-consolidation ack with token, entity, id and its verified expectedVersion. No change is valid: acknowledge the verified unchanged version.",
    "Call memory-consolidation finish with token when done, even if some conflicted/uncertain records were deferred. Unacknowledged work remains due. Report substantive findings, uncertainty and correction needs concisely, not a cleanup journal. Do not dispatch workers or start another pass.",
    `Selected records: ${recordCount}. Enumerate IDs/versions through the paginated status tool, not a global inventory.`,
  ].join("\n")
}

export function createMemoryConsolidator(options: { directory: string; projectID: string; session: ConsolidationSessions; enabled?: boolean }) {
  const { directory, projectID, session, enabled = true } = options
  const withMemory = <T>(operation: (memory: ReturnType<typeof openProjectMemory>) => T, readonly = false): T => {
    const memory = openProjectMemory(directory, { readonly, existing: true })
    try { return operation(memory) } finally { memory.store.close() }
  }

  async function start(sourceSessionID: string) {
    if (!enabled) throw new Error("Automatic memory consolidation is disabled")
    const source = asRecord(await session.get({ sessionID: sourceSessionID }))
    if (source.projectID !== projectID) throw new Error("Consolidation source belongs to another project")
    const pass = withMemory(({ store }) => {
      if (store.consolidation.isConsolidationSession(sourceSessionID)) throw new Error("A consolidation session cannot dispatch another pass")
      return store.consolidation.reserve()
    })
    if (!pass) return withMemory(({ store }) => store.consolidation.status().active, true)
    try {
      const created = await session.create({
        title: "Memory consolidation — 30 useful mutations",
        agent: "memory-manager", parentID: sourceSessionID, location: { directory },
        metadata: { froggyConsolidationToken: pass.token },
      })
      withMemory(({ store }) => store.consolidation.attach(pass.token, created.id))
      await session.prompt({ sessionID: created.id, text: consolidationPrompt(pass.token, pass.items.length) })
      return { token: pass.token, sessionID: created.id, error: null }
    } catch (error) {
      withMemory(({ store }) => store.consolidation.fail(pass.token, String(error)))
      throw error
    }
  }

  async function onIdle(sessionID: string): Promise<void> {
    if (!enabled) return
    if (!existsSync(join(directory, ".opencode", "memory", "memory.db"))) return
    const source = asRecord(await session.get({ sessionID }))
    if (source.projectID !== projectID || source.agent !== "memory-manager") return
    const ready = withMemory(({ store }) => {
      const status = store.consolidation.status()
      return status.due && !status.active && !store.consolidation.isConsolidationSession(sessionID)
    }, true)
    if (ready) await start(sessionID)
  }

  async function cancel(token: string): Promise<void> {
    const active = withMemory(({ store }) => store.consolidation.status().active, true)
    if (active?.token !== token) throw new Error("Consolidation pass is not active")
    if (active.sessionID) {
      try {
        await session.interrupt({ sessionID: active.sessionID, resume: false })
        await session.wait({ sessionID: active.sessionID })
      } catch (error) {
        if (!isMissingSession(error)) throw error
      }
    }
    withMemory(({ store }) => store.consolidation.cancel(token))
  }

  return { start, onIdle, cancel, enabled }
}
