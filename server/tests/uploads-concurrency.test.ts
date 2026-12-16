import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { applyFixtureMigrations } from './drive-migrations'
import { MemoryStorage } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip

async function scenario(mode: 'complete' | 'purge', includeDrive = true) {
  const url = process.env.TEST_DATABASE_URL!
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname)) throw new Error('test database must be local')
  const schema = `concurrency_${randomBytes(8).toString('hex')}`
  const root = new Pool({ connectionString: url, max: 1 })
  await root.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
  const password = randomBytes(24).toString('base64url')
  const storage = new MemoryStorage()
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  let release: () => void = () => {}
  let ownerLock: Awaited<ReturnType<Pool['connect']>> | undefined
  let ownerLockOpen = false
  try {
    await applyFixtureMigrations(pool)
    const hash = await argon2.hash(password)
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'alice',$3,'USER'),($2,'bob',$3,'USER')", [randomUUID(), randomUUID(), hash])
    process.env.COOKIE_SECURE = 'false'
    app = await createApp({ db: pool, storage, serveStatic: false })
    async function login(username: string) {
      const res = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
      assert.equal(res.statusCode, 200)
      return { cookie: String(res.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': res.json().csrfToken as string }
    }
    const alice = await login('alice')
    const bob = await login('bob')
    const created = await app.inject({ method: 'POST', url: '/api/uploads', headers: alice, payload: { filename: 'fixture.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: null } })
    assert.equal(created.statusCode, 200)
    const id = created.json().id as string
    const pending = [...storage.pending.values()][0]
    pending.parts = [{ partNumber: 1, eTag: '"fixture"', sizeBytes: 100 }]
    const payload = { parts: [{ partNumber: 1, eTag: '"fixture"' }] }
    let target = id
    if (mode === 'purge') {
      const complete = await app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: alice, payload })
      assert.equal(complete.statusCode, 200)
      target = complete.json().item.id
      const trash = await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [target] } })
      assert.equal(trash.json().results[0].ok, true)
    }
    let entered: () => void = () => {}
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let first: Promise<unknown>
    if (mode === 'complete') {
      storage.beforeList = async () => { entered(); await gate }
      first = Promise.resolve(app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: alice, payload }))
    } else {
      const aliceId = (await pool.query("SELECT id FROM users WHERE username='alice'")).rows[0].id
      ownerLock = await pool.connect()
      await ownerLock.query('BEGIN'); ownerLockOpen = true
      await ownerLock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [aliceId])
      first = Promise.resolve()
      entered()
    }
    await started
    const competing = Array.from({ length: 12 }, (_, i) => {
      if (includeDrive && i % 3 === 0) return Promise.resolve(app!.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: `contender-${i}`, parentId: null } }))
      if (mode === 'purge') return Promise.resolve(app!.inject({ method: 'DELETE', url: `/api/trash/${target}/permanent`, headers: alice }))
      if (i % 3 === 1) return Promise.resolve(app!.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: alice, payload: { partNumbers: [1] } }))
      return Promise.resolve(app!.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: alice }))
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    const authCheck = Promise.resolve(app.inject({ method: 'GET', url: '/api/auth/me', headers: bob }))
    const observed = await Promise.race([
      Promise.all([authCheck, Promise.all(competing)]).then(([me, conflicts]) => ({ me, conflicts })),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 900)),
    ])
    release()
    if (ownerLock && ownerLockOpen) { await ownerLock.query('COMMIT'); ownerLockOpen = false }
    await Promise.allSettled([first, authCheck, ...competing])
    assert.ok(observed, 'owner contention exhausted the database pool')
    assert.equal(observed.me.statusCode, 200)
    assert.equal(observed.me.json().user.username, 'bob')
    assert.ok(observed.conflicts.every(response => response.statusCode === 409))
    if (mode === 'purge') {
      assert.equal((await app.inject({ method: 'DELETE', url: `/api/trash/${target}/permanent`, headers: alice })).statusCode, 200)
      assert.equal(storage.deleteCalls, 0)
    }
  } finally {
    release()
    if (ownerLockOpen) await ownerLock?.query('ROLLBACK').catch(() => {})
    ownerLock?.release()
    await app?.close()
    await pool.end()
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await root.end()
  }
}

dbTest('slow completion keeps another user authentication available despite same-owner contention', { timeout: 10000 }, async () => scenario('complete'))
dbTest('busy owner archive lock keeps another user authentication available despite same-owner contention', { timeout: 10000 }, async () => scenario('purge'))
dbTest('upload-only contenders fail fast while another user authenticates', { timeout: 10000 }, async () => scenario('complete', false))
dbTest('delete-only contenders fail fast while another user authenticates', { timeout: 10000 }, async () => scenario('purge', false))
