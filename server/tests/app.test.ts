import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app'

// These entrypoint tests use injected services, so they are deterministic and
// never connect to a real R2 account or the production PostgreSQL database.
test('health endpoint and unknown API paths are distinct from the SPA', async () => {
  const fakePool = { query: async () => ({ rows: [{ ok: 1 }] }) }
  const app = await createApp({
    db: fakePool as never,
    storage: {} as never,
    registerRoutes: false,
    serveStatic: false,
  })
  const health = await app.inject({ method: 'GET', url: '/api/health' })
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json(), { ok: true, database: 'ready' })
  const missing = await app.inject({ method: 'GET', url: '/api/no-such-route' })
  assert.equal(missing.statusCode, 404)
  assert.match(missing.headers['cache-control'] ?? '', /no-store/)
  assert.equal(missing.headers['x-content-type-options'], 'nosniff')
  await app.close()
})

test('health returns 503 when the database is unavailable', async () => {
  const fakePool = { query: async () => { throw new Error('test database unavailable') } }
  const app = await createApp({ db: fakePool as never, storage: {} as never, registerRoutes: false, serveStatic: false })
  const response = await app.inject({ method: 'GET', url: '/api/health' })
  assert.equal(response.statusCode, 503)
  assert.deepEqual(response.json(), { ok: false, database: 'unavailable' })
  await app.close()
})

test('browser configuration exposes the current upload limit and part size', async () => {
  const fakePool = { query: async () => ({ rows: [{ ok: 1 }] }) }
  const app = await createApp({ db: fakePool as never, storage: {} as never, registerRoutes: false, serveStatic: false, maxUploadBytes: 1048576 })
  const response = await app.inject({ method: 'GET', url: '/api/config' })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { maxUploadBytes: 1048576, partSize: 16 * 1024 * 1024 })
  await app.close()
})

test('forwarded client IP is trusted only through one local/private proxy hop', async () => {
  const fakePool = { query: async () => ({ rows: [{ ok: 1 }] }) }
  const app = await createApp({ db: fakePool as never, storage: {} as never, registerRoutes: false, serveStatic: false })
  app.get('/api/test-ip', async request => ({ ip: request.ip }))
  const direct = await app.inject({ method:'GET', url:'/api/test-ip', remoteAddress:'203.0.113.7', headers:{'x-forwarded-for':'198.51.100.9'} })
  assert.equal(direct.json().ip, '203.0.113.7')
  const proxied = await app.inject({ method:'GET', url:'/api/test-ip', remoteAddress:'172.20.0.1', headers:{'x-forwarded-for':'198.51.100.1, 203.0.113.9'} })
  assert.equal(proxied.json().ip, '203.0.113.9')
  await app.close()
})

test('static assets remain inside the built web root and SPA paths do not expose neighboring files', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const parent = await mkdtemp(join(tmpdir(), 'self-storage-static-'))
  const root = join(parent, 'web')
  await mkdir(join(root, 'assets'), {recursive:true})
  await writeFile(join(root, 'index.html'), '<!doctype html><title>fixture</title>')
  await writeFile(join(root, 'assets', 'fixture.js'), 'console.log("fixture")')
  await writeFile(join(parent, 'private.txt'), 'private-neighbor')
  const fakePool = { query: async () => ({ rows: [{ ok: 1 }] }) }
  const app = await createApp({ db: fakePool as never, storage: {} as never, registerRoutes:false, serveStatic:true, webRoot:root })
  try {
    assert.equal((await app.inject({method:'GET',url:'/'})).statusCode,200)
    assert.equal((await app.inject({method:'GET',url:'/assets/fixture.js'})).statusCode,200)
    assert.equal((await app.inject({method:'GET',url:'/s/fixture-token'})).statusCode,200)
    for (const url of ['/assets/%2e%2e/%2e%2e/private.txt', '/assets/%2e%2e%2f%2e%2e%2fprivate.txt', '/api/unknown']) {
      const result = await app.inject({method:'GET',url})
      assert.notEqual(result.statusCode,200)
      assert.doesNotMatch(result.body,/private-neighbor/)
    }
  } finally { await app.close(); await rm(parent,{recursive:true,force:true}) }
})
