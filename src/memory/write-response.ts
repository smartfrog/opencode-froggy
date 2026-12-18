import { response } from "./bounds"
import { type ProjectMemory } from "./project"

export function memoryWriteResponse(memory: ProjectMemory, result: object): { content: string } {
  return response({
    path: memory.path,
    ...result,
  })
}
