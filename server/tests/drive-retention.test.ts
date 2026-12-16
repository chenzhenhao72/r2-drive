import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { retentionFixture } from './drive-retention-fixtures'
import { cleanupExpiredTrash } from '../src/uploads'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const owner = { 'x-test-user': 'owner' }
const admin = { 'x-test-user': 'admin' }

async function trash(f: Awaited<ReturnType<typeof retentionFixture>>, id: string) {
  return f.app.inject({ method: 'POST', url: '/api/files/trash', headers: owner, payload: { ids: [id] } })
}
async function restore(f: Awaited<ReturnType<typeof retentionFixture>>, id: string) {
  return f.app.inject({ method: 'POST', url: '/api/trash/restore', headers: owner, payload: { ids: [id] } })
}

dbTest('trash suspends existing share without changing expiry or explicit revocations', async () => {
  const f = await retentionFixture()
  try {
    const file = await f.file()
    const expiry = new Date(Date.now() + 3_600_000)
    const active = await f.share(file.id, expiry)
    const expired = await f.share(file.id, new Date(Date.now() - 60_000))
    const revoked = await f.share(file.id, null, new Date(Date.now() - 120_000))
    const publicGet = (token: string) => f.app.inject({ method: 'GET', url: `/api/public/shares/${token}` })
    assert.equal((await publicGet(active)).statusCode, 200)
    assert.equal((await trash(f, file.id)).json().results[0].ok, true)
    assert.equal((await publicGet(active)).statusCode, 404)
    assert.equal((await restore(f, file.id)).json().results[0].ok, true)
    assert.equal((await publicGet(active)).statusCode, 200)
    assert.equal((await publicGet(expired)).statusCode, 404)
    assert.equal((await publicGet(revoked)).statusCode, 404)
    const row = (await f.pool.query('SELECT revoked_at,share_expires_at FROM shares WHERE token=$1', [active])).rows[0]
    assert.equal(row.revoked_at, null)
    assert.equal(new Date(row.share_expires_at).getTime(), expiry.getTime())
    assert.equal(f.storage.deletes, 0)
  } finally { await f.close() }
})

dbTest('manual archive and admin restore move only the selected same-batch subtree to trash', async () => {
  const f = await retentionFixture()
  try {
    const folder = await f.folder()
    const old = await f.file(undefined, folder, 'old.jpg')
    const current = await f.file(undefined, folder, 'current.jpg')
    assert.equal((await trash(f, old.id)).json().results[0].ok, true)
    const prior = (await f.pool.query('SELECT deleted_at,trash_batch FROM nodes WHERE id=$1', [old.id])).rows[0]
    assert.equal((await trash(f, folder)).json().results[0].ok, true)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '10 days' WHERE id=ANY($1::uuid[])", [[folder, current.id]])
    const shareExpiry = new Date(Date.now() + 3_600_000)
    const share = await f.share(current.id, shareExpiry)
    const archived = await f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: owner })
    assert.equal(archived.statusCode, 200)
    const rows = await f.pool.query('SELECT id,deleted_at,archived_at,archive_batch FROM nodes WHERE id=ANY($1::uuid[])', [[folder, old.id, current.id]])
    const byId = new Map(rows.rows.map(row => [row.id, row]))
    assert.ok(byId.get(folder).archived_at); assert.ok(byId.get(current.id).archived_at)
    assert.equal(byId.get(old.id).archived_at, null)
    assert.equal(f.storage.objects.has(old.key), true); assert.equal(f.storage.objects.has(current.key), true)
    assert.equal(f.storage.deletes, 0)
    const before = Date.now()
    const back = await f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: admin, payload: { ids: [folder] } })
    assert.equal(back.statusCode, 200); assert.equal(back.json().results[0].ok, true)
    const after = await f.pool.query('SELECT id,deleted_at,archived_at,trash_batch FROM nodes WHERE id=ANY($1::uuid[])', [[folder, old.id, current.id]])
    const restored = new Map(after.rows.map(row => [row.id, row]))
    assert.equal(restored.get(folder).archived_at, null); assert.equal(restored.get(current.id).archived_at, null)
    assert.ok(new Date(restored.get(folder).deleted_at).getTime() >= before - 1000)
    assert.equal(new Date(restored.get(old.id).deleted_at).getTime(), new Date(prior.deleted_at).getTime())
    assert.equal(restored.get(old.id).trash_batch, prior.trash_batch)
    const shareRow = (await f.pool.query('SELECT share_expires_at,revoked_at FROM shares WHERE token=$1', [share])).rows[0]
    assert.equal(new Date(shareRow.share_expires_at).getTime(), shareExpiry.getTime())
    assert.equal(shareRow.revoked_at, null)
    assert.equal((await restore(f, folder)).json().results[0].ok, true)
    const states = await f.pool.query('SELECT id,deleted_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder, old.id, current.id]])
    const active = new Map(states.rows.map(row => [row.id, row.deleted_at]))
    assert.equal(active.get(folder), null); assert.equal(active.get(current.id), null); assert.ok(active.get(old.id))
  } finally { await f.close() }
})

dbTest('retention archives only expired batches, leaves newer independent trash and R2 objects intact', async () => {
  const f = await retentionFixture()
  try {
    const folder = await f.folder()
    const old = await f.file(undefined, folder, 'old-child.jpg')
    const current = await f.file(undefined, folder, 'newer-batch.jpg')
    assert.equal((await trash(f, old.id)).json().results[0].ok, true)
    assert.equal((await trash(f, folder)).json().results[0].ok, true)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days' WHERE id=ANY($1::uuid[])", [[folder, current.id]])
    await cleanupExpiredTrash(f.pool, f.storage as never)
    const rows = await f.pool.query('SELECT id,archived_at,deleted_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder, old.id, current.id]])
    const byId = new Map(rows.rows.map(row => [row.id, row]))
    assert.ok(byId.get(folder).archived_at); assert.ok(byId.get(current.id).archived_at)
    assert.equal(byId.get(old.id).archived_at, null); assert.ok(byId.get(old.id).deleted_at)
    const visible = await f.app.inject({ method: 'GET', url: '/api/trash', headers: owner })
    assert.ok(visible.json().items.some((item: {id: string}) => item.id === old.id))
    assert.equal(f.storage.deletes, 0)
    assert.equal(f.storage.objects.has(old.key), true); assert.equal(f.storage.objects.has(current.key), true)
  } finally { await f.close() }
})

dbTest('admin archive search, ownership pagination, status picker, and original-byte accounting', async () => {
  const f = await retentionFixture()
  try {
    const target = await f.file(f.users.owner.id, null, 'Needle.jpg')
    const other = await f.file(f.users.deleted.id, null, 'Deleted owner.jpg')
    await f.pool.query("UPDATE nodes SET deleted_at=now(),archived_at=now(),archive_batch=gen_random_uuid(),archive_reason='manual' WHERE id=ANY($1::uuid[])", [[target.id, other.id]])
    await f.pool.query(`INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,deleted_at,archived_at,archive_batch,archive_reason)
      SELECT gen_random_uuid(),$1,'file','fixture-'||n||'.jpg','image/jpeg',1,now(),now(),gen_random_uuid(),'manual' FROM generate_series(1,55) n`, [f.users.owner.id])
    const forbidden = await f.app.inject({ method: 'GET', url: '/api/admin/deleted-files', headers: owner })
    assert.equal(forbidden.statusCode, 403)
    const listing = await f.app.inject({ method: 'GET', url: `/api/admin/deleted-files?page=1&ownerId=${f.users.owner.id}`, headers: admin })
    assert.equal(listing.statusCode, 200); assert.equal(listing.json().total, 56); assert.equal(listing.json().items.length, 50); assert.equal(listing.json().pageSize, 50)
    const second = await f.app.inject({ method: 'GET', url: `/api/admin/deleted-files?page=2&ownerId=${f.users.owner.id}`, headers: admin })
    assert.equal(second.json().items.length, 6)
    const search = await f.app.inject({ method: 'GET', url: `/api/admin/deleted-files?q=needle&ownerId=${f.users.owner.id}`, headers: admin })
    assert.equal(search.json().total, 1); assert.equal(search.json().items[0].id, target.id)
    const picker = await f.app.inject({ method: 'GET', url: '/api/users', headers: admin })
    assert.equal(picker.statusCode, 200)
    assert.equal(picker.json().items.find((u: {id:string}) => u.id === f.users.deleted.id).status, 'DELETED')
    const nonAdminPicker = await f.app.inject({ method: 'GET', url: '/api/users', headers: owner })
    assert.deepEqual(nonAdminPicker.json().items.map((u: {id:string}) => u.id), [f.users.owner.id])
    const usage = await f.app.inject({ method: 'GET', url: '/api/usage?scope=all', headers: admin })
    assert.equal(usage.json().archivedBytes, 255); assert.equal(usage.json().archivedFiles, 57)
    assert.equal(usage.json().activeBytes, 0); assert.equal(usage.json().trashBytes, 0)
    const ownerUsage = await f.app.inject({ method: 'GET', url: '/api/usage?scope=mine', headers: owner })
    assert.equal(ownerUsage.json().archivedBytes, 155); assert.equal(ownerUsage.json().archivedFiles, 56)
    const denied = await f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: owner, payload: { ids: [target.id] } })
    assert.equal(denied.statusCode, 403)
  } finally { await f.close() }
})

dbTest('legacy purge-pending nodes are quarantined; automatic cleanup never retries physical deletion', async () => {
  const f = await retentionFixture()
  try {
    const file = await f.file()
    assert.equal((await trash(f, file.id)).json().results[0].ok, true)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days',purge_started_at=now(),purge_root_id=$1 WHERE id=$1", [file.id])
    const result = await f.app.inject({ method: 'DELETE', url: `/api/trash/${file.id}/permanent`, headers: owner })
    assert.ok(result.statusCode >= 400)
    await cleanupExpiredTrash(f.pool, f.storage as never)
    const row = (await f.pool.query('SELECT archived_at,purge_started_at FROM nodes WHERE id=$1', [file.id])).rows[0]
    assert.equal(row.archived_at, null); assert.ok(row.purge_started_at)
    assert.equal(f.storage.objects.has(file.key), true); assert.equal(f.storage.deletes, 0)
  } finally { await f.close() }
})

dbTest('a legacy purge root marker alone quarantines trash and archived entries', async () => {
  const f = await retentionFixture()
  try {
    const file = await f.file()
    assert.equal((await trash(f, file.id)).json().results[0].ok, true)
    await f.pool.query('UPDATE nodes SET purge_root_id=$1 WHERE id=$1', [file.id])
    const listing = await f.app.inject({ method: 'GET', url: '/api/trash', headers: owner })
    assert.equal(listing.json().items.find((item: {id:string}) => item.id === file.id).purgePending, true)
    assert.equal((await restore(f,file.id)).json().results[0].ok, false)
    await f.pool.query("UPDATE nodes SET archived_at=now(),archive_batch=gen_random_uuid(),archive_reason='manual' WHERE id=$1", [file.id])
    const adminRestore = await f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: admin, payload: { ids: [file.id] } })
    assert.equal(adminRestore.json().results[0].ok, false)
    const state = (await f.pool.query('SELECT deleted_at,archived_at,purge_root_id FROM nodes WHERE id=$1', [file.id])).rows[0]
    assert.ok(state.deleted_at && state.archived_at && state.purge_root_id)
    assert.ok(f.storage.objects.has(file.key)); assert.equal(f.storage.deletes, 0)
  } finally { await f.close() }
})
