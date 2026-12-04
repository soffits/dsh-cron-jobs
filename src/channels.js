import { runCommand } from './command.js'

export const COMMAND_CHANNEL = 'command'
export const COMMAND_TIMEOUT_MS = 5 * 60_000
const STDERR_LINES = 10
const NOT_RUNNABLE = new Set([126, 127])

export function commandChannel({ cwd, run = runCommand, env = process.env, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return {
    async send({ to, text, files, from }) {
      if (!to) throw permanent('the command channel needs the command line as the address (`to`)')
      const childEnv = { ...env, DSH_CRON_JOB: from?.job ?? '' }
      if (from?.sessionId) childEnv.DSH_SESSION_ID = from.sessionId
      else delete childEnv.DSH_SESSION_ID
      const result = await run({ command: to, cwd, timeoutMs, env: childEnv, input: `${JSON.stringify({ to, text, files, from })}\n` })
      if (result.ok) return
      const how = result.error !== undefined ? `could not run: ${result.error}`
        : result.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s`
          : result.signal ? `killed by ${result.signal}` : `exit ${result.exitCode}`
      const stderr = (result.stderr ?? '').trim().split('\n').slice(-STDERR_LINES).join('\n')
      const error = new Error(`delivery command failed (${how})${stderr ? `: ${stderr}` : ''}`)
      if (result.error !== undefined || NOT_RUNNABLE.has(result.exitCode)) error.retryable = false
      throw error
    },
  }
}

export function findChannel(name, { get, cwd }) {
  if (name === COMMAND_CHANNEL) return commandChannel({ cwd })
  try {
    return get(name)
  } catch {
    return undefined
  }
}

export function channelProblem(target, get) {
  if (target.via === COMMAND_CHANNEL) return target.to ? undefined : 'the command channel needs a command: "command:<command line>"'
  const channel = findChannel(target.via, { get })
  return typeof channel?.send === 'function' ? undefined : `no running service ${JSON.stringify(target.via)} can deliver messages`
}

function permanent(message) {
  const error = new Error(message)
  error.retryable = false
  return error
}
