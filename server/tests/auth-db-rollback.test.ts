import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'

const databaseUrl = process.env.TEST_DATABASE_URL
test('a failed migration and seed transaction rolls back its version and partial schema', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  const schema = `rollback_test_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  // A deliberately incompatible existing table makes the first seed fail.
  await owner.query(`CREATE TABLE "${schema}".users (id uuid PRIMARY KEY)`)
  const url = new URL(databaseUrl!)
  url.searchParams.set('options', `-c search_path=${schema}`)
  process.env.DATABASE_URL = url.toString()
  process.env.ADMIN_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
  process.env.DEMO_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
  const db = await import('../src/db')
  try {
    await assert.rejects(db.initializeDatabase())
    const state = await db.pool.query("SELECT to_regclass('schema_migrations') AS version_table, to_regclass('nodes') AS nodes_table, to_regclass('users') AS original_table")
    assert.equal(state.rows[0].version_table, null)
    assert.equal(state.rows[0].nodes_table, null)
    assert.ok(state.rows[0].original_table)
  } finally {
    await db.pool.end()
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
    delete process.env.DATABASE_URL
    delete process.env.ADMIN_INITIAL_PASSWORD
    delete process.env.DEMO_INITIAL_PASSWORD
  }
})
