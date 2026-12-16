import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applyFixtureMigrations } from './drive-migrations'

const url = process.env.TEST_DATABASE_URL
test('permission policy unions roles, inherits folder rules, and applies any explicit deny without exposing siblings', { skip: !url }, async () => {
  const schema = 'policy_' + randomUUID().replaceAll('-', '')
  const host = new Pool({connectionString:url})
  const db = new Pool({connectionString:url,options:'-c search_path='+schema})
  try {
    await host.query('CREATE SCHEMA ' + schema)
    await applyFixtureMigrations(db)
    const owner=randomUUID(), viewer=randomUUID(), browse=randomUUID(), download=randomUUID(), folder=randomUUID(), item=randomUUID(), sibling=randomUUID()
    await db.query("INSERT INTO roles (id,name) VALUES ($1,'review'),($2,'download')", [browse,download])
    await db.query("INSERT INTO users (id,username,role_id,role,password_hash) VALUES ($1,'owner',NULL,'USER','test'),($2,'viewer',$3,'USER','test')", [owner,viewer,browse])
    await db.query('INSERT INTO storage_user_roles (user_id,role_id) VALUES ($1,$2)', [viewer,download])
    await db.query("INSERT INTO nodes (id,owner_id,parent_id,kind,name) VALUES ($1,$2,NULL,'folder','project'),($3,$2,$1,'file','review.jpg'),($4,$2,NULL,'file','unrelated.jpg')", [folder,owner,item,sibling])
    await db.query("INSERT INTO storage_node_rules VALUES ($1,'ROLE',$2,'files.list','ALLOW'),($1,'ROLE',$3,'files.download','ALLOW')", [folder,browse,download])
    const has = async (key:string,node:string) => (await db.query('SELECT storage_has_permission($1,$2,$3,$4) AS yes',[viewer,key,owner,node])).rows[0].yes
    assert.equal(await has('files.list',item),true)
    assert.equal(await has('files.download',item),true)
    assert.equal(await has('files.list',sibling),false)
    await db.query("INSERT INTO storage_user_rules VALUES ($1,'files.download','all','DENY')",[viewer])
    assert.equal(await has('files.download',item),false)
    assert.equal(await has('files.list',item),true)
  } finally {
    await db.end()
    await host.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE').finally(()=>host.end())
  }
})

test('003→004 preserves existing role isolation, historical public URLs, and multipart attribution', { skip: !url }, async () => {
  const {readFile}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const schema='policy_upgrade_'+randomUUID().replaceAll('-','')
  const host=new Pool({connectionString:url})
  const db=new Pool({connectionString:url,options:'-c search_path='+schema})
  const migrate=async (name:string)=>db.query(await readFile(join(__dirname,'../migrations',name),'utf8'))
  try {
    await host.query('CREATE SCHEMA '+schema)
    for(const name of ['001_initial.sql','002_purge_state.sql','003_accounts_retention.sql']) await migrate(name)
    const user=randomUUID(), owner=randomUUID(), role=randomUUID(), file=randomUUID(), share=randomUUID(), upload=randomUUID(), thumbnail=randomUUID()
    await db.query("INSERT INTO roles (id,name) VALUES ($1,'existing role')",[role])
    await db.query("INSERT INTO users (id,username,role_id,role,password_hash) VALUES ($1,'existing',$3,'USER','test'),($2,'owner',NULL,'USER','test')",[user,owner,role])
    await db.query("INSERT INTO nodes (id,owner_id,kind,name) VALUES ($1,$2,'file','retained.jpg')",[file,owner])
    await db.query("INSERT INTO shares (id,node_id,token,share_expires_at) VALUES ($1,$2,'old-url', '2126-01-01T00:00:00Z')",[share,file])
    await db.query(`INSERT INTO uploads (id,owner_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status)
      VALUES ($1,$2,'a.jpg','image/jpeg',100,'fixture/objects/a.jpg','multipart','UPLOADING'),
      ($3,$2,'a.jpg','image/jpeg',100,'fixture/thumbnails/a.jpg','','THUMBNAIL_PENDING')`,[upload,user,thumbnail])
    await migrate('004_permissions.sql')
    const has=async (action:string,ownerId:string,nodeId:string|null)=>
      (await db.query('SELECT storage_has_permission($1,$2,$3,$4) AS allowed',[user,action,ownerId,nodeId])).rows[0].allowed
    assert.equal(await has('files.upload',user,null),true)
    assert.equal(await has('files.preview',owner,file),false)
    assert.equal(await has('archive.usage',user,null),true)
    assert.equal(await has('archive.list',user,null),false)
    assert.deepEqual((await db.query("SELECT token,created_by,share_expires_at::date::text AS expiry FROM shares WHERE id=$1",[share])).rows[0],
      {token:'old-url',created_by:null,expiry:'2126-01-01'})
    const tracked=(await db.query('SELECT id,created_by FROM uploads')).rows
    assert.equal(tracked.find(row=>row.id===upload).created_by,user)
    assert.equal(tracked.find(row=>row.id===thumbnail).created_by,null)
  } finally {
    await db.end()
    await host.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE').finally(()=>host.end())
  }
})
