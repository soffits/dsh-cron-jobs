import { Config } from './src/config.js'
import { runCommand } from './src/command.js'
import { archiveWhenIdle, deliverToSession, modelAvailable, openAgentSession, waitForAnswer } from './src/session.js'
import { sendMessage } from './src/deliver.js'
import { channelProblem, findChannel } from './src/channels.js'
import { CronJobs } from './src/controller.js'
import { createRunLog } from './src/runlog.js'
import { openHistory } from './src/history.js'
import { createRoutes, createRpcHandler } from './src/rpc.js'
import { createEventSpool } from './src/spool.js'
import { defaultEventDir, defaultWatcherStateRoot } from './src/events.js'
import { defaultRequestDir, handleRequest } from './src/requests.js'

const TURN_CHANNELS = Object.freeze({ 'turn/start': 'dsh.turn.started', 'turn/end': 'dsh.turn.ended' })

const STARTED = Symbol.for('@soffits/dsh-cron-jobs/started')

export const name = 'dsh-cron-jobs'
export const inject = ['storageDomain']
export { Config }

export function apply(ctx, config) {
  const logger = ctx.logger('cron-jobs')
  let current

  ctx.provide?.('cronJobs', Object.freeze({ controller: () => current }))
  let started = Promise.resolve()

  ctx.inject?.(['restartResume'], (sub) => {
    const drop = sub.restartResume?.claim('cron-job', async (turn) => {
      await started
      return current ? current.continueCut(turn) : { continued: false, why: 'the scheduler is not running' }
    })
    if (drop) sub.effect(() => drop)
  })

  ctx.effect(() => {
    const controller = new AbortController()
    let jobs
    let history
    let spool
    let requests
    const ready = (async () => {
      history = await openHistory(ctx.storageDomain, {
        limit: config.historyRecords, logger, signal: controller.signal,
      })
      if (controller.signal.aborted) return
      const record = createRunLog(config.runLog || undefined, logger)
      jobs = new CronJobs({
        jobs: config.jobs ?? [],
        logger,
        run: runCommand,
        wake: request => openAgentSession(ctx, request, logger, { signal: controller.signal }),
        reuse: request => deliverToSession(ctx, request, { signal: controller.signal }),
        settle: (sessionId, options) => archiveWhenIdle(ctx, sessionId, options),
        send: (target, message, from, { cwd, ...options } = {}) => sendMessage({
          lookup: name => findChannel(name, { get: service => ctx.get(service), cwd }), target, message, from, signal: controller.signal, ...options,
        }),
        answer: (sessionId, messageId, options) => waitForAnswer(ctx, sessionId, messageId, options),
        available: model => modelAvailable(ctx, model),
        defaults: {
          agentCwd: config.defaultAgentCwd || undefined,
          autoArchive: config.autoArchive ?? true,
          reuseWithinHours: config.reuseWithinHours ?? 0,
          deliver: config.deliver,
          problems: config.problems,
        },
        signal: controller.signal,
        record,
        history,
        events: config.events,
        endedRetentionHours: config.endedRetentionHours,
        watchers: config.watchers ?? [],
        watcherOptions: { stateRoot: defaultWatcherStateRoot() },
      }).start()
      current = jobs
      jobs.modelsChanged()
      if (!globalThis[STARTED]) {
        globalThis[STARTED] = true
        jobs.emit({ channel: 'dsh.started', source: 'dsh', data: { processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() } })
      }
      if (controller.signal.aborted) return
      spool = createEventSpool({
        dir: defaultEventDir(),
        handle: (input, ack) => jobs.emit(input, ack),
        onError: error => logger.warn('event inbox: %s', error instanceof Error ? error.message : String(error)),
      })
      await spool.start()
      if (controller.signal.aborted) return
      requests = createEventSpool({
        dir: defaultRequestDir(),
        handle: async (input, ack) => {
          try {
            return await handleRequest(jobs, input, { checkDeliver: target => canDeliver(ctx, target) })
          } finally {
            ack()
          }
        },
        onError: error => logger.warn('request inbox: %s', error instanceof Error ? error.message : String(error)),
      })
      await requests.start()
    })().catch(error => logger.error('cron jobs not started: %s', error instanceof Error ? error.message : String(error)))
    started = ready
    return async () => {
      current = undefined
      await spool?.stop()
      await requests?.stop()
      const stopping = jobs?.stop()
      controller.abort()
      await ready
      await spool?.stop()
      await requests?.stop()
      await (stopping ?? jobs?.stop())
      await history?.close()
    }
  }, 'cron-jobs.schedule()')

  ctx.on?.('session/event', (session, event) => {
    const channel = TURN_CHANNELS[event?.type]
    if (channel === undefined || current?.listensTo(channel) !== true) return
    try {
      current.emit({ channel, source: 'dsh', data: { sessionId: session?.id } })
    } catch (error) {
      logger.warn('%s not emitted: %s', channel, error instanceof Error ? error.message : String(error))
    }
  })

  ctx.on?.('llm/adapters-updated', () => current?.modelsChanged())

  ctx.inject(['connection', 'webServer'], (sub) => {
    for (const route of createRoutes(createRpcHandler(() => current))) sub.connection.fetch.register(route)
  })
}

function canDeliver(ctx, target) {
  return channelProblem(target, name => ctx.get(name))
}
