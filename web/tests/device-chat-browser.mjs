import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const chunk = 256 * 1024, size = chunk * 3 + 17
const data = Buffer.from(Array.from({length:size}, (_, i) => i % 251))
const sha = bytes => createHash('sha256').update(bytes).digest()
const hashes = []
for (let i = 0; i < size; i += chunk) hashes.push(sha(data.subarray(i, i + chunk)))
const digest = sha(Buffer.concat(hashes)).toString('hex')
const tagged=[]
for (let i=0;i<size;i+=chunk) tagged.push(sha(Buffer.concat([Buffer.of(1),data.subarray(i,i+chunk)])))
const proof=sha(Buffer.concat(tagged)).toString('hex'), commitment=sha(Buffer.from(proof,'hex')).toString('hex')
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('two browser peers: durable outbox, verified resume, delivery, account isolation and cleanup', {timeout:90000}, async t => {
  const server = await createServer({root:fileURLToPath(new URL('../', import.meta.url)), server:{host:'127.0.0.1',port:0},logLevel:'silent'})
  await server.listen()
  t.after(() => server.close())
  const origin = server.resolvedUrls.local[0]
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(chrome) ? chrome : undefined)})
  t.after(() => browser.close())
  const id = randomUUID(), conversationId = randomUUID()
  const posts = [], queues = new Map(), registered = new Map(), frames = [], requests = []
  let failPoll = false, swapActor = false, offlineB = false, receiptAttempts=0
  let item, accept = false, visible = true, blocked = false, expiresAt = null, deliveries = 0, rejected = 0, omitPage = false
  async function counts(page, user) {
    return page.evaluate(async user=>{
      const read = r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)})
      const db=await read(indexedDB.open('device-chat-v2:'+user))
      const result=await Promise.all(['rows','chunks','manifests'].map(name=>read(db.transaction(name).objectStore(name).count())))
      db.close();return result
    },user)
  }
  async function pageFor(user) {
    const page = await browser.newPage()
    await page.exposeFunction('frame', (side, length, value) => { frames.push({side,length,value}) })
    await page.route('**/device-test', r => r.fulfill({contentType:'text/html',body:'<!doctype html>'}))
    await page.route('**/api/**', async r => {
      const u = new URL(r.request().url()), path = u.pathname, body = r.request().postDataJSON()
      requests.push([user,path])
      const json = (value,status=200) => r.fulfill({json:value,status})
      if (user==='b' && offlineB) return json({},503)
      if (path === '/api/auth/me') return json({user:{id:user},csrfToken:user})
      if (body && r.request().headers()['x-csrf-token'] !== user) return json({},403)
      if (path.endsWith('/messages')) {
        if (body.device.name==='denied.png') {rejected++;return json({error:'no permission'},403)}
        assert.equal(body.device.receiptCommitment,commitment)
        assert.ok(!JSON.stringify(body).includes(proof))
        posts.push(body)
        item = {id,conversationId,senderId:'a',...body.device,deliveredAt:null}
        return accept ? json({id,seq:'1'}) : json({},503)
      }
      if (path.endsWith('/delivered')) {
        assert.deepEqual(body,{proof})
        if (++receiptAttempts===1) return json({},503)
        deliveries++;item.deliveredAt=new Date().toISOString();return json({deliveredAt:item.deliveredAt})
      }
      if (path.endsWith('/available')) return json({serverTime:new Date().toISOString(),items:visible && !blocked ? body.ids.map(id=>({id,expiresAt,deliveredAt:item?.deliveredAt??null})) : [],unavailable:blocked ? body.ids : []})
      if (path.endsWith('/pending')) return json({items:!omitPage && visible && item && !item.deliveredAt ? [item] : []})
      if (path.endsWith('/signals')) {
        if (!body) {
          if (failPoll && user==='a') {failPoll=false;return json({error:'sensitive diagnostic value'},503)}
          const dev = u.searchParams.get('device')
          registered.set(dev,user)
          const signals = queues.get(dev) || []; queues.set(dev,[])
          return json({serverTime:new Date().toISOString(),actorId:swapActor && user==='a' ? 'other' : user,signals,iceServers:[]})
        }
        assert.ok(!JSON.stringify(body).includes(proof))
        assert.equal(registered.get(body.device),user)
        if (body.type==='offer') { assert.match(body.sdp,/a=candidate:/);assert.ok(body.toDevice);omitPage=true }
        if (body.type==='hello') assert.equal(body.toDevice,undefined)
        if (body.type==='answer') { assert.match(body.sdp,/a=candidate:/);assert.ok(body.toDevice) }
        for (const [dev,owner] of registered) if (owner !== user && (!body.toDevice || body.toDevice === dev)) {
          queues.get(dev).push({...body,fromDevice:body.device})
        }
        return json({})
      }
      return json({},404)
    })
    await page.goto(origin+'device-test')
    return page
  }
  async function boot(page,user,interrupt=false) {
    await page.evaluate(async ({user,interrupt})=>{
      const {createDeviceChat} = await import('/src/device-chat.ts')
      const send = RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send = function(frame) {
        window.frame(user, typeof frame==='string' ? frame.length : frame.byteLength, typeof frame==='string' ? frame : null)
        if (interrupt && frame === 'c:1') { window.interrupted = true; window.chat.stop(); return }
        return send.call(this,frame)
      }
      window.makeFile = () => new File([Uint8Array.from({length:3*262144+17}, (_,i)=>i%251)],'photo.jpg',{type:'image/jpeg'})
      window.chat = createDeviceChat(user)
    },{user,interrupt})
  }
  const a = await pageFor('a')
  await boot(a,'a')
  assert.equal(requests.length,0)
  await a.evaluate(()=>window.chat.start())
  await assert.rejects(a.evaluate(async cid=>{
    const original=navigator.storage.estimate.bind(navigator.storage)
    navigator.storage.estimate=async()=>({quota:1024,usage:1024})
    try {await window.chat.enqueue(cid,window.makeFile())} finally {navigator.storage.estimate=original}
  },conversationId),/存储空间不足/)
  await assert.rejects(a.evaluate(cid=>window.chat.enqueue(cid,new File(['denied'],'denied.png',{type:'image/png'})),conversationId),/no permission/)
  assert.deepEqual(await counts(a,'a'),[0,0,0])
  for (const stage of ['hash','transaction']) {
    const outcome=await a.evaluate(async ({stage,cid})=>{
      const cancel=new AbortController(),file=window.makeFile()
      const origPut=IDBObjectStore.prototype.put
      if (stage==='hash') {
        const slice=file.slice.bind(file)
        file.slice=(a,b)=>{const blob=slice(a,b),read=blob.arrayBuffer.bind(blob)
          blob.arrayBuffer=async()=>{const bytes=await read();cancel.abort();return bytes};return blob}
      } else IDBObjectStore.prototype.put=function(...args) {
        const req=origPut.apply(this,args)
        if (this.name==='chunks') cancel.abort()
        return req
      }
      let notified=false
      try {await window.chat.enqueue(cid,file,null,cancel.signal,()=>{notified=true});return 'unexpected success'}
      catch (e) {return [e.name,notified]}
      finally {IDBObjectStore.prototype.put=origPut}
    },{stage,cid:conversationId})
    assert.deepEqual(outcome,['AbortError',false]);assert.deepEqual(await counts(a,'a'),[0,0,0])
    assert.equal(posts.length,0)
  }
  assert.equal(await a.evaluate(async cid=>{
    const cancel=new AbortController();let notified=0
    await window.chat.enqueue(cid,window.makeFile(),null,cancel.signal,()=>{notified++;cancel.abort()})
    return notified
  },conversationId),1)
  assert.ok(posts.length)
  assert.equal(posts[0].device.digest,digest)
  accept = true
  await a.reload(); await boot(a,'a'); await a.evaluate(()=>window.chat.start())
  // Simulate sender-side content eviction, then repair from the original File.
  await a.evaluate(async id=>{
    const {openStore}=await import('/src/device-chat-store.ts')
    const db=await openStore('a'), row=await db.byId(id)
    await db.remove(row.key,new AbortController().signal);db.close()
  },id)
  await assert.rejects(a.evaluate(id=>window.chat.reselect(id,new File([new Uint8Array(window.makeFile().size)],'other.jpg')),id),/摘要不匹配/)
  await a.evaluate(id=>window.chat.reselect(id,window.makeFile()),id)
  const b = await pageFor('b')
  await boot(b,'b',true); await b.evaluate(()=>window.chat.start())
  await b.waitForFunction(()=>window.interrupted,null,{timeout:30000})
  assert.equal(deliveries,0)
  assert.deepEqual(await counts(b,'b'),[1,1,1])
  omitPage=false
  await b.reload(); await boot(b,'b'); await b.evaluate(()=>window.chat.start())
  await b.evaluate(id=>window.chat.retryTransfer(id),id)
  assert.equal(new Set(posts.map(p=>p.clientId)).size,1,'retry does not publish another message')
  for (let i=0;!receiptAttempts && i<300;i++) await new Promise(r=>setTimeout(r,100))
  assert.equal(receiptAttempts,1)
  assert.equal(await b.evaluate(id=>window.chat.fileUrl(id),id),null,'last chunk alone is not completion')
  // Damage persisted bytes after the first receipt attempt. A cached proof would
  // hide this. Retry must instead rewind to chunk 2 and fetch the tail again.
  await b.evaluate(async id=>{
    const req=indexedDB.open('device-chat-v2:b')
    const db=await new Promise(ok=>{req.onsuccess=()=>ok(req.result)})
    await new Promise((ok,no)=>{
      const tx=db.transaction(['rows','chunks'],'readwrite'),get=tx.objectStore('rows').index('message').get(id)
      get.onsuccess=()=>tx.objectStore('chunks').put(new Blob([new Uint8Array(262144)]),[get.result.key,2])
      tx.oncomplete=ok;tx.onabort=()=>no(tx.error)
    })
    db.close()
  },id)
  for (let i=0; !deliveries && i<300; i++) await new Promise(r=>setTimeout(r,100))
  assert.equal(rejected,1)
  assert.equal(deliveries,1);assert.equal(receiptAttempts,2)
  assert.equal(frames.filter(f=>f.side==='b' && f.value==='c:2').length,2,'corrupt persisted tail was repaired before receipt retry')
  assert.equal(new Set(posts.map(p=>p.clientId)).size,1)
  assert.ok(frames.every(f=>f.length<=16384))
  assert.equal(frames.filter(f=>f.value==='c:0').length,1,'resume must skip the committed prefix')
  for (const page of [a,b]) {
    const actual = await page.evaluate(async id=>{
      const url = await window.chat.fileUrl(id)
      const bytes=await (await fetch(url)).arrayBuffer(); URL.revokeObjectURL(url)
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)))
    },id)
    assert.deepEqual(Buffer.from(actual),sha(data))
  }
  assert.equal(await b.evaluate(async id=>{
    const {createDeviceChat}=await import('/src/device-chat.ts')
    const other=createDeviceChat('other'); await other.start(); const url=await other.fileUrl(id);other.stop(); return url
  },id),null)
  blocked=true
  await assert.rejects(a.evaluate(id=>window.chat.retryTransfer(id),id),/不可用/)
  assert.equal(await a.evaluate(id=>window.chat.fileUrl(id),id),null)
  assert.equal(await a.evaluate(id=>window.chat.status(id),id),'暂不可用')
  assert.deepEqual(await counts(a,'a'),[1,4,1])
  blocked=false
  assert.ok(await a.evaluate(async id=>{
    const url=await window.chat.fileUrl(id); if (url) URL.revokeObjectURL(url);return !!url
  },id))
  // Persist a read receipt immediately; deliberately keep /available at its
  // stale pre-read null. The wall clock is a year fast, including after reload.
  const fastWall=()=>{const real=Date.now;Date.now=()=>real()+365*86400000}
  await b.addInitScript(fastWall);await b.evaluate(fastWall)
  const readTime=Date.now(), deadline=new Date(readTime+3000).toISOString()
  await b.evaluate(async ({id,deadline,readTime})=>{
    await window.chat.rememberExpiry(id,deadline,new Date(readTime).toISOString())
    const url=await window.chat.fileUrl(id);if (!url) throw Error('early expiry');URL.revokeObjectURL(url)
    const {openStore}=await import('/src/device-chat-store.ts'),db=await openStore('b')
    if ((await db.byId(id)).expiresAt!==deadline || (await db.deadlines())[0]?.expiresAt!==deadline) throw Error('read deadline not durable')
    db.close()
  },{id,deadline,readTime})
  offlineB=true
  await b.reload();await boot(b,'b');await b.evaluate(()=>window.chat.start())
  assert.deepEqual(await counts(b,'b'),[1,4,1],'fast offline handset did not erase the attachment early')
  for (let i=0;i<70 && (await counts(b,'b'))[0];i++) await new Promise(r=>setTimeout(r,100))
  assert.deepEqual(await counts(b,'b'),[0,0,0],'persisted offline deadline uses monotonic elapsed time')
  offlineB=false
  visible=false
  await a.reload(); await boot(a,'a'); await a.evaluate(()=>window.chat.start())
  assert.equal(await a.evaluate(id=>window.chat.fileUrl(id),id),null)
  assert.deepEqual(await counts(a,'a'),[0,0,0])
  assert.equal(requests.filter(([u,path])=>u==='a' && path==='/api/auth/me').length,3,'bind CSRF only on each start')
  failPoll=true
  await a.waitForFunction(()=>window.chat.journal.entries.value.some(e=>e.stage==='poll' && e.status===503))
  assert.ok(!(await a.evaluate(()=>JSON.stringify(window.chat.journal.entries.value))).includes('sensitive diagnostic value'))
  swapActor=true
  await a.waitForFunction(()=>window.chat.error.value==='登录身份已变更')
  const previousPosts=posts.length
  await assert.rejects(a.evaluate(cid=>window.chat.enqueue(cid,window.makeFile()),conversationId),/未就绪/)
  assert.equal(posts.length,previousPosts)
})
