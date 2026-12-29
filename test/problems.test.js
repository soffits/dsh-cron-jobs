import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CronJobs } from '../src/controller.js'
import { HistoryStore, memoryTable } from '../src/history.js'
import { finalAnswer } from '../src/deliver.js'

const quiet = { info() {}, warn() {}, error() {} }
const NOW = new Date('2026-11-14T03:00:00.000Z')
const tick = () => new Promise(resolve => setTimeout(resolve, 5))
const OWNER = { via: 'notify', to: 'owner' }
const OPS = { via: 'notify', to: 'ops' }

function setup({ problems, failWake = () => false, answer } = {}) {
  const wakes = []
  const sent = []
  const froms = []
  const history = new HistoryStore({ table: memoryTable(), logger: quiet })
  const controller = new CronJobs({
    jobs: [],
    logger: quiet,
    history,
    now: () => NOW,
    watchdogMs: 0,
    events: { coalesceSeconds: 0, maxRunsPerHour: 0 },
    defaults: { deliver: OWNER, ...(problems ? { problems } : {}) },
    CronClass: class { constructor() {} nextRun() { return null } stop() {} },
    run: async ({ command }) => command === 'false'
      ? { ok: false, exitCode: 1, stdout: '', stderr: 'boom', stdoutDropped: 0, durationMs: 3 }
      : { ok: true, exitCode: 0, stdout: command === 'gate' ? '' : 'all good', stderr: '', stdoutDropped: 0, durationMs: 3 },
    wake: async (request) => {
      wakes.push(request)
      if (failWake(request)) throw new Error('this host cannot create sessions (no sessionController service)')
      return `session-${wakes.length}`
    },
    ...(answer ? { answer: async (sessionId) => answer(sessionId) } : {}),
    send: async (target, message, from) => { sent.push({ to: target.to, text: message.text }); froms.push(from); return { status: 'sent', attempts: 1 } },
  }).start()
  return { controller, wakes, sent, history, froms }
}

const base = { cwd: '/tmp', target: { kind: 'new' }, schedule: { cron: '0 * * * *', timeZone: 'UTC' } }
const handler = { ...base, title: 'Fixer', prompt: 'Fix what broke.', on: ['cron.problem'] }

test('without a problems setting, a failure note goes to the job\'s target as before', async () => {
  const { controller, sent } = setup()
  const job = await controller.create({ ...base, title: 'Sync', command: 'false' })
  controller.runNow(job.id)
  await tick()
  assert.deepEqual(sent, [{ to: 'owner', text: '⚠️ Sync failed (exit 1)\nboom' }])
})

test('a failed command goes to the problems channel, and with deliver false not to the owner', async () => {
  const { controller, wakes, sent } = setup({ problems: { channel: 'cron.problem', deliver: false } })
  const fixer = await controller.create(handler)
  const job = await controller.create({ ...base, title: 'Sync', command: 'false' })
  controller.runNow(job.id)
  await tick()
  assert.deepEqual(sent, [])
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0].principal.id, fixer.id)
  assert.match(wakes[0].text, /Sync failed \(exit 1\)/)
  assert.match(wakes[0].text, /"kind":"command-failed"/)
  assert.match(wakes[0].text, new RegExp(`"jobId":"${job.id}"`))
})

test('a command without a prompt sends its output only to a target it names', async () => {
  const { controller, sent } = setup()
  const quietJob = await controller.create({ ...base, title: 'Restart', command: 'echo' })
  controller.runNow(quietJob.id)
  await tick()
  assert.deepEqual(sent, [])
  assert.equal(quietJob.deliver.source, 'unset')
  const loud = await controller.create({ ...base, title: 'Report', command: 'echo', deliver: OPS })
  controller.runNow(loud.id)
  await tick()
  assert.deepEqual(sent, [{ to: 'ops', text: 'all good' }])
})

test('ordinary output still goes to the job\'s target', async () => {
  const { controller, sent } = setup({ problems: { channel: 'cron.problem', deliver: false } })
  await controller.create(handler)
  const job = await controller.create({ ...base, title: 'Report', command: 'echo', deliver: OWNER })
  controller.runNow(job.id)
  await tick()
  assert.deepEqual(sent, [{ to: 'owner', text: 'all good' }])
})

test('a failed wake is handed to the problems channel', async () => {
  const { controller, wakes, sent } = setup({
    problems: { channel: 'cron.problem', deliver: false },
    failWake: request => request.principal.name === 'Check-in',
  })
  await controller.create(handler)
  const job = await controller.create({ ...base, title: 'Check-in', prompt: 'Check in.' })
  controller.runNow(job.id)
  await tick()
  assert.deepEqual(sent, [])
  assert.equal(wakes.length, 2)
  assert.equal(wakes[1].principal.name, 'Fixer')
  assert.match(wakes[1].text, /"kind":"wake-failed"/)
  assert.match(wakes[1].text, /could not wake the agent: this host cannot create sessions/)
})

test('a problem no job takes still reaches the job\'s target', async () => {
  const { controller, sent } = setup({ problems: { channel: 'cron.problem', deliver: false } })
  const job = await controller.create({ ...base, title: 'Sync', command: 'false' })
  controller.runNow(job.id)
  await tick()
  assert.deepEqual(sent, [{ to: 'owner', text: '⚠️ Sync failed (exit 1)\nboom' }])
})

test('problems.deliver sends failure notes to their own target', async () => {
  const { controller, sent } = setup({ problems: { deliver: OPS } })
  const gated = await controller.create({ ...base, title: 'Gate', command: 'false', prompt: 'Look.' })
  const plain = await controller.create({ ...base, title: 'Report', command: 'echo', deliver: OWNER })
  controller.runNow(gated.id)
  controller.runNow(plain.id)
  await tick()
  assert.deepEqual(sent.sort((a, b) => a.to.localeCompare(b.to)), [
    { to: 'ops', text: '⚠️ Gate failed (exit 1)\nboom' },
    { to: 'owner', text: 'all good' },
  ])
})

test('a handler that fails on a problem event does not feed itself', async () => {
  const { controller, wakes, sent } = setup({ problems: { channel: 'cron.problem', deliver: false } })
  const fixer = await controller.create({ ...base, title: 'Fixer', command: 'false', prompt: 'Fix.', on: ['cron.problem'] })
  const job = await controller.create({ ...base, title: 'Sync', command: 'false' })
  controller.runNow(job.id)
  await tick()
  await tick()
  assert.equal(wakes.length, 0)
  assert.deepEqual(sent, [{ to: 'owner', text: '⚠️ Fixer failed (exit 1)\nboom' }])
  const runs = controller.history.runs(fixer.id)
  assert.equal(runs.length, 1)
})

test('watcher notes follow the same rule', async () => {
  const { controller, wakes, sent } = setup({ problems: { channel: 'cron.problem', deliver: false } })
  await controller.notifyProblem('⚠️ Watcher mail down', { kind: 'watcher-down', watcher: 'mail', channel: 'mail.inbox' })
  assert.deepEqual(sent, [{ to: 'owner', text: '⚠️ Watcher mail down' }])
  await controller.create(handler)
  await controller.notifyProblem('✅ Watcher mail works again.', { kind: 'watcher-up', watcher: 'mail', channel: 'mail.inbox' })
  await tick()
  assert.equal(sent.length, 1)
  assert.match(wakes[0].text, /"kind":"watcher-up"/)
})

const ERRORED = { text: '', reason: 'error', failure: { message: 'Your account can\'t receive replies from Claude right now', code: 'PROVIDER' } }
const agentJob = { ...base, title: 'Plan review', prompt: 'Review the plan.' }
const onlyFirst = failed => sessionId => sessionId === 'session-1' ? failed : { text: 'ok', reason: 'completed' }
const settle = async () => { await tick(); await tick(); await tick() }

test('a finished turn that ended in an error carries the provider failure', () => {
  const log = [
    { type: 'user/message', data: { id: 'm1' } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'no replies', code: 'PROVIDER' } } } },
  ]
  assert.deepEqual(finalAnswer(log, 'm1'), { done: true, text: '', reason: 'error', failure: { message: 'no replies', code: 'PROVIDER' } })
})

test('a woken turn that ends in an error is handed to the problems channel with the error text', async () => {
  const { controller, wakes, sent, history } = setup({ problems: { channel: 'cron.problem', deliver: false }, answer: onlyFirst(ERRORED) })
  const fixer = await controller.create(handler)
  const job = await controller.create(agentJob)
  controller.runNow(job.id)
  await settle()
  assert.deepEqual(sent, [{ to: 'owner', text: 'ok' }], 'only the handler\'s own report, no raw note')
  assert.equal(wakes.length, 2)
  assert.equal(wakes[1].principal.id, fixer.id)
  assert.match(wakes[1].text, /"kind":"turn-failed"/)
  assert.match(wakes[1].text, /"job":"Plan review"/)
  assert.match(wakes[1].text, /"sessionId":"session-1"/)
  assert.match(wakes[1].text, /can't receive replies from Claude right now/)
  assert.equal(history.runs(job.id)[0].delivery.status, 'silent')
})

test('without a problems setting, a failed turn is sent to the job\'s target instead of staying silent', async () => {
  const { controller, sent, history } = setup({ answer: onlyFirst(ERRORED) })
  const job = await controller.create(agentJob)
  controller.runNow(job.id)
  await settle()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'owner')
  assert.match(sent[0].text, /^⚠️ Plan review: its turn in session session-1 failed: the turn ended in an error: .*can't receive replies/)
  assert.equal(history.runs(job.id)[0].delivery.status, 'sent')
})

test('an answer that cannot be read is a failed turn too', async () => {
  const { controller, wakes, sent } = setup({ problems: { channel: 'cron.problem', deliver: false }, answer: onlyFirst({ error: 'session not found: gone' }) })
  await controller.create(handler)
  const job = await controller.create(agentJob)
  controller.runNow(job.id)
  await settle()
  assert.deepEqual(sent, [{ to: 'owner', text: 'ok' }])
  assert.match(wakes[1].text, /"kind":"turn-failed"/)
  assert.match(wakes[1].text, /the answer could not be read: session not found: gone/)
})

test('a failed turn of a job that delivers nowhere still reaches the problems channel', async () => {
  const { controller, wakes } = setup({ problems: { channel: 'cron.problem', deliver: false }, answer: onlyFirst(ERRORED) })
  await controller.create(handler)
  const job = await controller.create({ ...agentJob, deliver: false })
  controller.runNow(job.id)
  await settle()
  assert.equal(wakes.length, 2)
  assert.match(wakes[1].text, /"kind":"turn-failed"/)
})

for (const [name, answer] of [
  ['a normal completion', { text: 'Report', reason: 'completed' }],
  ['a [SILENT] answer', { text: 'Nothing new. [SILENT]', reason: 'completed' }],
  ['a turn a person stopped', { text: 'Half', reason: 'aborted', cause: 'user' }],
  ['a turn DSH cut off', { text: 'Half', reason: 'aborted', cause: 'disposed' }],
]) {
  test(`${name} raises no problem note`, async () => {
    const { controller, wakes } = setup({ problems: { channel: 'cron.problem' }, answer: () => answer })
    await controller.create(handler)
    const job = await controller.create(agentJob)
    controller.runNow(job.id)
    await settle()
    assert.equal(wakes.length, 1)
  })
}

test('every failure note carries its kind in from.problem, an ordinary result does not', async () => {
  const { controller, froms } = setup()
  const failing = await controller.create({ ...base, title: 'Sync', command: 'false' })
  const gate = await controller.create({ ...base, title: 'Gate', command: 'false', prompt: 'Look.' })
  const plain = await controller.create({ ...base, title: 'Report', command: 'echo', deliver: OWNER })
  for (const job of [failing, gate, plain]) controller.runNow(job.id)
  await tick()
  const byJob = Object.fromEntries(froms.map(from => [from.job, from.problem]))
  assert.deepEqual(byJob, { Sync: { kind: 'command-failed' }, Gate: { kind: 'gate-failed' }, Report: undefined })
})

test('a failed wake and a failed turn carry their kinds too', async () => {
  const woken = setup({ failWake: () => true })
  const job = await woken.controller.create(agentJob)
  woken.controller.runNow(job.id)
  await tick()
  assert.deepEqual(woken.froms.map(from => from.problem), [{ kind: 'wake-failed' }])
  const turn = setup({ answer: onlyFirst(ERRORED) })
  const second = await turn.controller.create(agentJob)
  turn.controller.runNow(second.id)
  await settle()
  assert.deepEqual(turn.froms.map(from => from.problem), [{ kind: 'turn-failed' }])
  assert.equal(turn.froms[0].sessionId, 'session-1')
})

test('a watcher note carries its kind', async () => {
  const { controller, froms } = setup()
  await controller.notifyProblem('⚠️ Watcher mail down', { kind: 'watcher-down', watcher: 'mail', channel: 'mail.inbox' })
  await controller.notifyProblem('✅ Watcher mail works again.', { kind: 'watcher-up', watcher: 'mail', channel: 'mail.inbox' })
  assert.deepEqual(froms, [{ job: 'watcher mail', problem: { kind: 'watcher-down' } }, { job: 'watcher mail', problem: { kind: 'watcher-up' } }])
})
