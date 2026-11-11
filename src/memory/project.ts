import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { asRecord } from "../record"
import { type MemoryWriter } from "./consolidation"
import { initializeMemory } from "./migration"
import { assertSafeDirectory, assertSafeFile } from "./path-safety"
import { MEMORY_SCHEMA_VERSION } from "./reliability-schema"
import { openSqlite, type SqliteDatabase } from "./sqlite"
import { MemoryStore } from "./store"

export interface ProjectMemory {
  path: string
  store: MemoryStore
}

export function openProjectMemoryDatabase(directory: string, options: { readonly?: boolean; existing?: boolean } = {}): { path: string; database: SqliteDatabase } {
  if (!directory) throw new Error("A project directory is required")
  const root = realpathSync(directory)
  const memoryDirectory = join(root, ".opencode", "memory")
  assertSafeDirectory(root, memoryDirectory)
  if (!options.readonly && !options.existing) mkdirSync(memoryDirectory, { recursive: true })
  assertSafeDirectory(root, memoryDirectory)

  const path = join(memoryDirectory, "memory.db")
  assertSafeFile(root, path)
  assertSafeFile(root, `${path}-wal`)
  assertSafeFile(root, `${path}-shm`)
  assertSafeFile(root, `${path}-journal`)
  if ((options.readonly || options.existing) && !existsSync(path)) throw new Error("No project memory database exists")
  const database = openSqlite(path, options.readonly)
  try {
    assertSafeFile(root, path)
    assertSafeFile(root, `${path}-wal`)
    assertSafeFile(root, `${path}-shm`)
    assertSafeFile(root, `${path}-journal`)
    return { path, database }
  } catch (error) {
    database.close()
    throw error
  }
}

export function openProjectMemory(directory: string, options: { readonly?: boolean; existing?: boolean; writer?: MemoryWriter } = {}): ProjectMemory {
  const { path, database } = openProjectMemoryDatabase(directory, options)
  try {
    return { path, store: new MemoryStore(database, path, options.readonly || options.existing, options.writer) }
  } catch (error) {
    database.close()
    throw error
  }
}

export function activateProjectMemory(directory: string): { path: string; backupPath: string } | null {
  if (!directory) throw new Error("A project directory is required")
  if (!existsSync(join(directory, ".opencode", "memory", "memory.db"))) return null
  const inspection = openProjectMemoryDatabase(directory, { readonly: true, existing: true })
  let version: number
  try {
    version = Number(asRecord(inspection.database.prepare("PRAGMA user_version").get()).user_version)
  } finally { inspection.database.close() }
  if (version === MEMORY_SCHEMA_VERSION) return null
  if (version !== 4) throw new Error(`Automatic activation supports only memory schema 4 to 5; found ${version}. No migration was attempted`)
  const { path, database } = openProjectMemoryDatabase(directory, { existing: true })
  try {
    const backupPath = initializeMemory(database, path, false, true)
    return backupPath ? { path, backupPath } : null
  } finally { database.close() }
}
