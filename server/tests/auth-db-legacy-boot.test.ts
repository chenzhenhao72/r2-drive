import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import * as argon2 from 'argon2'

const databaseUrl = process.env.TEST_DATABASE_URL

test('001/002 upgrade records initialization and never resurrects absent or renamed seed accounts', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  const schema = `legacy_boot_${randomBytes(8).toString('hex')}`
  const host = new Pool({ connectionString: databaseUrl })
  await host.query(`CREATE SCHEMA "${schema}"`)
  const url = new URL(databaseUrl!)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const legacy = new Pool({ connectionString: url.toString() })
  const id = randomUUID(), password = randomBytes(24).toString('base64url')
  let db: typeof import('../src/db') | undefined
  try {
    for (const file of ['001_initial.sql','002_purge_state.sql']) await legacy.query(await readFile(join(__dirname, '../migrations', file), 'utf8'))
    await legacy.query('CREATE TABLE schema_migrations(version text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())')
    await legacy.query("INSERT INTO schema_migrations(version) VALUES('001'),('002')")
    const hash = await argon2.hash(password)
    await legacy.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'admin',$2,'ADMIN')", [id,hash])
    await legacy.end()
    process.env.DATABASE_URL = url.toString()
    process.env.ADMIN_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
    process.env.DEMO_INITIAL_PASSWORD = randomBytes(24).toString('base64url')
    db = await import('../src/db')
    await db.initializeDatabase()
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM users WHERE username='demo'")).rows[0].n, 0)
    const before = (await db.pool.query('SELECT id,password_hash,status FROM users WHERE id=$1', [id])).rows[0]
    assert.ok(before.id === id && before.password_hash === hash && before.status === 'ACTIVE')
    assert.equal((await db.pool.query("SELECT value FROM app_settings WHERE key='initial_users_seeded'")).rows[0].value, 'true')
    await db.pool.query("UPDATE users SET username='renamed-builtin-admin' WHERE id=$1", [id])
    await db.initializeDatabase()
    assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM users WHERE username IN ('admin','demo')")).rows[0].n, 0)
  } finally {
    if (db) await db.pool.end()
    else await legacy.end().catch(() => {})
    await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await host.end()
    delete process.env.DATABASE_URL
    delete process.env.ADMIN_INITIAL_PASSWORD
    delete process.env.DEMO_INITIAL_PASSWORD
  }
})
