import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MultipartUpload, validateFile } from '../src/upload.ts'

const PART = 16 * 1024 * 1024
const node = {id:'file-id',ownerId:'user',ownerName:'user',parentId:null,kind:'file',name:'movie.mp4',mimeType:'video/mp4',sizeBytes:PART+3,createdAt:'2026-01-01',deletedAt:null,hasThumbnail:false}
function fixture({failPart=0, holdFirst=false, thumbnail=async()=>{}}={}) {
  const calls=[], puts=[]
  let failed=false, release
  const request = async (path, options={}) => {
    calls.push({path, ...options})
    if (path === '/api/uploads') return {id:'upload-1', partSize:PART, partCount:2}
    if (path.endsWith('/parts')) return {parts:options.body.partNumbers.map(n=>({partNumber:n,url:`https://object.example/${n}`}))}
    if (path.endsWith('/complete')) return {item:node}
    return {ok:true}
  }
  const put = async (url, blob, options) => {
    puts.push({url,size:blob.size})
    const n = Number(url.split('/').at(-1))
    options.onProgress(blob.size)
    if (holdFirst && puts.length === 1) {
      await new Promise((resolve,reject) => { release=resolve; options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')), {once:true}) })
    }
    if (n === failPart && !failed) {failed=true; throw new Error('网络中断')}
    return `"etag-${n}"`
  }
  const file = new File([new Uint8Array(PART+3)], 'movie.mp4', {type:'video/mp4'})
  const upload = new MultipartUpload({file,parentId:null,request,put,thumbnail})
  return {upload,calls,puts,release:()=>release?.()}
}
async function waitFor(predicate) {
  for (let i=0;i<100;i++) { if (predicate()) return; await new Promise(r=>setTimeout(r,1)) }
  throw new Error('timed out waiting for upload')
}

test('rejects unsupported SVG and files above 20 GiB', () => {
  assert.match(validateFile({name:'a.svg',type:'image/svg+xml',size:10}), /不支持/)
  assert.match(validateFile({name:'a.mp4',type:'video/mp4',size:20*1024**3+1}), /20/)
  assert.equal(validateFile({name:'a.mp4',type:'video/mp4',size:1}), null)
})

test('sends 16 MiB slices only to signed URLs and completes with exposed ETags', async () => {
  const f=fixture(); await f.upload.start()
  assert.equal(f.upload.state,'completed')
  assert.deepEqual(f.puts,[{url:'https://object.example/1',size:PART},{url:'https://object.example/2',size:3}])
  const complete=f.calls.find(c=>c.path.endsWith('/complete'))
  assert.deepEqual(complete.body,{parts:[{partNumber:1,eTag:'"etag-1"'},{partNumber:2,eTag:'"etag-2"'}]})
  assert.equal(f.upload.progress,100)
  assert.equal(f.calls.some(c=>c.body instanceof Blob),false)
})

test('pause aborts the active PUT and resume obtains a fresh signature', async () => {
  const f=fixture({holdFirst:true}); const first=f.upload.start()
  await waitFor(()=>f.puts.length===1); f.upload.pause(); await first
  assert.equal(f.upload.state,'paused'); assert.equal(f.upload.progress,0)
  await f.upload.resume()
  assert.equal(f.upload.state,'completed')
  assert.equal(f.calls.filter(c=>c.path==='/api/uploads').length,1)
  assert.equal(f.puts.filter(p=>p.url.endsWith('/1')).length,2)
})

test('retry keeps completed parts and retries only failed parts with a new signature', async () => {
  const f=fixture({failPart:2}); await f.upload.start()
  assert.equal(f.upload.state,'failed'); assert.match(f.upload.error,/网络中断/)
  await f.upload.resume()
  assert.equal(f.upload.state,'completed')
  assert.equal(f.puts.filter(p=>p.url.endsWith('/1')).length,1)
  assert.equal(f.puts.filter(p=>p.url.endsWith('/2')).length,2)
})

test('cancel aborts PUT and asks backend to abort multipart session', async () => {
  const f=fixture({holdFirst:true}); const run=f.upload.start()
  await waitFor(()=>f.puts.length===1); await f.upload.cancel(); await run
  assert.equal(f.upload.state,'cancelled')
  assert.ok(f.calls.some(c=>c.path==='/api/uploads/upload-1' && c.method==='DELETE'))
  assert.equal(f.calls.some(c=>c.path.endsWith('/complete')),false)
})

test('thumbnail failure is non-fatal after original completion', async () => {
  const f=fixture({thumbnail:async()=>{throw new Error('thumbnail failed')}}); await f.upload.start()
  assert.equal(f.upload.state,'completed'); assert.equal(f.upload.result.id,'file-id')
  assert.ok(f.upload.thumbnailWarning)
})

test('iOS empty File.type is inferred from an allowed extension and sent in initialization', async () => {
  const seen=[]
  const request=async (path,options={})=>{seen.push({path,...options}); if(path==='/api/uploads') return {id:'ios-upload',partSize:PART,partCount:1}; if(path.endsWith('/parts')) return {parts:[{partNumber:1,url:'https://object.example/1'}]}; if(path.endsWith('/complete')) return {item:node}; return {ok:true} }
  const file=new File(['x'],'IMG_0123.HEIC',{type:''})
  const upload=new MultipartUpload({file,parentId:null,request,put:async()=> '"etag"'})
  await upload.start()
  assert.equal(upload.state,'completed')
  assert.equal(seen.find(call=>call.path==='/api/uploads').body.mimeType,'image/heic')
})

test('empty browser MIME infers only supported extensions while SVG remains rejected', () => {
  for (const name of ['p.JPG','p.jpeg','p.png','p.gif','p.webp','p.avif','p.heic','p.heif','v.mp4','v.mov','v.m4v','v.webm']) assert.equal(validateFile({name,type:'',size:1}),null,name)
  assert.match(validateFile({name:'evil.svg',type:'',size:1}),/不支持/)
  assert.match(validateFile({name:'data.bin',type:'',size:1}),/不支持/)
})

test('server upload size limit is loaded before a multipart session is created', async () => {
  const calls=[]
  const request=async (path,options={})=>{ calls.push({path,options}); if(path==='/api/config') return {maxUploadBytes:2,partSize:PART}; throw new Error('不应创建上传会话') }
  const upload=new MultipartUpload({file:new File(['123'],'a.jpg',{type:'image/jpeg'}),parentId:null,request,put:async()=> 'etag'})
  await upload.start()
  assert.equal(upload.state,'failed')
  assert.match(upload.error,/2 B/)
  assert.deepEqual(calls.map(c=>c.path),['/api/config'])
})

test('missing upload config falls back to 20 GiB without blocking valid files', async () => {
  const f=fixture(); const original=f.upload
  await original.start()
  assert.equal(original.state,'completed')
})

test('file size validation accepts a server limit above the default', () => {
  assert.equal(validateFile({name:'large.mov',type:'video/quicktime',size:21*1024**3}, 25*1024**3), null)
})

test('an empty rejected file has a finite zero progress value', async () => {
  const upload=new MultipartUpload({file:new File([],'empty.png',{type:'image/png'}),parentId:null,request:async()=>{throw new Error('offline')},put:async()=>''})
  await upload.start()
  assert.equal(upload.state,'failed')
  assert.equal(upload.progress,0)
})

test('configuration network failure falls back to the default upload limit', async () => {
  const calls=[]
  const request=async (path,options={})=>{calls.push(path); if(path==='/api/config') throw new Error('offline'); if(path==='/api/uploads') return {id:'ok',partSize:PART,partCount:1}; if(path.endsWith('/parts')) return {parts:[{partNumber:1,url:'https://object.example/1'}]}; return {item:node}}
  const upload=new MultipartUpload({file:new File(['x'],'a.jpg',{type:'image/jpeg'}),parentId:null,request,put:async()=> 'etag'})
  await upload.start()
  assert.equal(upload.state,'completed'); assert.deepEqual(calls.slice(0,2),['/api/config','/api/uploads'])
})

test('upload stays completing until its thumbnail has finished', async () => {
  let release, started=false
  const f=fixture({thumbnail:async()=>{started=true; await new Promise(resolve=>{release=resolve})}})
  const run=f.upload.start(); await waitFor(()=>started)
  assert.equal(f.upload.state,'completing')
  release(); await run
  assert.equal(f.upload.state,'completed')
})

test('part slicing follows the size returned by the upload session', async () => {
  const sizes=[]
  const request=async (path,options={})=>{
    if(path==='/api/config') return {maxUploadBytes:100,partSize:3}
    if(path==='/api/uploads') return {id:'custom',partSize:3,partCount:2}
    if(path.endsWith('/parts')) return {parts:options.body.partNumbers.map(partNumber=>({partNumber,url:`https://object.example/${partNumber}`}))}
    return {item:node}
  }
  const upload=new MultipartUpload({file:new File(['12345'],'a.png',{type:'image/png'}),parentId:null,request,put:async(_url,blob)=>{sizes.push(blob.size);return 'etag'}})
  await upload.start(); assert.equal(upload.state,'completed'); assert.deepEqual(sizes,[3,2])
})
