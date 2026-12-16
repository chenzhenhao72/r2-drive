// Local, mocked frontend check. Run Vite on 127.0.0.1:5179 before running this file.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { testVideo } from './media-fixture.mjs'

const origin = 'http://127.0.0.1:5179'
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})})
try {
  const page = await browser.newPage({viewport:{width:1180,height:800}})
  page.setDefaultTimeout(5000)
  const errors = [], apiCalls = [], mediaCalls = []
  page.on('pageerror', error => errors.push(error.message))
  const now = () => new Date().toISOString()
  const uuid = seq => '00000000-0000-4000-8000-' + String(seq).padStart(12,'0')
  const msg = (seq, kind, extra = {}) => ({
    id:uuid(seq),seq:String(seq),senderId:'f1',kind,text:kind==='text'?'消息 '+seq:null,
    media:kind==='text'?null:{name:kind==='image'?'photo.png':'clip.mp4',mimeType:kind==='image'?'image/png':'video/mp4',sizeBytes:100,url:origin+'/chat-fixture/'+seq,thumbnailUrl:origin+'/chat-fixture/thumb-'+seq},
    createdAt:now(),readAt:null,expiresAt:null,burnAfterSeconds:null,...extra,
  })
  let messages = [msg(1,'text'), ...Array.from({length:34},(_,i)=>msg(i+2,'text',{senderId:'me'})),msg(36,'text'),msg(37,'image',{burnAfterSeconds:20}),msg(38,'video'),msg(39,'image')]
  let incoming = [{id:'rq1',username:'待接受'},{id:'rq2',username:'待拒绝'}], outgoing = [], retention = null, cleared = '0'
  let holdPicker = false, releasePicker, failNextSend = false, holdAllocation = false, releaseAllocation
  let clearBeforePage = false
  const friends = [{id:'f1',username:'好友甲',conversationId:'alpha'},{id:'f2',username:'好友乙',conversationId:'beta'}]
  await page.addInitScript(() => {
    Object.defineProperty(document,'visibilityState',{ configurable:true,get:() => window.fixtureHidden?'hidden':'visible' })
    window.fixtureEvents = []
    window.EventSource = class {
      constructor(url) { this.url=url; window.fixtureEvents.push(this); setTimeout(()=>{if (!this.closed) this.onopen?.()},0) }
      close() { this.closed=true }
    }
  })
  await page.route('**/chat-fixture/**', route => {
    const path = new URL(route.request().url()).pathname
    mediaCalls.push(path)
    if (path.endsWith('/39')) return route.fulfill({status:404})
    if (path.endsWith('/38')) return route.fulfill({status:200,contentType:'video/mp4',body:testVideo})
    return route.fulfill({status:200,contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII=','base64')})
  })
  await page.route('**/upload-fixture/**', route => route.fulfill({status:200,headers:{ETag:'"fixture"'}}))
  await page.route('**/api/**', async route => {
    const req=route.request(), url=new URL(req.url()), path=url.pathname, method=req.method(), body=req.postDataJSON()
    const send=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
    apiCalls.push({path,method,body,query:url.search})
    if (path==='/api/auth/me') return send({user:{id:'me',username:'tester',role:'ADMIN',globalActions:['files.list']},csrfToken:'test'})
    if (path==='/api/auth/logout') return send({})
    if (path==='/api/usage') return send({activeBytes:0,trashBytes:0,activeFiles:0,trashFiles:0})
    if (path==='/api/files/node/access') return send({viewUrl:origin+'/chat-fixture/picker-photo',thumbnailUrl:null})
    if (path==='/api/users') return send({items:[]})
    if (path==='/api/files') {
      const item={id:'node',ownerId:'me',kind:'file',mimeType:'image/png',name:'网盘照片.png',sizeBytes:100,hasThumbnail:false,allowedActions:['files.preview','shares.manage']}
      if (holdPicker) await new Promise(resolve=>{releasePicker=resolve})
      return send({items:[item,{...item,id:'not-mine',ownerId:'other',name:'别人的照片.png'}],total:2,page:1,pageSize:50,breadcrumbs:[]})
    }
    if (path==='/api/chat/friends') return send({enabled:true,uploadsEnabled:true,friends,incoming,outgoing})
    if (path==='/api/chat/requests') {outgoing=[{id:'rq3',username:body.username}];return send({})}
    if (path.endsWith('/respond')) {incoming=incoming.filter(request=>!path.includes(request.id));return send({})}
    const match = path.match(/^\/api\/chat\/conversations\/(alpha|beta)\/(.+)$/)
    if (!match) return send({},404)
    const [,id,entry] = match
    if (entry==='messages' && method==='GET') {
      const before=Number(url.searchParams.get('before') ?? Infinity)
      if (id==='alpha' && Number.isFinite(before) && clearBeforePage) { clearBeforePage=false; cleared=messages.at(-1).seq }
      const current=id==='alpha'?messages.filter(m=>Number(m.seq)<before && Number(m.seq)>Number(cleared) && (!m.expiresAt || Date.parse(m.expiresAt)>Date.now())):[]
      return send({messages:current.slice(-50),retentionSeconds:id==='alpha'?retention:null,clearedThrough:id==='alpha'?cleared:'0',hasMore:current.length>50,serverTime:now()})
    }
    if (entry==='messages' && method==='POST') {
      if (failNextSend) {failNextSend=false;return send({error:'模拟暂时失败'},503)}
      const m=msg(70+apiCalls.length,'text',{senderId:'me',text:body.text??'已发送附件'})
      if (id==='alpha') messages.push(m)
      return send({id:m.id,seq:m.seq})
    }
    if (entry==='read') {
      const receipts=body.messageIds.map(id=>{
        const m=messages.find(m=>m.id===id)
        m.readAt ??= now()
        m.expiresAt ??= m.burnAfterSeconds ? new Date(Date.now()+1000*m.burnAfterSeconds).toISOString() : null
        return {id,readAt:m.readAt,expiresAt:m.expiresAt}
      })
      return send({receipts})
    }
    if (entry==='settings') {retention=body.retentionSeconds;return send({})}
    if (entry==='clear') {cleared=messages.at(-1).seq;return send({clearedThrough:cleared})}
    if (entry==='uploads') {if (holdAllocation) await new Promise(resolve=>{releaseAllocation=resolve});return send({uploadId:'up',partSize:3})}
    if (entry==='uploads/up/part') return send({url:origin+'/upload-fixture/'+body.partNumber})
    if (entry==='uploads/up/complete') return send({attachmentId:'att'})
    if (entry==='uploads/up' && method==='DELETE') return send({})
    return send({},404)
  })
  const eventually = async predicate => {
    for (let i=0;i<160;i++) {if (predicate()) return; await new Promise(resolve=>setTimeout(resolve,25))}
    assert.fail('Condition did not become true')
  }
  const reads = () => apiCalls.filter(c=>c.path.endsWith('/read')).flatMap(c=>c.body.messageIds)
  const sent = () => apiCalls.filter(c=>c.path.endsWith('/messages') && c.method==='POST')
  const button = name => page.getByRole('button',{name,exact:true})
  const dialog = name => page.getByRole('dialog',{name})
  const invalidate = () => page.evaluate(()=>window.fixtureEvents.at(-1).onmessage?.({data:'invalidated'}))
  await page.goto(origin)
  await page.locator('.side-nav').getByRole('button',{name:'好友与聊天',exact:true}).click()
  await page.getByLabel('对方的完整用户名').fill('Case.Exact')
  await button('发送申请').click()
  await page.getByText('Case.Exact',{exact:true}).waitFor()
  assert.equal(apiCalls.find(c=>c.path==='/api/chat/requests').body.username,'Case.Exact')
  await page.locator('.chat-request').filter({hasText:'待接受'}).getByRole('button',{name:'接受'}).click()
  await page.locator('.chat-request').filter({hasText:'待拒绝'}).getByRole('button',{name:'拒绝'}).click()
  await eventually(()=>apiCalls.filter(c=>c.path.endsWith('/respond')).length===2)
  assert.deepEqual(apiCalls.filter(c=>c.path.endsWith('/respond')).map(c=>c.body.accept),[true,false])

  await page.evaluate(()=>{window.fixtureHidden=true;document.dispatchEvent(new Event('visibilitychange'))})
  await page.getByRole('button',{name:/好友甲/}).click()
  await page.getByText('消息 36',{exact:true}).waitFor()
  assert.match(await button('本条保留设置').innerText(),/不焚毁/)
  assert.deepEqual(reads(),[])
  assert.deepEqual(mediaCalls,[])
  await page.evaluate(()=>{window.fixtureHidden=false;document.dispatchEvent(new Event('visibilitychange'))})
  await eventually(()=>reads().includes(uuid(36)))
  assert.ok(!reads().includes(uuid(1)) && !reads().includes(uuid(37)) && !reads().includes(uuid(38)))
  const mediaButton = name => page.getByRole('button',{name:new RegExp(name.replace('.','\\.'))})
  await mediaButton('photo.png').first().click()
  await eventually(()=>reads().includes(uuid(37)))
  await dialog('图片预览').waitFor()
  messages = messages.map(m=>m.id===uuid(37)?{...m,expiresAt:new Date(Date.now()-1000).toISOString()}:m)
  await invalidate()
  await dialog('图片预览').waitFor({state:'hidden'})
  await mediaButton('clip.mp4').click()
  const video = dialog('视频预览').locator('video')
  await video.waitFor()
  assert.ok(!reads().includes(uuid(38)))
  await video.evaluate(el=>el.play())
  await eventually(()=>reads().includes(uuid(38)))
  await dialog('视频预览').getByRole('button',{name:'关闭'}).click()
  await mediaButton('photo.png').click()
  await dialog('图片预览').getByRole('alert').waitFor()
  assert.ok(!reads().includes(uuid(39)))
  await dialog('图片预览').getByRole('button',{name:'关闭'}).click()
  assert.ok(mediaCalls.every(path=>!path.includes('thumb')))

  await button('好友保留设置').click()
  const settings = dialog('好友保留设置')
  await settings.getByRole('button',{name:'5 分钟',exact:true}).click()
  assert.equal(await settings.getByLabel('时长',{exact:true}).inputValue(),'5')
  assert.equal(await settings.getByLabel('单位',{exact:true}).inputValue(),'minute')
  await settings.getByLabel('保留方式').selectOption('custom')
  await settings.getByLabel('时长',{exact:true}).fill('3')
  await settings.getByLabel('单位',{exact:true}).selectOption('day')
  await settings.getByRole('button',{name:'保存设置'}).click()
  await eventually(()=>retention===259200)
  await page.getByText('对方看后 3 天',{exact:true}).waitFor()
  failNextSend=true
  await page.getByLabel('消息内容').fill('测试消息')
  await button('本条保留设置').click()
  const perMessage=dialog('本条保留设置')
  await perMessage.getByLabel('保留方式').selectOption('never')
  await perMessage.getByRole('button',{name:'应用设置'}).click()
  await button('发送消息').click()
  await page.getByText('模拟暂时失败').waitFor()
  await button('发送消息').click()
  await eventually(()=>sent().length===2)
  assert.deepEqual(sent()[0].body,sent()[1].body)
  assert.equal(sent()[1].body.burnAfterSeconds,null)

  holdPicker=true
  await button('从网盘选择').click()
  await eventually(()=>!!releasePicker)
  await dialog('从我的网盘选择').getByRole('button',{name:'关闭'}).click()
  await page.getByRole('button',{name:/好友乙/}).click()
  holdPicker=false
  await button('从网盘选择').click()
  const picker=dialog('从我的网盘选择')
  await picker.getByRole('checkbox',{name:/网盘照片\.png/}).check()
  releasePicker()
  assert.equal(await picker.getByText('别人的照片.png').count(),0)
  assert.equal(sent().length,2)
  await picker.getByRole('button',{name:'发送附件'}).click()
  await eventually(()=>sent().length===3)
  assert.equal(sent()[2].body.nodeId,'node')
  assert.match(sent()[2].path,/beta/)
  assert.ok(apiCalls.filter(c=>c.path==='/api/files').slice(1).every(c=>new URLSearchParams(c.query).get('scope')==='mine'))
  assert.ok(!apiCalls.some(c=>/\/share$/.test(c.path) || (/\/access$/.test(c.path) && (c.path!=='/api/files/node/access' || c.method!=='GET'))))

  await button('从设备选择').click()
  const device=dialog('从设备选择')
  await device.locator('input[type=file]').setInputFiles({name:'chat.png',mimeType:'image/png',buffer:Buffer.from('12345')})
  assert.ok(!apiCalls.some(c=>c.path.endsWith('/uploads')))
  await device.getByRole('button',{name:'上传并发送'}).click()
  await eventually(()=>sent().length===4)
  assert.equal(sent()[3].body.attachmentId,'att')
  assert.deepEqual(apiCalls.find(c=>c.path.endsWith('/complete')).body,{parts:[{partNumber:1,eTag:'"fixture"'},{partNumber:2,eTag:'"fixture"'}]})

  holdAllocation=true
  await button('从设备选择').click()
  await device.locator('input[type=file]').setInputFiles({name:'cancel.png',mimeType:'image/png',buffer:Buffer.from('123')})
  await device.getByRole('button',{name:'上传并发送'}).click()
  await eventually(()=>!!releaseAllocation)
  await device.getByRole('button',{name:'关闭'}).click()
  await page.getByRole('button',{name:/好友甲/}).click()
  releaseAllocation()
  await eventually(()=>apiCalls.some(c=>c.path.endsWith('/beta/uploads/up') && c.method==='DELETE'))
  assert.equal(sent().length,4)

  // Reconnect reloads; a remotely started expiry in a paginated preview must close it.
  await page.getByRole('button',{name:/好友乙/}).click()
  const old = msg(180,'image')
  old.media.name='历史图片.png'
  messages.push(old,...Array.from({length:52},(_,i)=>msg(200+i,'text',{senderId:'me'})))
  const rosterReads = apiCalls.filter(c=>c.path==='/api/chat/friends').length
  await page.evaluate(()=>window.fixtureEvents.at(-1).onopen())
  await eventually(()=>apiCalls.filter(c=>c.path==='/api/chat/friends').length > rosterReads)
  await page.getByRole('button',{name:/好友甲/}).click()
  await page.getByText('消息 251',{exact:true}).waitFor()
  await button('加载更早消息').click()
  await page.getByRole('button',{name:/历史图片.png/}).click()
  await eventually(()=>reads().includes(old.id))
  assert.ok(apiCalls.some(c=>new URLSearchParams(c.query).has('before')))
  await dialog('图片预览').waitFor()
  old.expiresAt=new Date(Date.now()+1300).toISOString()
  await invalidate()
  await dialog('图片预览').waitFor({state:'hidden'})
  assert.equal(await page.getByRole('button',{name:/历史图片.png/}).count(),0)

  const sseCount = await page.evaluate(()=>window.fixtureEvents.length)
  await page.evaluate(()=>{const es=window.fixtureEvents.at(-1);es.readyState=2;es.onerror()})
  await page.waitForFunction(previous=>window.fixtureEvents.length > previous,sseCount,{timeout:6500})
  await page.getByText('实时连接',{exact:true}).waitFor()

  // The latest page still has messages but the next page observes a concurrent clear.
  clearBeforePage=true
  await invalidate()
  await page.getByText('还没有消息',{exact:true}).waitFor()
  messages.push(msg(300,'text',{senderId:'me'}))
  await invalidate()
  await page.getByText('消息 300',{exact:true}).waitFor()
  await button('清空聊天').click()
  const clear=dialog('清空聊天')
  await clear.getByText(/仅清空你自己的聊天记录/).waitFor()
  assert.ok(!apiCalls.some(c=>c.path.endsWith('/clear')))
  await clear.getByRole('button',{name:'仅为我清空'}).click()
  await eventually(()=>Number(cleared)===300)
  await page.getByText('还没有消息',{exact:true}).waitFor()
  await page.setViewportSize({width:390,height:844})
  await button('返回好友列表').click()
  await page.getByRole('button',{name:/好友乙/}).click()
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.getByLabel('消息内容').fill('仅在内存中的草稿')
  const mobile = page.getByRole('navigation').and(page.locator('.mobile-nav'))
  await mobile.getByRole('button',{name:'全部文件',exact:true}).click()
  assert.ok(await page.evaluate(()=>window.fixtureEvents.every(e=>e.closed)))
  await mobile.getByRole('button',{name:'好友与聊天',exact:true}).click()
  await page.getByRole('button',{name:/好友乙/}).click()
  assert.equal(await page.getByLabel('消息内容').inputValue(),'')
  const mid = await page.evaluate(()=>window.fixtureEvents.filter(e=>e.url==='/api/chat/events' && !e.closed).length)
  assert.equal(mid,1)
  await page.locator('.mobile-account').getByRole('button',{name:'退出登录'}).click()
  await page.getByRole('heading',{name:'登录你的空间'}).waitFor()
  assert.ok(await page.evaluate(()=>window.fixtureEvents.every(e=>e.closed)))
  assert.deepEqual(errors,[])
  console.log('Chat desktop/mobile mock checks passed.')
} finally { await browser.close() }
