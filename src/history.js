import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { storedJobSchema, storedWatcherSchema } from './store.js'

export const DEFAULT_HISTORY_RECORDS = 50

export const HISTORY_TAIL_CHARS = 1000

const runSchema = z.object({
  id: z.string(),
  trigger: z.enum(['schedule', 'manual', 'event']),
  events: z.object({ count: z.number(), channels: z.array(z.string()) }).optional(),
  startedAt: z.string(),
  status: z.string(),
  endedAt: z.string().optional(),
  durationMs: z.number().optional(),
  outcome: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  sessionId: z.string().optional(),
  sessionOpenedAt: z.string().optional(),
  reused: z.boolean().optional(),
  queued: z.boolean().optional(),
  reuseNote: z.string().optional(),
  targeted: z.boolean().optional(),
  turn: z.object({
    status: z.enum(['pending', 'ended', 'cut-off']),
    messageId: z.string(),
    reason: z.string().optional(),
  }).optional(),
  rerun: z.object({
    status: z.enum(['pending', 'started', 'skipped']),
    at: z.string().optional(),
    runId: z.string().optional(),
    note: z.string().optional(),
  }).optional(),
  rerunOf: z.string().optional(),
  archive: z.enum(['pending', 'archived', 'kept', 'superseded']).optional(),
  archiveNote: z.string().optional(),
  delivery: z.object({
    status: z.enum(['pending', 'sent', 'silent', 'failed']),
    via: z.string(),
    to: z.string(),
    messageId: z.string().optional(),
    message: z.object({
      text: z.string(),
      files: z.array(z.string()),
      problem: z.object({ kind: z.string(), state: z.string(), provider: z.string(), model: z.string(), since: z.string() }).optional(),
    }).optional(),
    attempts: z.number().optional(),
    at: z.string().optional(),
    error: z.string().optional(),
  }).optional(),
  stdoutTail: z.string().optional(),
  stderrTail: z.string().optional(),
  error: z.string().optional(),
})

const jobStateSchema = z.object({
  paused: z.boolean().default(false),
  pausedAt: z.string().optional(),
  runs: z.array(runSchema).default([]),
})

const modelSchema = z.object({ provider: z.string(), model: z.string() })

const heldSchema = z.object({
  model: modelSchema,
  since: z.string(),
  events: z.array(z.record(z.string(), z.any())),
  dropped: z.number().default(0),
})

const outageSchema = z.object({
  provider: z.string(),
  models: z.array(z.string()),
  since: z.string(),
  jobs: z.array(z.string()),
  target: z.object({ via: z.string(), to: z.string() }).optional(),
})

export const historyDomain = Object.freeze({
  name: 'cron_jobs',
  version: 1,
  layout: 'single',
  invalidRecords: 'backup-and-skip',
  tables: {
    jobs: { valueSchema: jobStateSchema },
    tasks: { valueSchema: storedJobSchema },
    watchers: { valueSchema: storedWatcherSchema },
    held: { valueSchema: heldSchema },
    outages: { valueSchema: outageSchema },
  },
})

const EMPTY = Object.freeze({ paused: false, runs: Object.freeze([]) })

export class HistoryStore {
  constructor({ table, limit = DEFAULT_HISTORY_RECORDS, logger, close = async () => {}, durable = false, tasks = memoryTable(), watchers = memoryTable(), held = memoryTable(), outages = memoryTable() }) {
    this.table = table
    this.tasks = tasks
    this.watchers = watchers
    this.held = held
    this.outages = outages
    this.limit = limit
    this.logger = logger
    this.closeTable = close
    this.durable = durable
    this.queue = Promise.resolve()
  }

  state(name) {
    return this.table.get(name) ?? EMPTY
  }

  runs(name) {
    return [...this.state(name).runs].reverse()
  }

  lastRun(name) {
    const { runs } = this.state(name)
    return runs[runs.length - 1]
  }

  paused(name) {
    return this.state(name).paused === true
  }

  async begin(name, { trigger, startedAt, events, rerunOf }) {
    const id = randomUUID()
    await this.change(name, state => ({
      ...state,
      runs: [...state.runs, { id, trigger, startedAt, status: 'running', ...(events ? { events } : {}), ...(rerunOf ? { rerunOf } : {}) }].slice(-this.limit),
    }))
    return id
  }

  async finish(name, id, fields) {
    await this.update(name, id, fields)
  }

  async update(name, id, fields) {
    if (this.table.get(name) === undefined) return
    await this.change(name, state => ({
      ...state,
      runs: state.runs.map(run => (run.id === id ? { ...run, ...clean(fields) } : run)),
    }))
  }

  async setPaused(name, paused, now = new Date()) {
    await this.change(name, ({ pausedAt, ...state }) => ({
      ...state,
      paused,
      ...(paused ? { pausedAt: now.toISOString() } : {}),
    }))
  }

  async markInterrupted(now = new Date()) {
    const names = []
    for (const [name, state] of this.table.entries()) {
      if (state.runs.some(run => run.status === 'running')) names.push(name)
    }
    for (const name of names) {
      await this.change(name, state => ({
        ...state,
        runs: state.runs.map(run => (run.status === 'running'
          ? { ...run, status: 'interrupted', endedAt: now.toISOString(), outcome: 'the harness stopped during the run' }
          : run)),
      }))
    }
  }

  async forget(name) {
    const write = this.queue.then(async () => {
      if (this.table.get(name) !== undefined) await this.table.delete(name)
    }).catch((error) => {
      this.logger.warn('[%s] run history not removed: %s', name, error instanceof Error ? error.message : String(error))
    })
    this.queue = write
    return write
  }

  async close() {
    await this.queue
    await this.closeTable()
  }

  change(name, fn) {
    const write = this.queue.then(async () => {
      const next = fn(this.state(name))
      await this.table.put(name, next)
    }).catch((error) => {
      this.logger.warn('[%s] run history not saved: %s', name, error instanceof Error ? error.message : String(error))
    })
    this.queue = write
    return write
  }
}

export function memoryTable() {
  const map = new Map()
  return {
    get: key => map.get(key),
    entries: () => map.entries(),
    put: async (key, value) => { map.set(key, value) },
    delete: async (key) => map.delete(key),
  }
}

export async function openHistory(storageDomain, { limit, logger, signal, retryMs = 10_000 }) {
  if (storageDomain === undefined) {
    logger.warn('no storage service; run history is kept in memory only')
    return new HistoryStore({ table: memoryTable(), limit, logger })
  }
  const deadline = Date.now() + retryMs
  for (;;) {
    try {
      const domain = await storageDomain.open(historyDomain)
      const store = new HistoryStore({
        table: domain.table('jobs'), tasks: domain.table('tasks'), watchers: domain.table('watchers'), held: domain.table('held'), outages: domain.table('outages'), limit, logger, durable: true, close: () => domain.close(),
      })
      await store.markInterrupted()
      return store
    } catch (error) {
      if (error?.code === 'already-open' && Date.now() < deadline && !signal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 250))
        continue
      }
      logger.error('run history storage unavailable, keeping it in memory: %s', error instanceof Error ? error.message : String(error))
      return new HistoryStore({ table: memoryTable(), limit, logger })
    }
  }
}

function clean(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}
