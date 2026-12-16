import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { registerAuth, requireUser } from '../src/auth'
import { applyFixtureMigrations } from './drive-migrations'

// Never silently use DATABASE_URL: these tests create and drop an isolated schema.
const databaseUrl = process.env.TEST_DATABASE_URL
const schema = `auth_test_${randomBytes(8).toString('hex')}`
const secret = () => randomBytes(24).toString('base64url')
const initialPassword = secret()
let adminPool: Pool
let pool: Pool
const userId = randomUUID()
const origin = 'http://localhost:3000'

before(async () => {
  if (!databaseUrl) return
  process.env.PUBLIC_ORIGIN = origin
  process.env.COOKIE_SECURE = 'true'
  adminPool = new Pool({ connectionString: databaseUrl })
  await adminPool.query(`CREATE SCHEMA "${schema}"`)
  pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  await applyFixtureMigrations(pool)
  await pool.query('INSERT INTO users(id, username, password_hash, role) VALUES ($1, $2, $3, $4)', [userId, 'account', await argon2.hash(initialPassword), 'USER'])
})
after(async () => {
  if (!databaseUrl) return
  await pool?.end()
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await adminPool.end()
})

async function server() {
  const app = Fastify()
  await registerAuth(app, pool)
  app.post('/api/private', async (req, reply) => requireUser(req, reply) ? { ok: true } : reply)
  return app
}
const opts = { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }

test('session cookie, Origin, CSRF and logout are enforced', opts, async () => {
  const app = await server()
  try {
    const anonymous = await app.inject({ method: 'GET', url: '/api/auth/me' })
    assert.deepEqual(anonymous.json(), { user: null, csrfToken: null })
    const badOrigin = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: 'https://attacker.invalid' }, payload: { username: 'account', password: initialPassword } })
    assert.equal(badOrigin.statusCode, 403)
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin }, payload: { username: 'account', password: initialPassword } })
    assert.equal(login.statusCode, 200)
    const builtin = (await pool.query("SELECT id,name FROM roles WHERE system_key='USER'")).rows[0]
    const {roles, globalActions,...identity} = login.json().user
    assert.deepEqual(identity, { id: userId, username: 'account', role: 'USER', roleId: builtin.id, roleName: builtin.name, status: 'ACTIVE' })
    assert.deepEqual(roles,[builtin])
    assert.ok(globalActions.includes('files.list') && !globalActions.includes('files.crossScope'))
    const setCookie = String(login.headers['set-cookie'])
    assert.match(setCookie, /HttpOnly/i)
    assert.match(setCookie, /Secure/i)
    assert.match(setCookie, /SameSite=Strict/i)
    const cookie = setCookie.split(';', 1)[0]
    const csrf = login.json().csrfToken as string
    assert.ok(csrf.length >= 32)
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
    assert.equal(me.json().user.id, userId)
    assert.ok(me.json().csrfToken === csrf)
    assert.equal((await app.inject({ method: 'POST', url: '/api/private', headers: { cookie } })).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/api/private', headers: { cookie, origin: 'https://attacker.invalid', 'x-csrf-token': csrf } })).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/api/private', headers: { cookie, origin, 'x-csrf-token': csrf } })).statusCode, 200)
    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin, 'x-csrf-token': csrf } })
    assert.equal(logout.statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user, null)
  } finally { await app.close() }
})

test('password changes require the old password and revoke other sessions', opts, async () => {
  const app = await server()
  try {
    async function login(password: string) {
      return app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'account', password } })
    }
    const first = await login(initialPassword)
    const second = await login(initialPassword)
    assert.equal(first.statusCode, 200)
    assert.equal(second.statusCode, 200)
    const cookie = String(first.headers['set-cookie']).split(';', 1)[0]
    const otherCookie = String(second.headers['set-cookie']).split(';', 1)[0]
    const headers = { cookie, 'x-csrf-token': first.json().csrfToken as string }
    const replacement = secret()
    assert.equal((await app.inject({ method: 'PUT', url: '/api/auth/password', headers, payload: { oldPassword: secret(), newPassword: replacement } })).statusCode, 400)
    assert.equal((await app.inject({ method: 'PUT', url: '/api/auth/password', headers, payload: { oldPassword: initialPassword, newPassword: replacement } })).statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } })).json().user, null)
    assert.equal((await login(initialPassword)).statusCode, 401)
    assert.equal((await login(replacement)).statusCode, 200)
    // Restore so subsequent tests do not depend on order.
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await argon2.hash(initialPassword), userId])
  } finally { await app.close() }
})

test('repeated failed logins are rate limited even across different usernames', opts, async () => {
  const app = await server()
  try {
    let response
    for (let i = 0; i < 12; i++) response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: `unknown-${i}`, password: secret() } })
    assert.equal(response?.statusCode, 429)
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'account', password: initialPassword } })).statusCode, 429)
  } finally { await app.close() }
})

test('an in-flight login with a stale password cannot outlive a password change', opts, async () => {
  const app = await server()
  let releaseLookup!: () => void
  let markLookup!: () => void
  const ready = new Promise<void>(resolve => { markLookup = resolve })
  const gate = new Promise<void>(resolve => { releaseLookup = resolve })
  let delayed = false
  const guardedPool = {
    query: async (...args: unknown[]) => {
      const result = await (pool.query as (...a: unknown[]) => Promise<unknown>).apply(pool, args)
      if (!delayed && typeof args[0] === 'string' && args[0].includes('u.password_hash') && args[0].includes('WHERE u.username=$1')) {
        delayed = true
        markLookup()
        await gate
      }
      return result
    },
    connect: pool.connect.bind(pool),
  } as unknown as Pool
  const delayedApp = Fastify()
  await registerAuth(delayedApp, guardedPool)
  try {
    const first = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'account', password: initialPassword } })
    assert.equal(first.statusCode, 200)
    const cookie = String(first.headers['set-cookie']).split(';', 1)[0]
    const pending = delayedApp.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'account', password: initialPassword } })
    await ready
    const replacement = secret()
    const update = await app.inject({ method: 'PUT', url: '/api/auth/password', headers: { cookie, 'x-csrf-token': first.json().csrfToken as string }, payload: { oldPassword: initialPassword, newPassword: replacement } })
    assert.equal(update.statusCode, 200)
    releaseLookup()
    assert.equal((await pending).statusCode, 401)
  } finally {
    releaseLookup()
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await argon2.hash(initialPassword), userId])
    await delayedApp.close()
    await app.close()
  }
})

test('parallel failed login attempts cannot bypass the per-client limit', opts, async () => {
  const app = await server()
  try {
    const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: `unknown-parallel-${i}`, password: secret() } })))
    assert.ok(attempts.some(r => r.statusCode === 429))
    assert.ok(attempts.filter(r => r.statusCode === 401).length <= 10)
  } finally { await app.close() }
})
