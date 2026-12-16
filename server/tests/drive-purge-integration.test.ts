import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const auth = { 'x-test-user': 'owner' }

dbTest('logical archive keeps subtree and media while admin restore permits a normal restore', async () => {
  const f = await fixture()
  try {
    const folder = await f.addFolder(), one = await f.addFile(undefined, folder), two = await f.addFile(undefined, folder)
    const ids = [folder,one.id,two.id]
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/files/trash', headers: auth, payload: { ids: [folder] } })).json().results[0].ok, true)
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: { 'x-test-user': 'other' } })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: auth })).statusCode, 200)
    const state = (await f.pool.query('SELECT id,deleted_at,archived_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [ids])).rows
    assert.equal(state.length, 3)
    assert.ok(state.every(row => row.deleted_at && row.archived_at && !row.purge_started_at))
    assert.ok(f.storage.objects.has(one.key) && f.storage.objects.has(two.key))
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/trash/restore', headers: auth, payload: { ids: [folder] } })).json().results[0].ok, false)
    const adminRestore = await f.app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: { 'x-test-user': 'admin' }, payload: { ids: [folder] } })
    assert.equal(adminRestore.json().results[0].ok, true)
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/trash/restore', headers: auth, payload: { ids: [folder] } })).json().results[0].ok, true)
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM nodes WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL AND archived_at IS NULL', [ids])).rows[0].n, 3)
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('simultaneous archive and restore converge without mixed subtree state or media loss', { timeout: 5000 }, async () => {
  const f = await fixture()
  try {
    for (let i = 0; i < 8; i++) {
      const folder = await f.addFolder(), file = await f.addFile(undefined, folder)
      assert.equal((await f.app.inject({ method: 'POST', url: '/api/files/trash', headers: auth, payload: { ids: [folder] } })).json().results[0].ok, true)
      const [archive, restore] = await Promise.all([
        f.app.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers: auth }),
        f.app.inject({ method: 'POST', url: '/api/trash/restore', headers: auth, payload: { ids: [folder] } }),
      ])
      const archiveSucceeded = archive.statusCode === 200
      const restoreSucceeded = restore.statusCode === 200 && restore.json().results[0].ok
      if (archive.statusCode === 409) assert.equal(archive.json().error, '权限配置正在更新，请重试')
      else assert.ok([200,404].includes(archive.statusCode))
      if (restore.statusCode === 409) assert.equal(restore.json().error, '权限配置正在更新，请重试')
      else assert.equal(restore.statusCode, 200)
      assert.notEqual(archiveSucceeded, restoreSucceeded)
      const rows = (await f.pool.query('SELECT deleted_at,archived_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder,file.id]])).rows
      assert.equal(rows.length, 2)
      assert.ok(rows.every(row => archiveSucceeded ? row.deleted_at && row.archived_at : !row.deleted_at && !row.archived_at))
      assert.ok(f.storage.objects.has(file.key))
    }
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})

dbTest('upload-completion Node response includes the purge-pending and archive flags', async () => {
  const f = await fixture()
  try {
    const start = await f.app.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: 'sample.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: null } })
    assert.equal(start.statusCode, 200)
    const upload = [...f.storage.pending.values()][0]
    upload.parts = [{ partNumber: 1, eTag: 'fixture-etag', sizeBytes: 100 }]
    const finish = await f.app.inject({ method: 'POST', url: `/api/uploads/${start.json().id}/complete`, headers: auth, payload: { parts: [{ partNumber: 1, eTag: 'fixture-etag' }] } })
    assert.equal(finish.statusCode, 200)
    assert.equal(finish.json().item.purgePending, false)
    assert.equal(finish.json().item.archivedAt, null)
    assert.equal(f.storage.deleteCalls, 0)
  } finally { await f.close() }
})
