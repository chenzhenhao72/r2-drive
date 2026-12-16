// Run with: node web/tests/chat-v2-browser.mjs (no database or running backend needed).
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { chromium, webkit } from 'playwright'
import { createServer } from 'vite'

const server = await createServer({root:fileURLToPath(new URL('../',import.meta.url)),server:{host:'127.0.0.1',port:0},logLevel:'silent'})
await server.listen()
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const engine=process.env.MEDIA_TEST_BROWSER ?? 'chromium'
assert.ok(['chromium','webkit'].includes(engine),'MEDIA_TEST_BROWSER must be chromium or webkit')
let browser
try {
  browser = engine==='webkit' ? await webkit.launch() : await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(chrome) ? chrome : undefined)})
  const page=await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(5000)
  const pixel='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII='
  const calls=[], errors=[], opened=[]
  let releaseReceipt, rosterReads=0, timelineTime
  const receiptTime=new Date().toISOString(), expiry=new Date(Date.now()+60_000).toISOString()
  const endpoints=key=>calls.filter(c=>c.path.endsWith('/'+key))
  const messages=[
    {id:'text',kind:'text',senderId:'other',text:'你好',media:null},
    {id:'file',kind:'image',senderId:'other',text:null,media:{name:'photo.png',sizeBytes:8,mimeType:'image/png',deviceDigest:'test',url:'https://private.invalid/leak',deliveredAt:new Date().toISOString()}},
    {id:'out',kind:'image',senderId:'me',text:null,seenAt:'2026-11-28T00:00:00Z',media:{name:'sent.png',sizeBytes:8,mimeType:'image/png',deviceDigest:'test',url:'',deliveredAt:'2026-11-28T00:00:00Z'}},
  ].map((m,i)=>({...m,seq:String(i+1),seenAt:null,readAt:null,expiresAt:null,burnAfterSeconds:null,createdAt:new Date().toISOString(),...m}))
  const friends=[{id:'other',username:'朋友甲',conversationId:'c',unreadCount:2,preview:'[图片]',lastMessageAt:new Date().toISOString()}]
  page.on('pageerror', e=>errors.push(e.message))
  await page.addInitScript(()=>{
    window.chatEvents=[]
    window.EventSource=class {constructor(){ window.chatEvents.push(this); setTimeout(()=>this.onopen?.(),0) } close(){}}
    Object.defineProperty(document,'hasFocus',{value:()=>!window.chatBlurred})
    const revoke=URL.revokeObjectURL; window.revoked=[]
    URL.revokeObjectURL=url=>{window.revoked.push(url);revoke.call(URL,url)}
  })
  await page.route('https://private.invalid/**',route=>{opened.push(route.request().url());return route.abort()})
  await page.route('**/api/**',async route=>{
    const req=route.request(), url=new URL(req.url()), path=url.pathname, body=req.postDataJSON()
    calls.push({path,body,q:url.searchParams.get('q')})
    const json=data=>route.fulfill({json:data})
    if (path.endsWith('/media')) return route.fulfill({contentType:'image/png',body:Buffer.from(pixel.split(',')[1],'base64')})
    if(path==='/api/auth/me')return json({user:{id:'me',username:'本人',role:'USER',chatV2:true,globalActions:['files.list']},csrfToken:'csrf'})
    if(path==='/api/chat/friends'){rosterReads++;return json({enabled:true,v2Enabled:true,uploadsEnabled:false,friends,incoming:[],outgoing:[]})}
    if(path.endsWith('/messages')){timelineTime=new Date().toISOString();return json({messages,hasMore:false,clearedThrough:'0',retentionSeconds:null,serverTime:timelineTime})}
    if(path.endsWith('/seen')||path.endsWith('/read')){
      if(body.messageIds.includes('expiring'))await new Promise(resolve=>{releaseReceipt=resolve})
      const receipts=body.messageIds.map(id=>{const m=messages.find(m=>m.id===id);m.seenAt??=new Date().toISOString();if(path.endsWith('/read')||m.kind==='text')m.readAt??=m.seenAt;return {id,readAt:m.readAt,seenAt:m.seenAt,expiresAt:id==='expiring'?expiry:null}})
      return json(path.endsWith('/read')?{receipts}:{receipts,serverTime:receiptTime})
    }
    if(path.endsWith('/search'))return json({items:[{id:'peer',username:'被搜索用户',status:'none'}]})
    if(path.endsWith('/requests'))return json({})
    if(path.endsWith('/pending')||path.endsWith('/signals'))return json({items:[],signals:[],iceServers:[]})
    if(path==='/api/files')return json({items:[],breadcrumbs:[],total:0,page:1,pageSize:50})
    return json({})
  })
  const nav=label=>page.locator('.mobile-nav').getByRole('button',{name:new RegExp('^'+label)})
  const button=label=>page.getByRole('button',{name:label,exact:true})
  const until=async pred=>{for(let i=0;i<120;i++){if(pred())return;await page.waitForTimeout(25)}assert.fail('timed out')}

  await page.goto(server.resolvedUrls.local[0])
  await nav('通讯录').click()
  const query=page.getByPlaceholder('搜索用户名')
  await query.fill('甲');await page.waitForTimeout(400)
  assert.equal(endpoints('search').length,0)
  await query.fill('甲乙');await page.getByText('被搜索用户',{exact:true}).waitFor()
  assert.equal(endpoints('search')[0].q,'甲乙')
  await button('发送申请').click();await until(()=>endpoints('requests').length===1)
  assert.deepEqual(endpoints('requests')[0].body,{userId:'peer'})
  await page.evaluate(()=>{window.chatBlurred=true})
  await button('朋友甲').click()
  await page.getByText('你好',{exact:true}).waitFor()
  await page.waitForTimeout(250)
  assert.equal(endpoints('seen').length,0)
  await button('返回消息列表').click()
  await nav('通讯录').click()
  await page.evaluate(()=>{window.chatBlurred=false;window.dispatchEvent(new Event('focus'))})
  await page.waitForTimeout(250)
  assert.equal(endpoints('seen').length,0)
  await nav('消息').click(); await page.locator('.chat-friend').first().click()
  await until(()=>endpoints('seen').length>0)
  assert.deepEqual(endpoints('seen')[0].body.messageIds.sort(),['file','text'])
  assert.equal(endpoints('read').length,0)
  await page.getByRole('button',{name:/photo.png/}).click()
  await page.getByText(/当前设备没有此文件/).waitFor()
  assert.equal(opened.length,0)
  assert.equal(endpoints('read').length,0)
  await button('关闭').click()
  assert.match(await page.locator('[data-chat-seq="3"] .chat-meta').innerText(),/已读/)
  await button('更多操作').click()
  for (const label of ['照片或视频','从网盘选择']) assert.equal(await page.locator('.chat-compose-tools').getByText(label,{exact:true}).isVisible(),true)
  const nativeChooser=async()=>{
    const more=button('更多操作')
    if(await more.getAttribute('aria-expanded')!=='true')await more.click()
    const [chooser]=await Promise.all([page.waitForEvent('filechooser'),button('从设备选择').click()])
    assert.equal(chooser.isMultiple(),false)
    assert.equal(await page.getByRole('dialog').count(),0)
    return chooser
  }
  const cancelled=await nativeChooser()
  await cancelled.element().dispatchEvent('cancel')
  assert.equal(endpoints('uploads').length,0)
  assert.deepEqual(errors,[])

  // Keep the UI real; control the durable boundary and delayed receipts deterministically.
  const vueUrl=await page.evaluate(()=>performance.getEntriesByType('resource').find(entry=>/\/deps\/vue\.js\?/.test(entry.name)).name)
  await page.route(/\/src\/device-chat\.ts(?:\?|$)/,route=>route.fulfill({contentType:'application/javascript',body:`
    import {ref} from ${JSON.stringify(vueUrl)}
    export function createDeviceChat(){
      const statuses={},revision=ref(0)
      window.changeStatus=(id,status)=>{statuses[id]=status;revision.value++}
      window.enqueues=[];window.retries=[];window.fileLookups=[]
      return {revision,start(){},stop(){},status(id){return statuses[id]??''},
        async fileUrl(id){window.fileLookups.push(id);return statuses[id]==='已接收'?URL.createObjectURL(await (await fetch(${JSON.stringify(pixel)})).blob()):null},
        async reselect(){}, async retryTransfer(id){window.retries.push(id)},
        async rememberExpiry(id,at,time){(window.savedExpiries??=[]).push([id,at,time])},
        async enqueue(id,file,burn,signal,onQueued){
          window.enqueues.push([id,file.name,burn]);window.sendSignal=signal
          if(window.stageOnly)await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
          onQueued()
          if(window.holdCommit)await new Promise(resolve=>window.finishSend=resolve)
        }}
    }`}))
  await page.reload()
  await nav('消息').click()
  await page.locator('.chat-friend').first().click()
  const vv=await page.evaluate(()=>{
    const v=visualViewport
    Object.defineProperty(v,'height',{configurable:true,value:450})
    Object.defineProperty(v,'offsetTop',{configurable:true,value:18})
    v.dispatchEvent(new Event('resize'))
    return v.width
  })
  await page.waitForFunction(()=>Math.abs(document.querySelector('.chat-thread').getBoundingClientRect().height-450)<2)
  const box=await page.locator('.chat-thread').boundingBox(), composer=await page.locator('.chat-composer').boundingBox()
  assert.equal(Math.round(box.y),18);assert.ok(Math.abs(box.width-vv)<2)
  assert.ok(Math.abs(composer.y+composer.height-(box.y+box.height))<2)
  const file={name:'x.png',mimeType:'image/png',buffer:Buffer.from('123')}
  const pick=async()=>{const chooser=await nativeChooser();await chooser.setFiles(file)}
  await (await nativeChooser()).element().dispatchEvent('cancel')
  assert.deepEqual(await page.evaluate(()=>window.enqueues),[])
  await pick();await pick()
  assert.deepEqual(await page.evaluate(()=>window.enqueues),[['c','x.png',undefined],['c','x.png',undefined]])
  // A chooser returned after leaving its originating thread must not send.
  const stale=await nativeChooser()
  await button('返回消息列表').click()
  await page.locator('.chat-friend').first().click()
  await stale.setFiles(file)
  assert.equal(await page.evaluate(()=>window.enqueues.length),2)
  await page.evaluate(()=>window.stageOnly=true);await pick()
  await button('返回消息列表').click()
  assert.equal(await page.evaluate(()=>window.sendSignal.aborted),true)
  await page.locator('.chat-friend').first().click()
  await page.evaluate(()=>{window.stageOnly=false;window.holdCommit=true})
  await pick();await page.waitForFunction(()=>!!window.finishSend)
  await button('返回消息列表').click()
  assert.equal(await page.evaluate(()=>window.sendSignal.aborted),false)
  await page.evaluate(()=>window.finishSend())
  await page.locator('.chat-friend').first().click()
  assert.equal(endpoints('uploads').length,0)

  const remote='/api/chat/conversations/c/messages/'
  const pending={...messages[1],id:'pending',seq:'5',burnAfterSeconds:60,seenAt:null,
    media:{...messages[1].media,name:'burn.png',deliveredAt:null}}
  const ordinary={...messages[1],id:'ordinary',seq:'6',media:{...messages[1].media,name:'ordinary.png'}}
  const driveImage={...ordinary,id:'drive-img',seq:'7',media:{name:'drive.png',mimeType:'image/png',sizeBytes:8,url:remote+'drive-img/media',thumbnailUrl:remote+'drive-thumb/media'}}
  const driveBurn={...driveImage,id:'drive-burn',seq:'8',burnAfterSeconds:60,media:{...driveImage.media,name:'drive-burn.png',url:remote+'drive-burn/media',thumbnailUrl:remote+'burn-thumb/media'}}
  messages.push(pending,ordinary,driveImage,driveBurn)
  await page.evaluate(()=>window.chatEvents.at(-1).onmessage())
  const attachment=name=>page.getByRole('button',{name:new RegExp(name.replaceAll('.','\\.'))})
  await attachment('drive.png').scrollIntoViewIfNeeded()
  await until(()=>calls.some(c=>c.path===remote+'drive-thumb/media'))
  assert.ok(!calls.some(c=>c.path===remote+'drive-img/media' || c.path===remote+'drive-burn/media' || c.path===remote+'burn-thumb/media'))
  await attachment('ordinary.png').scrollIntoViewIfNeeded()
  await page.evaluate(()=>window.changeStatus('ordinary','已接收'))
  const thumb=attachment('ordinary.png').locator('img')
  await thumb.waitFor()
  const ownedUrl=await thumb.getAttribute('src')
  assert.match(ownedUrl,/^blob:/)
  await page.evaluate(()=>window.changeStatus('ordinary','暂不可用'))
  await page.waitForFunction(url=>window.revoked.includes(url),ownedUrl)
  assert.equal(await thumb.count(),0)
  assert.equal(endpoints('read').length,0)
  await page.locator('[data-chat-seq="5"] button').click()
  const statusCard=page.getByRole('dialog',{name:'设备传送状态'})
  await statusCard.getByText('等待发送设备',{exact:true}).waitFor()
  await page.evaluate(()=>window.changeStatus('pending','接收中 34%'))
  await statusCard.getByText('接收中 34%',{exact:true}).waitFor()
  await page.evaluate(()=>window.changeStatus('pending','raw diagnostic must stay private'))
  await statusCard.getByText('连接未完成，请重试',{exact:true}).waitFor()
  assert.ok(!(await page.locator('body').innerText()).includes('raw diagnostic'))
  await statusCard.getByRole('button',{name:'重试连接'}).click()
  assert.deepEqual(await page.evaluate(()=>window.retries),['pending'])
  assert.equal(await page.evaluate(()=>window.enqueues.length),4)
  pending.media.deliveredAt=new Date().toISOString()
  await page.evaluate(()=>{window.changeStatus('pending','已接收');window.chatEvents.at(-1).onmessage()})
  const reveal=statusCard.getByRole('button',{name:'打开图片'})
  await reveal.waitFor()
  assert.equal(await page.evaluate(()=>window.fileLookups.includes('pending')),false)
  assert.equal(endpoints('read').length,0)
  await reveal.click()
  await page.getByRole('dialog',{name:'图片预览'}).locator('img').waitFor()
  await until(()=>endpoints('read').some(c=>c.body.messageIds.includes('pending')))
  assert.equal(opened.length,0)
  await button('关闭').click()
  messages.splice(3)
  await page.evaluate(()=>window.chatEvents.at(-1).onmessage())

  for(const action of ['seen','read']){
    const id='expiring'
    const old=messages.findIndex(m=>m.id===id);if(old>=0)messages.splice(old,1)
    messages.push({id,seq:'4',senderId:'other',kind:action==='seen'?'text':'image',text:action==='seen'?'expiry-test':null,
      media:action==='read'?{name:'legacy.png',mimeType:'image/png',sizeBytes:8,url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII='}:null,
      seenAt:action==='read'?receiptTime:null,readAt:null,expiresAt:null,burnAfterSeconds:60,createdAt:receiptTime})
    await page.evaluate(()=>window.chatEvents.at(-1).onmessage())
    if(action==='read')await page.getByRole('button',{name:/legacy.png/}).click()
    await until(()=>!!releaseReceipt)
    if(action==='read')await button('关闭').click()
    await button('返回消息列表').click()
    const prior=await page.evaluate(()=>window.savedExpiries?.length??0)
    releaseReceipt();releaseReceipt=undefined
    await page.waitForFunction(n=>window.savedExpiries?.length>n,prior)
    assert.deepEqual(await page.evaluate(()=>window.savedExpiries.at(-1)),[id,expiry,action==='read'?timelineTime:receiptTime])
    if(action==='seen')await page.locator('.chat-friend').first().click()
  }
  assert.deepEqual(errors,[])
  console.log(engine+' PASS: contact lookup threshold and exact request; foreground-only seen; no read or URL fallback for missing device media; native chooser cancel, repeat selection, context invalidation; transfer status, retry, thumbnail cleanup, intentional burn preview; cancellation around durable enqueue; off-thread expiry persistence; keyboard viewport.')
} finally { await browser?.close();await server.close() }
