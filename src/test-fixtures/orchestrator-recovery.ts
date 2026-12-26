import fs from "node:fs"
import { join } from "node:path"
import { asRecord } from "../record"
import { openProjectMemory } from "../memory/project"
import { openSqlite } from "../memory/sqlite"
import { createTaskBoardTool } from "../tools/task-board"

function readJsonObject(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(path, "utf8"))
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Fixture JSON object required: ${path}`)
  return value as Record<string, unknown>
}

const directory = process.cwd()
const context = { agent: "memory-manager", sessionID: "ses_fixture_manager" }
const memory = createTaskBoardTool(directory)
const sessionsFile = join(directory, "sessions.json")

async function getSession(sessionID: string) {
  const found = asRecord(readJsonObject(sessionsFile)[sessionID])
  if (found.id !== sessionID || typeof found.agent !== "string") throw new Error(`Fixture session missing or invalid: ${sessionID}`)
  return { id: sessionID, agent: found.agent, location: found.location }
}

async function main() {
  const stage = process.argv[2]
  if (stage === "prepare") {
    const workspace = join(directory, "worker")
    fs.mkdirSync(workspace)
    fs.writeFileSync(sessionsFile, JSON.stringify({
      ses_fixture_parent: { id: "ses_fixture_parent", agent: "orchestrator" },
      ses_fixture_worker: { id: "ses_fixture_worker", agent: "general", location: { directory: workspace } },
    }))
    const assignment = { id: "FIXTURE", status: "in-progress", workerSessionID: "ses_fixture_worker", workspace, nextAction: "Complete the fixture investigation" }
    const receipt = asRecord(JSON.parse((await memory.execute({ action: "save", id: "FIXTURE", title: "Recover assignment", status: "in-progress", description: JSON.stringify(assignment) }, context)).content))
    if (typeof receipt.version !== "number") throw new Error("Fixture save receipt is missing its version")
    return { pid: process.pid, taskVersion: receipt.version }
  }
  const { store } = openProjectMemory(directory, { readonly: true })
  let source
  try {
    source = store.getTask("FIXTURE")
  } finally {
    store.close()
  }
  if (!source) throw new Error("Fixture memory source is missing")
  if (stage === "crash") {
    const database = openSqlite(join(directory, ".opencode/memory/memory.db"))
    database.exec("BEGIN IMMEDIATE")
    database.prepare("UPDATE tasks SET description = ? WHERE id = ?").run("Interrupted replacement", "FIXTURE")
    process.exit(77)
  }
  if (stage === "inspect-rollback") {
    const receipt = asRecord(JSON.parse((await memory.execute({ action: "save", id: "FIXTURE", expectedVersion: source.version, status: "review" }, context)).content))
    return { originalPreserved: source.description.includes("Complete the fixture investigation"), writesResumed: receipt.version === source.version + 1 }
  }
  if (stage !== "recover") throw new Error(`Unknown fixture stage: ${stage}`)
  const assignment = asRecord(JSON.parse(source.description))
  if (typeof assignment.workerSessionID !== "string" || typeof assignment.workspace !== "string" || typeof assignment.nextAction !== "string") {
    throw new Error("Fixture assignment is missing or invalid")
  }
  const worker = await getSession(assignment.workerSessionID)
  const workerLocation = asRecord(worker.location)
  return {
    pid: process.pid,
    taskVersion: source.version,
    assignment,
    sessionAndWorkspaceVerified: worker.agent === "general" && workerLocation.directory === assignment.workspace && fs.statSync(assignment.workspace).isDirectory(),
  }
}

main().then((result) => process.stdout.write(JSON.stringify(result))).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
