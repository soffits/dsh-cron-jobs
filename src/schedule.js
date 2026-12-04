import { Cron } from 'croner'
import {
  RRule, canonicalizeTimeZone, formatFourDigitYearInstant, parseLocalCalendar, parseOffsetInstant, resolveLocalInstant,
} from '@deepseek-ai/dsh-util-time'

export class ScheduleError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ScheduleError'
    this.code = code
  }
}

export function parseSchedule(spec) {
  switch (spec?.kind) {
    case 'cron': {
      let cron
      try {
        cron = new Cron(spec.expression, { timezone: spec.timeZone || undefined, paused: true })
        cron.nextRun()
      } catch (error) {
        throw new ScheduleError(/time ?zone/i.test(String(error?.message)) ? 'invalid_time_zone' : 'invalid_rule', `cron: ${describe(error)}`)
      }
      return {
        spec,
        timeZone: spec.timeZone || undefined,
        next(afterMs) {
          const next = cron.nextRun(new Date(afterMs))
          return next ?? undefined
        },
      }
    }
    case 'rrule': {
      const parsed = RRule.parse(spec.rrule)
      if (parsed.kind === 'rejected') {
        throw new ScheduleError(parsed.reason === 'time_zone' ? 'invalid_time_zone' : 'invalid_rule', `rrule: ${parsed.detail}`)
      }
      const rule = parsed.rule
      return {
        spec: { kind: 'rrule', rrule: rule.expression },
        timeZone: rule.timeZone,
        next(afterMs) {
          const next = rule.next(afterMs)
          return next === undefined ? undefined : new Date(next)
        },
      }
    }
    case 'at': {
      const at = Date.parse(spec.at)
      if (!Number.isFinite(at)) throw new ScheduleError('invalid_rule', `at: ${JSON.stringify(spec.at)} is not a time`)
      return {
        spec,
        timeZone: spec.timeZone || undefined,
        next: afterMs => (at > afterMs ? new Date(at) : undefined),
      }
    }
    default:
      throw new ScheduleError('invalid_rule', 'the job has no schedule: set cron, rrule or at')
  }
}

export function scheduleFromInput({ cron, rrule, at, timeZone }) {
  const given = [cron, rrule, at].filter(value => value !== undefined && value !== '')
  if (given.length !== 1) throw new ScheduleError('invalid_rule', 'give exactly one of cron, rrule or at')
  const zone = timeZone === undefined || timeZone === '' ? undefined : canonicalZone(timeZone)
  if (rrule) {
    if (zone !== undefined) throw new ScheduleError('invalid_rule', 'an rrule takes its time zone from DTSTART; leave timeZone empty')
    return parseSchedule({ kind: 'rrule', rrule: rrule.trim() }).spec
  }
  if (cron) {
    if (zone === undefined) throw new ScheduleError('invalid_time_zone', 'a cron schedule needs timeZone')
    const spec = { kind: 'cron', expression: cron.trim(), timeZone: zone }
    parseSchedule(spec)
    return spec
  }
  return { kind: 'at', at: parseAt(at.trim(), zone), ...(zone ? { timeZone: zone } : {}) }
}

function parseAt(text, zone) {
  const instant = parseOffsetInstant(text)
  if (instant.kind === 'accepted') return iso(instant.epoch)
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2}(?:\.\d{1,3})?)?$/.exec(text)
  if (match === null) {
    throw new ScheduleError('invalid_rule', `at: ${JSON.stringify(text)} is not a date-time like 2026-11-20T09:00:00-05:00 or 2026-11-20T09:00`)
  }
  if (zone === undefined) throw new ScheduleError('invalid_time_zone', 'an at without an offset needs timeZone')
  const local = parseLocalCalendar(match[1], match[2] + (match[3] ?? ':00'))
  if (local.kind === 'rejected') throw new ScheduleError('invalid_rule', `at: ${JSON.stringify(text)} is not a real date and time`)
  const epoch = resolveLocalInstant(local.time, zone)
  if (epoch === undefined) throw new ScheduleError('invalid_rule', `at: ${text} does not exist in ${zone} (skipped by a daylight-saving change)`)
  return iso(epoch)
}

function canonicalZone(value) {
  const result = canonicalizeTimeZone(value)
  if (result.kind === 'rejected') {
    throw new ScheduleError('invalid_time_zone', `timeZone: ${JSON.stringify(value)} is not an IANA zone such as America/New_York (UTC is "UTC")`)
  }
  return result.timeZone
}

function iso(epoch) {
  const text = formatFourDigitYearInstant(epoch)
  if (text === undefined) throw new ScheduleError('invalid_rule', 'the time is out of range')
  return text
}

export function describeSchedule(spec) {
  switch (spec?.kind) {
    case 'cron': return spec.timeZone ? `cron ${spec.expression} (${spec.timeZone})` : `cron ${spec.expression}`
    case 'rrule': return spec.rrule.replace(/\s*\n\s*/g, ' ')
    case 'at': return `once at ${spec.at}`
    default: return 'no schedule'
  }
}

export const MAX_TIMER_MS = 6 * 3600 * 1000

export class ScheduleTimer {
  constructor(schedule, { onFire, first, now = Date.now, paused = false }) {
    this.schedule = schedule
    this.onFire = onFire
    this.now = now
    this.paused = paused
    this.stopped = false
    this.timer = undefined
    this.due = first ?? schedule.next(now())
    this.arm()
  }

  nextRun() {
    return this.due ?? null
  }

  pause() {
    this.paused = true
    this.clear()
    return true
  }

  resume() {
    if (this.stopped) return false
    this.paused = false
    if (this.due !== undefined && this.due.getTime() <= this.now()) this.due = this.schedule.next(this.now())
    this.arm()
    return true
  }

  stop() {
    this.stopped = true
    this.clear()
  }

  clear() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  arm() {
    this.clear()
    if (this.paused || this.stopped || this.due === undefined) return
    const wait = Math.max(0, Math.min(this.due.getTime() - this.now(), MAX_TIMER_MS))
    this.timer = setTimeout(() => this.wake(), wait)
    this.timer.unref?.()
  }

  wake() {
    this.timer = undefined
    if (this.paused || this.stopped || this.due === undefined) return
    const occurrence = this.due
    if (occurrence.getTime() > this.now()) return this.arm()
    this.due = this.schedule.next(Math.max(this.now(), occurrence.getTime()))
    this.arm()
    this.onFire(occurrence)
  }
}

export class CronTimer extends ScheduleTimer {
  constructor(pattern, { timezone, paused = false, now = Date.now } = {}, callback = () => {}) {
    const schedule = parseSchedule({ kind: 'cron', expression: pattern, ...(timezone ? { timeZone: timezone } : {}) })
    super(schedule, { onFire: () => callback(), paused, now })
  }
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
