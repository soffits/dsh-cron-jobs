import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CronJobs } from '../src/controller.js'
import { HistoryStore, memoryTable } from '../src/history.js'
import { ModelUnavailableError } from '../src/session.js'

const quiet = { info() {}, warn() {}, error() {} }
const NOW = new Date('2026-11-29T09:50:00.000Z')
const settle = () => new Promise(resolve => setTimeout(resolve, 15))
const OWNER = { via: 'notify', to: 'owner' }
const OPUS = { provider: 'claude-code', model: 'claude-opus-5-5' }
const DOWN = () => new ModelUnavailableError(OPUS, 'no adapter registered for provider "claude-code" (NO_ADAPTER)')

function setup({ history = new HistoryStore({ table: memoryTable(), logger: quiet, held: memoryTable(), outages: memoryTable() }), withProbe = true } = {}) {
  const state = { up: false, wakes: [], sent: [] }
  const controller = new CronJobs({
    jobs: [],
    logger: quiet,
    history,
    now: () => NOW,
    watchdogMs: 0,
    events: { coalesceSeconds: 0, maxRunsPerHour: 0 },
    defaults: { deliver: OWNER },
    CronClass: class { constructor() {} nextRun() { return null } stop() {} },
    run: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', stdoutDropped: 0, durationMs: 1 }),
    wake: async (request) => {
      state.wakes.push(request)
      if (!state.up) throw DOWN()
      return `session-${state.wakes.length}`
    },
    ...(withProbe ? { available: async () => state.up } : {}),
    send: async (target, message, from) => { state.sent.push({ to: target.to, text: message.text, problem: from.problem, job: from.job }); return { status: 'sent', attempts: 1 } },
  }).start()
  return { controller, state, history }
}

const base = { cwd: '/tmp', target: { kind: 'new' }, model: OPUS }
const handler = { ...base, title: 'Handler', prompt: 'Handle problem notes.', on: ['cron.problem'] }
const note = (text) => ({ channel: 'cron.problem', text })

test('events whose wake finds no route to the model are held and run when the route is back', async () => {
  const { controller, state, history } = setup()
  await controller.create(handler)
  controller.emit(note('Sync failed'))
  await settle()
  assert.equal(state.wakes.length, 1)
  // The failure still reaches the target, with the facts a channel needs to word it and later drop it.
  assert.equal(state.sent.length, 1)
  assert.deepEqual(state.sent[0].problem, { kind: 'model-route-unavailable', state: 'open', provider: 'claude-code', model: 'claude-opus-5-5', since: NOW.toISOString() })
  assert.match(state.sent[0].text, /could not wake the agent/)
  assert.equal(history.held.entries().next().done, false)
  // No timer retries it: nothing happens until the route comes back.
  await settle()
  await controller.modelsChanged()
  assert.equal(state.wakes.length, 1)
  state.up = true
  await controller.modelsChanged()
  await settle()
  assert.equal(state.wakes.length, 2)
  assert.match(state.wakes[1].text, /Sync failed/)
  assert.equal(history.held.entries().next().done, true)
  // The target is told once that the route is back, to the same place the failure note went.
  const back = state.sent.at(-1)
  assert.deepEqual(back.problem, { kind: 'model-route-unavailable', state: 'cleared', provider: 'claude-code', model: 'claude-opus-5-5', since: NOW.toISOString() })
  assert.equal(back.to, 'owner')
  assert.equal(history.outages.entries().next().done, true)
})

test('a new event while the route is down tries again and keeps every note', async () => {
  const { controller, state } = setup()
  await controller.create(handler)
  controller.emit(note('first'))
  await settle()
  controller.emit(note('second'))
  await settle()
  assert.equal(state.wakes.length, 2)
  assert.match(state.wakes[1].text, /first/)
  assert.match(state.wakes[1].text, /second/)
  state.up = true
  await controller.modelsChanged()
  await settle()
  assert.equal(state.wakes.length, 3)
  assert.match(state.wakes[2].text, /first/)
  assert.match(state.wakes[2].text, /second/)
})

test('events held when DSH restarted run once the route is back', async () => {
  const first = setup()
  const job = await first.controller.create(handler)
  first.controller.emit(note('kept across a restart'))
  await settle()
  const second = setup({ history: first.history })
  assert.equal(second.controller.get(job.id).id, job.id)
  second.state.up = true
  await second.controller.modelsChanged()
  await settle()
  assert.equal(second.state.wakes.length, 1)
  assert.match(second.state.wakes[0].text, /kept across a restart/)
})

test('a route that is still down keeps the events and says nothing more', async () => {
  const { controller, state } = setup()
  await controller.create(handler)
  controller.emit(note('Sync failed'))
  await settle()
  const sentBefore = state.sent.length
  await controller.modelsChanged()
  await controller.modelsChanged()
  await settle()
  assert.equal(state.wakes.length, 1)
  assert.equal(state.sent.length, sentBefore)
})

test('a scheduled job that cannot wake is noted, and the note that the route is back follows once', async () => {
  const { controller, state } = setup()
  const job = await controller.create({ ...base, title: 'Check-in', prompt: 'Check in.', schedule: { cron: '0 * * * *', timeZone: 'UTC' } })
  controller.runNow(job.id)
  await settle()
  assert.equal(state.sent.length, 1)
  assert.equal(state.sent[0].problem.state, 'open')
  await controller.modelsChanged()
  assert.equal(state.sent.length, 1)
  state.up = true
  await controller.modelsChanged()
  await controller.modelsChanged()
  assert.equal(state.sent.length, 2)
  assert.equal(state.sent[1].problem.state, 'cleared')
  assert.match(state.sent[1].text, /claude-code model route is available again/)
})

test('a wake that fails for another reason is neither held nor noted as a route problem', async () => {
  const { controller, state, history } = setup()
  const job = await controller.create({ ...base, title: 'Check-in', prompt: 'Check in.', on: ['x.y'], schedule: { cron: '0 * * * *', timeZone: 'UTC' } })
  for (const entry of controller.entries.values()) entry.runner.wake = async () => { throw new Error('this host cannot create sessions (no sessionController service)') }
  controller.emit({ channel: 'x.y', text: 'hi' })
  await settle()
  controller.runNow(job.id)
  await settle()
  assert.equal(state.sent.length, 2)
  assert.equal(state.sent.every(sent => sent.problem === undefined), true)
  assert.equal(history.held.entries().next().done, true)
  assert.equal(history.outages.entries().next().done, true)
})

test('without a way to check the route, events are not held (as before)', async () => {
  const { controller, state, history } = setup({ withProbe: false })
  await controller.create(handler)
  controller.emit(note('Sync failed'))
  await settle()
  assert.equal(history.held.entries().next().done, true)
  await controller.modelsChanged()
  assert.equal(state.wakes.length, 1)
})

test('pausing a job drops what it holds, from the store too', async () => {
  const { controller, state, history } = setup()
  const job = await controller.create(handler)
  controller.emit(note('Sync failed'))
  await settle()
  await controller.update(job.id, { pause: true })
  await settle()
  assert.equal(history.held.entries().next().done, true)
  state.up = true
  await controller.modelsChanged()
  await settle()
  assert.equal(state.wakes.length, 1)
})
