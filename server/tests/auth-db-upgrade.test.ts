import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { fixtureMigrations } from './drive-migrations'

const databaseUrl = process.env.TEST_DATABASE_URL

test('initializeDatabase upgrades the deployed 001 schema to the latest version without changing identities, shares, hashes or media', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  assert.ok(['localhost','127.0.0.1','::1','[::1]'].includes(new URL(databaseUrl!).hostname), 'test database must be local')
  const schema = `upgrade_test_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  const url = new URL(databaseUrl!)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const previous = new Pool({ connectionString: url.toString() })
  const password = randomBytes(24).toString('base64url'), demoPassword = randomBytes(24).toString('base64url')
  const admin = randomUUID(), demo = randomUUID(), folder = randomUUID(), batch = randomUUID(), shareId = randomUUID()
  const token = randomBytes(32).toString('base64url')
  const fileIds = [randomUUID(), randomUUID()], uploadIds = [randomUUID(), randomUUID()]
  const keys = uploadIds.map(id => `self-storage/v1/objects/${admin}/${id}/${randomUUID()}`)
  const envNames = ['DATABASE_URL','PUBLIC_ORIGIN','COOKIE_SECURE','ADMIN_INITIAL_PASSWORD','DEMO_INITIAL_PASSWORD'] as const
  const saved = Object.fromEntries(envNames.map(name => [name,process.env[name]]))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  let db: typeof import('../src/db') | undefined
  try {
    await previous.query(await readFile(join(__dirname, '../migrations/001_initial.sql'), 'utf8'))
    await previous.query('CREATE TABLE schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    await previous.query("INSERT INTO schema_migrations(version) VALUES ('001')")
    const adminHash = await argon2.hash(password), demoHash = await argon2.hash(demoPassword)
    await previous.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'admin',$2,'ADMIN'),($3,'demo',$4,'USER')", [admin,adminHash,demo,demoHash])
    await previous.query("INSERT INTO nodes(id,owner_id,kind,name,deleted_at,trash_batch) VALUES($1,$2,'folder','old-folder',now(),$3)", [folder,admin,batch])
    for (let i = 0; i < 2; i++) {
      await previous.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch,original_parent_id) VALUES($1,$2,$3,'file',$4,'image/jpeg',100,$5,now(),$6,$3)", [fileIds[i],admin,folder,`old-${i}.jpg`,keys[i],batch])
      await previous.query("INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id) VALUES($1,$2,$3,$4,'image/jpeg',100,$5,'','COMPLETED',$6)", [uploadIds[i],admin,folder,`old-${i}.jpg`,keys[i],fileIds[i]])
    }
    await previous.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [shareId,fileIds[0],token])
    await previous.end()
    process.env.DATABASE_URL = url.toString(); process.env.PUBLIC_ORIGIN = 'http://localhost:3000'; process.env.COOKIE_SECURE = 'false'
    delete process.env.ADMIN_INITIAL_PASSWORD; delete process.env.DEMO_INITIAL_PASSWORD
    db = await import('../src/db')
    await db.initializeDatabase()
    await db.initializeDatabase()
    assert.deepEqual((await db.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row => row.version), (await fixtureMigrations()).map(name=>name.split('_',1)[0]))
    const fields = await db.pool.query(`SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND
      ((table_name='nodes' AND column_name IN ('purge_started_at','purge_root_id','archived_at','archive_batch','archive_reason')) OR
       (table_name='uploads' AND column_name='parts_digest') OR (table_name='users' AND column_name IN ('role_id','status')) OR
       (table_name='shares' AND column_name IN ('share_expires_at','revoked_reason'))) ORDER BY table_name,column_name`)
    assert.equal(fields.rowCount, 10)
    const users = await db.pool.query('SELECT u.id,u.username,u.password_hash,u.role,u.status,r.system_key FROM users u JOIN roles r ON r.id=u.role_id ORDER BY username')
    assert.deepEqual(users.rows, [
      { id: admin,username: 'admin',password_hash: adminHash,role: 'ADMIN',status: 'ACTIVE',system_key: 'ADMIN' },
      { id: demo,username: 'demo',password_hash: demoHash,role: 'USER',status: 'ACTIVE',system_key: 'USER' },
    ])
    const uploads = await db.pool.query('SELECT id,parts_digest FROM uploads WHERE id=ANY($1::uuid[])', [uploadIds])
    assert.equal(uploads.rowCount, 2); assert.ok(uploads.rows.every(row => row.parts_digest === null))
    const priorShare = (await db.pool.query('SELECT id,node_id,token,revoked_at,share_expires_at FROM shares WHERE id=$1', [shareId])).rows[0]
    assert.deepEqual(priorShare, { id: shareId,node_id: fileIds[0],token,revoked_at: null,share_expires_at: null })
    const objects = new Set(keys)
    let deletes = 0
    const storage = {
      async deleteObjects(_targets: string[]) { deletes++; throw new Error('unexpected physical object deletion') },
      async presignGet() { return 'https://storage.invalid/object' },
    }
    app = await createApp({ db: db.pool, storage, serveStatic: false })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password } })
    assert.equal(login.statusCode, 200)
    const headers = { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 404)
    const remove = () => app!.inject({ method: 'DELETE', url: `/api/trash/${folder}/permanent`, headers })
    assert.equal((await remove()).statusCode, 200)
    assert.equal((await remove()).statusCode, 200)
    const archived = await db.pool.query('SELECT archived_at,purge_started_at FROM nodes WHERE id=ANY($1::uuid[])', [[folder,...fileIds]])
    assert.equal(archived.rowCount, 3); assert.ok(archived.rows.every(row => row.archived_at && !row.purge_started_at))
    assert.equal(objects.size, 2); assert.equal(deletes, 0)
    await db.initializeDatabase()
    const adminRestore = await app.inject({ method: 'POST', url: '/api/admin/deleted-files/restore', headers, payload: { ids: [folder] } })
    assert.equal(adminRestore.json().results[0].ok, true)
    const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers, payload: { ids: [folder] } })
    assert.equal(restore.json().results[0].ok, true)
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 200)
    assert.equal(objects.size, 2); assert.equal(deletes, 0)
  } finally {
    await app?.close()
    if (db) await db.pool.end(); else await previous.end().catch(() => {})
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await owner.end()
    for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name] }
  }
})
