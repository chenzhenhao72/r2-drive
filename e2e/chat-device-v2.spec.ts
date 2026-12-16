import {test,expect,type Browser,type Page} from '@playwright/test'
import {readFileSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
test.skip(process.env.CHAT_E2E_V2!=='1','requires isolated device-mode fixture')
const home='http://127.0.0.1:4179', base='/api/chat'
const img=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082','hex')
const pad=Buffer.alloc(1024*1024);pad.writeUInt32BE(pad.length);pad.write('free',4)
const video=Buffer.concat([readFileSync('e2e/fixtures/video.mp4'),pad])
const sha=(x:Buffer)=>createHash('sha256').update(x).digest('hex')
async function account(browser:Browser,user:string,pass:string,mobile=false){
  const ctx=await browser.newContext({baseURL:home,viewport:mobile?{width:390,height:844}:{width:1280,height:840}})
  if(process.env.CHAT_TEST_RELAY==='1') await ctx.addInitScript(()=>{
    const Native=RTCPeerConnection
    window.RTCPeerConnection=class extends Native {
      constructor(config?:RTCConfiguration){
        super({...config,iceTransportPolicy:'relay'})
        this.addEventListener('connectionstatechange',()=>{if(this.connectionState==='connected')void this.getStats().then(stats=>{
          for(const t of stats.values()) if(t.type==='transport' && t.selectedCandidatePairId){
            const pair=stats.get(t.selectedCandidatePairId)
            if(stats.get(pair?.localCandidateId)?.candidateType==='relay')sessionStorage.selectedRelay='1'
          }
        })})
      }
    }
  })
  const r=await ctx.request.post('/api/auth/login',{data:{username:user,password:pass}})
  const session=await r.json();expect(r.status()).toBe(200)
  const post=(path:string,data:unknown)=>ctx.request.post(path,{headers:{'x-csrf-token':session.csrfToken},data})
  return {ctx,post}
}
const nav=(p:Page,label:string)=>p.locator('.side-nav:visible,.mobile-nav:visible').getByRole('button',{name:new RegExp('^'+label)})
const openFriend=async(p:Page,friend:string)=>{await nav(p,'消息').click();await p.locator('button.chat-friend').filter({hasText:friend}).click()}
const sendFile=async(p:Page,name:string,mimeType:string,buffer:Buffer)=>{
  const plus=p.getByRole('button',{name:'更多操作'})
  if(await plus.getAttribute('aria-expanded')!=='true')await plus.click()
  const [chooser]=await Promise.all([p.waitForEvent('filechooser'),p.getByRole('button',{name:/照片或视频|从设备选择/}).click()])
  await chooser.setFiles({name,mimeType,buffer})
  await expect(p.getByRole('button',{name:'发送文件',exact:true})).toHaveCount(0)
  await expect(p.locator('.chat-attachment').filter({hasText:name})).toBeVisible()
}

test('two ordinary devices: offline outbox, refresh, resumed bytes, receipts and no storage writes', async({browser})=>{
  test.setTimeout(155000)
  const a=await account(browser,'demo','Demo-Fixture-2026!'), b=await account(browser,'reference-member','Reference-Member-Fixture-2026!',true)
  const other=await account(browser,'outsider','Outsider-Fixture-2026!')
  try{
    await b.ctx.addInitScript(()=>{
      // Drop the receiver after chunk zero was durably saved. Observe the first
      // requested chunk on the next connection, not just the final percentage.
      const send=RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send=function(data:any){
        if(typeof data==='string'&&data.startsWith('c:')){
          const history=JSON.parse(sessionStorage.deviceRequests||'[]')
          history.push(data);sessionStorage.deviceRequests=JSON.stringify(history)
          if(data==='c:1'&&!sessionStorage.didDrop){sessionStorage.didDrop='1';this.close();return}
        }
        return send.call(this,data)
      }
      const original=URL.createObjectURL
      URL.createObjectURL=function(file:Blob|MediaSource){
        const url=original.call(URL,file)
        if(file instanceof Blob)(window as any).chatTestBlob=file
        return url
      }
    })
    let p=await a.ctx.newPage(), q=await b.ctx.newPage()
    await Promise.all([p.goto('/'),q.goto('/')])
    await nav(p,'通讯录').click()
    await p.getByPlaceholder('搜索用户名').fill('rence-m')
    await p.getByRole('button',{name:'发送申请'}).click()
    await expect(nav(q,'通讯录')).toContainText('1')
    await nav(q,'通讯录').click();await q.getByRole('button',{name:'接受',exact:true}).click()
    await expect(nav(q,'通讯录')).not.toContainText('1')
    await q.close()
    await openFriend(p,'reference-member')
    const conv=(await (await a.ctx.request.get(base+'/friends')).json()).friends[0].conversationId
    const cp=base+'/conversations/'+conv, msgs=async()=> (await (await a.ctx.request.get(cp+'/messages')).json()).messages as any[]
    const counts=async()=> (await a.ctx.request.get('/fixture/storage-counts')).json()
    const original=await counts()
    for(let k=0;k<3;k++){
      await p.getByRole('textbox',{name:'消息内容'}).fill('offline note '+k)
      await p.getByRole('button',{name:'发送消息',exact:true}).click()
    }
    await sendFile(p,'local-photo.png','image/png',img)
    await sendFile(p,'local-video.mp4','video/mp4',video)
    const items=(await msgs()).filter(m=>m.media?.deviceDigest)
    expect(items).toHaveLength(2);expect(items.map(m=>m.media.deliveredAt)).toEqual([null,null])
    expect((await b.post(cp+'/messages/'+items[0].id+'/delivered',{proof:items[0].media.deviceDigest})).status()).toBe(404)
    const device=randomUUID()
    await other.ctx.request.get(base+'/device/signals?device='+device)
    expect((await other.post(base+'/device/signals',{device,type:'hello',messageId:items[0].id})).status()).toBe(404)
    expect((await other.post(cp+'/messages/'+items[0].id+'/delivered',{})).status()).toBe(404)
    await p.reload() // sender remains on drive, not inside a conversation
    q=await b.ctx.newPage();await q.goto('/')
    await expect.poll(async()=>(await msgs()).filter(m=>m.media?.deliveredAt).length,{timeout:70000}).toBe(2)
    const chunks=await q.evaluate(()=>JSON.parse(sessionStorage.deviceRequests))
    // One zero for each attachment; the resumed video starts at one rather than zero.
    expect(chunks.filter((s:string)=>s==='c:0')).toHaveLength(2)
    expect(chunks.filter((s:string)=>s==='c:1')).toHaveLength(2)
    await expect(nav(q,'消息')).toContainText('5',{timeout:10000})
    expect((await msgs()).every(m=>!m.seenAt)).toBe(true)
    await nav(q,'消息').click()
    await expect(q.locator('.chat-friend').filter({hasText:'demo'})).toContainText('5')
    await expect(q.locator('.chat-welcome')).toBeHidden()
    if(process.env.CHAT_CAPTURE_UI==='1') await q.screenshot({path:'artifacts/chat-v2-mobile-list.png'})
    await openFriend(q,'demo');await q.bringToFront()
    if(process.env.CHAT_CAPTURE_UI==='1') {
      await expect(q.getByRole('button',{name:/local-video.mp4/})).toBeVisible()
      await q.screenshot({path:'artifacts/chat-v2-mobile-thread.png'})
    }
    for(const [name,buf,selector] of [['local-photo.png',img,'img'],['local-video.mp4',video,'video']] as const){
      await q.getByRole('button',{name:new RegExp(name)}).click()
      const d=q.getByRole('dialog'), element=d.locator(selector)
      await expect(element).toBeVisible()
      if(selector==='video') {
        await element.evaluate(async(v:HTMLVideoElement)=>{v.muted=true;await v.play()})
        await expect.poll(()=>element.evaluate((v:HTMLVideoElement)=>v.currentTime)).toBeGreaterThan(0)
        const drift=await element.evaluate(async(v:HTMLVideoElement)=>{
          v.pause();const target=v.duration*0.47
          await new Promise<void>(resolve=>{v.addEventListener('seeked',()=>resolve(),{once:true});v.currentTime=target})
          return Math.abs(target-v.currentTime)
        })
        expect(drift).toBeLessThan(0.12)
      }else await expect.poll(()=>element.evaluate((i:HTMLImageElement)=>i.naturalWidth)).toBeGreaterThan(0)
      expect(await q.evaluate(async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await (window as any).chatTestBlob.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join(''))).toBe(sha(buf))
      await d.getByRole('button',{name:'关闭',exact:true}).click()
    }
    expect((await msgs()).filter(m=>m.media?.deviceDigest)).toHaveLength(2)
    expect(await counts()).toEqual(original)
    if(process.env.CHAT_TEST_RELAY==='1')expect(await q.evaluate(()=>sessionStorage.selectedRelay)).toBe('1')
  } finally{await Promise.all([a.ctx.close(),b.ctx.close(),other.ctx.close()])}
})
