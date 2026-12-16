import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { fixtureMigrations } from './drive-migrations'

const databaseUrl = process.env.TEST_DATABASE_URL
test('versioned initialization runs each migration once and never resets existing passwords', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  const schema = `db_test_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  const url = new URL(databaseUrl!)
  url.searchParams.set('options', `-c search_path=${schema}`)
  process.env.DATABASE_URL = url.toString()
  const firstAdmin = randomBytes(24).toString('base64url')
  const firstDemo = randomBytes(24).toString('base64url')
  process.env.ADMIN_INITIAL_PASSWORD = firstAdmin
  process.env.DEMO_INITIAL_PASSWORD = firstDemo
  const db = await import('../src/db')
  try {
    assert.equal(db.pool.options.max, 5)
    await Promise.all([db.initializeDatabase(), db.initializeDatabase()])
    const versions = await db.pool.query('SELECT version FROM schema_migrations ORDER BY version')
    const migrationVersions = (await fixtureMigrations()).map(name => name.split('_', 1)[0])
    assert.deepEqual(versions.rows.map(row => row.version), migrationVersions)
    const columns = await db.pool.query(`SELECT table_name,column_name,data_type FROM information_schema.columns
      WHERE table_schema=current_schema() AND ((table_name='nodes' AND column_name IN ('purge_started_at','purge_root_id'))
      OR (table_name='uploads' AND column_name='parts_digest')) ORDER BY table_name,column_name`)
    assert.deepEqual(columns.rows, [
      { table_name: 'nodes', column_name: 'purge_root_id', data_type: 'uuid' },
      { table_name: 'nodes', column_name: 'purge_started_at', data_type: 'timestamp with time zone' },
      { table_name: 'uploads', column_name: 'parts_digest', data_type: 'text' },
    ])
    const original = await db.pool.query<{ username: string; password_hash: string; role: string }>('SELECT username,password_hash,role FROM users ORDER BY username')
    assert.deepEqual(original.rows.map(r => [r.username, r.role]), [['admin', 'ADMIN'], ['demo', 'USER']])
    assert.ok(await argon2.verify(original.rows[0].password_hash, firstAdmin))
    assert.ok(await argon2.verify(original.rows[1].password_hash, firstDemo))
    // A second startup must not replay even idempotent migration SQL.
    await db.pool.query('DROP INDEX nodes_parent_idx')
    process.env.ADMIN_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
    process.env.DEMO_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
    await db.initializeDatabase()
    const index = await db.pool.query("SELECT to_regclass('nodes_parent_idx') AS name")
    assert.equal(index.rows[0].name, null)
    const unchanged = await db.pool.query<{ password_hash: string }>('SELECT password_hash FROM users ORDER BY username')
    assert.ok(unchanged.rows.every((r, i) => r.password_hash === original.rows[i].password_hash))
    // Existing users do not need seed credentials on subsequent starts.
    delete process.env.ADMIN_INITIAL_PASSWORD
    delete process.env.DEMO_INITIAL_PASSWORD
    await db.initializeDatabase()
    await db.pool.query("DELETE FROM users WHERE username='demo'")
    await db.initializeDatabase()
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM users WHERE username='demo'")).rows[0].n, 0)
    const admin = await db.pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE username='admin'")
    assert.ok(admin.rows[0].password_hash === original.rows[0].password_hash)
    await db.pool.query("UPDATE users SET username='renamed-admin' WHERE username='admin'")
    await db.initializeDatabase()
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM users WHERE username='admin'")).rows[0].n, 0)
  } finally {
    await db.pool.end()
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
    delete process.env.DATABASE_URL
    delete process.env.ADMIN_INITIAL_PASSWORD
    delete process.env.DEMO_INITIAL_PASSWORD
  }
})
