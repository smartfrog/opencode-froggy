import { DEFAULT_MEMORY_BUDGETS, MEMORY_LIMITS, textResponse, type MemoryBudgets } from "../memory/bounds"
import { CONTENT_READ_PROPERTIES, contentReadInput, type ContentRead } from "../memory/content-read"
import { openProjectMemory, type ProjectMemory } from "../memory/project"
import { TASK_EVENT_KINDS, TASK_STATUSES, type TaskEventKind, type TaskStatus } from "../memory/store"
import { TARGETED_TEXT_PROPERTIES, targetedTextInput } from "../memory/targeted-text"
import {
  inputRecord,
  listPaginationInput,
  optionalBoolean,
  optionalNullableString,
  recordId,
  refsInput,
  requireTaskWriter,
  restoreInput,
  textPatch,
  versionInput,
} from "../memory/tool-input"
import { formatBoard, formatRecordGrep, formatRevisions, formatTaskDetails, formatTaskEvents, formatTaskSearch } from "../memory/views"
import { memoryWriteResponse } from "../memory/write-response"

const BOARD_STATUSES = TASK_STATUSES.filter((status) => status !== "done")
const TASK_ACTIONS = ["list", "search", "get", "events", "grep", "history", "save", "edit", "log", "restore"] as const
type TaskAction = typeof TASK_ACTIONS[number]

const ALL_FIELDS = [
  "action", "id", "parentId", "title", "summary", "status", "description", "refs",
  "expectedVersion", "restoreVersion", "offset", "limit", "version", "pattern", "context", "edits",
  "query", "includeArchived", "includeEvents", "kind", "sha", "sessionID", "evidencePath",
]

const ACTION_FIELDS: Record<TaskAction, string[]> = {
  list: ["action", "status", "parentId", "includeArchived", "limit", "offset"],
  search: ["action", "query", "status", "includeArchived", "includeEvents", "limit", "offset"],
  get: ["action", "id", "offset", "limit", "version"],
  events: ["action", "id", "kind", "limit", "offset"],
  grep: ["action", "id", "pattern", "context"],
  history: ["action", "id", "version", "offset", "limit"],
  save: ["action", "id", "parentId", "title", "summary", "status", "description", "refs", "expectedVersion"],
  edit: ["action", "id", "expectedVersion", "edits"],
  log: ["action", "id", "kind", "summary", "sha", "sessionID", "evidencePath"],
  restore: ["action", "id", "restoreVersion", "expectedVersion"],
}

function renderList(store: ProjectMemory["store"], args: Record<string, unknown>): { content: string } {
  const filter = args.status === undefined ? undefined : String(args.status) as TaskStatus
  if (filter !== undefined && !TASK_STATUSES.includes(filter)) throw new Error(`Invalid task status: ${String(args.status)}`)
  const parentId = args.parentId === undefined ? undefined : recordId(args.parentId)
  const includeArchived = optionalBoolean(args.includeArchived, "includeArchived")
  const { limit, offset } = listPaginationInput(args, { limit: MEMORY_LIMITS.defaultListLimit, maxLimit: MEMORY_LIMITS.maxListLimit })
  const statuses = filter ? [filter] : BOARD_STATUSES
  const page = store.listTasks({ statuses, parentId, includeArchived, limit, offset })
  return textResponse(formatBoard(page, statuses))
}

function renderSearch(store: ProjectMemory["store"], args: Record<string, unknown>): { content: string } {
  if (typeof args.query !== "string" || !args.query.trim()) throw new Error("query is required")
  const status = args.status === undefined ? undefined : String(args.status) as TaskStatus
  if (status !== undefined && !TASK_STATUSES.includes(status)) throw new Error(`Invalid task status: ${String(args.status)}`)
  const includeArchived = optionalBoolean(args.includeArchived, "includeArchived")
  const includeEvents = optionalBoolean(args.includeEvents, "includeEvents")
  const { limit, offset } = listPaginationInput(args, { limit: MEMORY_LIMITS.defaultSearchLimit, maxLimit: MEMORY_LIMITS.maxSearchLimit })
  const page = store.searchTasks({ query: args.query, status, includeArchived, includeEvents, limit, offset })
  return textResponse(formatTaskSearch(page))
}

function renderGet(store: ProjectMemory["store"], id: string, read: ContentRead): { content: string } {
  const result = store.getTaskContext(id)
  if (!result) throw new Error(`Task not found: ${id}`)
  return textResponse(formatTaskDetails(result.task, read, result))
}

export function createTaskBoardTool(directory: string, budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS) {
  return {
    name: "task-board",
    options: { codemode: false },
    description: "Project tasks (L0/L1 working state + cold L2 event log). Reads (all agents): list (paginated, excludes archived done), search (FTS5 across tasks + events), get (working state + latest 3 events, or slices), events (paginated checkpoint log), grep, history. Writes (coordinators & memory-manager): save/edit bounded current state (done auto-archives), log O(1) checkpoints/SHAs/reviews without touching description, restore.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...TASK_ACTIONS] },
        id: { type: "string", description: "Stable task ID" },
        parentId: { type: ["string", "null"], description: "Optional parent task ID to group sub-work (null clears)" },
        title: { type: "string", maxLength: MEMORY_LIMITS.title },
        summary: { type: "string", maxLength: MEMORY_LIMITS.eventSummary, description: "1-line state summary (<=240 on save) or checkpoint text (<=500 on log)" },
        status: { type: "string", enum: [...TASK_STATUSES] },
        description: { type: "string", description: `Current operative state in Markdown (budget <=${budgets.taskHardChars} chars); log checkpoints via action="log"` },
        refs: {
          type: "object",
          description: "Latest-only operational references (merged on update; empty string or null clears a field)",
          properties: {
            branch: { type: ["string", "null"] },
            workspace: { type: ["string", "null"] },
            baseSha: { type: ["string", "null"] },
            sessionID: { type: ["string", "null"] },
            evidencePaths: { type: "array", items: { type: "string" }, maxItems: MEMORY_LIMITS.maxEvidencePaths },
          },
          additionalProperties: false,
        },
        expectedVersion: { type: "integer", minimum: 1, description: "Current task version for save/edit/restore (not needed for log)" },
        restoreVersion: { type: "integer", minimum: 1, description: "Retained version from history to restore" },
        query: { type: "string", description: "search only: FTS5 query across tasks and cold events" },
        includeArchived: { type: "boolean", description: "list/search: include archived done tasks" },
        includeEvents: { type: "boolean", description: "search only: also search cold task events (default true)" },
        kind: { type: "string", enum: [...TASK_EVENT_KINDS], description: "log/events: event category" },
        sha: { type: "string", maxLength: MEMORY_LIMITS.eventSha, description: "log only: commit or artifact hash" },
        sessionID: { type: "string", maxLength: MEMORY_LIMITS.eventSessionId, description: "log only: worker or reviewer session ID" },
        evidencePath: { type: "string", maxLength: MEMORY_LIMITS.eventEvidencePath, description: "log only: relative path to audit/evidence file" },
        ...CONTENT_READ_PROPERTIES,
        ...TARGETED_TEXT_PROPERTIES,
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(input: unknown, context: unknown) {
      const args = inputRecord(input, ALL_FIELDS)
      if (typeof args.action !== "string" || !TASK_ACTIONS.includes(args.action as TaskAction)) {
        throw new Error(`action must be ${TASK_ACTIONS.join(", ")}`)
      }
      const action = args.action as TaskAction
      const read = ["list", "search", "get", "events", "grep", "history"].includes(action)
      if (!read) requireTaskWriter(context)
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
        existing: action === "edit" || action === "log",
        budgets,
      })
      const { store } = memory
      try {
        if (action === "list") return renderList(store, args)
        if (action === "search") return renderSearch(store, args)
        const id = recordId(args.id)
        if (action === "get") return renderGet(store, id, contentRead)
        if (action === "events") {
          const kind = args.kind === undefined ? undefined : String(args.kind) as TaskEventKind
          if (kind !== undefined && !TASK_EVENT_KINDS.includes(kind)) throw new Error(`Invalid task event kind: ${String(args.kind)}`)
          const { limit, offset } = listPaginationInput(args, { limit: MEMORY_LIMITS.defaultEventsLimit, maxLimit: MEMORY_LIMITS.maxEventsLimit })
          return textResponse(formatTaskEvents(id, store.listTaskEvents(id, { kind, limit, offset })))
        }
        if (targeted.grep) {
          const task = store.getTask(id)
          if (!task) throw new Error(`Task not found: ${id}`)
          return textResponse(formatRecordGrep(task, task.description, targeted.grep))
        }
        if (targeted.edits && expectedVersion !== null) {
          return memoryWriteResponse(memory, store.editTask(id, targeted.edits, expectedVersion))
        }
        if (action === "history") {
          if (contentRead.version !== undefined) return textResponse(formatTaskDetails(store.getTaskRevision(id, contentRead.version), contentRead))
          if (contentRead.offset !== undefined || contentRead.limit !== undefined) throw new Error("version is required to slice a historical entry")
          return textResponse(formatRevisions(id, store.listRevisions("task", id)))
        }
        if (action === "log") {
          return memoryWriteResponse(memory, store.logTaskEvent(id, {
            kind: typeof args.kind === "string" ? args.kind : undefined,
            summary: typeof args.summary === "string" ? args.summary : "",
            sha: typeof args.sha === "string" ? args.sha : undefined,
            sessionID: typeof args.sessionID === "string" ? args.sessionID : undefined,
            evidencePath: typeof args.evidencePath === "string" ? args.evidencePath : undefined,
          }))
        }
        if (restore) {
          return memoryWriteResponse(memory, store.restoreTask(id, restore.version, restore.expectedVersion))
        }
        const patch = {
          ...textPatch(args, ["title", "summary", "status", "description"]),
          ...("parentId" in args ? { parentId: optionalNullableString(args.parentId, "parentId") } : {}),
          ...("refs" in args ? { refs: refsInput(args.refs) } : {}),
        }
        return memoryWriteResponse(memory, store.saveTask(id, patch, expectedVersion))
      } finally {
        store.close()
      }
    },
  }
}
