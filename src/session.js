import { randomUUID } from 'node:crypto'
import { finalAnswer } from './deliver.js'

export async function openAgentSession(ctx, { text, messageId, principal, title, agentPreset, cwd, model }, logger, wait = {}) {
  const { sessionController: controller, sessions, agents, workspaceRegistry, sessionTitle, llm } = await sessionServices(ctx, {
    required: ['sessionController', 'sessions', ...(model !== undefined ? ['llm'] : [])],
    optional: ['agents', 'workspaceRegistry', 'sessionTitle'],
  }, wait)
  if (controller === undefined || sessions === undefined) {
    throw new Error('this host cannot create sessions (no sessionController service)')
  }
  const open = async () => {
    if (model !== undefined) await checkModel(llm, model)
    const { sessionId } = await controller.create({
      ...(cwd ? { cwd } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    })
    const resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    const { agent } = resolved
    if (model !== undefined) agent.model.select({ ...model })

    await joinWorkspace(workspaceRegistry, sessionId, cwd, logger)
    nameSession(sessionTitle, agent, title, logger)

    agent.followup(userMessage(text, messageId, principal))
    if (!await sessions.flush(agent.session)) {
      throw new Error('session persistence did not acknowledge the message')
    }
    return sessionId
  }
  return agents === undefined ? open() : agents.withoutInitiator(open)
}

export async function deliverToSession(ctx, { sessionId, text, messageId, principal, mayUnarchive = false, ignoreHold = false }, wait = {}) {
  const { sessionController: controller, sessions, agents, workspaceRegistry: registry } = await sessionServices(ctx, {
    required: ['sessionController', 'sessions'],
    optional: ['agents', 'workspaceRegistry'],
  }, wait)
  if (controller === undefined || sessions === undefined) {
    throw new Error('this host cannot resume sessions (no sessionController service)')
  }
  const deliver = async () => {
    const resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    const { agent } = resolved
    const hold = ignoreHold ? undefined : userHold(registry, sessionId, agent.session)
    if (hold !== undefined) throw new Error(`the session is in use (${hold})`)
    const archived = registry?.archivedSessionIds?.includes(sessionId) === true
    if (archived) {
      if (!mayUnarchive) throw new Error('the session is archived')
      await registry.unarchiveSession(sessionId)
    }
    const queued = agent.status !== undefined && agent.status !== 'idle'
    agent.followup(userMessage(text, messageId, principal))
    if (!await sessions.flush(agent.session)) {
      throw new Error('session persistence did not acknowledge the message')
    }
    return { sessionId, queued, unarchived: archived }
  }
  return agents === undefined ? deliver() : agents.withoutInitiator(deliver)
}

export const NON_PERSON_PRINCIPAL_KINDS = Object.freeze(['dsh-session', 'cron-job', 'external'])

export function sentByPerson(source) {
  return source?.kind === 'user' && !NON_PERSON_PRINCIPAL_KINDS.includes(source.principal?.kind)
}

export function userHold(registry, sessionId, session) {
  if (registry?.pinnedSessionIds?.includes(sessionId)) return 'pinned'
  if (session?.log?.some(event => event.type === 'user/message' && sentByPerson(event.data?.source))) {
    return 'taken over by a person'
  }
  return undefined
}

export const ARCHIVE_RETRY_MS = 5000
export const ARCHIVE_ATTEMPTS = 60

export async function archiveWhenIdle(ctx, sessionId, {
  signal, isLatest = () => true, lock = fn => fn(), retryMs = ARCHIVE_RETRY_MS, attempts = ARCHIVE_ATTEMPTS,
  serviceWaitMs = SERVICE_WAIT_MS,
} = {}) {
  const controller = await hostService(ctx, 'sessionController', { signal, waitMs: serviceWaitMs })
  const registry = await hostService(ctx, 'workspaceRegistry', { signal, waitMs: serviceWaitMs })
  if (signal?.aborted) return { archive: 'pending' }
  if (controller === undefined || registry === undefined) {
    return { archive: 'kept', note: 'this host has no workspace archive' }
  }
  for (let attempt = 1; ; attempt++) {
    const resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) return { archive: 'kept', note: `session not found: ${describe(resolved.error)}` }
    const { agent } = resolved
    await agent.whenIdle().catch(() => {})
    if (signal?.aborted) return { archive: 'pending' }
    if (turnCutByShutdown(agent.session?.log ?? [])) return { archive: 'kept', note: 'its turn was cut off by a harness stop' }
    const result = await lock(async () => {
      if (!isLatest()) return { archive: 'superseded' }
      const hold = userHold(registry, sessionId, agent.session)
      if (hold !== undefined) return { archive: 'kept', note: hold }
      try {
        await registry.archiveSession(sessionId)
        return { archive: 'archived' }
      } catch (error) {
        if (error?.name !== 'WorkspaceActiveSessionError' || attempt >= attempts) {
          return { archive: 'kept', note: `not archived: ${describe(error)}` }
        }
        return undefined
      }
    })
    if (result !== undefined) return result
    await sleep(retryMs, signal)
    if (signal?.aborted) return { archive: 'pending' }
  }
}

export function turnCutByShutdown(log) {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (log[i]?.type === 'turn/start') return false
    if (log[i]?.type !== 'turn/end') continue
    const reason = log[i].data?.reason
    const kind = reason?.kind === 'aborted' ? reason.reason?.kind : reason?.kind
    return kind === 'disposed' || kind === 'interrupted'
  }
  return false
}

export const ANSWER_RETRY_MS = 5000
export const ANSWER_ATTEMPTS = 120

export async function waitForAnswer(ctx, sessionId, messageId, {
  signal, retryMs = ANSWER_RETRY_MS, attempts = ANSWER_ATTEMPTS, serviceWaitMs = SERVICE_WAIT_MS,
}) {
  const controller = await hostService(ctx, 'sessionController', { signal, waitMs: serviceWaitMs })
  if (signal?.aborted) return { pending: true }
  if (controller === undefined) return { error: 'this host cannot read sessions (no sessionController service)' }
  for (let attempt = 1; ; attempt++) {
    const resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) return { error: `session not found: ${describe(resolved.error)}` }
    const { agent } = resolved
    await agent.whenIdle().catch(() => {})
    if (signal?.aborted) return { pending: true }
    const answer = finalAnswer(agent.session?.log ?? [], messageId)
    if (answer.done) return { text: answer.text ?? '', reason: answer.reason, ...(answer.cause ? { cause: answer.cause } : {}), ...(answer.failure ? { failure: answer.failure } : {}) }
    if (attempt >= attempts) return { error: 'the prompt never reached a finished turn' }
    await sleep(retryMs, signal)
    if (signal?.aborted) return { pending: true }
  }
}

export const SERVICE_WAIT_MS = 120_000
const SERVICE_POLL_MS = 500

export async function hostService(ctx, name, { signal, waitMs = SERVICE_WAIT_MS, pollMs = SERVICE_POLL_MS } = {}) {
  const deadline = Date.now() + waitMs
  for (;;) {
    const service = ctx.get(name)
    if (service !== undefined || signal?.aborted || Date.now() >= deadline) return service
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal)
  }
}

export const OPTIONAL_SERVICE_WAIT_MS = 10_000

export async function sessionServices(ctx, { required, optional = [] }, { signal, waitMs = SERVICE_WAIT_MS, optionalWaitMs = OPTIONAL_SERVICE_WAIT_MS, pollMs } = {}) {
  const read = (names, ms) => Promise.all(names.map(name => hostService(ctx, name, { signal, waitMs: ms, ...(pollMs !== undefined ? { pollMs } : {}) })))
  const found = await read(required, waitMs)
  const extra = await read(optional, found.every(service => service !== undefined) ? optionalWaitMs : 0)
  return Object.fromEntries([...required, ...optional].map((name, i) => [name, i < found.length ? found[i] : extra[i - found.length]]))
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

function describe(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}

export function userMessage(text, id = randomUUID(), principal) {
  return deepFreeze({
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'schedule', ...(principal ? { principal: { ...principal } } : {}) },
  })
}

export class ModelUnavailableError extends Error {
  constructor(model, reason) {
    super(`model ${model.provider}/${model.model} is not available: ${reason}`)
    this.name = 'ModelUnavailableError'
    this.code = 'MODEL_UNAVAILABLE'
    this.model = { provider: model.provider, model: model.model }
  }
}

async function checkModel(llm, model) {
  if (llm === undefined) throw new Error('this host cannot select models (no llm service)')
  try {
    await llm.resolveCallConfig({ ...model })
  } catch (error) {
    throw new ModelUnavailableError(model, error instanceof Error ? error.message : String(error))
  }
}

export async function modelAvailable(ctx, model) {
  const llm = ctx.get('llm')
  if (llm === undefined) return false
  try {
    await checkModel(llm, model)
    return true
  } catch {
    return false
  }
}

async function joinWorkspace(registry, sessionId, cwd, logger) {
  if (registry === undefined || !cwd) return
  try {
    await (await registry.resolveByPath(cwd))?.attachSession(sessionId)
  } catch (error) {
    logger.warn('session %s did not join the workspace at %s: %s', sessionId, cwd, String(error))
  }
}

function nameSession(titles, agent, title, logger) {
  if (titles === undefined) return
  try {
    titles.rename(agent.session, title)
  } catch (error) {
    logger.warn('session %s was not named: %s', agent.id, String(error))
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
