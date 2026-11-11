import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { type MemoryWriter } from "./consolidation"
import { assertSafeDirectory, assertSafeFile } from "./path-safety"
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
