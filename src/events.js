import { homedir } from 'node:os'
import { join } from 'node:path'

export const MAX_CHANNEL_LENGTH = 200
export const MAX_EVENT_BYTES = 16 * 1024
export const DEDUPE_MS = 3600 * 1000

const SEGMENT = '[A-Za-z0-9_:-]+'
const CHANNEL = new RegExp(`^${SEGMENT}(\\.${SEGMENT})*$`)
const PATTERN = /^[A-Za-z0-9_:.*-]+$/

export class EventInputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'EventInputError'
    this.code = 'invalid_event'
  }
}

export function defaultEventDir(env = process.env) {
  return env.DSH_CRON_EVENTS_DIR || join(env.DSH_HOME || join(homedir(), '.dsh'), 'cron-jobs', 'events')
}

export function defaultWatcherStateRoot(env = process.env) {
  return join(env.DSH_HOME || join(homedir(), '.dsh'), 'cron-jobs', 'watchers')
}

export function isChannel(value) {
  return typeof value === 'string' && value.length <= MAX_CHANNEL_LENGTH && CHANNEL.test(value)
}

export function isPattern(value) {
  return typeof value === 'string' && value.length <= MAX_CHANNEL_LENGTH && PATTERN.test(value)
    && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..')
}

export function checkPatterns(list) {
  if (!Array.isArray(list)) throw new EventInputError('on must be a list of channel patterns')
  const out = []
  for (const raw of list) {
    const value = typeof raw === 'string' ? raw.trim() : raw
    if (!isPattern(value)) throw new EventInputError(`${JSON.stringify(raw)} is not a channel pattern: dot-separated names of letters, digits, _ : -, with * for any characters`)
    if (!out.includes(value)) out.push(value)
  }
  return out
}

export function channelMatches(pattern, channel) {
  if (!pattern.includes('*')) return pattern === channel
  const parts = pattern.split('*').map(part => part.replace(/[.\\^$+?()[\]{}|-]/g, '\\$&'))
  return new RegExp(`^${parts.join('.+')}$`).test(channel)
}

export function subscribed(patterns, channel) {
  return Array.isArray(patterns) && patterns.some(pattern => channelMatches(pattern, channel))
}

export function normalizeEvent(input, now = () => new Date()) {
  if (input === null || typeof input !== 'object') throw new EventInputError('an event must be an object')
  const channel = typeof input.channel === 'string' ? input.channel.trim() : input.channel
  if (!isChannel(channel)) throw new EventInputError(`${JSON.stringify(input.channel)} is not a channel name: dot-separated names of letters, digits, _ : -`)
  const event = { channel, at: validTime(input.at) ?? now().toISOString() }
  if (typeof input.key === 'string' && input.key.trim() !== '') event.key = input.key.trim().slice(0, 200)
  if (typeof input.source === 'string' && input.source.trim() !== '') event.source = input.source.trim().slice(0, 200)
  if (input.data !== undefined) {
    let json
    try {
      json = JSON.stringify(input.data)
    } catch {
      json = undefined
    }
    if (json === undefined) event.text = String(input.data).slice(0, MAX_EVENT_BYTES)
    else if (json.length <= MAX_EVENT_BYTES) event.data = JSON.parse(json)
    else event.text = `${json.slice(0, MAX_EVENT_BYTES)}… [data cut at ${MAX_EVENT_BYTES} characters]`
  }
  if (typeof input.text === 'string' && input.text.trim() !== '' && event.text === undefined) {
    event.text = input.text.length > MAX_EVENT_BYTES ? `${input.text.slice(0, MAX_EVENT_BYTES)}… [text cut]` : input.text
  }
  return event
}

function validTime(value) {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

export class Deduper {
  constructor({ windowMs = DEDUPE_MS, now = () => Date.now() } = {}) {
    this.windowMs = windowMs
    this.now = now
    this.seen = new Map()
  }

  seenBefore(event) {
    if (event.key === undefined) return false
    const now = this.now()
    for (const [key, expires] of this.seen) {
      if (expires > now) break
      this.seen.delete(key)
    }
    const id = `${event.channel}\u0000${event.key}`
    const expires = this.seen.get(id)
    if (expires !== undefined && expires > now) return true
    this.seen.delete(id)
    this.seen.set(id, now + this.windowMs)
    return false
  }
}

export const DEFAULT_COALESCE_SECONDS = 30
export const DEFAULT_MAX_RUNS_PER_HOUR = 6
export const MAX_BATCH_EVENTS = 50

const HOUR_MS = 3600 * 1000

export class EventBatcher {
  constructor({ start, busy, onHold, coalesceMs = DEFAULT_COALESCE_SECONDS * 1000, maxRunsPerHour = DEFAULT_MAX_RUNS_PER_HOUR, now = () => Date.now(), timers = { set: setTimeout, clear: clearTimeout } }) {
    this.startRun = start
    this.onHold = onHold
    this.held = undefined
    this.busy = busy
    this.coalesceMs = coalesceMs
    this.maxRunsPerHour = maxRunsPerHour
    this.now = now
    this.timers = timers
    this.pending = []
    this.releases = []
    this.dropped = 0
    this.openedAt = undefined
    this.timer = undefined
    this.recent = []
    this.stopped = false
  }

  get size() {
    return this.pending.length
  }

  get dueAt() {
    return this.pending.length === 0 ? undefined : this.due()
  }

  add(event, release = () => {}) {
    if (this.stopped) return
    if (this.pending.length === 0) this.openedAt = this.now()
    this.pending.push(event)
    this.releases.push(release)
    if (this.held) this.held.retry = true
    if (this.pending.length > MAX_BATCH_EVENTS) {
      this.pending.shift()
      this.dropped++
    }
    this.arm()
  }

  due() {
    let at = this.openedAt + this.coalesceMs
    if (this.maxRunsPerHour > 0) {
      const now = this.now()
      this.recent = this.recent.filter(time => now - time < HOUR_MS)
      if (this.recent.length >= this.maxRunsPerHour) at = Math.max(at, this.recent[this.recent.length - this.maxRunsPerHour] + HOUR_MS)
    }
    return at
  }

  arm() {
    if (this.stopped || this.timer !== undefined || this.pending.length === 0 || this.waiting()) return
    const delay = Math.max(0, this.due() - this.now())
    this.timer = this.timers.set(() => {
      this.timer = undefined
      this.flush()
    }, delay)
    this.timer?.unref?.()
  }

  flush() {
    if (this.stopped || this.pending.length === 0 || this.waiting()) return
    if (this.due() > this.now()) return this.arm()
    if (this.busy()) return
    const batch = { events: this.pending, dropped: this.dropped }
    this.clearHeld()
    const releases = this.releases
    this.pending = []
    this.releases = []
    this.dropped = 0
    this.openedAt = undefined
    this.recent.push(this.now())
    this.startRun(batch)
    for (const release of releases) release()
  }

  hold(batch, model) {
    if (this.stopped) return
    this.recent.pop()
    this.pending = [...batch.events, ...this.pending]
    this.dropped += batch.dropped
    while (this.pending.length > MAX_BATCH_EVENTS) {
      this.pending.shift()
      this.dropped++
    }
    this.openedAt ??= this.now() - this.coalesceMs
    this.held = { model: { ...model }, since: this.pending[0]?.at ?? new Date(this.now()).toISOString() }
    this.onHold?.({ ...this.held, events: [...this.pending], dropped: this.dropped })
  }

  restore({ model, since, events, dropped }) {
    if (this.stopped || events.length === 0) return
    this.pending = [...events, ...this.pending]
    this.dropped += dropped
    this.openedAt ??= this.now() - this.coalesceMs
    this.held = { model, since }
  }

  waiting() {
    return this.held !== undefined && this.held.retry !== true
  }

  release() {
    if (this.held === undefined) return
    this.held.retry = true
    this.arm()
  }

  clearHeld() {
    if (this.held === undefined) return
    this.held = undefined
    this.onHold?.(null)
  }

  idle() {
    if (this.timer === undefined) this.flush()
  }

  discard() {
    if (this.timer !== undefined) this.timers.clear(this.timer)
    this.timer = undefined
    this.clearHeld()
    const releases = this.releases
    this.pending = []
    this.releases = []
    this.dropped = 0
    this.openedAt = undefined
    for (const release of releases) release()
  }

  stop() {
    this.stopped = true
    if (this.timer !== undefined) this.timers.clear(this.timer)
    this.timer = undefined
  }
}

export const MAX_PROMPT_EVENT_BYTES = 32 * 1024

export function eventLines(batch, limit = Infinity) {
  const lines = batch.events.map(event => JSON.stringify(event))
  let omitted = batch.dropped
  let size = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
  while (size > limit && lines.length > 1) {
    size -= Buffer.byteLength(lines.shift()) + 1
    omitted++
  }
  return { lines, omitted }
}

export function eventInput(batch) {
  return `${JSON.stringify({ trigger: 'event', events: batch.events, dropped: batch.dropped })}\n`
}

export function batchSummary(batch) {
  const channels = [...new Set(batch.events.map(event => event.channel))]
  return { count: batch.events.length + batch.dropped, channels: channels.slice(0, 20) }
}
