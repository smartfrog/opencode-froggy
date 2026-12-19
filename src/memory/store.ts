import { asRecord } from "../record"
import { backupDatabase, pruneBackups } from "./backup"
import {
  DEFAULT_MEMORY_BUDGETS,
  deriveSummary,
  detectKnowledgeContamination,
  enforceBodyBudget,
  MEMORY_LIMITS,
  type MemoryBudgets,
} from "./bounds"
import { initializeMemory } from "./migration"
import { type SqliteDatabase } from "./sqlite"
import { applyTextEdits, type TextEdit } from "./targeted-text"

export const TASK_STATUSES = ["todo", "in-progress", "review", "blocked", "done"] as const
export type TaskStatus = typeof TASK_STATUSES[number]

export const TASK_EVENT_KINDS = ["delivery", "review", "build", "decision", "blocker", "note"] as const
export type TaskEventKind = typeof TASK_EVENT_KINDS[number]

export const KNOWLEDGE_STATUSES = ["active", "superseded"] as const
export type KnowledgeStatus = typeof KNOWLEDGE_STATUSES[number]

export interface TaskRefs {
  branch?: string
  workspace?: string
  baseSha?: string
  sessionID?: string
  evidencePaths?: string[]
}

export interface TaskRecord {
  id: string
  parentId: string | null
  title: string
  summary: string
  status: TaskStatus
  description: string
  refs: TaskRefs
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface TaskListItem {
  id: string
  parentId: string | null
  title: string
  summary: string
  status: TaskStatus
  version: number
  updatedAt: number
  archivedAt: number | null
  descriptionLength: number
  eventCount: number
  childCount: number
  excerpt?: string
}

export interface TaskChildSummary {
  id: string
  status: TaskStatus
  title: string
}

export interface TaskEventRecord {
  id: number
  taskId: string
  kind: TaskEventKind
  summary: string
  sha: string
  sessionId: string
  evidencePath: string
  createdAt: number
}

export interface TaskEventInput {
  kind?: string
  summary: string
  sha?: string
  sessionID?: string
  evidencePath?: string
}

export interface LogEventResult {
  id: number
  taskId: string
  kind: TaskEventKind
  createdAt: number
}

export interface NoteRecord {
  id: string
  topic: string
  title: string
  summary: string
  content: string
  sources: string[]
  pinned: boolean
  status: KnowledgeStatus
  supersededBy: string | null
  version: number
  updatedAt: number
  excerpt?: string
}

export interface NoteListItem {
  id: string
  topic: string
  title: string
  summary: string
  pinned: boolean
  status: KnowledgeStatus
  supersededBy: string | null
  version: number
  updatedAt: number
  contentLength: number
  excerpt?: string
}

export type MemoryEntity = "task" | "knowledge"

export interface RevisionSummary {
  version: number
  operation: "save" | "remove"
  recordedAt: number
}

export interface TaskPatch {
  parentId?: string | null
  title?: string
  summary?: string
  status?: string
  description?: string
  refs?: TaskRefs
}

export interface NotePatch {
  topic?: string
  title?: string
  summary?: string
  content?: string
  sources?: string[]
  pinned?: boolean
  status?: string
  supersededBy?: string | null
}

export interface SimilarEntry {
  id: string
  topic: string
  title: string
}

export interface SaveResult {
  id: string
  version: number
  created: boolean
  archived?: boolean
  warning?: string
  similarEntries?: SimilarEntry[]
}

export interface PaginatedResult<T> {
  items: T[]
  total: number
  offset: number
  limit: number
  nextOffset: number | null
}

export interface HealthReport {
  oversizedTasks: { id: string; status: TaskStatus; chars: number; limit: number }[]
  oversizedKnowledge: { id: string; topic: string; chars: number; limit: number }[]
  staleActiveTasks: { id: string; status: TaskStatus; title: string; idleDays: number }[]
  oversizedTaskCount: number
  oversizedKnowledgeCount: number
  staleActiveTaskCount: number
  pinnedKnowledgeCount: number
  totalActiveTaskChars: number
  totalKnowledgeChars: number
}

export interface BrainBrief {
  taskCounts: { status: TaskStatus; count: number; archived: number }[]
  pinnedKnowledge: NoteListItem[]
  activeTasks: TaskListItem[]
  activeTaskTotal: number
  topics: { topic: string; count: number }[]
  knowledgeCount: number
  supersededCount: number
  recentKnowledge: NoteListItem[]
  health: HealthReport
}

export function assertId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error("Invalid id: use up to 128 letters, numbers, dots, underscores or dashes")
  }
  return value
}

function requiredText(value: unknown, field: string, maximum?: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`)
  if (maximum !== undefined && Array.from(value).length > maximum) throw new Error(`${field} must not exceed ${maximum} characters`)
  return value.trim()
}

function optionalText(value: unknown, field: string, maximum: number): string {
  if (value === undefined || value === null) return ""
  if (typeof value !== "string") throw new Error(`Invalid ${field}`)
  if (Array.from(value).length > maximum) throw new Error(`${field} must not exceed ${maximum} characters`)
  return value.trim()
}

function taskStatus(value: string): TaskStatus {
  if (!TASK_STATUSES.includes(value as TaskStatus)) throw new Error(`Invalid task status: ${value}`)
  return value as TaskStatus
}

function taskEventKind(value: string): TaskEventKind {
  if (!TASK_EVENT_KINDS.includes(value as TaskEventKind)) throw new Error(`Invalid task event kind: ${value}`)
  return value as TaskEventKind
}

function knowledgeStatus(value: string): KnowledgeStatus {
  if (!KNOWLEDGE_STATUSES.includes(value as KnowledgeStatus)) throw new Error(`Invalid knowledge status: ${value}`)
  return value as KnowledgeStatus
}

function parseRefs(raw: unknown): TaskRefs {
  if (typeof raw !== "string" || !raw.trim() || raw.trim() === "{}") return {}
  try {
    const parsed = asRecord(JSON.parse(raw))
    const refs: TaskRefs = {}
    for (const key of ["branch", "workspace", "baseSha", "sessionID"] as const) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) refs[key] = parsed[key].trim()
    }
    if (Array.isArray(parsed.evidencePaths)) {
      const paths = parsed.evidencePaths.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
      if (paths.length) refs.evidencePaths = paths
    }
    return refs
  } catch {
    return {}
  }
}

function mergeRefs(current: TaskRefs, patch?: TaskRefs): TaskRefs {
  if (patch === undefined) return { ...current, ...(current.evidencePaths ? { evidencePaths: [...current.evidencePaths] } : {}) }
  const merged: TaskRefs = { ...current, ...(current.evidencePaths ? { evidencePaths: [...current.evidencePaths] } : {}) }
  for (const key of ["branch", "workspace", "baseSha", "sessionID"] as const) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value === undefined || value === "") {
      delete merged[key]
    } else {
      merged[key] = value.trim()
    }
  }
  if ("evidencePaths" in patch) {
    const list = (patch.evidencePaths ?? []).map((item) => item.trim()).filter(Boolean)
    const unique = [...new Set(list)]
    if (unique.length > MEMORY_LIMITS.maxEvidencePaths) {
      throw new Error(`refs.evidencePaths must not exceed ${MEMORY_LIMITS.maxEvidencePaths} entries`)
    }
    if (unique.length) merged.evidencePaths = unique
    else delete merged.evidencePaths
  }
  if (JSON.stringify(merged).length > MEMORY_LIMITS.refsJson) {
    throw new Error(`refs must not exceed ${MEMORY_LIMITS.refsJson} serialized characters`)
  }
  return merged
}

function parseSources(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim() || raw.trim() === "[]") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
  } catch {
    return []
  }
}

function normalizeSources(sources: string[]): string[] {
  const unique = [...new Set(sources.map((item) => item.trim()).filter(Boolean))]
  if (unique.length > MEMORY_LIMITS.maxSources) {
    throw new Error(`sources must not exceed ${MEMORY_LIMITS.maxSources} entries`)
  }
  if (JSON.stringify(unique).length > MEMORY_LIMITS.sourcesJson) {
    throw new Error(`sources must not exceed ${MEMORY_LIMITS.sourcesJson} serialized characters`)
  }
  return unique
}

function mapTask(value: unknown): TaskRecord {
  const row = asRecord(value)
  return {
    id: String(row.id),
    parentId: typeof row.parent_id === "string" && row.parent_id ? row.parent_id : null,
    title: String(row.title),
    summary: typeof row.summary === "string" ? row.summary : "",
    status: taskStatus(String(row.status)),
    description: String(row.description ?? ""),
    refs: parseRefs(row.refs),
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
  }
}

function mapTaskListItem(value: unknown): TaskListItem {
  const row = asRecord(value)
  return {
    id: String(row.id),
    parentId: typeof row.parent_id === "string" && row.parent_id ? row.parent_id : null,
    title: String(row.title),
    summary: typeof row.summary === "string" ? row.summary : "",
    status: taskStatus(String(row.status)),
    version: Number(row.version),
    updatedAt: Number(row.updated_at),
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
    descriptionLength: Number(row.description_length ?? 0),
    eventCount: Number(row.event_count ?? 0),
    childCount: Number(row.child_count ?? 0),
    ...(typeof row.excerpt === "string" ? { excerpt: row.excerpt } : {}),
  }
}

function mapTaskEvent(value: unknown): TaskEventRecord {
  const row = asRecord(value)
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    kind: taskEventKind(String(row.kind)),
    summary: String(row.summary),
    sha: String(row.sha ?? ""),
    sessionId: String(row.session_id ?? ""),
    evidencePath: String(row.evidence_path ?? ""),
    createdAt: Number(row.created_at),
  }
}

function mapNote(value: unknown): NoteRecord {
  const row = asRecord(value)
  const rawStatus = typeof row.status === "string" ? row.status : "active"
  return {
    id: String(row.id),
    topic: String(row.topic),
    title: String(row.title),
    summary: typeof row.summary === "string" ? row.summary : "",
    content: String(row.content),
    sources: parseSources(row.sources),
    pinned: Boolean(Number(row.pinned ?? 0)),
    status: knowledgeStatus(rawStatus),
    supersededBy: typeof row.superseded_by === "string" && row.superseded_by ? row.superseded_by : null,
    version: Number(row.version),
    updatedAt: Number(row.updated_at),
  }
}

function mapNoteListItem(value: unknown): NoteListItem {
  const row = asRecord(value)
  const rawStatus = typeof row.status === "string" ? row.status : "active"
  return {
    id: String(row.id),
    topic: String(row.topic),
    title: String(row.title),
    summary: typeof row.summary === "string" ? row.summary : "",
    pinned: Boolean(Number(row.pinned ?? 0)),
    status: knowledgeStatus(rawStatus),
    supersededBy: typeof row.superseded_by === "string" && row.superseded_by ? row.superseded_by : null,
    version: Number(row.version),
    updatedAt: Number(row.updated_at),
    contentLength: Number(row.content_length ?? 0),
    ...(typeof row.excerpt === "string" ? { excerpt: row.excerpt } : {}),
  }
}

function checkVersion(id: string, current: { version: number } | null, expected: number | null): void {
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 1)) throw new Error("expectedVersion must be a positive integer")
  if (!current) {
    if (expected !== null) throw new Error(`Record ${id} does not exist; omit expectedVersion to create it`)
    return
  }
  if (expected === null) throw new Error(`Record ${id} already exists; provide expectedVersion`)
  if (current.version !== expected) throw new Error(`Record ${id} changed: expected version ${expected}, current ${current.version}`)
}

function buildFtsAndQuery(raw: string): string {
  return requiredText(raw, "query")
    .split(/\s+/u)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" AND ")
}

function buildFtsOrTerms(text: string): string | null {
  const tokens = [...new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_/-]+/u)
      .filter((token) => token.length >= 3 && !/^\d+$/.test(token)),
  )].slice(0, 6)
  if (tokens.length === 0) return null
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ")
}

function combineWarnings(...warnings: (string | undefined)[]): string | undefined {
  const present = warnings.filter((value): value is string => Boolean(value))
  return present.length ? present.join(" ") : undefined
}

export class MemoryStore {
  readonly budgets: MemoryBudgets

  constructor(
    private readonly database: SqliteDatabase,
    private readonly path?: string,
    readonly = false,
    budgets: MemoryBudgets = DEFAULT_MEMORY_BUDGETS,
  ) {
    this.budgets = { ...budgets }
    initializeMemory(database, path, readonly)
  }

  close(): void {
    this.database.close()
  }

  private transaction<T>(operation: () => T, write = true): T {
    this.database.exec(write ? "BEGIN IMMEDIATE" : "BEGIN")
    try {
      const result = operation()
      this.database.exec("COMMIT")
      return result
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  getTask(id: string): TaskRecord | null {
    const row = this.database.prepare("SELECT * FROM tasks WHERE id = ?").get(assertId(id))
    return row == null ? null : mapTask(row)
  }

  getTaskContext(id: string): { task: TaskRecord; eventCount: number; recentEvents: TaskEventRecord[]; children: TaskChildSummary[] } | null {
    const task = this.getTask(id)
    if (!task) return null
    const countRow = asRecord(this.database.prepare("SELECT count(*) AS count FROM task_events WHERE task_id = ?").get(task.id))
    const recentEvents = this.database.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT 3")
      .all(task.id).map(mapTaskEvent)
    const children = this.database.prepare(
      "SELECT id, status, title FROM tasks WHERE parent_id = ? ORDER BY archived_at IS NOT NULL, updated_at DESC, id LIMIT 20",
    ).all(task.id).map((value) => {
      const row = asRecord(value)
      return { id: String(row.id), status: taskStatus(String(row.status)), title: String(row.title) }
    })
    return { task, eventCount: Number(countRow.count), recentEvents, children }
  }

  taskCounts(): { status: TaskStatus; count: number; archived: number }[] {
    const rows = this.database.prepare(
      "SELECT status, count(*) AS count, sum(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived FROM tasks GROUP BY status",
    ).all()
    const counts = new Map<TaskStatus, { count: number; archived: number }>(
      TASK_STATUSES.map((status) => [status, { count: 0, archived: 0 }]),
    )
    for (const row of rows) {
      const record = asRecord(row)
      counts.set(taskStatus(String(record.status)), {
        count: Number(record.count),
        archived: Number(record.archived ?? 0),
      })
    }
    return TASK_STATUSES.map((status) => {
      const entry = counts.get(status) ?? { count: 0, archived: 0 }
      return { status, count: entry.count, archived: entry.archived }
    })
  }

  listTasks(options: {
    statuses?: readonly TaskStatus[]
    parentId?: string
    includeArchived?: boolean
    limit?: number
    offset?: number
  } = {}): PaginatedResult<TaskListItem> {
    const statuses = options.statuses ?? TASK_STATUSES.filter((status) => status !== "done")
    const limit = options.limit ?? MEMORY_LIMITS.defaultListLimit
    const offset = options.offset ?? 0
    if (statuses.length === 0) return { items: [], total: 0, offset, limit, nextOffset: null }

    const includeArchived = options.includeArchived ?? statuses.includes("done")
    const clauses: string[] = [`t.status IN (${statuses.map(() => "?").join(", ")})`]
    const params: unknown[] = [...statuses.map(taskStatus)]
    if (!includeArchived) clauses.push("t.archived_at IS NULL")
    if (options.parentId !== undefined) {
      clauses.push("t.parent_id = ?")
      params.push(assertId(options.parentId))
    }
    const where = `WHERE ${clauses.join(" AND ")}`
    const total = Number(asRecord(this.database.prepare(`SELECT count(*) AS count FROM tasks t ${where}`).get(...params)).count)
    const rows = this.database.prepare(`
      SELECT t.id, t.parent_id, t.title, t.summary, t.status, t.version, t.updated_at, t.archived_at,
        length(t.description) AS description_length,
        (SELECT count(*) FROM task_events e WHERE e.task_id = t.id) AS event_count,
        (SELECT count(*) FROM tasks c WHERE c.parent_id = t.id AND c.archived_at IS NULL) AS child_count
      FROM tasks t
      ${where}
      ORDER BY t.updated_at DESC, t.id
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset).map(mapTaskListItem)
    return {
      items: rows,
      total,
      offset,
      limit,
      nextOffset: offset + rows.length < total ? offset + rows.length : null,
    }
  }

  searchTasks(options: {
    query: string
    status?: TaskStatus
    includeArchived?: boolean
    includeEvents?: boolean
    limit?: number
    offset?: number
  }): PaginatedResult<TaskListItem> {
    const query = buildFtsAndQuery(options.query)
    const limit = options.limit ?? MEMORY_LIMITS.defaultSearchLimit
    const offset = options.offset ?? 0
    const includeArchived = options.includeArchived ?? true
    const includeEvents = options.includeEvents ?? true
    const statusFilter = options.status ? taskStatus(options.status) : undefined

    const matches = new Map<string, { score: number; excerpt: string }>()
    const taskHits = this.database.prepare(`
      SELECT t.id, bm25(tasks_search, 10, 6, 4, 1) AS score,
        snippet(tasks_search, 3, '', '', '…', 20) AS excerpt
      FROM tasks_search JOIN tasks t ON t.rowid = tasks_search.rowid
      WHERE tasks_search MATCH ?
    `).all(query)
    for (const raw of taskHits) {
      const row = asRecord(raw)
      matches.set(String(row.id), { score: Number(row.score), excerpt: String(row.excerpt ?? "") })
    }

    if (includeEvents) {
      const eventHits = this.database.prepare(`
        SELECT e.task_id AS id, bm25(task_events_search, 8, 1, 4, 10, 10, 6) AS score,
          e.kind, e.summary, e.sha, e.session_id, e.evidence_path
        FROM task_events_search JOIN task_events e ON e.id = task_events_search.rowid
        WHERE task_events_search MATCH ?
      `).all(query)
      for (const raw of eventHits) {
        const row = asRecord(raw)
        const id = String(row.id)
        const score = Number(row.score)
        const parts = [`[${String(row.kind)}]`, String(row.summary)]
        if (row.sha) parts.push(`sha:${String(row.sha)}`)
        if (row.session_id) parts.push(`ses:${String(row.session_id)}`)
        if (row.evidence_path) parts.push(String(row.evidence_path))
        const excerpt = parts.join(" ")
        const existing = matches.get(id)
        if (!existing || score < existing.score) {
          matches.set(id, { score, excerpt })
        }
      }
    }

    if (matches.size === 0) return { items: [], total: 0, offset, limit, nextOffset: null }

    const ids = [...matches.keys()]
    const placeholders = ids.map(() => "?").join(", ")
    const clauses = [`t.id IN (${placeholders})`]
    const params: unknown[] = [...ids]
    if (statusFilter) {
      clauses.push("t.status = ?")
      params.push(statusFilter)
    }
    if (!includeArchived) clauses.push("t.archived_at IS NULL")

    const candidates = this.database.prepare(`
      SELECT t.id, t.parent_id, t.title, t.summary, t.status, t.version, t.updated_at, t.archived_at,
        length(t.description) AS description_length,
        (SELECT count(*) FROM task_events e WHERE e.task_id = t.id) AS event_count,
        (SELECT count(*) FROM tasks c WHERE c.parent_id = t.id AND c.archived_at IS NULL) AS child_count
      FROM tasks t
      WHERE ${clauses.join(" AND ")}
    `).all(...params).map((raw) => {
      const item = mapTaskListItem(raw)
      const hit = matches.get(item.id)
      return { item: { ...item, excerpt: hit?.excerpt ?? "" }, score: hit?.score ?? 0 }
    })

    candidates.sort((left, right) => left.score - right.score || right.item.updatedAt - left.item.updatedAt || left.item.id.localeCompare(right.item.id))
    const total = candidates.length
    const page = candidates.slice(offset, offset + limit).map(({ item }) => item)
    return {
      items: page,
      total,
      offset,
      limit,
      nextOffset: offset + page.length < total ? offset + page.length : null,
    }
  }

  private validateParentId(id: string, parentId: string | null): void {
    if (parentId === null) return
    assertId(parentId)
    if (parentId === id) throw new Error(`Task ${id} cannot be its own parent`)
    let cursor: string | null = parentId
    const visited = new Set<string>([id])
    while (cursor !== null) {
      if (visited.has(cursor)) throw new Error(`Parent link ${id} -> ${parentId} would create a cycle`)
      visited.add(cursor)
      const row = this.database.prepare("SELECT parent_id FROM tasks WHERE id = ?").get(cursor)
      if (!row) throw new Error(`Parent task not found: ${cursor}`)
      const next = asRecord(row).parent_id
      cursor = typeof next === "string" && next ? next : null
    }
  }

  saveTask(id: string, patch: TaskPatch, expectedVersion: number | null = null): SaveResult {
    assertId(id)
    return this.transaction(() => this.writeTask(id, patch, expectedVersion))
  }

  editTask(id: string, edits: readonly TextEdit[], expectedVersion: number): SaveResult {
    assertId(id)
    return this.transaction(() => {
      const current = this.getTask(id)
      if (!current) throw new Error(`Task not found: ${id}`)
      checkVersion(id, current, expectedVersion)
      return this.writeTask(id, { description: applyTextEdits(current.description, edits) }, expectedVersion)
    })
  }

  private writeTask(id: string, patch: TaskPatch, expectedVersion: number | null, restoring = false): SaveResult {
    const current = this.getTask(id)
    checkVersion(id, current, expectedVersion)

    const title = requiredText(patch.title ?? current?.title, "title", MEMORY_LIMITS.title)
    const status = taskStatus(patch.status ?? current?.status ?? "todo")
    const description = patch.description ?? current?.description ?? ""
    if (typeof description !== "string") throw new Error("Invalid description")

    const parentId = patch.parentId !== undefined ? patch.parentId : (current?.parentId ?? null)
    if (parentId !== current?.parentId) this.validateParentId(id, parentId)

    const autoSummary = current ? deriveSummary(current.title, current.description) : ""
    const summary = patch.summary !== undefined
      ? optionalText(patch.summary, "summary", MEMORY_LIMITS.summary)
      : (!current || (description !== current.description && current.summary === autoSummary)
        ? deriveSummary(title, description)
        : current.summary)

    const refs = mergeRefs(current?.refs ?? {}, patch.refs)
    const refsJson = JSON.stringify(refs)
    const currentRefsJson = JSON.stringify(current?.refs ?? {})

    let warning: string | undefined
    const bodyChanged = !current || description !== current.description
    if (!restoring && bodyChanged) {
      warning = enforceBodyBudget({
        entity: "task",
        id,
        nextText: description,
        currentText: current?.description,
        softLimit: this.budgets.taskSoftChars,
        hardLimit: this.budgets.taskHardChars,
      }).warning
    }

    const changed = !current
      || parentId !== current.parentId
      || title !== current.title
      || summary !== current.summary
      || status !== current.status
      || description !== current.description
      || refsJson !== currentRefsJson

    if (!restoring && current && !changed) {
      return { id, version: current.version, created: false }
    }

    const now = Date.now()
    const archivedAt = status === "done" ? (current?.archivedAt ?? now) : null
    const version = (current?.version ?? 0) + 1
    const result = current
      ? this.database.prepare(`
          UPDATE tasks
          SET parent_id = ?, title = ?, summary = ?, status = ?, description = ?, refs = ?,
              version = ?, updated_at = ?, archived_at = ?
          WHERE id = ? AND version = ?
          RETURNING version
        `).get(parentId, title, summary, status, description, refsJson, version, now, archivedAt, id, current.version)
      : this.database.prepare(`
          INSERT INTO tasks (id, parent_id, title, summary, status, description, refs, version, created_at, updated_at, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING version
        `).get(id, parentId, title, summary, status, description, refsJson, version, now, now, archivedAt)

    if (!result) throw new Error(`Task ${id} changed; read it again`)
    this.recordRevision("task", id, "save")
    return {
      id,
      version,
      created: current === null,
      ...(archivedAt !== null && current?.archivedAt === null ? { archived: true } : {}),
      ...(warning ? { warning } : {}),
    }
  }

  logTaskEvent(taskId: string, input: TaskEventInput): LogEventResult {
    const id = assertId(taskId)
    const kind = taskEventKind(input.kind ?? "note")
    const summary = requiredText(input.summary, "summary", MEMORY_LIMITS.eventSummary)
    const sha = optionalText(input.sha, "sha", MEMORY_LIMITS.eventSha)
    const sessionId = optionalText(input.sessionID, "sessionID", MEMORY_LIMITS.eventSessionId)
    const evidencePath = optionalText(input.evidencePath, "evidencePath", MEMORY_LIMITS.eventEvidencePath)
    return this.transaction(() => {
      const exists = this.database.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id)
      if (!exists) throw new Error(`Task not found: ${id}`)
      const now = Date.now()
      const inserted = this.database.prepare(`
        INSERT INTO task_events (task_id, kind, summary, sha, session_id, evidence_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        RETURNING id
      `).get(id, kind, summary, sha, sessionId, evidencePath, now)
      if (!inserted) throw new Error(`Failed to log event for task: ${id}`)
      this.database.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, id)
      return { id: Number(asRecord(inserted).id), taskId: id, kind, createdAt: now }
    })
  }

  listTaskEvents(
    taskId: string,
    options: { kind?: TaskEventKind; limit?: number; offset?: number } = {},
  ): PaginatedResult<TaskEventRecord> {
    const id = assertId(taskId)
    if (!this.database.prepare("SELECT 1 FROM tasks WHERE id = ?").get(id)) {
      throw new Error(`Task not found: ${id}`)
    }
    const limit = options.limit ?? MEMORY_LIMITS.defaultEventsLimit
    const offset = options.offset ?? 0
    const clauses = ["task_id = ?"]
    const params: unknown[] = [id]
    if (options.kind !== undefined) {
      clauses.push("kind = ?")
      params.push(taskEventKind(options.kind))
    }
    const where = `WHERE ${clauses.join(" AND ")}`
    const total = Number(asRecord(this.database.prepare(`SELECT count(*) AS count FROM task_events ${where}`).get(...params)).count)
    const items = this.database.prepare(`
      SELECT * FROM task_events ${where} ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset).map(mapTaskEvent)
    return {
      items,
      total,
      offset,
      limit,
      nextOffset: offset + items.length < total ? offset + items.length : null,
    }
  }

  getNote(id: string): NoteRecord | null {
    const row = this.database.prepare("SELECT * FROM knowledge WHERE id = ?").get(assertId(id))
    return row == null ? null : mapNote(row)
  }

  listNotes(options: {
    query?: string
    topic?: string
    includeSuperseded?: boolean
    pinnedOnly?: boolean
    limit?: number
    offset?: number
  } = {}): PaginatedResult<NoteListItem> {
    const includeSuperseded = options.includeSuperseded ?? false
    const pinnedOnly = options.pinnedOnly ?? false
    const offset = options.offset ?? 0

    if (options.query !== undefined) {
      const limit = options.limit ?? MEMORY_LIMITS.defaultSearchLimit
      const query = buildFtsAndQuery(options.query)
      const clauses = ["knowledge_search MATCH ?"]
      const params: unknown[] = [query]
      if (options.topic !== undefined) {
        clauses.push("k.topic = ?")
        params.push(options.topic)
      }
      if (!includeSuperseded) clauses.push("k.status = 'active'")
      if (pinnedOnly) clauses.push("k.pinned = 1")
      const where = `WHERE ${clauses.join(" AND ")}`
      const total = Number(asRecord(this.database.prepare(`
        SELECT count(*) AS count
        FROM knowledge_search JOIN knowledge k ON k.version = knowledge_search.rowid
        ${where}
      `).get(...params)).count)
      const items = this.database.prepare(`
        SELECT k.id, k.topic, k.title, k.summary, k.pinned, k.status, k.superseded_by, k.version, k.updated_at,
          length(k.content) AS content_length,
          snippet(knowledge_search, 4, '', '', '…', 20) AS excerpt
        FROM knowledge_search JOIN knowledge k ON k.version = knowledge_search.rowid
        ${where}
        ORDER BY bm25(knowledge_search, 10, 6, 3, 4, 1), k.topic, k.id
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset).map(mapNoteListItem)
      return {
        items,
        total,
        offset,
        limit,
        nextOffset: offset + items.length < total ? offset + items.length : null,
      }
    }

    const limit = options.limit ?? MEMORY_LIMITS.defaultListLimit
    const clauses: string[] = []
    const params: unknown[] = []
    if (options.topic !== undefined) {
      clauses.push("topic = ?")
      params.push(options.topic)
    }
    if (!includeSuperseded) clauses.push("status = 'active'")
    if (pinnedOnly) clauses.push("pinned = 1")
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    const total = Number(asRecord(this.database.prepare(`SELECT count(*) AS count FROM knowledge ${where}`).get(...params)).count)
    const items = this.database.prepare(`
      SELECT id, topic, title, summary, pinned, status, superseded_by, version, updated_at,
        length(content) AS content_length
      FROM knowledge
      ${where}
      ORDER BY pinned DESC, topic, id
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset).map(mapNoteListItem)
    return {
      items,
      total,
      offset,
      limit,
      nextOffset: offset + items.length < total ? offset + items.length : null,
    }
  }

  findSimilarNotes(title: string, summary: string, excludeId: string, limit = 3): SimilarEntry[] {
    const query = buildFtsOrTerms(`${title} ${summary}`)
    if (!query) return []
    try {
      return this.database.prepare(`
        SELECT k.id, k.topic, k.title
        FROM knowledge_search JOIN knowledge k ON k.version = knowledge_search.rowid
        WHERE knowledge_search MATCH ? AND k.id != ? AND k.status = 'active'
        ORDER BY bm25(knowledge_search, 10, 6, 3, 4, 1), k.id
        LIMIT ?
      `).all(query, excludeId, limit).map((value) => {
        const row = asRecord(value)
        return { id: String(row.id), topic: String(row.topic), title: String(row.title) }
      })
    } catch {
      return []
    }
  }

  private readKnowledgeInventory(limit?: number, offset = 0) {
    const totals = asRecord(this.database.prepare(`
      SELECT
        sum(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS knowledge_count,
        sum(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded_count,
        count(DISTINCT CASE WHEN status = 'active' THEN topic END) AS topic_count
      FROM knowledge
    `).get())
    const pagination = limit === undefined ? "" : " LIMIT ? OFFSET ?"
    const topics = this.database.prepare(
      `SELECT topic, count(*) AS count FROM knowledge WHERE status = 'active' GROUP BY topic ORDER BY topic${pagination}`,
    ).all(...(limit === undefined ? [] : [limit, offset])).map((value) => {
      const row = asRecord(value)
      return { topic: String(row.topic), count: Number(row.count) }
    })
    return {
      knowledgeCount: Number(totals.knowledge_count ?? 0),
      supersededCount: Number(totals.superseded_count ?? 0),
      topicCount: Number(totals.topic_count ?? 0),
      topics,
    }
  }

  knowledgeInventory(limit?: number, offset = 0) {
    return this.transaction(() => this.readKnowledgeInventory(limit, offset), false)
  }

  saveNote(id: string, patch: NotePatch, expectedVersion: number | null = null): SaveResult {
    assertId(id)
    return this.transaction(() => this.writeNote(id, patch, expectedVersion))
  }

  editNote(id: string, edits: readonly TextEdit[], expectedVersion: number): SaveResult {
    assertId(id)
    return this.transaction(() => {
      const current = this.getNote(id)
      if (!current) throw new Error(`Knowledge not found: ${id}`)
      checkVersion(id, current, expectedVersion)
      return this.writeNote(id, { content: applyTextEdits(current.content, edits) }, expectedVersion)
    })
  }

  private writeNote(id: string, patch: NotePatch, expectedVersion: number | null, restoring = false): SaveResult {
    const current = this.getNote(id)
    checkVersion(id, current, expectedVersion)

    const topic = requiredText(patch.topic ?? current?.topic, "topic", MEMORY_LIMITS.topic)
    const title = requiredText(patch.title ?? current?.title, "title", MEMORY_LIMITS.title)
    const content = patch.content ?? current?.content ?? ""
    requiredText(content, "content")

    const autoSummary = current ? deriveSummary(current.title, current.content) : ""
    const summary = patch.summary !== undefined
      ? optionalText(patch.summary, "summary", MEMORY_LIMITS.summary)
      : (!current || (content !== current.content && current.summary === autoSummary)
        ? deriveSummary(title, content)
        : current.summary)

    const sources = patch.sources !== undefined ? normalizeSources(patch.sources) : (current?.sources ?? [])
    const sourcesJson = JSON.stringify(sources)
    const currentSourcesJson = JSON.stringify(current?.sources ?? [])

    const supersededBy = patch.supersededBy !== undefined
      ? (patch.supersededBy === null || patch.supersededBy === "" ? null : assertId(patch.supersededBy))
      : (current?.supersededBy ?? null)
    if (supersededBy === id) throw new Error(`Knowledge ${id} cannot supersede itself`)

    const inferredStatus = patch.status !== undefined
      ? knowledgeStatus(patch.status)
      : (patch.supersededBy ? "superseded" : (current?.status ?? "active"))
    const finalSupersededBy = inferredStatus === "active" && patch.status === "active" && patch.supersededBy === undefined
      ? null
      : supersededBy
    const pinned = patch.pinned !== undefined ? patch.pinned : (current?.pinned ?? false)
    if (pinned && inferredStatus === "superseded") {
      throw new Error("Superseded knowledge cannot be pinned")
    }
    if (pinned && (!current || !current.pinned) && !restoring) {
      const pinnedCount = Number(asRecord(this.database.prepare(
        "SELECT count(*) AS count FROM knowledge WHERE pinned = 1 AND status = 'active' AND id != ?",
      ).get(id)).count)
      if (pinnedCount >= MEMORY_LIMITS.maxPinnedKnowledge) {
        throw new Error(`Pinned core knowledge is limited to ${MEMORY_LIMITS.maxPinnedKnowledge} active entries; unpin or supersede an older rule first`)
      }
    }

    let budgetWarning: string | undefined
    let contaminationWarning: string | undefined
    const contentChanged = !current || content !== current.content
    if (!restoring && contentChanged) {
      budgetWarning = enforceBodyBudget({
        entity: "knowledge",
        id,
        nextText: content,
        currentText: current?.content,
        softLimit: this.budgets.knowledgeSoftChars,
        hardLimit: this.budgets.knowledgeHardChars,
      }).warning
      contaminationWarning = detectKnowledgeContamination(content)
    }

    const changed = !current
      || topic !== current.topic
      || title !== current.title
      || summary !== current.summary
      || content !== current.content
      || sourcesJson !== currentSourcesJson
      || pinned !== current.pinned
      || inferredStatus !== current.status
      || finalSupersededBy !== current.supersededBy

    if (!restoring && current && !changed) {
      return { id, version: current.version, created: false }
    }

    const similarEntries = !current && !restoring ? this.findSimilarNotes(title, summary, id, 3) : []

    const result = this.database.prepare(`
      INSERT INTO knowledge (id, topic, title, summary, content, sources, pinned, status, superseded_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        topic = excluded.topic,
        title = excluded.title,
        summary = excluded.summary,
        content = excluded.content,
        sources = excluded.sources,
        pinned = excluded.pinned,
        status = excluded.status,
        superseded_by = excluded.superseded_by,
        version = excluded.version,
        updated_at = excluded.updated_at
      WHERE knowledge.version = ?
      RETURNING version
    `).get(id, topic, title, summary, content, sourcesJson, pinned ? 1 : 0, inferredStatus, finalSupersededBy, Date.now(), expectedVersion)
    if (!result) throw new Error(`Knowledge ${id} changed; read it again`)
    this.recordRevision("knowledge", id, "save")
    const warning = combineWarnings(budgetWarning, contaminationWarning)
    return {
      id,
      version: Number(asRecord(result).version),
      created: current === null,
      ...(warning ? { warning } : {}),
      ...(similarEntries.length ? { similarEntries } : {}),
    }
  }

  removeNote(id: string, expectedVersion: number): { id: string; removed: true; version: number } {
    assertId(id)
    return this.transaction(() => {
      const current = this.getNote(id)
      if (!current) throw new Error(`Knowledge not found: ${id}`)
      checkVersion(id, current, expectedVersion)
      const generation = this.database.prepare("UPDATE sqlite_sequence SET seq = seq + 1 WHERE name = 'knowledge' RETURNING seq").get()
      const version = Number(asRecord(generation).seq)
      if (!Number.isSafeInteger(version) || version <= expectedVersion) throw new Error("Cannot allocate a knowledge removal version")
      this.recordRevision("knowledge", id, "remove", version)
      const result = this.database.prepare("DELETE FROM knowledge WHERE id = ? AND version = ? RETURNING version").get(id, expectedVersion)
      if (!result) throw new Error(`Knowledge ${id} changed; read it again`)
      return { id, removed: true, version }
    })
  }

  healthReport(staleDays: number = MEMORY_LIMITS.defaultStaleDays): HealthReport {
    const staleCutoff = Date.now() - staleDays * 86_400_000
    const oversizedTasks = this.database.prepare(`
      SELECT id, status, length(description) AS chars
      FROM tasks
      WHERE archived_at IS NULL AND length(description) > ?
      ORDER BY chars DESC, id
      LIMIT 5
    `).all(this.budgets.taskHardChars).map((value) => {
      const row = asRecord(value)
      return { id: String(row.id), status: taskStatus(String(row.status)), chars: Number(row.chars), limit: this.budgets.taskHardChars }
    })
    const oversizedTaskCount = Number(asRecord(this.database.prepare(
      "SELECT count(*) AS count FROM tasks WHERE archived_at IS NULL AND length(description) > ?",
    ).get(this.budgets.taskHardChars)).count)

    const oversizedKnowledge = this.database.prepare(`
      SELECT id, topic, length(content) AS chars
      FROM knowledge
      WHERE status = 'active' AND length(content) > ?
      ORDER BY chars DESC, id
      LIMIT 5
    `).all(this.budgets.knowledgeHardChars).map((value) => {
      const row = asRecord(value)
      return { id: String(row.id), topic: String(row.topic), chars: Number(row.chars), limit: this.budgets.knowledgeHardChars }
    })
    const oversizedKnowledgeCount = Number(asRecord(this.database.prepare(
      "SELECT count(*) AS count FROM knowledge WHERE status = 'active' AND length(content) > ?",
    ).get(this.budgets.knowledgeHardChars)).count)

    const now = Date.now()
    const staleActiveTasks = this.database.prepare(`
      SELECT id, status, title, updated_at
      FROM tasks
      WHERE archived_at IS NULL AND status IN ('in-progress', 'review', 'blocked') AND updated_at < ?
      ORDER BY updated_at ASC, id
      LIMIT 5
    `).all(staleCutoff).map((value) => {
      const row = asRecord(value)
      return {
        id: String(row.id),
        status: taskStatus(String(row.status)),
        title: String(row.title),
        idleDays: Math.max(1, Math.floor((now - Number(row.updated_at)) / 86_400_000)),
      }
    })
    const staleActiveTaskCount = Number(asRecord(this.database.prepare(
      "SELECT count(*) AS count FROM tasks WHERE archived_at IS NULL AND status IN ('in-progress', 'review', 'blocked') AND updated_at < ?",
    ).get(staleCutoff)).count)

    const totals = asRecord(this.database.prepare(`
      SELECT
        coalesce((SELECT sum(length(description)) FROM tasks WHERE archived_at IS NULL), 0) AS active_task_chars,
        coalesce((SELECT sum(length(content)) FROM knowledge WHERE status = 'active'), 0) AS knowledge_chars,
        (SELECT count(*) FROM knowledge WHERE pinned = 1 AND status = 'active') AS pinned_count
    `).get())

    return {
      oversizedTasks,
      oversizedKnowledge,
      staleActiveTasks,
      oversizedTaskCount,
      oversizedKnowledgeCount,
      staleActiveTaskCount,
      pinnedKnowledgeCount: Number(totals.pinned_count ?? 0),
      totalActiveTaskChars: Number(totals.active_task_chars ?? 0),
      totalKnowledgeChars: Number(totals.knowledge_chars ?? 0),
    }
  }

  brainBrief(options: { activeLimit?: number; knowledgeLimit?: number; staleDays?: number } = {}): BrainBrief {
    const activeLimit = options.activeLimit ?? 8
    const knowledgeLimit = options.knowledgeLimit ?? 8
    const staleDays = options.staleDays ?? MEMORY_LIMITS.defaultStaleDays
    return this.transaction(() => {
      const taskCounts = this.taskCounts()
      const active = this.listTasks({ limit: activeLimit, offset: 0 })
      const inventory = this.readKnowledgeInventory()
      const pinnedKnowledge = this.listNotes({ pinnedOnly: true, limit: MEMORY_LIMITS.maxPinnedKnowledge, offset: 0 }).items
      const recentKnowledge = this.database.prepare(`
        SELECT id, topic, title, summary, pinned, status, superseded_by, version, updated_at,
          length(content) AS content_length
        FROM knowledge
        WHERE status = 'active' AND pinned = 0
        ORDER BY updated_at DESC, id
        LIMIT ?
      `).all(knowledgeLimit).map(mapNoteListItem)
      const health = this.healthReport(staleDays)
      return {
        taskCounts,
        pinnedKnowledge,
        activeTasks: active.items,
        activeTaskTotal: active.total,
        topics: inventory.topics,
        knowledgeCount: inventory.knowledgeCount,
        supersededCount: inventory.supersededCount,
        recentKnowledge,
        health,
      }
    }, false)
  }

  private recordRevision(entity: MemoryEntity, id: string, operation: RevisionSummary["operation"], version?: number): void {
    const table = entity === "task" ? "tasks" : "knowledge"
    const row = this.database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
    if (!row) throw new Error(`Cannot record missing ${entity}: ${id}`)
    this.database.prepare(`
      INSERT INTO memory_revisions(entity, entity_id, version, operation, snapshot, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(entity, id, version ?? asRecord(row).version, operation, operation === "remove" ? "{}" : JSON.stringify(row), Date.now())
    if (operation === "save") {
      this.database.prepare("DELETE FROM memory_revisions WHERE entity = ? AND entity_id = ? AND operation = 'remove'").run(entity, id)
    }
    this.database.prepare(`
      DELETE FROM memory_revisions WHERE entity = ? AND entity_id = ? AND version NOT IN (
        SELECT version FROM memory_revisions WHERE entity = ? AND entity_id = ? ORDER BY version DESC LIMIT 2
      )
    `).run(entity, id, entity, id)
  }

  listRevisions(entity: MemoryEntity, id: string): RevisionSummary[] {
    return this.database.prepare(`
      SELECT version, operation, recorded_at FROM memory_revisions
      WHERE entity = ? AND entity_id = ? ORDER BY version DESC
    `).all(entity, assertId(id)).map((value) => {
      const row = asRecord(value)
      if (row.operation !== "save" && row.operation !== "remove") throw new Error("Invalid revision operation")
      return { version: Number(row.version), operation: row.operation, recordedAt: Number(row.recorded_at) }
    })
  }

  private revisionSnapshot(entity: MemoryEntity, id: string, version: number): unknown {
    if (!Number.isSafeInteger(version) || version < 1) throw new Error("version must be a positive integer")
    const row = this.database.prepare(`
      SELECT snapshot FROM memory_revisions WHERE entity = ? AND entity_id = ? AND version = ? AND operation = 'save'
    `).get(entity, assertId(id), version)
    if (!row) throw new Error(`Historical version not found: ${entity} ${id} version ${version}`)
    return JSON.parse(String(asRecord(row).snapshot)) as unknown
  }

  getTaskRevision(id: string, version: number): TaskRecord {
    return mapTask(this.revisionSnapshot("task", id, version))
  }

  getNoteRevision(id: string, version: number): NoteRecord {
    return mapNote(this.revisionSnapshot("knowledge", id, version))
  }

  restoreTask(id: string, version: number, expectedVersion: number): SaveResult {
    return this.transaction(() => {
      const snapshot = this.getTaskRevision(id, version)
      return this.writeTask(id, {
        parentId: snapshot.parentId,
        title: snapshot.title,
        summary: snapshot.summary,
        status: snapshot.status,
        description: snapshot.description,
        refs: snapshot.refs,
      }, expectedVersion, true)
    })
  }

  restoreNote(id: string, version: number, expectedVersion: number): SaveResult {
    return this.transaction(() => {
      const current = this.getNote(id)
      if (current) {
        checkVersion(id, current, expectedVersion)
      } else {
        const latest = this.listRevisions("knowledge", id)[0]
        if (latest?.operation !== "remove" || latest.version !== expectedVersion) throw new Error(`Knowledge ${id} changed; read its history again`)
      }
      const snapshot = this.getNoteRevision(id, version)
      return this.writeNote(id, {
        topic: snapshot.topic,
        title: snapshot.title,
        summary: snapshot.summary,
        content: snapshot.content,
        sources: snapshot.sources,
        pinned: snapshot.pinned,
        status: snapshot.status,
        supersededBy: snapshot.supersededBy,
      }, current ? expectedVersion : null, true)
    })
  }

  backup(keep: number = this.budgets.maxBackups): { path: string; bytes: number; pruned: string[] } {
    const created = this.transaction(() => backupDatabase(this.database, this.path ?? ""), false)
    const pruned = this.path ? pruneBackups(this.path, keep) : []
    return { ...created, pruned }
  }
}
