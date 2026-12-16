// Run directly with Node. Real ChatPanel and picker, disposable Vite port, mocked private API.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { chromium, webkit } from 'playwright'
import { createServer } from 'vite'
import { testVideo } from './media-fixture.mjs'

const engine=process.env.MEDIA_TEST_BROWSER || 'chromium'
if (!['chromium','webkit'].includes(engine)) throw new Error('MEDIA_TEST_BROWSER must be chromium or webkit')
const server = await createServer({root:fileURLToPath(new URL('../',import.meta.url)),server:{host:'127.0.0.1',port:0},logLevel:'silent'})
await server.listen()
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
let browser
try {
  browser=engine==='webkit' ? await webkit.launch() : await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(chrome)?chrome:undefined)})
  const page=await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(5000)
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII=','base64')
  const file=(id,extra={})=>({id,name:id,kind:'file',mimeType:'image/png',sizeBytes:1234,ownerId:'me',deletedAt:null,hasThumbnail:false,allowedActions:['files.preview','shares.manage'],...extra})
  const folder=file('album',{kind:'folder',mimeType:null,allowedActions:['files.list']})
  const root=[file('photo'),file('clip',{mimeType:'video/mp4'}),file('broken-thumb',{hasThumbnail:true}),file('poster',{hasThumbnail:true,mimeType:'video/mp4'}),file('bad-clip',{hasThumbnail:true,mimeType:'video/mp4'}),folder,
    file('readonly',{allowedActions:['files.preview']}),file('denied',{allowedActions:['shares.manage']}),file('foreign',{ownerId:'other'}),
    file('trash',{deletedAt:'today'}),file('archive',{archivedAt:'today'}),file('svg',{mimeType:'image/svg+xml'}),...Array.from({length:32},(_,i)=>file('extra-'+i))]
  const calls=[],sent=[],errors=[],assets=[]
  const videoPaths=new Set(root.filter(n=>n.mimeType==='video/mp4').map(n=>'/asset/'+n.id))
  const videoRequests=()=>assets.filter(path=>videoPaths.has(path))
  let pickerOpen=false
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(()=>{window.EventSource=class {close(){}}})
  await page.route('**/asset/**',route=>{
    const path=new URL(route.request().url()).pathname
    assets.push(path)
    if(path.endsWith('/thumb-bad-clip') || path.endsWith('/thumb-broken-thumb')) return route.fulfill({status:404})
    return route.fulfill(videoPaths.has(path)?{contentType:'video/mp4',body:testVideo}:{contentType:'image/png',body:image})
  })
  await page.route('**/api/**',route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname,q=url.searchParams
    const json=data=>route.fulfill({json:data})
    if(pickerOpen) calls.push(url)
    if(p==='/api/auth/me')return json({user:{id:'me',username:'本人',role:'USER',globalActions:['files.list']},csrfToken:'test'})
    if(p==='/api/chat/friends')return json({enabled:true,friends:[{id:'peer',username:'朋友',conversationId:'c'}],incoming:[],outgoing:[]})
    if(p.endsWith('/messages')){
      if(req.method()==='POST'){sent.push(req.postDataJSON());return json({id:'sent',seq:'1'})}
      return json({messages:[],hasMore:false,clearedThrough:'0',retentionSeconds:null,serverTime:new Date().toISOString()})
    }
    if(p==='/api/files'){
      const pageNo=Number(q.get('page')),parent=q.get('parentId'),search=q.get('q')
      const items=!pickerOpen?[]:parent?[file('inside')]:search?[file('result')]:pageNo===1?root:[file('last')]
      return json({items,total:pickerOpen&&!parent&&!search?root.length+1:items.length,page:pageNo,pageSize:root.length,breadcrumbs:parent?[{id:'album',name:'album'}]:[]})
    }
    if(p.endsWith('/access')){
      const id=p.split('/')[3]
      return json({viewUrl:'/asset/'+id,thumbnailUrl:['poster','broken-thumb','bad-clip'].includes(id)?'/asset/thumb-'+id:null,downloadUrl:null,expiresAt:new Date(Date.now()+600000).toISOString()})
    }
    return json({})
  })
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('button',{name:'好友与聊天',exact:true}).first().click()
  await page.getByRole('button',{name:'朋友',exact:true}).click()
  pickerOpen=true
  await page.getByRole('button',{name:'从网盘选择',exact:true}).click()
  const picker=page.getByRole('dialog',{name:'从我的网盘选择',exact:true})
  const btn=name=>picker.getByRole('button',{name,exact:true})
  const cover=id=>btn('预览 '+id),select=id=>picker.getByRole('checkbox',{name:'选择 '+id,exact:true}),send=btn('发送附件')
  const grid=picker.getByRole('list',{name:'我的网盘文件'})
  await expect(grid).toHaveCSS('display','grid')
  expect(await grid.evaluate(el=>el.scrollHeight>el.clientHeight && el.scrollWidth===el.clientWidth)).toBe(true)
  expect(await grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBeGreaterThan(1)
  for(const id of ['photo','broken-thumb','poster']){
    await cover(id).scrollIntoViewIfNeeded()
    const img=cover(id).locator('img')
    await expect(img).toHaveAttribute('src',id==='poster'?'/asset/thumb-poster':'/asset/'+id)
    await expect.poll(()=>img.evaluate(el=>el.naturalWidth)).toBeGreaterThan(0)
  }
  await cover('bad-clip').scrollIntoViewIfNeeded()
  await expect.poll(()=>assets.includes('/asset/thumb-bad-clip')).toBe(true)
  expect(videoRequests()).toEqual([])
  for(const id of ['bad-clip','clip']){
    await cover(id).scrollIntoViewIfNeeded()
    await expect(cover(id).getByText('点此预览',{exact:true})).toBeVisible()
    await expect(grid.getByText(id,{exact:true})).toBeVisible()
    await select(id).check()
    await select(id).uncheck()
  }
  await expect(grid.locator('video')).toHaveCount(0)
  expect(videoRequests()).toEqual([])
  await cover('clip').click()
  const preview=page.getByRole('dialog',{name:'clip',exact:true})
  await expect(preview.locator('video[controls]')).toBeVisible()
  await expect.poll(()=>videoRequests().includes('/asset/clip')).toBe(true)
  await preview.getByRole('button',{name:'关闭'}).click()
  await expect(send).toBeDisabled()
  await select('photo').click()
  await cover('broken-thumb').click()
  await expect(page.getByRole('dialog',{name:'broken-thumb',exact:true}).locator('img')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(select('photo')).toBeChecked()
  expect(sent).toHaveLength(0)
  for(const id of ['foreign','trash','archive','svg']) await expect(select(id)).toHaveCount(0)
  await expect(select('readonly')).toBeDisabled()
  await expect(cover('denied')).toBeDisabled()
  await expect(select('denied')).toBeDisabled()
  await cover('extra-28').scrollIntoViewIfNeeded()
  const offset=await grid.evaluate(el=>el.scrollTop)
  expect(offset).toBeGreaterThan(0)
  await cover('extra-28').click()
  await page.getByRole('dialog',{name:'extra-28',exact:true}).getByRole('button',{name:'关闭'}).click()
  expect(await grid.evaluate(el=>el.scrollTop)).toBe(offset)
  await page.setViewportSize({width:1180,height:800})
  await expect.poll(()=>grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBeGreaterThan(2)
  await btn('下一页').click()
  await expect(select('last')).toBeVisible()
  expect(await grid.evaluate(el=>el.scrollTop)).toBe(0)
  await expect(send).toBeDisabled()
  await btn('上一页').click()
  await btn('打开文件夹 album').click()
  await expect(select('inside')).toBeVisible()
  await btn('我的文件').click()
  await picker.getByRole('searchbox').fill('result')
  await btn('搜索').click()
  await select('result').click()
  expect(sent).toHaveLength(0)
  await send.click()
  await expect(picker).not.toBeVisible()
  expect(sent.map(s=>s.nodeId)).toEqual(['result'])
  expect(calls.filter(u=>u.pathname==='/api/files').every(u=>u.searchParams.get('scope')==='mine')).toBe(true)
  expect(calls.some(u=>/\/(foreign|trash|archive|svg|denied)\/access$|\/shares?(\/|$)/.test(u.pathname))).toBe(false)
  expect([...new Set(videoRequests())]).toEqual(['/asset/clip'])
  expect(errors).toEqual([])
  console.log('PASS '+engine+' picker: zero original video requests before explicit preview, media fallbacks, preview/select/send, ACLs, folder/search, pagination, desktop/mobile layout and scroll restoration')
} finally {await browser?.close();await server.close()}
