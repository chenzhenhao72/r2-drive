import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'

const databaseUrl = process.env.TEST_DATABASE_URL
const migration = join(__dirname, '../migrations/003_accounts_retention.sql')

test('003 preserves legacy users and shares and enforces role/status consistency', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  assert.equal(existsSync(migration), true, 'version 003 migration must exist')
  const schema = `auth_schema_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  try {
    for (const file of ['001_initial.sql','002_purge_state.sql']) await pool.query(await readFile(join(__dirname, '../migrations', file), 'utf8'))
    const admin = randomUUID(), user = randomUUID(), node = randomUUID(), share = randomUUID()
    const hash = randomBytes(48).toString('base64url'), token = randomBytes(32).toString('base64url')
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES ($1,'legacy-admin',$3,'ADMIN'),($2,'legacy-user',$3,'USER')", [admin,user,hash])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,object_key) VALUES($1,$2,'file','legacy.jpg',$3)", [node,user,randomUUID()])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [share,node,token])
    await pool.query(await readFile(migration, 'utf8'))
    const roles = await pool.query<{ id: string; system_key: string|null }>('SELECT id,system_key FROM roles ORDER BY system_key')
    const adminRole = roles.rows.find(r => r.system_key === 'ADMIN')?.id
    const userRole = roles.rows.find(r => r.system_key === 'USER')?.id
    assert.ok(adminRole && userRole && adminRole !== userRole)
    const records = await pool.query('SELECT id,role,role_id,status,password_hash FROM users WHERE id=ANY($1::uuid[])', [[admin,user]])
    assert.equal(records.rows.length, 2)
    assert.ok(records.rows.every(r => r.status === 'ACTIVE' && r.password_hash === hash))
    assert.equal(records.rows.find(r => r.id === admin).role_id, adminRole)
    assert.equal(records.rows.find(r => r.id === user).role_id, userRole)
    const preserved = await pool.query('SELECT id,node_id,token,share_expires_at,revoked_at,revoked_reason FROM shares WHERE id=$1', [share])
    assert.equal(preserved.rows[0].node_id, node)
    assert.ok(preserved.rows[0].token === token)
    assert.equal(preserved.rows[0].share_expires_at, null)
    assert.equal(preserved.rows[0].revoked_at, null)
    assert.equal(preserved.rows[0].revoked_reason, null)
    const archived = await pool.query('SELECT archived_at,archive_batch,archive_reason FROM nodes WHERE id=$1', [node])
    assert.deepEqual(archived.rows[0], { archived_at: null, archive_batch: null, archive_reason: null })
    assert.ok((await pool.query("SELECT to_regclass('app_settings') AS table_name")).rows[0].table_name)
    const custom = randomUUID()
    await pool.query('INSERT INTO roles(id,name,description,system_key) VALUES($1,$2,$3,NULL)', [custom, 'custom-role', ''])
    await assert.rejects(pool.query("UPDATE users SET role_id=$1,role='ADMIN' WHERE id=$2", [custom,user]), (e: { code?: string }) => e.code === '23503' || e.code === '23514')
    await assert.rejects(pool.query("UPDATE users SET status='UNKNOWN' WHERE id=$1", [user]), (e: { code?: string }) => e.code === '23514')
    const legacyUser = randomUUID()
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'legacy-insert',$2,'USER')", [legacyUser,hash])
    assert.equal((await pool.query('SELECT role_id FROM users WHERE id=$1', [legacyUser])).rows[0].role_id, userRole)
  } finally {
    await pool.end()
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
  }
})
