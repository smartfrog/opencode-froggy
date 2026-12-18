import { type BackupStats } from "./backup"
import { formatTokenBadge } from "./bounds"
import { formatRecordContent, type ContentRead } from "./content-read"
import {
  type BrainBrief,
  type NoteListItem,
  type NoteRecord,
  type PaginatedResult,
  type RevisionSummary,
  type TaskChildSummary,
  type TaskEventRecord,
  type TaskListItem,
  type TaskRecord,
  type TaskRefs,
  type TaskStatus,
} from "./store"
import { literalGrep } from "./targeted-text"

function text(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim()
}

function clip(value: string, maxChars: number): string {
  const clean = text(value)
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`
}

function compactTitleSummary(title: string, summary: string, maxTotal: number): string {
  const cleanTitle = text(title)
  const cleanSummary = text(summary)
  if (!cleanSummary) return clip(cleanTitle, maxTotal)
  const titleLen = Array.from(cleanTitle).length
  if (titleLen >= maxTotal - 20) return clip(cleanTitle, maxTotal)
  const remaining = maxTotal - titleLen - 3
  return `${cleanTitle} — ${clip(cleanSummary, remaining)}`
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`
  return `${bytes} B`
}

function formatPaginationFooter(noun: string, page: { offset: number; items: unknown[]; total: number; nextOffset: number | null }): string {
  if (page.total === 0) return `Showing 0 ${noun}.`
  const start = page.offset + 1
  const end = page.offset + page.items.length
  const next = page.nextOffset !== null ? ` (nextOffset: ${page.nextOffset})` : ""
  return `Showing ${start}–${end} of ${page.total} ${noun}${next}.`
}

function formatRefsLines(refs: TaskRefs): string[] {
  const inline: string[] = []
  if (refs.branch) inline.push(`branch=\`${refs.branch}\``)
  if (refs.baseSha) inline.push(`sha=\`${refs.baseSha}\``)
  if (refs.sessionID) inline.push(`session=\`${refs.sessionID}\``)
  if (refs.workspace) inline.push(`workspace=\`${refs.workspace}\``)
  const lines: string[] = []
  if (inline.length) lines.push(`Refs: ${inline.join(" · ")}`)
  if (refs.evidencePaths?.length) lines.push(`Evidence: ${refs.evidencePaths.map((path) => `\`${path}\``).join(", ")}`)
  return lines
}

function formatEventLine(event: TaskEventRecord): string {
  const meta: string[] = []
  if (event.sha) meta.push(`sha:${event.sha}`)
  if (event.sessionId) meta.push(`ses:${event.sessionId}`)
  if (event.evidencePath) meta.push(event.evidencePath)
  const suffix = meta.length ? ` (${meta.join(" · ")})` : ""
  return `- #${event.id} [${event.kind}] ${text(event.summary)}${suffix}`
}

export function formatRecordGrep(record: { id: string; title: string; version: number }, content: string, grep: { pattern: string; context: number }): string {
  const result = literalGrep(content, grep.pattern, grep.context)
  return [
    `**${record.id}** — ${text(record.title)}`, "", `Version: ${record.version}`,
    result.matches ? `Matching lines: ${result.matches} (complete)` : "No matches (complete)",
    ...(result.matches ? ["", result.windows.join("\n--\n")] : []),
  ].join("\n")
}

export function formatBoard(page: PaginatedResult<TaskListItem>, statuses: readonly TaskStatus[]): string {
  const lines: string[] = []
  for (const status of statuses) {
    const items = page.items.filter((task) => task.status === status)
    if (statuses.length > 1 && items.length === 0) continue
    lines.push(`### ${status} (${items.length})`)
    if (items.length === 0) {
      lines.push("_(none)_")
    } else {
      for (const item of items) {
        const badges = [formatTokenBadge(item.descriptionLength)]
        if (item.eventCount > 0) badges.push(`${item.eventCount} ev`)
        if (item.childCount > 0) badges.push(`${item.childCount} sub`)
        lines.push(`- **${item.id}** (${badges.join(", ")}) ${compactTitleSummary(item.title, item.summary, 160)}`)
      }
    }
    lines.push("")
  }
  if (lines.length === 0) lines.push("_(no matching tasks)_", "")
  lines.push(formatPaginationFooter("tasks", page))
  return lines.join("\n")
}

export function formatTaskSearch(page: PaginatedResult<TaskListItem>): string {
  const lines = [
    "| ID | Status | Size | Title | Match |",
    "|---|---|---|---|---|",
    ...(page.items.length
      ? page.items.map((item) => `| ${item.id} | ${item.status} | ${formatTokenBadge(item.descriptionLength)} | ${text(item.title)} | ${text(item.excerpt || item.summary)} |`)
      : ["| (none) | — | — | — | — |"]),
    "",
    formatPaginationFooter("matching tasks", page),
  ]
  return lines.join("\n")
}

export function formatTaskDetails(
  task: TaskRecord,
  read: ContentRead = {},
  context?: { eventCount: number; recentEvents: TaskEventRecord[]; children: TaskChildSummary[] },
): string {
  const header = [
    `**${task.id}** — ${text(task.title)}`,
    "",
    `Status: ${task.status}${task.archivedAt !== null ? " (archived)" : ""}`,
    `Version: ${task.version}`,
    ...(task.parentId ? [`Parent: ${task.parentId}`] : []),
    ...(task.summary ? [`Summary: ${text(task.summary)}`] : []),
    ...formatRefsLines(task.refs),
    "",
    formatRecordContent(task.description, task.version, read) || "_(no description)_",
  ]
  if (read.offset !== undefined || read.limit !== undefined || !context) {
    return header.join("\n")
  }
  if (context.children.length > 0) {
    header.push("", `### Sub-tasks (${context.children.length})`)
    for (const child of context.children) {
      header.push(`- **${child.id}** [${child.status}] ${text(child.title)}`)
    }
  }
  if (context.eventCount > 0) {
    header.push("", `### Recent events (${context.recentEvents.length} of ${context.eventCount}; use action="events" for more)`)
    for (const event of context.recentEvents) header.push(formatEventLine(event))
  }
  return header.join("\n")
}

export function formatTaskEvents(taskId: string, page: PaginatedResult<TaskEventRecord>): string {
  const lines = [
    `Events: **${taskId}**`,
    "",
    ...(page.items.length ? page.items.map(formatEventLine) : ["_(no events)_"]),
    "",
    formatPaginationFooter("events", page),
  ]
  return lines.join("\n")
}

export function formatKnowledgeTopics(topics: { topic: string; count: number }[], knowledgeCount: number, supersededCount = 0): string {
  const lines = [
    "| Topic | Entries |",
    "|---|---:|",
    ...(topics.length ? topics.map(({ topic, count }) => `| ${text(topic)} | ${count} |`) : ["| (none) | 0 |"]),
    `| **Total** | **${knowledgeCount}** |`,
  ]
  if (supersededCount > 0) lines.push("", `Superseded entries: ${supersededCount} (use includeSuperseded=true to inspect).`)
  return lines.join("\n")
}

export function formatKnowledgeList(page: PaginatedResult<NoteListItem>): string {
  const lines = [
    "| ID | Topic | Size | Title & Summary |",
    "|---|---|---|---|",
    ...(page.items.length
      ? page.items.map((note) => {
          const flags = [note.pinned ? "[pinned]" : "", note.status === "superseded" ? "[superseded]" : ""].filter(Boolean).join(" ")
          const label = `${flags ? `${flags} ` : ""}${compactTitleSummary(note.title, note.summary, 150)}`
          return `| ${note.id} | ${text(note.topic)} | ${formatTokenBadge(note.contentLength)} | ${label} |`
        })
      : ["| (none) | — | — | — |"]),
    "",
    formatPaginationFooter("knowledge entries", page),
  ]
  return lines.join("\n")
}

export function formatKnowledgeSearch(page: PaginatedResult<NoteListItem>): string {
  const lines = [
    "| ID | Topic | Size | Title | Match |",
    "|---|---|---|---|---|",
    ...(page.items.length
      ? page.items.map((note) => `| ${note.id} | ${text(note.topic)} | ${formatTokenBadge(note.contentLength)} | ${text(note.title)} | ${text(note.excerpt || note.summary)} |`)
      : ["| (none) | — | — | — | — |"]),
    "",
    formatPaginationFooter("matching knowledge entries", page),
  ]
  return lines.join("\n")
}

export function formatKnowledgeNote(note: NoteRecord, read: ContentRead = {}): string {
  const meta = [
    `**${note.id}** — ${text(note.title)}`,
    "",
    `Topic: ${note.topic}`,
    `Version: ${note.version}`,
    `Status: ${note.status}${note.pinned ? " · pinned" : ""}${note.supersededBy ? ` · supersededBy: ${note.supersededBy}` : ""}`,
    ...(note.summary ? [`Summary: ${text(note.summary)}`] : []),
    ...(note.sources.length ? [`Sources: ${note.sources.map((src) => `\`${src}\``).join(", ")}`] : []),
    "",
    formatRecordContent(note.content, note.version, read),
  ]
  return meta.join("\n")
}

export function formatOverview(path: string, brief: BrainBrief, options: { brief?: boolean; backups?: BackupStats } = {}): string {
  const includeBrief = options.brief ?? true
  const totalTasks = brief.taskCounts.reduce((sum, item) => sum + item.count, 0)
  const lines = [
    `Store: \`${path}\``,
    "",
    "| Status | Tasks | Archived |",
    "|---|---:|---:|",
    ...brief.taskCounts.map(({ status, count, archived }) => `| ${status} | ${count} | ${archived} |`),
    `| **Total** | **${totalTasks}** | **${brief.taskCounts.reduce((sum, item) => sum + item.archived, 0)}** |`,
    "",
    ...formatKnowledgeTopics(brief.topics, brief.knowledgeCount, brief.supersededCount).split("\n"),
  ]

  if (includeBrief) {
    if (brief.pinnedKnowledge.length > 0) {
      lines.push("", `## Core rules (${brief.pinnedKnowledge.length})`)
      for (const note of brief.pinnedKnowledge) {
        lines.push(`- **${note.id}** [${text(note.topic)}] (${formatTokenBadge(note.contentLength)}) ${compactTitleSummary(note.title, note.summary, 130)}`)
      }
    }

    if (brief.activeTasks.length > 0) {
      lines.push("", `## Active tasks (top ${brief.activeTasks.length} of ${brief.activeTaskTotal})`)
      for (const task of brief.activeTasks) {
        const meta = [formatTokenBadge(task.descriptionLength)]
        if (task.eventCount > 0) meta.push(`${task.eventCount} ev`)
        lines.push(`- **${task.id}** [${task.status}] (${meta.join(", ")}) ${compactTitleSummary(task.title, task.summary, 130)}`)
      }
    }

    if (brief.recentKnowledge.length > 0) {
      lines.push("", `## Recent knowledge (${brief.recentKnowledge.length} of ${brief.knowledgeCount - brief.pinnedKnowledge.length})`)
      for (const note of brief.recentKnowledge) {
        lines.push(`- **${note.id}** [${text(note.topic)}] (${formatTokenBadge(note.contentLength)}) ${compactTitleSummary(note.title, note.summary, 130)}`)
      }
    }

    const alerts: string[] = []
    if (brief.health.oversizedTaskCount > 0) {
      const sample = brief.health.oversizedTasks.map((item) => `\`${item.id}\` (${formatTokenBadge(item.chars)})`).join(", ")
      alerts.push(`- Oversized active tasks (${brief.health.oversizedTaskCount} > budget): ${sample}`)
    }
    if (brief.health.oversizedKnowledgeCount > 0) {
      const sample = brief.health.oversizedKnowledge.map((item) => `\`${item.id}\` (${formatTokenBadge(item.chars)})`).join(", ")
      alerts.push(`- Oversized knowledge (${brief.health.oversizedKnowledgeCount} > budget): ${sample}`)
    }
    if (brief.health.staleActiveTaskCount > 0) {
      const sample = brief.health.staleActiveTasks.map((item) => `\`${item.id}\` [${item.status}, ${item.idleDays}d]`).join(", ")
      alerts.push(`- Stale active tasks (${brief.health.staleActiveTaskCount}): ${sample}`)
    }
    if (options.backups && options.backups.count > 3) {
      alerts.push(`- Accumulated backups: ${options.backups.count} manual + ${options.backups.preMigrationCount} pre-migration (${formatBytes(options.backups.totalBytes)})`)
    }
    if (alerts.length > 0) {
      lines.push("", "## Health", ...alerts)
    }
  }

  return lines.join("\n")
}

export function formatRevisions(id: string, revisions: RevisionSummary[]): string {
  return [
    `History: **${id}**`, "", "| Version | Operation | Recorded at |", "|---|---|---|",
    ...revisions.map((revision) => `| ${revision.version} | ${revision.operation} | ${new Date(revision.recordedAt).toISOString()} |`),
  ].join("\n")
}
