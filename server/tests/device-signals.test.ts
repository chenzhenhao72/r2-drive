import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID,createHmac} from 'node:crypto'
import Fastify from 'fastify'
import {Pool} from 'pg'
import {registerAuth} from '../src/auth'
import {registerChat} from '../src/chat'
import {registerDeviceSignals} from '../src/device-signals'
import {applyFixtureMigrations} from './drive-migrations'
test('signaling is ephemeral, restricted to both active participants and the correct device/direction',async t=>{
  const url=new URL(process.env.TEST_DATABASE_URL!)
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname) && url.pathname==='/self_storage_test')
  const schema='signals_'+randomUUID().replaceAll('-','')
  const root=new Pool({connectionString:url.href})
  await root.query('CREATE SCHEMA '+schema)
  const db=new Pool({connectionString:url.href,options:'-c search_path='+schema});const app=Fastify()
  const env={CHAT_V2_ENABLED:'true',CHAT_TURN_URLS:'turn:127.0.0.1:3478',CHAT_TURN_SECRET:'test-only-secret-'+'x'.repeat(40)}
  const saved={...process.env}
  Object.assign(process.env,env)
  t.after(async()=>{for(const k of Object.keys(env)){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}
    await app.close();await db.end();await root.query('DROP SCHEMA '+schema+' CASCADE');await root.end()})
  await applyFixtureMigrations(db)
  const user=async(name:string)=>{
    const id=randomUUID(),sid=id.replaceAll('-','')+'a'.repeat(11),device=randomUUID()
    await db.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,'fixture','USER')",[id,name])
    await db.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'testcsrf',now()+interval '1 hour')",[sid,id])
    return {id,device,headers:{cookie:'storage_session='+sid,'x-csrf-token':'testcsrf'}}
  }
  await registerAuth(app,db);await registerChat(app,db,{enabled:true,uploadsEnabled:false});registerDeviceSignals(app,db)
  const [a,b,c]=await Promise.all(['alice','bob','chris'].map(user))
  type Actor=typeof a
  const call=(x:Actor,path:string,body?:object)=>app.inject({method:body?'POST':'GET',url:'/api/chat'+path,headers:x.headers,...(body?{payload:body}:{})})
  const get=(x:Actor)=>call(x,'/device/signals?device='+x.device)
  assert.deepEqual((await get(a)).json().iceServers,[])
  const conversation=(await call(a,'/requests',{userId:b.id})).json().id
  await call(b,'/requests/'+conversation+'/respond',{accept:true})
  const path='/conversations/'+conversation+'/messages'
  const notes=[]
  for(let n=0;n<3;n++)notes.push((await call(a,path,{clientId:randomUUID(),text:'note '+n})).json().id)
  const unread=async()=>(await call(b,'/friends')).json().friends[0].unreadCount
  assert.equal(await unread(),3)
  await call(b,'/conversations/'+conversation+'/seen',{messageIds:[notes[1]]})
  assert.equal(await unread(),2)
  const id=(await call(a,path,{clientId:randomUUID(),device:{mimeType:'image/jpeg',name:'image.jpg',sizeBytes:2000,digest:'0'.repeat(64),receiptCommitment:'f'.repeat(64)}})).json().id
  const emit=(x:Actor,type:string,more:object={})=>call(x,'/device/signals',{device:x.device,type,messageId:id,...more})
  const ice=(await get(b)).json().iceServers[0]
  assert.equal(ice.credential,createHmac('sha1',env.CHAT_TURN_SECRET).update(ice.username).digest('base64'))
  assert.ok(Math.abs(Number(ice.username.split(':')[0])-Date.now()/1000-600)<3)
  assert.deepEqual((await get(c)).json().iceServers,[])
  assert.equal((await emit(c,'hello')).statusCode,404)
  assert.equal((await emit(a,'hello')).statusCode,404)
  assert.equal((await emit(b,'hello')).statusCode,200)
  assert.deepEqual((await get(a)).json().signals,[{type:'hello',messageId:id,fromDevice:b.device}])
  assert.deepEqual((await get(a)).json().signals,[])
  assert.equal((await emit(b,'hello',{content:'not accepted'})).statusCode,400)
  assert.equal((await call(c,'/device/available',{ids:[id]})).json().items.length,0)
  await emit(b,'hello')
  await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[b.id])
  assert.deepEqual((await get(a)).json().signals,[])
  const blocked=(await call(a,'/device/available',{ids:[id]})).json();assert.deepEqual(blocked.unavailable,[id]);assert.deepEqual(blocked.items,[])
})
