import { randomUUID } from "node:crypto"
import { asRecord } from "../record"
import { type SqliteDatabase } from "./sqlite"
import { type MemoryEntity } from "./store"

export const CONSOLIDATION_THRESHOLD = 30

export const CONSOLIDATION_SCHEMA = `
  CREATE TABLE memory_mutation_sequence (value INTEGER NOT NULL);
  INSERT INTO memory_mutation_sequence VALUES (0);
  CREATE TABLE memory_dirty (
    entity TEXT NOT NULL CHECK(entity IN ('task', 'knowledge')), id TEXT NOT NULL,
    generation INTEGER NOT NULL, version INTEGER NOT NULL, mutations INTEGER NOT NULL,
    PRIMARY KEY(entity, id)
  );
  CREATE TABLE memory_consolidation_passes (
    token TEXT PRIMARY KEY, session_id TEXT UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'cancelled')),
    started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT
  );
  CREATE UNIQUE INDEX memory_one_consolidation ON memory_consolidation_passes(status) WHERE status = 'active';
  CREATE TABLE memory_consolidation_items (
    token TEXT NOT NULL REFERENCES memory_consolidation_passes(token),
    entity TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
    version INTEGER NOT NULL, mutations INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(token, entity, id)
  );
  PRAGMA user_version=5;
`

export interface MemoryWriter {
  sessionID?: string
  consolidationToken?: string
}

export interface ConsolidationItem {
  entity: MemoryEntity
  id: string
  generation: number
  version: number
  mutations: number
}

export interface ConsolidationPass {
  token: string
  sessionID: string | null
  error: string | null
}

function item(value: unknown): ConsolidationItem {
  const row = asRecord(value)
  if (row.entity !== "task" && row.entity !== "knowledge") throw new Error("Invalid consolidation entity")
  return { entity: row.entity, id: String(row.id), generation: Number(row.generation), version: Number(row.version), mutations: Number(row.mutations) }
}

export class MemoryConsolidation {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly transaction: <T>(operation: () => T) => T,
    private readonly currentVersion: (entity: MemoryEntity, id: string) => number | null,
  ) {}

  status() {
    const row = asRecord(this.database.prepare(`
      SELECT coalesce((SELECT sum(mutations) FROM memory_dirty), 0) AS pending,
        (SELECT token FROM memory_consolidation_passes WHERE status = 'active') AS token,
        (SELECT session_id FROM memory_consolidation_passes WHERE status = 'active') AS session,
        (SELECT error FROM memory_consolidation_passes WHERE status = 'active') AS error
    `).get())
    const pendingMutations = Number(row.pending)
    const active: ConsolidationPass | null = row.token == null ? null : {
      token: String(row.token), sessionID: row.session == null ? null : String(row.session), error: row.error == null ? null : String(row.error),
    }
    return { threshold: CONSOLIDATION_THRESHOLD, pendingMutations, due: pendingMutations >= CONSOLIDATION_THRESHOLD, active }
  }

  isConsolidationSession(sessionID: string): boolean {
    return this.database.prepare("SELECT 1 FROM memory_consolidation_passes WHERE session_id = ?").get(sessionID) != null
  }

  recentPasses() {
    return this.database.prepare(`
      SELECT token, session_id AS sessionID, status, started_at AS startedAt, finished_at AS finishedAt, error
      FROM memory_consolidation_passes ORDER BY started_at DESC, token LIMIT 5
    `).all().map(asRecord)
  }

  fail(token: string, error: string): void {
    this.transaction(() => {
      this.requirePass(token)
      this.database.prepare("UPDATE memory_consolidation_passes SET error = ? WHERE token = ?").run(error, token)
    })
  }

  private requirePass(token: string, sessionID?: string): void {
    const pass = asRecord(this.database.prepare("SELECT * FROM memory_consolidation_passes WHERE token = ?").get(token))
    if (pass.status !== "active") throw new Error("Consolidation pass is not active")
    if (sessionID !== undefined && pass.session_id !== sessionID) throw new Error("Consolidation pass belongs to another session")
  }

  items(token: string): ConsolidationItem[] {
    this.requirePass(token)
    return this.database.prepare("SELECT * FROM memory_consolidation_items WHERE token = ? AND acknowledged = 0 ORDER BY entity, id").all(token).map(item)
  }

  itemsPage(token: string, cursor?: string) {
    this.requirePass(token)
    const [previousToken, entity, id, extra] = cursor?.split(":") ?? [token, "", ""]
    if (cursor !== undefined && (previousToken !== token || !["task", "knowledge"].includes(entity ?? "") || !id || extra !== undefined)) {
      throw new Error("Invalid or stale consolidation cursor; restart enumeration")
    }
    const rows = this.database.prepare(`
      SELECT * FROM memory_consolidation_items WHERE token = ? AND acknowledged = 0
        AND (entity > ? OR (entity = ? AND id > ?)) ORDER BY entity, id LIMIT 26
    `).all(token, entity, entity, id).map(item)
    const items = rows.slice(0, 25)
    const last = items.at(-1)
    return { items, nextCursor: rows.length > 25 && last ? `${token}:${last.entity}:${last.id}` : null }
  }

  reserve(): { token: string; items: ConsolidationItem[] } | null {
    return this.transaction(() => {
      const status = this.status()
      if (!status.due || status.active) return null
      const token = randomUUID()
      this.database.prepare("INSERT INTO memory_consolidation_passes(token, status, started_at) VALUES (?, 'active', ?)").run(token, Date.now())
      for (const value of this.database.prepare("SELECT * FROM memory_dirty").all()) {
        const dirty = item(value)
        this.includeRecord(token, dirty.entity, dirty.id)
      }
      return { token, items: this.items(token) }
    })
  }

  attach(token: string, sessionID: string): void {
    if (!sessionID) throw new Error("A consolidation session is required")
    this.transaction(() => {
      this.requirePass(token)
      const result = this.database.prepare("UPDATE memory_consolidation_passes SET session_id = ? WHERE token = ? AND session_id IS NULL").run(sessionID, token)
      if (Number(result.changes) !== 1) throw new Error("Consolidation session is already bound")
    })
  }

  include(token: string, sessionID: string, entity: MemoryEntity, id: string): void {
    this.transaction(() => {
      this.requirePass(token, sessionID)
      if (this.database.prepare("SELECT 1 FROM memory_consolidation_items WHERE token = ? AND entity = ? AND id = ?").get(token, entity, id)) {
        throw new Error("Record is already in this consolidation; its snapshot cannot be refreshed")
      }
      this.includeRecord(token, entity, id)
    })
  }

  private includeRecord(token: string, entity: MemoryEntity, id: string): void {
    const version = this.currentVersion(entity, id)
    if (version === null) throw new Error(`Cannot consolidate missing ${entity}: ${id}`)
    const dirty = asRecord(this.database.prepare("SELECT * FROM memory_dirty WHERE entity = ? AND id = ?").get(entity, id))
    this.database.prepare("INSERT INTO memory_consolidation_items(token, entity, id, generation, version, mutations) VALUES (?, ?, ?, ?, ?, ?)")
      .run(token, entity, id, Number(dirty.generation ?? 0), version, Number(dirty.mutations ?? 0))
  }

  authorizeWrite(entity: MemoryEntity, id: string, expected: number | null, writer: MemoryWriter): void {
    const pass = asRecord(this.database.prepare("SELECT * FROM memory_consolidation_passes WHERE session_id = ?").get(writer.sessionID ?? ""))
    if (!pass.token) {
      if (writer.consolidationToken) throw new Error("Invalid consolidation token or session")
      return
    }
    this.requirePass(String(pass.token), writer.sessionID)
    if (writer.consolidationToken !== pass.token) throw new Error("The bound session must supply its consolidation token")
    const selected = asRecord(this.database.prepare("SELECT * FROM memory_consolidation_items WHERE token = ? AND entity = ? AND id = ?").get(pass.token, entity, id))
    if (selected.version === undefined || selected.acknowledged) throw new Error("Record is outside the pending consolidation scope")
    if (expected !== Number(selected.version) || !this.sameGeneration(entity, id, Number(selected.generation))) {
      throw new Error(`Record ${id} changed during consolidation; defer it to a later pass`)
    }
  }

  private sameGeneration(entity: MemoryEntity, id: string, generation: number): boolean {
    const dirty = asRecord(this.database.prepare("SELECT generation FROM memory_dirty WHERE entity = ? AND id = ?").get(entity, id))
    return Number(dirty.generation ?? 0) === generation
  }

  recordMutation(entity: MemoryEntity, id: string, version: number, writer: MemoryWriter, useful: boolean): void {
    if (writer.consolidationToken) {
      this.database.prepare("UPDATE memory_consolidation_items SET version = ? WHERE token = ? AND entity = ? AND id = ?")
        .run(version, writer.consolidationToken, entity, id)
      return
    }
    if (!useful) {
      this.database.prepare("UPDATE memory_dirty SET version = ? WHERE entity = ? AND id = ?").run(version, entity, id)
      return
    }
    const sequence = asRecord(this.database.prepare("UPDATE memory_mutation_sequence SET value = value + 1 RETURNING value").get())
    if (!Number.isSafeInteger(sequence.value)) throw new Error("Memory mutation sequence exhausted")
    this.database.prepare(`
      INSERT INTO memory_dirty(entity, id, generation, version, mutations) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(entity, id) DO UPDATE SET generation = excluded.generation, version = excluded.version, mutations = mutations + 1
    `).run(entity, id, sequence.value, version)
  }

  ack(token: string, sessionID: string, entity: MemoryEntity, id: string, version: number): void {
    this.transaction(() => {
      this.requirePass(token, sessionID)
      const selected = asRecord(this.database.prepare("SELECT * FROM memory_consolidation_items WHERE token = ? AND entity = ? AND id = ?").get(token, entity, id))
      if (selected.version !== version || this.currentVersion(entity, id) !== version || !this.sameGeneration(entity, id, Number(selected.generation))) {
        throw new Error(`Record ${id} changed during consolidation; cannot acknowledge it`)
      }
      if (selected.acknowledged) return
      this.database.prepare("DELETE FROM memory_dirty WHERE entity = ? AND id = ? AND generation = ?").run(entity, id, selected.generation)
      this.database.prepare("UPDATE memory_consolidation_items SET acknowledged = 1 WHERE token = ? AND entity = ? AND id = ?").run(token, entity, id)
    })
  }

  finish(token: string, sessionID: string): void {
    this.transaction(() => {
      this.requirePass(token, sessionID)
      this.closePass(token, "completed")
    })
  }

  cancel(token: string): void {
    this.transaction(() => {
      this.requirePass(token)
      this.closePass(token, "cancelled")
    })
  }

  private closePass(token: string, status: "completed" | "cancelled"): void {
    this.database.prepare("UPDATE memory_consolidation_passes SET status = ?, finished_at = ? WHERE token = ?").run(status, Date.now(), token)
    this.database.prepare("DELETE FROM memory_consolidation_items WHERE token = ?").run(token)
  }
}
