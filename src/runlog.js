import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

export function createRunLog(path, logger) {
  if (!path) return async () => {}
  let ready
  return async (entry) => {
    try {
      ready ??= mkdir(dirname(path), { recursive: true })
      await ready
      await appendFile(path, JSON.stringify(entry) + '\n')
    } catch (error) {
      ready = undefined
      logger.warn('run log %s not written: %s', path, error instanceof Error ? error.message : String(error))
    }
  }
}
