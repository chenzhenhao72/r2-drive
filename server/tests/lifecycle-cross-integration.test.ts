import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { cleanupExpiredTrash } from '../src/uploads'
import type { Storage } from '../src/storage'

/* Actual application modules and ordered SQL migrations against an isolated
 * schema in the dedicated LOCAL test database. Never instantiate R2 Storage. */
const migrationsDir = join(__dirname, '../migrations')
function testDatabase(): string {
  const value = process.env.TEST_DATABASE_URL
  assert.ok(value, 'TEST_DATABASE_URL is required')
  const url = new URL(value)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname) &&
    url.pathname === '/self_storage_test' && !url.searchParams.has('host') && !url.searchParams.has('hostaddr'),
  'tests require the dedicated local self_storage_test database')
  return value
}
async function migrationFiles(): Promise<string[]> {
  return (await readdir(migrationsDir)).filter(name => /^\d+_[\w-]+\.sql$/.test(name)).sort()
}
class ObservedStorage {
  objects = new Map<string,{sizeBytes:number;contentType:string}>()
  deleteCalls = 0
  signedOptions: Array<{expiresIn:number;signingDate:Date}|undefined> = []
  async presignGet(_key:string,_name:string,mode:string,_mime?:string,options?:{expiresIn:number;signingDate:Date}) {
    this.signedOptions.push(options)
    return `https://objects.invalid/${mode}`
  }
  async deleteObjects(keys:string[]) { this.deleteCalls++; for (const key of keys) this.objects.delete(key) }
}
type Session = { cookie: string; 'x-csrf-token': string }
async function fixture() {
  const url = testDatabase(), schema = `retention_${randomUUID().replace(/-/g, '')}`
  const root = new Pool({ connectionString: url, max: 1 })
  let pool: Pool | undefined, app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    await root.query(`CREATE SCHEMA "${schema}"`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
    const files = await migrationFiles()
    assert.ok(files.some(x=>x.startsWith('001_')) && files.some(x=>x.startsWith('002_')), 'base migrations are required')
    for (const file of files) await pool.query(await readFile(join(migrationsDir, file), 'utf8'))
    const password = randomBytes(32).toString('base64url'), hash = await argon2.hash(password)
    const adminId=randomUUID(), aliceId=randomUUID(), bobId=randomUUID()
    await pool.query(`INSERT INTO users(id,username,password_hash,role) VALUES
      ($1,'admin',$4,'ADMIN'),($2,'alice',$4,'USER'),($3,'bob',$4,'USER')`, [adminId,aliceId,bobId,hash])
    process.env.PUBLIC_ORIGIN = 'http://localhost:3000'; process.env.COOKIE_SECURE = 'false'
    const storage = new ObservedStorage()
    app = await createApp({db:pool,storage,serveStatic:false,r2Origin:'https://objects.invalid'})
    await app.ready()
    const currentApp=app, currentPool=pool
    async function login(username: string, supplied=password): Promise<Session> {
      const result=await currentApp.inject({method:'POST',url:'/api/auth/login',payload:{username,password:supplied}})
      assert.equal(result.statusCode,200,`fixture login failed for ${username}`)
      const cookie=String(result.headers['set-cookie']).split(';',1)[0]
      const csrf=result.json().csrfToken
      assert.ok(cookie && csrf, 'session and CSRF token required')
      return {cookie,'x-csrf-token':csrf}
    }
    async function addFile(ownerId:string=aliceId, parentId:string|null=null, prefix='file') {
      const id=randomUUID(), uploadId=randomUUID(), key=`self-storage/v1/objects/${ownerId}/${uploadId}/${randomUUID()}`
      const name=`${prefix}-${id}.jpg`
      await currentPool.query(`INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key)
        VALUES($1,$2,$3,'file',$4,'image/jpeg',100,$5)`,[id,ownerId,parentId,name,key])
      await currentPool.query(`INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id)
        VALUES($1,$2,$3,$4,'image/jpeg',100,$5,'','COMPLETED',$6)`,[uploadId,ownerId,parentId,name,key,id])
      storage.objects.set(key,{sizeBytes:100,contentType:'image/jpeg'})
      return {id,key,name}
    }
    async function addFolder(ownerId:string=aliceId) {
      const id=randomUUID()
      await currentPool.query("INSERT INTO nodes(id,owner_id,kind,name) VALUES($1,$2,'folder',$3)",[id,ownerId,`folder-${id}`])
      return id
    }
    return {app:currentApp,pool:currentPool,storage,adminId,aliceId,bobId,password,login,addFile,addFolder,
      async close() { await currentApp.close(); await currentPool.end(); await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await root.end() }}
  } catch (error) {
    await app?.close().catch(()=>{})
    await pool?.end().catch(()=>{})
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(()=>{})
    await root.end().catch(()=>{})
    throw error
  }
}
function publicToken(url: unknown): string {
  assert.ok(typeof url==='string', 'share response must include a stable URL')
  const token=new URL(url).pathname.split('/').filter(Boolean).pop()
  assert.ok(token, 'share URL must include a token')
  return token
}
function success(response: {statusCode:number}, description:string) { assert.ok(response.statusCode>=200 && response.statusCode<300, `${description}: status ${response.statusCode}`) }

test('ordered production migrations include the retention migration 003', async () => {
  const files=await migrationFiles()
  for (const version of ['001_','002_','003_']) assert.ok(files.some(name=>name.startsWith(version)), `missing real ${version} migration`)
})

test('finite sharing suspends in trash, restores the same URL, and manual revocation survives restore', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), stranger=await f.login('bob'), file=await f.addFile()
    const inaccessible=await f.app.inject({method:'GET',url:`/api/files/${file.id}/share`,headers:stranger})
    assert.ok([403,404].includes(inaccessible.statusCode),'another owner must not inspect the share')
    const created=await f.app.inject({method:'POST',url:`/api/files/${file.id}/share`,headers:owner,payload:{validity:'7d'}})
    success(created,'create finite share')
    const token=publicToken(created.json().url), expiry=Date.parse(created.json().shareExpiresAt)
    assert.ok(Number.isFinite(expiry) && expiry>Date.now() && expiry<Date.now()+8*86400_000,'share must have a finite future expiry')
    const read=await f.app.inject({method:'GET',url:`/api/files/${file.id}/share`,headers:owner})
    success(read,'read current share')
    assert.ok(publicToken(read.json().share?.url)===token,'share lookup must return the same stable URL')
    const visible=await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})
    assert.equal(visible.statusCode,200)
    const trash=await f.app.inject({method:'POST',url:'/api/files/trash',headers:owner,payload:{ids:[file.id]}})
    success(trash,'trash shared file'); assert.equal(trash.json().results[0].ok,true)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404)
    assert.equal((await f.app.inject({method:'GET',url:`/s/${token}/file`})).statusCode,404)
    const suspended=await f.pool.query('SELECT revoked_at FROM shares WHERE token=$1',[token])
    assert.equal(suspended.rows.length,1); assert.equal(suspended.rows[0].revoked_at,null,'trash suspends rather than manually revokes')
    const restored=await f.app.inject({method:'POST',url:'/api/trash/restore',headers:owner,payload:{ids:[file.id]}})
    success(restored,'restore shared file'); assert.equal(restored.json().results[0].ok,true)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,200,'same URL must resume')
    const updated=await f.app.inject({method:'PATCH',url:`/api/files/${file.id}/share`,headers:owner,payload:{validity:'30d'}})
    success(updated,'change share validity')
    assert.ok(publicToken(updated.json().url)===token,'updating validity must preserve the share URL')
    assert.ok(Date.parse(updated.json().shareExpiresAt)>expiry,'updated expiry must be extended')
    success(await f.app.inject({method:'DELETE',url:`/api/files/${file.id}/share`,headers:owner}),'revoke share')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404)
    success(await f.app.inject({method:'POST',url:'/api/files/trash',headers:owner,payload:{ids:[file.id]}}),'trash revoked file')
    success(await f.app.inject({method:'POST',url:'/api/trash/restore',headers:owner,payload:{ids:[file.id]}}),'restore revoked file')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404,'manual revocation is permanent across restore')
  } finally { await f.close() }
})

test('expired share cannot sign a public URL even while its file is active', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), file=await f.addFile()
    const created=await f.app.inject({method:'POST',url:`/api/files/${file.id}/share`,headers:owner,payload:{validity:'7d'}})
    success(created,'create expiring share'); const token=publicToken(created.json().url)
    await f.pool.query("UPDATE shares SET share_expires_at=now()-interval '1 second' WHERE token=$1",[token])
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404)
    assert.equal((await f.app.inject({method:'GET',url:`/s/${token}/download`})).statusCode,404)
    assert.equal((await f.app.inject({method:'GET',url:`/api/files/${file.id}/access`,headers:owner})).statusCode,200)
  } finally { await f.close() }
})

test('retention archives the subtree without R2 deletion; administrator returns it to trash', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), admin=await f.login('admin'), folder=await f.addFolder(), file=await f.addFile(f.aliceId,folder)
    const share=await f.app.inject({method:'POST',url:`/api/files/${file.id}/share`,headers:owner,payload:{validity:'30d'}})
    success(share,'create share before archive'); const token=publicToken(share.json().url)
    const trash=await f.app.inject({method:'POST',url:'/api/files/trash',headers:owner,payload:{ids:[folder]}})
    success(trash,'trash folder'); assert.equal(trash.json().results[0].ok,true)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days' WHERE id=ANY($1::uuid[])",[[folder,file.id]])
    await cleanupExpiredTrash(f.pool,f.storage as unknown as Storage)
    assert.equal(f.storage.deleteCalls,0,'logical archival must never delete an R2 object')
    assert.ok(f.storage.objects.has(file.key),'original object remains available')
    const archived=await f.pool.query('SELECT id,archived_at,archive_batch,archive_reason,deleted_at FROM nodes WHERE id=ANY($1::uuid[])',[[folder,file.id]])
    assert.equal(archived.rows.length,2)
    assert.ok(archived.rows.every(row=>row.archived_at && row.archive_batch && row.archive_reason && row.deleted_at),'whole trash subtree is archived')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404)
    const ownerListing=await f.app.inject({method:'GET',url:'/api/admin/deleted-files?page=1',headers:owner})
    assert.ok([403,404].includes(ownerListing.statusCode),'normal users cannot browse archive')
    const list=await f.app.inject({method:'GET',url:`/api/admin/deleted-files?page=1&ownerId=${f.aliceId}`,headers:admin})
    success(list,'admin archive listing'); assert.ok(list.json().items.some((n:{id:string})=>n.id===folder))
    const restore=await f.app.inject({method:'POST',url:'/api/admin/deleted-files/restore',headers:admin,payload:{ids:[folder]}})
    success(restore,'restore archive to trash')
    const inTrash=await f.pool.query('SELECT archived_at,deleted_at FROM nodes WHERE id=ANY($1::uuid[])',[[folder,file.id]])
    assert.equal(inTrash.rows.length,2); assert.ok(inTrash.rows.every(row=>!row.archived_at && row.deleted_at),'archive recovery returns subtree to trash, not active files')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,404)
    const restoreFile=await f.app.inject({method:'POST',url:'/api/trash/restore',headers:owner,payload:{ids:[folder]}})
    success(restoreFile,'owner restores from trash'); assert.equal(restoreFile.json().results[0].ok,true)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})).statusCode,200)
    assert.equal(f.storage.deleteCalls,0); assert.ok(f.storage.objects.has(file.key))
  } finally { await f.close() }
})

test('admin account and custom-role lifecycle enforces owner, share, and admin isolation', {timeout:45_000}, async () => {
  const f=await fixture()
  try {
    const admin=await f.login('admin'), alice=await f.login('alice'), aliceFile=await f.addFile()
    const roleName=`custom-${randomUUID()}`, username=`member-${randomBytes(5).toString('hex')}`
    const initialPassword=randomBytes(24).toString('base64url')
    const createdRole=await f.app.inject({method:'POST',url:'/api/admin/roles',headers:admin,payload:{name:roleName,description:'test role',permissions:{'files.list':'mine','files.preview':'mine','files.download':'mine','shares.manage':'mine'}}})
    success(createdRole,'create custom role')
    const roleRow=(await f.pool.query<{id:string}>('SELECT id FROM roles WHERE name=$1',[roleName])).rows[0]
    assert.ok(roleRow?.id,'role must persist in the migrated database')
    const roleList=await f.app.inject({method:'GET',url:'/api/admin/roles',headers:admin})
    success(roleList,'list roles'); assert.ok(roleList.json().items.some((role:{id:string})=>role.id===roleRow.id))
    success(await f.app.inject({method:'PATCH',url:`/api/admin/roles/${roleRow.id}`,headers:admin,payload:{name:roleName,description:'updated test role'}}),'update custom role')
    const roleRead=await f.pool.query('SELECT description FROM roles WHERE id=$1',[roleRow.id]); assert.equal(roleRead.rows[0].description,'updated test role')
    const created=await f.app.inject({method:'POST',url:'/api/admin/users',headers:admin,payload:{username,password:initialPassword,roleId:roleRow.id}})
    success(created,'create custom-role user')
    const user=(await f.pool.query<{id:string;status:string;role_id:string}>('SELECT id,status,role_id FROM users WHERE username=$1',[username])).rows[0]
    assert.ok(user?.id); assert.equal(user.status,'ACTIVE'); assert.equal(user.role_id,roleRow.id)
    const member=await f.login(username,initialPassword)
    const ownFile=await f.addFile(user.id)
    assert.equal((await f.app.inject({method:'GET',url:`/api/files/${ownFile.id}/access`,headers:member})).statusCode,200)
    const ownShare=await f.app.inject({method:'POST',url:`/api/files/${ownFile.id}/share`,headers:member,payload:{validity:'30d'}})
    success(ownShare,'custom-role user creates own share')
    const ownShareToken=publicToken(ownShare.json().url)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${ownShareToken}`})).statusCode,200)

    for (const [method,url] of [['GET',`/api/files/${aliceFile.id}/access`],['GET',`/api/files/${aliceFile.id}/share`],['POST',`/api/files/${aliceFile.id}/share`]] as const) {
      const response=await f.app.inject({method,url,headers:member,payload:method==='POST'?{validity:'7d'}:undefined})
      assert.ok([403,404].includes(response.statusCode),'custom role must not access other owners or their shares')
    }
    const all=await f.app.inject({method:'GET',url:'/api/files?scope=all&page=1',headers:member})
    success(all,'custom-role listing'); assert.ok(!all.json().items.some((item:{id:string})=>item.id===aliceFile.id),'scope=all must not widen a normal role')
    const forbidden: Array<{method:'GET'|'POST'|'PATCH'|'DELETE';url:string;payload?:object}> = [
      {method:'GET',url:'/api/admin/users'}, {method:'POST',url:'/api/admin/users',payload:{}},
      {method:'PATCH',url:`/api/admin/users/${user.id}`,payload:{status:'DISABLED'}}, {method:'DELETE',url:`/api/admin/users/${user.id}`},
      {method:'POST',url:`/api/admin/users/${user.id}/password`,payload:{}}, {method:'POST',url:`/api/admin/users/${user.id}/restore`,payload:{}},
      {method:'GET',url:'/api/admin/roles'}, {method:'POST',url:'/api/admin/roles',payload:{}},
      {method:'PATCH',url:`/api/admin/roles/${roleRow.id}`,payload:{}}, {method:'DELETE',url:`/api/admin/roles/${roleRow.id}`},
      {method:'GET',url:'/api/admin/deleted-files?page=1'}, {method:'POST',url:'/api/admin/deleted-files/restore',payload:{ids:[aliceFile.id]}},
    ]
    for (const command of forbidden) {
      const response=await f.app.inject({...command,headers:member})
      assert.ok([403,404].includes(response.statusCode) ||
        (command.url.endsWith('deleted-files/restore') && response.statusCode===200 && response.json().results.every((result:{ok:boolean})=>!result.ok)),
      `endpoint without a grant must deny: ${command.method} ${command.url.split('/').slice(0,4).join('/')}`)
    }
    const disable=await f.app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:admin,payload:{status:'DISABLED'}})
    success(disable,'disable user')
    assert.equal((await f.pool.query('SELECT status FROM users WHERE id=$1',[user.id])).rows[0].status,'DISABLED')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${ownShareToken}`})).statusCode,404,'disabled owner cannot expose a share')
    const oldSession=await f.app.inject({method:'GET',url:'/api/auth/me',headers:member})
    assert.ok(oldSession.statusCode===401 || oldSession.json().user===null,'disabled user session must stop authorizing')
    const disabledLogin=await f.app.inject({method:'POST',url:'/api/auth/login',payload:{username,password:initialPassword}})
    assert.ok([401,403].includes(disabledLogin.statusCode),'disabled user cannot log in')
    success(await f.app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:admin,payload:{status:'ACTIVE'}}),'enable user')
    const active=await f.login(username,initialPassword)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${ownShareToken}`})).statusCode,404,'re-enabled creator does not resurrect a revoked share')
    const fresh=await f.app.inject({method:'POST',url:`/api/files/${ownFile.id}/share`,headers:active,payload:{validity:'30d'}})
    success(fresh,'share again after re-enable')
    const freshToken=publicToken(fresh.json().url)
    assert.notEqual(freshToken,ownShareToken)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${freshToken}`})).statusCode,200)
    const replacement=randomBytes(24).toString('base64url')
    success(await f.app.inject({method:'POST',url:`/api/admin/users/${user.id}/password`,headers:admin,payload:{password:replacement}}),'reset user password')
    const stale=await f.app.inject({method:'GET',url:'/api/auth/me',headers:active})
    assert.ok(stale.statusCode===401 || stale.json().user===null,'password reset revokes existing sessions')
    await f.login(username,replacement)
    success(await f.app.inject({method:'DELETE',url:`/api/admin/users/${user.id}`,headers:admin}),'delete user logically')
    assert.equal((await f.pool.query('SELECT status FROM users WHERE id=$1',[user.id])).rows[0].status,'DELETED')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${ownShareToken}`})).statusCode,404,'account deletion revokes its shares')
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${freshToken}`})).statusCode,404)
    const deletedLogin=await f.app.inject({method:'POST',url:'/api/auth/login',payload:{username,password:replacement}})
    assert.ok([401,403].includes(deletedLogin.statusCode),'deleted user cannot log in')
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM nodes WHERE id=$1',[ownFile.id])).rows[0].count,1,'deleting a user preserves owned data')
    const restoredPassword=randomBytes(24).toString('base64url')
    success(await f.app.inject({method:'POST',url:`/api/admin/users/${user.id}/restore`,headers:admin,payload:{password:restoredPassword}}),'restore deleted user')
    assert.equal((await f.pool.query('SELECT status FROM users WHERE id=$1',[user.id])).rows[0].status,'ACTIVE')
    const restored=await f.login(username,restoredPassword)
    assert.equal((await f.app.inject({method:'GET',url:`/api/public/shares/${ownShareToken}`})).statusCode,404,'restoring an account must not reactivate a revoked share')
    assert.equal((await f.app.inject({method:'GET',url:`/api/files/${ownFile.id}/access`,headers:restored})).statusCode,200)
    assert.equal((await f.app.inject({method:'GET',url:`/api/files/${aliceFile.id}/access`,headers:restored})).statusCode,404)
    const normalRole=(await f.pool.query<{id:string}>("SELECT id FROM roles WHERE system_key='USER'")).rows[0]
    success(await f.app.inject({method:'PATCH',url:`/api/admin/users/${user.id}`,headers:admin,payload:{roleId:normalRole.id}}),'reassign built-in user role')
    success(await f.app.inject({method:'DELETE',url:`/api/admin/roles/${roleRow.id}`,headers:admin}),'delete unused custom role')
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM roles WHERE id=$1',[roleRow.id])).rows[0].count,0)
    assert.equal((await f.app.inject({method:'GET',url:`/api/files/${aliceFile.id}/access`,headers:alice})).statusCode,200)
  } finally { await f.close() }
})

test('admin archived-file search applies server-side owner filter and stable 50-item pagination', {timeout:60_000}, async () => {
  const f=await fixture()
  try {
    const admin=await f.login('admin'), owner=await f.login('alice')
    const prefix=`page-${randomBytes(5).toString('hex')}`
    const files=await Promise.all(Array.from({length:103},()=>f.addFile(f.aliceId,null,prefix)))
    await f.addFile(f.bobId,null,prefix)
    await f.pool.query("UPDATE nodes SET deleted_at=now()-interval '31 days',trash_batch=gen_random_uuid() WHERE id=ANY($1::uuid[])",[files.map(file=>file.id)])
    await cleanupExpiredTrash(f.pool,f.storage as unknown as Storage)
    assert.equal(f.storage.deleteCalls,0,'pagination fixtures are logically archived, never physically deleted')
    const pages:string[]=[]
    for (let page=1;page<=3;page++) {
      const query=new URLSearchParams({page:String(page),q:prefix,ownerId:f.aliceId})
      const response=await f.app.inject({method:'GET',url:`/api/admin/deleted-files?${query}`,headers:admin})
      success(response,'archive page'); const data=response.json()
      assert.equal(data.pageSize,50); assert.equal(data.page,page); assert.equal(data.total,103)
      assert.equal(data.items.length,page===3?3:50)
      assert.ok(data.items.every((item:{ownerId:string;name:string})=>item.ownerId===f.aliceId && item.name.includes(prefix)))
      pages.push(...data.items.map((item:{id:string})=>item.id))
    }
    assert.equal(new Set(pages).size,103,'pagination must not duplicate or drop rows')
    assert.ok(files.every(file=>pages.includes(file.id)))
    assert.ok([403,404].includes((await f.app.inject({method:'GET',url:'/api/admin/deleted-files?page=1',headers:owner})).statusCode))
  } finally { await f.close() }
})

test('manual deletion is logical, retains object bytes, and supports administrator recovery', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), admin=await f.login('admin'), file=await f.addFile()
    const trash=await f.app.inject({method:'POST',url:'/api/files/trash',headers:owner,payload:{ids:[file.id]}})
    success(trash,'trash file'); assert.equal(trash.json().results[0].ok,true)
    success(await f.app.inject({method:'DELETE',url:`/api/trash/${file.id}/permanent`,headers:owner}),'logically delete file')
    assert.equal(f.storage.deleteCalls,0,'manual logical deletion must not delete the R2 object')
    assert.ok(f.storage.objects.has(file.key),'underlying object must remain')
    const state=(await f.pool.query('SELECT deleted_at,archived_at,archive_batch,archive_reason FROM nodes WHERE id=$1',[file.id])).rows[0]
    assert.ok(state?.deleted_at && state.archived_at && state.archive_batch && state.archive_reason,'manual deletion persists archival metadata')
    const ownTrash=await f.app.inject({method:'GET',url:'/api/trash?page=1',headers:owner})
    assert.ok(!ownTrash.json().items.some((item:{id:string})=>item.id===file.id))
    const archived=await f.app.inject({method:'GET',url:`/api/admin/deleted-files?page=1&ownerId=${f.aliceId}`,headers:admin})
    assert.ok(archived.json().items.some((item:{id:string})=>item.id===file.id))
    const restored=await f.app.inject({method:'POST',url:'/api/admin/deleted-files/restore',headers:admin,payload:{ids:[file.id]}})
    success(restored,'administrator restores archive to trash'); assert.equal(restored.json().results[0].ok,true)
    const stateAfter=(await f.pool.query('SELECT deleted_at,archived_at FROM nodes WHERE id=$1',[file.id])).rows[0]
    assert.ok(stateAfter.deleted_at && !stateAfter.archived_at)
    assert.equal(f.storage.deleteCalls,0); assert.ok(f.storage.objects.has(file.key))
  } finally { await f.close() }
})

test('short-lived shares never issue object URLs lasting longer than the share', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), file=await f.addFile()
    const expiresAt=new Date(Date.now()+45_000).toISOString()
    const created=await f.app.inject({method:'POST',url:`/api/files/${file.id}/share`,headers:owner,payload:{validity:'custom',expiresAt}})
    success(created,'create short-lived share'); const token=publicToken(created.json().url)
    f.storage.signedOptions=[]
    const publicResponse=await f.app.inject({method:'GET',url:`/api/public/shares/${token}`})
    success(publicResponse,'fetch short-lived share')
    const payload=publicResponse.json()
    assert.ok(Date.parse(payload.expiresAt)<=Date.parse(payload.shareExpiresAt),'signed view/download expiry cannot outlive the share')
    assert.equal(f.storage.signedOptions.length,2)
    assert.ok(f.storage.signedOptions.every(options=>options && options.expiresIn>0 && options.expiresIn<=45 &&
      options.signingDate.getTime()+options.expiresIn*1000<=Date.parse(payload.shareExpiresAt)),'storage signing duration must honor share expiry')
  } finally { await f.close() }
})

test('dedicated logical-only archive route preserves both the selected object and unrelated objects', {timeout:30_000}, async () => {
  const f=await fixture()
  try {
    const owner=await f.login('alice'), stranger=await f.login('bob'), admin=await f.login('admin')
    const target=await f.addFile(), unrelated=await f.addFile(f.bobId)
    const active=await f.app.inject({method:'POST',url:`/api/trash/${target.id}/archive`,headers:owner})
    assert.ok([400,404,409].includes(active.statusCode),'active file must not be archived directly')
    const trash=await f.app.inject({method:'POST',url:'/api/files/trash',headers:owner,payload:{ids:[target.id]}})
    success(trash,'trash selected file'); assert.equal(trash.json().results[0].ok,true)
    const denied=await f.app.inject({method:'POST',url:`/api/trash/${target.id}/archive`,headers:stranger})
    assert.ok([403,404].includes(denied.statusCode),'another owner must not archive the selected file')
    const archived=await f.app.inject({method:'POST',url:`/api/trash/${target.id}/archive`,headers:owner})
    success(archived,'dedicated logical archive route'); assert.equal(archived.json().ok,true)
    assert.equal(f.storage.deleteCalls,0); assert.ok(f.storage.objects.has(target.key) && f.storage.objects.has(unrelated.key))
    const rows=await f.pool.query('SELECT id,archived_at,deleted_at FROM nodes WHERE id=ANY($1::uuid[])',[[target.id,unrelated.id]])
    assert.equal(rows.rows.length,2)
    assert.ok(rows.rows.find(row=>row.id===target.id)?.archived_at)
    assert.equal(rows.rows.find(row=>row.id===unrelated.id)?.archived_at,null)
    const restore=await f.app.inject({method:'POST',url:'/api/admin/deleted-files/restore',headers:admin,payload:{ids:[target.id]}})
    success(restore,'recover dedicated archive to trash'); assert.equal(restore.json().results[0].ok,true)
    assert.equal(f.storage.deleteCalls,0)
  } finally { await f.close() }
})
