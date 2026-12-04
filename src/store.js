import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const scheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cron'), expression: z.string().min(1), timeZone: z.string().optional() }),
  z.object({ kind: z.literal('rrule'), rrule: z.string().min(1) }),
  z.object({ kind: z.literal('at'), at: z.string().min(1), timeZone: z.string().optional() }),
])

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new') }),
  z.object({ kind: z.literal('new_once'), sessionId: z.string().min(1).optional() }),
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1) }),
])

const deliverSchema = z.union([z.literal(false), z.object({ via: z.string().min(1), to: z.string() })])

export const storedJobSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().optional(),
  command: z.string().optional(),
  schedule: scheduleSchema.optional(),
  on: z.array(z.string().min(1)).optional(),
  once: z.boolean().optional(),
  coalesceSeconds: z.number().int().min(0).optional(),
  maxRunsPerHour: z.number().int().min(0).optional(),
  cwd: z.string().optional(),
  preset: z.string().optional(),
  target: targetSchema,
  timeoutSeconds: z.number().int().min(0).optional(),
  deliver: deliverSchema.optional(),
  model: z.object({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().min(1).optional() }).optional(),
  status: z.enum(['active', 'paused', 'ended']),
  endedAt: z.string().optional(),
  scheduledAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().optional(),
  declared: z.object({ set: z.string().min(1), key: z.string().min(1) }).optional(),
})

export const DEFAULT_ENDED_RETENTION_HOURS = 24

export const storedWatcherSchema = z.object({
  id: z.string().min(1),
  channel: z.string().min(1),
  command: z.string().min(1),
  cwd: z.string().optional(),
  once: z.boolean().optional(),
  createdAt: z.string(),
  createdBy: z.string().optional(),
})

export class JobStore {
  constructor(table) {
    this.table = table
  }

  all() {
    return [...this.table.entries()].map(([, job]) => job).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  get(id) {
    return this.table.get(id)
  }

  async put(job) {
    await this.table.put(job.id, storedJobSchema.parse(job))
  }

  async delete(id) {
    await this.table.delete(id)
  }

  newId(taken = () => false) {
    for (;;) {
      const id = `job-${randomUUID().slice(0, 8)}`
      if (this.get(id) === undefined && !taken(id)) return id
    }
  }
}
