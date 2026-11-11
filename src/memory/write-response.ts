import { response } from "./bounds"
import { type ProjectMemory } from "./project"

export function memoryWriteResponse(memory: ProjectMemory, result: object): { content: string } {
  return response({
    path: memory.path,
    ...(memory.store.migrationBackup ? { migrationBackup: memory.store.migrationBackup } : {}),
    ...result,
    consolidation: memory.store.consolidation.status(),
  })
}
