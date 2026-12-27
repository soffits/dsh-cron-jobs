import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import * as plugin from '../index.js'
import { memoryTable } from '../src/history.js'
import { CHANNEL } from '../src/rpc.js'

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

async function host() {
  const root = new Context()
  class Credentials extends Service { constructor(ctx) { super(ctx, 'credentials') } }
  class WebServer extends Service {
    constructor(ctx) { super(ctx, 'webServer') }
    register() { return () => {} }
  }
  class StorageDomain extends Service {
    constructor(ctx) { super(ctx, 'storageDomain') }
    async open() {
      const table = memoryTable()
      return { table: () => table, close: async () => {} }
    }
  }
  class Authentication extends Service { constructor(ctx) { super(ctx, 'connection:authentication') } }
  root.plugin(Credentials)
  root.plugin(Authentication)
  root.plugin(WebServer)
  root.plugin(StorageDomain)
  let connection
  root.plugin({
    name: 'client-connection',
    inject: ['credentials', 'connection:authentication'],
    apply(ctx) { connection = new HostConnectionService(ctx, []) },
  })
  await settle()
  return { root, api: connection.createSharedFetchHandler('/api') }
}

function post(endpoint, body = '{}') {
  return new Request(`http://dsh.test${CHANNEL}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
}

const owner = { principal: { kind: 'owner' } }

test('the page routes are mounted on the /api channel and answer the owner', async (t) => {
  const { root, api } = await host()
  const fiber = root.plugin(plugin, plugin.Config({ jobs: [{ name: 'a', cron: '0 0 1 1 *', command: 'true' }] }))
  t.after(() => fiber.dispose())

  let response
  let body
  for (let i = 0; i < 50; i++) {
    response = await api.fetch(post('list'), owner)
    body = response.status === 200 ? await response.json() : undefined
    if (body?.ok) break
    await settle()
  }
  assert.equal(response.status, 200)
  assert.equal(body.ok, true)
  assert.deepEqual(body.value.jobs.map(job => job.name), ['a'])

  const runs = await (await api.fetch(post('runs', '{"name":"a"}'), owner)).json()
  assert.deepEqual(runs, { ok: true, value: { runs: [] } })
  const missing = await (await api.fetch(post('runs', '{"name":"zz"}'), owner)).json()
  assert.equal(missing.error.code, 'cron-jobs/not-found')

  const bad = await api.fetch(post('list', 'not json'), owner)
  assert.equal(bad.status, 400)

  const guest = await api.fetch(post('list'), { principal: { kind: 'guest' } })
  assert.equal(guest.status, 403)

  await fiber.dispose()
  assert.equal((await api.fetch(post('list'), owner)).status, 404)
})
