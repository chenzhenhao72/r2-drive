import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
async function migrate(f: Awaited<ReturnType<typeof fixture>>) {
  if (!(await f.pool.query("SELECT to_regclass('roles') AS roles")).rows[0].roles) {
    await f.pool.query(await readFile(join(__dirname, '../migrations/003_accounts_retention.sql'), 'utf8'))
  }
}

dbTest('share and access row-lock contention fails fast without starving another user', { timeout: 5000 }, async () => {
  const f = await fixture()
  const client = await f.pool.connect()
  try {
    await migrate(f)
    const file = await f.addFile()
    const share = await f.app.inject({ method: 'POST', url: `/api/files/${file.id}/share`, headers: { 'x-test-user': 'owner' } })
    assert.equal(share.statusCode, 200)
    const token = new URL(share.json().url).pathname.split('/').pop()
    await client.query('BEGIN')
    await client.query('SELECT id FROM nodes WHERE id=$1 FOR UPDATE', [file.id])
    const requests = Array.from({ length: 8 }, (_, i) => Promise.resolve(i % 2
      ? f.app.inject({ method: 'GET', url: `/api/files/${file.id}/access`, headers: { 'x-test-user': 'owner' } })
      : f.app.inject({ method: 'GET', url: `/api/public/shares/${token}` })))
    const other = Promise.resolve(f.app.inject({ method: 'GET', url: '/api/files', headers: { 'x-test-user': 'other' } }))
    const outcome = await Promise.race([
      Promise.all([other, Promise.all(requests)]).then(([response, conflicts]) => ({ response, conflicts })),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 900)),
    ])
    await client.query('ROLLBACK')
    await Promise.allSettled([other, ...requests])
    assert.ok(outcome, 'row contention exhausted the pool')
    assert.equal(outcome.response.statusCode, 200)
    assert.ok(outcome.conflicts.every(response => response.statusCode === 409))
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
    await f.close()
  }
})
