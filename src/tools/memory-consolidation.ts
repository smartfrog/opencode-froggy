import { type createMemoryConsolidator } from "../memory-consolidation"
import { response } from "../memory/bounds"
import { openProjectMemory } from "../memory/project"
import { assertId } from "../memory/store"
import { agentContext, inputRecord, recordId, requireMemoryWriter, versionInput } from "../memory/tool-input"

function coordinator(context: unknown): string {
  const { agent, session } = agentContext(context)
  if (!["orchestrator", "build"].includes(agent) || !session) throw new Error("Only a coordinator session may start or cancel consolidation")
  return session
}

export function createMemoryConsolidationTool(directory: string, runner: ReturnType<typeof createMemoryConsolidator>) {
  return {
    name: "memory-consolidation",
    options: { codemode: false },
    description: "Experimental targeted consolidation after 30 useful mutations. Status is read-only. A fresh admitted memory-manager alone may include dependencies, acknowledge verified versions or finish its pass. Coordinators may start due work or cancel an interrupted pass. Not a global memory-review.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "start", "include", "ack", "finish", "cancel"] },
        token: { type: "string", minLength: 1 },
        entity: { type: "string", enum: ["task", "knowledge"] },
        id: { type: "string" },
        expectedVersion: { type: "integer", minimum: 1 },
        cursor: { type: "string", description: "status only: continue with nextCursor; bound to one pass and stable while earlier records are acknowledged" },
      },
      required: ["action"], additionalProperties: false,
    },
    async execute(input: unknown, context: unknown) {
      const args = inputRecord(input, ["action", "token", "entity", "id", "expectedVersion", "cursor"])
      const fields: Record<string, string[]> = {
        status: ["action", "cursor"], start: ["action"], cancel: ["action", "token"], finish: ["action", "token"],
        include: ["action", "token", "entity", "id"], ack: ["action", "token", "entity", "id", "expectedVersion"],
      }
      if (typeof args.action !== "string" || !Object.hasOwn(fields, args.action)) throw new Error("Invalid consolidation action")
      for (const key of Object.keys(args)) if (!fields[args.action]!.includes(key)) throw new Error(`${key} is not valid for ${args.action}`)
      if (args.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor)) throw new Error("cursor must be a nonempty string")
      if (args.action === "start") return response({ active: await runner.start(coordinator(context)) })
      if (args.action !== "status" && (typeof args.token !== "string" || !args.token)) throw new Error("A pass token is required")
      if (args.action === "cancel") {
        coordinator(context)
        await runner.cancel(String(args.token))
      } else if (args.action !== "status") {
        requireMemoryWriter(context)
      }
      const memory = openProjectMemory(directory, { readonly: args.action === "status", existing: true })
      try {
        const consolidation = memory.store.consolidation
        const token = String(args.token)
        const { session } = agentContext(context)
        if (args.action === "include" || args.action === "ack") {
          if (args.entity !== "task" && args.entity !== "knowledge") throw new Error("entity must be task or knowledge")
          const id = assertId(recordId(args.id))
          if (args.action === "include") consolidation.include(token, session, args.entity, id)
          else {
            const version = versionInput(args.expectedVersion)
            if (version === null) throw new Error("expectedVersion is required for acknowledgement")
            consolidation.ack(token, session, args.entity, id, version)
          }
        }
        if (args.action === "finish") consolidation.finish(token, session)
        const status = consolidation.status()
        if (args.action !== "status") return response(status)
        if (!status.active && args.cursor !== undefined) throw new Error("Consolidation pass ended; restart enumeration")
        const page = status.active ? consolidation.itemsPage(status.active.token, args.cursor as string | undefined) : { items: [], nextCursor: null }
        return response({ ...status, enabled: runner.enabled, ...page, recentPasses: consolidation.recentPasses() })
      } finally { memory.store.close() }
    },
  }
}
