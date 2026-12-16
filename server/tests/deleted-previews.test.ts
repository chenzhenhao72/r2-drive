import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, owner, other } from './storage-fixtures'

const dbTest = process.env.TEST_DATABASE_URL ? test : test.skip
const as = (user: string) => ({ 'x-test-user':user })

dbTest('private deleted previews check session, scope and phase without changing file or share state', async () => {
  const f = await fixture()
  try {
    const file = await f.addFile(owner.id)
    const folder = await f.addFolder(owner.id,null,true)
    const read = (path:string,user='owner')=>f.app.inject({url:path,headers:as(user)})
    const trash=`/api/trash/${file.id}/preview`, archive=`/api/admin/deleted-files/${file.id}/preview`
    const post=(url:string,payload:unknown,user='owner')=>f.app.inject({url,method:'POST',headers:as(user),payload:payload as object})
    const share=(await post(`/api/files/${file.id}/share`,{validity:'forever'})).json()
    const shareToken=new URL(share.url).pathname.split('/').at(-1)
    const publicUrl=`/api/public/shares/${shareToken}`
    assert.equal((await read(trash)).statusCode,404)
    assert.equal((await read(archive,'admin')).statusCode,404)
    assert.equal((await post('/api/files/trash',{ids:[file.id]})).json().results[0].ok,true)
    assert.equal((await f.app.inject({url:trash})).statusCode,401)
    assert.equal((await read(trash,'other')).statusCode,404)
    assert.equal((await read(`/api/trash/${folder}/preview`)).statusCode,404)
    assert.equal((await read(trash,'admin')).statusCode,200)
    assert.equal((await read(archive)).statusCode,403)
    assert.equal((await read(`/api/files/${file.id}/access`)).statusCode,404)
    const row=async()=> (await f.pool.query('SELECT * FROM nodes WHERE id=$1',[file.id])).rows[0]
    const before=await row()
    const res=await read(trash)
    assert.equal(res.statusCode,200)
    assert.equal(res.headers['cache-control'],'no-store')
    assert.equal(res.json().viewUrl,'https://storage.invalid/view')
    assert.ok(Date.parse(res.json().expiresAt)-Date.now()<=600000)
    assert.ok(!('downloadUrl' in res.json()))
    assert.deepEqual((await read(trash+'?thumbnail=1')).json(),{thumbnailUrl:null})
    assert.deepEqual(await row(),before)
    assert.equal((await read(publicUrl)).statusCode,404)
    assert.equal((await post(`/api/trash/${file.id}/archive`,{})).statusCode,200)
    const archivedBefore=await row()
    assert.equal((await read(trash)).statusCode,404)
    assert.equal((await read(archive,'admin')).statusCode,200)
    assert.deepEqual(await row(),archivedBefore)
    assert.equal((await read(publicUrl)).statusCode,404)
    assert.equal(f.storage.deleteCalls,0)
    // Legacy records flagged for incomplete physical deletion cannot be signed.
    await f.pool.query('UPDATE nodes SET purge_root_id=$1 WHERE id=$1',[file.id])
    assert.equal((await read(archive,'admin')).statusCode,404)
  } finally { await f.close() }
})

dbTest('recycle-bin folder browsing only traverses the selected owner and deletion batch', async () => {
  const f=await fixture()
  try {
    const root=await f.addFolder(owner.id)
    const child=await f.addFolder(owner.id,root)
    const member=await f.addFile(owner.id,child)
    const distinct=await f.addFile(owner.id,child,true)
    const foreign=await f.addFile(other.id,null,true)
    const moved=await f.app.inject({url:'/api/files/trash',method:'POST',headers:as('owner'),payload:{ids:[root]}})
    assert.equal(moved.json().results[0].ok,true)
    const list=(path:string,user='owner')=>f.app.inject({url:path,headers:as(user)})
    const browse=`/api/trash?scope=all&parentId=${child}`
    assert.equal((await list(browse,'other')).statusCode,404)
    const nested=(await list(browse)).json()
    assert.deepEqual(nested.items.map((item:{id:string})=>item.id),[member.id])
    assert.deepEqual(nested.breadcrumbs.map((b:{id:string})=>b.id),[root,child])
    const scoped=(await list(`/api/trash?scope=all&ownerId=${other.id}`,'admin')).json()
    assert.deepEqual(scoped.items.map((item:{id:string})=>item.id),[foreign.id])
    const ownerRoot=(await list('/api/trash')).json()
    assert.deepEqual(new Set(ownerRoot.items.map((it:{id:string})=>it.id)),new Set([root,distinct.id]))
    const archived=await f.app.inject({url:`/api/trash/${root}/archive`,method:'POST',headers:as('owner'),payload:{}})
    assert.equal(archived.statusCode,200)
    const archives=(await list('/api/admin/deleted-files?parentId=','admin')).json()
    assert.deepEqual(archives.items.map((it:{id:string})=>it.id),[root])
    const found=(await list(`/api/admin/deleted-files?parentId=&q=file-${member.id}`,'admin')).json()
    assert.deepEqual(found.items.map((it:{id:string})=>it.id),[member.id])
    const archiveNested=(await list(`/api/admin/deleted-files?parentId=${child}`,'admin')).json()
    assert.deepEqual(archiveNested.items.map((it:{id:string})=>it.id),[member.id])
    assert.deepEqual(archiveNested.breadcrumbs.map((it:{id:string})=>it.id),[root,child])
  } finally { await f.close() }
})

dbTest('deleted navigation and preview require the appropriate ACL and never sign downloads', async () => {
  const f=await fixture()
  try {
    const top=await f.addFolder(owner.id)
    const sub=await f.addFolder(owner.id,top)
    const file=await f.addFile(owner.id,sub)
    const otherFile=await f.addFile(owner.id,top)
    const addRule=async (nodeId:string,action:string,effect='ALLOW')=>f.pool.query(`INSERT INTO storage_node_rules (node_id,subject_type,subject_id,action,effect)
      VALUES ($1,'USER',$2,$3,$4)`,[nodeId,other.id,action,effect])
    const read=(url:string)=>f.app.inject({url,headers:as('other')})
    const preview=`/api/trash/${file.id}/preview`
    assert.ok((await f.app.inject({url:'/api/files/trash',method:'POST',headers:as('owner'),payload:{ids:[top]}})).json().results[0].ok)
    await addRule(sub,'trash.list')
    await addRule(otherFile.id,'files.preview')
    assert.equal((await read(`/api/trash?scope=shared&parentId=${top}`)).statusCode,404)
    const nested=(await read(`/api/trash?scope=shared&parentId=${sub}`)).json()
    assert.deepEqual(nested.breadcrumbs.map((b:{id:string})=>b.id),[sub])
    assert.deepEqual(nested.items.map((n:{id:string})=>n.id),[file.id])
    assert.ok(!nested.items[0].allowedActions.includes('files.preview'))
    assert.equal((await read(preview)).statusCode,404)
    assert.equal((await read(`/api/trash/${otherFile.id}/preview`)).statusCode,404)
    await addRule(sub,'files.preview')
    const granted=await read(preview)
    assert.equal(granted.statusCode,200)
    assert.equal(granted.json().viewUrl,'https://storage.invalid/view')
    assert.equal(Object.hasOwn(granted.json(),'downloadUrl'),false)
    await addRule(file.id,'files.preview','DENY')
    assert.equal((await read(preview)).statusCode,404)
  } finally { await f.close() }
})
