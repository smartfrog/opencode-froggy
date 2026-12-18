#!/usr/bin/env bun
import { formatMigrationReport, runManualMigration } from "../src/memory/migrate-cli"

function parseArgs(argv: string[]) {
  let dryRun = false
  let pruneBackupsKeep: number | undefined
  let projectDirectory: string | undefined

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true
    } else if (arg.startsWith("--prune-backups=")) {
      const value = Number(arg.slice("--prune-backups=".length))
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error("--prune-backups must be a positive integer")
      }
      pruneBackupsKeep = value
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: bun run scripts/migrate-memory-v6.ts [--dry-run] [--prune-backups=N] <project-dir>")
      process.exit(0)
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`)
    } else if (!projectDirectory) {
      projectDirectory = arg
    } else {
      throw new Error(`Unexpected argument: ${arg}`)
    }
  }

  if (!projectDirectory) {
    throw new Error("Usage: bun run scripts/migrate-memory-v6.ts [--dry-run] [--prune-backups=N] <project-dir>")
  }
  return { projectDirectory, dryRun, pruneBackupsKeep }
}

try {
  const options = parseArgs(process.argv.slice(2))
  const report = runManualMigration(options)
  console.log(formatMigrationReport(report))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
