import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { createApp } from '../src/app'
import { MemoryStorage, PART } from './storage-fixtures'

const databaseUrl = process.env.TEST_DATABASE_URL
const dbTest = databaseUrl ? test : test.skip

dbTest('real initialization migrations support authenticated API, 10000-part digest, and media-preserving archive', async () => {
  const host = new URL(databaseUrl!).hostname
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) throw new Error('test database must be local')
  const schema = `actual_migration_${randomBytes(8).toString('hex')}`
  const root = new Pool({ connectionString: databaseUrl })
  await root.query(`CREATE SCHEMA "${schema}"`)
  const database = new URL(databaseUrl!)
  database.searchParams.set('options', `-c search_path=${schema}`)
  const names = ['DATABASE_URL', 'ADMIN_INITIAL_PASSWORD', 'DEMO_INITIAL_PASSWORD', 'PUBLIC_ORIGIN', 'COOKIE_SECURE', 'MAX_UPLOAD_BYTES'] as const
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]))
  const fixturePassword = randomBytes(24).toString('base64url')
  process.env.DATABASE_URL = database.toString()
  process.env.ADMIN_INITIAL_PASSWORD = fixturePassword
  process.env.DEMO_INITIAL_PASSWORD = fixturePassword
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  process.env.MAX_UPLOAD_BYTES = String(PART * 10000)
  let pool: Pool | undefined
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    const initialized = await import('../src/db')
    pool = initialized.pool
    await initialized.initializeDatabase()
    const migrations = await pool.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')
    assert.ok(migrations.rows.some(row => row.version === '001'))
    assert.ok(migrations.rows.some(row => row.version === '002'))
    assert.ok(migrations.rows.some(row => row.version === '003'))
    // Running initialization a second time must preserve the same migration state.
    await initialized.initializeDatabase()
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM schema_migrations WHERE version=$1', ['002'])).rows[0].n, 1)
    const storage = new MemoryStorage()
    app = await createApp({ db: pool, storage, serveStatic: false, maxUploadBytes: PART * 10000 })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: fixturePassword } })
    assert.equal(login.statusCode, 200)
    const auth = { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
    const folder = await app.inject({ method: 'POST', url: '/api/folders', headers: auth, payload: { name: 'Migration integration', parentId: null } })
    assert.equal(folder.statusCode, 200)
    const parentId = folder.json().item.id as string
    async function upload(name: string, count: number, compact: boolean) {
      const sizeBytes = count === 1 ? 100 : count * PART
      const begin = await app!.inject({ method: 'POST', url: '/api/uploads', headers: auth, payload: { filename: name, mimeType: 'image/jpeg', sizeBytes, parentId } })
      assert.equal(begin.statusCode, 200)
      const id = begin.json().id as string
      const pending = [...storage.pending.values()][0]
      pending.parts = Array.from({ length: count }, (_, i) => ({ partNumber: i + 1, eTag: `"test-${i + 1}"`, sizeBytes: count === 1 ? 100 : PART }))
      const payload = compact
        ? { partCount: count, partsDigest: createHash('sha256').update(JSON.stringify(pending.parts.map(p => [p.partNumber, p.eTag.slice(1, -1)]))).digest('hex') }
        : { parts: pending.parts.map(part => ({ partNumber: part.partNumber, eTag: part.eTag })) }
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 256 * 1024)
      const completed = await app!.inject({ method: 'POST', url: `/api/uploads/${id}/complete`, headers: auth, payload })
      assert.equal(completed.statusCode, 200)
      return completed.json().item.id as string
    }
    const first = await upload('small.jpg', 1, false)
    const second = await upload('large.jpg', 10000, true)
    assert.equal((await app.inject({ method: 'GET', url: `/api/files/${first}/access`, headers: auth })).statusCode, 200)
    const share = await app.inject({ method: 'POST', url: `/api/files/${first}/share`, headers: auth })
    assert.equal(share.statusCode, 200)
    const token = new URL(share.json().url).pathname.split('/').pop()
    const trash = await app.inject({ method: 'POST', url: '/api/files/trash', headers: auth, payload: { ids: [parentId] } })
    assert.equal(trash.json().results[0].ok, true)
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 404)
    const objectKeys = [...storage.objects.keys()]
    const remove = () => app!.inject({ method: 'DELETE', url: `/api/trash/${parentId}/permanent`, headers: auth })
    assert.equal((await remove()).statusCode, 200)
    assert.equal((await remove()).statusCode, 200)
    const marked = await pool.query('SELECT count(*)::int AS n FROM nodes WHERE archived_at IS NOT NULL')
    assert.equal(marked.rows[0].n, 3)
    assert.ok(objectKeys.every(key => storage.objects.has(key)))
    const adminRestore = await app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers: auth, payload: { ids: [parentId] } })
    assert.equal(adminRestore.json().results[0].ok, true)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: auth, payload: { ids: [parentId] } })
    assert.equal(restore.json().results[0].ok, true)
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 200)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM nodes WHERE deleted_at IS NULL AND archived_at IS NULL')).rows[0].n, 3)
    assert.ok(objectKeys.every(key => storage.objects.has(key))); assert.equal(storage.deleteCalls, 0)
  } finally {
    await app?.close()
    await pool?.end()
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await root.end()
  }
})
