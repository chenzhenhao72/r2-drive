// Browser regression for lazy thumbnails. Start Vite on 127.0.0.1:5179 first.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {chromium} from 'playwright'
import {fixtureActor, locationRights, withRights} from './permission-fixture.mjs'
const origin=process.env.PERMISSION_UI_TEST_ORIGIN || 'http://127.0.0.1:5179', png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4n8AAAAASUVORK5CYII=','base64')
const node=(id,kind='file')=>({id,name:id,kind,ownerId:'u',ownerName:'u',parentId:null,mimeType:kind==='file'?'image/png':null,sizeBytes:1,createdAt:new Date().toISOString(),deletedAt:null,hasThumbnail:kind==='file'})
const counts=new Map(), pending=[];let hold=true
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',browser=await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})}),context=await browser.newContext({viewport:{width:1280,height:1000}}),page=await context.newPage();page.setDefaultTimeout(2500)
await page.route('**/thumb/**',route=>{const url=new URL(route.request().url());return url.searchParams.get('ok')==='1'?route.fulfill({status:200,contentType:'image/png',body:png}):route.fulfill({status:403,body:'expired'})})
await page.route('**/api/**',async route=>{
 const url=new URL(route.request().url()),path=url.pathname,send=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
 if(path==='/api/auth/me')return send({user:fixtureActor({id:'u',username:'u',role:'USER'}),csrfToken:'csrf'})
 if(path==='/api/usage')return send({activeBytes:0,trashBytes:0,activeFiles:3,trashFiles:0})
 if(path==='/api/files'){const folder=url.searchParams.get('parentId'),items=folder?[]:[node('folder','folder'),node('recovered'),node('failed'),node('stale')];return send({items:items.map(withRights),total:items.length,allowedActions:locationRights,page:1,pageSize:50,breadcrumbs:folder?[{id:'folder',name:'folder'}]:[]})}
 const match=path.match(/^\/api\/files\/([^/]+)\/access$/)
 if(match){const id=match[1],n=(counts.get(id)||0)+1;counts.set(id,n);if(id==='stale' && n===2 && hold)await new Promise(resolve=>pending.push(resolve));const success=id==='recovered' && n===2 || id==='stale' && n===2;return send({viewUrl:'',downloadUrl:'',thumbnailUrl:`${origin}/thumb/${id}?ok=${success?1:0}&n=${n}`,expiresAt:new Date(Date.now()+600000).toISOString()})}
 return send({error:'unexpected'},404)
})
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(predicate,label){for(let i=0;i<125;i++){if(predicate())return;await wait(20)}throw new Error(`timeout: ${label}`)}
try {
 await page.goto(origin);await page.getByRole('button',{name:'预览 recovered'}).waitFor()
 await until(()=>counts.get('recovered')===2 && counts.get('failed')===2 && counts.get('stale')===2,'one retry for each failed thumbnail')
 await page.waitForFunction(()=>{const el=document.querySelector('img[src*="/thumb/recovered"]');return el && el.naturalWidth>0})
 await wait(250);assert.equal(counts.get('failed'),2)
 const failedCard=page.locator('.file-card').filter({has:page.getByRole('button',{name:'预览 failed'})});assert.equal(await failedCard.locator('img').count(),0);assert.equal(await failedCard.locator('.media-art svg').count(),1)
 await page.getByRole('button',{name:'打开文件夹 folder'}).click();await page.getByText('这里还没有文件').waitFor();pending.shift()();await wait(150);assert.equal(await page.locator('img[src*="/thumb/stale"]').count(),0)
 hold=false;await page.getByRole('button',{name:'全部文件',exact:true}).last().click();await page.getByRole('button',{name:'预览 stale'}).waitFor();await until(()=>counts.get('stale')>=3,'new list access');assert.equal(await page.locator('img[src*="/thumb/stale?ok=1&n=2"]').count(),0)
 console.log('PASS lazy thumbnail re-sign once, successful recovery and failed icon fallback')
 console.log('PASS stale thumbnail retry ignored after changing folder; next list load gets new sequence')
} finally {pending.splice(0).forEach(resolve=>resolve());await context.close();await browser.close()}
