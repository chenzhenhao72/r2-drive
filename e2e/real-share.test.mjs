#!/usr/bin/env node
/*
 * Explicit opt-in browser acceptance of one newly generated image's sharing.
 * This standalone file is outside the default *.spec.ts Playwright discovery.
 *
 * Public app (performs real upload, share, revoke, and targeted logical archive):
 * REAL_SHARE_E2E_ARCHIVE_CONFIRM=LOGICAL_ARCHIVE_ENDPOINT_VERIFIED \
 * REAL_SHARE_E2E_CONFIRM=PUBLIC_UNIQUE_TEST_IMAGE_ONLY \
 * REAL_SHARE_E2E_BASE_URL=https://drive.example.com node e2e/real-share.test.mjs
 * Isolated local tunnel / temporary app and PG:
 * REAL_SHARE_E2E_ARCHIVE_CONFIRM=LOGICAL_ARCHIVE_ENDPOINT_VERIFIED \
 * REAL_SHARE_E2E_CONFIRM=DISPOSABLE_APP_PG_AND_BUCKET \
 * REAL_SHARE_E2E_BASE_URL=http://127.0.0.1:<PORT> node e2e/real-share.test.mjs
 * Offline guards only: node e2e/real-share.test.mjs --self-test
 *
 * R2 credentials stay on the server. Password is read from the ignored
 * .runtime/first-login.txt. No screenshot, trace, HAR, token, password, signed
 * URL, or raw exception is printed or saved. Only the file ID proven by this
 * run's upload completion is moved to trash and logically archived. The
 * dedicated POST archive route has no legacy physical-delete fallback. On any
 * earlier failure, no cleanup mutations occur; only validated IDs are saved.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { deflateSync, inflateSync, crc32 } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const runtime=join(root,'.runtime'), loginFile=join(runtime,'first-login.txt')
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const shareToken=/^[A-Za-z0-9_-]{43}$/
const suffix='.r2.cloudflarestorage.com'
class Failure extends Error { constructor(code){super(code);this.code=code} }
function requireCheck(value,code) {if(!value)throw new Failure(code)}
function acceptedOrigin(raw,confirm) {
  let url;try{url=new URL(raw)}catch{throw new Failure('INVALID_ORIGIN')}
  const clean=url.pathname==='/' && !url.username && !url.password && !url.search && !url.hash
  const local=url.protocol==='http:' && url.hostname==='127.0.0.1' && /^\d+$/.test(url.port) && +url.port>0 && +url.port<65536
  const publicSite=url.origin==='https://drive.example.com' && !url.port
  requireCheck(clean && (local || publicSite),'INVALID_ORIGIN')
  requireCheck((local && confirm==='DISPOSABLE_APP_PG_AND_BUCKET') || (publicSite && confirm==='PUBLIC_UNIQUE_TEST_IMAGE_ONLY'),'CONFIRMATION_MISMATCH')
  return url.origin
}
function checkArchiveConfirmation(value) { requireCheck(value==='LOGICAL_ARCHIVE_ENDPOINT_VERIFIED','LOGICAL_ARCHIVE_CONFIRMATION_REQUIRED') }
function isR2(value) {
  try{const url=new URL(value),host=url.hostname.toLowerCase(),prefix=host.endsWith(suffix)?host.slice(0,-suffix.length):'';return url.protocol==='https:' && !url.port && !!prefix && prefix.split('.').every(part=>/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part)) && !url.username && !url.password}catch{return false}
}
function parseShare(base,value) {
  let url;try{url=new URL(value)}catch{throw new Failure('SHARE_LINK_INVALID')}
  const match=url.pathname.match(/^\/s\/([A-Za-z0-9_-]{43})\/?$/)
  requireCheck(url.origin===base && !url.username && !url.password && !url.search && !url.hash && !!match && shareToken.test(match[1]),'SHARE_LINK_INVALID')
  return {url:url.href,token:match[1]}
}
function parseCredentials(text) {
  const fields=new Map()
  for(const line of text.split(/\r?\n/)){const match=line.match(/^\s*(用户|用户密码)\s*[：:=]\s*(.*?)\s*$/);if(match){requireCheck(!fields.has(match[1]),'CREDENTIALS_FORMAT');fields.set(match[1],match[2])}}
  const username=fields.get('用户'),password=fields.get('用户密码')
  requireCheck(typeof username==='string' && !!username && typeof password==='string' && !!password,'CREDENTIALS_FORMAT')
  return {username,password}
}
async function readCredentials() {
  const dir=await lstat(runtime),file=await lstat(loginFile)
  requireCheck(dir.isDirectory() && !dir.isSymbolicLink() && (dir.mode&0o077)===0 && file.isFile() && !file.isSymbolicLink() && (file.mode&0o077)===0,'CREDENTIALS_PERMISSIONS')
  return parseCredentials(await readFile(loginFile,'utf8'))
}
function validFixtureNode(node,state) {
  return !!node && uuid.test(state.userId || '') && uuid.test(state.nodeId || '') && node.id===state.nodeId && node.ownerId===state.userId && node.name===state.name && node.parentId===null && node.kind==='file' && node.mimeType==='image/png' && node.sizeBytes===state.size
}
function recoverySummary(state){
  return {status:'needs_review',uploadIds:[...new Set(state.uploadIds.filter(id=>uuid.test(id)))],fileIds:uuid.test(state.nodeId || '')?[state.nodeId]:[]}
}
function sameKeys(object,keys){return !!object && typeof object==='object' && !Array.isArray(object) && Object.keys(object).sort().join(',')===[...keys].sort().join(',')}
function chunk(name,bytes){const type=Buffer.from(name,'ascii'),size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(bytes.length);sum.writeUInt32BE(crc32(Buffer.concat([type,bytes]))>>>0);return Buffer.concat([size,type,bytes,sum])}
function makeImage(seed=randomBytes(16)) {
  requireCheck(seed.length===16,'IMAGE_SEED_INVALID')
  const width=64,height=64,head=Buffer.alloc(13),pixels=Buffer.alloc((width*4+1)*height)
  head.writeUInt32BE(width,0);head.writeUInt32BE(height,4);head[8]=8;head[9]=6
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const i=y*(width*4+1)+1+x*4;pixels[i]=(x*3+seed[(x+y)%16])%256;pixels[i+1]=(y*3+seed[(x*3+y)%16])%256;pixels[i+2]=seed[(x+y*5)%16];pixels[i+3]=255}
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))])
}
function hash(bytes){return createHash('sha256').update(bytes).digest('hex')}
function denied(status){return [401,403,404,410].includes(status)}
// Only the run's verified file is eligible. The dedicated POST archive route
// deliberately has no legacy /permanent fallback: old servers must fail closed.
async function runIfClean(failed,cleanup) { if(failed)return false;await cleanup();return true }
async function archiveFixture({expected,node,proven,api,read,allowed=()=>true}) {
  const valid=expected && node && requireCheck && uuid.test(expected.id || '') && uuid.test(expected.ownerId || '') &&
    node.id===expected.id && node.ownerId===expected.ownerId && node.name===expected.name && node.parentId===null &&
    node.kind==='file' && node.sizeBytes===expected.size && node.mimeType===expected.mimeType &&
    Number.isSafeInteger(expected.size) && expected.size>0 && /^[a-f0-9]{64}$/.test(expected.hash || '') && proven===true
  requireCheck(valid,'ARCHIVE_IDENTITY_UNCONFIRMED')
  requireCheck(allowed(),'ARCHIVE_INTERRUPTED')
  const access=await api(`/api/files/${encodeURIComponent(expected.id)}/access`,'GET')
  requireCheck(access.status===200 && isR2(access.body?.viewUrl),'ARCHIVE_ACCESS_UNCONFIRMED')
  const signed=access.body.viewUrl
  requireCheck(allowed(),'ARCHIVE_INTERRUPTED')
  const trash=await api('/api/files/trash','POST',{ids:[expected.id]})
  requireCheck(trash.status===200 && trash.body?.results?.length===1 && trash.body.results[0].id===expected.id && trash.body.results[0].ok===true,'ARCHIVE_TRASH_FAILED')
  requireCheck(allowed(),'ARCHIVE_INTERRUPTED')
  const archived=await api(`/api/trash/${encodeURIComponent(expected.id)}/archive`,'POST')
  requireCheck(archived.status===200 && archived.body?.ok===true,'ARCHIVE_ROUTE_UNAVAILABLE_OR_FAILED')
  requireCheck(allowed(),'ARCHIVE_INTERRUPTED')
  const object=await read(signed)
  requireCheck(object.status===200 && Buffer.isBuffer(object.bytes) && object.bytes.length===expected.size && hash(object.bytes)===expected.hash,'ARCHIVE_CONTENT_UNCONFIRMED')
  return {status:'verified',fileId:expected.id,filesRetained:1,retainedBytes:expected.size,objectContentMatches:true}
}
async function delay(ms){return new Promise(resolve=>setTimeout(resolve,ms))}
async function poll(predicate,timeout,code){const until=Date.now()+timeout;while(Date.now()<until){if(await predicate())return;await delay(100)}throw new Failure(code)}
async function saveSummary(summary,id) {
  let directory=runtime
  try {
    await mkdir(runtime,{recursive:true,mode:0o700})
    const info=await lstat(runtime);requireCheck(info.isDirectory() && !info.isSymbolicLink() && (info.mode&0o077)===0,'SUMMARY_DIRECTORY_INVALID')
  } catch {directory=await mkdtemp(join(tmpdir(),'real-share-summary-'))}
  const path=join(directory,`real-share-summary-${id}.json`)
  await writeFile(path,`${JSON.stringify(summary,null,2)}\n`,{flag:'wx',mode:0o600})
  return path
}

async function runOfflineTests() {
  const assert=(await import('node:assert/strict')).default,net=(await import('node:net')).default
  const originalConnect=net.Socket.prototype.connect, originalFetch=globalThis.fetch
  net.Socket.prototype.connect=function(){throw new Error('OFFLINE_NETWORK_BLOCKED')}
  globalThis.fetch=async()=>{throw new Error('OFFLINE_NETWORK_BLOCKED')}
  try {
    assert.throws(()=>checkArchiveConfirmation(''));assert.doesNotThrow(()=>checkArchiveConfirmation('LOGICAL_ARCHIVE_ENDPOINT_VERIFIED'))
    assert.equal(acceptedOrigin('https://drive.example.com','PUBLIC_UNIQUE_TEST_IMAGE_ONLY'),'https://drive.example.com')
    assert.equal(acceptedOrigin('http://127.0.0.1:43210','DISPOSABLE_APP_PG_AND_BUCKET'),'http://127.0.0.1:43210')
    for(const bad of ['https://drive.example.com.evil.test','http://drive.example.com','https://old-domain.invalid','http://localhost:43210','https://drive.example.com/path'])assert.throws(()=>acceptedOrigin(bad,'PUBLIC_UNIQUE_TEST_IMAGE_ONLY'))
    assert.throws(()=>acceptedOrigin('https://drive.example.com','DISPOSABLE_APP_PG_AND_BUCKET'))
    assert.equal(isR2('https://account.r2.cloudflarestorage.com/object?signature=fake'),true)
    for(const bad of ['http://account.r2.cloudflarestorage.com/x','https://account.r2.cloudflarestorage.com.evil.test/x','https://r2.cloudflarestorage.com/x','https://user@account.r2.cloudflarestorage.com/x'])assert.equal(isR2(bad),false)
    const token='A'.repeat(43),base='https://drive.example.com'
    assert.equal(parseShare(base,`${base}/s/${token}`).token,token)
    for(const bad of [`https://evil.test/s/${token}`,`${base}/s/short`,`${base}/s/${token}?x=1`,`${base}/s/${token}/file`])assert.throws(()=>parseShare(base,bad))
    const creds=parseCredentials('用户：demo\n用户密码：fixture-only\n');assert.equal(creds.username,'demo');assert.equal(creds.password,'fixture-only');assert.throws(()=>parseCredentials('用户：demo'))
    const a=makeImage(Buffer.alloc(16,1)),b=makeImage(Buffer.alloc(16,2));assert.ok(a.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')));assert.notEqual(hash(a),hash(b));assert.equal(a.toString('ascii',37,41),'IDAT');assert.equal(inflateSync(a.subarray(41,41+a.readUInt32BE(33))).length,(64*4+1)*64)
    const expected={userId:'00000000-0000-4000-8000-000000000001',nodeId:'00000000-0000-4000-8000-000000000002',name:'fixture.png',size:a.length}
    const file={id:expected.nodeId,ownerId:expected.userId,name:expected.name,parentId:null,kind:'file',mimeType:'image/png',sizeBytes:a.length}
    assert.equal(validFixtureNode(file,expected),true)
    for(const change of [{id:'00000000-0000-4000-8000-000000000003'},{ownerId:'00000000-0000-4000-8000-000000000003'},{name:'other.png'},{parentId:'folder'},{kind:'folder'},{sizeBytes:a.length+1}])assert.equal(validFixtureNode({...file,...change},expected),false)
    assert.equal(denied(404),true);assert.equal(denied(302),false);assert.equal(denied(200),false)
    const safe=JSON.stringify(recoverySummary({...expected,uploadIds:[expected.nodeId],password:'secret-fixture',token:'token-fixture',signedUrl:'https://example.invalid/secret-fixture'}))
    assert.ok(!safe.includes('secret-fixture') && !safe.includes('token-fixture') && !safe.includes('https://'))
    const probe={id:expected.nodeId,ownerId:expected.userId,name:expected.name,size:a.length,mimeType:'image/png',hash:hash(a)}
    const operations=[]
    const api=async(path,method,body)=>{operations.push({path,method,body});if(path.endsWith('/access'))return {status:200,body:{viewUrl:'https://fixture.r2.cloudflarestorage.com/object?fake=1'}};if(path==='/api/files/trash')return {status:200,body:{results:[{id:probe.id,ok:true}]}};if(path.endsWith('/archive'))return {status:200,body:{ok:true}};throw new Error('unexpected operation')}
    let reads=0
    const result=await archiveFixture({expected:probe,node:file,proven:true,api,read:async()=>{reads++;return {status:200,bytes:a}}})
    assert.equal(result.retainedBytes,a.length);assert.equal(result.filesRetained,1);assert.equal(reads,1)
    assert.deepEqual(operations.map(o=>[o.method,o.path]),[['GET',`/api/files/${probe.id}/access`],['POST','/api/files/trash'],['POST',`/api/trash/${probe.id}/archive`]])
    assert.ok(!operations.some(o=>o.method==='DELETE' || o.path.includes('/permanent')))
    const untouched=[]
    await assert.rejects(archiveFixture({expected:probe,node:{...file,id:'00000000-0000-4000-8000-000000000003'},proven:true,api:async(...args)=>{untouched.push(args)},read:async()=>{}}))
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:false,api:async(...args)=>{untouched.push(args)},read:async()=>{}}))
    assert.equal(untouched.length,0)
    const corrupt=Buffer.from(a);corrupt[0]^=1
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:true,api,read:async()=>({status:200,bytes:corrupt})}))
    const sequence=[]
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:true,api:async(path,method,body)=>{sequence.push(path);if(path.endsWith('/archive'))return {status:404};return api(path,method,body)},read:async()=>{throw new Error('must not read')}}))
    assert.equal(sequence.at(-1),`/api/trash/${probe.id}/archive`)
    const badTrash=[]
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:true,api:async(path,method,body)=>{badTrash.push(path);if(path==='/api/files/trash')return {status:200,body:{results:[{id:'00000000-0000-4000-8000-000000000003',ok:true}]}};return api(path,method,body)},read:async()=>{throw new Error('unexpected')}}))
    assert.deepEqual(badTrash,[`/api/files/${probe.id}/access`,'/api/files/trash'])
    let calls=0
    assert.equal(await runIfClean(true,async()=>{calls++}),false);assert.equal(calls,0)
    assert.equal(await runIfClean(false,async()=>{calls++}),true);assert.equal(calls,1)
    const invalidAccess=[]
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:true,api:async(path)=>{invalidAccess.push(path);return {status:200,body:{viewUrl:'https://example.invalid/object'}}},read:async()=>{}}))
    assert.equal(invalidAccess.length,1)
    await assert.rejects(archiveFixture({expected:probe,node:file,proven:true,allowed:()=>false,api:async()=>{throw new Error('unexpected')},read:async()=>{}}))

  } finally {net.Socket.prototype.connect=originalConnect;globalThis.fetch=originalFetch}
  console.log('OFFLINE_GUARDS_PASS: origin, credentials parsing, share/R2 URL, unique image, exact cleanup identity, revocation statuses')
}

async function run() {
  const runId=randomBytes(12).toString('hex'),name=`real-share-${runId}.png`
  let image
  const report={result:'FAIL',stage:'PREFLIGHT',checks:{},cleanup:{status:'not_started'},startedAt:new Date().toISOString()}
  const state={name,size:0,userId:null,nodeId:null,csrf:null,initAttempts:0,uploadIds:[],completions:[],signedPuts:new Set(),responseTasks:[],uploadsEnabled:false,apiViolations:0,badPuts:0,closing:false,interrupted:false}
  let browser,context,page,anonymous,anonPage,base,firstError=null
  const setFailure=code=>{if(!firstError)firstError=code}
  const onSignal=()=>{state.interrupted=true;void page?.close().catch(()=>{})}
  const checkInterrupted=()=>requireCheck(!state.interrupted,'INTERRUPTED')
  process.once('SIGINT',onSignal);process.once('SIGTERM',onSignal)
  async function api(path,method='GET',data) {
    const headers={Origin:base,...(state.csrf?{'X-CSRF-Token':state.csrf}:{})}
    const response=await context.request.fetch(`${base}${path}`,{method,headers,...(data===undefined?{}:{data}),timeout:30000,maxRedirects:0,failOnStatusCode:false})
    let body=null;try{body=await response.json()}catch{}
    return {status:response.status(),body}
  }
  async function list(path,query='') {
    const items=[]
    for(let pageNumber=1;pageNumber<=100;pageNumber++){
      const result=await api(`${path}?page=${pageNumber}&scope=mine${query}`)
      requireCheck(result.status===200 && Array.isArray(result.body?.items) && Number.isSafeInteger(result.body?.total),'CLEANUP_LIST_FAILED')
      items.push(...result.body.items);if(items.length>=result.body.total)return items
    }
    throw new Failure('CLEANUP_LIST_LIMIT')
  }
  async function activeFixture(){
    const items=await list('/api/files',`&parentId=&q=${encodeURIComponent(name)}&type=all&ownerId=`)
    const matches=items.filter(item=>item.name===name && item.ownerId===state.userId && item.kind==='file' && item.parentId===null)
    requireCheck(matches.length<=1,'CLEANUP_IDENTITY_AMBIGUOUS')
    return matches[0] || null
  }
  async function cleanup() {
    if(!state.initAttempts){report.cleanup.status='not_needed';return}
    requireCheck(!!context && !!state.csrf && uuid.test(state.userId || '') && uuid.test(state.nodeId || '') &&
      state.initAttempts===1 && state.uploadIds.length===1 && state.completions.length===1 &&
      state.completions[0].uploadId===state.uploadIds[0] && state.completions[0].nodeId===state.nodeId,'ARCHIVE_IDENTITY_UNCONFIRMED')
    const active=await activeFixture()
    const expected={id:state.nodeId,ownerId:state.userId,name:state.name,size:state.size,mimeType:'image/png',hash:hash(image)}
    requireCheck(validFixtureNode(active,state),'ARCHIVE_IDENTITY_UNCONFIRMED')
    report.cleanup=await archiveFixture({expected,node:active,proven:true,api,allowed:()=>!state.interrupted,
      read:async url=>{const response=await context.request.get(url,{timeout:30000,failOnStatusCode:false,maxRedirects:0});return {status:response.status(),bytes:response.status()===200?await response.body():Buffer.alloc(0)}}})
  }

  try {
    image=makeImage();state.size=image.length
    requireCheck(!process.env.DEBUG && !process.env.NODE_DEBUG && !process.env.PWDEBUG,'DEBUG_ENV_MUST_BE_UNSET')
    base=acceptedOrigin(process.env.REAL_SHARE_E2E_BASE_URL || '',process.env.REAL_SHARE_E2E_CONFIRM || '')
    checkArchiveConfirmation(process.env.REAL_SHARE_E2E_ARCHIVE_CONFIRM || '')
    const credentials=await readCredentials(),timeout=Number(process.env.REAL_SHARE_E2E_TIMEOUT_MS || 180000)
    checkInterrupted()
    requireCheck(Number.isInteger(timeout) && timeout>=30000 && timeout<=900000,'TIMEOUT_INVALID')
    const {chromium}=await import('playwright')
    const localChrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const executablePath=process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (existsSync(localChrome)?localChrome:undefined)
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})})
    checkInterrupted()
    context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'})
    page=await context.newPage();page.setDefaultTimeout(30000)
    await page.route('**/*',async route=>{
      try {
        const req=route.request(),url=new URL(req.url()),method=req.method()
        if(method==='PUT' && url.origin!==base){await Promise.allSettled(state.responseTasks);if(!isR2(url.href) || !state.signedPuts.has(url.href)){state.badPuts++;await route.abort();return}}
        if(url.origin===base && url.pathname.startsWith('/api/') && !['GET','HEAD','OPTIONS'].includes(method)){
          const bytes=req.postDataBuffer(),contentType=req.headers()['content-type']||'';let body=null
          try{if(bytes && bytes.length<=240*1024 && /^application\/json(?:\s*;|$)/i.test(contentType))body=JSON.parse(bytes.toString('utf8'))}catch{}
          const login=url.pathname==='/api/auth/login' && method==='POST' && sameKeys(body,['username','password'])
          let allowed=login
          if(url.pathname==='/api/uploads' && method==='POST')allowed=state.uploadsEnabled && sameKeys(body,['filename','mimeType','sizeBytes','parentId']) && body.filename===name && body.mimeType==='image/png' && body.sizeBytes===image.length && body.parentId===null
          else if(/^\/api\/uploads\/[0-9a-f-]+\/(parts|complete)$/i.test(url.pathname) && method==='POST'){
            await Promise.allSettled(state.responseTasks)
            const id=url.pathname.split('/')[3],isParts=url.pathname.endsWith('/parts')
            allowed=state.uploadIds.includes(id) && (isParts ? sameKeys(body,['partNumbers']) && Array.isArray(body.partNumbers) && body.partNumbers.length===1 && body.partNumbers[0]===1 : (sameKeys(body,['parts']) && Array.isArray(body.parts) && body.parts.length===1 && body.parts[0]?.partNumber===1 && typeof body.parts[0]?.eTag==='string' && body.parts[0].eTag.length<=512 || sameKeys(body,['partCount','partsDigest']) && body.partCount===1 && /^[a-f0-9]{64}$/.test(body.partsDigest)))
          } else if(/^\/api\/files\/[0-9a-f-]+\/thumbnail(?:\/complete)?$/i.test(url.pathname) && method==='POST'){
            await Promise.allSettled(state.responseTasks)
            const id=url.pathname.split('/')[3]
            allowed=id===state.nodeId && (url.pathname.endsWith('/complete') ? sameKeys(body,['key']) && typeof body.key==='string' && body.key.length<=1024 : sameKeys(body,['contentType','sizeBytes']) && body.contentType==='image/jpeg' && Number.isSafeInteger(body.sizeBytes) && body.sizeBytes>0 && body.sizeBytes<=2*1024*1024)
          } else if(/^\/api\/files\/[0-9a-f-]+\/share$/i.test(url.pathname) && ['POST','DELETE'].includes(method)){
            await Promise.allSettled(state.responseTasks);allowed=url.pathname.split('/')[3]===state.nodeId && (method==='DELETE' ? !bytes : sameKeys(body,['validity']) && body.validity==='7d')
          }
          if(!allowed){state.apiViolations++;await route.abort();return}
          if(url.pathname==='/api/uploads')state.initAttempts++
        }
        await route.continue()
      } catch {if(!state.closing)state.apiViolations++;try{await route.abort()}catch{}}
    })
    page.on('response',response=>{
      const req=response.request();let url;try{url=new URL(req.url())}catch{return}
      if(url.origin!==base || req.method()!=='POST')return
      const complete=url.pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/complete$/i),parts=url.pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/parts$/i),thumb=url.pathname.match(/^\/api\/files\/([0-9a-f-]+)\/thumbnail$/i)
      if(url.pathname!=='/api/uploads' && !complete && !parts && !thumb)return
      const task=(async()=>{try{
        const body=await response.json();if(response.status()!==200)return
        if(url.pathname==='/api/uploads'){const input=req.postDataJSON();if(input?.filename===name && input.parentId===null && uuid.test(body.id) && body.partCount===1)state.uploadIds.push(body.id)}
        else if(complete){const item=body?.item;if(item?.name===name && item.ownerId===state.userId && item.parentId===null && item.kind==='file' && item.mimeType==='image/png' && item.sizeBytes===image.length && uuid.test(item.id)){state.nodeId=item.id;state.completions.push({uploadId:complete[1],nodeId:item.id})}}
        else if(parts && Array.isArray(body?.parts)){for(const item of body.parts)if(isR2(item?.url))state.signedPuts.add(new URL(item.url).href)}
        else if(thumb && isR2(body?.uploadUrl))state.signedPuts.add(new URL(body.uploadUrl).href)
      }catch{}})();state.responseTasks.push(task)
    })
    report.stage='LOGIN';checkInterrupted()
    await page.goto(base,{waitUntil:'domcontentloaded',timeout:30000})
    await page.getByLabel('用户名').fill(credentials.username);await page.getByLabel('密码',{exact:true}).fill(credentials.password);await page.getByRole('button',{name:'登录',exact:true}).click()
    await page.getByRole('heading',{name:'全部文件'}).waitFor({timeout:30000})
    const me=await api('/api/auth/me')
    requireCheck(me.status===200 && me.body?.user?.role==='USER' && me.body.user.username===credentials.username && uuid.test(me.body.user.id) && typeof me.body.csrfToken==='string','ACCOUNT_OR_SESSION_INVALID')
    state.userId=me.body.user.id;state.csrf=me.body.csrfToken;state.uploadsEnabled=true;report.checks.normalUser=true
    report.stage='UPLOAD_IMAGE';checkInterrupted()
    const search=page.waitForResponse(response=>{try{const u=new URL(response.url());return u.origin===base && u.pathname==='/api/files' && u.searchParams.get('q')===name}catch{return false}},{timeout:30000})
    await page.getByLabel('搜索当前文件夹').fill(name);await search
    checkInterrupted()
    await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType:'image/png',buffer:image})
    await page.getByRole('button',{name:`预览 ${name}`,exact:true}).waitFor({timeout})
    await Promise.allSettled(state.responseTasks)
    requireCheck(state.initAttempts===1 && state.uploadIds.length===1 && state.completions.length===1 && state.completions[0].uploadId===state.uploadIds[0] && uuid.test(state.nodeId || ''),'UPLOAD_IDENTITY_UNCONFIRMED')
    requireCheck(validFixtureNode(await activeFixture(),state) && state.apiViolations===0 && state.badPuts===0,'UPLOAD_IDENTITY_UNCONFIRMED')
    report.checks.uniqueImageUploaded=true
    report.stage='CREATE_SHARE';checkInterrupted()
    const card=page.locator('article').filter({has:page.getByRole('button',{name:`预览 ${name}`,exact:true})})
    await card.locator('summary').click();await card.getByRole('button',{name:'分享',exact:true}).click()
    const modal=page.getByRole('dialog',{name:'分享文件',exact:true}),shareInput=modal.getByLabel('分享链接')
    await modal.getByLabel('有效期').selectOption('7d')
    await modal.getByRole('button',{name:'创建分享',exact:true}).click()
    await shareInput.waitFor({timeout:30000})
    const share=parseShare(base,await shareInput.inputValue());report.checks.shareCreated=true
    report.stage='ANONYMOUS_ACCESS';checkInterrupted()
    anonymous=await browser.newContext({serviceWorkers:'block'});anonPage=await anonymous.newPage()
    const anonMe=await anonymous.request.get(`${base}/api/auth/me`,{timeout:30000,failOnStatusCode:false})
    requireCheck(anonMe.status()===200 && (await anonMe.json())?.user===null,'ANONYMOUS_SESSION_INVALID')
    await anonPage.goto(share.url,{waitUntil:'domcontentloaded',timeout:30000})
    await anonPage.getByRole('heading',{name,exact:true}).waitFor({timeout:30000})
    const imageElement=anonPage.locator('.public-preview img');await imageElement.waitFor({timeout:30000})
    await poll(()=>imageElement.evaluate(el=>el.complete && el.naturalWidth>0),30000,'ANONYMOUS_PREVIEW_FAILED')
    requireCheck(await imageElement.evaluate(el=>{try{const u=new URL(el.currentSrc);return u.protocol==='https:' && u.hostname.endsWith('.r2.cloudflarestorage.com')}catch{return false}}),'ANONYMOUS_PREVIEW_NOT_R2')
    const redirect=await anonymous.request.get(`${base}/s/${share.token}/file`,{timeout:30000,maxRedirects:0,failOnStatusCode:false})
    const signed=redirect.headers().location
    requireCheck(redirect.status()===302 && isR2(signed),'ANONYMOUS_REDIRECT_INVALID')
    const actual=await anonPage.evaluate(async({url,expectedHash,expectedSize})=>{
      try{const r=await fetch(url,{credentials:'omit',cache:'no-store',mode:'cors'});if(!r.ok)return false;const bytes=await r.arrayBuffer();const digest=await crypto.subtle.digest('SHA-256',bytes);const hex=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');return bytes.byteLength===expectedSize && hex===expectedHash}catch{return false}
    },{url:signed,expectedHash:hash(image),expectedSize:image.length})
    requireCheck(actual,'ANONYMOUS_R2_READ_FAILED');report.checks.anonymousPreview=true;report.checks.directR2ContentMatches=true
    report.stage='REVOKE_SHARE';checkInterrupted()
    page.once('dialog',dialog=>{void dialog.accept().catch(()=>{})})
    await modal.getByRole('button',{name:'撤销分享',exact:true}).click();await modal.getByRole('button',{name:'创建分享',exact:true}).waitFor({timeout:30000})
    for(const path of [`/api/public/shares/${share.token}`,`/s/${share.token}/file`,`/s/${share.token}/download`]){
      const response=await anonymous.request.get(`${base}${path}`,{timeout:30000,maxRedirects:0,failOnStatusCode:false})
      requireCheck(denied(response.status()) && !response.headers().location,'REVOKED_SHARE_STILL_ACCESSIBLE')
    }
    await anonPage.reload({waitUntil:'domcontentloaded',timeout:30000});await anonPage.getByRole('heading',{name:'分享暂时不可用'}).waitFor({timeout:30000})
    report.checks.revokedEndpointsDenied=true
    report.checks.previouslyIssuedR2UrlsMayRemainValidUntilExpiry=true
    report.stage='COMPLETE'
  } catch(error) {setFailure(state.interrupted?'INTERRUPTED':error instanceof Failure?error.code:`${report.stage}_FAILED`)}
  finally {
    state.closing=true;await anonPage?.close().catch(()=>{});await anonymous?.close().catch(()=>{});await page?.close().catch(()=>{})
    await Promise.race([Promise.allSettled(state.responseTasks),delay(3000)])
    if(state.apiViolations || state.badPuts)setFailure('NETWORK_GUARD_FAILED')
    try{if(!await runIfClean(firstError,cleanup) && state.initAttempts)report.cleanup=recoverySummary(state)}
    catch(error){report.cleanup=recoverySummary(state);setFailure(error instanceof Failure?error.code:'CLEANUP_FAILED')}
    if(!firstError && context && state.csrf){try{const result=await api('/api/auth/logout','POST');report.cleanup.sessionEnded=result.status===200}catch{report.cleanup.sessionEnded=false}}
    if(state.initAttempts && report.cleanup.status!=='verified')setFailure('CLEANUP_UNCONFIRMED')
    report.checks.apiWriteViolations=state.apiViolations;report.checks.unexpectedPutTargets=state.badPuts
    report.result=firstError?'FAIL':'PASS';if(firstError)report.failureCode=firstError
    report.finishedAt=new Date().toISOString()
    await context?.close().catch(()=>{});await browser?.close().catch(()=>{})
    process.removeListener('SIGINT',onSignal);process.removeListener('SIGTERM',onSignal)
    try{const path=await saveSummary(report,runId);console.log(`REAL_SHARE_${report.result}; SUMMARY=${path}`)}catch{console.error('REAL_SHARE_SUMMARY_WRITE_FAILED');report.result='FAIL'}
    if(report.result!=='PASS')process.exitCode=1
  }
}
if(process.argv.length===3 && process.argv[2]==='--self-test') {
  try{await runOfflineTests()}catch{console.error('OFFLINE_GUARDS_FAILED');process.exitCode=1}
} else if(process.argv.length===2) {
  await run()
} else {
  const id=randomBytes(12).toString('hex'),now=new Date().toISOString()
  try{const path=await saveSummary({result:'FAIL',stage:'PREFLIGHT',failureCode:'ARGUMENTS_INVALID',cleanup:{status:'not_started'},startedAt:now,finishedAt:now},id);console.error(`REAL_SHARE_FAIL; SUMMARY=${path}`)}catch{console.error('REAL_SHARE_SUMMARY_WRITE_FAILED')}
  process.exitCode=1
}
