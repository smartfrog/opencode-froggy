import { asRecord } from "./record"

export function isMissingSession(error: unknown): boolean {
  const tag = asRecord(error)._tag
  return tag === "SessionNotFoundError" || tag === "Session.NotFoundError"
}
