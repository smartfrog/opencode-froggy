import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { asRecord } from "../record"
import { type MemoryBudgets } from "./bounds"
import { migrateMemoryToV6, type MigrationV6Result } from "./migration"
import { assertSafeDirectory, assertSafeFile } from "./path-safety"
import { MEMORY_SCHEMA_VERSION } from "./reliability-schema"
import { openSqlite, type SqliteDatabase } from "./sqlite"
import { MemoryStore } from "./store"

export interface ProjectMemory {
  path: string
  store: MemoryStore
}

export interface MemorySchemaMismatch {
  path: string
  foundVersion: number
  expectedVersion: number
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

export function openProjectMemory(
  directory: string,
  options: { readonly?: boolean; existing?: boolean; budgets?: MemoryBudgets } = {},
): ProjectMemory {
  const { path, database } = openProjectMemoryDatabase(directory, options)
  try {
    return { path, store: new MemoryStore(database, path, options.readonly || options.existing, options.budgets) }
  } catch (error) {
    database.close()
    throw error
  }
}

export function inspectProjectMemorySchema(directory: string): MemorySchemaMismatch | null {
  if (!directory) return null
  if (!existsSync(join(directory, ".opencode", "memory", "memory.db"))) return null
  const inspection = openProjectMemoryDatabase(directory, { readonly: true, existing: true })
  try {
    const foundVersion = Number(asRecord(inspection.database.prepare("PRAGMA user_version").get()).user_version)
    if (foundVersion === MEMORY_SCHEMA_VERSION) return null
    return { path: inspection.path, foundVersion, expectedVersion: MEMORY_SCHEMA_VERSION }
  } finally {
    inspection.database.close()
  }
}

export function migrateProjectMemoryToV6(directory: string): MigrationV6Result {
  const { path, database } = openProjectMemoryDatabase(directory, { existing: true })
  try {
    return migrateMemoryToV6(database, path)
  } finally {
    database.close()
  }
}
