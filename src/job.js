import { randomUUID } from 'node:crypto'
import { decideWake } from './wake.js'
import { commandResultText, cutOff, deliveryTarget, describeTarget, messageFromText, resolveDelivery, turnFailure } from './deliver.js'
import { buildAgentPrompt, buildRerunPrompt, formatLocalTime, sessionTitle } from './prompt.js'
import { HISTORY_TAIL_CHARS } from './history.js'
import { batchSummary, eventInput } from './events.js'

export const LOG_TAIL_CHARS = 400

const NO_HISTORY = {
  begin: async () => undefined,
  finish: async () => {},
  update: async () => {},
  runs: () => [],
}

const HOUR_MS = 3600 * 1000

export function isGated(job) {
  return typeof job.agent?.prompt === 'string' && job.agent.prompt.trim() !== ''
}

export function hasCommand(job) {
  return typeof job.command === 'string' && job.command.trim() !== ''
}

export function jobKind(job) {
  if (hasCommand(job)) return isGated(job) ? 'gate' : 'command'
  return isGated(job) ? 'agent' : undefined
}

export function jobKey(job) {
  return job.id ?? job.name
}

export function agentModel(job) {
  const provider = job.agent?.model?.provider?.trim()
  const model = job.agent?.model?.model?.trim()
  if (!provider || !model) return undefined
  const reasoningEffort = job.agent.model.reasoningEffort?.trim()
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

export function agentSettings(job, defaults = {}) {
  const cwd = job.agent?.cwd || defaults.agentCwd || job.cwd || undefined
  return {
    ...(cwd ? { cwd } : {}),
    autoArchive: job.agent?.autoArchive ?? defaults.autoArchive ?? false,
    reuseWithinHours: job.agent?.reuseWithinHours ?? defaults.reuseWithinHours ?? 0,
  }
}

export class JobRunner {
  constructor(job, { run, wake, reuse, keepSession, settle, send, answer, onTurnEnd, reportProblem, holdEvents, routeDown, defaults = {}, logger, signal, record = async () => {}, history = NO_HISTORY, now = () => new Date() }) {
    this.job = job
    this.send = send
    this.answer = answer
    this.onTurnEnd = onTurnEnd
    this.reuse = reuse
    this.keepSession = keepSession
    this.settle = settle
    this.defaults = defaults
    this.reportProblem = reportProblem
    this.holdEvents = holdEvents
    this.routeDown = routeDown
    this.latestRun = new Map()
    this.locks = new Map()
    this.settling = new Set()
    this.record = record
    this.history = history
    this.run = run
    this.wake = wake
    this.logger = logger
    this.signal = signal
    this.now = now
    this.running = false
    this.current = null
    this.turns = new Set()
  }

  get working() {
    return this.running || this.turns.size > 0
  }

  async tick({ trigger = 'schedule', events, rerunOf } = {}) {
    const { job, logger } = this
    if (this.running) {
      logger.warn('[%s] previous run still going; skipping this tick', job.name)
      await this.record({ time: this.now().toISOString(), job: job.name, event: 'skipped' })
      return { status: 'skipped' }
    }
    if (trigger === 'schedule' && this.turns.size > 0) {
      const [turn] = this.turns
      logger.warn('[%s] session %s is still working on the previous run; skipping this tick', job.name, turn.sessionId)
      await this.record({ time: this.now().toISOString(), job: job.name, event: 'skipped', reason: 'session-working', sessionId: turn.sessionId })
      return { status: 'skipped' }
    }
    this.running = true
    const firedAt = this.now()
    const summary = events ? batchSummary(events) : undefined
    this.current = { startedAt: firedAt.toISOString(), trigger, ...(summary ? { events: summary } : {}), ...(rerunOf ? { rerunOf: rerunOf.id } : {}) }
    let result
    let outcome = { status: 'failed' }
    let thrown
    let runId
    try {
      logger.info('[%s] start%s', job.name, rerunOf ? ` (rerun of the run started ${rerunOf.startedAt})` : trigger === 'manual' ? ' (run now)' : summary ? ` (${summary.count} event(s) on ${summary.channels.join(', ')})` : '')
      await this.record({ time: firedAt.toISOString(), job: job.name, event: 'start', ...(trigger !== 'schedule' ? { trigger } : {}), ...(summary ? { events: summary } : {}), ...(rerunOf ? { rerunOf: rerunOf.id } : {}) })
      runId = await this.history.begin(jobKey(job), { trigger, startedAt: firedAt.toISOString(), ...(summary ? { events: summary } : {}), ...(rerunOf ? { rerunOf: rerunOf.id } : {}) })
      if (rerunOf) {
        await this.history.update(jobKey(job), rerunOf.id, { rerun: { status: 'started', at: firedAt.toISOString(), runId } })
        outcome = await this.continueRun(rerunOf)
      } else {
        outcome = await this.runOnce(firedAt, r => { result = r }, { trigger, events })
      }
      if (outcome.status === 'woke' && outcome.messageId && outcome.sessionId && this.answer !== undefined) {
        outcome = { ...outcome, turn: { status: 'pending', messageId: outcome.messageId } }
      }
      if (outcome.status === 'wake-failed' && outcome.unavailable && events && !rerunOf) this.holdEvents?.(events, outcome.unavailable)
      outcome = await this.deliverResult(outcome, result, { rerun: rerunOf !== undefined, runId })
      return outcome
    } catch (error) {
      thrown = describeError(error)
      throw error
    } finally {
      const endedAt = this.now()
      await this.record({
        time: endedAt.toISOString(),
        job: job.name,
        event: 'end',
        status: outcome.status,
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        ...(outcome.delivery ? { delivery: outcome.delivery.status } : {}),
        ...(thrown ? { error: thrown } : {}),
        ...(result ? {
          outcome: describeOutcome(result, job),
          exitCode: result.exitCode ?? null,
          durationMs: result.durationMs,
          stdoutTail: tail(result.stdout ?? ''),
          stderrTail: tail(result.stderr ?? ''),
        } : {}),
      })
      if (runId !== undefined) {
        await this.history.finish(jobKey(job), runId, {
          status: outcome.status,
          endedAt: endedAt.toISOString(),
          durationMs: result?.durationMs ?? (endedAt.getTime() - firedAt.getTime()),
          sessionId: outcome.sessionId,
          sessionOpenedAt: outcome.sessionOpenedAt,
          reused: outcome.reused,
          queued: outcome.queued,
          reuseNote: outcome.reuseNote,
          targeted: outcome.targeted,
          turn: outcome.turn,
          archive: outcome.archive,
          delivery: outcome.delivery,
          error: thrown ?? outcome.error ?? result?.error,
          ...(result ? {
            outcome: describeOutcome(result, job),
            exitCode: result.exitCode ?? null,
            stdoutTail: tail(result.stdout ?? '', HISTORY_TAIL_CHARS),
            stderrTail: tail(result.stderr ?? '', HISTORY_TAIL_CHARS),
          } : {}),
        })
      }
      this.running = false
      this.current = null
      if (outcome.archive === 'pending' && runId !== undefined) this.watchArchive(outcome.sessionId, runId)
      if (runId !== undefined) {
        const delivery = outcome.delivery?.status === 'pending' ? outcome.delivery : undefined
        if (outcome.turn?.status === 'pending') this.watchTurn(outcome.sessionId, runId, outcome.turn.messageId, delivery)
        else if (delivery?.message !== undefined) this.watchDelivery(outcome.sessionId, runId, delivery)
      }
    }
  }

  deliveryTarget(options) {
    if (this.send === undefined) return undefined
    return resolveDelivery(this.job, this.defaults.deliver, options)
  }

  async deliverResult({ messageId, ...outcome }, result, { rerun = false, runId } = {}) {
    const { job } = this
    if (outcome.status === 'woke') {
      const target = this.deliveryTarget()
      if (target === undefined || outcome.turn?.status !== 'pending') return outcome
      return { ...outcome, delivery: { status: 'pending', via: target.via, to: target.to } }
    }
    let text
    let problem
    if (outcome.status === 'wake-failed') {
      problem = rerun ? 'rerun-failed' : 'wake-failed'
      text = rerun
        ? `⚠️ ${job.name}: the run cut off by a DSH restart could not run again: ${outcome.error}`
        : `⚠️ ${job.name}: could not wake the agent: ${outcome.error}`
    }
    else if (result !== undefined && !result.aborted && (outcome.status === 'done' || outcome.status === 'failed')) {
      text = commandResultText(job, result)
      if (!result.ok) problem = isGated(job) ? 'gate-failed' : 'command-failed'
    }
    else return outcome
    const target = problem === undefined ? this.deliveryTarget() : this.problemTarget(problem, text, outcome, result)
    if (target === undefined) return outcome
    const where = { via: target.via, to: target.to }
    const plain = messageFromText(text, job.cwd || undefined)
    if (plain === undefined) return { ...outcome, delivery: { status: 'silent', ...where } }
    const since = problem === 'wake-failed' && outcome.unavailable ? this.routeDown?.(outcome.unavailable, target, job.name) : undefined
    const routeNote = since !== undefined ? { kind: 'model-route-unavailable', state: 'open', provider: outcome.unavailable.provider, model: outcome.unavailable.model, since } : undefined
    const marker = routeNote ?? (problem === undefined ? undefined : { kind: problem })
    const message = marker ? { ...plain, problem: marker } : plain
    const delivery = await this.deliverMessage(target, message, { runId, waitMs: 0 })
    return { ...outcome, delivery: delivery.status === 'pending' ? { ...delivery, message } : delivery }
  }

  problemTarget(kind, text, outcome, result, current = this.current) {
    const { job } = this
    const handled = this.reportProblem?.({
      kind,
      job: job.name,
      jobId: jobKey(job),
      trigger: current?.rerunOf ? 'rerun' : current?.trigger ?? 'schedule',
      ...(current?.startedAt ? { startedAt: current.startedAt } : {}),
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(result ? { exitCode: result.exitCode ?? null } : {}),
      text,
    }, current?.events?.channels ?? []) === true
    const routed = deliveryTarget(this.defaults.problems?.deliver)
    if (routed === undefined) return this.deliveryTarget({ problem: true })
    if (routed === false) return handled ? undefined : this.deliveryTarget({ problem: true })
    return this.send === undefined ? undefined : routed
  }

  async deliverMessage(target, { problem, ...message }, { sessionId, runId, waitMs, onWait }) {
    const { job, logger } = this
    const cwd = (sessionId ? agentSettings(job, this.defaults).cwd : job.cwd) || undefined
    const from = { job: job.name, jobId: jobKey(job), ...(sessionId ? { sessionId } : {}), ...(runId ? { runId } : {}), ...(problem ? { problem } : {}) }
    const sent = await this.send(target, message, from, {
      ...(cwd ? { cwd } : {}), ...(waitMs !== undefined ? { waitMs } : {}), ...(onWait ? { onWait } : {}),
    })
    const where = describeTarget(target)
    const pending = sent.status === 'stopped' || (sent.status === 'unavailable' && waitMs === 0)
    const status = sent.status === 'sent' ? 'sent' : pending ? 'pending' : 'failed'
    if (status === 'sent') logger.info('[%s] delivered the result to %s', job.name, where)
    else if (status === 'pending') logger.info('[%s] result for %s not sent yet: %s', job.name, where, sent.error)
    else logger.warn('[%s] result not delivered to %s after %s attempt(s): %s', job.name, where, sent.attempts, sent.error)
    return {
      status,
      via: target.via,
      to: target.to,
      ...(status === 'pending' ? {} : { attempts: sent.attempts, at: this.now().toISOString() }),
      ...(sent.error ? { error: sent.error } : {}),
    }
  }

  watchDelivery(sessionId, runId, pending) {
    return this.background(this.deliveryWork(sessionId, runId, pending, () => this.sendPending(sessionId, runId, pending, pending.message)))
  }

  watchTurn(sessionId, runId, messageId, pending) {
    const { job, logger } = this
    const turn = { sessionId, messageId }
    this.turns.add(turn)
    const work = async () => {
      let answer
      try {
        answer = await this.answer(sessionId, messageId, { signal: this.signal })
      } finally {
        this.turns.delete(turn)
        this.onTurnEnd?.()
      }
      if ('pending' in answer || this.signal?.aborted) return undefined
      const cut = 'text' in answer && cutOff(answer)
      const reason = 'error' in answer ? 'error' : answer.reason
      await this.history.update(jobKey(job), runId, { turn: { status: cut ? 'cut-off' : 'ended', messageId, ...(reason ? { reason } : {}) } })
      let delivery
      const failure = turnFailure(answer)
      if (failure !== undefined) {
        logger.warn('[%s] the turn in session %s failed: %s', job.name, sessionId, failure)
        delivery = await this.deliverTurnFailure(sessionId, runId, failure, pending)
      } else if (pending === undefined) {
        delivery = undefined
      } else {
        const message = cut ? undefined : messageFromText(answer.text, agentSettings(job, this.defaults).cwd)
        if (message === undefined) {
          const ended = cut ? `turn cut off: ${answer.cause}` : answer.reason && answer.reason !== 'completed' ? `turn ended: ${answer.reason}` : undefined
          delivery = { status: 'silent', via: pending.via, to: pending.to ?? '', at: this.now().toISOString(), ...(ended ? { error: ended } : {}) }
          logger.info('[%s] nothing to deliver from session %s', job.name, sessionId)
        } else {
          delivery = await this.sendPending(sessionId, runId, pending, message)
        }
      }
      if (cut) await this.markCutOff(sessionId, runId)
      return delivery
    }
    if (pending === undefined) {
      return this.background(work().then(async (delivery) => {
        if (delivery === undefined) return
        await this.history.update(jobKey(job), runId, { delivery })
        await this.logDelivery(sessionId, delivery, delivery)
      }).catch((error) => {
        logger.warn('[%s] turn in session %s not watched: %s', job.name, sessionId, describeError(error))
      }))
    }
    return this.background(this.deliveryWork(sessionId, runId, pending, work))
  }

  async deliverTurnFailure(sessionId, runId, failure, pending) {
    const { job } = this
    const run = this.history.runs(jobKey(job)).find(saved => saved.id === runId)
    const text = `⚠️ ${job.name}: its turn in session ${sessionId} failed: ${failure}`
    const target = this.problemTarget('turn-failed', text, { sessionId, error: failure }, undefined, run)
    if (target === undefined) {
      return pending === undefined ? undefined : { status: 'silent', via: pending.via, to: pending.to ?? '', at: this.now().toISOString(), error: failure }
    }
    return this.sendPending(sessionId, runId, { ...pending, status: 'pending', via: target.via, to: target.to }, { text, files: [], problem: { kind: 'turn-failed' } })
  }

  async deliveryWork(sessionId, runId, pending, work) {
    const { job, logger } = this
    const target = { via: pending.via, to: pending.to ?? '' }
    try {
      const delivery = await work()
      if (delivery === undefined) return
      await this.history.update(jobKey(job), runId, { delivery })
      await this.logDelivery(sessionId, target, delivery)
    } catch (error) {
      logger.warn('[%s] delivery from session %s failed: %s', job.name, sessionId, describeError(error))
      if (!this.signal?.aborted) await this.history.update(jobKey(job), runId, { delivery: { status: 'failed', ...target, at: this.now().toISOString(), error: describeError(error) } })
    }
  }

  async sendPending(sessionId, runId, pending, message) {
    const { job, logger } = this
    const target = { via: pending.via, to: pending.to ?? '' }
    const onWait = (error) => {
      logger.warn('[%s] %s; waiting for it to deliver the result', job.name, error)
      this.history.update(jobKey(job), runId, { delivery: { ...pending, error } })
        .then(() => this.logDelivery(sessionId, target, { status: 'waiting', error })).catch(() => {})
    }
    const delivery = await this.deliverMessage(target, message, { sessionId, runId, onWait })
    if (delivery.status === 'pending') {
      await this.history.update(jobKey(job), runId, { delivery: { ...pending, message } })
      await this.logDelivery(sessionId, target, { status: 'pending', error: `${delivery.error}; left for the next start` })
      return undefined
    }
    return delivery
  }

  logDelivery(sessionId, target, delivery) {
    return this.record({
      time: this.now().toISOString(), job: this.job.name, event: 'delivery', ...(sessionId ? { sessionId } : {}),
      status: delivery.status, via: target.via, to: target.to, ...(delivery.error ? { error: delivery.error } : {}),
    })
  }

  background(promise) {
    const watch = promise.finally(() => this.settling.delete(watch))
    this.settling.add(watch)
    return watch
  }

  async markCutOff(sessionId, runId) {
    const { job, logger } = this
    const run = this.history.runs(jobKey(job)).find(saved => saved.id === runId)
    const time = this.now().toISOString()
    if (run?.rerun !== undefined) return
    if (run?.rerunOf !== undefined) {
      const note = 'a rerun is not run again'
      await this.history.update(jobKey(job), runId, { rerun: { status: 'skipped', at: time, note } })
      await this.record({ time, job: job.name, event: 'rerun-skipped', runId, sessionId, note })
      logger.warn('[%s] the rerun in session %s was cut off too; %s', job.name, sessionId, note)
      return
    }
    await this.history.update(jobKey(job), runId, { rerun: { status: 'pending' } })
    await this.record({ time, job: job.name, event: 'cut-off', runId, sessionId })
    logger.warn('[%s] the turn in session %s was cut off before it finished; it runs again once DSH is back', job.name, sessionId)
  }

  async resumeRuns() {
    for (const run of this.history.runs(jobKey(this.job))) {
      const delivery = run.delivery?.status === 'pending' ? run.delivery : undefined
      const messageId = run.turn === undefined ? delivery?.messageId : run.turn.status === 'pending' ? run.turn.messageId : undefined
      if (delivery?.message !== undefined) {
        this.watchDelivery(run.sessionId, run.id, delivery)
      } else if (messageId && run.sessionId && this.answer !== undefined) {
        this.watchTurn(run.sessionId, run.id, messageId, delivery)
      }
    }
  }

  async runOnce(firedAt, keep, { trigger = 'schedule', events } = {}) {
    const { job, logger } = this
    let result
    if (hasCommand(job)) {
      result = await this.run({
        command: job.command,
        cwd: job.cwd || undefined,
        timeoutMs: (job.timeoutSeconds ?? 0) * 1000,
        signal: this.signal,
        env: { ...process.env, DSH_CRON_TRIGGER: trigger, DSH_CRON_JOB: jobKey(job) },
        ...(events ? { input: eventInput(events) } : {}),
      })
      keep(result)
      this.logResult(result)
      if (!result.ok) return { status: 'failed' }
      if (!isGated(job)) return { status: 'done' }

      const decision = decideWake(result)
      if (!decision.wake) {
        logger.info('[%s] not waking agent: %s', job.name, decision.reason)
        return { status: 'idle' }
      }
    } else if (!isGated(job)) {
      return { status: 'failed', error: 'the job has neither a command nor a prompt' }
    }
    const localTime = formatLocalTime(firedAt, job.timeZone || undefined)
    const settings = agentSettings(job, this.defaults)
    const text = buildAgentPrompt({
      jobName: job.name,
      ...(job.source === 'tool' ? { jobId: jobKey(job) } : {}),
      prompt: job.agent.prompt,
      ...(result ? { stdout: result.stdout, droppedBytes: result.stdoutDropped } : {}),
      ...(events ? { events } : {}),
      firedAt: localTime,
      delivery: this.deliveryTarget(),
    })
    const target = job.target ?? { kind: 'new' }
    const messageId = randomUUID()
    const sent = await this.deliverPrompt({ job, target, text, messageId, settings, firedAt, localTime })
    return sent.status === 'woke' ? { ...sent, messageId } : sent
  }

  async continueRun(original) {
    const { job } = this
    if (!original.sessionId) return { status: 'wake-failed', error: 'the cut-off run has no session' }
    const settings = agentSettings(job, this.defaults)
    const target = job.target ?? { kind: 'new' }
    const text = buildRerunPrompt({
      jobName: job.name,
      ...(job.source === 'tool' ? { jobId: jobKey(job) } : {}),
      firedAt: formatLocalTime(new Date(original.startedAt), job.timeZone || undefined),
      delivery: this.deliveryTarget(),
    })
    const messageId = randomUUID()
    const archive = target.kind !== 'session' && settings.autoArchive && this.settle !== undefined ? { archive: 'pending' } : {}
    const fresh = target.kind === 'new'
    const sent = await this.sendToTarget(original.sessionId, text, {
      mayUnarchive: true,
      ignoreHold: !fresh,
      archive,
      messageId,
      fields: fresh ? { reused: true, sessionOpenedAt: original.sessionOpenedAt ?? original.startedAt } : { targeted: true },
    })
    return sent.status === 'woke' ? { ...sent, messageId } : sent
  }

  promptPrincipal() {
    const { job, current } = this
    return {
      kind: 'cron-job',
      channel: 'cron',
      id: jobKey(job),
      name: job.name,
      trigger: current?.rerunOf ? 'rerun' : current?.trigger ?? 'schedule',
      ...(current?.events?.channels?.length ? { events: [...current.events.channels] } : {}),
    }
  }

  async deliverPrompt({ job, target, text, messageId, settings, firedAt, localTime }) {
    const { logger } = this
    if (target.kind === 'session') return this.sendToTarget(target.sessionId, text, { mayUnarchive: true, messageId })

    const archive = settings.autoArchive && this.settle !== undefined ? { archive: 'pending' } : {}
    let reuseNote
    if (target.kind === 'new_once' && target.sessionId) {
      const sent = await this.sendToTarget(target.sessionId, text, { mayUnarchive: settings.autoArchive, archive, messageId })
      if (sent.status === 'woke') return sent
      reuseNote = `session ${target.sessionId} not reached: ${sent.error}`
      logger.warn('[%s] %s; opening a new session', job.name, reuseNote)
    }
    const previous = target.kind === 'new' ? this.reusableRun(settings, firedAt) : undefined
    if (previous !== undefined) {
      try {
        const sent = await this.withSessionLock(previous.sessionId, async () => {
          const delivered = await this.reuse({ sessionId: previous.sessionId, text, messageId, principal: this.promptPrincipal(), mayUnarchive: settings.autoArchive })
          this.latestRun.set(previous.sessionId, null)
          return delivered
        })
        logger.info('[%s] sent the prompt to session %s%s', job.name, previous.sessionId, sent?.queued ? ' (queued behind its current turn)' : '')
        return {
          status: 'woke',
          sessionId: previous.sessionId,
          sessionOpenedAt: previous.sessionOpenedAt ?? previous.startedAt,
          reused: true,
          ...(sent?.queued ? { queued: true } : {}),
          ...archive,
        }
      } catch (error) {
        reuseNote = `session ${previous.sessionId} not reused: ${describeError(error)}`
        logger.warn('[%s] %s; opening a new session', job.name, reuseNote)
      }
    }
    try {
      const opened = await this.wake({
        text,
        messageId,
        principal: this.promptPrincipal(),
        title: sessionTitle(job.name, localTime),
        ...(job.agent.preset ? { agentPreset: job.agent.preset } : {}),
        ...(agentModel(job) ? { model: agentModel(job) } : {}),
        ...(settings.cwd ? { cwd: settings.cwd } : {}),
      })
      const sessionId = typeof opened === 'string' ? opened : opened.sessionId
      this.latestRun.set(sessionId, null)
      logger.info('[%s] woke agent in session %s', job.name, sessionId)
      if (target.kind === 'new_once') {
        try {
          await this.keepSession?.(sessionId)
        } catch (error) {
          logger.warn('[%s] session %s not saved as the job\'s session: %s', job.name, sessionId, describeError(error))
        }
      }
      return {
        status: 'woke',
        sessionId,
        sessionOpenedAt: firedAt.toISOString(),
        ...(target.kind === 'new_once' ? { targeted: true } : {}),
        ...(reuseNote ? { reuseNote } : {}),
        ...archive,
      }
    } catch (error) {
      const reason = describeError(error)
      logger.warn('[%s] could not wake agent: %s', job.name, reason)
      return { status: 'wake-failed', error: reason, ...(error?.code === 'MODEL_UNAVAILABLE' ? { unavailable: error.model } : {}), ...(reuseNote ? { reuseNote } : {}) }
    }
  }

  async sendToTarget(sessionId, text, { mayUnarchive, ignoreHold = true, archive = {}, messageId, fields = { targeted: true } }) {
    const { job, logger } = this
    if (this.reuse === undefined) return { status: 'wake-failed', error: 'this host cannot deliver to existing sessions' }
    try {
      const sent = await this.withSessionLock(sessionId, async () => {
        const delivered = await this.reuse({ sessionId, text, messageId, principal: this.promptPrincipal(), mayUnarchive, ignoreHold })
        this.latestRun.set(sessionId, null)
        return delivered
      })
      logger.info('[%s] sent the prompt to its session %s%s', job.name, sessionId, sent?.queued ? ' (queued behind its current turn)' : '')
      return { status: 'woke', sessionId, ...fields, ...(sent?.queued ? { queued: true } : {}), ...archive }
    } catch (error) {
      const reason = describeError(error)
      logger.warn('[%s] could not send the prompt to session %s: %s', job.name, sessionId, reason)
      return { status: 'wake-failed', sessionId, error: reason }
    }
  }

  reusableRun(settings, firedAt) {
    if (!(settings.reuseWithinHours > 0) || this.reuse === undefined) return undefined
    const previous = this.history.runs(jobKey(this.job)).find(run => run.sessionId && run.status === 'woke' && !run.targeted)
    if (previous === undefined) return undefined
    const opened = Date.parse(previous.sessionOpenedAt ?? previous.startedAt)
    if (!Number.isFinite(opened)) return undefined
    const age = firedAt.getTime() - opened
    return age >= 0 && age < settings.reuseWithinHours * HOUR_MS ? previous : undefined
  }

  watchArchive(sessionId, runId) {
    const { job, logger } = this
    this.latestRun.set(sessionId, runId)
    const watch = (async () => {
      const result = await this.settle(sessionId, {
        signal: this.signal,
        isLatest: () => this.latestRun.get(sessionId) === runId,
        lock: fn => this.withSessionLock(sessionId, fn),
      })
      if (result.archive === 'pending' || this.signal?.aborted) return
      if (this.latestRun.get(sessionId) === runId) this.latestRun.delete(sessionId)
      if (result.archive === 'archived') logger.info('[%s] archived session %s', job.name, sessionId)
      else if (result.archive === 'kept') logger.info('[%s] kept session %s: %s', job.name, sessionId, result.note)
      await this.history.update(jobKey(job), runId, { archive: result.archive, archiveNote: result.note })
    })().catch((error) => {
      logger.warn('[%s] archive of session %s failed: %s', job.name, sessionId, describeError(error))
      if (!this.signal?.aborted) return this.history.update(jobKey(job), runId, { archive: 'kept', archiveNote: describeError(error) })
    }).finally(() => this.settling.delete(watch))
    this.settling.add(watch)
    return watch
  }

  async resumeArchives() {
    if (this.settle === undefined) return
    const seen = new Set()
    for (const run of this.history.runs(jobKey(this.job))) {
      if (run.archive !== 'pending' || !run.sessionId) continue
      if (seen.has(run.sessionId)) {
        await this.history.update(jobKey(this.job), run.id, { archive: 'superseded' })
        continue
      }
      seen.add(run.sessionId)
      this.watchArchive(run.sessionId, run.id)
    }
  }

  withSessionLock(sessionId, fn) {
    const previous = this.locks.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(fn)
    const tail = next.catch(() => {})
    this.locks.set(sessionId, tail)
    tail.then(() => { if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId) })
    return next
  }

  logResult(result) {
    const { job, logger } = this
    const seconds = (result.durationMs / 1000).toFixed(1)
    const outcome = describeOutcome(result, job)
    const log = result.ok ? logger.info : logger.warn
    log.call(logger, '[%s] %s in %ss', job.name, outcome, seconds)
    const out = tail(result.stdout)
    const err = tail(result.stderr)
    if (out) log.call(logger, '[%s] stdout: %s', job.name, out)
    if (err) log.call(logger, '[%s] stderr: %s', job.name, err)
  }
}

function describeOutcome(result, job) {
  if (result.error !== undefined) return `error: ${result.error}`
  if (result.timedOut) return `timed out after ${job.timeoutSeconds}s`
  if (result.aborted) return 'stopped'
  if (result.signal) return `killed by ${result.signal}`
  return `exit ${result.exitCode}`
}

function tail(text, limit = LOG_TAIL_CHARS) {
  const trimmed = text.trim()
  if (trimmed.length <= limit) return trimmed
  return `…${trimmed.slice(-limit)}`
}

function describeError(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}
