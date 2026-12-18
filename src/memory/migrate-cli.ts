import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { backupStats, pruneBackups } from "./backup"
import { formatTokenBadge, MEMORY_LIMITS } from "./bounds"
import { type MigrationV6Result } from "./migration"
import { migrateProjectMemoryToV6, openProjectMemory } from "./project"
import { TASK_STATUSES } from "./store"
import { formatBoard, formatKnowledgeList, formatOverview } from "./views"

export interface CliMigrationReport {
  projectDirectory: string
  dryRun: boolean
  migration: MigrationV6Result
  prunedBackups: string[]
  metrics: {
    overviewChars: number
    taskListChars: number
    knowledgeListChars: number
    activeTasks: number
    archivedTasks: number
    activeKnowledge: number
    oversizedTasks: number
    oversizedKnowledge: number
    staleActiveTasks: number
  }
}

export function runManualMigration(options: {
  projectDirectory: string
  dryRun?: boolean
  pruneBackupsKeep?: number
}): CliMigrationReport {
  const sourceDir = resolve(options.projectDirectory)
  const sourceDb = join(sourceDir, ".opencode", "memory", "memory.db")
  if (!existsSync(sourceDb)) throw new Error(`No project memory database found at ${sourceDb}`)

  let workDir = sourceDir
  let tempDir: string | null = null
  if (options.dryRun) {
    tempDir = mkdtempSync(join(tmpdir(), "froggy-migrate-dryrun-"))
    workDir = tempDir
    const targetMemDir = join(workDir, ".opencode", "memory")
    mkdirSync(targetMemDir, { recursive: true })
    copyFileSync(sourceDb, join(targetMemDir, "memory.db"))
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${sourceDb}${suffix}`
      if (existsSync(sidecar)) copyFileSync(sidecar, join(targetMemDir, `memory.db${suffix}`))
    }
  }

  try {
    const migration = migrateProjectMemoryToV6(workDir)
    const prunedBackups = !options.dryRun && options.pruneBackupsKeep !== undefined
      ? pruneBackups(join(workDir, ".opencode", "memory", "memory.db"), options.pruneBackupsKeep)
      : []

    const memory = openProjectMemory(workDir, { readonly: true })
    try {
      const brief = memory.store.brainBrief()
      const overview = formatOverview(memory.path, brief, { brief: true, backups: backupStats(memory.path) })
      const activeStatuses = TASK_STATUSES.filter((status) => status !== "done")
      const board = formatBoard(memory.store.listTasks({ statuses: activeStatuses, limit: MEMORY_LIMITS.defaultListLimit }), activeStatuses)
      const knowledge = formatKnowledgeList(memory.store.listNotes({ limit: MEMORY_LIMITS.defaultListLimit }))
      const archivedTasks = brief.taskCounts.reduce((sum, item) => sum + item.archived, 0)
      return {
        projectDirectory: sourceDir,
        dryRun: Boolean(options.dryRun),
        migration,
        prunedBackups,
        metrics: {
          overviewChars: overview.length,
          taskListChars: board.length,
          knowledgeListChars: knowledge.length,
          activeTasks: brief.activeTaskTotal,
          archivedTasks,
          activeKnowledge: brief.knowledgeCount,
          oversizedTasks: brief.health.oversizedTaskCount,
          oversizedKnowledge: brief.health.oversizedKnowledgeCount,
          staleActiveTasks: brief.health.staleActiveTaskCount,
        },
      }
    } finally {
      memory.store.close()
    }
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
}

export function formatMigrationReport(report: CliMigrationReport): string {
  const { migration, metrics } = report
  const lines = [
    `Froggy Brain v6 manual migration${report.dryRun ? " (DRY RUN — source untouched)" : ""}`,
    `Project: ${report.projectDirectory}`,
    `Schema: v${migration.fromVersion} -> v${migration.toVersion} (${migration.migrated ? "migrated" : "already current"})`,
    ...(migration.backupPath ? [`Backup: ${report.dryRun ? "(verified in temp dir)" : migration.backupPath}`] : []),
    `Migrated: ${migration.tasksMigrated} tasks (${migration.tasksArchived} done auto-archived), ${migration.knowledgeMigrated} knowledge, ${migration.revisionsRetained} revisions`,
    ...(report.prunedBackups.length ? [`Pruned backups: ${report.prunedBackups.length}`] : []),
    "",
    "Post-migration L0/L1 sizes:",
    `- memory-overview (Brain Brief): ${metrics.overviewChars} chars (${formatTokenBadge(metrics.overviewChars)})`,
    `- task-board list (default 25):  ${metrics.taskListChars} chars (${formatTokenBadge(metrics.taskListChars)})`,
    `- knowledge list (default 25):   ${metrics.knowledgeListChars} chars (${formatTokenBadge(metrics.knowledgeListChars)})`,
    "",
    "Health snapshot (0-token SQL):",
    `- Active tasks: ${metrics.activeTasks} (archived: ${metrics.archivedTasks}), Active knowledge: ${metrics.activeKnowledge}`,
    `- Oversized tasks (>budget): ${metrics.oversizedTasks}, Oversized knowledge (>budget): ${metrics.oversizedKnowledge}, Stale active tasks (>7d): ${metrics.staleActiveTasks}`,
  ]
  return lines.join("\n")
}
