import { asRecord } from "../record"

const MAX_JSON_CHARACTERS = 20_000

export const MEMORY_LIMITS = {
  title: 200,
  topic: 80,
  summary: 240,
  eventSummary: 500,
  eventSha: 80,
  eventSessionId: 120,
  eventEvidencePath: 260,
  refsJson: 2_000,
  sourcesJson: 2_000,
  maxEvidencePaths: 10,
  maxSources: 8,
  maxPinnedKnowledge: 15,
  taskSoftChars: 2_500,
  taskHardChars: 4_000,
  knowledgeSoftChars: 3_000,
  knowledgeHardChars: 5_000,
  defaultListLimit: 25,
  maxListLimit: 100,
  defaultSearchLimit: 10,
  maxSearchLimit: 50,
  defaultEventsLimit: 20,
  maxEventsLimit: 100,
  defaultMaxBackups: 3,
  defaultStaleDays: 7,
} as const

export interface MemoryBudgets {
  taskSoftChars: number
  taskHardChars: number
  knowledgeSoftChars: number
  knowledgeHardChars: number
  maxBackups: number
  directKnowledgeWrites: boolean
}

export const DEFAULT_MEMORY_BUDGETS: MemoryBudgets = {
  taskSoftChars: MEMORY_LIMITS.taskSoftChars,
  taskHardChars: MEMORY_LIMITS.taskHardChars,
  knowledgeSoftChars: MEMORY_LIMITS.knowledgeSoftChars,
  knowledgeHardChars: MEMORY_LIMITS.knowledgeHardChars,
  maxBackups: MEMORY_LIMITS.defaultMaxBackups,
  directKnowledgeWrites: false,
}

function positiveBudget(value: unknown, field: string, minimum: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`memory.${field} must be an integer >= ${minimum}`)
  }
  return value
}

export function resolveMemoryBudgets(options?: unknown): MemoryBudgets {
  if (options === undefined || options === null) return { ...DEFAULT_MEMORY_BUDGETS }
  if (typeof options !== "object" || Array.isArray(options)) throw new Error("memory options must be an object")
  const record = asRecord(options)
  for (const key of Object.keys(record)) {
    if (!["maxTaskChars", "maxKnowledgeChars", "maxBackups", "directKnowledgeWrites"].includes(key)) {
      throw new Error(`Unsupported memory option: ${key}`)
    }
  }
  const taskHardChars = positiveBudget(record.maxTaskChars, "maxTaskChars", 500, MEMORY_LIMITS.taskHardChars)
  const knowledgeHardChars = positiveBudget(record.maxKnowledgeChars, "maxKnowledgeChars", 500, MEMORY_LIMITS.knowledgeHardChars)
  const maxBackups = positiveBudget(record.maxBackups, "maxBackups", 0, MEMORY_LIMITS.defaultMaxBackups)
  const directKnowledgeWrites = record.directKnowledgeWrites ?? false
  if (typeof directKnowledgeWrites !== "boolean") throw new Error("memory.directKnowledgeWrites must be a boolean")
  return {
    taskSoftChars: Math.min(Math.floor(taskHardChars * 0.625), taskHardChars),
    taskHardChars,
    knowledgeSoftChars: Math.min(Math.floor(knowledgeHardChars * 0.6), knowledgeHardChars),
    knowledgeHardChars,
    maxBackups,
    directKnowledgeWrites,
  }
}

export function textResponse(content: string): { content: string } {
  return { content }
}

export function response(value: unknown): { content: string } {
  const content = JSON.stringify(value)
  if (content.length > MAX_JSON_CHARACTERS) throw new Error(`Response exceeds ${MAX_JSON_CHARACTERS} characters; narrow the request`)
  return textResponse(content)
}

export function estimateTokens(characters: number): number {
  if (characters <= 0) return 0
  return Math.max(1, Math.ceil(characters / 4))
}

export function formatTokenBadge(characters: number): string {
  const tokens = estimateTokens(characters)
  if (tokens >= 1_000) return `~${(tokens / 1_000).toFixed(1)}k tok`
  return `~${tokens} tok`
}

export function deriveSummary(title: string, body: string, maxLength: number = MEMORY_LIMITS.summary): string {
  const normalizedTitle = title.replace(/\s+/g, " ").trim().toLowerCase()
  const lines = body.split(/\r?\n/)
  let candidate = ""
  let inCodeFence = false
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence || !trimmed) continue
    if (/^#{1,6}\s/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue
    const cleaned = trimmed
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
    if (!cleaned) continue
    if (cleaned.toLowerCase() === normalizedTitle) continue
    candidate = cleaned
    break
  }
  if (!candidate) return ""
  const chars = Array.from(candidate)
  if (chars.length <= maxLength) return candidate
  return `${chars.slice(0, maxLength - 1).join("").trimEnd()}…`
}

export function enforceBodyBudget(options: {
  entity: "task" | "knowledge"
  id: string
  nextText: string
  currentText?: string
  softLimit: number
  hardLimit: number
}): { warning?: string } {
  const nextLen = Array.from(options.nextText).length
  const currentLen = options.currentText !== undefined ? Array.from(options.currentText).length : 0
  if (nextLen > options.hardLimit) {
    if (currentLen > options.hardLimit && nextLen < currentLen) {
      return {
        warning: `${options.entity} ${options.id} still exceeds the ${options.hardLimit}-char budget (${nextLen}/${options.hardLimit}, reduced from ${currentLen}). Continue compacting and offload raw evidence.`,
      }
    }
    const guidance = options.entity === "task"
      ? "Keep only current operative state in description, log checkpoints/SHAs/reviews via action \"log\", split sub-work via parentId, and store evidence paths in refs.evidencePaths."
      : "Keep only reusable conclusions and conditions inline, split distinct topics, and move run hashes/logs to sources or task-board log."
    throw new Error(`${options.entity} ${options.id} exceeds the ${options.hardLimit}-char budget (${nextLen} chars). ${guidance}`)
  }
  if (nextLen > options.softLimit) {
    return {
      warning: `${options.entity} ${options.id} is approaching the ${options.hardLimit}-char limit (${nextLen}/${options.hardLimit} chars).`,
    }
  }
  return {}
}

export function detectKnowledgeContamination(content: string): string | undefined {
  const shas = content.match(/\b[0-9a-f]{40,64}\b/gi)?.length ?? 0
  const sessions = content.match(/\bses_[A-Za-z0-9_-]+\b/g)?.length ?? 0
  if (shas > 3 || sessions > 2) {
    return `Knowledge body contains ${shas} long SHA(s) and ${sessions} session ID(s); prefer keeping checkpoint trails in task-board log and file paths in sources.`
  }
  return undefined
}
