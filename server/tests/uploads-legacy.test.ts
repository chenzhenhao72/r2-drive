import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cleanupExpiredUploads } from '../src/uploads'
import { fixture, SMALL } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const auth = { 'x-test-user': 'owner' }
async function start(f: Awaited<ReturnType<typeof fixture>>) {
  const res = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: 'legacy.jpg', mimeType: 'image/jpeg', sizeBytes: SMALL, parentId: null } })
  assert.equal(res.statusCode, 200)
  return res.json().id as string
}

async function legacyObject(f: Awaited<ReturnType<typeof fixture>>, contentType = 'image/jpeg', sizeBytes = SMALL) {
  const id = await start(f)
  const [remoteId, pending] = [...f.storage.pending.entries()][0]
  f.storage.pending.delete(remoteId)
  f.storage.objects.set(pending.key, { sizeBytes, contentType })
  return { id, key: pending.key }
}

dbTest('legacy NoSuchUpload with matching owned HEAD recovers exactly one node idempotently', async () => {
  const f = await fixture()
  try {
    const { id } = await legacyObject(f)
    const payload = { parts: [{ partNumber: 1, eTag: '"legacy"' }] }
    const finish = (headers = auth) => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers, payload })
    assert.ok((await finish({ 'x-test-user': 'other' })).statusCode >= 400)
    const one = await finish()
    assert.equal(one.statusCode, 200)
    const two = await finish()
    assert.equal(two.statusCode, 200)
    assert.equal(one.json().item.id, two.json().item.id)
    assert.equal(f.storage.completeCalls, 0)
    assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM nodes WHERE kind='file'")).rows[0].n, 1)
  } finally { await f.close() }
})

dbTest('legacy compact completion accepts matching HEAD without claiming ListParts was available', async () => {
  const f = await fixture()
  try {
    const { id } = await legacyObject(f)
    const partsDigest = createHash('sha256').update(JSON.stringify([[1, 'legacy']])).digest('hex')
    const finish = () => f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { partCount: 1, partsDigest } })
    const one = await finish()
    assert.equal(one.statusCode, 200)
    assert.equal((await finish()).json().item.id, one.json().item.id)
    assert.equal(f.storage.completeCalls, 0)
  } finally { await f.close() }
})

dbTest('legacy recovery rejects missing, wrong-size, wrong-type and unowned objects', async () => {
  const f = await fixture()
  try {
    for (const scenario of ['missing', 'size', 'mime', 'foreign-key']) {
      const { id, key } = await legacyObject(f, scenario === 'mime' ? 'image/png' : 'image/jpeg', scenario === 'size' ? SMALL + 1 : SMALL)
      if (scenario === 'missing') f.storage.objects.delete(key)
      if (scenario === 'foreign-key') {
        await f.pool.query('UPDATE uploads SET object_key=$2 WHERE id=$1', [id, 'unrelated-project/fixture'])
        f.storage.objects.set('unrelated-project/fixture', { sizeBytes: SMALL, contentType: 'image/jpeg' })
      }
      const result = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { parts: [{ partNumber: 1, eTag: '"legacy"' }] } })
      assert.ok(result.statusCode >= 400)
      assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [id])).rows[0].status, 'ACTIVE')
    }
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes')).rows[0].n, 0)
  } finally { await f.close() }
})

dbTest('legacy recovery only falls back on NoSuchUpload, not transient ListParts errors', async () => {
  const f = await fixture()
  try {
    const { id } = await legacyObject(f)
    f.storage.failListError = Object.assign(new Error('fixture transient'), { name: 'TimeoutError' })
    const result = await f.app.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload: { parts: [{ partNumber: 1, eTag: '"legacy"' }] } })
    assert.ok(result.statusCode >= 400)
    assert.equal(f.storage.headCalls, 0)
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes')).rows[0].n, 0)
  } finally { await f.close() }
})

dbTest('stale cleanup preserves any already-completed object and retries on HEAD failure', async () => {
  const f = await fixture()
  try {
    const legacy = await legacyObject(f)
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [legacy.id])
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [legacy.id])).rows[0].status, 'ACTIVE')
    assert.equal(f.storage.objects.has(legacy.key), true)
    const another = await start(f)
    await f.pool.query("UPDATE uploads SET updated_at=now()-interval '2 days' WHERE id=$1", [another])
    f.storage.failHeadError = Object.assign(new Error('fixture transient'), { name: 'TimeoutError' })
    const abortedBefore = f.storage.abortCalls
    await cleanupExpiredUploads(f.pool, f.storage as never)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1', [another])).rows[0].status, 'ACTIVE')
    assert.equal(f.storage.abortCalls, abortedBefore)
  } finally { await f.close() }
})
