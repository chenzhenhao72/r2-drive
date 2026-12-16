import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { applyFixtureMigrations, retryGlobalAdminLock } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerAdmin } from '../src/admin'
import { registerDrive } from '../src/drive'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip

async function securityFixture() {
  const url = process.env.TEST_DATABASE_URL!
  if (!['localhost','127.0.0.1','::1','[::1]'].includes(new URL(url).hostname)) throw new Error('isolated local test database required')
  const schema = `restore_auth_${randomUUID().replace(/-/g, '')}`
  const root = new Pool({ connectionString: url, max: 1 })
  await root.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
  const app = Fastify()
  const admin1 = randomUUID(), admin2 = randomUUID(), owner = randomUUID(), file = randomUUID()
  const password = randomBytes(24).toString('base64url')
  let release: () => void = () => {}
  let signal: () => void = () => {}
  const entered = new Promise<void>(resolve => { signal = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let gated = false
  try {
    await applyFixtureMigrations(pool)
    const hash = await argon2.hash(password)
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'first',$4,'ADMIN'),($2,'second',$4,'ADMIN'),($3,'owner',$4,'USER')", [admin1,admin2,owner,hash])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,deleted_at,trash_batch,archived_at,archive_batch,archive_reason) VALUES($1,$2,'file','archived.jpg',now()-interval '4 days',gen_random_uuid(),now(),gen_random_uuid(),'manual')", [file,owner])
    await registerAuth(app, pool)
    app.addHook('preHandler', async req => {
      if (!gated && req.method === 'POST' && req.url === '/api/admin/deleted-files/restore') {
        gated = true; signal(); await gate
      }
    })
    await registerAdmin(app, pool)
    await registerDrive(app, pool)
    async function login(username: string) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username,password } })
      assert.equal(res.statusCode, 200)
      return { cookie: String(res.headers['set-cookie']).split(';',1)[0], 'x-csrf-token': res.json().csrfToken as string }
    }
    const first = await login('first'), second = await login('second')
    return { app,pool,admin1,admin2,owner,file,first,second,entered,release,
      async close() { release(); await app.close(); await pool.end(); await root.query(`DROP SCHEMA "${schema}" CASCADE`); await root.end() } }
  } catch (error) {
    release(); await app.close().catch(() => {}); await pool.end().catch(() => {})
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {}); await root.end().catch(() => {})
    throw error
  }
}

for (const change of ['disable','demote','delete','logout','expire'] as const) {
  dbTest(`archive restore rechecks the authenticated actor after concurrent ${change}`, { timeout: 10000 }, async () => {
    const f = await securityFixture()
    try {
      const pending = Promise.resolve(f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
      await f.entered
      let result
      if (change === 'expire') {
        await f.pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1", [f.admin1])
        result = { statusCode: 200 }
      } else if (change === 'logout') result = await f.app.inject({ method: 'POST', url: '/api/auth/logout', headers: f.first })
      else if (change === 'delete') result = await retryGlobalAdminLock(() => f.app.inject({ method: 'DELETE', url: `/api/admin/users/${f.admin1}`, headers: f.second }))
      else if (change === 'disable') result = await retryGlobalAdminLock(() => f.app.inject({ method: 'PATCH', url: `/api/admin/users/${f.admin1}`, headers: f.second, payload: { status: 'DISABLED' } }))
      else {
        const roleId = (await f.pool.query("SELECT id FROM roles WHERE system_key='USER'")).rows[0].id
        result = await retryGlobalAdminLock(() => f.app.inject({ method: 'PATCH', url: `/api/admin/users/${f.admin1}`, headers: f.second, payload: { roleId } }))
      }
      assert.equal(result.statusCode, 200)
      f.release()
      assert.equal((await pending).statusCode, 403)
      const row = (await f.pool.query('SELECT archived_at,deleted_at FROM nodes WHERE id=$1', [f.file])).rows[0]
      assert.ok(row.archived_at && row.deleted_at)
    } finally { await f.close() }
  })
}

dbTest('account-admin lock conflict is retryable and leaves archive unchanged', { timeout: 10000 }, async () => {
  const f = await securityFixture(), lock = await f.pool.connect()
  try {
    await lock.query('BEGIN')
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('self-storage-account-admin',0))")
    const pending = Promise.resolve(f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
    await f.entered; f.release()
    const conflict = await Promise.race([pending, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('restore blocked')), 1500))])
    assert.equal(conflict.statusCode, 409)
    assert.ok((await f.pool.query('SELECT archived_at FROM nodes WHERE id=$1', [f.file])).rows[0].archived_at)
    await lock.query('COMMIT')
    const retry = await retryGlobalAdminLock(() => f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
    assert.equal(retry.statusCode, 200); assert.equal(retry.json().results[0].ok, true)
  } finally { await lock.query('ROLLBACK').catch(() => {}); lock.release(); await f.close() }
})

for (const table of ['users','sessions'] as const) {
  dbTest(`busy administrator ${table} row returns retryable conflict`, { timeout: 10000 }, async () => {
    const f = await securityFixture(), lock = await f.pool.connect()
    try {
      const pending = Promise.resolve(f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
      await f.entered
      await lock.query('BEGIN')
      if (table === 'users') await lock.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [f.admin1])
      else await lock.query('SELECT id FROM sessions WHERE user_id=$1 FOR UPDATE', [f.admin1])
      f.release()
      const response = await pending
      assert.equal(response.statusCode, 409)
      assert.ok((await f.pool.query('SELECT archived_at FROM nodes WHERE id=$1', [f.file])).rows[0].archived_at)
      await lock.query('COMMIT')
      const retry = await retryGlobalAdminLock(() => f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
      assert.equal(retry.statusCode, 200)
      assert.equal(retry.json().results[0].ok, true)
    } finally { await lock.query('ROLLBACK').catch(() => {}); lock.release(); await f.close() }
  })
}

dbTest('in-flight restore serializes a competing admin mutation until its transaction ends', { timeout: 10000 }, async () => {
  const f = await securityFixture(), lock = await f.pool.connect()
  let pending: Promise<{statusCode:number;json():any}> | undefined
  try {
    await f.pool.query(`CREATE FUNCTION restore_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM set_config('application_name','fixture_restore_gate',true);
      PERFORM pg_advisory_xact_lock(hashtextextended('fixture-restore-gate',0)); RETURN NEW; END $$`)
    await f.pool.query('CREATE TRIGGER restore_gate BEFORE UPDATE ON nodes FOR EACH ROW EXECUTE FUNCTION restore_gate()')
    await lock.query('BEGIN'); await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('fixture-restore-gate',0))")
    pending = Promise.resolve(f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: f.first, payload: { ids: [f.file] } }))
    await f.entered; f.release()
    let waiting = false
    for (let i=0; i<100 && !waiting; i++) {
      waiting = !!(await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name='fixture_restore_gate' AND wait_event='advisory'")).rowCount
      if (!waiting) await new Promise(resolve => setTimeout(resolve,10))
    }
    assert.ok(waiting, 'restore transaction did not reach the update gate')
    const competing = await f.app.inject({ method: 'PATCH', url: `/api/admin/users/${f.admin1}`, headers: f.second, payload: { status: 'DISABLED' } })
    assert.equal(competing.statusCode, 409)
    assert.equal(competing.json().error, '用户管理正在处理，请稍后重试')
    await lock.query('COMMIT')
    const restored = await pending
    assert.equal(restored.statusCode, 200); assert.equal(restored.json().results[0].ok, true)
    const retried = await retryGlobalAdminLock(() => f.app.inject({ method: 'PATCH', url: `/api/admin/users/${f.admin1}`, headers: f.second, payload: { status: 'DISABLED' } }))
    assert.equal(retried.statusCode, 200)
  } finally { await lock.query('ROLLBACK').catch(() => {}); lock.release(); if (pending) await pending.catch(() => {}); await f.close() }
})
