import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { registerAuth } from '../src/auth'
import { registerDrive } from '../src/drive'
import { guardPermissions } from '../src/permissions'
import { applyFixtureMigrations } from './drive-migrations'

const databaseUrl = process.env.TEST_DATABASE_URL
const schema = `drive_test_${randomBytes(8).toString('hex')}`
const password = randomBytes(24).toString('base64url')
const ids = { admin: randomUUID(), alice: randomUUID(), bob: randomUUID() }
let adminPool: Pool
let pool: Pool
const opts = { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }

before(async () => {
  if (!databaseUrl) return
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  adminPool = new Pool({ connectionString: databaseUrl })
  await adminPool.query(`CREATE SCHEMA "${schema}"`)
  pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, application_name: schema })
  await applyFixtureMigrations(pool)
  const hash = await argon2.hash(password)
  await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES ($1,$2,$3,$4),($5,$6,$3,$7),($8,$9,$3,$7)', [ids.admin,'admin',hash,'ADMIN',ids.alice,'alice','USER',ids.bob,'bob'])
})
beforeEach(async () => { if (databaseUrl) await pool.query('TRUNCATE shares, uploads, storage_user_rules, nodes, sessions CASCADE') })
after(async () => {
  if (!databaseUrl) return
  await pool?.end()
  await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await adminPool.end()
})
async function setup() {
  const app = Fastify()
  await registerAuth(app, pool)
  await registerDrive(app, pool)
  async function headers(username: string) {
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
    assert.equal(login.statusCode, 200)
    return { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
  }
  return { app, admin: await headers('admin'), alice: await headers('alice'), bob: await headers('bob') }
}
async function addNode(owner: string, name: string, kind: 'file'|'folder', parentId: string|null = null, mimeType: string|null = null) {
  const id = randomUUID()
  await pool.query('INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type) VALUES($1,$2,$3,$4,$5,$6)', [id,owner,parentId,kind,name,mimeType])
  return id
}
async function rule(node: string, actor: string, action: string, effect: 'ALLOW'|'DENY' = 'ALLOW') {
  await pool.query("INSERT INTO storage_node_rules(node_id,subject_type,subject_id,action,effect) VALUES($1,'USER',$2,$3,$4)",
    [node,actor,action,effect])
}

test('lists 50 results, includes folders in type filters, and isolates owners', opts, async () => {
  const { app, admin, alice, bob } = await setup()
  try {
    const folder = await addNode(ids.alice, 'Pictures', 'folder')
    for (let i = 0; i < 54; i++) await addNode(ids.alice, `photo-${i}.jpg`, 'file', null, 'image/jpeg')
    await addNode(ids.alice, 'movie.mp4', 'file', null, 'video/mp4')
    await addNode(ids.bob, 'private.jpg', 'file', null, 'image/jpeg')
    const list = await app.inject({ method: 'GET', url: '/api/files?page=1&type=image', headers: alice })
    assert.equal(list.statusCode, 200)
    assert.equal(list.json().total, 55)
    assert.equal(list.json().pageSize, 50)
    assert.equal(list.json().items.length, 50)
    assert.equal(list.json().items[0].id, folder)
    assert.ok(list.json().items.every((x: { ownerId: string }) => x.ownerId === ids.alice))
    assert.ok(!('objectKey' in list.json().items[0]))
    assert.equal((await app.inject({ method: 'GET', url: '/api/files?page=2&type=image', headers: alice })).json().items.length, 5)
    assert.equal((await app.inject({ method: 'GET', url: '/api/files?scope=all', headers: bob })).json().total, 1)
    assert.equal((await app.inject({ method: 'GET', url: `/api/files?scope=all&ownerId=${ids.bob}`, headers: admin })).json().total, 1)
    assert.equal((await app.inject({ method: 'GET', url: `/api/files?parentId=${folder}`, headers: bob })).statusCode, 404)
    const inside = await app.inject({ method: 'GET', url: `/api/files?parentId=${folder}`, headers: alice })
    assert.deepEqual(inside.json().breadcrumbs, [{ id: folder, name: 'Pictures' }])
    assert.ok(inside.json().allowedActions.includes('files.mkdir'))
    assert.ok(list.json().items[0].allowedActions.includes('files.list'))
    assert.ok(!list.json().items[0].allowedActions.includes('files.download'))
    const users = await app.inject({ method: 'GET', url: '/api/users', headers: alice })
    assert.deepEqual(users.json().items.map((u: { id: string }) => u.id), [ids.alice])
    assert.equal((await app.inject({ method: 'GET', url: '/api/users', headers: admin })).json().items.length, 3)
  } finally { await app.close() }
})

test('concurrent conflicts get distinct suffixes and file extensions are preserved', opts, async () => {
  const { app, alice } = await setup()
  try {
    const create = async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const response = await app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'same', parentId: null } })
        if (response.statusCode !== 409) return response
        assert.equal(response.json().error, '当前账号正在处理文件，请稍后重试')
        await new Promise(resolve => setTimeout(resolve, 5 + attempt * 2))
      }
      throw new Error('创建目录重试次数已耗尽')
    }
    const responses = await Promise.all(Array.from({ length: 8 }, create))
    assert.ok(responses.every(r => r.statusCode === 200))
    assert.equal(new Set(responses.map(r => r.json().item.name)).size, 8)
    await addNode(ids.alice, 'picture.jpg', 'file', null, 'image/jpeg')
    const other = await addNode(ids.alice, 'other.jpg', 'file', null, 'image/jpeg')
    const rename = await app.inject({ method: 'PATCH', url: `/api/files/${other}`, headers: alice, payload: { name: 'picture.jpg' } })
    assert.equal(rename.statusCode, 200)
    assert.match(rename.json().item.name, /^picture \(\d+\)\.jpg$/)
  } finally { await app.close() }
})

test('moves reject cycles and cross-owner targets while folder creation uses the destination owner', opts, async () => {
  const { app, admin, alice, bob } = await setup()
  try {
    const a = await addNode(ids.alice, 'A', 'folder')
    const child = await addNode(ids.alice, 'child', 'folder', a)
    const foreign = await addNode(ids.bob, 'foreign', 'folder')
    const advertised = async (query:string,headers:typeof alice) => (await app.inject({method:'GET',url:'/api/files?'+query,headers})).json().allowedActions as string[]
    assert.ok((await advertised('scope=mine',alice)).includes('files.move'))
    assert.ok((await advertised('scope=mine&parentId='+a,alice)).includes('files.move'))
    const foreignRoot = await advertised('scope=all&ownerId='+ids.bob,admin)
    assert.ok(foreignRoot.includes('files.move') && !foreignRoot.includes('files.upload'))
    assert.ok(!(await advertised('scope=shared',alice)).includes('files.move'))
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${a}`, headers: alice, payload: { parentId: child } })).statusCode, 400)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${a}`, headers: admin, payload: { parentId: foreign } })).statusCode, 400)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${a}`, headers: bob, payload: { name: 'stolen' } })).statusCode, 404)
    const created = await app.inject({ method: 'POST', url: '/api/folders', headers: admin, payload: { name: 'delegated', parentId: a } })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().item.ownerId, ids.alice)
    const row = (await pool.query('SELECT created_by,parent_id FROM nodes WHERE id=$1', [created.json().item.id])).rows[0]
    assert.deepEqual(row, { created_by: ids.admin, parent_id: a })
  } finally { await app.close() }
})

test('shared scope excludes own files and does not expose an ungranted foreign root', opts, async () => {
  const { app, alice } = await setup()
  try {
    await addNode(ids.alice, 'mine', 'file')
    await addNode(ids.bob, 'private', 'folder')
    const result = await app.inject({ method: 'GET', url: '/api/files?scope=shared', headers: alice })
    assert.equal(result.statusCode, 200)
    assert.deepEqual(result.json().items, [])
    assert.equal(result.json().total, 0)
    assert.deepEqual(result.json().allowedActions, [])
  } finally { await app.close() }
})

test('trash uses independent batches, preserves shares, and restores only the selected batch', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.alice, 'parent', 'folder')
    const old = await addNode(ids.alice, 'old.jpg', 'file', folder, 'image/jpeg')
    const current = await addNode(ids.alice, 'current.jpg', 'file', folder, 'image/jpeg')
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [randomUUID(), current, randomBytes(24).toString('base64url')])
    const trash = (id: string) => app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [id] } })
    assert.equal((await trash(old)).json().results[0].ok, true)
    assert.equal((await trash(folder)).json().results[0].ok, true)
    assert.equal((await pool.query('SELECT revoked_at FROM shares WHERE node_id=$1', [current])).rows[0].revoked_at, null)
    const list = await app.inject({ method: 'GET', url: '/api/trash', headers: alice })
    assert.equal(list.json().total, 2)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [folder] } })
    assert.equal(restore.json().results[0].ok, true)
    const state = await pool.query('SELECT id,deleted_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder, old, current]])
    const byId = new Map(state.rows.map((r: { id: string; deleted_at: Date|null }) => [r.id, r.deleted_at]))
    assert.equal(byId.get(folder), null)
    assert.equal(byId.get(current), null)
    assert.ok(byId.get(old))
    assert.equal((await pool.query('SELECT revoked_at FROM shares WHERE node_id=$1', [current])).rows[0].revoked_at, null)
  } finally { await app.close() }
})

test('restore falls back to the owner root if original parent is deleted, resolving conflicts', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.alice, 'folder', 'folder')
    const child = await addNode(ids.alice, 'same.jpg', 'file', folder, 'image/jpeg')
    await addNode(ids.alice, 'same.jpg', 'file', null, 'image/jpeg')
    const trash = (id: string) => app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [id] } })
    assert.equal((await trash(child)).json().results[0].ok, true)
    assert.equal((await trash(folder)).json().results[0].ok, true)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [child] } })
    assert.equal(restore.json().results[0].ok, true)
    const row = (await pool.query('SELECT parent_id,name,deleted_at FROM nodes WHERE id=$1', [child])).rows[0]
    assert.equal(row.parent_id, null)
    assert.equal(row.deleted_at, null)
    assert.match(row.name, /^same \(\d+\)\.jpg$/)
  } finally { await app.close() }
})

test('parallel folder creation and trash leave no active child in a deleted folder', opts, async () => {
  const { app, alice } = await setup()
  try {
    for (let i = 0; i < 8; i++) {
      const folder = await addNode(ids.alice, `race-${i}`, 'folder')
      const [created, initialTrash] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'child', parentId: folder } }),
        app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [folder] } }),
      ])
      let trashed = initialTrash
      if (trashed.statusCode === 409) {
        assert.equal(trashed.json().error, '权限配置正在更新，请重试')
        trashed = await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [folder] } })
      }
      assert.equal(trashed.json().results[0].ok, true)
      assert.ok(created.statusCode === 200 || created.statusCode === 400 || created.statusCode === 409)
      if (created.statusCode === 409) assert.equal(created.json().error, '权限配置正在更新，请重试')
      const orphans = await pool.query('SELECT count(*)::int AS count FROM nodes WHERE parent_id=$1 AND deleted_at IS NULL', [folder])
      assert.equal(orphans.rows[0].count, 0)
    }
  } finally { await app.close() }
})

test('bulk trash and restore do not disclose or alter another user\'s nodes', opts, async () => {
  const { app, alice } = await setup()
  try {
    const own = await addNode(ids.alice, 'own', 'file', null, 'image/jpeg')
    const foreign = await addNode(ids.bob, 'foreign', 'file', null, 'image/jpeg')
    const deleted = await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [own, foreign, randomUUID()] } })
    assert.deepEqual(deleted.json().results.map((r: { ok: boolean }) => r.ok), [true, false, false])
    const rows = await pool.query('SELECT id,deleted_at FROM nodes WHERE id=ANY($1::uuid[])', [[own, foreign]])
    assert.equal(rows.rows.find(r => r.id === foreign).deleted_at, null)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [own, foreign] } })
    assert.deepEqual(restore.json().results.map((r: { ok: boolean }) => r.ok), [true, false])
  } finally { await app.close() }
})

test('bulk results report a malformed id separately without blocking valid selections', opts, async () => {
  const { app, alice } = await setup()
  try {
    const own = await addNode(ids.alice, 'valid', 'file', null, 'image/jpeg')
    const response = await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: ['not-an-id', own] } })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json().results.map((r: { ok: boolean }) => r.ok), [false, true])
  } finally { await app.close() }
})

test('folder names reject directory separators and search treats percent literally', opts, async () => {
  const { app, alice } = await setup()
  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'a\\b', parentId: null } })).statusCode, 400)
    await addNode(ids.alice, '100% real.jpg', 'file', null, 'image/jpeg')
    await addNode(ids.alice, '100x real.jpg', 'file', null, 'image/jpeg')
    const result = await app.inject({ method: 'GET', url: '/api/files?q=%25', headers: alice })
    assert.equal(result.json().total, 1)
    assert.equal(result.json().items[0].name, '100% real.jpg')
  } finally { await app.close() }
})

test('usage aggregates every active and trashed file by role and selected owner', opts, async () => {
  const { app, admin, alice, bob } = await setup()
  try {
    const folder = await addNode(ids.alice, 'folder', 'folder')
    const a1 = await addNode(ids.alice, 'a.jpg', 'file', folder, 'image/jpeg')
    const a2 = await addNode(ids.alice, 'b.jpg', 'file', null, 'image/jpeg')
    const at = await addNode(ids.alice, 'trashed.jpg', 'file', folder, 'image/jpeg')
    const b1 = await addNode(ids.bob, 'bob.jpg', 'file', null, 'image/jpeg')
    const bt = await addNode(ids.bob, 'bob-trash.jpg', 'file', null, 'image/jpeg')
    await pool.query(`UPDATE nodes SET size_bytes = CASE id
      WHEN $1::uuid THEN 100 WHEN $2::uuid THEN 200 WHEN $3::uuid THEN 50 WHEN $4::uuid THEN 700 WHEN $5::uuid THEN 900 WHEN $6::uuid THEN 9999 END
      WHERE id = ANY($7::uuid[])`, [a1,a2,at,b1,bt,folder,[a1,a2,at,b1,bt,folder]])
    await pool.query('UPDATE nodes SET deleted_at=now(),trash_batch=$1 WHERE id=$2', [randomUUID(), at])
    await pool.query('UPDATE nodes SET deleted_at=now(),trash_batch=$1 WHERE id=$2', [randomUUID(), bt])
    const extras = Array.from({ length: 55 }, () => randomUUID())
    await pool.query(`INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes)
      SELECT value::uuid,$2,'file','extra-' || ord || '.jpg','image/jpeg',1
      FROM unnest($1::text[]) WITH ORDINALITY AS t(value,ord)`, [extras, ids.alice])
    const query = (headers: typeof alice, qs = '') => app.inject({ method: 'GET', url: `/api/usage${qs}`, headers })
    assert.equal((await app.inject({ method: 'GET', url: '/api/usage' })).statusCode, 401)
    const mine = { activeBytes: 355, trashBytes: 50, archivedBytes: 0, activeFiles: 57, trashFiles: 1, archivedFiles: 0 }
    assert.deepEqual((await query(alice)).json(), mine)
    assert.deepEqual((await query(alice, `?scope=all&ownerId=${ids.bob}`)).json(), mine)
    assert.deepEqual((await query(bob)).json(), { activeBytes: 700, trashBytes: 900, archivedBytes: 0, activeFiles: 1, trashFiles: 1, archivedFiles: 0 })
    assert.deepEqual((await query(admin, '?scope=all')).json(), { activeBytes: 1055, trashBytes: 950, archivedBytes: 0, activeFiles: 58, trashFiles: 2, archivedFiles: 0 })
    assert.deepEqual((await query(admin, `?scope=all&ownerId=${ids.bob}`)).json(), { activeBytes: 700, trashBytes: 900, archivedBytes: 0, activeFiles: 1, trashFiles: 1, archivedFiles: 0 })
    assert.deepEqual((await query(admin, `?scope=mine&ownerId=${ids.bob}`)).json(), { activeBytes: 0, trashBytes: 0, archivedBytes: 0, activeFiles: 0, trashFiles: 0, archivedFiles: 0 })
    assert.equal((await query(admin, '?scope=all&ownerId=invalid')).statusCode, 400)
  } finally { await app.close() }
})

test('purge-pending same-batch descendants block the whole restore and flag the trash root', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.alice, 'pending folder', 'folder')
    const child = await addNode(ids.alice, 'child.jpg', 'file', folder, 'image/jpeg')
    const active = await addNode(ids.alice, 'active.jpg', 'file', null, 'image/jpeg')
    const activeList = await app.inject({ method: 'GET', url: '/api/files', headers: alice })
    assert.equal(activeList.json().items.find((n: { id: string }) => n.id === active).purgePending, false)
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [folder] } })).json().results[0].ok, true)
    await pool.query('UPDATE nodes SET purge_started_at=now() WHERE id=$1', [child])
    const trash = await app.inject({ method: 'GET', url: '/api/trash', headers: alice })
    const item = trash.json().items.find((n: { id: string }) => n.id === folder)
    assert.equal(item.purgePending, true)
    const result = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [folder, child] } })
    assert.deepEqual(result.json().results.map((r: { ok: boolean; error?: string }) => [r.ok, r.error]), [
      [false, '永久删除未完成，请重试删除'], [false, '永久删除未完成，请重试删除'],
    ])
    const state = await pool.query('SELECT id,deleted_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder, child]])
    assert.ok(state.rows.every(row => row.deleted_at))
    assert.ok(state.rows.find(row => row.id === child)?.purge_started_at)
  } finally { await app.close() }
})

test('pending nodes from older trash batches do not block restoring a different batch', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.alice, 'parent batch', 'folder')
    const old = await addNode(ids.alice, 'old child.jpg', 'file', folder, 'image/jpeg')
    const current = await addNode(ids.alice, 'current.jpg', 'file', folder, 'image/jpeg')
    const trash = (id: string) => app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [id] } })
    assert.equal((await trash(old)).json().results[0].ok, true)
    await pool.query('UPDATE nodes SET purge_started_at=now() WHERE id=$1', [old])
    assert.equal((await trash(folder)).json().results[0].ok, true)
    const listing = await app.inject({ method: 'GET', url: '/api/trash', headers: alice })
    const records = listing.json().items as { id: string; purgePending: boolean }[]
    assert.equal(records.find(n => n.id === folder)?.purgePending, false)
    assert.equal(records.find(n => n.id === old)?.purgePending, true)
    const restored = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [folder] } })
    assert.equal(restored.json().results[0].ok, true)
    const rows = await pool.query('SELECT id,deleted_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder,old,current]])
    assert.equal(rows.rows.find(row => row.id === folder).deleted_at, null)
    assert.equal(rows.rows.find(row => row.id === current).deleted_at, null)
    assert.ok(rows.rows.find(row => row.id === old).deleted_at)
    assert.ok(rows.rows.find(row => row.id === old).purge_started_at)
  } finally { await app.close() }
})

test('a concurrent purge marker gives an immediate conflict and still blocks a retry after commit', opts, async () => {
  const { app, alice } = await setup()
  const marker = await pool.connect()
  let pending: ReturnType<typeof app.inject> | undefined
  let open = false
  try {
    const folder = await addNode(ids.alice, 'race parent', 'folder')
    const child = await addNode(ids.alice, 'race child.jpg', 'file', folder, 'image/jpeg')
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [folder] } })).json().results[0].ok, true)
    await marker.query('BEGIN')
    open = true
    await marker.query('UPDATE nodes SET purge_started_at=now() WHERE id=$1', [child])
    pending = app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [folder] } })
    let timer: ReturnType<typeof setTimeout> | undefined
    const response = await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('恢复请求等待锁超时')), 2500) }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    assert.deepEqual(response.json().results.map((r: { ok: boolean; error?: string }) => [r.ok, r.error]), [[false, '当前文件正在操作，请稍后重试']])
    await marker.query('COMMIT')
    open = false
    const retry = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [folder] } })
    assert.deepEqual(retry.json().results.map((r: { ok: boolean; error?: string }) => [r.ok, r.error]), [[false, '永久删除未完成，请重试删除']])
    const state = await pool.query('SELECT id,deleted_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder,child]])
    assert.ok(state.rows.every(row => row.deleted_at))
    assert.ok(state.rows.find(row => row.id === child)?.purge_started_at)
  } finally {
    if (open) await marker.query('ROLLBACK')
    if (pending) await pending.catch(() => {})
    marker.release()
    await app.close()
  }
})

test('a selected purge-pending root cannot be restored and regular node responses expose false', opts, async () => {
  const { app, alice } = await setup()
  try {
    const created = await app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'one folder', parentId: null } })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().item.purgePending, false)
    const id = created.json().item.id as string
    const renamed = await app.inject({ method: 'PATCH', url: `/api/files/${id}`, headers: alice, payload: { name: 'renamed' } })
    assert.equal(renamed.statusCode, 200)
    assert.equal(renamed.json().item.purgePending, false)
    assert.equal((await app.inject({ method: 'POST', url: '/api/files/trash', headers: alice, payload: { ids: [id] } })).json().results[0].ok, true)
    await pool.query('UPDATE nodes SET purge_started_at=now() WHERE id=$1', [id])
    const listing = await app.inject({ method: 'GET', url: '/api/trash', headers: alice })
    assert.equal(listing.json().items.find((node: { id: string }) => node.id === id).purgePending, true)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: alice, payload: { ids: [id] } })
    assert.deepEqual(restore.json().results.map((row: { ok: boolean; error?: string }) => [row.ok,row.error]), [[false,'永久删除未完成，请重试删除']])
    assert.ok((await pool.query('SELECT deleted_at FROM nodes WHERE id=$1', [id])).rows[0].deleted_at)
  } finally { await app.close() }
})

test('shared breadcrumbs stop at hidden parents and totals exclude denied descendants before paging', opts, async () => {
  const { app, alice } = await setup()
  try {
    const hidden = await addNode(ids.bob, 'hidden root', 'folder')
    const folder = await addNode(ids.bob, 'shared folder', 'folder', hidden)
    const single = await addNode(ids.bob, 'shared directly.jpg', 'file', hidden, 'image/jpeg')
    const excluded = await addNode(ids.bob, 'denied.jpg', 'file', folder, 'image/jpeg')
    await rule(folder, ids.alice, 'files.list')
    await rule(folder, ids.alice, 'files.mkdir')
    await rule(single, ids.alice, 'files.list')
    await rule(single, ids.alice, 'files.preview')
    await rule(excluded, ids.alice, 'files.list', 'DENY')
    await pool.query('UPDATE nodes SET size_bytes=CASE WHEN id=$1 THEN 10 ELSE 900 END WHERE id=ANY($2::uuid[])', [single,[single,excluded]])
    await pool.query(`INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes)
      SELECT gen_random_uuid(),$1,$2,'file',x::text,'image/jpeg',1 FROM generate_series(1,51) x`, [ids.bob,folder])
    await addNode(ids.alice, 'my file', 'file')
    const get = (query: string) => app.inject({ method: 'GET', url: '/api/files?' + query, headers: alice })
    const shared = await get('scope=shared')
    assert.equal(shared.statusCode, 200)
    assert.equal(shared.json().total, 2)
    assert.deepEqual(shared.json().items.map((n: { id: string; parentId: string|null }) => [n.id,n.parentId]), [[folder,null],[single,null]])
    assert.deepEqual(shared.json().items[1].allowedActions, ['files.list','files.preview'])
    const children = await get('scope=shared&parentId=' + folder)
    assert.deepEqual(children.json().breadcrumbs, [{ id: folder, name: 'shared folder' }])
    assert.deepEqual(children.json().allowedActions, ['files.list','files.mkdir'])
    assert.equal(children.json().total, 51)
    assert.equal(children.json().items.length, 50)
    assert.equal((await get('scope=shared&page=2&parentId=' + folder)).json().items.length, 1)
    assert.equal((await get('scope=shared&parentId=' + hidden)).statusCode, 404)
    assert.equal((await get('scope=mine&parentId=' + folder)).statusCode, 404)
    assert.equal((await get('scope=all&ownerId=' + ids.bob)).json().total, 1)
    const usage = await app.inject({ method: 'GET', url: '/api/usage?scope=shared', headers: alice })
    assert.deepEqual(usage.json(), { activeBytes:61, trashBytes:0, archivedBytes:0, activeFiles:52, trashFiles:0, archivedFiles:0 })
    const created = await app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'created in shared', parentId: folder } })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().item.ownerId, ids.bob)
    assert.deepEqual((await pool.query('SELECT created_by,parent_id FROM nodes WHERE id=$1', [created.json().item.id])).rows[0],
      { created_by: ids.alice, parent_id: folder })
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders', headers: alice, payload: { name: 'missing grant', parentId: hidden } })).statusCode, 400)
  } finally { await app.close() }
})

test('a delegated move requires source and destination grants and revokes shares when inheritance changes', opts, async () => {
  const { app, alice } = await setup()
  try {
    const source = await addNode(ids.bob, 'source', 'folder')
    const target = await addNode(ids.bob, 'target', 'folder')
    const branch = await addNode(ids.bob, 'branch', 'folder', source)
    const child = await addNode(ids.bob, 'child.jpg', 'file', branch, 'image/jpeg')
    await rule(source, ids.alice, 'files.list')
    await rule(source, ids.alice, 'shares.manage')
    await rule(branch, ids.alice, 'files.move')
    await rule(target, ids.alice, 'files.list')
    await pool.query('INSERT INTO shares(id,node_id,token,created_by) VALUES($1,$2,$3,$4)', [randomUUID(),child,randomUUID(),ids.alice])
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/files/' + branch, headers: alice, payload })
    assert.equal((await patch({ parentId:target })).statusCode, 403)
    await rule(target, ids.alice, 'files.move')
    assert.equal((await patch({ name:'unexpected rename', parentId:target })).statusCode, 404)
    assert.equal((await pool.query('SELECT parent_id FROM nodes WHERE id=$1', [branch])).rows[0].parent_id, source)
    assert.equal((await patch({ parentId:target })).statusCode, 200)
    assert.equal((await pool.query('SELECT parent_id FROM nodes WHERE id=$1', [branch])).rows[0].parent_id, target)
    const revoked = (await pool.query('SELECT revoked_at,revoked_reason FROM shares WHERE node_id=$1', [child])).rows[0]
    assert.ok(revoked.revoked_at)
    assert.equal(revoked.revoked_reason, 'PERMISSION_REVOKED')
    await pool.query("INSERT INTO storage_user_rules(user_id,action,scope,effect) VALUES($1,'files.move','all','ALLOW')", [ids.alice])
    assert.equal((await patch({ parentId:null })).statusCode, 400)
    assert.equal((await pool.query('SELECT parent_id FROM nodes WHERE id=$1', [branch])).rows[0].parent_id, target)
  } finally { await app.close() }
})

test('moving a folder cannot bypass descendant denies or give the mover new rights', opts, async () => {
  const { app, alice, admin } = await setup()
  try {
    const from = await addNode(ids.alice, 'from', 'folder')
    const to = await addNode(ids.alice, 'to', 'folder')
    const folder = await addNode(ids.alice, 'moved folder', 'folder', from)
    const child = await addNode(ids.alice, 'child', 'file', folder)
    const oldTrash = await addNode(ids.alice, 'older trash', 'file', folder)
    await pool.query('UPDATE nodes SET deleted_at=now(),original_parent_id=parent_id,trash_batch=gen_random_uuid() WHERE id=$1', [oldTrash])
    const patch = (headers: typeof alice) => app.inject({ method:'PATCH',url:'/api/files/' + folder,headers,payload:{parentId:to,name:'new name'} })
    const verifyUnchanged = async () => assert.deepEqual(
      (await pool.query('SELECT parent_id,name FROM nodes WHERE id=$1', [folder])).rows[0], { parent_id: from, name: 'moved folder' })
    await rule(child, ids.alice, 'files.move', 'DENY')
    assert.equal((await patch(alice)).statusCode, 403)
    await verifyUnchanged()
    await pool.query('DELETE FROM storage_node_rules WHERE node_id=$1', [child])
    await rule(oldTrash, ids.alice, 'files.move', 'DENY')
    assert.equal((await patch(alice)).statusCode, 403)
    await verifyUnchanged()
    await pool.query('DELETE FROM storage_node_rules WHERE node_id=$1', [oldTrash])
    await rule(from, ids.alice, 'files.preview', 'DENY')
    await rule(from, ids.alice, 'shares.manage', 'DENY')
    assert.equal((await patch(alice)).statusCode, 403)
    await verifyUnchanged()
    // The fixed admin can still relocate the branch despite Alice's rules.
    assert.equal((await patch(admin)).statusCode, 200)
    assert.equal((await pool.query('SELECT parent_id FROM nodes WHERE id=$1', [folder])).rows[0].parent_id, to)
  } finally { await app.close() }
})

test('trash retains shared scope and a descendant deny blocks the entire lifecycle mutation', opts, async () => {
  const { app, alice, bob } = await setup()
  try {
    const folder = await addNode(ids.bob, 'delegated folder', 'folder')
    const child = await addNode(ids.bob, 'denied child', 'file', folder, 'image/jpeg')
    const other = await addNode(ids.bob, 'private file', 'file')
    await addNode(ids.alice, 'own file', 'file')
    for (const action of ['files.list','files.trash','trash.list','trash.restore']) await rule(folder, ids.alice, action)
    await rule(child, ids.alice, 'files.trash', 'DENY')
    await rule(child, ids.alice, 'trash.list', 'DENY')
    await rule(child, ids.alice, 'trash.restore', 'DENY')
    const bulk = (url: string, headers: typeof alice, ids: string[]) => app.inject({ method:'POST',url,headers,payload:{ids} })
    const shared = await app.inject({ method:'GET',url:'/api/files?scope=shared',headers:alice })
    assert.ok(!shared.json().items[0].allowedActions.includes('files.trash'))
    assert.equal((await bulk('/api/files/trash',alice,[folder])).json().results[0].ok, false)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM nodes WHERE deleted_at IS NOT NULL')).rows[0].n, 0)
    assert.deepEqual((await bulk('/api/files/trash',bob,[folder,other])).json().results.map((r: { ok: boolean }) => r.ok), [true,true])
    const trash = await app.inject({ method:'GET',url:'/api/trash?scope=shared',headers:alice })
    assert.equal(trash.json().total, 1)
    assert.equal(trash.json().items[0].id, folder)
    assert.deepEqual(trash.json().items[0].allowedActions, ['trash.list'])
    assert.equal((await app.inject({ method:'GET',url:'/api/trash?scope=mine',headers:alice })).json().total, 0)
    assert.equal((await bulk('/api/trash/restore',alice,[folder])).json().results[0].ok, false)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM nodes WHERE deleted_at IS NOT NULL')).rows[0].n, 3)
  } finally { await app.close() }
})

test('trash restore leaves an item in its original batch if root fallback would shed an inherited deny', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.alice, 'parent', 'folder')
    const child = await addNode(ids.alice, 'file', 'file', folder)
    await rule(folder, ids.alice, 'files.download', 'DENY')
    const bulk = (url: string, id: string) => app.inject({ method:'POST',url,headers:alice,payload:{ids:[id]} })
    assert.equal((await bulk('/api/files/trash',child)).json().results[0].ok, true)
    assert.equal((await bulk('/api/files/trash',folder)).json().results[0].ok, true)
    const trash = await app.inject({ method:'GET',url:'/api/trash',headers:alice })
    assert.ok(!trash.json().items.find((row: { id: string }) => row.id === child).allowedActions.includes('trash.restore'))
    const restore = await bulk('/api/trash/restore',child)
    assert.equal(restore.json().results[0].ok, false)
    const unchanged = (await pool.query('SELECT parent_id,deleted_at,trash_batch FROM nodes WHERE id=$1', [child])).rows[0]
    assert.equal(unchanged.parent_id, folder)
    assert.ok(unchanged.deleted_at && unchanged.trash_batch)
    assert.equal((await bulk('/api/trash/restore',folder)).json().results[0].ok, true)
    assert.equal((await bulk('/api/trash/restore',child)).json().results[0].ok, true)
    assert.equal((await pool.query('SELECT parent_id FROM nodes WHERE id=$1', [child])).rows[0].parent_id, folder)
  } finally { await app.close() }
})

test('archive read and restore can be delegated independently and refuse a denied descendant', opts, async () => {
  const { app, alice } = await setup()
  try {
    const folder = await addNode(ids.bob, 'archive folder', 'folder')
    const child = await addNode(ids.bob, 'archive child', 'file', folder)
    const privateFile = await addNode(ids.bob, 'private archive', 'file')
    await pool.query(`UPDATE nodes SET archived_at=now(),deleted_at=now(),trash_batch=$1,archive_batch=$2,
      original_parent_id=parent_id WHERE id=ANY($3::uuid[])`, [randomUUID(),randomUUID(),[folder,child,privateFile]])
    const list = () => app.inject({ method:'GET',url:'/api/admin/deleted-files',headers:alice })
    const restore = (id: string) => app.inject({ method:'POST',url:'/api/admin/deleted-files/restore',headers:alice,payload:{ids:[id]} })
    assert.equal((await list()).statusCode, 403)
    await rule(child, ids.alice, 'archive.list')
    const listed = await list()
    assert.equal(listed.json().total, 1)
    assert.equal(listed.json().items[0].id, child)
    assert.equal(listed.json().items[0].parentId, null)
    assert.deepEqual(listed.json().items[0].allowedActions, ['archive.list'])
    assert.equal((await restore(child)).statusCode, 403)
    await rule(folder, ids.alice, 'archive.restore')
    await rule(child, ids.alice, 'archive.restore','DENY')
    assert.equal((await restore(folder)).json().results[0].ok, false)
    await pool.query("DELETE FROM storage_node_rules WHERE node_id=$1 AND action='archive.restore'", [child])
    assert.equal((await restore(folder)).json().results[0].ok, true)
    const rows = (await pool.query('SELECT id,parent_id,deleted_at,archived_at FROM nodes')).rows
    assert.equal(rows.find(row => row.id === child).parent_id, folder)
    assert.equal(rows.find(row => row.id === child).archived_at, null)
    assert.ok(rows.find(row => row.id === child).deleted_at)
    assert.ok(rows.find(row => row.id === privateFile).archived_at)
  } finally { await app.close() }
})

test('archive usage preserves own legacy totals without granting archive browsing', opts, async () => {
  const { app, alice, bob } = await setup()
  try {
    const own = await addNode(ids.alice, 'own archive', 'file')
    const foreign = await addNode(ids.bob, 'delegated archive', 'file')
    await addNode(ids.bob, 'private archive', 'file')
    await pool.query(`UPDATE nodes SET archived_at=now(),deleted_at=now(),size_bytes=CASE
      WHEN id=$1 THEN 13 WHEN id=$2 THEN 20 ELSE 800 END`, [own,foreign])
    const usage = (headers: typeof alice, scope: string) => app.inject({ method:'GET',url:'/api/usage?scope=' + scope,headers })
    assert.equal((await usage(alice,'mine')).json().archivedBytes, 13)
    const archive = await app.inject({ method:'GET',url:'/api/admin/deleted-files',headers:alice })
    assert.equal(archive.statusCode, 403)
    await rule(foreign, ids.alice, 'archive.list')
    assert.equal((await usage(alice,'shared')).json().archivedBytes, 20)
    assert.equal((await usage(bob,'mine')).json().archivedBytes, 820)
  } finally { await app.close() }
})

test('Drive acquires the policy lock before actor locks and uses exclusive mode for topology', opts, async () => {
  const { app, alice } = await setup()
  const blocker = await pool.connect()
  try {
    const file = await addNode(ids.alice, 'file', 'file')
    const folder = await addNode(ids.alice, 'folder', 'folder')
    const get = () => app.inject({ method:'GET',url:'/api/files',headers:alice })
    const patch = (payload: object) => app.inject({ method:'PATCH',url:'/api/files/' + file,headers:alice,payload })
    const trash = () => app.inject({ method:'POST',url:'/api/files/trash',headers:alice,payload:{ids:[file]} })
    async function checkConflict(response: ReturnType<typeof app.inject>) {
      const result = await response
      assert.equal(result.statusCode, 409)
      assert.equal(result.json().error, '权限配置正在更新，请重试')
    }
    await blocker.query('BEGIN')
    await guardPermissions(blocker,undefined,true)
    await blocker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ids.alice])
    await checkConflict(get())
    await checkConflict(trash())
    await blocker.query('ROLLBACK')
    await blocker.query('BEGIN')
    await guardPermissions(blocker)
    assert.equal((await get()).statusCode, 200)
    assert.equal((await patch({ name:'renamed' })).statusCode, 200)
    await checkConflict(patch({ parentId:folder }))
    await checkConflict(trash())
    await blocker.query('ROLLBACK')
    assert.equal((await patch({ parentId:folder })).statusCode, 200)
    assert.equal((await trash()).json().results[0].ok, true)
  } finally { await blocker.query('ROLLBACK'); blocker.release(); await app.close() }
})
