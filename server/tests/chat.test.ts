import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import argon2 from 'argon2'
import Fastify from 'fastify'
import { applyFixtureMigrations } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerChat, purgeChatMessages } from '../src/chat'

test('chat consent, per-sender read timers, private clear, dedupe and content expiry', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  const host = new Pool({connectionString:process.env.TEST_DATABASE_URL})
  const schema = 'chat_' + randomUUID().replaceAll('-', '')
  await host.query(`CREATE SCHEMA ${schema}`)
  const db = new Pool({connectionString:process.env.TEST_DATABASE_URL, options:`-c search_path=${schema}`})
  const app = Fastify()
  try {
    await applyFixtureMigrations(db)
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const pass = await argon2.hash('Test fixture only')
    for (const [i,name] of ['alice','bob','admin'].entries()) await db.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',[ids[i],name,pass,i===2?'ADMIN':'USER'])
    await registerAuth(app, db)
    await registerChat(app, db, {enabled:true, uploadsEnabled:false})
    const login = async (username:string) => {
      const r=await app.inject({method:'POST',url:'/api/auth/login',payload:{username,password:'Test fixture only'}})
      assert.equal(r.statusCode,200)
      return {cookie:String(r.headers['set-cookie']).split(';')[0],'x-csrf-token':r.json().csrfToken}
    }
    const a=await login('alice'), a2=await login('alice'), b=await login('bob'), c=await login('admin')
    const call=(headers:typeof a, method:'GET'|'POST'|'PATCH', path:string, payload?:object)=>app.inject({method,url:'/api/chat'+path,headers,...(payload ? {payload} : {})})
    assert.equal((await call(a,'POST','/requests',{username:'alice'})).statusCode,400)
    assert.equal((await call(a,'POST','/requests',{username:'bob'})).statusCode,200)
    const rid=(await call(b,'GET','/friends')).json().incoming[0].id
    const p='/conversations/'+rid
    assert.equal((await call(a,'POST','/requests/'+rid+'/respond',{accept:true})).statusCode,404)
    assert.equal((await call(a,'POST',p+'/messages',{clientId:randomUUID(),text:'early'})).statusCode,404)
    assert.equal((await call(b,'POST','/requests/'+rid+'/respond',{accept:true})).statusCode,200)
    assert.equal((await call(c,'GET',p+'/messages')).statusCode,404)
    assert.equal((await call(a,'PATCH',p+'/settings',{retentionSeconds:600})).statusCode,200)
    const unsupported=randomUUID()
    await db.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','clip.mkv','video/x-matroska',10,'fixture')",[unsupported,ids[0]])
    assert.equal((await call(a,'POST',p+'/messages',{clientId:randomUUID(),nodeId:unsupported})).statusCode,400)
    const clientId=randomUUID()
    const send=await call(a,'POST',p+'/messages',{clientId,text:'timer'})
    assert.equal(send.statusCode,200)
    const timed=send.json()
    const list=async (u:typeof a) => (await call(u,'GET',p+'/messages')).json().messages
    assert.equal((await list(b))[0].expiresAt,null)
    assert.deepEqual((await call(a,'POST',p+'/read',{messageIds:[timed.id]})).json().receipts,[])
    const read=() => call(b,'POST',p+'/read',{messageIds:[timed.id]})
    const [one,two]=await Promise.all([read(),read()])
    assert.deepEqual(one.json().receipts,two.json().receipts)
    const receipt=one.json().receipts[0]
    assert.equal(Date.parse(receipt.expiresAt)-Date.parse(receipt.readAt),600_000)
    const listener=await app.listen({host:'127.0.0.1',port:0})
    const controller=new AbortController()
    let stable: {id:string;seq:string}
    try {
      const response=await fetch(listener+'/api/chat/events',{headers:{cookie:a.cookie},signal:controller.signal})
      assert.match(response.headers.get('content-type') ?? '',/text\/event-stream/)
      const reader=response.body!.getReader()
      const chunks=async()=>new TextDecoder().decode((await reader.read()).value)
      assert.match(await chunks(),/data: change/)
      stable=(await call(b,'POST',p+'/messages',{clientId:randomUUID(),text:'keep'})).json()
      assert.match(await chunks(),/data: change/)
    } finally { controller.abort() }
    assert.equal((await list(a)).find((m:any)=>m.id===stable.id).burnAfterSeconds,null)
    assert.equal((await call(a2,'POST',p+'/clear')).statusCode,200)
    assert.deepEqual(await list(a),[])
    assert.equal((await list(b)).length,2)
    assert.deepEqual((await call(a,'POST',p+'/messages',{clientId,text:'timer'})).json(),timed)
    assert.deepEqual(await list(a),[])
    const fresh=(await call(b,'POST',p+'/messages',{clientId:randomUUID(),text:'after clear'})).json()
    assert.deepEqual((await list(a)).map((m:any)=>m.id),[fresh.id])
    await db.query("UPDATE chat_messages SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[timed.id])
    assert.equal((await list(b)).some((m:any)=>m.id===timed.id),false)
    await purgeChatMessages(db)
    assert.equal((await db.query('SELECT 1 FROM chat_messages WHERE id=$1',[timed.id])).rowCount,0)
    await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[ids[1]])
    assert.equal((await call(a,'GET',p+'/messages')).statusCode,404)
  } finally {
    await app.close()
    await db.end()
    await host.query(`DROP SCHEMA ${schema} CASCADE`)
    await host.end()
  }
})
