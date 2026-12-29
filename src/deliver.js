import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { cutSilent, messageAnswer } from '@soffits/dsh-plugin-sdk/channel'

export const DELIVERY_ATTEMPTS = 3
export const DELIVERY_RETRY_MS = [5_000, 30_000]

export const SERVICE_WAIT_MS = 60 * 60_000
export const SERVICE_POLL_MS = 10_000

export const FAILURE_STDERR_LINES = 15

const MEDIA_LINE = /^\s*MEDIA:\s*(\S.*?)\s*$/

export function deliveryTarget(value) {
  if (value === false) return false
  if (value === null || typeof value !== 'object') return undefined
  const via = typeof value.via === 'string' ? value.via.trim() : ''
  if (via === '') return undefined
  return { via, to: typeof value.to === 'string' ? value.to.trim() : '' }
}

export function resolveDelivery(job, fallback, { problem = false } = {}) {
  const own = deliveryTarget(job.deliver)
  if (own !== undefined) return own === false ? undefined : own
  if (job.target?.kind === 'session') return undefined
  if (!problem && job.command && !job.agent) return undefined
  return deliveryTarget(fallback) || undefined
}

export function describeTarget(target) {
  return target.to ? `${target.via}:${target.to}` : target.via
}

export function messageFromText(raw, cwd) {
  if (typeof raw !== 'string') return undefined
  const files = []
  const kept = []
  for (const line of raw.split(/\r?\n/)) {
    const media = MEDIA_LINE.exec(line)
    if (media) files.push(mediaPath(media[1], cwd))
    else kept.push(line)
  }
  const { text: answer, silent } = cutSilent(kept.join('\n'))
  const text = silent ? '' : answer
  if (text === '' && files.length === 0) return undefined
  return { text, files }
}

function mediaPath(raw, cwd) {
  let path = raw.replace(/^[`'"]+|[`'"]+$/g, '')
  if (path === '~' || path.startsWith('~/')) path = homedir() + path.slice(1)
  return isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path)
}

export function commandResultText(job, result) {
  const out = (result.stdout ?? '').trimEnd()
  if (result.ok) return out
  const stderr = (result.stderr ?? '').trim().split('\n').slice(-FAILURE_STDERR_LINES).join('\n')
  const note = `⚠️ ${failureLine(job, result)}${stderr ? `\n${stderr}` : ''}`
  return out.trim() ? `${out}\n\n${note}` : note
}

export function failureLine(job, result) {
  if (result.error !== undefined) return `${job.name} could not run: ${result.error}`
  if (result.timedOut) return `${job.name} timed out after ${job.timeoutSeconds}s`
  if (result.signal) return `${job.name} was killed by ${result.signal}`
  return `${job.name} failed (exit ${result.exitCode})`
}

export function finalAnswer(log, messageId) {
  const start = log.findIndex(event => event.type === 'user/message' && event.data?.id === messageId)
  if (start === -1) return { done: false }
  let text = ''
  for (let i = start + 1; i < log.length; i++) {
    const event = log[i]
    if (event.type === 'assistant/message') {
      text = messageAnswer(event.data?.message)
    } else if (event.type === 'turn/end') {
      if (continuedElsewhere(event.data?.reason)) continue
      const cause = event.data?.reason?.reason?.kind
      const failure = event.data?.reason?.kind === 'error' ? event.data.reason.error : undefined
      return { done: true, text, reason: event.data?.reason?.kind, ...(typeof cause === 'string' ? { cause } : {}), ...(failure ? { failure } : {}) }
    }
  }
  return { done: false }
}

export function cutOff(answer) {
  return answer.reason === 'aborted' && answer.cause === 'disposed'
}

export function turnFailure(answer) {
  if ('error' in answer) return `the answer could not be read: ${answer.error}`
  if (answer.reason !== 'error') return undefined
  const { message, code } = answer.failure ?? {}
  return `the turn ended in an error: ${[message, code && `(${code})`].filter(Boolean).join(' ') || 'no detail'}`
}

export const FALLBACK_REASON_PREFIX = 'dsh-fallback-models:'

function continuedElsewhere(reason) {
  return reason?.kind === 'aborted' && reason.reason?.kind === 'hook'
    && typeof reason.reason.reason === 'string' && reason.reason.reason.startsWith(FALLBACK_REASON_PREFIX)
}

function permanent(error) {
  return error !== null && typeof error === 'object' && error.retryable === false
}

export async function sendMessage({
  lookup, target, message, from, signal, attempts = DELIVERY_ATTEMPTS, retryMs = DELIVERY_RETRY_MS,
  waitMs = SERVICE_WAIT_MS, pollMs = SERVICE_POLL_MS, onWait,
}) {
  const deadline = Date.now() + waitMs
  const missing = `no service named ${target.via} is running`
  let waiting = false
  let error
  let tried = 0
  while (tried < attempts) {
    if (signal?.aborted) return { status: 'stopped', attempts: tried, error: error ?? 'stopped before sending' }
    let service
    try {
      service = lookup(target.via)
    } catch {
      service = undefined
    }
    if (service === undefined || service === null) {
      error = missing
      if (Date.now() >= deadline) {
        return { status: 'unavailable', attempts: tried, error: waitMs > 0 ? `${error} (waited ${minutes(waitMs)})` : error }
      }
      if (!waiting) {
        waiting = true
        onWait?.(error)
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal)
      continue
    }
    if (typeof service.send !== 'function') {
      return { status: 'failed', attempts: tried + 1, error: `service ${target.via} has no send method` }
    }
    tried++
    try {
      await service.send({ to: target.to, text: message.text, files: [...message.files], from: { ...from } })
      return { status: 'sent', attempts: tried }
    } catch (caught) {
      error = describe(caught)
      if (permanent(caught)) return { status: 'failed', attempts: tried, error }
    }
    if (tried < attempts) await sleep(retryMs[Math.min(tried - 1, retryMs.length - 1)] ?? 0, signal)
  }
  return { status: 'failed', attempts, error }
}

function minutes(ms) {
  const count = Math.round(ms / 60_000)
  return count >= 1 ? `${count} min` : `${Math.round(ms / 1000)} s`
}

function sleep(ms, signal) {
  return new Promise((done) => {
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      done()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}

function describe(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}
