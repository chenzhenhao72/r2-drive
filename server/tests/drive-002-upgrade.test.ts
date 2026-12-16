import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { fixtureMigrations } from './drive-migrations'
import { cleanupExpiredTrash } from '../src/uploads'

test('real 002 to latest initialization quarantines legacy partial purge and preserves remaining media and shares', { skip: !process.env.TEST_DATABASE_URL, timeout: 15000 }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL!
  assert.ok(['localhost','127.0.0.1','::1','[::1]'].includes(new URL(databaseUrl).hostname))
  const schema = `from_002_${randomUUID().replace(/-/g,'')}`
  const root = new Pool({ connectionString: databaseUrl, max: 1 })
  await root.query(`CREATE SCHEMA "${schema}"`)
  const database = new URL(databaseUrl); database.searchParams.set('options', `-c search_path=${schema}`)
  const old = new Pool({ connectionString: database.toString(), max: 1 })
  const names = ['DATABASE_URL','ADMIN_INITIAL_PASSWORD','DEMO_INITIAL_PASSWORD','PUBLIC_ORIGIN','COOKIE_SECURE'] as const
  const saved = Object.fromEntries(names.map(name => [name,process.env[name]]))
  const user = randomUUID(), folder = randomUUID(), file1 = randomUUID(), file2 = randomUUID(), batch = randomUUID(), share = randomUUID()
  const password = randomBytes(24).toString('base64url'), hash = await argon2.hash(password), token = randomBytes(32).toString('base64url')
  const ids = [folder,file1,file2], key1 = `fixture-old-missing/${randomUUID()}`, key2 = `fixture-old-retained/${randomUUID()}`
  let db: typeof import('../src/db') | undefined, app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    for (const file of ['001_initial.sql','002_purge_state.sql']) await old.query(await readFile(join(__dirname,'../migrations',file),'utf8'))
    await old.query('CREATE TABLE schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    await old.query("INSERT INTO schema_migrations(version) VALUES('001'),('002')")
    await old.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'existing-admin',$2,'ADMIN')", [user,hash])
    await old.query("INSERT INTO nodes(id,owner_id,kind,name,deleted_at,trash_batch,purge_started_at,purge_root_id) VALUES($1,$2,'folder','old',now()-interval '31 days',$3,now(),$1)", [folder,user,batch])
    for (const [id,key,name] of [[file1,key1,'one.jpg'],[file2,key2,'two.jpg']]) {
      await old.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch,purge_started_at,purge_root_id) VALUES($1,$2,$3,'file',$4,'image/jpeg',100,$5,now()-interval '31 days',$6,now(),$3)", [id,user,folder,name,key,batch])
    }
    await old.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [share,file2,token])
    await old.end()
    process.env.DATABASE_URL = database.toString(); process.env.PUBLIC_ORIGIN='http://localhost:3000'; process.env.COOKIE_SECURE='false'
    delete process.env.ADMIN_INITIAL_PASSWORD; delete process.env.DEMO_INITIAL_PASSWORD
    db = await import('../src/db'); await db.initializeDatabase(); await db.initializeDatabase()
    assert.deepEqual((await db.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row => row.version), (await fixtureMigrations()).map(name=>name.split('_',1)[0]))
    const account = (await db.pool.query('SELECT id,password_hash,role,status FROM users WHERE id=$1', [user])).rows[0]
    assert.deepEqual(account,{id:user,password_hash:hash,role:'ADMIN',status:'ACTIVE'})
    const objects = new Set([key2]); let deletes = 0
    const storage = { async deleteObjects() { deletes++; throw new Error('unexpected physical delete') } }
    app = await createApp({ db: db.pool, storage, serveStatic: false })
    const login = await app.inject({ method:'POST',url:'/api/auth/login',payload:{username:'existing-admin',password} })
    assert.equal(login.statusCode,200)
    const headers = { cookie:String(login.headers['set-cookie']).split(';',1)[0], 'x-csrf-token':login.json().csrfToken as string }
    assert.equal((await app.inject({method:'GET',url:'/api/trash',headers})).json().items[0].purgePending,true)
    assert.equal((await app.inject({method:'POST',url:'/api/trash/restore',headers,payload:{ids:[folder,file2]}})).json().results.every((x:{ok:boolean})=>!x.ok),true)
    assert.equal((await app.inject({method:'DELETE',url:`/api/trash/${folder}/permanent`,headers})).statusCode,409)
    await cleanupExpiredTrash(db.pool,storage as never)
    const nodes = (await db.pool.query('SELECT id,archived_at,deleted_at,purge_root_id FROM nodes WHERE id=ANY($1::uuid[])',[ids])).rows
    assert.equal(nodes.length,3); assert.ok(nodes.every(row=>row.deleted_at && !row.archived_at && row.purge_root_id===folder))
    const oldShare=(await db.pool.query('SELECT id,node_id,token,revoked_at,share_expires_at FROM shares WHERE id=$1',[share])).rows[0]
    assert.deepEqual(oldShare,{id:share,node_id:file2,token,revoked_at:null,share_expires_at:null})
    assert.ok(objects.has(key2)); assert.equal(deletes,0)
  } finally {
    await app?.close(); if (db) await db.pool.end(); else await old.end().catch(()=>{})
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await root.end()
    for (const name of names) { if (saved[name]===undefined) delete process.env[name]; else process.env[name]=saved[name] }
  }
})
