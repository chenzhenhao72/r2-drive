// Browser integration against an in-memory API/R2 fixture; never contacts production.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { testVideo } from './media-fixture.mjs'
import { fixtureActor, locationRights, withRights } from './permission-fixture.mjs'
const origin=process.env.PERMISSION_UI_TEST_ORIGIN || 'http://127.0.0.1:5179'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII=','base64')
const picture=`data:image/png;base64,${png.toString('base64')}`
const movie=`data:video/mp4;base64,${testVideo.toString('base64')}`
const iso='2026-11-09T13:41:00.000Z'
const base=(id,name,kind='file',ownerId='admin',mimeType='image/png',parentId=null)=>({id,name,kind,ownerId,ownerName:ownerId,parentId,mimeType:kind==='folder'?null:mimeType,sizeBytes:kind==='folder'?0:1024,createdAt:iso,deletedAt:null,hasThumbnail:false})
const wait = ms=>new Promise(r=>setTimeout(r,ms))
async function until(predicate, label) { for(let i=0;i<300;i++){if(predicate()) return; await wait(20)} throw new Error(`timeout: ${label}`) }
function makeState(user='admin') {
 return {user, signedIn:true, nodes:[base('folder','相册','folder'),base('p1','photo-01.png'),base('p2','photo-02.png'),base('video','movie.mp4','file','admin','video/mp4'),...Array.from({length:50},(_,i)=>base(`f${i}`,`file-${String(i).padStart(2,'0')}.png`)),base('q1','demo-photo.png','file','demo')], inits:[],puts:[],pending:[],hold:false,failIds:new Set(),passwordChanged:false,usageCalls:[],shares:new Map(),confirmations:[]}
}
async function install(page,state) {
 page.on('dialog', dialog=>{state.confirmations.push(dialog.message());return dialog.accept()})
 page.on('pageerror', error=>{console.error('PAGE_ERROR',error.message)})
 await page.route('**/r2/**',async route=>{
   state.puts.push(route.request().url())
   if(state.hold) await new Promise(resolve=>state.pending.push(resolve))
   try {await route.fulfill({status:200,headers:{'access-control-allow-origin':'*','access-control-expose-headers':'ETag','etag':'"fixture-etag"'},body:''})} catch {}
 })
 await page.route('**/api/**',async route=>{
   const req=route.request(), url=new URL(req.url()), path=url.pathname, method=req.method()
   const body=()=>req.postDataJSON() || {}
   const send=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
   const actor=()=>fixtureActor({id:state.user,username:state.user,role:state.user==='admin'?'ADMIN':'USER'})
   const current=actor()
   if(path==='/api/auth/me') return send({user:state.signedIn?current:null,csrfToken:state.signedIn?'fixture-csrf':null})
   if(path==='/api/auth/login') {state.signedIn=true; state.user=body().username; return send({user:actor(),csrfToken:'fixture-csrf'})}
   if(path==='/api/auth/logout') {state.signedIn=false; return send({ok:true})}
   if(path.startsWith('/api/public/shares/')) return send({name:'shared.png',mimeType:'image/png',sizeBytes:1024,viewUrl:picture,downloadUrl:picture,expiresAt:new Date(Date.now()+600_000).toISOString()})
   if(path==='/api/auth/password') {state.passwordChanged=body().newPassword==='12345678';return send({ok:true})}
   if(path==='/api/users' || path==='/api/admin/users') return send({items:[{id:'admin',username:'admin',role:'ADMIN'},{id:'demo',username:'demo',role:'USER'}],total:2,page:1,pageSize:50})
   if(path==='/api/config') return send({maxUploadBytes:20*1024**3,partSize:16*1024**2})
   if(path==='/api/usage') {state.usageCalls.push(Object.fromEntries(url.searchParams));return send({activeBytes:71*1024**3,trashBytes:32*1024**2,activeFiles:501,trashFiles:9})}
   if(path==='/api/files' && method==='GET') {
     let data=state.nodes.filter(n=>!n.deletedAt && !n.archivedAt && (n.parentId||'')===(url.searchParams.get('parentId')||''))
     const scope=url.searchParams.get('scope'), owner=url.searchParams.get('ownerId')
     if(current.role!=='ADMIN'||scope!=='all') data=data.filter(n=>n.ownerId===current.id)
     else if(owner) data=data.filter(n=>n.ownerId===owner)
     const q=(url.searchParams.get('q')||'').toLowerCase(), type=url.searchParams.get('type')
     data=data.filter(n=>n.name.toLowerCase().includes(q) && (type==='all'||n.kind==='folder'||n.mimeType?.startsWith(`${type}/`)))
     const number=Number(url.searchParams.get('page')||1), parent=state.nodes.find(n=>n.id===url.searchParams.get('parentId'))
     return send({items:data.slice((number-1)*50,number*50).map(withRights),total:data.length,page:number,pageSize:50,breadcrumbs:parent?[{id:parent.id,name:parent.name}]:[],allowedActions:((parent?.ownerId || owner || current.id)===current.id)?locationRights:['files.list','files.move']})
   }
   if(path==='/api/trash' && method==='GET') {
     const data=state.nodes.filter(n=>n.deletedAt && !n.archivedAt && (current.role==='ADMIN' && url.searchParams.get('scope')==='all'||n.ownerId===current.id)), number=Number(url.searchParams.get('page')||1)
     return send({items:data.slice((number-1)*50,number*50).map(withRights),total:data.length,page:number,pageSize:50})
   }
   if(path==='/api/folders' && method==='POST') {const data=body(),node=base(`new${Date.now()}`,data.name,'folder',current.id,null,data.parentId);state.nodes.unshift(node);return send({item:node})}
   if(path==='/api/files/trash' || path==='/api/trash/restore') {
     return send({results:body().ids.map(id=>{const node=state.nodes.find(n=>n.id===id); if(state.failIds.has(id)) return {id,ok:false,error:'模拟处理失败'}; if(node) node.deletedAt=path.endsWith('trash')?iso:null; return {id,ok:true}})})
   }
   let match=path.match(/^\/api\/files\/([^/]+)\/access$/)
   if(match) return send({viewUrl:match[1]==='video'?movie:picture,downloadUrl:picture,thumbnailUrl:picture,expiresAt:new Date(Date.now()+600_000).toISOString()})
   match=path.match(/^\/api\/files\/([^/]+)\/share$/)
   if(match) {const id=match[1];if(method==='GET')return send({share:state.shares.get(id)||null});if(method==='DELETE'){state.shares.delete(id);return send({ok:true})};const value={url:`${origin}/s/token-${id}`,fileUrl:`${origin}/s/token-${id}/file`,shareExpiresAt:null};state.shares.set(id,value);return send(value)}
   match=path.match(/^\/api\/files\/([^/]+)\/thumbnail(\/complete)?$/)
   if(match) return send(match[2]?{ok:true}:{uploadUrl:`${origin}/r2/thumb/${match[1]}`,key:`thumb-${match[1]}`,headers:{'Content-Type':'image/jpeg'}})
   match=path.match(/^\/api\/files\/([^/]+)$/)
   if(match && method==='PATCH') {const node=state.nodes.find(n=>n.id===match[1]);Object.assign(node,body());return send({item:node})}
   match=path.match(/^\/api\/trash\/([^/]+)\/permanent$/)
   if(match && method==='DELETE') {state.nodes.find(n=>n.id===match[1]).archivedAt=iso;return send({ok:true})}
   if(path==='/api/uploads' && method==='POST') {const data=body(),id=`upload-${state.inits.length+1}`;state.inits.push({id,...data});return send({id,partSize:16*1024**2,partCount:Math.ceil(data.sizeBytes/(16*1024**2))})}
   match=path.match(/^\/api\/uploads\/([^/]+)\/parts$/)
   if(match) return send({parts:body().partNumbers.map(n=>({partNumber:n,url:`${origin}/r2/part/${match[1]}/${n}`}))})
   match=path.match(/^\/api\/uploads\/([^/]+)\/complete$/)
   if(match) {const upload=state.inits.find(u=>u.id===match[1]),node=base(`done-${match[1]}`,upload.filename,'file',current.id,upload.mimeType,upload.parentId);state.nodes.unshift(node);return send({item:node})}
   if(/^\/api\/uploads\//.test(path) && method==='DELETE') return send({ok:true})
   console.error('UNMOCKED',method,path);return send({error:'unmocked fixture'},404)
 })
}
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser=await chromium.launch({headless:true, ...(existsSync(chrome) ? {executablePath:chrome} : {})})
const output=[]
try {
 const context=await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true})
 const page=await context.newPage(), state=makeState(); await install(page,state)
 await page.goto(origin); await page.waitForLoadState('networkidle')
 await page.getByRole('button',{name:'预览 photo-01.png'}).waitFor()
 assert.equal(await page.locator('.file-card').count(),50)
 assert.match(await page.locator('.usage-card').innerText(),/71\.0 GiB/)
 assert.match(await page.locator('.usage-card').innerText(),/32\.0 MiB/)
 assert.match(await page.locator('.usage-card').innerText(),/501/)
 await page.getByRole('button',{name:'预览 photo-01.png'}).click()
 let modal=page.locator('dialog[open]')
 assert.equal(await modal.getByText('photo-01.png',{exact:true}).count(),1)
 await modal.getByRole('button',{name:'放大图片'}).click(); assert.equal(await modal.getByText('125%').count(),1)
 await modal.getByRole('button',{name:'下一张'}).click(); await modal.getByText('photo-02.png',{exact:true}).waitFor(); assert.equal(await modal.getByText('100%').count(),1)
 await modal.getByRole('button',{name:'上一张'}).click(); await modal.getByText('photo-01.png',{exact:true}).waitFor()
 await modal.getByRole('button',{name:'关闭'}).click()
 await page.getByRole('button',{name:'列表视图'}).click(); assert.equal(await page.locator('.list-view').count(),1)
 await page.getByRole('button',{name:'网格视图'}).click(); assert.equal(await page.locator('.list-view').count(),0)
 await page.getByRole('button',{name:'下一页'}).click(); await page.getByText('2 / 2',{exact:true}).waitFor(); await page.getByRole('button',{name:'预览 file-46.png'}).waitFor(); assert.equal(await page.locator('.file-card').count(),4)
 await page.getByRole('button',{name:'上一页'}).click(); await page.getByRole('button',{name:'预览 photo-01.png'}).waitFor()
 await page.getByRole('button',{name:'预览 movie.mp4'}).click(); modal=page.locator('dialog[open]'); await modal.locator('video[controls]').waitFor({state:'attached'}); assert.equal(await modal.locator('video[controls]').count(),1); await modal.getByRole('button',{name:'关闭'}).click()
 await page.getByRole('button',{name:'新建文件夹'}).click(); modal=page.locator('dialog[open]'); await modal.getByLabel('文件夹名称').fill('新相册'); await modal.getByRole('button',{name:'创建文件夹'}).click(); await page.getByRole('button',{name:'打开文件夹 新相册'}).waitFor()
 let card=page.locator('.file-card').filter({has:page.getByRole('button',{name:'预览 photo-01.png'})})
 await card.locator('summary').click(); await card.getByRole('button',{name:'重命名'}).click(); modal=page.locator('dialog[open]'); await modal.getByLabel('名称').fill('renamed.png'); await modal.getByRole('button',{name:'保存',exact:true}).click(); await page.getByRole('button',{name:'预览 renamed.png'}).waitFor()
 card=page.locator('.file-card').filter({has:page.getByRole('button',{name:'预览 renamed.png'})}); await card.locator('summary').click(); await card.getByRole('button',{name:'分享',exact:true}).click(); modal=page.locator('dialog[open]'); await modal.getByRole('button',{name:'创建分享'}).click(); await modal.getByLabel('分享链接').waitFor(); assert.match(await modal.getByLabel('分享链接').inputValue(),/token-p1/); await modal.getByRole('button',{name:'撤销分享'}).click(); await modal.getByText('尚未创建分享').waitFor(); await modal.getByRole('button',{name:'关闭'}).click()
 card=page.locator('.file-card').filter({has:page.getByRole('button',{name:'预览 renamed.png'})}); if(!await card.locator('details').evaluate(el=>el.open)) await card.locator('summary').click(); await card.getByRole('button',{name:'移动',exact:true}).click(); modal=page.locator('dialog[open]'); await modal.getByRole('button',{name:/相册/}).first().click(); await modal.getByRole('button',{name:'移动到此处'}).click(); await until(()=>state.nodes.find(n=>n.id==='p1').parentId!==null,'move')
 state.failIds.add('f1'); await page.getByRole('checkbox',{name:'选择 file-00.png'}).check(); await page.getByRole('checkbox',{name:'选择 file-01.png'}).check(); await page.getByRole('button',{name:'移入回收站',exact:true}).click(); await page.getByRole('alert').getByText('file-01.png：模拟处理失败').waitFor(); assert.ok(state.nodes.find(n=>n.id==='f0').deletedAt); assert.equal(state.nodes.find(n=>n.id==='f1').deletedAt,null); assert.equal(await page.getByRole('checkbox',{name:'选择 file-01.png'}).isChecked(),true)
 state.failIds.clear(); await page.getByRole('button',{name:'移入回收站',exact:true}).click(); await until(()=>!!state.nodes.find(n=>n.id==='f1').deletedAt,'retry partial failure')
 await page.locator('.side-nav').getByRole('button',{name:'回收站'}).click(); await page.getByRole('checkbox',{name:'选择 file-00.png'}).check(); await page.getByRole('checkbox',{name:'选择 file-01.png'}).check(); await page.getByRole('button',{name:'移出回收站',exact:true}).click(); await until(()=>state.nodes.filter(n=>n.id==='f0'||n.id==='f1').every(n=>n.archivedAt),'logical archive');assert.ok(state.confirmations.some(value=>/R2.*不.*释放空间/.test(value)))
 await page.locator('.side-nav').getByRole('button',{name:'全部文件'}).click(); await page.getByLabel('搜索当前文件夹').fill('file-49'); await page.getByRole('button',{name:'预览 file-49.png'}).waitFor(); assert.equal(await page.locator('.file-card').count(),1); await page.getByLabel('搜索当前文件夹').fill(''); await page.getByRole('button',{name:'预览 photo-02.png'}).waitFor()
 await page.getByRole('checkbox',{name:'选择 photo-02.png'}).check(); await page.getByRole('button',{name:'移入回收站',exact:true}).click(); await page.getByText('已移入回收站 1 项').waitFor(); assert.ok(state.nodes.find(n=>n.id==='p2').deletedAt)
 await page.locator('.side-nav').getByRole('button',{name:'回收站'}).click(); await page.getByRole('checkbox',{name:'选择 photo-02.png'}).check(); await page.getByRole('button',{name:'恢复',exact:true}).click(); await page.getByText('已恢复 1 项').waitFor(); assert.equal(state.nodes.find(n=>n.id==='p2').deletedAt,null)
 await page.locator('.side-nav').getByRole('button',{name:'全部文件'}).click(); await page.getByLabel('查看用户范围').selectOption('demo'); await page.getByRole('button',{name:'预览 demo-photo.png'}).waitFor(); assert.equal(await page.getByRole('button',{name:'新建文件夹'}).isDisabled(),true)
 assert.ok(state.usageCalls.some(call=>call.scope==='all' && call.ownerId==='demo'))
 await page.getByLabel('查看用户范围').selectOption('mine'); await page.getByRole('button',{name:'修改密码'}).first().click(); modal=page.locator('dialog[open]'); await modal.getByLabel('当前密码').fill('oldpassword'); await modal.getByLabel('新密码',{exact:true}).fill('12345678'); await modal.getByLabel('确认新密码').fill('12345678'); await modal.getByRole('button',{name:'保存密码'}).click(); assert.equal(state.passwordChanged,true)
 await page.screenshot({path:'.runtime/frontend-retention-backup/desktop-check.png',fullPage:true})
 output.push('desktop: pagination=50, full usage, preview next/previous/zoom, video controls, grid/list, folder, rename/move/share, partial batch failure/retry, logical archive, search, trash/restore, owner, password')
 // Real browser upload queue: hold direct PUTs, then pause/resume/cancel.
 state.hold=true
 await page.getByLabel('选择图片或视频').setInputFiles(['up1.png','up2.png','up3.png'].map(name=>({name,mimeType:'image/png',buffer:png})))
 await until(()=>state.inits.length===2 && state.puts.length>=2,'desktop two concurrent PUTs')
 await wait(100); assert.equal(state.inits.length,2)
 await page.getByLabel('暂停 up1.png').click(); await until(()=>state.inits.length===3,'third starts after pause')
 await page.getByLabel('继续 up1.png').click(); await page.getByText('等待继续',{exact:false}).waitFor()
 await page.getByLabel('取消 up3.png').click(); await until(()=>state.puts.filter(url=>url.includes('/upload-1/')).length>=2,'resume after slot opens')
 await page.getByLabel('取消 up1.png').click(); await page.getByLabel('取消 up2.png').click()
 await page.locator('.upload-panel.collapsed').waitFor(); await page.locator('.upload-title').click(); assert.equal(await page.locator('.upload-items').isVisible(),true)
 state.pending.splice(0).forEach(resolve=>resolve()); state.hold=false
 output.push('desktop: two-file queue, pause, queued resume, cancel, automatic collapse/reopen')
 await context.close()
 const mobileContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1})
 const mobile=await mobileContext.newPage(), m=makeState('demo'); m.nodes=[base('qfolder','手机相册','folder','demo'),base('qa','手机照片.png','file','demo')]; await install(mobile,m)
 await mobile.goto(origin); await mobile.waitForLoadState('networkidle'); await mobile.getByRole('button',{name:'预览 手机照片.png'}).waitFor()
 assert.equal(await mobile.locator('.file-card').count(),2)
 let metrics=await mobile.evaluate(()=>{let cards=[...document.querySelectorAll('.file-card')].map(x=>x.getBoundingClientRect());let date=document.querySelector('.file-date').getBoundingClientRect();let menu=document.querySelector('.card-menu').getBoundingClientRect();return {width:document.documentElement.scrollWidth,viewport:innerWidth,x:cards.map(x=>x.x),dateRight:date.right,menuLeft:menu.left}})
 assert.ok(metrics.x[1]>metrics.x[0],JSON.stringify(metrics)); assert.ok(metrics.width<=metrics.viewport,JSON.stringify(metrics)); assert.ok(metrics.dateRight<=metrics.menuLeft,JSON.stringify(metrics))
 await mobile.getByRole('button',{name:'列表视图'}).click(); assert.equal(await mobile.locator('.list-view').count(),1); metrics=await mobile.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:innerWidth})); assert.ok(metrics.width<=metrics.viewport,JSON.stringify(metrics))
 await mobile.getByRole('button',{name:'网格视图'}).click()
 // A completed upload collapses automatically but can be reopened.
 await mobile.getByLabel('选择图片或视频').setInputFiles({name:'done.png',mimeType:'image/png',buffer:png})
 await mobile.locator('.upload-panel.collapsed').waitFor({timeout:10000}); assert.equal(await mobile.locator('.upload-items').count(),0); assert.ok(m.puts.some(url=>url.includes('/r2/thumb/')), 'thumbnail goes to signed R2 URL')
 await mobile.screenshot({path:'.runtime/frontend-retention-backup/mobile-check.png',fullPage:true})
 await mobile.locator('.upload-title').click(); assert.equal(await mobile.locator('.upload-items').isVisible(),true)
 m.hold=true
 await mobile.getByLabel('选择图片或视频').setInputFiles(['m1.png','m2.png'].map(name=>({name,mimeType:'image/png',buffer:png})))
 await until(()=>m.inits.length===2,'mobile starts only first new task'); await wait(100); assert.equal(m.inits.length,2)
 await mobile.getByLabel('取消 m1.png').click(); await until(()=>m.inits.length===3,'mobile starts second after cancel')
 await mobile.getByLabel('取消 m2.png').click(); await mobile.locator('.upload-panel.collapsed').waitFor(); m.pending.splice(0).forEach(resolve=>resolve())
 output.push('mobile 390px: two columns, short date avoids menu, no list overflow, one-file queue, complete panel collapses/reopens, own scope')
 await mobileContext.close()
 const authContext=await browser.newContext({viewport:{width:1280,height:800}}), auth=await authContext.newPage(), authState=makeState('demo'); authState.signedIn=false; await install(auth,authState)
 await auth.goto(origin); await auth.getByLabel('用户名').fill('demo'); await auth.getByLabel('密码',{exact:true}).fill('fixture-password'); await auth.getByRole('button',{name:'登录',exact:true}).click(); await auth.getByRole('button',{name:'预览 demo-photo.png'}).waitFor(); await auth.getByRole('button',{name:'退出登录'}).first().click(); await auth.getByRole('button',{name:'登录',exact:true}).waitFor(); assert.equal(authState.signedIn,false)
 await auth.goto(`${origin}/s/example-token`); await auth.getByText('shared.png',{exact:true}).waitFor(); assert.equal(await auth.getByRole('link',{name:'下载文件'}).count(),1)
 await authContext.close(); output.push('authentication: login/logout; public share preview/download')
 console.log(output.map(x=>`PASS ${x}`).join('\n'))
} finally { await browser.close() }
