import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import { applyFixtureMigrations, retryGlobalAdminLock } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerAdmin } from '../src/admin'
import { registerDrive } from '../src/drive'
import { registerUploads } from '../src/uploads'
import { registerShares } from '../src/shares'
import { MemoryStorage } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const randomSecret = () => randomBytes(32).toString('base64url')
type Ctx = { active:string; trashed:string; archived:string; upload:string; thumbnail:string }
type Request = {method:'GET'|'POST'|'PATCH'|'DELETE';url:string;payload?:object}
const routes: Array<{name:string;adminOnly?:boolean;request:(c:Ctx)=>Request}> = [
  {name:'user picker',request:()=>({method:'GET',url:'/api/users'})},
  {name:'usage',request:()=>({method:'GET',url:'/api/usage?scope=all'})},
  {name:'file list',request:()=>({method:'GET',url:'/api/files?scope=all'})},
  {name:'trash list',request:()=>({method:'GET',url:'/api/trash?scope=all'})},
  {name:'archived list',adminOnly:true,request:()=>({method:'GET',url:'/api/admin/deleted-files'})},
  {name:'folder create',request:()=>({method:'POST',url:'/api/folders',payload:{name:'late',parentId:null}})},
  {name:'file edit',request:c=>({method:'PATCH',url:`/api/files/${c.active}`,payload:{name:'late.jpg'}})},
  {name:'trash mutation',request:c=>({method:'POST',url:'/api/files/trash',payload:{ids:[c.active]}})},
  {name:'trash restore',request:c=>({method:'POST',url:'/api/trash/restore',payload:{ids:[c.trashed]}})},
  {name:'manual archive',request:c=>({method:'DELETE',url:`/api/trash/${c.trashed}/permanent`})},
  {name:'archive alias',request:c=>({method:'POST',url:`/api/trash/${c.trashed}/archive`})},
  {name:'admin archive restore',adminOnly:true,request:c=>({method:'POST',url:'/api/admin/deleted-files/restore',payload:{ids:[c.archived]}})},
  {name:'upload create',request:()=>({method:'POST',url:'/api/uploads',payload:{filename:'late.jpg',mimeType:'image/jpeg',sizeBytes:100,parentId:null}})},
  {name:'upload part presign',request:c=>({method:'POST',url:`/api/uploads/${c.upload}/parts`,payload:{partNumbers:[1]}})},
  {name:'upload complete',request:c=>({method:'POST',url:`/api/uploads/${c.upload}/complete`,payload:{parts:[{partNumber:1,eTag:'fixture'}]}})},
  {name:'upload cancel',request:c=>({method:'DELETE',url:`/api/uploads/${c.upload}`})},
  {name:'thumbnail presign',request:c=>({method:'POST',url:`/api/files/${c.active}/thumbnail`,payload:{contentType:'image/jpeg',sizeBytes:100}})},
  {name:'thumbnail complete',request:c=>({method:'POST',url:`/api/files/${c.active}/thumbnail/complete`,payload:{key:c.thumbnail}})},
  {name:'private file access',request:c=>({method:'GET',url:`/api/files/${c.active}/access`})},
  {name:'share lookup',request:c=>({method:'GET',url:`/api/files/${c.active}/share`})},
  {name:'share create',request:c=>({method:'POST',url:`/api/files/${c.active}/share`,payload:{validity:'forever'}})},
  {name:'share update',request:c=>({method:'PATCH',url:`/api/files/${c.active}/share`,payload:{validity:'forever'}})},
  {name:'share revoke',request:c=>({method:'DELETE',url:`/api/files/${c.active}/share`})},
]

async function fixture(actorRole:'ADMIN'|'USER') {
  const url=process.env.TEST_DATABASE_URL!
  if (!['localhost','127.0.0.1','::1','[::1]'].includes(new URL(url).hostname)) throw new Error('local test database required')
  const schema=`actor_${randomUUID().replace(/-/g,'')}`, root=new Pool({connectionString:url,max:1})
  await root.query(`CREATE SCHEMA "${schema}"`)
  const pool=new Pool({connectionString:url,options:`-c search_path=${schema}`,max:5}), app=Fastify(), storage=new MemoryStorage()
  const actor=randomUUID(), supervisor=randomUUID(), owner=actorRole==='ADMIN'?randomUUID():actor
  const active=randomUUID(),trashed=randomUUID(),archived=randomUUID(),upload=randomUUID(),thumbnail=randomUUID()
  const actorSession=randomSecret(),adminSession=randomSecret(),actorCsrf=randomSecret(),adminCsrf=randomSecret(),multipart=randomUUID()
  let mark!:()=>void,release!:()=>void
  const entered=new Promise<void>(resolve=>{mark=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
  try {
    await applyFixtureMigrations(pool)
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'actor','x',$3),($2,'supervisor','x','ADMIN')",[actor,supervisor,actorRole])
    if(owner!==actor) await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'owner','x','USER')",[owner])
    await pool.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+interval '1 day'),($4,$5,$6,now()+interval '1 day')",[actorSession,actor,actorCsrf,adminSession,supervisor,adminCsrf])
    const key=`self-storage/v1/objects/${owner}/${randomUUID()}/${randomUUID()}`, uploadKey=`self-storage/v1/objects/${actor}/${upload}/${randomUUID()}`, thumbKey=`self-storage/v1/thumbnails/${owner}/${active}/${randomUUID()}.jpg`
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','active.jpg','image/jpeg',100,$3)",[active,owner,key])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)',[randomUUID(),active,randomSecret()])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch) VALUES($1,$2,'file','trashed.jpg','image/jpeg',100,$3,now(),gen_random_uuid())",[trashed,owner,`${key}-trash`])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch,archived_at,archive_batch,archive_reason) VALUES($1,$2,'file','archived.jpg','image/jpeg',100,$3,now(),gen_random_uuid(),now(),gen_random_uuid(),'manual')",[archived,owner,`${key}-archived`])
    await pool.query("INSERT INTO uploads(id,owner_id,created_by,filename,mime_type,size_bytes,object_key,r2_upload_id,status) VALUES($1,$2,$2,'pending.jpg','image/jpeg',100,$3,$4,'ACTIVE')",[upload,actor,uploadKey,multipart])
    await pool.query("INSERT INTO uploads(id,owner_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id) VALUES($1,$2,'active.jpg','image/jpeg',100,$3,'','THUMBNAIL_PENDING',$4)",[thumbnail,owner,thumbKey,active])
    storage.pending.set(multipart,{key:uploadKey,mime:'image/jpeg',parts:[{partNumber:1,eTag:'fixture',sizeBytes:100}]})
    storage.objects.set(thumbKey,{sizeBytes:100,contentType:'image/jpeg'})
    await registerAuth(app,pool); await registerAdmin(app,pool)
    app.addHook('preHandler',async req=>{if(req.headers['x-fixture-gate']==='yes'){mark();await gate}})
    await registerDrive(app,pool); await registerUploads(app,pool,storage as never); await registerShares(app,pool,storage as never)
    return {pool,app,storage,actor,active,trashed,archived,upload,thumbnail,entered,release,
      actorHeaders:{cookie:`storage_session=${actorSession}`,'x-csrf-token':actorCsrf,'x-fixture-gate':'yes'},
      adminHeaders:{cookie:`storage_session=${adminSession}`,'x-csrf-token':adminCsrf},
      async close(){release();await app.close();await pool.end();await root.query(`DROP SCHEMA "${schema}" CASCADE`);await root.end()} }
  } catch(error) {release();await app.close().catch(()=>{});await pool.end().catch(()=>{});await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(()=>{});await root.end();throw error}
}

for (const role of ['USER','ADMIN'] as const) for(const route of routes) {
  if(route.adminOnly && role!=='ADMIN') continue
  dbTest(`${role} ${route.name} rejects an actor disabled after the auth hook`,{timeout:10000},async()=>{
    const f=await fixture(role)
    try {
      const request=route.request(f)
      const pending=Promise.resolve(f.app.inject({...request,headers:f.actorHeaders}))
      await f.entered
      const disable=await retryGlobalAdminLock(()=>f.app.inject({method:'PATCH',url:`/api/admin/users/${f.actor}`,headers:f.adminHeaders,payload:{status:'DISABLED'}}))
      assert.equal(disable.statusCode,200)
      f.release()
      const response=await pending
      assert.equal(response.statusCode,403)
      assert.equal((await f.pool.query('SELECT name FROM nodes WHERE id=$1',[f.active])).rows[0].name,'active.jpg')
      assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1',[f.upload])).rows[0].status,'ACTIVE')
      assert.equal(f.storage.deleteCalls,0)
    } finally {await f.close()}
  })
}

for(const change of ['demote','logout','expire'] as const) for(const operation of ['file list','file edit','thumbnail presign','manual archive'] as const) {
  dbTest(`ADMIN ${operation} rejects a ${change} racing after authentication`,{timeout:10000},async()=>{
    const f=await fixture('ADMIN')
    try {
      const request=routes.find(route=>route.name===operation)!.request(f)
      const pending=Promise.resolve(f.app.inject({...request,headers:f.actorHeaders}))
      await f.entered
      if(change==='demote') {
        const role=(await f.pool.query("SELECT id FROM roles WHERE system_key='USER'")).rows[0].id
        assert.equal((await retryGlobalAdminLock(()=>f.app.inject({method:'PATCH',url:`/api/admin/users/${f.actor}`,headers:f.adminHeaders,payload:{roleId:role}}))).statusCode,200)
      } else if(change==='logout') {
        const headers={...f.actorHeaders}; delete (headers as Record<string,string>)['x-fixture-gate']
        assert.equal((await f.app.inject({method:'POST',url:'/api/auth/logout',headers})).statusCode,200)
      } else await f.pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1",[f.actor])
      f.release(); assert.equal((await pending).statusCode,403)
      assert.equal((await f.pool.query('SELECT name FROM nodes WHERE id=$1',[f.active])).rows[0].name,'active.jpg')
    } finally { await f.close() }
  })
}

for(const table of ['users','sessions'] as const) {
  dbTest(`busy acting ${table} row fails fast and succeeds after retry`,{timeout:10000},async()=>{
    const f=await fixture('ADMIN'),lock=await f.pool.connect()
    try {
      const pending=Promise.resolve(f.app.inject({method:'PATCH',url:`/api/files/${f.active}`,headers:f.actorHeaders,payload:{name:'renamed.jpg'}}))
      await f.entered; await lock.query('BEGIN')
      if(table==='users') await lock.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[f.actor])
      else await lock.query('SELECT id FROM sessions WHERE user_id=$1 FOR UPDATE',[f.actor])
      f.release()
      const response=await Promise.race([pending,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('actor lock blocked')),1500))])
      assert.equal(response.statusCode,409)
      await lock.query('COMMIT')
      const retry=await f.app.inject({method:'PATCH',url:`/api/files/${f.active}`,headers:f.actorHeaders,payload:{name:'renamed.jpg'}})
      assert.equal(retry.statusCode,200)
    } finally {await lock.query('ROLLBACK').catch(()=>{});lock.release();await f.close()}
  })
}

dbTest('cross-owner admin write and account disable serialize without waiting or deadlock',{timeout:10000},async()=>{
  const f=await fixture('ADMIN'),lock=await f.pool.connect()
  let pending:Promise<{statusCode:number}>|undefined
  try {
    await f.pool.query(`CREATE FUNCTION actor_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      PERFORM set_config('application_name','fixture_actor_gate',true);
      PERFORM pg_advisory_xact_lock(hashtextextended('fixture-actor-gate',0)); RETURN NEW; END $$`)
    await f.pool.query('CREATE TRIGGER actor_gate BEFORE UPDATE ON nodes FOR EACH ROW EXECUTE FUNCTION actor_gate()')
    await lock.query('BEGIN');await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('fixture-actor-gate',0))")
    pending=Promise.resolve(f.app.inject({method:'PATCH',url:`/api/files/${f.active}`,headers:f.actorHeaders,payload:{name:'renamed.jpg'}}))
    await f.entered;f.release()
    let waiting=false
    for(let i=0;i<100&&!waiting;i++){
      waiting=!!(await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name='fixture_actor_gate' AND wait_event='advisory'")).rowCount
      if(!waiting)await new Promise(resolve=>setTimeout(resolve,10))
    }
    assert.ok(waiting)
    const conflict=await f.app.inject({method:'PATCH',url:`/api/admin/users/${f.actor}`,headers:f.adminHeaders,payload:{status:'DISABLED'}})
    assert.equal(conflict.statusCode,409)
    await lock.query('COMMIT');assert.equal((await pending).statusCode,200)
    assert.equal((await retryGlobalAdminLock(()=>f.app.inject({method:'PATCH',url:`/api/admin/users/${f.actor}`,headers:f.adminHeaders,payload:{status:'DISABLED'}}))).statusCode,200)
  } finally {await lock.query('ROLLBACK').catch(()=>{});lock.release();if(pending)await pending.catch(()=>{});await f.close()}
})

dbTest('upload part signing rechecks that the session remains live before releasing a signed response',{timeout:10000},async()=>{
  const f=await fixture('USER')
  let mark!:()=>void,release!:()=>void
  const entered=new Promise<void>(resolve=>{mark=resolve}),gate=new Promise<void>(resolve=>{release=resolve})
  try {
    await f.pool.query("UPDATE sessions SET expires_at=clock_timestamp()+interval '900 milliseconds' WHERE user_id=$1",[f.actor])
    f.storage.presignPart=async()=>{mark();await gate;return 'https://storage.invalid/part'}
    const pending=Promise.resolve(f.app.inject({method:'POST',url:`/api/uploads/${f.upload}/parts`,headers:f.actorHeaders,payload:{partNumbers:[1]}}))
    await f.entered;f.release()
    await Promise.race([entered,pending.then(result => assert.fail(`signing returned ${result.statusCode} before reaching storage`))])
    await new Promise(resolve=>setTimeout(resolve,1100));release()
    assert.equal((await pending).statusCode,403)
    assert.equal((await f.pool.query('SELECT status FROM uploads WHERE id=$1',[f.upload])).rows[0].status,'ACTIVE')
  } finally {release();await f.close()}
})

dbTest('account-admin advisory lock conflicts across isolated schemas and succeeds on retry',{timeout:10000},async()=>{
  const f=await fixture('USER')
  const peer=new Pool({connectionString:process.env.TEST_DATABASE_URL,options:'-c search_path=public',max:1})
  const lock=await peer.connect()
  try {
    const localSchema=(await f.pool.query('SELECT current_schema() AS name')).rows[0].name
    const peerSchema=(await lock.query('SELECT current_schema() AS name')).rows[0].name
    assert.notEqual(localSchema,peerSchema)
    await lock.query('BEGIN')
    let acquired=false
    for(let i=0;i<100&&!acquired;i++){
      acquired=(await lock.query("SELECT pg_try_advisory_xact_lock(hashtextextended('self-storage-account-admin',0)) AS acquired")).rows[0].acquired
      if(!acquired)await new Promise(resolve=>setTimeout(resolve,20))
    }
    assert.ok(acquired,'global admin lock remained busy')
    const patch=()=>f.app.inject({method:'PATCH',url:`/api/admin/users/${f.actor}`,headers:f.adminHeaders,payload:{status:'DISABLED'}})
    const blocked=await patch()
    assert.equal(blocked.statusCode,409)
    assert.equal(blocked.json().error,'用户管理正在处理，请稍后重试')
    assert.equal((await f.pool.query('SELECT status FROM users WHERE id=$1',[f.actor])).rows[0].status,'ACTIVE')
    let sawRetry!:()=>void
    const retried=new Promise<void>(resolve=>{sawRetry=resolve})
    let attempts=0
    const pendingRetry=retryGlobalAdminLock(async()=>{const response=await patch();attempts++;if(response.statusCode===409)sawRetry();return response})
    await retried
    await lock.query('COMMIT')
    const retry=await pendingRetry
    assert.equal(retry.statusCode,200)
    assert.ok(attempts>=2)
    assert.equal((await f.pool.query('SELECT status FROM users WHERE id=$1',[f.actor])).rows[0].status,'DISABLED')
  } finally {await lock.query('ROLLBACK').catch(()=>{});lock.release();await peer.end();await f.close()}
})
