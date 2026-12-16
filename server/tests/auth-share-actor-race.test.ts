import { test, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { applyFixtureMigrations } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerAdmin } from '../src/admin'
import { registerShares } from '../src/shares'

const databaseUrl = process.env.TEST_DATABASE_URL
const schema = `share_actor_${randomBytes(8).toString('hex')}`
const password = randomBytes(24).toString('base64url')
const ids = { actor: randomUUID(), controller: randomUUID(), owner: randomUUID() }
let host: Pool, pool: Pool, hash: string
const options = { timeout: 6000, skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }

before(async () => {
  if (!databaseUrl) return
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  host = new Pool({ connectionString: databaseUrl })
  await host.query(`CREATE SCHEMA "${schema}"`)
  pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  await applyFixtureMigrations(pool)
  hash = await argon2.hash(password)
})
beforeEach(async () => {
  if (!databaseUrl) return
  // This suite owns its schema; clear ACL and other node dependents as well.
  await pool.query('TRUNCATE shares,uploads,nodes,sessions CASCADE')
  await pool.query('DELETE FROM users')
  await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'actor',$4,'ADMIN'),($2,'controller',$4,'ADMIN'),($3,'owner',$4,'USER')", [ids.actor,ids.controller,ids.owner,hash])
})
after(async () => {
  if (!databaseUrl) return
  await pool?.end()
  await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await host.end()
})

for (const change of ['disable','demote','delete','reset','logout','expire'] as const) {
  for (const operation of ['access','inspect','create','edit','revoke'] as const) {
    test(`stale admin ${change} cannot ${operation} another owner's file`, options, async () => {
      let mark!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { mark = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      let signed = 0
      const node = randomUUID(), share = randomUUID()
      const expiry = new Date(Date.now() + 86_400_000)
      const app = Fastify()
      try {
        await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,object_key) VALUES($1,$2,'file','owner.jpg','image/jpeg',$3)", [node,ids.owner,randomUUID()])
        if (operation !== 'create') await pool.query('INSERT INTO shares(id,node_id,token,share_expires_at) VALUES($1,$2,$3,$4)', [share,node,randomBytes(32).toString('base64url'),expiry])
        await registerAuth(app, pool)
        await registerAdmin(app, pool)
        app.addHook('preHandler', async req => { if (req.headers['x-test-gated'] === 'yes') { mark(); await gate } })
        const storage = { presignGet: async () => { signed++; return 'https://objects.invalid/short' } }
        await registerShares(app, pool, storage as never)
        async function headers(username: string) {
          const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
          assert.equal(login.statusCode, 200)
          return { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
        }
        const controller = await headers('controller'), actor = await headers('actor')
        const gated = { ...actor, 'x-test-gated': 'yes' }
        const pending = operation === 'access'
          ? app.inject({ method: 'GET', url: `/api/files/${node}/access`, headers: gated })
          : operation === 'inspect'
            ? app.inject({ method: 'GET', url: `/api/files/${node}/share`, headers: gated })
            : operation === 'create'
              ? app.inject({ method: 'POST', url: `/api/files/${node}/share`, headers: gated })
              : operation === 'edit'
                ? app.inject({ method: 'PATCH', url: `/api/files/${node}/share`, headers: gated, payload: { validity: '7d' } })
                : app.inject({ method: 'DELETE', url: `/api/files/${node}/share`, headers: gated })
        await reached
        if (change === 'logout') {
          assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: actor })).statusCode, 200)
        } else if (change === 'expire') {
          await pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1", [ids.actor])
        } else {
          const normalRole = (await pool.query("SELECT id FROM roles WHERE system_key='USER'")).rows[0].id
          const update = change === 'disable'
            ? await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.actor}`, headers: controller, payload: { status: 'DISABLED' } })
            : change === 'demote'
              ? await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.actor}`, headers: controller, payload: { roleId: normalRole } })
              : change === 'delete'
                ? await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.actor}`, headers: controller })
                : await app.inject({ method: 'POST', url: `/api/admin/users/${ids.actor}/password`, headers: controller, payload: { password: randomBytes(24).toString('base64url') } })
          assert.equal(update.statusCode, 200)
        }
        release()
        const result = await pending
        assert.equal(result.statusCode, 403, `stale actor received HTTP ${result.statusCode}`)
        assert.equal(signed, 0)
        const rows = await pool.query('SELECT revoked_at,share_expires_at FROM shares WHERE node_id=$1', [node])
        assert.equal(rows.rowCount, operation === 'create' ? 0 : 1)
        if (operation !== 'create') {
          assert.equal(rows.rows[0].revoked_at, null)
          assert.equal(new Date(rows.rows[0].share_expires_at).getTime(), expiry.getTime())
        }
      } finally { release(); await app.close() }
    })
  }
}

test('private URL signing and actor disable serialize without returning a post-disable URL', options, async () => {
  let entered!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const node = randomUUID()
  const app = Fastify()
  try {
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,object_key) VALUES($1,$2,'file','owner.jpg','image/jpeg',$3)", [node,ids.owner,randomUUID()])
    await registerAuth(app, pool)
    await registerAdmin(app, pool)
    await registerShares(app, pool, { presignGet: async () => { entered(); await gate; return 'https://objects.invalid/short' } } as never)
    async function headers(username: string) {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
      assert.equal(login.statusCode, 200)
      return { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
    }
    const actor = await headers('actor'), controller = await headers('controller')
    const pending = app.inject({ method: 'GET', url: `/api/files/${node}/access`, headers: actor })
    await reached
    const disable = () => app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.actor}`, headers: controller, payload: { status: 'DISABLED' } })
    const attempt = await disable()
    assert.ok(attempt.statusCode === 200 || attempt.statusCode === 409)
    release()
    const access = await pending
    if (attempt.statusCode === 200) {
      assert.ok(access.statusCode >= 400, `a disabled actor received HTTP ${access.statusCode}`)
      assert.ok(!access.body.includes('objects.invalid'))
    } else {
      assert.equal(access.statusCode, 200)
      assert.equal((await disable()).statusCode, 200)
    }
  } finally { release(); await app.close() }
})
