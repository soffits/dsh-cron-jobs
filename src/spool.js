import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const RESULT_TTL_MS = 3600 * 1000

export async function enqueueEvent(event, { dir, wait = false }) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const temporary = join(dir, `${id}.tmp`)
  await writeFile(temporary, JSON.stringify({ ...event, at: new Date().toISOString(), ...(wait ? { wait: true } : {}) }) + '\n', { mode: 0o600 })
  await rename(temporary, join(dir, `${id}.json`))
  return id
}

export async function waitForEventResult(id, { dir, timeoutMs }) {
  const path = join(dir, `${id}.result.json`)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const result = JSON.parse(await readFile(path, 'utf8'))
      await rm(path, { force: true })
      return result
    } catch {
    }
    if (Date.now() >= deadline) return undefined
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export function createEventSpool({ dir, handle, onError, intervalMs = 1000 }) {
  let timer
  let watcher
  let draining
  let again = false
  let stopped = false
  const held = new Set()

  async function recover() {
    for (const name of await readdir(dir).catch(() => [])) {
      if (name.endsWith('.processing')) await rename(join(dir, name), join(dir, name.replace(/\.processing$/u, '.json'))).catch(() => {})
      else if (name.endsWith('.tmp')) {
        const info = await stat(join(dir, name)).catch(() => undefined)
        if (info !== undefined && Date.now() - info.mtimeMs > RESULT_TTL_MS) await rm(join(dir, name), { force: true })
      }
    }
  }

  async function sweep(names) {
    for (const name of names) {
      if (!name.endsWith('.result.json')) continue
      const info = await stat(join(dir, name)).catch(() => undefined)
      if (info !== undefined && Date.now() - info.mtimeMs > RESULT_TTL_MS) await rm(join(dir, name), { force: true })
    }
  }

  async function drainOnce() {
    const names = (await readdir(dir).catch(() => [])).sort()
    await sweep(names)
    for (const name of names) {
      if (stopped) return
      if (!name.endsWith('.json') || name.endsWith('.result.json')) continue
      const id = name.slice(0, -'.json'.length)
      const claimed = join(dir, `${id}.processing`)
      try {
        await rename(join(dir, name), claimed)
      } catch {
        continue
      }
      let input
      let outcome
      held.add(claimed)
      let acked = false
      const ack = () => {
        if (acked) return
        acked = true
        held.delete(claimed)
        rm(claimed, { force: true }).catch(onError)
      }
      try {
        input = JSON.parse(await readFile(claimed, 'utf8'))
        const result = await handle(input, ack)
        outcome = { ok: true, ...result }
      } catch (error) {
        if (error?.code === 'unavailable') {
          stopped = true
          held.delete(claimed)
          await rename(claimed, join(dir, name)).catch(onError)
          return
        }
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error) }
        ack()
      }
      if (input?.wait === true) {
        await writeFile(join(dir, `${id}.result.json`), JSON.stringify(outcome) + '\n', { mode: 0o600 }).catch(onError)
      }
    }
  }

  function drain() {
    if (stopped) return Promise.resolve()
    if (draining !== undefined) {
      again = true
      return draining
    }
    draining = (async () => {
      do {
        again = false
        await drainOnce()
      } while (again && !stopped)
    })().catch(onError).finally(() => { draining = undefined })
    return draining
  }

  return {
    async start() {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700).catch(() => {})
      await recover()
      try {
        watcher = watch(dir, () => { void drain() })
        watcher.on('error', () => {})
      } catch {
      }
      timer = setInterval(() => { void drain() }, intervalMs)
      timer.unref?.()
      await drain()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      watcher?.close()
      watcher = undefined
      await draining
    },
    drain,
    held,
  }
}
