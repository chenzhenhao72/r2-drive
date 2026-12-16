#!/usr/bin/env node
/*
 * Explicitly opt-in real R2 acceptance. This file is NOT matched by the
 * repository's simulated Playwright config or npm test scripts.
 *
 * Preconditions to verify independently before running:
 * - R2_E2E_BASE_URL is either an SSH-forwarded http://127.0.0.1:<port>
 *   or the exact https://drive.example.com origin.
 * - The application's PUBLIC_ORIGIN equals the browser origin and its cookie
 *   works there. Local tunnels require an isolated temporary app and PG.
 * - The existing R2 CORS policy allows that origin, PUT/GET and exposes ETag.
 *   This script does not change CORS, bucket settings, or server configuration.
 * - .runtime/first-login.txt contains 用户 / 用户密码 lines and is mode 0600.
 * - Only the server has R2 credentials. No tracing/HAR/screenshots are enabled.
 *
 * Future invocation, local isolated app/PG (real writes and cleanup):
 * R2_E2E_ARCHIVE_CONFIRM=LOGICAL_ARCHIVE_ENDPOINT_VERIFIED \
 * R2_E2E_CONFIRM=DISPOSABLE_APP_PG_AND_BUCKET \
 * R2_E2E_BASE_URL=http://127.0.0.1:<PORT> node e2e/real-r2.test.mjs
 * Future invocation, deployed public app (real writes and cleanup):
 * R2_E2E_ARCHIVE_CONFIRM=LOGICAL_ARCHIVE_ENDPOINT_VERIFIED \
 * R2_E2E_CONFIRM=PUBLIC_DOMAIN_UNIQUE_TEST_FILES_ONLY \
 * R2_E2E_BASE_URL=https://drive.example.com node e2e/real-r2.test.mjs
 *
 * The run creates only two random-named files in the normal user's root.
 * Cleanup proves each file's unique upload identity, then moves it to trash
 * and calls the dedicated logical-archive route. It checks the retained R2
 * bytes against the original SHA-256. No legacy physical-delete route or
 * bucket listing is used. On failure only known IDs are recorded for review.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { deflateSync, crc32 } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const runtime=join(root,'.runtime')
const loginPath=join(runtime,'first-login.txt')
const videoPath=join(runtime,'r2-e2e-video.mp4')
const videoTemplate=join(root,'e2e/fixtures/video.mp4')
const expectedPartSize=16*1024*1024
const storageSuffix='.r2.cloudflarestorage.com'
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
class CheckFailure extends Error { constructor(code){super(code);this.code=code} }
function check(condition,code) { if(!condition) throw new CheckFailure(code) }
function validR2(raw) {
  try {const u=new URL(raw), h=u.hostname.toLowerCase(), prefix=h.endsWith(storageSuffix)?h.slice(0,-storageSuffix.length):'';return u.protocol==='https:' && !u.port && !!prefix && prefix.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) && !u.username && !u.password}
  catch {return false}
}
function acceptedOrigin(raw,confirmation) {
  let u;try {u=new URL(raw)} catch {throw new CheckFailure('INVALID_E2E_ORIGIN')}
  const clean=u.pathname==='/' && !u.username && !u.password && !u.search && !u.hash
  const local=u.protocol==='http:' && u.hostname==='127.0.0.1' && /^\d+$/.test(u.port) && Number(u.port)>0 && Number(u.port)<65536
  const deployed=u.origin==='https://drive.example.com' && !u.port
  check(clean && (local || deployed),'INVALID_E2E_ORIGIN')
  check((local && confirmation==='DISPOSABLE_APP_PG_AND_BUCKET') || (deployed && confirmation==='PUBLIC_DOMAIN_UNIQUE_TEST_FILES_ONLY'),'ORIGIN_CONFIRMATION_MISMATCH')
  return u.origin
}
function checkArchiveConfirmation(value) { check(value==='LOGICAL_ARCHIVE_ENDPOINT_VERIFIED','LOGICAL_ARCHIVE_CONFIRMATION_REQUIRED') }
async function readCredentials() {
  const directory=await lstat(runtime)
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077)===0,'RUNTIME_DIRECTORY_INVALID')
  const info=await lstat(loginPath)
  check(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o077)===0,'LOGIN_FILE_PERMISSIONS')
  const values=new Map()
  for(const line of (await readFile(loginPath,'utf8')).split(/\r?\n/)) {
    const match=line.match(/^\s*(用户|用户密码)\s*[：:=]\s*(.*?)\s*$/)
    if(match) {check(!values.has(match[1]),'LOGIN_FILE_FORMAT');values.set(match[1],match[2])}
  }
  const username=values.get('用户'), password=values.get('用户密码')
  check(typeof username==='string' && username.length>0 && typeof password==='string' && password.length>0,'LOGIN_FILE_FORMAT')
  return {username,password}
}
function pngChunk(name,data) {
  const type=Buffer.from(name,'ascii'),length=Buffer.alloc(4),sum=Buffer.alloc(4)
  length.writeUInt32BE(data.length);sum.writeUInt32BE(crc32(Buffer.concat([type,data]))>>>0)
  return Buffer.concat([length,type,data,sum])
}
function createImage() {
  const width=64,height=64,header=Buffer.alloc(13),rows=Buffer.alloc((width*4+1)*height)
  header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=8;header[9]=6
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const i=y*(width*4+1)+1+x*4;rows[i]=35+x*3;rows[i+1]=60+y*3;rows[i+2]=180;rows[i+3]=255}
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),pngChunk('IHDR',header),pngChunk('IDAT',deflateSync(rows)),pngChunk('IEND',Buffer.alloc(0))])
}
async function ensureVideo(partSize) {
  check(partSize===expectedPartSize,'UNEXPECTED_PART_SIZE')
  const dir=await lstat(runtime);check(dir.isDirectory() && !dir.isSymbolicLink(),'RUNTIME_DIRECTORY_INVALID')
  const source=await readFile(videoTemplate), targetSize=partSize+4096, freeSize=targetSize-source.length
  check(freeSize>=8 && freeSize<=0xffffffff,'VIDEO_TEMPLATE_INVALID')
  let handle,created=false
  try {
    try {
      handle=await open(videoPath,'wx',0o600);created=true
      const header=Buffer.alloc(8);header.writeUInt32BE(freeSize,0);header.write('free',4,'ascii')
      await handle.writeFile(source);const headerWrite=await handle.write(header);check(headerWrite.bytesWritten===header.length,'VIDEO_WRITE_FAILED')
      let remain=freeSize-8;const zeros=Buffer.alloc(1024*1024)
      while(remain>0){const length=Math.min(remain,zeros.length);const {bytesWritten}=await handle.write(zeros,0,length,null);check(bytesWritten>0,'VIDEO_WRITE_FAILED');remain-=bytesWritten}
      await handle.close();handle=undefined
    } catch(error) {
      if(created){await handle?.close().catch(()=>{});await unlink(videoPath).catch(()=>{});throw error}
      if(error?.code!=='EEXIST') throw error
    }
    const info=await lstat(videoPath);check(info.isFile() && !info.isSymbolicLink() && info.size===targetSize,'VIDEO_FIXTURE_MISMATCH')
    handle=await open(videoPath,'r')
    const bytes=await handle.readFile()
    check(bytes.length===info.size && bytes.subarray(0,source.length).equals(source) && bytes.readUInt32BE(source.length)===freeSize && bytes.toString('ascii',source.length+4,source.length+8)==='free','VIDEO_FIXTURE_MISMATCH')
    // Reject unrelated bytes hidden inside an existing MP4 free box.
    check(!bytes.subarray(source.length+8).some(byte=>byte!==0),'VIDEO_FIXTURE_MISMATCH')
    return {size:info.size,bytes}
  } finally {await handle?.close().catch(()=>{})}
}
async function fileDigest(path) {
  const hash=createHash('sha256');let bytes=0
  for await(const chunk of createReadStream(path)){hash.update(chunk);bytes+=chunk.length}
  return {bytes,hash:hash.digest('hex')}
}
function digest(bytes){return createHash('sha256').update(bytes).digest('hex')}
function sameKeys(object,keys) {
  return !!object && typeof object==='object' && !Array.isArray(object) && Object.keys(object).sort().join(',')===[...keys].sort().join(',')
}
function validateUploadBody(path,method,body,allowUploads,expected) {
  if(method!=='POST')return false
  if(path==='/api/uploads') {
    if(!allowUploads || !sameKeys(body,['filename','mimeType','sizeBytes','parentId']) || body.parentId!==null)return false
    const file=expected.get(body.filename)
    return !!file && body.mimeType===file.mimeType && body.sizeBytes===file.size
  }
  if(/^\/api\/uploads\/[0-9a-f-]+\/parts$/i.test(path))return sameKeys(body,['partNumbers']) && Array.isArray(body.partNumbers) && body.partNumbers.length>0 && body.partNumbers.length<=2 && body.partNumbers.every(n=>Number.isInteger(n) && n>=1 && n<=2)
  if(/^\/api\/uploads\/[0-9a-f-]+\/complete$/i.test(path)) {
    if(sameKeys(body,['parts']))return Array.isArray(body.parts) && body.parts.length>=1 && body.parts.length<=2 && body.parts.every(p=>sameKeys(p,['partNumber','eTag']) && Number.isInteger(p.partNumber) && typeof p.eTag==='string' && p.eTag.length<=512)
    return sameKeys(body,['partCount','partsDigest']) && Number.isInteger(body.partCount) && body.partCount<=2 && /^[a-f0-9]{64}$/.test(body.partsDigest)
  }
  if(/^\/api\/files\/[0-9a-f-]+\/thumbnail$/i.test(path))return sameKeys(body,['contentType','sizeBytes']) && body.contentType==='image/jpeg' && Number.isSafeInteger(body.sizeBytes) && body.sizeBytes>0 && body.sizeBytes<=2*1024*1024
  if(/^\/api\/files\/[0-9a-f-]+\/thumbnail\/complete$/i.test(path))return sameKeys(body,['key']) && typeof body.key==='string' && body.key.length<=1024
  return false
}
function addProbe() {
  const entries=[], states=new WeakMap(), originalOpen=XMLHttpRequest.prototype.open, originalSend=XMLHttpRequest.prototype.send
  Object.defineProperty(window,'__realR2Probe',{value:entries})
  XMLHttpRequest.prototype.open=function(method,target,...rest){
    if(String(method).toUpperCase()==='PUT') {
      let url;try {url=new URL(String(target),location.href)} catch {url=null}
      if(url && url.origin!==location.origin) {
        const suffix='.r2.cloudflarestorage.com',host=url.hostname.toLowerCase()
        let partNumber=null
        for(const [key,value] of url.searchParams)if(key.toLowerCase()==='partnumber')partNumber=Number(value)
        const record={validHost:url.protocol==='https:' && !url.port && host.endsWith(suffix) && host.length>suffix.length,partNumber,bytes:-1,status:0,etagReadable:false,done:false}
        entries.push(record);states.set(this,record)
        this.addEventListener('loadend',()=>{record.status=this.status;record.etagReadable=!!this.getResponseHeader('ETag');record.done=true},{once:true})
      }
    }
    return originalOpen.call(this,method,target,...rest)
  }
  XMLHttpRequest.prototype.send=function(body){const record=states.get(this);if(record && body instanceof Blob)record.bytes=body.size;return originalSend.call(this,body)}
}
// Only the run's verified file is eligible. The dedicated POST archive route
// deliberately has no legacy /permanent fallback: old servers must fail closed.
function recoverySummary(state) { return {status:'needs_review',uploadIds:[...new Set([...state.uploadInits.values()].flat().map(item=>item.id).filter(id=>uuid.test(id)))],fileIds:[...new Set([...state.createdNodes.values(),...state.completions.map(item=>item.nodeId)])].filter(id=>uuid.test(id))} }
async function runIfClean(failed,cleanup) { if(failed)return false;await cleanup();return true }
async function archiveFixture({expected,node,proven,api,read,allowed=()=>true}) {
  const valid=expected && node && check && uuid.test(expected.id || '') && uuid.test(expected.ownerId || '') &&
    node.id===expected.id && node.ownerId===expected.ownerId && node.name===expected.name && node.parentId===null &&
    node.kind==='file' && node.sizeBytes===expected.size && node.mimeType===expected.mimeType &&
    Number.isSafeInteger(expected.size) && expected.size>0 && /^[a-f0-9]{64}$/.test(expected.hash || '') && proven===true
  check(valid,'ARCHIVE_IDENTITY_UNCONFIRMED')
  check(allowed(),'ARCHIVE_INTERRUPTED')
  const access=await api(`/api/files/${encodeURIComponent(expected.id)}/access`,'GET')
  check(access.status===200 && validR2(access.body?.viewUrl),'ARCHIVE_ACCESS_UNCONFIRMED')
  const signed=access.body.viewUrl
  check(allowed(),'ARCHIVE_INTERRUPTED')
  const trash=await api('/api/files/trash','POST',{ids:[expected.id]})
  check(trash.status===200 && trash.body?.results?.length===1 && trash.body.results[0].id===expected.id && trash.body.results[0].ok===true,'ARCHIVE_TRASH_FAILED')
  check(allowed(),'ARCHIVE_INTERRUPTED')
  const archived=await api(`/api/trash/${encodeURIComponent(expected.id)}/archive`,'POST')
  check(archived.status===200 && archived.body?.ok===true,'ARCHIVE_ROUTE_UNAVAILABLE_OR_FAILED')
  check(allowed(),'ARCHIVE_INTERRUPTED')
  const object=await read(signed)
  check(object.status===200 && Buffer.isBuffer(object.bytes) && object.bytes.length===expected.size && digest(object.bytes)===expected.hash,'ARCHIVE_CONTENT_UNCONFIRMED')
  return {status:'verified',fileId:expected.id,filesRetained:1,retainedBytes:expected.size,objectContentMatches:true}
}
async function delay(ms){return new Promise(resolve=>setTimeout(resolve,ms))}
async function poll(predicate,timeout,code) {
  const end=Date.now()+timeout
  while(Date.now()<end){if(await predicate())return;await delay(100)}
  throw new CheckFailure(code)
}

async function run() {
  // Playwright/Node network debugging can print request URLs or credentials.
  check(!process.env.DEBUG && !process.env.NODE_DEBUG && !process.env.PWDEBUG,'DEBUG_ENV_MUST_BE_UNSET')
  checkArchiveConfirmation(process.env.R2_E2E_ARCHIVE_CONFIRM || '')
  const {chromium}=await import('playwright')
  const base=acceptedOrigin(process.env.R2_E2E_BASE_URL || '',process.env.R2_E2E_CONFIRM || '')
  const timeout=Number(process.env.R2_E2E_TIMEOUT_MS || 300000)
  check(Number.isInteger(timeout) && timeout>=30000 && timeout<=900000,'INVALID_TIMEOUT')
  const credentials=await readCredentials()
  const runId=randomBytes(12).toString('hex'), prefix=`r2-acceptance-${runId}`
  const imageName=`${prefix}-image.png`,videoName=`${prefix}-video.mp4`
  const summary={result:'FAIL',stage:'START',checks:{},network:{r2PartPuts:0,etagReadable:false,appPayloadViolations:0,unexpectedPutTargets:0},cleanup:{status:'not_started'},startedAt:new Date().toISOString()}
  const state={base,csrf:null,userId:null,uploadsEnabled:false,expected:new Map(),initAttempts:new Map(),uploadInits:new Map(),completions:[],signedPuts:new Set(),createdNodes:new Map(),apiPayloadViolations:0,unexpectedPutTargets:0,networkErrors:0,responseTasks:[],interrupted:false,closing:false}
  let browser,context,page,firstError=null
  const failStage=code=>{if(!firstError)firstError=code}
  const onSignal=()=>{state.interrupted=true;void page?.close().catch(()=>{})}
  process.once('SIGINT',onSignal);process.once('SIGTERM',onSignal)
  async function request(path,method='GET',data) {
    const headers={Origin:base,...(state.csrf?{'X-CSRF-Token':state.csrf}:{})}
    const response=await context.request.fetch(`${base}${path}`,{method,headers,...(data===undefined?{}:{data}),timeout:30000,failOnStatusCode:false,maxRedirects:0})
    let value=null;try{value=await response.json()}catch{}
    return {status:response.status(),value}
  }
  async function allPages(path,additional='') {
    const items=[]
    for(let pageNumber=1;pageNumber<=100;pageNumber++){
      const result=await request(`${path}?page=${pageNumber}&scope=mine${additional}`)
      check(result.status===200 && Array.isArray(result.value?.items) && Number.isSafeInteger(result.value?.total),'CLEANUP_LIST_FAILED')
      items.push(...result.value.items)
      if(items.length>=result.value.total)return items
    }
    throw new CheckFailure('CLEANUP_LIST_TOO_LARGE')
  }
  async function findActiveFile(name) {
    const items=await allPages('/api/files',`&parentId=&q=${encodeURIComponent(name)}&type=all&ownerId=`)
    const found=items.filter(item=>item.name===name && item.parentId===null && item.kind==='file' && item.ownerId===state.userId)
    check(found.length<=1,'CLEANUP_FILE_AMBIGUOUS')
    return found[0] || null
  }
  async function cleanup() {
    if(!state.initAttempts.size){summary.cleanup.status='not_needed';return}
    check(!!context && !!state.csrf && uuid.test(state.userId || '') && state.initAttempts.size===state.expected.size,'ARCHIVE_IDENTITY_UNCONFIRMED')
    const plans=[]
    for(const [name,expected] of state.expected){
      const inits=state.uploadInits.get(name) || [], completions=state.completions.filter(entry=>entry.name===name)
      check(state.initAttempts.get(name)===1 && inits.length===1 && uuid.test(inits[0].id) && completions.length===1 && completions[0].uploadId===inits[0].id,'ARCHIVE_IDENTITY_UNCONFIRMED')
      const item=await findActiveFile(name), nodeId=completions[0].nodeId
      check(item && uuid.test(nodeId) && item.id===nodeId && state.createdNodes.get(name)===nodeId,'ARCHIVE_IDENTITY_UNCONFIRMED')
      plans.push({node:item,expected:{id:nodeId,ownerId:state.userId,name,size:expected.size,mimeType:expected.mimeType,hash:expected.hash}})
    }
    const results=[]
    for(const plan of plans){
      const result=await archiveFixture({...plan,proven:true,allowed:()=>!state.interrupted,
        api:async(path,method,body)=>{const response=await request(path,method,body);return {status:response.status,body:response.value}},
        read:async url=>{const response=await context.request.get(url,{timeout:30000,failOnStatusCode:false,maxRedirects:0});return {status:response.status(),bytes:response.status()===200?await response.body():Buffer.alloc(0)}}})
      results.push(result)
    }
    summary.cleanup={status:'verified',filesRetained:results.length,retainedBytes:results.reduce((total,item)=>total+item.retainedBytes,0),fileIds:results.map(item=>item.fileId),objectContentMatches:true}
  }

  try {
    summary.stage='LOCAL_PREFLIGHT'
    const image=createImage(),video=await ensureVideo(expectedPartSize)
    check(video.size>expectedPartSize && video.size<=2*expectedPartSize,'VIDEO_PART_COUNT_INVALID')
    state.expected.set(imageName,{mimeType:'image/png',size:image.length,hash:digest(image)})
    state.expected.set(videoName,{mimeType:'video/mp4',size:video.size,hash:digest(video.bytes)})
    const localChrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const executablePath=process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (await stat(localChrome).then(()=>localChrome).catch(()=>undefined))
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})})
    context=await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true})
    page=await context.newPage();page.setDefaultTimeout(30000)
    await page.addInitScript(addProbe)
    await page.route('**/*',async route=>{
      try {
        const req=route.request();let url
        try{url=new URL(req.url())}catch{state.networkErrors++;await route.abort();return}
        if(req.method()==='PUT' && url.origin!==base){
          await Promise.allSettled(state.responseTasks)
          if(!validR2(req.url()) || !state.signedPuts.has(url.href)){state.unexpectedPutTargets++;await route.abort();return}
        }
        if(url.origin===base && url.pathname.startsWith('/api/') && !['GET','HEAD','OPTIONS'].includes(req.method())) {
          const uploadPath=url.pathname==='/api/uploads' || /^\/api\/uploads\//.test(url.pathname) || /^\/api\/files\/[^/]+\/thumbnail(?:\/complete)?$/.test(url.pathname)
          const bytes=req.postDataBuffer(), type=req.headers()['content-type'] || ''
          let body
          try{body=bytes && bytes.length<=240*1024 && /^application\/json(?:\s*;|$)/i.test(type) ? JSON.parse(bytes.toString('utf8')) : null}catch{body=null}
          // Browser writes are restricted to the login and the exact metadata-only
          // upload endpoints used in this run. Cleanup uses the separate API context.
          const login=url.pathname==='/api/auth/login' && req.method()==='POST' && sameKeys(body,['username','password']) && typeof body.username==='string' && typeof body.password==='string'
          let metadata=uploadPath && validateUploadBody(url.pathname,req.method(),body,state.uploadsEnabled,state.expected)
          if(metadata && url.pathname!=='/api/uploads') {
            // Bind signing/completion/thumbnail requests to this run's init IDs.
            await Promise.allSettled(state.responseTasks)
            const upload=url.pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/(?:parts|complete)$/i)
            const thumbnail=url.pathname.match(/^\/api\/files\/([0-9a-f-]+)\/thumbnail(?:\/complete)?$/i)
            if(upload)metadata=[...state.uploadInits.values()].flat().some(init=>init.id===upload[1])
            else if(thumbnail)metadata=state.completions.some(entry=>entry.nodeId===thumbnail[1] && (state.uploadInits.get(entry.name)||[]).some(init=>init.id===entry.uploadId))
            else metadata=false
          }
          if(!login && !metadata){state.apiPayloadViolations++;await route.abort();return}
          if(metadata && url.pathname==='/api/uploads')state.initAttempts.set(body.filename,(state.initAttempts.get(body.filename)||0)+1)
        }
        await route.continue()
      } catch {if(!state.closing)state.networkErrors++;try{await route.abort()}catch{}}
    })
    page.on('response',response=>{
      const req=response.request();let url
      try{url=new URL(req.url())}catch{return}
      if(url.origin!==base || req.method()!=='POST')return
      const completion=url.pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/complete$/i)
      const parts=url.pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/parts$/i)
      const thumbnail=url.pathname.match(/^\/api\/files\/([0-9a-f-]+)\/thumbnail$/i)
      if(url.pathname!=='/api/uploads' && !completion && !parts && !thumbnail)return
      const task=(async()=>{try{
        const body=await response.json()
        if(url.pathname==='/api/uploads'){
          const input=req.postDataJSON()
          if(state.expected.has(input?.filename) && input.parentId===null && response.status()===200 && uuid.test(body.id)){
            const entries=state.uploadInits.get(input.filename)||[];entries.push({id:body.id,partCount:body.partCount,partSize:body.partSize});state.uploadInits.set(input.filename,entries)
          }
        } else if(completion && response.status()===200){
          const item=body?.item, expected=state.expected.get(item?.name)
          if(expected && uuid.test(item?.id) && item.ownerId===state.userId && item.parentId===null && item.kind==='file' && item.sizeBytes===expected.size && item.mimeType===expected.mimeType)state.completions.push({uploadId:completion[1],nodeId:item.id,name:item.name})
        } else if(parts && response.status()===200 && Array.isArray(body?.parts)) {
          for(const part of body.parts)if(validR2(part?.url))state.signedPuts.add(new URL(part.url).href)
        } else if(thumbnail && response.status()===200 && validR2(body?.uploadUrl)) {
          state.signedPuts.add(new URL(body.uploadUrl).href)
        }
      }catch{if(!state.closing)state.networkErrors++}})()
      state.responseTasks.push(task)
    })
    summary.stage='LOGIN'
    await page.goto(base,{waitUntil:'domcontentloaded',timeout:30000})
    await page.getByLabel('用户名').fill(credentials.username)
    await page.getByLabel('密码',{exact:true}).fill(credentials.password)
    await page.getByRole('button',{name:'登录',exact:true}).click()
    await page.getByRole('heading',{name:'全部文件'}).waitFor({timeout:30000})
    const session=await request('/api/auth/me')
    check(session.status===200 && session.value?.user?.role==='USER' && session.value.user.username===credentials.username && uuid.test(session.value.user.id) && typeof session.value.csrfToken==='string','TEST_ACCOUNT_OR_SESSION_INVALID')
    state.userId=session.value.user.id;state.csrf=session.value.csrfToken
    const config=await request('/api/config')
    check(config.status===200 && config.value?.partSize===expectedPartSize && Number.isSafeInteger(config.value?.maxUploadBytes) && config.value.maxUploadBytes>=video.size,'UPLOAD_CONFIGURATION_INVALID')
    summary.checks.testAccount='normal_user';summary.checks.twoPartFixture=true
    summary.stage='SELECT_TEST_SCOPE'
    state.uploadsEnabled=true
    const searchReady=page.waitForResponse(response=>{
      try{const url=new URL(response.url());return url.origin===base && url.pathname==='/api/files' && url.searchParams.get('q')===prefix}catch{return false}
    },{timeout:30000})
    await page.getByLabel('搜索当前文件夹').fill(prefix)
    await searchReady
    async function uploadAndPreview(name,mimeType,bytes,expectedParts) {
      const before=await page.evaluate(()=>window.__realR2Probe.length)
      await page.getByLabel('选择图片或视频').setInputFiles({name,mimeType,buffer:bytes})
      await page.getByRole('button',{name:`预览 ${name}`}).waitFor({timeout})
      await Promise.all(state.responseTasks)
      const inits=state.uploadInits.get(name) || [], init=inits[0]
      check(inits.length===1 && init.partCount===expectedParts && init.partSize===expectedPartSize,'UPLOAD_PART_COUNT_MISMATCH')
      const item=await findActiveFile(name), expected=state.expected.get(name)
      check(item && expected && uuid.test(item.id) && item.sizeBytes===expected.size && item.mimeType===expected.mimeType && state.completions.some(entry=>entry.uploadId===init.id && entry.nodeId===item.id && entry.name===name),'TEST_FILE_IDENTITY_MISMATCH')
      state.createdNodes.set(name,item.id)
      const records=(await page.evaluate(()=>window.__realR2Probe.map(item=>({...item})))).slice(before)
      const parts=records.filter(item=>Number.isInteger(item.partNumber))
      check(parts.length===expectedParts && parts.every(part=>part.done && part.validHost && part.status>=200 && part.status<300 && part.etagReadable),'R2_CORS_ETAG_OR_PUT_FAILED')
      check(parts.every((part,index)=>part.partNumber===index+1 && part.bytes===(index===expectedParts-1 ? bytes.length-index*expectedPartSize : expectedPartSize)),'R2_PART_SIZE_MISMATCH')
      check(state.apiPayloadViolations===0 && state.unexpectedPutTargets===0 && state.networkErrors===0,'UPLOAD_NETWORK_BOUNDARY_FAILED')
      summary.network.r2PartPuts+=parts.length
      await page.getByRole('button',{name:`预览 ${name}`}).click()
      const dialog=page.getByRole('dialog',{name})
      if(mimeType==='image/png') {
        const imageElement=dialog.locator('img');await imageElement.waitFor({timeout:30000})
        await poll(()=>imageElement.evaluate(el=>el.complete && el.naturalWidth>0 && el.naturalHeight>0),30000,'IMAGE_PREVIEW_FAILED')
        check(await imageElement.evaluate(el=>{try{const u=new URL(el.currentSrc);return u.protocol==='https:' && u.hostname.endsWith('.r2.cloudflarestorage.com')}catch{return false}}),'IMAGE_PREVIEW_NOT_R2')
      } else {
        const videoElement=dialog.locator('video');await videoElement.waitFor({timeout:30000})
        await poll(()=>videoElement.evaluate(el=>el.readyState>=2 && el.videoWidth>0 && el.videoHeight>0 && Number.isFinite(el.duration) && el.duration>0),30000,'VIDEO_PREVIEW_FAILED')
        check(await videoElement.evaluate(el=>{try{const u=new URL(el.currentSrc);return u.protocol==='https:' && u.hostname.endsWith('.r2.cloudflarestorage.com')}catch{return false}}),'VIDEO_PREVIEW_NOT_R2')
        check(await videoElement.evaluate(async el=>{el.muted=true;try{await el.play();return true}catch{return false}}),'VIDEO_PLAY_FAILED')
        await poll(()=>videoElement.evaluate(el=>el.currentTime>0.05),10000,'VIDEO_PLAY_FAILED')
      }
      const downloadLink=dialog.getByRole('link',{name:'下载原文件'}), href=await downloadLink.getAttribute('href')
      check(validR2(href),'DOWNLOAD_TARGET_NOT_R2')
      const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),downloadLink.click()])
      check(!(await download.failure()),'BROWSER_DOWNLOAD_FAILED')
      const path=await download.path();check(!!path,'BROWSER_DOWNLOAD_FAILED')
      const received=await fileDigest(path);await download.delete()
      check(received.bytes===bytes.length && received.hash===digest(bytes),'DOWNLOAD_CONTENT_MISMATCH')
      await dialog.getByRole('button',{name:'关闭'}).click()
      return {bytes:bytes.length,parts:parts.length,etagReadable:true,preview:true,downloadMatches:true}
    }
    summary.stage='IMAGE_UPLOAD_PREVIEW_DOWNLOAD'
    summary.checks.image=await uploadAndPreview(imageName,'image/png',image,1)
    summary.stage='VIDEO_UPLOAD_PREVIEW_DOWNLOAD'
    summary.checks.video=await uploadAndPreview(videoName,'video/mp4',video.bytes,2)
    summary.network.etagReadable=true
    summary.stage='COMPLETE'
  } catch(error) {
    failStage(state.interrupted?'INTERRUPTED':error instanceof CheckFailure ? error.code : `${summary.stage}_FAILED`)
  } finally {
    // Close the tab first to stop further in-flight PUTs; the API context keeps
    // its authenticated cookie for narrowly scoped cleanup.
    state.closing=true;await page?.close().catch(()=>{});await Promise.race([Promise.allSettled(state.responseTasks),delay(3000)])
    summary.network.appPayloadViolations=state.apiPayloadViolations;summary.network.unexpectedPutTargets=state.unexpectedPutTargets
    if(state.apiPayloadViolations || state.unexpectedPutTargets || state.networkErrors)failStage('UPLOAD_NETWORK_BOUNDARY_FAILED')
    const recovery=()=>recoverySummary(state)
    try{if(!await runIfClean(firstError,cleanup) && state.initAttempts.size)summary.cleanup=recovery()}
    catch(error){summary.cleanup=recovery();failStage(error instanceof CheckFailure ? error.code : 'CLEANUP_FAILED')}
    if(!firstError && context && state.csrf){try{const logout=await request('/api/auth/logout','POST');summary.cleanup.sessionEnded=logout.status===200}catch{summary.cleanup.sessionEnded=false}}
    if(state.initAttempts.size && summary.cleanup.status!=='verified')failStage('CLEANUP_NOT_VERIFIED')
    summary.result=firstError?'FAIL':'PASS';if(firstError)summary.failureCode=firstError
    summary.finishedAt=new Date().toISOString()
    await context?.close().catch(()=>{});await browser?.close().catch(()=>{})
    process.removeListener('SIGINT',onSignal);process.removeListener('SIGTERM',onSignal)
    // Only generated fixture metadata and static status codes are recorded.
    try {
      await mkdir(runtime,{recursive:true,mode:0o700})
      const summaryPath=join(runtime,`real-r2-summary-${runId}.json`)
      await writeFile(summaryPath,`${JSON.stringify(summary,null,2)}\n`,{flag:'wx',mode:0o600})
      console.log(`REAL_R2_${summary.result}; SUMMARY=.runtime/real-r2-summary-${runId}.json`)
    } catch {console.error('REAL_R2_SUMMARY_WRITE_FAILED');summary.result='FAIL'}
    if(summary.result!=='PASS')process.exitCode=1
  }
}
async function runOfflineTests() {
  const assert=(await import('node:assert/strict')).default, net=(await import('node:net')).default
  const oldConnect=net.Socket.prototype.connect, oldFetch=globalThis.fetch
  net.Socket.prototype.connect=function(){throw new Error('OFFLINE_NETWORK_BLOCKED')}
  globalThis.fetch=async()=>{throw new Error('OFFLINE_NETWORK_BLOCKED')}
  try {
    assert.throws(()=>checkArchiveConfirmation(''));assert.doesNotThrow(()=>checkArchiveConfirmation('LOGICAL_ARCHIVE_ENDPOINT_VERIFIED'))
    assert.equal(validR2('https://fixture.r2.cloudflarestorage.com/object?fake=1'),true)
    assert.equal(validR2('https://fixture.r2.cloudflarestorage.com.evil.invalid/object'),false)
    const bytes=Buffer.from('synthetic-retained-object')
    const expected={id:'00000000-0000-4000-8000-000000000002',ownerId:'00000000-0000-4000-8000-000000000001',name:'fixture.png',size:bytes.length,mimeType:'image/png',hash:digest(bytes)}
    const node={id:expected.id,ownerId:expected.ownerId,name:expected.name,sizeBytes:expected.size,mimeType:expected.mimeType,parentId:null,kind:'file'}
    const operations=[]
    const api=async(path,method,body)=>{operations.push({path,method,body});if(path.endsWith('/access'))return {status:200,body:{viewUrl:'https://fixture.r2.cloudflarestorage.com/object?fake=1'}};if(path==='/api/files/trash')return {status:200,body:{results:[{id:expected.id,ok:true}]}};if(path.endsWith('/archive'))return {status:200,body:{ok:true}};throw new Error('unexpected operation')}
    let reads=0
    const result=await archiveFixture({expected,node,proven:true,api,read:async()=>{reads++;return {status:200,bytes}}})
    assert.equal(result.retainedBytes,bytes.length);assert.equal(result.filesRetained,1);assert.equal(reads,1)
    assert.deepEqual(operations.map(o=>[o.method,o.path]),[['GET',`/api/files/${expected.id}/access`],['POST','/api/files/trash'],['POST',`/api/trash/${expected.id}/archive`]])
    assert.ok(!operations.some(o=>o.method==='DELETE' || o.path.includes('/permanent')))
    const untouched=[]
    await assert.rejects(archiveFixture({expected,node:{...node,ownerId:'00000000-0000-4000-8000-000000000003'},proven:true,api:async(...args)=>{untouched.push(args)},read:async()=>{}}))
    await assert.rejects(archiveFixture({expected,node,proven:false,api:async(...args)=>{untouched.push(args)},read:async()=>{}}))
    assert.equal(untouched.length,0)
    const corrupt=Buffer.from(bytes);corrupt[0]^=1
    await assert.rejects(archiveFixture({expected,node,proven:true,api,read:async()=>({status:200,bytes:corrupt})}))
    const sequence=[]
    await assert.rejects(archiveFixture({expected,node,proven:true,api:async(path,method,body)=>{sequence.push(path);if(path.endsWith('/archive'))return {status:404};return api(path,method,body)},read:async()=>{throw new Error('must not read')}}))
    assert.equal(sequence.at(-1),`/api/trash/${expected.id}/archive`)
    const badTrash=[]
    await assert.rejects(archiveFixture({expected,node,proven:true,api:async(path,method,body)=>{badTrash.push(path);if(path==='/api/files/trash')return {status:200,body:{results:[{id:'00000000-0000-4000-8000-000000000003',ok:true}]}};return api(path,method,body)},read:async()=>{throw new Error('unexpected')}}))
    assert.deepEqual(badTrash,[`/api/files/${expected.id}/access`,'/api/files/trash'])
    const safe=JSON.stringify(recoverySummary({uploadInits:new Map([['fake',[{id:expected.id}]]]),createdNodes:new Map([['fake',expected.id]]),completions:[],password:'secret-fixture',token:'token-fixture',signedUrl:'https://example.invalid/secret-fixture'}))
    assert.ok(!safe.includes('secret-fixture') && !safe.includes('token-fixture') && !safe.includes('https://'))
    let calls=0
    assert.equal(await runIfClean(true,async()=>{calls++}),false);assert.equal(calls,0)
    assert.equal(await runIfClean(false,async()=>{calls++}),true);assert.equal(calls,1)
    const invalidAccess=[]
    await assert.rejects(archiveFixture({expected,node,proven:true,api:async(path)=>{invalidAccess.push(path);return {status:200,body:{viewUrl:'https://example.invalid/object'}}},read:async()=>{}}))
    assert.equal(invalidAccess.length,1)
    await assert.rejects(archiveFixture({expected,node,proven:true,allowed:()=>false,api:async()=>{throw new Error('unexpected')},read:async()=>{}}))
  } finally {net.Socket.prototype.connect=oldConnect;globalThis.fetch=oldFetch}
  console.log('OFFLINE_GUARDS_PASS: exact identity, logical-only archive, retained size and SHA-256, fail closed')
}
if(process.argv.length===3 && process.argv[2]==='--self-test') {
  try { await runOfflineTests() } catch { console.error('OFFLINE_GUARDS_FAILED');process.exitCode=1 }
} else if(process.argv.length!==2) {
  console.error('REAL_R2_ARGUMENTS_INVALID');process.exitCode=1
} else if(!['DISPOSABLE_APP_PG_AND_BUCKET','PUBLIC_DOMAIN_UNIQUE_TEST_FILES_ONLY'].includes(process.env.R2_E2E_CONFIRM || '')) {
  console.error('REAL_R2_EXPLICIT_DISPOSABLE_CONFIRMATION_REQUIRED')
  process.exitCode=1
} else {
  try{await run()}catch(error){console.error(`REAL_R2_PREFLIGHT_FAILED:${error instanceof CheckFailure?error.code:'UNEXPECTED'}`);process.exitCode=1}
}
