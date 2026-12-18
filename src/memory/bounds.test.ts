import { describe, expect, it } from "bun:test"
import {
  DEFAULT_MEMORY_BUDGETS,
  deriveSummary,
  detectKnowledgeContamination,
  enforceBodyBudget,
  estimateTokens,
  formatTokenBadge,
  resolveMemoryBudgets,
  response,
  textResponse,
} from "./bounds"

describe("bounded memory responses", () => {
  it("rejects a response exceeding its serialized budget", () => {
    expect(() => response({ content: "\u0000".repeat(4_000) })).toThrow("Response exceeds")
  })

  it("preserves large Markdown responses in full", () => {
    const content = "x".repeat(70_000)
    expect(textResponse(content).content).toBe(content)
  })
})

describe("memory budgets and helpers", () => {
  it("resolves default and custom memory options", () => {
    expect(resolveMemoryBudgets()).toEqual(DEFAULT_MEMORY_BUDGETS)
    expect(resolveMemoryBudgets({
      maxTaskChars: 6_000,
      maxKnowledgeChars: 8_000,
      maxBackups: 5,
      directKnowledgeWrites: true,
    })).toEqual({
      taskSoftChars: 3_750,
      taskHardChars: 6_000,
      knowledgeSoftChars: 4_800,
      knowledgeHardChars: 8_000,
      maxBackups: 5,
      directKnowledgeWrites: true,
    })
  })

  it("rejects invalid memory options", () => {
    expect(() => resolveMemoryBudgets({ maxTaskChars: 100 })).toThrow("integer >= 500")
    expect(() => resolveMemoryBudgets({ directKnowledgeWrites: "yes" })).toThrow("boolean")
    expect(() => resolveMemoryBudgets({ unknown: 1 })).toThrow("Unsupported memory option")
  })

  it("formats token estimates cleanly", () => {
    expect(estimateTokens(0)).toBe(0)
    expect(estimateTokens(400)).toBe(100)
    expect(formatTokenBadge(1_200)).toBe("~300 tok")
    expect(formatTokenBadge(248_475)).toBe("~62.1k tok")
  })

  it("derives concise summaries without duplicating titles or headings", () => {
    expect(deriveSummary("Build rules", "# Build rules\n\n- **Keep** builds under `4 GiB` RAM.\nMore lines.")).toBe("Keep builds under 4 GiB RAM.")
    expect(deriveSummary("Exact title", "Exact title\n")).toBe("")
    const long = deriveSummary("Title", "a".repeat(300), 20)
    expect(Array.from(long).length).toBe(20)
    expect(long.endsWith("…")).toBe(true)
  })

  it("enforces soft warnings, hard caps and grandfathering shrink rules", () => {
    expect(enforceBodyBudget({ entity: "task", id: "T", nextText: "ok", softLimit: 10, hardLimit: 20 })).toEqual({})
    expect(enforceBodyBudget({ entity: "task", id: "T", nextText: "x".repeat(15), softLimit: 10, hardLimit: 20 }).warning).toContain("approaching")
    expect(() => enforceBodyBudget({ entity: "task", id: "T", nextText: "x".repeat(25), softLimit: 10, hardLimit: 20 })).toThrow("exceeds the 20-char budget")

    // Grandfathered oversized record: shrinking is allowed with a warning; growing or equal is rejected.
    const shrunk = enforceBodyBudget({
      entity: "task", id: "T", currentText: "x".repeat(50), nextText: "x".repeat(30), softLimit: 10, hardLimit: 20,
    })
    expect(shrunk.warning).toContain("reduced from 50")
    expect(() => enforceBodyBudget({
      entity: "task", id: "T", currentText: "x".repeat(50), nextText: "x".repeat(55), softLimit: 10, hardLimit: 20,
    })).toThrow("exceeds the 20-char budget")
  })

  it("flags checkpoint SHA and session contamination in knowledge entries", () => {
    expect(detectKnowledgeContamination("Keep stdio buffers >= 64 KiB.")).toBeUndefined()
    const polluted = `${"a".repeat(64)} ${"b".repeat(40)} ${"c".repeat(40)} ${"d".repeat(40)} ses_1 ses_2 ses_3`
    expect(detectKnowledgeContamination(polluted)).toContain("long SHA(s)")
  })
})
