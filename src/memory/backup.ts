import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { asRecord } from "../record"
import { MEMORY_LIMITS } from "./bounds"
import { openSqlite, type SqliteDatabase } from "./sqlite"

export interface BackupStats {
  count: number
  preMigrationCount: number
  totalBytes: number
}

export function backupDatabase(database: SqliteDatabase, path: string, label = "backup"): { path: string; bytes: number } {
  if (!path) throw new Error("A database path is required to back up memory")
  const target = `${path}.${label}-${randomUUID()}.bak`
  const bytes = database.serialize()
  writeFileSync(target, bytes, { flag: "wx", mode: 0o600, flush: true })
  if (!Buffer.from(bytes).equals(readFileSync(target))) throw new Error(`Memory backup verification failed: ${target}`)
  const copy = openSqlite(target)
  try {
    copy.exec("PRAGMA journal_mode=DELETE")
    if (asRecord(copy.prepare("PRAGMA integrity_check").get()).integrity_check !== "ok") {
      throw new Error(`Memory backup integrity check failed: ${target}`)
    }
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    for (const table of tables) {
      const name = String(asRecord(table).name).replaceAll('"', '""')
      const sql = `SELECT count(*) AS count FROM "${name}"`
      if (asRecord(copy.prepare(sql).get()).count !== asRecord(database.prepare(sql).get()).count) {
        throw new Error(`Memory backup count mismatch for ${name}: ${target}`)
      }
    }
  } finally {
    copy.close()
  }
  return { path: target, bytes: readFileSync(target).length }
}

export function pruneBackups(path: string, keep: number = MEMORY_LIMITS.defaultMaxBackups): string[] {
  if (!path) return []
  if (!Number.isSafeInteger(keep) || keep < 0) throw new Error("keep must be a non-negative integer")
  if (keep === 0) return []
  const directory = dirname(path)
  if (!existsSync(directory)) return []
  const prefix = `${basename(path)}.backup-`
  const entries = readdirSync(directory)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
    .map((name) => {
      const fullPath = join(directory, name)
      return { name, fullPath, mtimeMs: statSync(fullPath).mtimeMs }
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name))

  const removed: string[] = []
  for (const entry of entries.slice(keep)) {
    unlinkSync(entry.fullPath)
    removed.push(entry.fullPath)
  }
  return removed
}

export function backupStats(path: string): BackupStats {
  if (!path) return { count: 0, preMigrationCount: 0, totalBytes: 0 }
  const directory = dirname(path)
  if (!existsSync(directory)) return { count: 0, preMigrationCount: 0, totalBytes: 0 }
  const basePrefix = `${basename(path)}.`
  const manualPrefix = `${basename(path)}.backup-`
  const prePrefix = `${basename(path)}.pre-`
  let count = 0
  let preMigrationCount = 0
  let totalBytes = 0
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(basePrefix) || !name.endsWith(".bak")) continue
    try {
      totalBytes += statSync(join(directory, name)).size
      if (name.startsWith(manualPrefix)) count++
      else if (name.startsWith(prePrefix)) preMigrationCount++
      else count++
    } catch {
      // Ignore files removed concurrently.
    }
  }
  return { count, preMigrationCount, totalBytes }
}
