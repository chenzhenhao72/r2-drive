// Local Playwright UI regression. Start Vite on 127.0.0.1:5179 first.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync} from 'node:fs'
import {testVideo} from './media-fixture.mjs'
import {chromium} from 'playwright'
import {fixtureActor, locationRights, withRights} from './permission-fixture.mjs'
const origin=process.env.PERMISSION_UI_TEST_ORIGIN || 'http://127.0.0.1:5179'
const movie=testVideo
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII=','base64')
const future=()=>new Date(Date.now()+600_000).toISOString()
const node=(id,name,mimeType='image/png',extra={})=>({id,name,mimeType,kind:'file',ownerId:'admin',ownerName:'admin',parentId:null,sizeBytes:100,createdAt:new Date().toISOString(),deletedAt:null,hasThumbnail:false,...extra})
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(fn,label) {for(let i=0;i<300;i++){if(fn())return;await wait(20)}throw new Error(`timeout: ${label}`)}
const state={nodes:[node('a','A.png'),node('b','B.png'),node('v','movie.mp4','video/mp4'),node('pending','待删除.png','image/png',{deletedAt:new Date().toISOString(),purgePending:true}),node('normal','普通回收.png','image/png',{deletedAt:new Date().toISOString()})],access:new Map(),publicCalls:0,publicRevoked:false,publicVideo:false,holdCreateA:false,holdDeleteA:false,releaseCreate:[],releaseDelete:[],releaseAccess:[],holdAccessA:false,shortAccessB:false,postsA:0,restoreCalls:0,permanentCalls:0,shares:new Map([['b',{url:`${origin}/s/b`,fileUrl:`${origin}/s/b/file`,shareExpiresAt:null}]])}
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser=await chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required'],...(existsSync(chrome)?{executablePath:chrome}:{})})
const context=await browser.newContext({viewport:{width:1024,height:768}})
const page=await context.newPage();page.setDefaultTimeout(5000);page.on('dialog',dialog=>dialog.accept());page.on('pageerror',e=>console.error('PAGE_ERROR',e.message))
await page.route('**/fixture/**',route=>{
  const isVideo=route.request().url().includes('/video'), bytes=isVideo?movie:png, range=route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/)
  if(isVideo && range) {const start=Number(range[1]),end=Math.min(range[2]?Number(range[2]):bytes.length-1,bytes.length-1);return route.fulfill({status:206,contentType:'video/mp4',headers:{'accept-ranges':'bytes','content-range':`bytes ${start}-${end}/${bytes.length}`},body:bytes.subarray(start,end+1)})}
  return route.fulfill({status:200,contentType:isVideo?'video/mp4':'image/png',headers:{'accept-ranges':'bytes'},body:bytes})
})
await page.route('**/api/**',async route=>{
 const req=route.request(),url=new URL(req.url()),path=url.pathname,method=req.method()
 const send=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
 if(path==='/api/auth/me')return send({user:fixtureActor({id:'admin',username:'admin',role:'ADMIN'}),csrfToken:'csrf'})
 if(path==='/api/users' || path==='/api/admin/users')return send({items:[],total:0,page:1,pageSize:50})
 if(path==='/api/usage')return send({activeBytes:0,trashBytes:0,activeFiles:3,trashFiles:2})
 if(path==='/api/files') {const nodes=state.nodes.filter(n=>!n.deletedAt);return send({items:nodes.map(withRights),total:nodes.length,page:1,pageSize:50,breadcrumbs:[],allowedActions:locationRights})}
 if(path==='/api/trash' && method==='GET') {const nodes=state.nodes.filter(n=>n.deletedAt);return send({items:nodes.map(withRights),total:nodes.length,page:1,pageSize:50})}
 if(path==='/api/trash/restore') {state.restoreCalls++;return send({results:req.postDataJSON().ids.map(id=>({id,ok:true}))})}
 if(path==='/api/trash/pending/permanent') {state.permanentCalls++;state.nodes=state.nodes.filter(n=>n.id!=='pending');return send({ok:true})}
 let m=path.match(/^\/api\/files\/([^/]+)\/share$/)
 if(m) {
   const id=m[1]
   if(method==='GET')return send({share:state.shares.get(id)||null})
   if(method==='POST' && id==='a') {state.postsA++;if(state.holdCreateA)await new Promise(resolve=>state.releaseCreate.push(resolve))}
   if(method==='DELETE' && id==='a' && state.holdDeleteA)await new Promise(resolve=>state.releaseDelete.push(resolve))
   if(method==='DELETE'){state.shares.delete(id);return send({ok:true})}
   const value={url:`${origin}/s/${id}`,fileUrl:`${origin}/s/${id}/file`,shareExpiresAt:null};state.shares.set(id,value);return send(value)
 }
 m=path.match(/^\/api\/files\/([^/]+)\/access$/)
 if(m) {const id=m[1],n=(state.access.get(id)||0)+1;state.access.set(id,n);if(id==='a' && state.holdAccessA)await new Promise(resolve=>state.releaseAccess.push(resolve));const expiresAt=id==='b' && state.shortAccessB && n===1?new Date(Date.now()+1600).toISOString():future();return send({viewUrl:`${origin}/fixture/${id==='v'?'video':'image'}?id=${id}&v=${n}`,downloadUrl:`${origin}/fixture/download?id=${id}&v=${n}`,thumbnailUrl:null,expiresAt})}
 if(path.startsWith('/api/public/shares/')) {state.publicCalls++;if(state.publicRevoked)return send({error:'分享不存在'},404);return send({name:state.publicVideo?'public.mp4':'public.png',mimeType:state.publicVideo?'video/mp4':'image/png',sizeBytes:100,shareExpiresAt:'2035-01-01T00:00:00.000Z',viewUrl:`${origin}/fixture/${state.publicVideo?'video':'image'}?public=${state.publicCalls}`,downloadUrl:`${origin}/fixture/download?public=${state.publicCalls}`,expiresAt:future()})}
 console.error('UNMOCKED',method,path);return send({error:'unmocked'},404)
})
async function openShare(name){const card=page.locator('.file-card').filter({has:page.getByRole('button',{name:`预览 ${name}`})});const details=card.locator('details');if(!await details.evaluate(el=>el.open))await card.locator('summary').click();await card.getByRole('button',{name:'分享',exact:true}).click()}
const dialog=()=>page.locator('dialog[open]')
const close=async()=>dialog().getByRole('button',{name:'关闭'}).click()
const visible=async()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
async function checkVideoRefresh(locator, counter) {
 await locator.waitFor({state:'visible'});await locator.evaluate(v=>new Promise(resolve=>v.readyState>=1?resolve():v.addEventListener('loadedmetadata',resolve,{once:true})))
 await locator.evaluate(v=>new Promise(resolve=>{v.pause();v.addEventListener('seeked',resolve,{once:true});v.currentTime=0.35}))
 const before=counter();await visible();await until(()=>counter()>before,'video refresh request')
 await page.waitForFunction(({before})=>{const v=document.querySelector('dialog[open] video, .public-preview video');return v && v.currentSrc.includes(`=${before+1}`) && v.readyState>=1},{before})
 let saved=await locator.evaluate(v=>({time:v.currentTime,paused:v.paused}))
 assert.equal(saved.paused,true);assert.ok(Math.abs(saved.time-0.35)<0.12,JSON.stringify(saved))
 await locator.evaluate(async v=>{v.playbackRate=0.1;await v.play()})
 const before2=counter();await visible();await until(()=>counter()>before2,'playing video refresh request')
 await page.waitForFunction(({before})=>{const v=document.querySelector('dialog[open] video, .public-preview video');return v && v.currentSrc.includes(`=${before+1}`) && v.readyState>=1 && !v.paused},{before:before2})
 saved=await locator.evaluate(v=>({time:v.currentTime,paused:v.paused}))
 assert.equal(saved.paused,false);assert.ok(saved.time>0.20,JSON.stringify(saved))
}
try {
 await page.goto(origin);await page.getByRole('button',{name:'预览 A.png'}).waitFor()
 const browserDigest=await page.evaluate(async()=>{
   const {createCompletionBody}=await import('/src/upload.ts')
   const parts=Array.from({length:10_000},(_,i)=>({partNumber:i+1,eTag:`"fixture-${i+1}"`}))
   return createCompletionBody(parts)
 })
 const tuples=Array.from({length:10_000},(_,i)=>[i+1,`fixture-${i+1}`])
 assert.deepEqual(browserDigest,{partCount:10_000,partsDigest:createHash('sha256').update(JSON.stringify(tuples)).digest('hex')})
 // A's delayed create must not write into B after A is closed.
 state.holdCreateA=true;await openShare('A.png');await dialog().getByRole('button',{name:'创建分享'}).click();await until(()=>state.releaseCreate.length===1,'A create held');await close()
 await openShare('B.png');await dialog().getByLabel('分享链接').waitFor();assert.match(await dialog().getByLabel('分享链接').inputValue(),/\/s\/b$/)
 state.releaseCreate.shift()();await wait(150);assert.match(await dialog().getByLabel('分享链接').inputValue(),/\/s\/b$/);await close();state.holdCreateA=false
 // A's delayed revocation must not clear B's newly opened modal.
 await openShare('A.png');await dialog().getByLabel('分享链接').waitFor();state.holdDeleteA=true;await dialog().getByRole('button',{name:'撤销分享'}).click();await until(()=>state.releaseDelete.length===1,'A revoke held');await close()
 await openShare('B.png');await dialog().getByLabel('分享链接').waitFor();state.releaseDelete.shift()();await wait(150);assert.match(await dialog().getByLabel('分享链接').inputValue(),/\/s\/b$/);await close()
 // Reopening A while its revocation is still running must wait for that operation.
 state.holdDeleteA=false;await openShare('A.png');await dialog().getByRole('button',{name:'创建分享'}).click();await dialog().getByLabel('分享链接').waitFor();state.holdDeleteA=true;await dialog().getByRole('button',{name:'撤销分享'}).click();await until(()=>state.releaseDelete.length===1,'second revoke held');await close()
 const posts=state.postsA;await openShare('A.png');await wait(150);assert.equal(state.postsA,posts);state.releaseDelete.shift()();await dialog().getByText('尚未创建分享').waitFor();assert.equal(state.postsA,posts);await close();state.holdDeleteA=false
 // Short-lived signed URLs renew before expiry without a visibility event.
 state.shortAccessB=true;await page.getByRole('button',{name:'预览 B.png'}).click();await dialog().locator('img[alt="B.png"]').waitFor();await until(()=>state.access.get('b')>=2,'automatic before-expiry refresh');await page.waitForFunction(()=>document.querySelector('dialog[open] img')?.src.includes('v=2'));await close()
 // A late preview-access response cannot replace a newly opened B preview.
 state.holdAccessA=true;await page.getByRole('button',{name:'预览 A.png'}).click();await until(()=>state.releaseAccess.length===1,'A preview access held');await close();await page.getByRole('button',{name:'预览 B.png'}).click();await dialog().locator('img[alt="B.png"]').waitFor();state.releaseAccess.shift()();await wait(150);assert.equal(await dialog().locator('img[alt="B.png"]').count(),1);await close();state.holdAccessA=false
 // A failed image refresh finishing after switching previews must not hide B.
 await page.getByRole('button',{name:'预览 A.png'}).click();await dialog().locator('img[alt="A.png"]').waitFor();state.holdAccessA=true
 await dialog().locator('img[alt="A.png"]').dispatchEvent('error');await until(()=>state.releaseAccess.length===1,'A image error refresh held');await close()
 await page.getByRole('button',{name:'预览 B.png'}).click();await dialog().locator('img[alt="B.png"]').waitFor();state.releaseAccess.shift()();await wait(150);assert.equal(await dialog().locator('img[alt="B.png"]').count(),1);await close();state.holdAccessA=false
 // Preview image and download use fresh URLs after returning from background.
 await page.getByRole('button',{name:'预览 A.png'}).click();await dialog().locator('img[alt="A.png"]').waitFor();const before=state.access.get('a');await visible();await until(()=>state.access.get('a')>before,'image access refresh');await page.waitForFunction(n=>document.querySelector('dialog[open] img')?.src.includes(`v=${n}`),before+1);assert.match(await dialog().getByRole('link',{name:'下载原文件'}).getAttribute('href'),new RegExp(`v=${before+1}`));await close()
 // Both paused and playing video state survive URL refresh.
 await page.getByRole('button',{name:'预览 movie.mp4'}).click();await checkVideoRefresh(dialog().locator('video'),()=>state.access.get('v'));await close()
 // Partially purged trash entries cannot be restored but permanent deletion remains available.
 await page.locator('.side-nav').getByRole('button',{name:'回收站'}).click();const card=page.locator('.file-card').filter({hasText:'待删除.png'});await card.getByText('历史删除待核查').waitFor();await card.locator('summary').click();assert.equal(await card.getByRole('button',{name:'恢复',exact:true}).isDisabled(),true);assert.equal(await card.getByRole('button',{name:'移出回收站',exact:true}).isDisabled(),true);await card.locator('summary').click();await card.getByRole('checkbox').check();await page.getByRole('checkbox',{name:'选择 普通回收.png'}).check();assert.equal(await page.getByRole('button',{name:'恢复',exact:true}).isDisabled(),true);assert.equal(await page.getByRole('button',{name:'移出回收站',exact:true}).isDisabled(),true);await page.getByRole('checkbox',{name:'选择 普通回收.png'}).uncheck();assert.match(await page.locator('body').innerText(),/历史删除待核查/);assert.equal(state.restoreCalls,0);assert.equal(state.permanentCalls,0);await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:'.runtime/frontend-retention-backup/purge-mobile.png',fullPage:true});await page.setViewportSize({width:1024,height:768})
 // Public links refresh and a revoked share becomes explicitly unavailable.
 await page.goto(`${origin}/s/public-token`);await page.getByRole('heading',{name:'public.png'}).waitFor();await page.getByText(/分享有效期至/).waitFor();let n=state.publicCalls;await visible();await until(()=>state.publicCalls>n,'public refresh');await page.waitForFunction(n=>document.querySelector('.public-preview img')?.src.includes(`public=${n}`),n+1);state.publicRevoked=true;await page.getByRole('link',{name:'下载文件'}).click();await page.getByText(/分享已失效或已被撤销/).waitFor();assert.equal(await page.getByRole('link',{name:'下载文件'}).count(),0)
 state.publicRevoked=false;state.publicVideo=true;await page.goto(`${origin}/s/video-token`);await page.getByRole('heading',{name:'public.mp4'}).waitFor();await checkVideoRefresh(page.locator('.public-preview video'),()=>state.publicCalls)
 console.log('PASS browser WebCrypto 10000-part compact digest')
 console.log('PASS share create/revoke races and same-file reopen serialization')
 console.log('PASS scheduled/visibility image/video renewal, preview race guard, video time/playback preservation, revoked download')
 console.log('PASS legacy purge-pending quarantine, disabled batch restore and logical archive')
} finally {state.releaseCreate.splice(0).forEach(resolve=>resolve());state.releaseDelete.splice(0).forEach(resolve=>resolve());state.releaseAccess.splice(0).forEach(resolve=>resolve());await context.close();await browser.close()}
