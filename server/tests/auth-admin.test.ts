import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify, { type FastifyRequest } from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { applyFixtureMigrations } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerAdmin } from '../src/admin'

const databaseUrl = process.env.TEST_DATABASE_URL
const schema = `admin_test_${randomBytes(8).toString('hex')}`
const ids = { admin: randomUUID(), admin2: randomUUID(), user: randomUUID() }
const password = randomBytes(24).toString('base64url')
const opts = { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }
let host: Pool, pool: Pool, hash: string

before(async () => {
  if (!databaseUrl) return
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  host = new Pool({ connectionString: databaseUrl })
  await host.query(`CREATE SCHEMA "${schema}"`)
  pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  await applyFixtureMigrations(pool)
  hash = await argon2.hash(password, { type: argon2.argon2id })
})
beforeEach(async () => {
  if (!databaseUrl) return
  await pool.query('TRUNCATE shares,uploads,nodes,sessions CASCADE')
  await pool.query('DELETE FROM users')
  await pool.query('DELETE FROM roles WHERE system_key IS NULL')
  await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'admin-one',$4,'ADMIN'),($2,'admin-two',$4,'ADMIN'),($3,'person',$4,'USER')", [ids.admin,ids.admin2,ids.user,hash])
})
after(async () => {
  if (!databaseUrl) return
  await pool?.end()
  await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await host.end()
})
async function setup(gate?: (req: FastifyRequest) => Promise<void>) {
  const app = Fastify()
  await registerAuth(app, pool)
  if (gate) app.addHook('preHandler', gate)
  await registerAdmin(app, pool)
  const login = (username: string, pass = password) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: pass } })
  async function headers(username: string) {
    const response = await login(username)
    assert.equal(response.statusCode, 200)
    return { cookie: String(response.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': response.json().csrfToken as string }
  }
  const roles = await pool.query<{ id: string; system_key: string }>('SELECT id,system_key FROM roles WHERE system_key IS NOT NULL')
  return { app, login, admin: await headers('admin-one'), admin2: await headers('admin-two'), user: await headers('person'),
    adminRole: roles.rows.find(r => r.system_key === 'ADMIN')!.id, userRole: roles.rows.find(r => r.system_key === 'USER')!.id }
}

test('admin APIs enforce login, role, CSRF and origin; custom roles remain USER', opts, async () => {
  const { app, admin, user } = await setup()
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/roles' })).statusCode, 401)
    assert.equal((await app.inject({ method: 'GET', url: '/api/admin/roles', headers: user })).statusCode, 403)
    const list = await app.inject({ method: 'GET', url: '/api/admin/roles?page=1&q=', headers: admin })
    assert.equal(list.statusCode, 200)
    assert.equal(list.json().pageSize, 50)
    assert.equal(list.json().total, 2)
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/roles', headers: { cookie: admin.cookie }, payload: { name: 'readable', description: 'label' } })).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/roles', headers: { ...admin, origin: 'https://untrusted.invalid' }, payload: { name: 'readable', description: 'label' } })).statusCode, 403)
    const created = await app.inject({ method: 'POST', url: '/api/admin/roles', headers: admin, payload: { name: 'readable', description: 'label' } })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().role.systemKey, null)
    assert.equal(created.json().role.effectiveRole, 'USER')
    const privilegeAttempt = await app.inject({ method: 'POST', url: '/api/admin/roles', headers: admin, payload: { name: 'pretend-admin', description: '', systemKey: 'ADMIN' } })
    assert.ok(privilegeAttempt.statusCode >= 400)
  } finally { await app.close() }
})

test('user create, search, rename, role change and role CRUD preserve contract', opts, async () => {
  const { app, admin, login, adminRole } = await setup()
  try {
    const role = await app.inject({ method: 'POST', url: '/api/admin/roles', headers: admin, payload: { name: 'team-one', description: 'description' } })
    const roleId = role.json().role.id as string
    const newPassword = randomBytes(24).toString('base64url')
    const created = await app.inject({ method: 'POST', url: '/api/admin/users', headers: admin, payload: { username: 'new-person', roleId, password: newPassword } })
    assert.equal(created.statusCode, 200)
    const person = created.json().user
    assert.deepEqual({ username: person.username, role: person.role, roleId: person.roleId, roleName: person.roleName, status: person.status }, { username: 'new-person', role: 'USER', roleId, roleName: 'team-one', status: 'ACTIVE' })
    assert.ok(!('password' in person) && !('passwordHash' in person))
    const newLogin = await login('new-person', newPassword)
    assert.equal(newLogin.statusCode, 200)
    assert.equal(newLogin.json().user.roleId, roleId)
    const filtered = await app.inject({ method: 'GET', url: '/api/admin/users?page=1&q=new-person&status=ACTIVE', headers: admin })
    assert.equal(filtered.statusCode, 200)
    assert.equal(filtered.json().total, 1)
    assert.equal(filtered.json().pageSize, 50)
    assert.equal(filtered.json().items[0].id, person.id)
    const promoted = await app.inject({ method: 'PATCH', url: `/api/admin/users/${person.id}`, headers: admin, payload: { username: 'renamed-person', roleId: adminRole } })
    assert.equal(promoted.statusCode, 200)
    assert.equal(promoted.json().user.role, 'ADMIN')
    assert.equal(promoted.json().user.username, 'renamed-person')
    const oldCookie = String(newLogin.headers['set-cookie']).split(';', 1)[0]
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } })).json().user, null)
    const editedRole = await app.inject({ method: 'PATCH', url: `/api/admin/roles/${roleId}`, headers: admin, payload: { name: 'team-renamed', description: 'updated' } })
    assert.equal(editedRole.statusCode, 200)
    assert.equal(editedRole.json().role.name, 'team-renamed')
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/roles/${roleId}`, headers: admin })).statusCode, 200)
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/roles/${adminRole}`, headers: admin })).statusCode, 409)
  } finally { await app.close() }
})

test('disable suspends login and revokes sessions; password reset invalidates old credentials', opts, async () => {
  const { app, admin, user, login } = await setup()
  try {
    const node = randomUUID(), share = randomUUID()
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name) VALUES($1,$2,'file','paused.jpg')", [node,ids.user])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [share,node,randomBytes(32).toString('base64url')])
    const disabled = await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.user}`, headers: admin, payload: { status: 'DISABLED' } })
    assert.equal(disabled.statusCode, 200)
    assert.equal(disabled.json().user.status, 'DISABLED')
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: user.cookie } })).json().user, null)
    assert.equal((await login('person')).statusCode, 401)
    assert.equal((await pool.query('SELECT revoked_at FROM shares WHERE id=$1', [share])).rows[0].revoked_at, null)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.user}`, headers: admin, payload: { status: 'ACTIVE' } })).statusCode, 200)
    const prior = await login('person')
    assert.equal(prior.statusCode, 200)
    const replacement = randomBytes(24).toString('base64url')
    assert.equal((await app.inject({ method: 'POST', url: `/api/admin/users/${ids.user}/password`, headers: admin, payload: { password: replacement } })).statusCode, 200)
    const priorCookie = String(prior.headers['set-cookie']).split(';', 1)[0]
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: priorCookie } })).json().user, null)
    assert.equal((await login('person')).statusCode, 401)
    assert.equal((await login('person', replacement)).statusCode, 200)
  } finally { await app.close() }
})

test('soft deletion retains files, revokes shares and sessions, and restore keeps shares revoked', opts, async () => {
  const { app, admin, user, login, userRole } = await setup()
  try {
    const node = randomUUID(), share = randomUUID(), objectKey = randomUUID()
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,object_key) VALUES($1,$2,'file','owned.jpg',$3)", [node,ids.user,objectKey])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [share,node,randomBytes(32).toString('base64url')])
    const deleted = await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.user}`, headers: admin })
    assert.equal(deleted.statusCode, 200)
    assert.equal((await pool.query('SELECT status FROM users WHERE id=$1', [ids.user])).rows[0].status, 'DELETED')
    const stored = (await pool.query('SELECT owner_id,object_key FROM nodes WHERE id=$1', [node])).rows[0]
    assert.ok(stored.owner_id === ids.user && stored.object_key === objectKey)
    const shared = (await pool.query('SELECT revoked_at,revoked_reason FROM shares WHERE id=$1', [share])).rows[0]
    assert.ok(shared.revoked_at)
    assert.equal(shared.revoked_reason, 'USER_DELETED')
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: user.cookie } })).json().user, null)
    assert.equal((await login('person')).statusCode, 401)
    assert.equal((await app.inject({ method: 'POST', url: '/api/admin/users', headers: admin, payload: { username: 'person', roleId: userRole, password } })).statusCode, 409)
    const replacement = randomBytes(24).toString('base64url')
    const restored = await app.inject({ method: 'POST', url: `/api/admin/users/${ids.user}/restore`, headers: admin, payload: { password: replacement } })
    assert.equal(restored.statusCode, 200)
    assert.equal(restored.json().user.status, 'ACTIVE')
    assert.equal(restored.json().user.id, ids.user)
    assert.equal((await login('person', replacement)).statusCode, 200)
    assert.ok((await pool.query('SELECT revoked_at FROM shares WHERE id=$1', [share])).rows[0].revoked_at)
    const recovered = (await pool.query('SELECT owner_id,object_key FROM nodes WHERE id=$1', [node])).rows[0]
    assert.ok(recovered.owner_id === ids.user && recovered.object_key === objectKey)
  } finally { await app.close() }
})

test('parallel admin demotions keep at least one active administrator', opts, async () => {
  let resolveGate!: () => void
  const reached = new Promise<void>(resolve => { resolveGate = resolve })
  let arrived = 0
  const { app, admin, admin2, userRole } = await setup(async req => {
    if (req.method !== 'PATCH' || !req.url.startsWith('/api/admin/users/')) return
    arrived++
    if (arrived === 2) resolveGate()
    if (arrived <= 2) await reached
  })
  try {
    const [one,two] = await Promise.all([
      app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin2}`, headers: admin, payload: { status: 'DISABLED' } }),
      app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin}`, headers: admin2, payload: { status: 'DISABLED' } }),
    ])
    assert.equal([one,two].filter(r => r.statusCode === 200).length, 1)
    assert.equal(arrived, 2)
    assert.ok([one,two].some(r => [403,409].includes(r.statusCode)), `statuses: ${one.statusCode},${two.statusCode}`)
    const count = await pool.query("SELECT count(*)::int AS n FROM users WHERE role='ADMIN' AND status='ACTIVE'")
    assert.equal(count.rows[0].n, 1)
    const survivor = one.statusCode === 200 ? { id: ids.admin, headers: admin } : { id: ids.admin2, headers: admin2 }
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/users/${survivor.id}`, headers: survivor.headers })).statusCode, 409)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${survivor.id}`, headers: survivor.headers, payload: { roleId: userRole } })).statusCode, 409)
  } finally { await app.close() }
})

test('an admin demoted while a request is in flight cannot use the old authority', opts, async () => {
  let markReached!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { markReached = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const { app, admin, admin2, userRole } = await setup(async req => {
    if (req.method === 'PATCH' && req.url === `/api/admin/users/${ids.admin}` && req.headers['x-test-gated'] === 'yes') {
      markReached()
      await gate
    }
  })
  try {
    const pending = app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin}`, headers: { ...admin2, 'x-test-gated': 'yes' }, payload: { status: 'DISABLED' } })
    await reached
    const demoted = await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin2}`, headers: admin, payload: { roleId: userRole } })
    assert.equal(demoted.statusCode, 200)
    release()
    assert.equal((await pending).statusCode, 403)
    const remaining = await pool.query('SELECT role,status FROM users WHERE id=$1', [ids.admin])
    assert.deepEqual(remaining.rows[0], { role: 'ADMIN', status: 'ACTIVE' })
  } finally { release(); await app.close() }
})

test('target owner lock contention returns retryable conflict without changing account or shares', opts, async () => {
  const { app, admin } = await setup()
  const client = await pool.connect()
  let open = false
  try {
    const node = randomUUID(), share = randomUUID()
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name) VALUES($1,$2,'file','one.jpg')", [node,ids.user])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [share,node,randomBytes(32).toString('base64url')])
    await client.query('BEGIN'); open = true
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [ids.user])
    const result = await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.user}`, headers: admin })
    assert.equal(result.statusCode, 409)
    assert.match(result.json().error, /稍后重试/)
    assert.equal((await pool.query('SELECT status FROM users WHERE id=$1', [ids.user])).rows[0].status, 'ACTIVE')
    assert.equal((await pool.query('SELECT revoked_at FROM shares WHERE id=$1', [share])).rows[0].revoked_at, null)
    await client.query('COMMIT'); open = false
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.user}`, headers: admin })).statusCode, 200)
  } finally {
    if (open) await client.query('ROLLBACK')
    client.release()
    await app.close()
  }
})

test('user and role lists are server-paginated and role deletion respects all references', opts, async () => {
  const { app, admin } = await setup()
  try {
    const role = (await app.inject({ method: 'POST', url: '/api/admin/roles', headers: admin, payload: { name: 'assigned-role', description: '' } })).json().role
    const userIds = Array.from({ length: 55 }, () => randomUUID())
    await pool.query(`INSERT INTO users(id,username,password_hash,role,role_id,status)
      SELECT value::uuid,'paged-' || ord,$2,'USER',$3,'DISABLED' FROM unnest($1::text[]) WITH ORDINALITY AS t(value,ord)`, [userIds,hash,role.id])
    const first = await app.inject({ method: 'GET', url: '/api/admin/users?page=1&q=paged-&status=DISABLED', headers: admin })
    const second = await app.inject({ method: 'GET', url: '/api/admin/users?page=2&q=paged-&status=DISABLED', headers: admin })
    assert.equal(first.json().total, 55)
    assert.equal(first.json().items.length, 50)
    assert.equal(second.json().items.length, 5)
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/roles/${role.id}`, headers: admin })).statusCode, 409)
    for (let i = 0; i < 51; i++) await pool.query('INSERT INTO roles(id,name,description) VALUES($1,$2,$3)', [randomUUID(),`paged-role-${i}`,''])
    const roles1 = await app.inject({ method: 'GET', url: '/api/admin/roles?page=1&q=paged-role-', headers: admin })
    const roles2 = await app.inject({ method: 'GET', url: '/api/admin/roles?page=2&q=paged-role-', headers: admin })
    assert.equal(roles1.json().total, 51)
    assert.equal(roles1.json().items.length, 50)
    assert.equal(roles2.json().items.length, 1)
  } finally { await app.close() }
})

for (const variant of ['disable','delete','role','password'] as const) {
  test(`in-flight login is rejected when an administrator applies ${variant}`, opts, async () => {
    const { app, admin, adminRole } = await setup()
    let release!: () => void, mark!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { mark = resolve })
    let delayed = false
    const guardedPool = {
      query: async (...args: unknown[]) => {
        const result = await (pool.query as (...a: unknown[]) => Promise<unknown>).apply(pool, args)
        if (!delayed && typeof args[0] === 'string' && args[0].includes('u.password_hash') && args[0].includes('WHERE u.username=$1') && (args[1] as unknown[])?.[0] === 'person') {
          delayed = true; mark(); await gate
        }
        return result
      },
      connect: pool.connect.bind(pool),
    } as unknown as Pool
    const loginApp = Fastify()
    await registerAuth(loginApp, guardedPool)
    try {
      const pending = loginApp.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'person', password } })
      await reached
      const response = variant === 'disable'
        ? await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.user}`, headers: admin, payload: { status: 'DISABLED' } })
        : variant === 'delete'
          ? await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.user}`, headers: admin })
          : variant === 'role'
            ? await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.user}`, headers: admin, payload: { roleId: adminRole } })
            : await app.inject({ method: 'POST', url: `/api/admin/users/${ids.user}/password`, headers: admin, payload: { password: randomBytes(24).toString('base64url') } })
      assert.equal(response.statusCode, 200)
      release()
      assert.equal((await pending).statusCode, 401)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id=$1', [ids.user])).rows[0].n, 0)
    } finally { release(); await loginApp.close(); await app.close() }
  })
}

for (const action of ['delete','disable','demote'] as const) {
  test(`an admin cannot ${action} self even when another admin is active`, opts, async () => {
    const { app, admin, userRole } = await setup()
    try {
      const response = action === 'delete'
        ? await app.inject({ method: 'DELETE', url: `/api/admin/users/${ids.admin}`, headers: admin })
        : await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin}`, headers: admin, payload: action === 'disable' ? { status: 'DISABLED' } : { roleId: userRole } })
      assert.equal(response.statusCode, 409)
      const row = (await pool.query('SELECT role,status FROM users WHERE id=$1', [ids.admin])).rows[0]
      assert.deepEqual(row, { role: 'ADMIN', status: 'ACTIVE' })
      assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: admin.cookie } })).json().user.id, ids.admin)
    } finally { await app.close() }
  })
}

test('an admin may edit own username and reset own password', opts, async () => {
  const { app, admin, login } = await setup()
  try {
    const renamed = await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin}`, headers: admin, payload: { username: 'renamed-admin-one' } })
    assert.equal(renamed.statusCode, 200)
    const renewed = await login('renamed-admin-one')
    assert.equal(renewed.statusCode, 200)
    const headers = { cookie: String(renewed.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': renewed.json().csrfToken as string }
    const replacement = randomBytes(24).toString('base64url')
    const reset = await app.inject({ method: 'POST', url: `/api/admin/users/${ids.admin}/password`, headers, payload: { password: replacement } })
    assert.equal(reset.statusCode, 200)
    assert.equal((await login('renamed-admin-one', replacement)).statusCode, 200)
  } finally { await app.close() }
})

test('in-flight admin list rechecks authority after a concurrent demotion', opts, async () => {
  let markReached!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { markReached = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const { app, admin, admin2, userRole } = await setup(async req => {
    if (req.method === 'GET' && req.url === '/api/admin/users' && req.headers['x-test-gated'] === 'yes') {
      markReached(); await gate
    }
  })
  try {
    const pending = app.inject({ method: 'GET', url: '/api/admin/users', headers: { ...admin2, 'x-test-gated': 'yes' } })
    await reached
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${ids.admin2}`, headers: admin, payload: { roleId: userRole } })).statusCode, 200)
    release()
    assert.equal((await pending).statusCode, 403)
  } finally { release(); await app.close() }
})

test('logout during admin authorization prevents a stale privileged mutation', opts, async () => {
  let mark!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { mark = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let blocked = false
  const guardedPool = {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = await pool.connect()
      return {
        query: async (...args: unknown[]) => {
          const result = await (client.query as (...a: unknown[]) => Promise<unknown>).apply(client, args)
          if (!blocked && typeof args[0] === 'string' && args[0].includes('FROM users u JOIN sessions s') && args[0].includes('FOR UPDATE OF u')) {
            blocked = true; mark(); await gate
          }
          return result
        },
        release: client.release.bind(client),
      }
    },
  } as unknown as Pool
  const app = Fastify()
  await registerAuth(app, pool)
  await registerAdmin(app, guardedPool)
  try {
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin-one', password } })
    assert.equal(login.statusCode, 200)
    const headers = { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
    const pending = app.inject({ method: 'POST', url: '/api/admin/roles', headers, payload: { name: 'after-logout', description: '' } })
    await reached
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode, 200)
    release()
    assert.equal((await pending).statusCode, 403)
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM roles WHERE name='after-logout'")).rows[0].n, 0)
  } finally { release(); await app.close() }
})

test('multi-role updates, resource rules and constrained admin delegation are persisted and enforced', opts, async () => {
  const { app, admin, user, login } = await setup()
  const request = (method: 'POST'|'PATCH'|'GET'|'PUT', url: string, headers = admin, payload?: object) => app.inject({ method,url,headers,payload })
  try {
    const newRole = async (name:string, permissions:Record<string,string>) => {
      const result = await request('POST','/api/admin/roles',admin,{name, permissions})
      assert.equal(result.statusCode,200,result.body)
      return result.json().role.id as string
    }
    const a=await newRole('ops',{ 'users.create':'all','users.status':'all' })
    const b=await newRole('browse',{ 'files.list':'mine','shares.manage':'all' })
    const rules=[{action:'files.download',scope:'all',effect:'DENY'}]
    const edited=await request('PATCH','/api/admin/users/'+ids.user,admin,{roleIds:[a,b],permissionOverrides:rules})
    assert.equal(edited.statusCode,200,edited.body)
    assert.deepEqual(edited.json().user.permissionOverrides,rules)
    const me=await request('GET','/api/auth/me',user)
    const current=me.json().user
    assert.deepEqual(current.roles.map((role:{id:string})=>role.id).sort(),[a,b].sort())
    assert.ok(current.globalActions.includes('users.create') && current.globalActions.includes('files.list'))
    assert.equal((await request('POST','/api/admin/users',user,{username:'smuggled',roleIds:[a],password})).statusCode,403)
    const pending=await request('POST','/api/admin/users',user,{username:'pending',password})
    assert.equal(pending.statusCode,200,pending.body)
    assert.equal(pending.json().user.permissionPending,true)
    assert.equal((await login('pending')).statusCode,401)
    assert.equal((await request('PATCH','/api/admin/users/'+ids.admin2,user,{status:'DISABLED'})).statusCode,403)
    const node=randomUUID()
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name) VALUES($1,$2,'file','rules.jpg')",[node,ids.admin])
    const acl=[{subjectType:'ROLE',subjectId:b,action:'files.preview',effect:'ALLOW'}]
    const path='/api/admin/files/'+node+'/permissions'
    assert.equal((await request('PUT',path,user,{rules:acl})).statusCode,403)
    assert.deepEqual((await request('PUT',path,admin,{rules:acl})).json(),{rules:acl})
    assert.deepEqual((await request('GET',path,admin)).json(),{rules:acl})
    const links=[randomUUID(),randomUUID()]
    await pool.query("INSERT INTO shares(id,node_id,token,created_by) VALUES($1,$3,$4,$6),($2,$3,$5,$7)",
      [...links,node,randomBytes(32).toString('base64url'),randomBytes(32).toString('base64url'),ids.user,ids.admin2])
    const linkState=async () => (await pool.query("SELECT id,revoked_reason FROM shares WHERE id=ANY($1::uuid[])",[links])).rows
    assert.equal((await request('PUT',path,admin,{rules:[...acl,{subjectType:'USER',subjectId:ids.user,action:'shares.manage',effect:'DENY'}]})).statusCode,200)
    assert.equal((await linkState()).find(row=>row.id===links[0]).revoked_reason,'PERMISSION_REVOKED')
    assert.equal((await linkState()).find(row=>row.id===links[1]).revoked_reason,null)
    assert.equal((await request('PUT',path,admin,{rules:acl})).statusCode,200)
    assert.equal((await linkState()).find(row=>row.id===links[0]).revoked_reason,'PERMISSION_REVOKED')
  } finally { await app.close() }
})
