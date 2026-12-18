import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMITS, textResponse, type MemoryBudgets } from "../memory/bounds"
import { CONTENT_READ_PROPERTIES, contentReadInput, type ContentRead } from "../memory/content-read"
import { openProjectMemory, type ProjectMemory } from "../memory/project"
import { KNOWLEDGE_STATUSES } from "../memory/store"
import { TARGETED_TEXT_PROPERTIES, targetedTextInput } from "../memory/targeted-text"
import {
  inputRecord,
  listPaginationInput,
  optionalBoolean,
  optionalNullableString,
  recordId,
  requireKnowledgeWriter,
  restoreInput,
  sourcesInput,
  textPatch,
  versionInput,
} from "../memory/tool-input"
import {
  formatKnowledgeList,
  formatKnowledgeNote,
  formatKnowledgeSearch,
  formatKnowledgeTopics,
  formatRecordGrep,
  formatRevisions,
} from "../memory/views"
import { memoryWriteResponse } from "../memory/write-response"

const ACTIONS = ["topics", "list", "search", "get", "grep", "history", "save", "edit", "remove", "restore"] as const
type KnowledgeAction = typeof ACTIONS[number]

const ALL_FIELDS = [
  "action", "id", "topic", "title", "summary", "content", "sources", "pinned", "status", "supersededBy",
  "query", "includeSuperseded", "pinnedOnly", "expectedVersion", "restoreVersion",
  "offset", "limit", "version", "pattern", "context", "edits",
]

const ACTION_FIELDS: Record<KnowledgeAction, string[]> = {
  topics: ["action"],
  list: ["action", "topic", "includeSuperseded", "pinnedOnly", "limit", "offset"],
  search: ["action", "query", "topic", "includeSuperseded", "pinnedOnly", "limit", "offset"],
  get: ["action", "id", "offset", "limit", "version"],
  grep: ["action", "id", "pattern", "context"],
  history: ["action", "id", "version", "offset", "limit"],
  save: ["action", "id", "topic", "title", "summary", "content", "sources", "pinned", "status", "supersededBy", "expectedVersion"],
  edit: ["action", "id", "expectedVersion", "edits"],
  remove: ["action", "id", "expectedVersion"],
  restore: ["action", "id", "restoreVersion", "expectedVersion"],
}

function renderTopics(store: ProjectMemory["store"]): { content: string } {
  const { topics, knowledgeCount, supersededCount } = store.knowledgeInventory()
  return textResponse(formatKnowledgeTopics(topics, knowledgeCount, supersededCount))
}

function renderList(store: ProjectMemory["store"], args: Record<string, unknown>): { content: string } {
  const topic = typeof args.topic === "string" ? args.topic : undefined
  const includeSuperseded = optionalBoolean(args.includeSuperseded, "includeSuperseded")
  const pinnedOnly = optionalBoolean(args.pinnedOnly, "pinnedOnly")
  const { limit, offset } = listPaginationInput(args, { limit: MEMORY_LIMITS.defaultListLimit, maxLimit: MEMORY_LIMITS.maxListLimit })
  return textResponse(formatKnowledgeList(store.listNotes({ topic, includeSuperseded, pinnedOnly, limit, offset })))
}

function renderSearch(store: ProjectMemory["store"], args: Record<string, unknown>): { content: string } {
  if (typeof args.query !== "string" || !args.query.trim()) throw new Error("query is required")
  const topic = typeof args.topic === "string" ? args.topic : undefined
  const includeSuperseded = optionalBoolean(args.includeSuperseded, "includeSuperseded")
  const pinnedOnly = optionalBoolean(args.pinnedOnly, "pinnedOnly")
  const { limit, offset } = listPaginationInput(args, { limit: MEMORY_LIMITS.defaultSearchLimit, maxLimit: MEMORY_LIMITS.maxSearchLimit })
  return textResponse(formatKnowledgeSearch(store.listNotes({ query: args.query, topic, includeSuperseded, pinnedOnly, limit, offset })))
}

function renderGet(store: ProjectMemory["store"], id: string, read: ContentRead): { content: string } {
  const note = store.getNote(id)
  if (!note) throw new Error(`Knowledge not found: ${id}`)
  return textResponse(formatKnowledgeNote(note, read))
}

export function createKnowledgeTool(directory: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  const writerDesc = budgets.directKnowledgeWrites
    ? "Coordinators and memory-manager may write."
    : "Only memory-manager curates writes; all agents may read."
  return {
    name: "knowledge",
    options: { codemode: false },
    description: `Project Knowledge Items (L0 index with summary & ~tok cost -> L2 full content on demand). Reads: topics, list (paginated), search (FTS5), get, grep, history. Writes: save/edit (budget <=${budgets.knowledgeHardChars} chars, summary with when-to-read trigger, pinned core rules, supersededBy invalidation), remove, restore. ${writerDesc}`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        id: { type: "string", description: "Stable knowledge ID" },
        topic: { type: "string", maxLength: MEMORY_LIMITS.topic },
        title: { type: "string", maxLength: MEMORY_LIMITS.title },
        summary: { type: "string", maxLength: MEMORY_LIMITS.summary, description: "1-line conclusion + when-to-read trigger shown in L0 indexes" },
        content: { type: "string", description: `Durable knowledge in Markdown (budget <=${budgets.knowledgeHardChars} chars); keep raw hashes/logs in sources or task-board log` },
        sources: { type: "array", items: { type: "string" }, maxItems: MEMORY_LIMITS.maxSources, description: "Evidence file paths or references" },
        pinned: { type: "boolean", description: `Pin as a core project invariant shown in memory-overview (max ${MEMORY_LIMITS.maxPinnedKnowledge})` },
        status: { type: "string", enum: [...KNOWLEDGE_STATUSES], description: "active (default) or superseded" },
        supersededBy: { type: ["string", "null"], description: "Replacement knowledge ID when superseding an obsolete entry" },
        query: { type: "string", description: "search only: FTS5 query across id, title, topic, summary and content" },
        includeSuperseded: { type: "boolean", description: "list/search: include superseded entries" },
        pinnedOnly: { type: "boolean", description: "list/search: only pinned core entries" },
        expectedVersion: { type: "integer", minimum: 1, description: "Current version for updates, removal and restoration" },
        restoreVersion: { type: "integer", minimum: 1, description: "Retained version from history to restore" },
        ...CONTENT_READ_PROPERTIES,
        ...TARGETED_TEXT_PROPERTIES,
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(input: unknown, context: unknown) {
      const args = inputRecord(input, ALL_FIELDS)
      if (typeof args.action !== "string" || !ACTIONS.includes(args.action as KnowledgeAction)) {
        throw new Error(`action must be ${ACTIONS.join(", ")}`)
      }
      const action = args.action as KnowledgeAction
      const read = ["topics", "list", "search", "get", "grep", "history"].includes(action)
      if (!read) requireKnowledgeWriter(context, budgets.directKnowledgeWrites)
      if (read && args.expectedVersion !== undefined) throw new Error("expectedVersion is only valid for writes")
      for (const key of Object.keys(args)) {
        if (!ACTION_FIELDS[action].includes(key)) throw new Error(`${key} is not valid for ${action}`)
      }

      const targeted = targetedTextInput(args)
      const expectedVersion = versionInput(args.expectedVersion)
      const contentRead = action === "get" || action === "history" ? contentReadInput(args) : {}
      const restore = restoreInput(args)

      const memory = openProjectMemory(directory, {
        readonly: read,
        existing: action === "edit",
        budgets,
      })
      const { store } = memory
      try {
        if (action === "topics") return renderTopics(store)
        if (action === "list") return renderList(store, args)
        if (action === "search") return renderSearch(store, args)
        const id = recordId(args.id)
        if (action === "get") return renderGet(store, id, contentRead)
        if (targeted.grep) {
          const note = store.getNote(id)
          if (!note) throw new Error(`Knowledge not found: ${id}`)
          return textResponse(formatRecordGrep(note, note.content, targeted.grep))
        }
        if (targeted.edits && expectedVersion !== null) {
          return memoryWriteResponse(memory, store.editNote(id, targeted.edits, expectedVersion))
        }
        if (action === "history") {
          if (contentRead.version !== undefined) return textResponse(formatKnowledgeNote(store.getNoteRevision(id, contentRead.version), contentRead))
          if (contentRead.offset !== undefined || contentRead.limit !== undefined) throw new Error("version is required to slice a historical entry")
          return textResponse(formatRevisions(id, store.listRevisions("knowledge", id)))
        }
        if (restore) {
          return memoryWriteResponse(memory, store.restoreNote(id, restore.version, restore.expectedVersion))
        }
        if (action === "remove") {
          if (expectedVersion === null) throw new Error("expectedVersion is required for removal")
          return memoryWriteResponse(memory, store.removeNote(id, expectedVersion))
        }
        const patch = {
          ...textPatch(args, ["topic", "title", "summary", "content", "status"]),
          ...("sources" in args ? { sources: sourcesInput(args.sources) } : {}),
          ...("pinned" in args ? { pinned: optionalBoolean(args.pinned, "pinned") } : {}),
          ...("supersededBy" in args ? { supersededBy: optionalNullableString(args.supersededBy, "supersededBy") } : {}),
        }
        return memoryWriteResponse(memory, store.saveNote(id, patch, expectedVersion))
      } finally {
        store.close()
      }
    },
  }
}
