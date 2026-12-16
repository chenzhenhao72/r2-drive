import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { retentionFixture } from './drive-retention-fixtures'
import { cleanupExpiredUploads } from '../src/uploads'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const owner = { 'x-test-user': 'owner' }

async function start(f: Awaited<ReturnType<typeof retentionFixture>>) {
  const res = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: owner, payload: { filename: 'upload.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: null } })
  assert.equal(res.statusCode, 200)
  return res.json().id as string
}

dbTest('cancel aborts incomplete multipart without invoking object deletion', async () => {
  const f = await retentionFixture()
  try {
    const id = await start(f)
    assert.equal(f.storage.pending.size, 1)
    const canceled = await f.app.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: owner })
    assert.equal(canceled.statusCode, 200)
    assert.equal(f.storage.pending.size, 0); assert.equal(f.storage.aborts, 1); assert.equal(f.storage.deletes, 0)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ABORTED')
  } finally { await f.close() }
})

dbTest('cancel preserves an object already completed remotely even if upload is still ACTIVE', async () => {
  const f = await retentionFixture()
  try {
    const id = await start(f)
    const [remoteId, pending] = [...f.storage.pending.entries()][0]
    f.storage.pending.delete(remoteId)
    f.storage.objects.set(pending.key, { sizeBytes: 100, contentType: 'image/jpeg' })
    const canceled = await f.app.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: owner })
    assert.equal(canceled.statusCode, 200)
    assert.equal(f.storage.objects.has(pending.key), true); assert.equal(f.storage.deletes, 0)
    const retained = (await f.pool.query('SELECT object_key FROM uploads WHERE id=$1', [id])).rows[0]
    assert.ok(retained); assert.equal(retained.object_key, pending.key)
  } finally { await f.close() }
})

dbTest('stale cleanup retains completed objects and all thumbnail objects and rows', async () => {
  const f = await retentionFixture()
  try {
    const file = await f.file()
    const completedId = await start(f)
    const [remoteId, pending] = [...f.storage.pending.entries()][0]
    f.storage.pending.delete(remoteId)
    f.storage.objects.set(pending.key, { sizeBytes: 100, contentType: 'image/jpeg' })
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [completedId])
    for (const status of ['THUMBNAIL_PENDING', 'THUMBNAIL_SUPERSEDED', 'THUMBNAIL_DELETE_PENDING']) {
      const id = randomUUID(), key = `self-storage/v1/thumbnails/${f.users.owner.id}/${file.id}/${randomUUID()}.jpg`
      await f.pool.query("INSERT INTO uploads(id,owner_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id,updated_at) VALUES($1,$2,'thumb.jpg','image/jpeg',100,$3,'',$4,$5,now()-interval '2 days')", [id, f.users.owner.id, key, status, status === 'THUMBNAIL_DELETE_PENDING' ? null : file.id])
      f.storage.objects.set(key, { sizeBytes: 100, contentType: 'image/jpeg' })
    }
    const before = f.storage.objects.size
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal(f.storage.deletes, 0); assert.equal(f.storage.objects.size, before)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [completedId])).rows[0].status, 'ACTIVE')
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM uploads WHERE status LIKE 'THUMBNAIL_%'")).rows[0].n, 3)
  } finally { await f.close() }
})

dbTest('stale cleanup aborts an incomplete upload but keeps its tracked database record', async () => {
  const f = await retentionFixture()
  try {
    const id = await start(f)
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [id])
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal(f.storage.deletes, 0); assert.equal(f.storage.aborts, 1)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ABORTED')
  } finally { await f.close() }
})
