import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, fixture, other, owner, SMALL } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const as = (name: string) => ({ 'x-test-user': name })
const input = (parentId: string | null) => ({ filename: 'scoped.jpg', mimeType: 'image/jpeg', sizeBytes: SMALL, parentId })
const thumbnail = { contentType: 'image/jpeg', sizeBytes: SMALL }
const part = { partNumber: 1, eTag: '"fixture"', sizeBytes: SMALL }

dbTest('an admin can upload into another owner tree, but upload tasks belong only to their maker', async () => {
  const f = await fixture()
  try {
    const parent = await f.addFolder(other.id)
    const foreignRoot = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: as('admin'), payload: { ...input(null), ownerId: other.id } })
    assert.equal(foreignRoot.statusCode, 404)
    const init = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: as('admin'), payload: input(parent) })
    assert.equal(init.statusCode, 200, init.body)
    const id = init.json().id
    const status = (name: string, task = id) => f.app.inject({ url: `/api/uploads/${task}/status`, headers: as(name) })
    const sign = (name: string) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: as(name), payload: { partNumbers: [1] } })
    const finish = (name: string) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: as(name), payload: { parts: [part] } })
    const cancel = (name: string) => f.app.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: as(name) })
    const row = (await f.pool.query('SELECT owner_id,created_by,parent_id,object_key,r2_upload_id FROM uploads WHERE id=$1', [id])).rows[0]
    assert.deepEqual([row.owner_id, row.created_by, row.parent_id], [other.id, admin.id, parent])
    assert.ok(row.object_key.startsWith(`self-storage/v1/objects/${other.id}/${id}/`))
    for (const response of [await status('other'), await sign('other'), await finish('other'), await cancel('other')]) assert.equal(response.statusCode, 404)
    assert.equal((await sign('admin')).statusCode, 200)
    f.storage.pending.get(row.r2_upload_id)!.parts = [part]
    const done = await finish('admin')
    assert.equal(done.statusCode, 200, done.body)
    assert.equal(done.json().item.ownerId, other.id)
    assert.equal((await f.pool.query('SELECT created_by FROM nodes WHERE id=$1', [done.json().item.id])).rows[0].created_by, admin.id)
    assert.equal((await status('admin')).json().item.id, done.json().item.id)
    assert.equal((await status('other')).statusCode, 404)
    const ownerTask = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: as('owner'), payload: input(null) })
    assert.equal(ownerTask.statusCode, 200)
    assert.equal((await status('admin', ownerTask.json().id)).statusCode, 404)
  } finally { await f.close() }
})

dbTest('thumbnail completion requires the request maker and consumes a multipart-only write capability', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile(owner.id)
    const signed = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail`, headers: as('admin'), payload: thumbnail })
    assert.equal(signed.statusCode, 200, signed.body)
    assert.equal(signed.json().uploadUrl, 'https://storage.invalid/part')
    const ref = signed.json().key
    const row = (await f.pool.query('SELECT owner_id,created_by,r2_upload_id,object_key FROM uploads WHERE id=$1', [ref])).rows[0]
    assert.deepEqual([row.owner_id, row.created_by], [owner.id, admin.id])
    const finish = (name: string) => f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail/complete`, headers: as(name), payload: { key: ref } })
    f.storage.pending.get(row.r2_upload_id)!.parts = [part]
    assert.equal((await finish('owner')).statusCode, 404)
    assert.equal((await finish('admin')).statusCode, 200)
    assert.equal(f.storage.pending.has(row.r2_upload_id), false)
    await assert.rejects(f.storage.listParts(row.object_key, row.r2_upload_id), { name: 'NoSuchUpload' })
    assert.equal((await finish('admin')).statusCode, 200)
    assert.equal(f.storage.completeCalls, 1)
    assert.equal((await f.pool.query('SELECT thumbnail_key FROM nodes WHERE id=$1', [file.id])).rows[0].thumbnail_key, row.object_key)
  } finally { await f.close() }
})

dbTest('unattributed legacy thumbnail PUT stays retained and cannot become linked', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile(owner.id)
    const ref = randomUUID(), objectKey = `self-storage/v1/thumbnails/${owner.id}/${file.id}/${randomUUID()}.jpg`
    await f.pool.query(`INSERT INTO uploads(id,owner_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id)
      VALUES($1,$2,'legacy.jpg','image/jpeg',$3,$4,'','THUMBNAIL_PENDING',$5)`, [ref, owner.id, SMALL, objectKey, file.id])
    f.storage.objects.set(objectKey, { sizeBytes: SMALL, contentType: 'image/jpeg' })
    for (const name of ['owner', 'admin']) {
      assert.equal((await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/thumbnail/complete`, headers: as(name), payload: { key: ref } })).statusCode, 404)
    }
    assert.equal(f.storage.headCalls, 0)
    assert.equal((await f.pool.query('SELECT thumbnail_key FROM nodes WHERE id=$1', [file.id])).rows[0].thumbnail_key, null)
    assert.ok(f.storage.objects.has(objectKey))
  } finally { await f.close() }
})

async function rule(f: Awaited<ReturnType<typeof fixture>>, nodeId: string, action: string, effect: 'ALLOW' | 'DENY' = 'ALLOW') {
  await f.pool.query(`INSERT INTO storage_node_rules(node_id,subject_type,subject_id,action,effect)
    VALUES($1,'USER',$2,$3,$4) ON CONFLICT(node_id,subject_type,subject_id,action) DO UPDATE SET effect=EXCLUDED.effect`, [nodeId, owner.id, action, effect])
}

dbTest('scoped files.upload is rechecked after manifest commit and for all task controls after revocation', async () => {
  const previous = process.env.UPLOAD_DIAGNOSTIC_USERS
  process.env.UPLOAD_DIAGNOSTIC_USERS = 'owner'
  const f = await fixture().finally(() => {
    if (previous === undefined) delete process.env.UPLOAD_DIAGNOSTIC_USERS
    else process.env.UPLOAD_DIAGNOSTIC_USERS = previous
  })
  try {
    const parent = await f.addFolder(other.id)
    await rule(f, parent, 'files.upload')
    const headers = as('owner')
    const init = await f.app.inject({ method: 'POST', url: '/api/uploads', headers, payload: input(parent) })
    assert.equal(init.statusCode, 200, init.body)
    const id = init.json().id
    const root = `/api/uploads/${id}`
    const finish = () => f.app.inject({ method: 'POST', url: `${root}/complete`, headers, payload: { parts: [part] } })
    const events = () => f.app.inject({ method: 'POST', url: `${root}/events`, headers, payload: { phase: 'signed' } })
    const sign = () => f.app.inject({ method: 'POST', url: `${root}/parts`, headers, payload: { partNumbers: [1] } })
    assert.equal((await events()).statusCode, 204)
    assert.equal((await sign()).statusCode, 200)
    ;[...f.storage.pending.values()][0].parts = [part]
    // Simulate a policy change becoming visible exactly when the prepared
    // manifest commits. The next transaction must re-evaluate the destination.
    await f.pool.query(`CREATE FUNCTION fixture_revoke_after_manifest() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE storage_node_rules SET effect='DENY' WHERE node_id=NEW.parent_id AND subject_id=NEW.created_by AND action='files.upload';
        RETURN NEW;
      END $$;
      CREATE TRIGGER fixture_revoke_after_manifest AFTER UPDATE OF parts_digest ON uploads
      FOR EACH ROW EXECUTE FUNCTION fixture_revoke_after_manifest()`)
    assert.equal((await finish()).statusCode, 404)
    assert.equal(f.storage.completeCalls, 0)
    assert.ok((await f.pool.query('SELECT parts_digest FROM uploads WHERE id=$1', [id])).rows[0].parts_digest)
    for (const res of [await sign(), await events(), await f.app.inject({ url: `${root}/status`, headers }), await f.app.inject({ method: 'DELETE', url: root, headers })]) {
      assert.equal(res.statusCode, 404)
    }
    assert.equal(f.storage.listCalls, 1)
    assert.equal(f.storage.abortCalls, 0)
  } finally { await f.close() }
})

dbTest('upload-only completion returns a receipt without file metadata and checks the current node on replay', async () => {
  const f = await fixture()
  try {
    const parent = await f.addFolder(other.id)
    const sibling = await f.addFolder(other.id)
    await rule(f, parent, 'files.upload')
    const headers = as('owner')
    const init = await f.app.inject({ method: 'POST', url: '/api/uploads', headers, payload: input(parent) })
    assert.equal(init.statusCode, 200, init.body)
    const root = `/api/uploads/${init.json().id}`
    const finish = () => f.app.inject({ method: 'POST', url: `${root}/complete`, headers, payload: { parts: [part] } })
    const status = () => f.app.inject({ url: `${root}/status`, headers })
    ;[...f.storage.pending.values()][0].parts = [part]
    const result = await finish()
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json(), { item: null })
    assert.deepEqual((await status()).json(), { status: 'COMPLETED', item: null })
    await rule(f, parent, 'files.list')
    const visible = (await status()).json().item
    assert.equal(visible.ownerId, other.id)
    await f.pool.query('UPDATE nodes SET parent_id=$2 WHERE id=$1', [visible.id, sibling])
    assert.deepEqual((await finish()).json(), { item: null })
    assert.deepEqual((await status()).json(), { status: 'COMPLETED', item: null })
    await rule(f, visible.id, 'files.list')
    for (const response of [await status(),await finish()]) {
      assert.equal(response.statusCode,200,response.body)
      assert.equal(response.json().item.id,visible.id)
      assert.equal(response.json().item.parentId,null,'a visible file does not disclose its unreadable current parent')
    }
    assert.equal(f.storage.completeCalls, 1)
  } finally { await f.close() }
})

dbTest('scoped trash.archive respects a descendant deny atomically and policy contention returns 409', async () => {
  const f = await fixture()
  try {
    const parent = await f.addFolder(other.id, null, true)
    const child = await f.addFile(other.id, parent, true)
    await f.pool.query('UPDATE nodes SET trash_batch=(SELECT trash_batch FROM nodes WHERE id=$1) WHERE id=$2', [parent, child.id])
    await rule(f, parent, 'trash.archive')
    await rule(f, child.id, 'trash.archive', 'DENY')
    const archive = () => f.app.inject({ method: 'POST', url: `/api/trash/${parent}/archive`, headers: as('owner') })
    assert.equal((await archive()).statusCode, 404)
    assert.equal((await f.pool.query('SELECT id FROM nodes WHERE archived_at IS NOT NULL')).rowCount, 0)
    const { guardPermissions } = await import('../src/permissions')
    const lock = await f.pool.connect()
    try {
      await lock.query('BEGIN')
      await guardPermissions(lock, owner, true)
      assert.equal((await archive()).statusCode, 409)
      assert.equal((await f.app.inject({ method: 'POST', url: '/api/uploads', headers: as('owner'), payload: input(null) })).statusCode, 409)
    } finally {
      await lock.query('ROLLBACK')
      lock.release()
    }
    await rule(f, child.id, 'trash.archive')
    assert.equal((await archive()).statusCode, 200)
    assert.equal((await f.pool.query('SELECT id FROM nodes WHERE archived_at IS NOT NULL')).rowCount, 2)
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})
