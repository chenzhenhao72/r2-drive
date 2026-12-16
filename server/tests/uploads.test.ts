import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, owner, other, PART, SMALL } from './storage-fixtures'
import { cleanupExpiredUploads } from '../src/uploads'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const auth = { 'x-test-user': 'owner' }

async function start(f: Awaited<ReturnType<typeof fixture>>, body: object = {}) {
  return f.app.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: SMALL, parentId: null, ...body } })
}

dbTest('all sizes use multipart; reject foreign parents, unsupported media and out-of-range parts', async () => {
  const f = await fixture()
  try {
    const foreign = await f.addFolder(other.id)
    for (const body of [{ parentId: foreign }, { filename: 'bad.svg', mimeType: 'image/svg+xml' }, { filename: 'bad.jpg', mimeType: 'text/html' }, { sizeBytes: 20 * 1024 ** 3 + 1 }, { sizeBytes: 0 }]) {
      assert.ok((await start(f, body)).statusCode >= 400)
    }
    const response = await start(f)
    assert.equal(response.statusCode, 200)
    const { id, partSize, partCount } = response.json()
    assert.equal(partSize, PART); assert.equal(partCount, 1)
    assert.equal(f.storage.pending.size, 1)
    assert.ok((await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: { 'x-test-user': 'other' }, payload: { partNumbers: [1] } })).statusCode >= 400)
    for (const partNumbers of [[0], [2], [1, 1], [], [1.2]]) {
      assert.ok((await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: auth, payload: { partNumbers } })).statusCode >= 400)
    }
    const good = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: auth, payload: { partNumbers: [1] } })
    assert.equal(good.statusCode, 200)
    assert.equal(good.json().parts.length, 1)
  } finally { await f.close() }
})

dbTest('completion checks authoritative part sizes and ETags, survives retry and creates one node', async () => {
  const f = await fixture()
  try {
    const response = await start(f, { sizeBytes: PART + 9 })
    const id = response.json().id
    const [uploadId, record] = [...f.storage.pending.entries()][0]
    record.parts = [{ partNumber: 1, eTag: '"etag-a"', sizeBytes: PART - 1 }, { partNumber: 2, eTag: '"etag-b"', sizeBytes: 9 }]
    const payload = { parts: [{ partNumber: 1, eTag: '"etag-a"' }, { partNumber: 2, eTag: '"etag-b"' }] }
    const complete = () => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload })
    assert.ok((await complete()).statusCode >= 400)
    assert.equal(f.storage.completeCalls, 0)
    record.parts[0].sizeBytes = PART
    record.parts[1].eTag = '"changed"'
    assert.ok((await complete()).statusCode >= 400)
    record.parts[1].eTag = '"etag-b"'
    const initial = await Promise.all([complete(), complete()])
    const one = initial[0].statusCode === 409 ? await complete() : initial[0]
    const two = initial[1].statusCode === 409 ? await complete() : initial[1]
    assert.equal(one.statusCode, 200); assert.equal(two.statusCode, 200)
    assert.equal(one.json().item.id, two.json().item.id)
    assert.equal(f.storage.completeCalls, 1)
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM nodes WHERE kind='file'")).rows[0].n, 1)
    assert.equal(f.storage.pending.has(uploadId), false)
    assert.ok((await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: { 'x-test-user': 'other' }, payload })).statusCode >= 400)
  } finally { await f.close() }
})

dbTest('HEAD mismatch never inserts a file and the completed object can be retried', async () => {
  const f = await fixture()
  try {
    const id = (await start(f)).json().id
    const record = [...f.storage.pending.values()][0]
    record.parts = [{ partNumber: 1, eTag: '"one"', sizeBytes: SMALL }]
    const payload = { parts: [{ partNumber: 1, eTag: '"one"' }] }
    f.storage.headOverride = { sizeBytes: SMALL + 1, contentType: 'image/jpeg' }
    assert.ok((await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload })).statusCode >= 400)
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes')).rows[0].n, 0)
    f.storage.headOverride = null
    const retry = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload })
    assert.equal(retry.statusCode, 200)
    assert.equal(f.storage.completeCalls, 1)
  } finally { await f.close() }
})

dbTest('cancel and stale cleanup retain retryable records if remote abort fails', async () => {
  const f = await fixture()
  try {
    const id = (await start(f)).json().id
    assert.ok((await f.app.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: { 'x-test-user': 'other' } })).statusCode >= 400)
    f.storage.failAbort = true
    assert.ok((await f.app.inject({ method: 'DELETE', url: `/api/uploads/${id}`, headers: auth })).statusCode >= 400)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ACTIVE')
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [id])
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ACTIVE')
    f.storage.failAbort = false
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ABORTED')
    assert.ok((await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: auth, payload: { partNumbers: [1] } })).statusCode >= 400)
  } finally { await f.close() }
})

dbTest('part signing refreshes activity and rejects a parent that entered trash', async () => {
  const f = await fixture()
  try {
    const parent = await f.addFolder()
    const id = (await start(f, { parentId: parent })).json().id
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [id])
    const sign = () => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/parts`, headers: auth, payload: { partNumbers: [1] } })
    assert.equal((await sign()).statusCode, 200)
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ACTIVE')
    await f.pool.query('UPDATE nodes SET deleted_at=now() WHERE id=$1', [parent])
    assert.ok((await sign()).statusCode >= 400)
  } finally { await f.close() }
})

dbTest('concurrent uploads in the same folder receive distinct extension-preserving names', async () => {
  const f = await fixture()
  try {
    const first = (await start(f)).json().id
    const second = (await start(f)).json().id
    for (const entry of f.storage.pending.values()) entry.parts = [{ partNumber: 1, eTag: '"ok"', sizeBytes: SMALL }]
    const finish = (id: string) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { parts: [{ partNumber: 1, eTag: '"ok"' }] } })
    const results = await Promise.all([finish(first), finish(second)])
    if (results[0].statusCode === 409) results[0] = await finish(first)
    if (results[1].statusCode === 409) results[1] = await finish(second)
    assert.ok(results.every(result => result.statusCode === 200))
    const names = (await f.pool.query("SELECT name FROM nodes WHERE kind='file' ORDER BY name")).rows.map(row => row.name).sort()
    assert.deepEqual(names, ['photo (1).jpg', 'photo.jpg'])
  } finally { await f.close() }
})

dbTest('a lost multipart-create response remains tracked and is cleaned up by key', async () => {
  const f = await fixture()
  try {
    f.storage.failCreateAfterRegister = true
    assert.equal((await start(f)).statusCode, 502)
    assert.equal(f.storage.pending.size, 1)
    const row = (await f.pool.query('SELECT id,status FROM uploads')).rows[0]
    assert.equal(row.status, 'INITIALIZING')
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [row.id])
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal(f.storage.pending.size, 0)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [row.id])).rows[0].status, 'ABORTED')
  } finally { await f.close() }
})

dbTest('configured upload limit is enforced at the boundary', async () => {
  const previous = process.env.MAX_UPLOAD_BYTES
  process.env.MAX_UPLOAD_BYTES = '101'
  const f = await fixture()
  try {
    assert.equal((await start(f, { sizeBytes: 101 })).statusCode, 200)
    assert.equal((await start(f, { sizeBytes: 102 })).statusCode, 400)
  } finally {
    await f.close()
    if (previous === undefined) delete process.env.MAX_UPLOAD_BYTES
    else process.env.MAX_UPLOAD_BYTES = previous
  }
})

test('canonical digest hashes ordered JSON pairs with one matching ETag quote pair removed', async () => {
  const { canonicalPartsDigest } = await import('../src/uploads')
  assert.equal(canonicalPartsDigest([{ partNumber: 1, eTag: '"abc"' }, { partNumber: 2, eTag: 'def' }]), 'c6be8b2cbc06896a50bd7bb28580c48a06d6d5f92d797a07d4a33eae9add0f1c')
})

dbTest('compact digest completes 10000 parts without exceeding the request size limit', async () => {
  const previous = process.env.MAX_UPLOAD_BYTES
  process.env.MAX_UPLOAD_BYTES = String(PART * 10000)
  const f = await fixture()
  try {
    const created = await start(f, { sizeBytes: PART * 10000 })
    assert.equal(created.statusCode, 200)
    assert.equal(created.json().partCount, 10000)
    const id = created.json().id
    const upload = [...f.storage.pending.values()][0]
    upload.parts = Array.from({ length: 10000 }, (_, i) => ({ partNumber: i + 1, eTag: `"fixture-${i + 1}"`, sizeBytes: PART }))
    const { createHash } = await import('node:crypto')
    const digest = createHash('sha256').update(JSON.stringify(upload.parts.map(part => [part.partNumber, part.eTag.slice(1, -1)]))).digest('hex')
    const payload = { partCount: 10000, partsDigest: digest }
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 240 * 1024)
    const invalid = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount: 10000, partsDigest: '0'.repeat(64) } })
    assert.ok(invalid.statusCode >= 400)
    assert.equal(f.storage.completeCalls, 0)
    const finish = () => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload })
    const result = await finish()
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().item.sizeBytes, PART * 10000)
    assert.equal((await finish()).json().item.id, result.json().item.id)
    const wrongRetry = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount: 10000, partsDigest: '0'.repeat(64) } })
    assert.ok(wrongRetry.statusCode >= 400)
    assert.equal(f.storage.completeCalls, 1)
  } finally {
    await f.close()
    if (previous === undefined) delete process.env.MAX_UPLOAD_BYTES
    else process.env.MAX_UPLOAD_BYTES = previous
  }
})

dbTest('compact completion rejects authoritative gaps, incorrect sizes, and bad digests', async () => {
  const f = await fixture()
  try {
    const id = (await start(f, { sizeBytes: PART + 9 })).json().id
    const upload = [...f.storage.pending.values()][0]
    upload.parts = [{ partNumber: 1, eTag: '"abc"', sizeBytes: PART }, { partNumber: 2, eTag: '"def"', sizeBytes: 9 }]
    const finish = (partCount: number, partsDigest: string) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount, partsDigest } })
    const digest = 'c6be8b2cbc06896a50bd7bb28580c48a06d6d5f92d797a07d4a33eae9add0f1c'
    assert.ok((await finish(3, digest)).statusCode >= 400)
    assert.ok((await finish(2, 'x'.repeat(64))).statusCode >= 400)
    upload.parts[1].partNumber = 3
    assert.ok((await finish(2, digest)).statusCode >= 400)
    upload.parts[1].partNumber = 2; upload.parts[1].sizeBytes = 8
    assert.ok((await finish(2, digest)).statusCode >= 400)
    upload.parts[1].sizeBytes = 9
    assert.equal(f.storage.completeCalls, 0)
    assert.equal((await finish(2, digest)).statusCode, 200)
  } finally { await f.close() }
})

dbTest('a digest persists before R2 completion and verifies retry after final DB commit failure', async () => {
  const f = await fixture()
  try {
    const id = (await start(f)).json().id
    const upload = [...f.storage.pending.values()][0]
    upload.parts = [{ partNumber: 1, eTag: '"only"', sizeBytes: SMALL }]
    const { createHash } = await import('node:crypto')
    const digest = createHash('sha256').update(JSON.stringify([[1, 'only']])).digest('hex')
    await f.pool.query(`CREATE FUNCTION fail_upload_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture deferred commit failure'; END $$`)
    await f.pool.query(`CREATE CONSTRAINT TRIGGER fail_upload_commit AFTER INSERT ON nodes
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_upload_commit()`)
    const finish = (partsDigest: string) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount: 1, partsDigest } })
    assert.ok((await finish(digest)).statusCode >= 400)
    assert.equal(f.storage.completeCalls, 1)
    assert.equal((await f.pool.query('SELECT parts_digest FROM uploads WHERE id=$1', [id])).rows[0].parts_digest, digest)
    assert.ok((await finish('0'.repeat(64))).statusCode >= 400)
    await f.pool.query('DROP TRIGGER fail_upload_commit ON nodes')
    assert.equal((await finish(digest)).statusCode, 200)
    assert.equal(f.storage.completeCalls, 1)
  } finally { await f.close() }
})

dbTest('a replayed part between digest preparation and completion is revalidated', async () => {
  const f = await fixture()
  try {
    const id = (await start(f)).json().id
    const upload = [...f.storage.pending.values()][0]
    upload.parts = [{ partNumber: 1, eTag: '"only"', sizeBytes: SMALL }]
    const { createHash } = await import('node:crypto')
    const partsDigest = createHash('sha256').update(JSON.stringify([[1, 'only']])).digest('hex')
    f.storage.afterList = (call, pending) => { if (call === 1) pending.parts[0].eTag = '"changed"' }
    const result = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount: 1, partsDigest } })
    assert.ok(result.statusCode >= 400)
    assert.equal(f.storage.listCalls, 2)
    assert.equal(f.storage.completeCalls, 0)
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM nodes WHERE kind='file'")).rows[0].n, 0)
  } finally { await f.close() }
})

dbTest('upload status is owner-only and reconciles the authoritative part and completed item', async () => {
  const f = await fixture()
  try {
    const id = (await start(f)).json().id
    const path = `/api/uploads/${id}/status`
    const status = (suffix = '', headers = auth) => f.app.inject({ url: path + suffix, headers })
    assert.equal((await status('?part=1', { 'x-test-user': 'other' })).statusCode, 404)
    assert.equal((await status('?part=2')).statusCode, 400)
    assert.deepEqual((await status('?part=1')).json(), { status: 'ACTIVE', parts: [] })
    const part = { partNumber: 1, eTag: '"one"', sizeBytes: SMALL }
    ;[...f.storage.pending.values()][0].parts = [part]
    assert.deepEqual((await status('?part=1')).json(), { status: 'ACTIVE', parts: [part] })
    assert.deepEqual((await status('?summary=1')).json(), { status: 'ACTIVE', manifestSaved: false, parts: [] })
    const complete = await f.app.inject({method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { parts:[part] }})
    assert.equal(complete.statusCode, 200)
    assert.equal((await status('?summary=1')).json().item.id, complete.json().item.id)
    assert.equal((await status('', { 'x-test-user': 'other' })).statusCode, 404)
  } finally { await f.close() }
})
