import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const auth = { 'x-test-user': 'owner' }

dbTest('shared fixture uses the deployed 003 roles and retention schema', async () => {
  const f = await fixture()
  try {
    const columns = await f.pool.query(`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema=current_schema() AND ((table_name='users' AND column_name IN ('role_id','status'))
      OR (table_name='nodes' AND column_name IN ('archived_at','archive_batch','archive_reason'))
      OR (table_name='shares' AND column_name IN ('share_expires_at','revoked_reason'))) ORDER BY table_name,column_name`)
    assert.equal(columns.rowCount, 7)
    assert.deepEqual((await f.pool.query("SELECT system_key FROM roles WHERE system_key IS NOT NULL ORDER BY system_key")).rows.map(row => row.system_key), ['ADMIN','USER'])
  } finally { await f.close() }
})

dbTest('thumbnail uses opaque tracked reference and accepts only verified JPEG content', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile()
    const second = await f.addFile()
    const post = (id: string, payload: object, headers = auth) => f.app.inject({ method: 'POST', url: `/api/files/${id}/thumbnail`, headers, payload })
    assert.ok((await post(file.id, { contentType: 'image/jpeg', sizeBytes: 2097153 })).statusCode >= 400)
    assert.ok((await post(file.id, { contentType: 'image/svg+xml', sizeBytes: 100 })).statusCode >= 400)
    assert.ok((await post(file.id, { contentType: 'image/jpeg', sizeBytes: 100 }, { 'x-test-user': 'other' })).statusCode >= 400)
    const result = await post(file.id, { contentType: 'image/jpeg', sizeBytes: 100 })
    assert.equal(result.statusCode, 200)
    const key = result.json().key
    const upload = (await f.pool.query('SELECT object_key,r2_upload_id FROM uploads WHERE id=$1', [key])).rows[0]
    assert.ok(upload)
    assert.ok(key !== upload.object_key)
    const finish = (id: string) => f.app.inject({ method: 'POST', url: `/api/files/${id}/thumbnail/complete`, headers: auth, payload: { key } })
    assert.ok((await finish(second.id)).statusCode >= 400)
    const remote = f.storage.pending.get(upload.r2_upload_id)!
    remote.mime = 'image/png'
    remote.parts = [{ partNumber: 1, sizeBytes: 100, eTag: '"thumb"' }]
    assert.ok((await finish(file.id)).statusCode >= 400)
    assert.equal((await f.pool.query('SELECT thumbnail_key FROM nodes WHERE id=$1', [file.id])).rows[0].thumbnail_key, null)
    f.storage.objects.set(upload.object_key, { sizeBytes: 101, contentType: 'image/jpeg' })
    assert.ok((await finish(file.id)).statusCode >= 400)
    f.storage.objects.set(upload.object_key, { sizeBytes: 100, contentType: 'image/jpeg' })
    assert.equal((await finish(file.id)).statusCode, 200)
    assert.equal((await finish(file.id)).statusCode, 200)
    assert.equal((await f.pool.query('SELECT thumbnail_key FROM nodes WHERE id=$1', [file.id])).rows[0].thumbnail_key, upload.object_key)
  } finally { await f.close() }
})

dbTest('owner-only logical archive retains subtree, completed media, and pending upload records', async () => {
  const f = await fixture()
  try {
    const folder = await f.addFolder()
    const childFolder = await f.addFolder(undefined, folder)
    const rootFile = await f.addFile(undefined, folder)
    const nestedFile = await f.addFile(undefined, childFolder)
    const pending = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: 'pending.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: childFolder } })
    assert.equal(pending.statusCode, 200)
    const ids = [folder, childFolder, rootFile.id, nestedFile.id]
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/files/trash', headers: auth, payload: { ids: [folder] } })).json().results[0].ok, true)
    const remove = (headers = auth) => f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers })
    assert.equal((await remove({ 'x-test-user': 'other' })).statusCode, 404)
    assert.equal((await remove()).statusCode, 200)
    assert.equal((await remove()).statusCode, 200)
    const rows = (await f.pool.query('SELECT id,archived_at,archive_batch,archive_reason FROM nodes WHERE id=ANY($1::uuid[])', [ids])).rows
    assert.equal(rows.length, 4)
    assert.ok(rows.every(row => row.archived_at && row.archive_reason === 'manual' && row.archive_batch === rows[0].archive_batch))
    assert.ok(f.storage.objects.has(rootFile.key) && f.storage.objects.has(nestedFile.key))
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [pending.json().id])).rows[0].status, 'ACTIVE')
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('replaced thumbnails remain tracked and retained after periodic cleanup', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile()
    const add = async () => {
      const result = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail`, headers: auth, payload: { contentType: 'image/jpeg', sizeBytes: 100 } })
      const ref = result.json().key
      const row = (await f.pool.query('SELECT object_key,r2_upload_id FROM uploads WHERE id=$1', [ref])).rows[0]
      f.storage.pending.get(row.r2_upload_id)!.parts = [{ partNumber: 1, sizeBytes: 100, eTag: '"thumb"' }]
      assert.equal((await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail/complete`, headers: auth, payload: { key: ref } })).statusCode, 200)
      return { ref, key: row.object_key }
    }
    const old = await add(), current = await add()
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '1 day' WHERE id=$1", [old.ref])
    const { cleanupExpiredUploads } = await import('../src/uploads')
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.ok(f.storage.objects.has(old.key) && f.storage.objects.has(current.key))
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [old.ref])).rows[0].status, 'THUMBNAIL_SUPERSEDED')
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('30-day cleanup archives expired same-batch subtrees and independently expired batches only', async () => {
  const f = await fixture()
  try {
    const oldParent = await f.addFolder(undefined, null, true)
    const oldFile = await f.addFile(undefined, oldParent, true)
    const tooRecent = await f.addFolder(undefined, null, true)
    const independentlyOldFile = await f.addFile(undefined, tooRecent, true)
    const blockedOld = await f.addFolder(undefined, null, true)
    const newerDescendant = await f.addFile(undefined, blockedOld, true)
    const untracked = 'unrelated-project/retained'
    f.storage.objects.set(untracked, { sizeBytes: 1, contentType: 'image/jpeg' })
    await f.pool.query('UPDATE nodes SET trash_batch=(SELECT trash_batch FROM nodes WHERE id=$1) WHERE id=$2', [oldParent, oldFile.id])
    await f.pool.query('UPDATE nodes SET trash_batch=(SELECT trash_batch FROM nodes WHERE id=$1) WHERE id=$2', [blockedOld, newerDescendant.id])
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days' WHERE id=ANY($1::uuid[])", [[oldParent, oldFile.id, independentlyOldFile.id, blockedOld]])
    const { cleanupExpiredTrash } = await import('../src/uploads')
    await cleanupExpiredTrash(f.pool, f.storage as never)
    const rows = (await f.pool.query('SELECT id,archived_at,archive_reason FROM nodes WHERE id=ANY($1::uuid[])', [[oldParent,oldFile.id,tooRecent,independentlyOldFile.id,blockedOld,newerDescendant.id]])).rows
    const archived = new Set(rows.filter(row => row.archived_at && row.archive_reason === 'retention').map(row => row.id))
    assert.equal(rows.length, 6)
    assert.deepEqual(archived, new Set([oldParent, oldFile.id, independentlyOldFile.id]))
    assert.ok(f.storage.objects.has(oldFile.key) && f.storage.objects.has(independentlyOldFile.key) && f.storage.objects.has(untracked))
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('deferred DB commit failure rolls back archive atomically and retention retry succeeds', async () => {
  const f = await fixture()
  try {
    const folder = await f.addFolder(undefined, null, true)
    const file = await f.addFile(undefined, folder, true)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days',trash_batch=$2 WHERE id=ANY($1::uuid[])", [[folder,file.id], randomUUID()])
    await f.pool.query(`CREATE FUNCTION fail_archive_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.archived_at IS NOT NULL THEN RAISE EXCEPTION 'fixture commit failure'; END IF; RETURN NEW; END $$`)
    await f.pool.query(`CREATE CONSTRAINT TRIGGER fail_archive_commit AFTER UPDATE ON nodes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_archive_commit()`)
    const { cleanupExpiredTrash } = await import('../src/uploads')
    await cleanupExpiredTrash(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes WHERE archived_at IS NOT NULL')).rows[0].n, 0)
    assert.ok(f.storage.objects.has(file.key))
    await f.pool.query('DROP TRIGGER fail_archive_commit ON nodes')
    await cleanupExpiredTrash(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes WHERE archived_at IS NOT NULL')).rows[0].n, 2)
    assert.ok(f.storage.objects.has(file.key))
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('cleanup never touches untracked or foreign-namespaced objects', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile(undefined, null, true)
    const foreignKey = 'unrelated-project/foreign'
    f.storage.objects.set(foreignKey, { sizeBytes: 100, contentType: 'image/jpeg' })
    await f.pool.query("UPDATE nodes SET object_key=$2,deleted_at=now()-interval '31 days' WHERE id=$1", [file.id, foreignKey])
    const { cleanupExpiredTrash } = await import('../src/uploads')
    await cleanupExpiredTrash(f.pool, f.storage as never)
    assert.ok((await f.pool.query('SELECT archived_at FROM nodes WHERE id=$1', [file.id])).rows[0].archived_at)
    assert.ok(f.storage.objects.has(foreignKey) && f.storage.objects.has(file.key))
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('retention preserves PostgreSQL sub-millisecond expiry precision', async () => {
  const f = await fixture()
  try {
    const folder = await f.addFolder(undefined, null, true), file = await f.addFile(undefined, folder, true)
    await f.pool.query("UPDATE nodes SET deleted_at='1999-12-31 23:59:59.999+00'::timestamptz WHERE id=$1", [folder])
    await f.pool.query("UPDATE nodes SET deleted_at='2000-01-01 00:00:00.000500+00'::timestamptz,trash_batch=(SELECT trash_batch FROM nodes WHERE id=$2) WHERE id=$1", [file.id,folder])
    const { cleanupExpiredTrash } = await import('../src/uploads')
    await cleanupExpiredTrash(f.pool, f.storage as never, new Date('2000-01-31T00:00:00.000Z'))
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes WHERE archived_at IS NOT NULL')).rows[0].n, 0)
    assert.ok(f.storage.objects.has(file.key))
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('late thumbnail part after archive cannot link and its expired upload stays tracked', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile()
    const signed = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail`, headers: auth, payload: { contentType: 'image/jpeg', sizeBytes: 100 } })
    const ref = signed.json().key
    const row = (await f.pool.query('SELECT object_key,r2_upload_id FROM uploads WHERE id=$1', [ref])).rows[0]
    await f.pool.query('UPDATE nodes SET deleted_at=now(),trash_batch=gen_random_uuid() WHERE id=$1', [file.id])
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${file.id}/permanent`, headers: auth })).statusCode, 200)
    f.storage.pending.get(row.r2_upload_id)!.parts = [{ partNumber: 1, sizeBytes: 100, eTag: '"late"' }]
    assert.equal((await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail/complete`, headers: auth, payload: { key: ref } })).statusCode, 404)
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [ref])
    const { cleanupExpiredUploads } = await import('../src/uploads')
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal(f.storage.objects.has(row.object_key), false)
    assert.equal(f.storage.pending.has(row.r2_upload_id), false)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [ref])).rows[0].status, 'THUMBNAIL_ABORTED')
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('legacy partially purged subtree stays quarantined for all retries and cross-owner requests', async () => {
  const f = await fixture()
  try {
    const folder = await f.addFolder(undefined, null, true), first = await f.addFile(undefined, folder, true), second = await f.addFile(undefined, folder, true)
    const ids = [folder,first.id,second.id]
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days',trash_batch=$2,purge_started_at=now(),purge_root_id=$3 WHERE id=ANY($1::uuid[])", [ids,randomUUID(),folder])
    f.storage.objects.delete(first.key) // Simulate a legacy partial purge that predates this test.
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${second.id}/permanent`, headers: { 'x-test-user': 'other' } })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: auth })).statusCode, 409)
    const restore = await f.app.inject({ method: 'POST', url: '/api/trash/restore', headers: auth, payload: { ids } })
    assert.ok(restore.json().results.every((row: {ok:boolean}) => !row.ok))
    const { cleanupExpiredTrash } = await import('../src/uploads')
    await cleanupExpiredTrash(f.pool, f.storage as never)
    const rows = (await f.pool.query('SELECT deleted_at,archived_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [ids])).rows
    assert.equal(rows.length, 3)
    assert.ok(rows.every(row => row.deleted_at && !row.archived_at && row.purge_started_at))
    assert.ok(f.storage.objects.has(second.key))
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})
