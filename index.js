/**
 * DeepSeek Harness Host plugin: run shell commands on cron schedules inside
 * the Host process, and optionally open an agent session when a gate
 * command's output asks for one. Run history and pause state are kept in
 * DSH's storage domain service, as are jobs created with the model-facing
 * tools (tools.js), which reach the running scheduler through the
 * `cronJobs` service provided here. The "Cron tasks" Web page (client.js)
 * reads and controls jobs over authenticated routes on DSH's /api channel.
 * Results are delivered through whichever service a job's delivery target
 * names, looked up with `ctx.get()` when a result is ready (src/deliver.js).
 * Events from the inbox directory (src/spool.js, bin/dsh-cron-event.js) and
 * from supervised watchers (src/watchers.js) start the jobs subscribed to
 * their channel (src/events.js).
 */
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

/** Built-in events for a session's turns (DSH's `session/event` types `turn/start` and `turn/end`). */
const TURN_CHANNELS = Object.freeze({ 'turn/start': 'dsh.turn.started', 'turn/end': 'dsh.turn.ended' })

/** Set once per DSH process, so `dsh.started` means a DSH start, not a plugin reload. */
const STARTED = Symbol.for('@soffits/dsh-cron-jobs/started')

export const name = 'dsh-cron-jobs'
export const inject = ['storageDomain']
export { Config }

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ jobs: import('./src/job.js').Job[], watchers?: object[], events?: { coalesceSeconds?: number, maxRunsPerHour?: number }, runLog?: string, historyRecords?: number, endedRetentionHours?: number, defaultAgentCwd?: string, autoArchive?: boolean, reuseWithinHours?: number, deliver?: { via?: string, to?: string }, problems?: { channel?: string, deliver?: { via?: string, to?: string } | false } }} config
 */
export function apply(ctx, config) {
  const logger = ctx.logger('cron-jobs')
  let current

  // The tools plugin looks this up at call time; `controller()` is undefined
  // while the jobs start or stop.
  ctx.provide?.('cronJobs', Object.freeze({ controller: () => current }))
  // Resolves once the jobs of the current effect have started (or failed to).
  let started = Promise.resolve()

  // dsh-restart-resume finds every turn a DSH restart cut off, in DSH's log,
  // and hands back the ones a job started: rerun policy and delivery are ours.
  // Only this claim depends on it, so the scheduler runs with or without it.
  ctx.inject?.(['restartResume'], (sub) => {
    const drop = sub.restartResume?.claim('cron-job', async (turn) => {
      await started
      return current ? current.continueCut(turn) : { continued: false, why: 'the scheduler is not running' }
    })
    if (drop) sub.effect(() => drop)
  })

  ctx.effect(() => {
    // Aborting stops commands still running when the plugin unloads.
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
        // Both wait for session services DSH has not registered yet (a run at startup).
        wake: request => openAgentSession(ctx, request, logger, { signal: controller.signal }),
        reuse: request => deliverToSession(ctx, request, { signal: controller.signal }),
        settle: (sessionId, options) => archiveWhenIdle(ctx, sessionId, options),
        // The channel is found by name at send time, so it may load after
        // this plugin, reload, or be missing for a while (the delivery waits).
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
      // Once per process: jobs waiting for a DSH restart run now.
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
      // Declared sets from dsh-cron-apply (src/declared.js), one request at a time.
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
      // Stop reading events and requests first, so none reaches a stopping scheduler.
      await spool?.stop()
      await requests?.stop()
      // Stop the timers first so no new run starts with an aborted signal.
      const stopping = jobs?.stop()
      controller.abort()
      await ready
      await spool?.stop()
      await requests?.stop()
      // Let ended runs save their outcome before the storage closes.
      await (stopping ?? jobs?.stop())
      await history?.close()
    }
  }, 'cron-jobs.schedule()')

  // A turn starting or ending in any session is an event, so a view of what is running follows the sessions
  // instead of polling them. Sent only while a job listens, so the run log gets no line for each turn.
  ctx.on?.('session/event', (session, event) => {
    const channel = TURN_CHANNELS[event?.type]
    if (channel === undefined || current?.listensTo(channel) !== true) return
    try {
      current.emit({ channel, source: 'dsh', data: { sessionId: session?.id } })
    } catch (error) {
      logger.warn('%s not emitted: %s', channel, error instanceof Error ? error.message : String(error))
    }
  })

  // A route to a model came or went (an adapter registered): events held for one that was missing run now, and a note
  // that a route is back is sent. The same check runs once at start, for what an earlier copy of the plugin held.
  ctx.on?.('llm/adapters-updated', () => current?.modelsChanged())

  // The Web page's routes; present only in hosts that serve the Web GUI.
  // Exact /api Fetch routes, not connection.rpc.handle: see src/rpc.js.
  ctx.inject(['connection', 'webServer'], (sub) => {
    for (const route of createRoutes(createRpcHandler(() => current))) sub.connection.fetch.register(route)
  })
}

/** Why a declared job's delivery target can't be used now, or undefined when its channel can send. */
function canDeliver(ctx, target) {
  return channelProblem(target, name => ctx.get(name))
}
