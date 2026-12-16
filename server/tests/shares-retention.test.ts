import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import { registerShares } from '../src/shares'
import { guardPermissions, revokeLostShares } from '../src/permissions'
import { Storage } from '../src/storage'
import { applyFixtureMigrations } from './drive-migrations'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const owner = { id: randomUUID(), username: 'owner', role: 'USER' as const }
const other = { id: randomUUID(), username: 'other', role: 'USER' as const }
const admin = { id: randomUUID(), username: 'admin', role: 'ADMIN' as const }
const headers = { 'x-test-user': 'owner' }

async function fixture() {
  const url = process.env.TEST_DATABASE_URL!
  const parsed = new URL(url)
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname) || parsed.pathname !== '/self_storage_test' || parsed.searchParams.has('host') || parsed.searchParams.has('hostaddr')) throw new Error('isolated test database required')
  const schema = `r2_share_${randomUUID().replace(/-/g, '')}`
  const root = new Pool({ connectionString: url, max: 1 })
  await root.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4 })
  const app = Fastify({ logger: false })
  try {
    await applyFixtureMigrations(pool)
    const sessionIds = new Map<string, string>()
    for (const u of [owner, other, admin]) {
      await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)', [u.id, u.username, 'fixture-hash', u.role])
      const sessionId = randomBytes(32).toString('base64url')
      await pool.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'fixture',now()+interval '1 day')", [sessionId,u.id])
      sessionIds.set(u.id, sessionId)
    }
    const fileId = randomUUID()
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','fixture.jpg','image/jpeg',100,'fixture/key')", [fileId, owner.id])
    const storage = new Storage({ endpoint: 'https://storage.invalid', region: 'auto', bucket: 'fixture', accessKeyId: randomBytes(12).toString('hex'), secretAccessKey: randomBytes(24).toString('hex') })
    let signCount = 0
    const presign = storage.presignGet.bind(storage)
    storage.presignGet = (...args) => { signCount++; return presign(...args) }
    app.decorateRequest('user', null)
    app.decorateRequest('authSessionId', null)
    app.addHook('onRequest', async req => {
      req.user = req.headers['x-test-user'] === 'owner' ? owner : req.headers['x-test-user'] === 'other' ? other : req.headers['x-test-user'] === 'admin' ? admin : null
      req.authSessionId = req.user ? sessionIds.get(req.user.id)! : null
    })
    await registerShares(app, pool, storage)
    await app.ready()
    const path = `/api/files/${fileId}/share`
    return {
      app, pool, storage, fileId, path, sessionIds,
      signCount: () => signCount,
      async legacyShare(shareExpiresAt: string | null = null) {
        const token = randomBytes(32).toString('base64url')
        await pool.query('INSERT INTO shares(id,node_id,token,share_expires_at) VALUES($1,$2,$3,$4)', [randomUUID(), fileId, token, shareExpiresAt])
        return token
      },
      async close() { await app.close(); await pool.end(); await root.query(`DROP SCHEMA ${schema} CASCADE`); await root.end() },
    }
  } catch (error) {
    await app.close().catch(() => {}); await pool.end().catch(() => {}); await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {}); await root.end().catch(() => {}); throw error
  }
}
function token(url: string) { return new URL(url).pathname.split('/').pop()! }
function signatureExpiry(signedUrl: string) {
  const u = new URL(signedUrl)
  const date = u.searchParams.get('X-Amz-Date')!
  assert.match(date, /^\d{8}T\d{6}Z$/)
  const iso = `${date.slice(0,4)}-${date.slice(4,6)}-${date.slice(6,8)}T${date.slice(9,11)}:${date.slice(11,13)}:${date.slice(13,15)}.000Z`
  return Date.parse(iso) + Number(u.searchParams.get('X-Amz-Expires')) * 1000
}

dbTest('owner and admin each manage only their own signed link on the same file', async () => {
  const f = await fixture()
  const administrator = { 'x-test-user': 'admin' }
  try {
    const ownerShare = await f.app.inject({ method: 'POST', url: f.path, headers })
    const adminShare = await f.app.inject({ method: 'POST', url: f.path, headers: administrator })
    assert.equal(ownerShare.statusCode, 200)
    assert.equal(adminShare.statusCode, 200)
    assert.notEqual(ownerShare.json().url, adminShare.json().url)
    const rows = await f.pool.query('SELECT token,created_by FROM shares WHERE node_id=$1', [f.fileId])
    const creators = new Map(rows.rows.map(row => [row.token, row.created_by]))
    assert.equal(creators.get(token(ownerShare.json().url)), owner.id)
    assert.equal(creators.get(token(adminShare.json().url)), admin.id)
    assert.deepEqual((await f.app.inject({ method: 'GET', url: f.path, headers: administrator })).json().share, adminShare.json())
    assert.deepEqual((await f.app.inject({ method: 'GET', url: f.path, headers })).json().share, ownerShare.json())
    const updated = await f.app.inject({ method: 'PATCH', url: f.path, headers: administrator, payload: { validity: '1d' } })
    assert.equal(updated.statusCode, 200)
    assert.equal(updated.json().url, adminShare.json().url)
    assert.deepEqual((await f.app.inject({ method: 'GET', url: f.path, headers })).json().share, ownerShare.json())
    const revoked = await f.app.inject({ method: 'DELETE', url: f.path, headers: administrator })
    assert.equal(revoked.statusCode, 200)
    assert.equal(revoked.headers['cache-control'], 'no-store')
    assert.equal((await f.app.inject(`/s/${token(adminShare.json().url)}/download`)).statusCode, 404)
    assert.equal((await f.app.inject(`/s/${token(ownerShare.json().url)}/download`)).statusCode, 302)
  } finally { await f.close() }
})

dbTest('a delegated signer gets only scoped read URLs and loses public authority immediately', async () => {
  const f = await fixture()
  const delegate = { 'x-test-user': 'other' }
  const accessPath = `/api/files/${f.fileId}/access`
  async function rule(action: string, effect: 'ALLOW' | 'DENY') {
    await f.pool.query(`INSERT INTO storage_node_rules(node_id,subject_type,subject_id,action,effect) VALUES($1,'USER',$2,$3,$4)
      ON CONFLICT(node_id,subject_type,subject_id,action) DO UPDATE SET effect=EXCLUDED.effect`, [f.fileId, other.id, action, effect])
  }
  try {
    await f.pool.query("UPDATE nodes SET thumbnail_key=$2 WHERE id=$1", [f.fileId, 'fixture/thumbnail'])
    await rule('files.preview', 'ALLOW')
    await rule('shares.manage', 'ALLOW')
    const own = await f.app.inject({ method: 'POST', url: f.path, headers })
    assert.equal(own.statusCode, 200)
    assert.deepEqual((await f.app.inject({ url: f.path, headers: delegate })).json(), { share: null })
    const created = await f.app.inject({ method: 'POST', url: f.path, headers: delegate })
    assert.equal(created.statusCode, 200)
    const t = token(created.json().url)
    assert.notEqual(t, token(own.json().url))
    const infoPath = `/api/public/shares/${t}`
    const viewPath = `/s/${t}/file`
    const downloadPath = `/s/${t}/download`

    const previewOnly = await f.app.inject({ url: accessPath, headers: delegate })
    assert.equal(previewOnly.statusCode, 200)
    assert.ok(previewOnly.json().viewUrl && previewOnly.json().thumbnailUrl)
    assert.equal(previewOnly.json().downloadUrl, null)
    const shared = await f.app.inject(infoPath)
    assert.equal(shared.statusCode, 200)
    assert.equal(shared.headers['cache-control'], 'no-store')
    assert.ok(shared.json().viewUrl)
    assert.equal(shared.json().downloadUrl, null)
    const beforeBlockedDownload = f.signCount()
    const blockedDownload = await f.app.inject(downloadPath)
    assert.equal(blockedDownload.statusCode, 404)
    assert.equal(blockedDownload.headers['cache-control'], 'no-store')
    assert.equal(f.signCount(), beforeBlockedDownload)
    const preview = await f.app.inject(viewPath)
    assert.equal(preview.statusCode, 302)
    assert.equal(preview.headers['cache-control'], 'no-store')

    await f.pool.query("INSERT INTO storage_user_rules(user_id,action,scope,effect) VALUES($1,'files.preview','all','ALLOW'),($1,'files.download','all','ALLOW')", [other.id])
    await rule('files.preview', 'DENY')
    const downloadOnly = await f.app.inject({ url: accessPath, headers: delegate })
    assert.equal(downloadOnly.statusCode, 200)
    assert.equal(downloadOnly.json().viewUrl, null)
    assert.equal(downloadOnly.json().thumbnailUrl, null)
    assert.ok(downloadOnly.json().downloadUrl)
    const downloadShare = await f.app.inject(infoPath)
    assert.equal(downloadShare.statusCode, 200)
    assert.equal(downloadShare.json().viewUrl, null)
    assert.ok(downloadShare.json().downloadUrl)
    assert.equal((await f.app.inject(viewPath)).statusCode, 404)
    assert.equal((await f.app.inject(downloadPath)).statusCode, 302)

    await rule('files.download', 'DENY')
    const beforeNoReads = f.signCount()
    assert.equal((await f.app.inject({ url: accessPath, headers: delegate })).statusCode, 404)
    assert.equal((await f.app.inject(infoPath)).statusCode, 404)
    assert.equal((await f.app.inject(downloadPath)).statusCode, 404)
    assert.equal(f.signCount(), beforeNoReads)

    await rule('files.download', 'ALLOW')
    await rule('shares.manage', 'DENY')
    // Out-of-band change simulates an unrecorded revocation; public reads still fail closed.
    assert.equal((await f.pool.query('SELECT revoked_at FROM shares WHERE token=$1', [t])).rows[0].revoked_at, null)
    const beforeLostManage = f.signCount()
    for (const url of [infoPath, viewPath, downloadPath]) assert.equal((await f.app.inject(url)).statusCode, 404)
    assert.equal(f.signCount(), beforeLostManage)
    assert.equal((await f.app.inject({ url: f.path, headers: delegate })).statusCode, 404)
    const client = await f.pool.connect()
    try {
      await client.query('BEGIN')
      await guardPermissions(client, undefined, true)
      await revokeLostShares(client)
      await client.query('COMMIT')
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release() }
    assert.equal((await f.pool.query('SELECT revoked_reason FROM shares WHERE token=$1', [t])).rows[0].revoked_reason, 'PERMISSION_REVOKED')
    await rule('shares.manage', 'ALLOW')
    assert.equal((await f.app.inject(downloadPath)).statusCode, 404)
    assert.equal((await f.app.inject(`/s/${token(own.json().url)}/download`)).statusCode, 302)
  } finally { await f.close() }
})

dbTest('public and private signing fail closed on a policy lock conflict or SQL error', async () => {
  const f = await fixture()
  const client = await f.pool.connect()
  try {
    const created = await f.app.inject({ method: 'POST', url: f.path, headers })
    assert.equal(created.statusCode, 200)
    const t = token(created.json().url)
    const requests = [{ url: `/api/files/${f.fileId}/access`, headers }, { url: `/api/public/shares/${t}` }, { url: `/s/${t}/download` }]
    const before = f.signCount()
    await client.query('BEGIN')
    await guardPermissions(client, undefined, true)
    for (const request of requests) {
      const response = await f.app.inject(request)
      assert.equal(response.statusCode, 409)
      assert.match(response.json().error, /权限配置/)
      assert.equal(response.headers['cache-control'], 'no-store')
    }
    await client.query('ROLLBACK')
    await f.pool.query('ALTER FUNCTION storage_has_permission(uuid,text,uuid,uuid) RENAME TO test_disabled_permission_function')
    for (const request of requests) {
      const response = await f.app.inject(request)
      assert.equal(response.statusCode, 502)
      assert.equal(response.headers.location, undefined)
      assert.equal(response.headers['cache-control'], 'no-store')
    }
    assert.equal(f.signCount(), before)
  } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); await f.close() }
})

dbTest('no read authority blocks share creation but still permits managing an existing link', async () => {
  const f = await fixture()
  const delegate = { 'x-test-user': 'other' }
  try {
    await f.pool.query(`INSERT INTO storage_user_rules(user_id,action,scope,effect) VALUES($1,'shares.manage','all','ALLOW')`, [other.id])
    const blocked = await f.app.inject({ method: 'POST', url: f.path, headers: delegate })
    assert.equal(blocked.statusCode, 403)
    assert.match(blocked.json().error, /预览或下载权限/)
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM shares')).rows[0].count, 0)
    await f.pool.query(`INSERT INTO storage_user_rules(user_id,action,scope,effect) VALUES($1,'files.download','all','ALLOW')`, [other.id])
    const created = await f.app.inject({ method: 'POST', url: f.path, headers: delegate })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().legacy, false)
    assert.equal(created.json().fileUrl, `${created.json().url}/download`)
    await f.pool.query(`UPDATE storage_user_rules SET effect='DENY' WHERE user_id=$1 AND action='files.download'`, [other.id])
    const read = await f.app.inject({ method: 'GET', url: f.path, headers: delegate })
    assert.equal(read.statusCode, 200)
    assert.equal(read.json().share.url, created.json().url)
    assert.equal(read.json().share.fileUrl, null)
    const edit = await f.app.inject({ method: 'PATCH', url: f.path, headers: delegate, payload: { validity: '1d' } })
    assert.equal(edit.statusCode, 200)
    assert.equal(edit.json().url, created.json().url)
    assert.equal(edit.json().fileUrl, null)
    assert.equal((await f.app.inject({ method: 'DELETE', url: f.path, headers: delegate })).statusCode, 200)
    assert.deepEqual((await f.app.inject({ url: f.path, headers: delegate })).json(), { share: null })
  } finally { await f.close() }
})

dbTest('share lookup is read-only, POST is idempotent, PATCH changes expiry without rotation, and revoke is final', async () => {
  const f = await fixture()
  try {
    const empty = await f.app.inject({ method: 'GET', url: f.path, headers })
    assert.equal(empty.statusCode, 200); assert.deepEqual(empty.json(), { share: null })
    assert.equal(Number((await f.pool.query('SELECT count(*) FROM shares')).rows[0].count), 0)
    assert.equal((await f.app.inject({ method: 'GET', url: f.path, headers: { 'x-test-user': 'other' } })).statusCode, 404)
    const first = await f.app.inject({ method: 'POST', url: f.path, headers })
    assert.equal(first.statusCode, 200); assert.equal(first.json().shareExpiresAt, null)
    const firstToken = token(first.json().url)
    const lookup = await f.app.inject({ method: 'GET', url: f.path, headers })
    assert.deepEqual(lookup.json().share, first.json())
    const again = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: '1h' } })
    assert.deepEqual(again.json(), first.json())
    const beforePatch = Date.now()
    const patch = await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity: '1h' } })
    assert.equal(patch.statusCode, 200); assert.equal(patch.json().url, first.json().url)
    assert.ok(Date.parse(patch.json().shareExpiresAt) >= beforePatch + 3_600_000)
    assert.ok(Date.parse(patch.json().shareExpiresAt) <= Date.now() + 3_600_000)
    const revoke = await f.app.inject({ method: 'DELETE', url: f.path, headers })
    assert.equal(revoke.statusCode, 200)
    assert.equal((await f.pool.query('SELECT revoked_reason FROM shares WHERE token=$1', [firstToken])).rows[0].revoked_reason, 'MANUAL')
    assert.equal((await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity: 'forever' } })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${firstToken}` })).statusCode, 404)
    const fresh = await f.app.inject({ method: 'POST', url: f.path, headers })
    assert.equal(fresh.statusCode, 200); assert.notEqual(fresh.json().url, first.json().url)
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${firstToken}` })).statusCode, 404)
  } finally { await f.close() }
})

dbTest('expiry durations are server calculated and invalid custom dates do not change the record', async () => {
  const f = await fixture()
  try {
    const created = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: '7d' } })
    assert.equal(created.statusCode, 200)
    for (const [validity, milliseconds] of [['1h', 3_600_000], ['1d', 86_400_000], ['7d', 604_800_000], ['30d', 2_592_000_000]] as const) {
      const before = Date.now()
      const res = await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity } })
      assert.equal(res.statusCode, 200, validity)
      const at = Date.parse(res.json().shareExpiresAt)
      assert.ok(at >= before + milliseconds && at <= Date.now() + milliseconds, validity)
    }
    const custom = new Date(Date.now() + 3_000_000).toISOString()
    const updated = await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity: 'custom', expiresAt: custom } })
    assert.equal(updated.statusCode, 200); assert.equal(updated.json().shareExpiresAt, custom)
    for (const payload of [{}, { validity: 'custom' }, { validity: 'custom', expiresAt: 'invalid' }, { validity: 'custom', expiresAt: '2000-01-01T00:00:00.000Z' }, { validity: 'invalid' }]) {
      assert.equal((await f.app.inject({ method: 'PATCH', url: f.path, headers, payload })).statusCode, 400)
    }
    assert.equal((await f.app.inject({ method: 'GET', url: f.path, headers })).json().share.shareExpiresAt, custom)
  } finally { await f.close() }
})

dbTest('public URLs are bounded by the share deadline, with exact signed expiry and no signing below one second', async () => {
  const f = await fixture()
  try {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    const created = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: 'custom', expiresAt } })
    assert.equal(created.statusCode, 200)
    const t = token(created.json().url)
    const info = await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })
    assert.equal(info.statusCode, 200); assert.equal(info.json().shareExpiresAt, expiresAt)
    for (const signed of [info.json().viewUrl, info.json().downloadUrl]) {
      const u = new URL(signed)
      assert.ok(Number(u.searchParams.get('X-Amz-Expires')) <= 60)
      assert.ok(signatureExpiry(signed) <= Date.parse(expiresAt))
      assert.equal(info.json().expiresAt, new Date(signatureExpiry(signed)).toISOString())
    }
    const redirect = await f.app.inject({ method: 'GET', url: `/s/${t}/file` })
    assert.equal(redirect.statusCode, 302)
    assert.ok(signatureExpiry(redirect.headers.location!) <= Date.parse(expiresAt))
    await f.pool.query("UPDATE shares SET share_expires_at=clock_timestamp() + interval '500 milliseconds' WHERE token=$1", [t])
    const before = f.signCount()
    for (const path of [`/api/public/shares/${t}`, `/s/${t}/file`, `/s/${t}/download`]) assert.equal((await f.app.inject({ method: 'GET', url: path })).statusCode, 404)
    assert.equal(f.signCount(), before)
    await f.pool.query("UPDATE shares SET share_expires_at=clock_timestamp() - interval '1 second' WHERE token=$1", [t])
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })).statusCode, 404)
    assert.equal(f.signCount(), before)
  } finally { await f.close() }
})

dbTest('historical public links pause with owner and node state and resume only when unrevoked and unexpired', async () => {
  const f = await fixture()
  try {
    const t = await f.legacyShare()
    const publicPath = `/api/public/shares/${t}`
    assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 200)
    for (const status of ['DISABLED', 'DELETED']) {
      await f.pool.query('UPDATE users SET status=$1 WHERE id=$2', [status, owner.id])
      assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 404)
      assert.equal((await f.app.inject({ method: 'GET', url: `/s/${t}/download` })).statusCode, 404)
      await f.pool.query("UPDATE users SET status='ACTIVE' WHERE id=$1", [owner.id])
      assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 200)
    }
    for (const column of ['deleted_at', 'archived_at']) {
      await f.pool.query(`UPDATE nodes SET ${column}=now() WHERE id=$1`, [f.fileId])
      assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 404)
      await f.pool.query(`UPDATE nodes SET ${column}=NULL WHERE id=$1`, [f.fileId])
      assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 200)
    }
    await f.pool.query("UPDATE shares SET revoked_at=now(),revoked_reason='USER_DELETED' WHERE token=$1", [t])
    assert.equal((await f.app.inject({ method: 'GET', url: publicPath })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'GET', url: f.path, headers })).json().share, null)
  } finally { await f.close() }
})

dbTest('expired unrevoked links are not reactivated by POST and PATCH extends the same token', async () => {
  const f = await fixture()
  try {
    const first = await f.app.inject({ method: 'POST', url: f.path, headers })
    const t = token(first.json().url)
    await f.pool.query("UPDATE shares SET share_expires_at='2000-01-01T00:00:00Z' WHERE token=$1", [t])
    const again = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: 'forever' } })
    assert.equal(again.statusCode, 200); assert.equal(again.json().url, first.json().url)
    assert.equal(again.json().shareExpiresAt, '2000-01-01T00:00:00.000Z')
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })).statusCode, 404)
    const extend = await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity: 'forever' } })
    assert.equal(extend.statusCode, 200); assert.equal(extend.json().url, first.json().url)
    assert.equal(extend.json().shareExpiresAt, null)
    const info = await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })
    assert.equal(info.statusCode, 200); assert.equal(info.json().shareExpiresAt, null)
    assert.equal(new URL(info.json().viewUrl).searchParams.get('X-Amz-Expires'), '600')
    assert.equal(info.json().expiresAt, new Date(signatureExpiry(info.json().viewUrl)).toISOString())
  } finally { await f.close() }
})

dbTest('owner state updates block public signing without waiting on a database connection', async () => {
  const f = await fixture()
  const client = await f.pool.connect()
  try {
    const created = await f.app.inject({ method: 'POST', url: f.path, headers })
    const t = token(created.json().url)
    await client.query('BEGIN')
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner.id])
    const before = f.signCount()
    const result = await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })
    assert.equal(result.statusCode, 409)
    assert.equal(f.signCount(), before)
  } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); await f.close() }
})

for (const mode of ['metadata', 'view', 'download'] as const) dbTest(`a slow commit never returns an expiring ${mode} share URL`, { timeout: 5000 }, async () => {
  const f = await fixture()
  try {
    const expiresAt = new Date(Date.now() + 2200).toISOString()
    const created = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: 'custom', expiresAt } })
    const t = token(created.json().url)
    const originalConnect = f.pool.connect.bind(f.pool)
    ;(f.pool as any).connect = async () => {
      const client = await originalConnect()
      const query = client.query.bind(client)
      const release = client.release.bind(client)
      ;(client as any).query = async (...args: any[]) => {
        if (args[0] === 'COMMIT') await new Promise(resolve => setTimeout(resolve, 1600))
        return (query as any)(...args)
      }
      ;(client as any).release = (...args: any[]) => {
        client.query = query as typeof client.query
        client.release = release as typeof client.release
        return (release as any)(...args)
      }
      return client
    }
    const url = mode === 'metadata' ? `/api/public/shares/${t}` : `/s/${t}/${mode === 'view' ? 'file' : 'download'}`
    const info = await f.app.inject({ method: 'GET', url })
    assert.equal(info.statusCode, 404)
    assert.equal(info.headers.location, undefined)
    assert.ok(!info.body.includes('viewUrl'))
  } finally { await f.close() }
})

dbTest('owner manages a historical link in place, while builtin admin may revoke it without managing it', async () => {
  const f = await fixture()
  const administrator = { 'x-test-user': 'admin' }
  try {
    const t = await f.legacyShare()
    assert.equal(token((await f.app.inject({ url: f.path, headers })).json().share.url), t)
    const ownerCreate = await f.app.inject({ method: 'POST', url: f.path, headers })
    assert.equal(ownerCreate.statusCode, 200)
    assert.equal(token(ownerCreate.json().url), t)
    assert.equal(ownerCreate.json().legacy, true)
    const ownerEdit = await f.app.inject({ method: 'PATCH', url: f.path, headers, payload: { validity: '1d' } })
    assert.equal(ownerEdit.statusCode, 200)
    assert.equal(token(ownerEdit.json().url), t)
    assert.deepEqual((await f.app.inject({ url: f.path, headers: administrator })).json(), { share: null })
    assert.equal((await f.app.inject({ method: 'PATCH', url: f.path, headers: administrator, payload: { validity: 'forever' } })).statusCode, 404)
    assert.equal((await f.pool.query('SELECT created_by FROM shares WHERE token=$1', [t])).rows[0].created_by, null)
    const adminShare = await f.app.inject({ method: 'POST', url: f.path, headers: administrator })
    assert.equal(adminShare.statusCode, 200)
    const adminToken = token(adminShare.json().url)
    assert.notEqual(adminToken, t)
    assert.equal((await f.app.inject({ method: 'DELETE', url: f.path, headers: administrator })).statusCode, 200)
    assert.equal((await f.app.inject(`/s/${adminToken}/download`)).statusCode, 404)
    assert.equal((await f.app.inject(`/s/${t}/download`)).statusCode, 302)
    const revoke = await f.app.inject({ method: 'DELETE', url: f.path, headers: administrator })
    assert.equal(revoke.statusCode, 200)
    assert.equal((await f.app.inject(`/s/${t}/download`)).statusCode, 404)
  } finally { await f.close() }
})

for (const status of ['DISABLED', 'DELETED'] as const) {
  dbTest(`administrator can revoke historical shares, but cannot create or change their own while owner is ${status}`, async () => {
    const f = await fixture()
    const administrator = { 'x-test-user': 'admin' }
    try {
      const t = await f.legacyShare(new Date(Date.now() + 604_800_000).toISOString())
      await f.pool.query('UPDATE users SET status=$1 WHERE id=$2', [status, owner.id])
      const before = await f.pool.query('SELECT token,share_expires_at,revoked_at FROM shares WHERE token=$1', [t])
      const lookup = await f.app.inject({ method: 'GET', url: f.path, headers: administrator })
      assert.equal(lookup.statusCode, 200); assert.deepEqual(lookup.json(), { share: null })
      const access = await f.app.inject({ method: 'GET', url: `/api/files/${f.fileId}/access`, headers: administrator })
      assert.equal(access.statusCode, 200); assert.ok(access.json().viewUrl); assert.ok(access.json().downloadUrl)
      for (const method of ['POST', 'PATCH'] as const) {
        const result = await f.app.inject({ method, url: f.path, headers: administrator, payload: { validity: 'forever' } })
        assert.equal(result.statusCode, 409, `${status} ${method}`)
        assert.match(result.json().error, /账号/)
      }
      assert.deepEqual((await f.pool.query('SELECT token,share_expires_at,revoked_at FROM shares WHERE token=$1', [t])).rows, before.rows)
      assert.equal((await f.app.inject({ method: 'DELETE', url: f.path, headers: administrator })).statusCode, 200)
      assert.equal((await f.app.inject({ method: 'POST', url: f.path, headers: administrator })).statusCode, 409)
      assert.equal(Number((await f.pool.query('SELECT count(*) FROM shares WHERE revoked_at IS NULL')).rows[0].count), 0)
      await f.pool.query("UPDATE users SET status='ACTIVE' WHERE id=$1", [owner.id])
      assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })).statusCode, 404)
    } finally { await f.close() }
  })
}

for (const status of ['DISABLED', 'DELETED'] as const) dbTest(`concurrent owner ${status} makes POST and PATCH fail fast without changing any share`, async () => {
  const f = await fixture()
  const admin = { 'x-test-user': 'admin' }
  const client = await f.pool.connect()
  try {
    const created = await f.app.inject({ method: 'POST', url: f.path, headers, payload: { validity: '7d' } })
    const t = token(created.json().url)
    const before = (await f.pool.query('SELECT token,share_expires_at,revoked_at FROM shares')).rows
    await client.query('BEGIN')
    await client.query('UPDATE users SET status=$2 WHERE id=$1', [owner.id, status])
    for (const method of ['POST', 'PATCH'] as const) {
      const response = await f.app.inject({ method, url: f.path, headers: admin, payload: { validity: 'forever' } })
      assert.equal(response.statusCode, 409, method)
    }
    await client.query('COMMIT')
    assert.deepEqual((await f.pool.query('SELECT token,share_expires_at,revoked_at FROM shares')).rows, before)
    await f.pool.query("UPDATE users SET status='ACTIVE' WHERE id=$1", [owner.id])
    const lookup = await f.app.inject({ method: 'GET', url: f.path, headers })
    assert.equal(token(lookup.json().share.url), t)
    assert.equal(lookup.json().share.shareExpiresAt, created.json().shareExpiresAt)
  } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); await f.close() }
})

dbTest('USER_DELETED and legacy revocation reasons remain unchanged by later manual revoke', async () => {
  const f = await fixture()
  try {
    const first = await f.app.inject({ method: 'POST', url: f.path, headers })
    const firstToken = token(first.json().url)
    await f.pool.query("UPDATE shares SET revoked_at=now(),revoked_reason='USER_DELETED' WHERE token=$1", [firstToken])
    assert.equal((await f.app.inject({ method: 'DELETE', url: f.path, headers })).statusCode, 200)
    const second = await f.app.inject({ method: 'POST', url: f.path, headers })
    const legacyToken = token(second.json().url)
    await f.pool.query('UPDATE shares SET revoked_at=now(),revoked_reason=NULL WHERE token=$1', [legacyToken])
    assert.equal((await f.app.inject({ method: 'DELETE', url: f.path, headers })).statusCode, 200)
    const result = await f.pool.query('SELECT token,revoked_reason FROM shares ORDER BY token')
    const reasons = new Map(result.rows.map(row => [row.token, row.revoked_reason]))
    assert.equal(reasons.get(firstToken), 'USER_DELETED'); assert.equal(reasons.get(legacyToken), null)
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${firstToken}` })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${legacyToken}` })).statusCode, 404)
  } finally { await f.close() }
})

for (const [method, nextStatus] of [['POST', 'DISABLED'], ['PATCH', 'DELETED']] as const) {
  dbTest(`in-flight ${method} locks the ACTIVE owner before ${nextStatus}`, { timeout: 5000 }, async () => {
    const f = await fixture()
    const administrator = { 'x-test-user': 'admin' }
    let continueOperation!: () => void
    const proceed = new Promise<void>(resolve => { continueOperation = resolve })
    let onHeld!: () => void
    const held = new Promise<void>(resolve => { onHeld = resolve })
    let pending: Promise<any> | undefined
    try {
      if (method === 'PATCH') assert.equal((await f.app.inject({ method: 'POST', url: f.path, headers: administrator })).statusCode, 200)
      const originalConnect = f.pool.connect.bind(f.pool)
      ;(f.pool as any).connect = async () => {
        const client = await originalConnect()
        const query = client.query.bind(client), release = client.release.bind(client)
        ;(client as any).query = async (...args: any[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : ''
          if (sql.startsWith(method === 'POST' ? 'INSERT INTO shares' : 'UPDATE shares SET share_expires_at=')) {
            onHeld(); await proceed
          }
          return (query as any)(...args)
        }
        ;(client as any).release = (...args: any[]) => {
          client.query = query as typeof client.query; client.release = release as typeof client.release
          return (release as any)(...args)
        }
        return client
      }
      pending = Promise.resolve(f.app.inject({ method, url: f.path, headers: administrator, payload: { validity: '1d' } }))
      await Promise.race([held, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('share write did not reach gate')), 2000))])
      const concurrent = await originalConnect()
      try {
        await assert.rejects(concurrent.query('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', [owner.id]), (error: any) => error.code === '55P03')
      } finally { concurrent.release() }
      continueOperation()
      const completed = await pending
      assert.equal(completed.statusCode, 200)
      const t = token(completed.json().url)
      const after = await originalConnect()
      try { await after.query('UPDATE users SET status=$2 WHERE id=$1', [owner.id, nextStatus]) } finally { after.release() }
      assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${t}` })).statusCode, 404)
    } finally { continueOperation(); await pending?.catch(() => {}); await f.close() }
  })
}

for (const change of ['disable', 'demote', 'delete', 'logout', 'expire'] as const) {
  dbTest(`stale ${change} actor gets 403 from every authenticated share endpoint without a signature`, async () => {
    const f = await fixture()
    const administrator = { 'x-test-user': 'admin' }
    try {
      const created = await f.app.inject({ method: 'POST', url: f.path, headers })
      assert.equal(created.statusCode, 200)
      const before = (await f.pool.query('SELECT token,share_expires_at,revoked_at,revoked_reason FROM shares')).rows
      if (change === 'disable' || change === 'delete') await f.pool.query('UPDATE users SET status=$2 WHERE id=$1', [admin.id, change === 'disable' ? 'DISABLED' : 'DELETED'])
      else if (change === 'demote') await f.pool.query("UPDATE users SET role='USER',role_id=(SELECT id FROM roles WHERE system_key='USER') WHERE id=$1", [admin.id])
      else if (change === 'logout') await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.sessionIds.get(admin.id)])
      else await f.pool.query("UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.sessionIds.get(admin.id)])
      const beforeSigns = f.signCount()
      for (const request of [
        { method: 'GET' as const, url: `/api/files/${f.fileId}/access` },
        { method: 'GET' as const, url: f.path },
        { method: 'POST' as const, url: f.path },
        { method: 'PATCH' as const, url: f.path, payload: { validity: 'forever' } },
        { method: 'DELETE' as const, url: f.path },
      ]) {
        const response = await f.app.inject({ ...request, headers: administrator })
        assert.equal(response.statusCode, 403, `${change} ${request.method} ${request.url}`)
        assert.ok(!response.body.includes('viewUrl') && !response.body.includes('/s/'))
      }
      assert.equal(f.signCount(), beforeSigns)
      assert.deepEqual((await f.pool.query('SELECT token,share_expires_at,revoked_at,revoked_reason FROM shares')).rows, before)
    } finally { await f.close() }
  })
}

dbTest('actor account and session row contention returns 409 without signing', async () => {
  const f = await fixture()
  const client = await f.pool.connect()
  const administrator = { 'x-test-user': 'admin' }
  try {
    for (const [table, id] of [['users',admin.id], ['sessions',f.sessionIds.get(admin.id)!]] as const) {
      await client.query('BEGIN')
      await client.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id])
      const before = f.signCount()
      const response = await f.app.inject({ method: 'GET', url: `/api/files/${f.fileId}/access`, headers: administrator })
      assert.equal(response.statusCode, 409, table)
      assert.equal(f.signCount(), before)
      assert.ok(!response.body.includes('viewUrl'))
      await client.query('ROLLBACK')
    }
  } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); await f.close() }
})

dbTest('session expiring during private signing returns 403 and no signed URL', { timeout: 5000 }, async () => {
  const f = await fixture()
  let entered!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let pending: Promise<any> | undefined
  try {
    await f.pool.query("UPDATE sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [f.sessionIds.get(admin.id)])
    const original = f.storage.presignGet.bind(f.storage)
    f.storage.presignGet = async (...args) => { entered(); await gate; return original(...args) }
    pending = Promise.resolve(f.app.inject({ method: 'GET', url: `/api/files/${f.fileId}/access`, headers: { 'x-test-user': 'admin' } }))
    await Promise.race([reached, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('signing did not start')), 2000))])
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal((await f.pool.query('SELECT expires_at <= clock_timestamp() AS expired FROM sessions WHERE id=$1', [f.sessionIds.get(admin.id)])).rows[0].expired, true)
    release()
    const response = await pending
    assert.equal(f.signCount(), 2)
    assert.equal(response.statusCode, 403)
    assert.ok(!response.body.includes('viewUrl') && !response.body.includes('X-Amz-'))
  } finally { release(); await pending?.catch(() => {}); await f.close() }
})

for (const operation of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
  dbTest(`session expiring during share ${operation} rejects and rolls back changes`, { timeout: 6000 }, async () => {
    const f = await fixture()
    const administrator = { 'x-test-user': 'admin' }
    let entered!: () => void, release!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let pending: Promise<any> | undefined
    const originalConnect = f.pool.connect.bind(f.pool)
    let clock: Awaited<ReturnType<typeof originalConnect>> | undefined
    try {
      if (operation !== 'POST') assert.equal((await f.app.inject({ method: 'POST', url: f.path, headers: administrator })).statusCode, 200)
      const before = (await f.pool.query('SELECT token,share_expires_at,revoked_at,revoked_reason FROM shares ORDER BY token')).rows
      clock = await originalConnect()
      await clock.query("UPDATE sessions SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1", [f.sessionIds.get(admin.id)])
      ;(f.pool as any).connect = async () => {
        const client = await originalConnect(), query = client.query.bind(client), restore = client.release.bind(client)
        ;(client as any).query = async (...args: any[]) => {
          const result = await (query as any)(...args)
          const sql = typeof args[0] === 'string' ? args[0] : ''
          const matches = operation === 'GET' ? sql.startsWith('SELECT token,share_expires_at,created_by FROM shares')
            : operation === 'POST' ? sql.startsWith('INSERT INTO shares')
            : operation === 'PATCH' ? sql.startsWith('UPDATE shares SET share_expires_at')
            : sql.startsWith('UPDATE shares SET revoked_at')
          if (matches) { entered(); await gate }
          return result
        }
        ;(client as any).release = (...args: any[]) => { client.query = query as typeof client.query; client.release = restore as typeof client.release; return (restore as any)(...args) }
        return client
      }
      pending = Promise.resolve(f.app.inject({ method: operation, url: f.path, headers: administrator, ...(['POST','PATCH'].includes(operation) ? { payload: { validity: 'forever' } } : {}) }))
      await Promise.race([reached, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('share operation did not reach gate')), 1500))])
      let expired = false
      for (let i = 0; i < 40; i++) {
        expired = (await clock.query('SELECT expires_at<=clock_timestamp() AS expired FROM sessions WHERE id=$1', [f.sessionIds.get(admin.id)])).rows[0].expired
        if (expired) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(expired, true)
      release()
      const response = await pending
      assert.equal(response.statusCode, 403)
      assert.ok(!response.body.includes('/s/'))
      assert.deepEqual((await clock.query('SELECT token,share_expires_at,revoked_at,revoked_reason FROM shares ORDER BY token')).rows, before)
    } finally {
      release(); await pending?.catch(() => {}); clock?.release(); (f.pool as any).connect = originalConnect; await f.close()
    }
  })
}
