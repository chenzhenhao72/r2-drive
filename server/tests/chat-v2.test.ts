import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { Pool } from 'pg'
import { fixtureMigrations } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerChat, chatV2For } from '../src/chat'

import { registerChatMedia, type ChatStore } from '../src/chat-media'

const legacy = '102_chat_device.sql'
async function fixture(t: TestContext, upgrade = true, historicalStore = false) {
  const url = new URL(process.env.TEST_DATABASE_URL!)
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname) && url.pathname === '/self_storage_test'
    && !url.searchParams.has('host') && !url.searchParams.has('hostaddr'))
  const root = new Pool({connectionString:url.href})
  const schema = 'chat_v2_' + randomUUID().replaceAll('-','')
  await root.query('CREATE SCHEMA '+schema)
  const db = new Pool({connectionString:url.href, options:'-c search_path='+schema})
  const app = Fastify()
  const {CHAT_V2_USERS,CHAT_V2_ENABLED} = process.env
  t.after(async () => {
    for (const [k,v] of Object.entries({CHAT_V2_USERS,CHAT_V2_ENABLED})) {
      if (v === undefined) delete process.env[k]; else process.env[k]=v
    }
    await app.close(); await db.end()
    try { await root.query('DROP SCHEMA '+schema+' CASCADE') } finally { await root.end() }
  })
  process.env.CHAT_V2_USERS=' alice, 10000000000 '
  process.env.CHAT_V2_ENABLED='false'
  const migrate=async (name:string)=>db.query(await readFile(join(__dirname,'../migrations',name),'utf8'))
  for (const name of await fixtureMigrations()) if (upgrade || name !== legacy) await migrate(name)
  const user=async (name:string) => {
    const id=randomUUID(), sid=id.replaceAll('-','')+'b'.repeat(11)
    await db.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,'test','USER')",[id,name])
    await db.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'csrf',now()+interval '1 hour')",[sid,id])
    return {id,sid,headers:{cookie:'storage_session='+sid,'x-csrf-token':'csrf'}}
  }
  const a=await user('alice'), b=await user('10000000000'), c=await user('outsider')
  await registerAuth(app,db)
  await registerChat(app,db,{enabled:true,uploadsEnabled:historicalStore,claimAttachment:async()=>assert.fail('device used attachment store')})
  if (historicalStore) {
    const trap=new Proxy({} as ChatStore,{get:()=>()=>assert.fail('unexpected storage access')})
    registerChatMedia(app,db,trap,trap)
  }
  const call=(who:typeof a, path:string, body?:object)=>app.inject({method:body?'POST':'GET',url:'/api/chat'+path,
    headers:who.headers,...(body?{payload:body}:{})})
  const ok=async(who:typeof a,path:string,body?:object)=>{
    const r=await call(who,path,body); assert.equal(r.statusCode,200,r.body); return r.json()
  }
  const link=async(peer=b)=>{
    const {id}=await ok(a,'/requests',{username:peer===b?'10000000000':'outsider'})
    await ok(peer,'/requests/'+id+'/respond',{accept:true});return id as string
  }
  return {db,a,b,c,user,migrate,call,ok,link}
}

test('actor gate, literal bounded discovery, phone masking and relationship status',async t=>{
  const {a,b,c,db,user,ok,call}=await fixture(t)
  assert.equal(chatV2For('ali'),false)
  assert.equal((await ok(a,'/friends')).v2Enabled,true)
  assert.equal((await ok(c,'/friends')).v2Enabled,false)
  assert.equal((await call(c,'/search?q=alice')).statusCode,404)
  assert.equal((await call(c,'/requests',{userId:b.id})).statusCode,404)
  const status=async(who:typeof a,q:string)=>(await ok(who,'/search?q='+encodeURIComponent(q))).items
  assert.deepEqual(await status(a,'0000'),[{id:b.id,username:'100****0000',status:'none'}])
  for(const one of ['a','  😀  ']) assert.equal((await call(a,'/search?q='+encodeURIComponent(one))).statusCode,400)
  await user('😀猫')
  assert.equal((await status(a,'😀猫'))[0].username,'😀猫')
  await user('literal%_name')
  assert.equal((await status(b,'%_'))[0].username,'literal%_name')
  assert.deepEqual(await status(b,'ali%'),[])
  for (let i=0;i<12;i++) await user('bulk'+i)
  assert.equal((await status(a,'bulk')).length,10)
  const {id}=await ok(a,'/requests',{userId:b.id})
  assert.equal((await status(a,'100'))[0].status,'outgoing')
  assert.equal((await status(b,'ali'))[0].status,'incoming')
  await ok(b,'/requests/'+id+'/respond',{accept:true})
  assert.equal((await status(a,'100'))[0].status,'accepted')
  await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[b.id])
  assert.deepEqual(await status(a,'100'),[])
  assert.deepEqual(await status(a,'alice'),[])
  let limited=false
  for(let i=0;i<100 && !limited;i++) limited=(await call(a,'/search?q=bulk')).statusCode===429
  assert.ok(limited)
  process.env.CHAT_V2_ENABLED='true'
  assert.equal((await ok(c,'/friends')).v2Enabled,true)
})

test('device delivery, visible badges and distinct seen/open receipts',async t=>{
  const {a,b,c,db,ok,call,link}=await fixture(t)
  const cid=await link(), p='/conversations/'+cid
  const friend=async()=>(await ok(b,'/friends')).friends[0]
  const text=await ok(a,p+'/messages',{clientId:randomUUID(),text:'hello',burnAfterSeconds:90})
  const data=Buffer.alloc(256*1024+1,42), sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest()
  const chunks=[data.subarray(0,-1),data.subarray(-1)]
  const digest=sha(Buffer.concat(chunks.map(sha))).toString('hex')
  const device={name:'x.png',mimeType:'image/png',sizeBytes:data.length,digest}
  // Match the worker's domain-separated chunk hashes, including the short final chunk.
  const proof=sha(Buffer.concat(chunks.map(chunk=>sha(Buffer.concat([Buffer.from([1]),chunk])))))
  const receiptCommitment=sha(proof).toString('hex'), ack={proof:proof.toString('hex')}
  const body={clientId:randomUUID(),device:{...device,receiptCommitment},burnAfterSeconds:90}
  for (const value of [undefined,receiptCommitment.toUpperCase(),'f'.repeat(63),'z'.repeat(64)])
    assert.equal((await call(a,p+'/messages',{...body,device:{...device,receiptCommitment:value}})).statusCode,400)
  for(const bad of [{...device,digest:'z'.repeat(64)},{...device,name:'../x.png'},{...device,sizeBytes:0},{...device,sizeBytes:512*1024**2+1},{...device,mimeType:'text/html'},{...device,mimeType:'image/svg+xml'},{...device,name:'x.svg'}])
    assert.equal((await call(a,p+'/messages',{...body,device:{...bad,receiptCommitment}})).statusCode,400)
  const msg=await ok(a,p+'/messages',body)
  assert.deepEqual(await ok(a,p+'/messages',body),msg)
  assert.equal((await db.query('SELECT 1 FROM chat_attachments')).rowCount,0)
  assert.equal((await friend()).unreadCount,1)
  assert.equal((await friend()).preview,'hello')
  const pending='/device/pending', delivered=p+'/messages/'+msg.id+'/delivered'
  assert.deepEqual((await ok(b,pending)).items,[{id:msg.id,conversationId:cid,senderId:a.id,...device,deliveredAt:null}])
  assert.deepEqual((await ok(a,pending)).items,(await ok(b,pending)).items)
  const privateValues=new RegExp([receiptCommitment,ack.proof,'commitment','proof'].join('|'),'i')
  for (const who of [a,b]) for (const path of [p+'/messages','/friends',pending])
    assert.doesNotMatch(JSON.stringify(await ok(who,path)),privateValues)
  assert.equal((await db.query('SELECT device_receipt_commitment FROM chat_messages WHERE id=$1',[msg.id])).rows[0].device_receipt_commitment,receiptCommitment)
  await assert.rejects(db.query('UPDATE chat_messages SET device_receipt_commitment=upper(device_receipt_commitment) WHERE id=$1',[msg.id]),{code:'23514'})
  await assert.rejects(db.query('UPDATE chat_messages SET device_receipt_commitment=NULL WHERE id=$1',[msg.id]),{code:'23514'})
  await assert.rejects(db.query('UPDATE chat_messages SET device_receipt_commitment=$2 WHERE id=$1',[text.id,receiptCommitment]),{code:'23514'})
  for (const invalid of [{},{proof:'bad'},{proof:digest},{proof:receiptCommitment},{proof:'0'.repeat(64)}]) {
    const denied=await call(b,delivered,invalid)
    assert.ok(denied.statusCode>=400 && denied.statusCode<500)
    assert.doesNotMatch(denied.body,privateValues)
  }
  assert.equal((await db.query('SELECT delivered_at FROM chat_messages WHERE id=$1',[msg.id])).rows[0].delivered_at,null)
  assert.equal((await call(a,delivered,ack)).statusCode,404)
  process.env.CHAT_V2_ENABLED='true'
  assert.equal((await call(c,delivered,ack)).statusCode,404)
  assert.equal((await call({...b,headers:{...b.headers,'x-csrf-token':'wrong'}},delivered,ack)).statusCode,403)
  const receipts=async(action:'read'|'seen',...messageIds:string[])=>{
    const response=await ok(b,p+'/'+action,{messageIds})
    assert.equal(new Date(response.serverTime).toISOString(),response.serverTime)
    for (const receipt of response.receipts) if (receipt.readAt) assert.ok(Date.parse(receipt.readAt)<=Date.parse(response.serverTime))
    return response.receipts
  }
  assert.deepEqual(await receipts('read',msg.id),[])
  const seen=(...ids:string[])=>receipts('seen',...ids)
  const receipt=await seen(text.id,msg.id)
  assert.deepEqual(receipt.map((r:any)=>r.id),[text.id])
  assert.equal(receipt[0].seenAt,receipt[0].readAt)
  assert.equal(Date.parse(receipt[0].expiresAt)-Date.parse(receipt[0].readAt),90_000)
  assert.equal((await friend()).unreadCount,0)
  const delivery=await Promise.all([ok(b,delivered,ack),ok(b,delivered,ack)])
  assert.deepEqual(delivery[0],delivery[1])
  assert.doesNotMatch(JSON.stringify(delivery),privateValues)
  for (const invalid of [{},{proof:'0'.repeat(64)}]) {
    const retry=await call(b,delivered,invalid)
    assert.ok(retry.statusCode>=400 && retry.statusCode<500)
  }
  assert.deepEqual(await ok(b,delivered,ack),delivery[0])
  assert.deepEqual((await ok(b,pending)).items,[])
  assert.equal((await friend()).unreadCount,1)
  const [r]=await seen(msg.id)
  assert.ok(r.seenAt); assert.equal(r.readAt,null);assert.equal(r.expiresAt,null)
  assert.deepEqual(await seen(msg.id),[r])
  assert.equal((await friend()).unreadCount,0)
  const m=(await ok(b,p+'/messages')).messages[1]
  assert.equal(m.media.url,'');assert.equal(m.media.deviceDigest,digest);assert.ok(m.media.deliveredAt)
  assert.equal(m.seenAt,r.seenAt)
  assert.ok((await receipts('read',msg.id))[0].expiresAt)
  await db.query("UPDATE chat_messages SET expires_at=now()-interval '1 second' WHERE id=$1",[msg.id])
  assert.equal((await call(b,delivered,ack)).statusCode,404)
  assert.deepEqual(await seen(msg.id),[])
  const fresh=await ok(a,p+'/messages',{...body,clientId:randomUUID()})
  await ok(b,p+'/clear',{})
  assert.deepEqual((await ok(b,pending)).items,[])
  assert.equal((await call(b,p+'/messages/'+fresh.id+'/delivered',ack)).statusCode,404)
  assert.equal((await friend()).lastMessageAt,null)
  const boundary=await ok(a,p+'/messages',{clientId:randomUUID(),device:{...body.device,sizeBytes:512*1024**2}})
  await assert.rejects(db.query('UPDATE chat_messages SET size_bytes=size_bytes+1 WHERE id=$1',[boundary.id]),{code:'23514'})
})

test('upgrade preserves historical content and does not invent unread badges or burn timers',async t=>{
  const {a,b,db,ok,link,migrate}=await fixture(t,false)
  const id=await link(), msg=randomUUID()
  await db.query(`WITH r AS (INSERT INTO chat_send_receipts(id,conversation_id,sender_id,client_id)
    VALUES($1,$2,$3,$4) RETURNING *) INSERT INTO chat_messages(id,seq,conversation_id,sender_id,kind,text_content,burn_after_seconds)
    SELECT id,seq,conversation_id,sender_id,'text','old',10 FROM r`,[msg,id,a.id,randomUUID()])
  await migrate(legacy)
  const before=(await ok(b,'/friends')).friends[0]
  assert.equal(before.unreadCount,0);assert.equal(before.preview,'old');assert.ok(before.lastMessageAt)
  const row=(await ok(b,'/conversations/'+id+'/messages')).messages[0]
  assert.equal(row.readAt,null);assert.equal(row.expiresAt,null)
  await ok(a,'/conversations/'+id+'/messages',{clientId:randomUUID(),text:'new'})
  assert.equal((await ok(b,'/friends')).friends[0].unreadCount,1)
})

test('pending pages advance past stalled transfers and exclude cleared or inactive peers',async t=>{
  const {a,b,c,db,ok,call,link}=await fixture(t)
  const cid=await link(), path='/conversations/'+cid, device={name:'x.png',mimeType:'image/png',sizeBytes:1,digest:'b'.repeat(64),receiptCommitment:'c'.repeat(64)}
  const ids:string[]=[]
  for(let i=0;i<53;i++) ids.push((await ok(a,path+'/messages',{clientId:randomUUID(),device})).id)
  const pending=async(who:typeof a)=>(await ok(who,'/device/pending')).items.map((r:{id:string})=>r.id)
  assert.deepEqual(await pending(b),ids.slice(0,50))
  assert.deepEqual(await pending(a),ids.slice(0,50),'sender session must not consume recipient cursor')
  const later=await ok(a,path+'/messages',{clientId:randomUUID(),device})
  assert.deepEqual(await pending(b),ids.slice(50),'new work does not extend current sweep')
  assert.deepEqual(await pending(b),ids.slice(0,50))
  assert.deepEqual(await pending(b),[...ids.slice(50),later.id])
  process.env.CHAT_V2_ENABLED='true'
  assert.deepEqual(await pending(c),[])
  await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[a.id])
  assert.deepEqual(await pending(b),[])
  const delivered=path+'/messages/'+later.id+'/delivered'
  assert.equal((await call(b,delivered,{})).statusCode,404)
  await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[a.id])
  await ok(a,path+'/clear',{})
  assert.deepEqual(await pending(b),[])
  assert.equal((await call(b,delivered,{})).statusCode,404)
  await db.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE id=$1",[b.sid])
  assert.equal((await call(b,'/device/pending')).statusCode,401)
})

test('roster sorts by latest visible message, not receipt activity; seen media waits for open',async t=>{
  const {a,b,c,db,ok,link}=await fixture(t)
  const one=await link(), two=await link(c)
  const p='/conversations/'+one, q='/conversations/'+two, node=randomUUID()
  await db.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','snap.png','image/png',1,'fixture')",[node,b.id])
  const image=await ok(b,p+'/messages',{clientId:randomUUID(),nodeId:node,burnAfterSeconds:10})
  await ok(c,q+'/messages',{clientId:randomUUID(),text:'later'})
  const [receipt]=(await ok(a,p+'/seen',{messageIds:[image.id]})).receipts
  assert.ok(receipt.seenAt);assert.equal(receipt.readAt,null);assert.equal(receipt.expiresAt,null)
  const friends=(await ok(a,'/friends')).friends
  assert.deepEqual(friends.map((r:{id:string})=>r.id),[c.id,b.id])
  assert.deepEqual(friends.map((r:{unreadCount:number})=>r.unreadCount),[1,0])
  assert.ok(Date.parse(friends[0].lastMessageAt)>=Date.parse(friends[1].lastMessageAt))
  assert.ok((await ok(a,p+'/read',{messageIds:[image.id]})).receipts[0].expiresAt)
  await ok(a,q+'/clear',{})
  const after=(await ok(a,'/friends')).friends
  assert.equal(after[1].preview,'');assert.equal(after[1].unreadCount,0);assert.equal(after[1].lastMessageAt,null)
})

test('canary with a configured historical store rejects every v2 upload entry point',async t=>{
  const {a,c,ok,call,link,db}=await fixture(t,true,true)
  const cid=await link(), base='/conversations/'+cid, uploadId=randomUUID()
  assert.equal((await ok(a,'/friends')).uploadsEnabled,false)
  assert.equal((await ok(c,'/friends')).uploadsEnabled,true)
  for(const suffix of ['','/'+uploadId+'/part','/'+uploadId+'/complete']) {
    assert.equal((await call(a,base+'/uploads'+suffix,{filename:'x.png',mimeType:'image/png',sizeBytes:10})).statusCode,404)
  }
  assert.equal((await call(a,base+'/messages',{clientId:randomUUID(),attachmentId:uploadId})).statusCode,404)
  const msg=await ok(a,base+'/messages',{clientId:randomUUID(),device:{name:'x.png',mimeType:'image/png',sizeBytes:10,digest:'0'.repeat(64),receiptCommitment:'1'.repeat(64)}})
  assert.equal((await call(a,base+'/messages/'+msg.id+'/media')).statusCode,404)
  assert.equal((await db.query('SELECT 1 FROM chat_attachments')).rowCount,0)
})

test('badge eligibility is captured for the recipient at send time during a canary',async t=>{
  const {a,c,ok,link}=await fixture(t)
  const id=await link(c), path='/conversations/'+id+'/messages'
  await ok(a,path,{clientId:randomUUID(),text:'before recipient rollout'})
  await ok(c,path,{clientId:randomUUID(),text:'to an enabled recipient'})
  process.env.CHAT_V2_ENABLED='true'
  assert.equal((await ok(c,'/friends')).friends[0].unreadCount,0)
  assert.equal((await ok(a,'/friends')).friends[0].unreadCount,1)
  await ok(a,path,{clientId:randomUUID(),text:'after recipient rollout'})
  assert.equal((await ok(c,'/friends')).friends[0].unreadCount,1)
})

test('empty pending polls preserve the cursor row version, even when unrelated receipts advance',async t=>{
  const {a,b,ok,link,db}=await fixture(t)
  const cid=await link(), pending='/device/pending'
  const version=async()=>(await db.query('SELECT xmin::text AS version FROM chat_device_poll WHERE session_id=$1',[b.sid])).rows[0].version
  assert.deepEqual((await ok(b,pending)).items,[])
  const first=await version()
  await ok(a,'/conversations/'+cid+'/messages',{clientId:randomUUID(),text:'not a transfer'})
  const polls=await Promise.all([ok(b,pending),ok(b,pending)])
  assert.deepEqual(polls.map(p=>p.items),[[],[]])
  assert.equal(await version(),first)
})
