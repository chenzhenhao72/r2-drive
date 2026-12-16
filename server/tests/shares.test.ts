import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, other } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
async function migrate(f: Awaited<ReturnType<typeof fixture>>) {
  if (!(await f.pool.query("SELECT to_regclass('roles') AS roles")).rows[0].roles) {
    await f.pool.query(await readFile(join(__dirname, '../migrations/003_accounts_retention.sql'), 'utf8'))
  }
}
const auth = { 'x-test-user': 'owner' }

dbTest('private access and shares enforce ownership, persist until revoked, and stop signing after trash', async () => {
  const f = await fixture()
  try {
    await migrate(f)
    const file = await f.addFile()
    const foreign = { 'x-test-user': 'other' }
    assert.ok((await f.app.inject({ method: 'GET', url: `/api/files/${file.id}/access`, headers: foreign })).statusCode >= 400)
    const access = await f.app.inject({ method: 'GET', url: `/api/files/${file.id}/access`, headers: auth })
    assert.equal(access.statusCode, 200)
    assert.equal(access.json().thumbnailUrl, null)
    assert.equal(typeof access.json().expiresAt, 'string')
    assert.ok(!access.body.includes(file.key))
    assert.ok((await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/share`, headers: foreign })).statusCode >= 400)
    const first = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/share`, headers: auth })
    const again = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/share`, headers: auth })
    assert.equal(first.statusCode, 200); assert.equal(again.statusCode, 200)
    assert.ok(first.json().url === again.json().url)
    const token = new URL(first.json().url).pathname.split('/').pop()
    const publicInfo = await f.app.inject({ method: 'GET', url: `/api/public/shares/${token}` })
    assert.equal(publicInfo.statusCode, 200)
    assert.equal(publicInfo.json().sizeBytes, 100)
    assert.ok(!publicInfo.body.includes(file.key))
    assert.equal((await f.app.inject({ method: 'GET', url: `/s/${token}/file` })).statusCode, 302)
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/files/${file.id}/share`, headers: auth })).statusCode, 200)
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 404)
    assert.equal((await f.app.inject({ method: 'GET', url: `/s/${token}/download` })).statusCode, 404)
    const fresh = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/share`, headers: auth })
    const freshToken = new URL(fresh.json().url).pathname.split('/').pop()
    assert.ok(freshToken !== token)
    await f.pool.query('UPDATE nodes SET deleted_at=now() WHERE id=$1', [file.id])
    assert.equal((await f.app.inject({ method: 'GET', url: `/api/public/shares/${freshToken}` })).statusCode, 404)
  } finally { await f.close() }
})

dbTest('administrator may access another owner file without changing ownership', async () => {
  const f = await fixture()
  try {
    await migrate(f)
    const file = await f.addFile(other.id)
    const result = await f.app.inject({ method: 'GET', url: `/api/files/${file.id}/access`, headers: { 'x-test-user': 'admin' } })
    assert.equal(result.statusCode, 200)
    assert.equal((await f.pool.query('SELECT owner_id FROM nodes WHERE id=$1', [file.id])).rows[0].owner_id, other.id)
  } finally { await f.close() }
})
