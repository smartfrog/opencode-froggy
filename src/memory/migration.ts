import { dirname } from "node:path"
import { asRecord } from "../record"
import { backupDatabase } from "./backup"
import { deriveSummary, MEMORY_LIMITS } from "./bounds"
import { BRAIN_SCHEMA, MEMORY_SCHEMA_VERSION } from "./reliability-schema"
import { type SqliteDatabase } from "./sqlite"

export interface MigrationV6Result {
  migrated: boolean
  fromVersion: number
  toVersion: number
  backupPath: string | null
  tasksMigrated: number
  tasksArchived: number
  knowledgeMigrated: number
  revisionsRetained: number
}

function projectDirectoryFromDbPath(path?: string): string | null {
  if (!path) return null
  return dirname(dirname(dirname(path)))
}

export function manualMigrationMessage(foundVersion: number, path?: string): string {
  const projectDir = projectDirectoryFromDbPath(path)
  const target = projectDir ? ` "${projectDir}"` : " <project-dir>"
  if (foundVersion > MEMORY_SCHEMA_VERSION) {
    return `Unsupported future memory schema (${foundVersion}); expected current memory schema (${MEMORY_SCHEMA_VERSION}).`
  }
  return `Operation requires the current memory schema (${MEMORY_SCHEMA_VERSION}); found ${foundVersion}. Automatic migration is disabled; run manual migration: bun run scripts/migrate-memory-v6.ts${target}`
}

function section(title: string, value: unknown): string {
  if (value == null || value === "") return ""
  if (typeof value !== "string") throw new Error(`Invalid legacy ${title}`)
  return `## ${title}\n\n${value}`
}

function references(title: string, value: unknown): string {
  if (typeof value !== "string") throw new Error(`Invalid legacy ${title}`)
  const items: unknown = JSON.parse(value)
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) throw new Error(`Invalid legacy ${title}`)
  return items.length ? section(title, items.map((item) => `- ${item}`).join("\n")) : ""
}

function parseLegacyStringList(value: unknown, field: string): string[] {
  if (value == null || value === "") return []
  if (typeof value !== "string") throw new Error(`Invalid legacy ${field}`)
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) throw new Error(`Invalid legacy ${field}`)
  return parsed.map((item) => item.trim()).filter(Boolean)
}

function boundedLabel(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid legacy label")
  return Array.from(value.trim()).slice(0, maximum).join("")
}

function originalLabel(title: string, value: unknown, maximum: number): string {
  return typeof value === "string" && Array.from(value).length > maximum ? section(title, value) : ""
}

function tableNames(database: SqliteDatabase): Set<string> {
  const rows = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return new Set(rows.map((row) => String(asRecord(row).name)))
}

export function initializeMemory(database: SqliteDatabase, path?: string, readonly = false): void {
  const version = Number(asRecord(database.prepare("PRAGMA user_version").get()).user_version)
  if (readonly) {
    if (version !== MEMORY_SCHEMA_VERSION) throw new Error(manualMigrationMessage(version, path))
    return
  }
  database.exec("BEGIN IMMEDIATE")
  try {
    const lockedVersion = Number(asRecord(database.prepare("PRAGMA user_version").get()).user_version)
    const columns = database.prepare("PRAGMA table_info(tasks)").all().map((row) => String(asRecord(row).name))
    if (columns.length === 0 && lockedVersion === 0) {
      database.exec(BRAIN_SCHEMA)
      database.exec("COMMIT")
      return
    }
    if (lockedVersion === MEMORY_SCHEMA_VERSION && columns.includes("summary") && columns.includes("refs")) {
      database.exec("COMMIT")
      return
    }
    throw new Error(manualMigrationMessage(lockedVersion, path))
  } catch (error) {
    database.exec("ROLLBACK")
    throw error
  }
}

interface MigratedTask {
  id: string
  title: string
  summary: string
  status: string
  description: string
  refs: string
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

interface MigratedKnowledge {
  version: number | null
  id: string
  topic: string
  title: string
  summary: string
  content: string
  sources: string
  pinned: number
  status: "active" | "superseded"
  supersededBy: string | null
  updatedAt: number
}

interface MigratedRevision {
  entity: "task" | "knowledge"
  entityId: string
  version: number
  operation: "save" | "remove"
  snapshot: string
  recordedAt: number
}

function pruneRevisions(revisions: MigratedRevision[]): MigratedRevision[] {
  const grouped = new Map<string, MigratedRevision[]>()
  for (const revision of revisions) {
    const key = `${revision.entity}:${revision.entityId}`
    const list = grouped.get(key) ?? []
    list.push(revision)
    grouped.set(key, list)
  }
  const kept: MigratedRevision[] = []
  for (const list of grouped.values()) {
    list.sort((left, right) => right.version - left.version)
    const maxVersion = list[0]?.version ?? 0
    const filtered = list.filter((entry) => entry.operation !== "remove" || entry.version === maxVersion)
    for (const entry of filtered.slice(0, 2)) {
      kept.push({
        ...entry,
        snapshot: entry.operation === "remove" ? "{}" : entry.snapshot,
      })
    }
  }
  return kept
}

export function migrateMemoryToV6(database: SqliteDatabase, path: string): MigrationV6Result {
  if (!path) throw new Error("A database path is required for manual migration")
  database.exec("BEGIN IMMEDIATE")
  try {
    const version = Number(asRecord(database.prepare("PRAGMA user_version").get()).user_version)
    const tables = tableNames(database)
    const columns = database.prepare("PRAGMA table_info(tasks)").all().map((row) => String(asRecord(row).name))

    if (version === MEMORY_SCHEMA_VERSION && columns.includes("summary") && columns.includes("refs")) {
      database.exec("COMMIT")
      return {
        migrated: false,
        fromVersion: version,
        toVersion: MEMORY_SCHEMA_VERSION,
        backupPath: null,
        tasksMigrated: 0,
        tasksArchived: 0,
        knowledgeMigrated: 0,
        revisionsRetained: 0,
      }
    }
    if (version > MEMORY_SCHEMA_VERSION) {
      throw new Error(manualMigrationMessage(version, path))
    }
    if (!tables.has("tasks")) {
      throw new Error("Unrecognized memory schema (missing tasks table); no changes were made")
    }

    const isLegacyV1 = columns.includes("objective")
    if (!isLegacyV1 && (![2, 3, 4, 5].includes(version) || !columns.includes("description"))) {
      throw new Error(`Unrecognized memory schema (version ${version}); no changes were made`)
    }

    const backupPath = backupDatabase(database, path, "pre-brain").path

    const migratedTasks: MigratedTask[] = []
    const migratedKnowledge: MigratedKnowledge[] = []
    let migratedRevisions: MigratedRevision[] = []
    let knowledgeSequence = 0

    if (isLegacyV1) {
      const legacyTasks = database.prepare("SELECT * FROM tasks ORDER BY id").all().map(asRecord)
      for (const row of legacyTasks) {
        const wasArchived = row.status === "archived"
        const status = wasArchived ? "done" : String(row.status)
        const evidencePaths = parseLegacyStringList(row.evidence, "evidence").slice(0, MEMORY_LIMITS.maxEvidencePaths)
        const description = [
          originalLabel("Original title", row.title, MEMORY_LIMITS.title),
          section("Objective", row.objective),
          section("Acceptance", row.acceptance),
          section("Current state", row.current_state),
          section("Next action", row.next_action),
          section("Blockers", row.blockers),
          references("Knowledge", row.knowledge_refs),
          references("Evidence", row.evidence),
          references("Assignments", row.assignments),
          wasArchived ? section("Migration", "Previously archived; mapped to done.") : "",
        ].filter(Boolean).join("\n\n")
        const title = boundedLabel(row.title, MEMORY_LIMITS.title)
        const updatedAt = Number(row.updated_at) || Date.now()
        migratedTasks.push({
          id: String(row.id),
          title,
          summary: deriveSummary(title, String(row.current_state || row.objective || description)),
          status,
          description,
          refs: JSON.stringify(evidencePaths.length ? { evidencePaths } : {}),
          version: 1,
          createdAt: updatedAt,
          updatedAt,
          archivedAt: status === "done" ? updatedAt : null,
        })
      }
      if (tables.has("notes")) {
        const legacyNotes = database.prepare("SELECT * FROM notes ORDER BY id").all().map(asRecord)
        for (const row of legacyNotes) {
          const sources = parseLegacyStringList(row.sources, "sources").slice(0, MEMORY_LIMITS.maxSources)
          const content = [
            String(row.content ?? ""),
            originalLabel("Original title", row.title, MEMORY_LIMITS.title),
            originalLabel("Original topic", row.topic, MEMORY_LIMITS.topic),
          ].filter(Boolean).join("\n\n")
          const title = boundedLabel(row.title, MEMORY_LIMITS.title)
          const noteStatus = row.status === "superseded" ? "superseded" : "active"
          migratedKnowledge.push({
            version: null,
            id: String(row.id),
            topic: boundedLabel(row.topic, MEMORY_LIMITS.topic),
            title,
            summary: deriveSummary(title, content),
            content,
            sources: JSON.stringify(sources),
            pinned: 0,
            status: noteStatus,
            supersededBy: typeof row.superseded_by === "string" && row.superseded_by.trim() ? row.superseded_by.trim() : null,
            updatedAt: Number(row.updated_at) || Date.now(),
          })
        }
      }
    } else {
      const existingTasks = database.prepare("SELECT * FROM tasks ORDER BY id").all().map(asRecord)
      for (const row of existingTasks) {
        const title = String(row.title)
        const description = String(row.description ?? "")
        const status = String(row.status)
        const updatedAt = Number(row.updated_at)
        migratedTasks.push({
          id: String(row.id),
          title,
          summary: deriveSummary(title, description),
          status,
          description,
          refs: "{}",
          version: Number(row.version),
          createdAt: Number(row.created_at),
          updatedAt,
          archivedAt: status === "done" ? updatedAt : null,
        })
      }

      const existingKnowledge = database.prepare("SELECT * FROM knowledge ORDER BY version ASC").all().map(asRecord)
      for (const row of existingKnowledge) {
        const title = String(row.title)
        const content = String(row.content)
        const noteVersion = Number(row.version)
        if (noteVersion > knowledgeSequence) knowledgeSequence = noteVersion
        migratedKnowledge.push({
          version: noteVersion,
          id: String(row.id),
          topic: String(row.topic),
          title,
          summary: deriveSummary(title, content),
          content,
          sources: "[]",
          pinned: 0,
          status: "active",
          supersededBy: null,
          updatedAt: Number(row.updated_at),
        })
      }

      if (tables.has("sqlite_sequence")) {
        const seqRow = database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'knowledge'").get()
        if (seqRow != null) {
          const existingSeq = Number(asRecord(seqRow).seq)
          if (existingSeq > knowledgeSequence) knowledgeSequence = existingSeq
        }
      }

      if (tables.has("memory_revisions")) {
        const rawRevisions = database.prepare("SELECT * FROM memory_revisions").all().map(asRecord)
        migratedRevisions = pruneRevisions(rawRevisions.map((row) => ({
          entity: row.entity === "task" ? "task" : "knowledge",
          entityId: String(row.entity_id),
          version: Number(row.version),
          operation: row.operation === "remove" ? "remove" : "save",
          snapshot: String(row.snapshot),
          recordedAt: Number(row.recorded_at),
        })))
      }
    }

    const dropTriggers = [
      "tasks_search_insert",
      "tasks_search_delete",
      "tasks_search_update",
      "task_events_search_insert",
      "task_events_search_delete",
      "knowledge_search_insert",
      "knowledge_search_delete",
      "knowledge_search_update",
    ]
    for (const trigger of dropTriggers) {
      database.exec(`DROP TRIGGER IF EXISTS "${trigger}";`)
    }
    const dropTargets = [
      "memory_consolidation_items",
      "memory_consolidation_passes",
      "memory_dirty",
      "memory_mutation_sequence",
      "task_events_search",
      "tasks_search",
      "knowledge_search",
      "task_events",
      "memory_revisions",
      "history",
      "notes",
      "knowledge",
      "tasks",
    ]
    for (const target of dropTargets) {
      database.exec(`DROP TABLE IF EXISTS "${target}";`)
    }
    database.exec(BRAIN_SCHEMA)

    const insertTask = database.prepare(`
      INSERT INTO tasks (id, parent_id, title, summary, status, description, refs, version, created_at, updated_at, archived_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let tasksArchived = 0
    for (const task of migratedTasks) {
      if (task.archivedAt !== null) tasksArchived++
      insertTask.run(
        task.id, task.title, task.summary, task.status, task.description,
        task.refs, task.version, task.createdAt, task.updatedAt, task.archivedAt,
      )
    }

    const insertKnowledgeWithVersion = database.prepare(`
      INSERT INTO knowledge (version, id, topic, title, summary, content, sources, pinned, status, superseded_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertKnowledgeAuto = database.prepare(`
      INSERT INTO knowledge (id, topic, title, summary, content, sources, pinned, status, superseded_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const note of migratedKnowledge) {
      if (note.version !== null) {
        insertKnowledgeWithVersion.run(
          note.version, note.id, note.topic, note.title, note.summary, note.content,
          note.sources, note.pinned, note.status, note.supersededBy, note.updatedAt,
        )
      } else {
        insertKnowledgeAuto.run(
          note.id, note.topic, note.title, note.summary, note.content,
          note.sources, note.pinned, note.status, note.supersededBy, note.updatedAt,
        )
      }
    }

    if (knowledgeSequence > 0) {
      const seqExists = database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'knowledge'").get()
      if (seqExists != null) {
        database.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'knowledge'").run(knowledgeSequence)
      } else {
        database.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('knowledge', ?)").run(knowledgeSequence)
      }
    }

    if (migratedRevisions.length === 0) {
      database.exec(`
        INSERT INTO memory_revisions (entity, entity_id, version, operation, snapshot, recorded_at)
          SELECT 'task', id, version, 'save', json_object(
            'id', id, 'parent_id', parent_id, 'title', title, 'summary', summary, 'status', status,
            'description', description, 'refs', refs, 'version', version,
            'created_at', created_at, 'updated_at', updated_at, 'archived_at', archived_at
          ), updated_at FROM tasks;
        INSERT INTO memory_revisions (entity, entity_id, version, operation, snapshot, recorded_at)
          SELECT 'knowledge', id, version, 'save', json_object(
            'id', id, 'topic', topic, 'title', title, 'summary', summary, 'content', content,
            'sources', sources, 'pinned', pinned, 'status', status, 'superseded_by', superseded_by,
            'version', version, 'updated_at', updated_at
          ), updated_at FROM knowledge;
      `)
    } else {
      const insertRevision = database.prepare(`
        INSERT INTO memory_revisions (entity, entity_id, version, operation, snapshot, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      for (const revision of migratedRevisions) {
        insertRevision.run(revision.entity, revision.entityId, revision.version, revision.operation, revision.snapshot, revision.recordedAt)
      }
    }

    database.exec("INSERT INTO tasks_search(tasks_search) VALUES ('rebuild');")
    database.exec("INSERT INTO knowledge_search(knowledge_search) VALUES ('rebuild');")

    const taskCount = Number(asRecord(database.prepare("SELECT count(*) AS count FROM tasks").get()).count)
    const knowledgeCount = Number(asRecord(database.prepare("SELECT count(*) AS count FROM knowledge").get()).count)
    const revisionsRetained = Number(asRecord(database.prepare("SELECT count(*) AS count FROM memory_revisions").get()).count)
    if (taskCount !== migratedTasks.length || knowledgeCount !== migratedKnowledge.length) {
      throw new Error("Memory v6 migration count verification failed")
    }
    if (asRecord(database.prepare("PRAGMA integrity_check").get()).integrity_check !== "ok") {
      throw new Error("Memory v6 migration integrity verification failed; transaction rolled back")
    }

    database.exec("COMMIT")
    return {
      migrated: true,
      fromVersion: version,
      toVersion: MEMORY_SCHEMA_VERSION,
      backupPath,
      tasksMigrated: taskCount,
      tasksArchived,
      knowledgeMigrated: knowledgeCount,
      revisionsRetained,
    }
  } catch (error) {
    database.exec("ROLLBACK")
    throw error
  }
}
