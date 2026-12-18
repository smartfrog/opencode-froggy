import { asRecord } from "../record"
import { MEMORY_LIMITS } from "./bounds"
import { type TaskRefs } from "./store"

export const TASK_WRITER_AGENTS = new Set(["orchestrator", "product-owner", "build", "memory-manager"])
export const KNOWLEDGE_CURATOR_AGENTS = new Set(["memory-manager"])

export function agentContext(value: unknown): { agent: string; session: string } {
  const record = asRecord(value)
  return {
    agent: typeof record.agent === "string" ? record.agent : "",
    session: typeof record.sessionID === "string" ? record.sessionID : "",
  }
}

export function requireTaskWriter(value: unknown): void {
  const current = agentContext(value)
  if (!TASK_WRITER_AGENTS.has(current.agent)) {
    throw new Error(`Only coordinators or memory-manager may perform this task operation (got "${current.agent || "unknown"}")`)
  }
  requireMemorySession(current.session)
}

export function requireKnowledgeWriter(value: unknown, directKnowledgeWrites = false): void {
  const current = agentContext(value)
  const allowed = directKnowledgeWrites ? TASK_WRITER_AGENTS : KNOWLEDGE_CURATOR_AGENTS
  if (!allowed.has(current.agent)) {
    throw new Error(
      directKnowledgeWrites
        ? `Only coordinators or memory-manager may perform this knowledge operation (got "${current.agent || "unknown"}")`
        : "Only memory-manager may perform this knowledge operation",
    )
  }
  requireMemorySession(current.session)
}

function requireMemorySession(session: string): void {
  if (!session) throw new Error("A current session is required to change project memory")
}

export function inputRecord(value: unknown, fields: string[]): Record<string, unknown> {
  const args = asRecord(value)
  for (const field of Object.keys(args)) {
    if (!fields.includes(field)) throw new Error(`Unsupported memory parameter: ${field}`)
  }
  return args
}

export function recordId(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("id is required")
  return value
}

export function versionInput(value: unknown, field = "expectedVersion"): number | null {
  if (value === undefined) return null
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${field} must be a positive integer`)
  return value
}

export function restoreInput(args: Record<string, unknown>): { version: number; expectedVersion: number } | null {
  if (args.action !== "restore") {
    if (args.restoreVersion !== undefined) throw new Error("restoreVersion is only valid for restore")
    return null
  }
  const expectedVersion = versionInput(args.expectedVersion)
  if (expectedVersion === null) throw new Error("expectedVersion is required for restore")
  const version = versionInput(args.restoreVersion, "restoreVersion")
  if (version === null) throw new Error("restoreVersion is required")
  return { version, expectedVersion }
}

export function pageNumber(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > Math.floor(Number.MAX_SAFE_INTEGER / 2_000)) {
    throw new Error("page must be a non-negative safe integer")
  }
  return value
}

export function listPaginationInput(
  args: Record<string, unknown>,
  defaults: { limit: number; maxLimit: number },
): { limit: number; offset: number } {
  const limit = args.limit === undefined ? defaults.limit : args.limit
  const offset = args.offset === undefined ? 0 : args.offset
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > defaults.maxLimit) {
    throw new Error(`limit must be an integer from 1 to ${defaults.maxLimit}`)
  }
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset must be a non-negative integer")
  }
  return { limit, offset }
}

export function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`)
  return value
}

export function optionalNullableString(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "string") throw new Error(`Invalid ${field}`)
  return value
}

export function refsInput(value: unknown): TaskRefs | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("refs must be an object")
  const record = asRecord(value)
  const allowed = ["branch", "workspace", "baseSha", "sessionID", "evidencePaths"]
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`Unsupported refs parameter: ${key}`)
  }
  const refs: TaskRefs = {}
  for (const key of ["branch", "workspace", "baseSha", "sessionID"] as const) {
    if (!(key in record)) continue
    const fieldValue = record[key]
    if (fieldValue === null) {
      refs[key] = ""
    } else if (typeof fieldValue === "string") {
      refs[key] = fieldValue
    } else {
      throw new Error(`refs.${key} must be a string`)
    }
  }
  if ("evidencePaths" in record) {
    const raw = record.evidencePaths
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
      throw new Error("refs.evidencePaths must be an array of strings")
    }
    if (raw.length > MEMORY_LIMITS.maxEvidencePaths) {
      throw new Error(`refs.evidencePaths must not exceed ${MEMORY_LIMITS.maxEvidencePaths} entries`)
    }
    refs.evidencePaths = raw
  }
  return refs
}

export function sourcesInput(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("sources must be an array of strings")
  }
  if (value.length > MEMORY_LIMITS.maxSources) {
    throw new Error(`sources must not exceed ${MEMORY_LIMITS.maxSources} entries`)
  }
  return value
}

export function textPatch(args: Record<string, unknown>, fields: string[]): Record<string, string> {
  const patch: Record<string, string> = {}
  for (const field of fields) {
    if (args[field] === undefined) continue
    if (typeof args[field] !== "string") throw new Error(`Invalid ${field}`)
    patch[field] = args[field]
  }
  return patch
}
