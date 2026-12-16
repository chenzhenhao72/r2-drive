import {test} from 'node:test'
import assert from 'node:assert/strict'
import {MultipartUpload, TransferError} from '../src/upload.ts'
import {ApiError} from '../src/api.ts'

function fixture({stored=false, completionLost=false, offline=false, permanent=false, alwaysFails=false, hideItem=false, delay=async()=>{}}={}) {
  const file=new File(['abcdef'],'test.jpeg',{type:'image/jpeg'}), calls=[], puts=[], phases=[]
  let putFailed=false, completeFailed=false, release
  const item=hideItem?null:{id:'original'}
  const task=new MultipartUpload({file,parentId:null,policy:{offline:()=>offline, waitOnline:s=>new Promise((resolve,reject)=>{
    release=()=>{offline=false;resolve()}; s.addEventListener('abort',()=>reject(s.reason),{once:true})
  }),delay}, request:async (path,options={})=>{
    calls.push(path)
    if(path==='/api/config') return {}
    if(path==='/api/uploads') return {id:'test',partSize:3,partCount:2,recovery:true,diagnostics:true}
    if(path.includes('/status')) return completeFailed ? {status:'COMPLETED',item} :
      {status:'ACTIVE',parts:stored?[{partNumber:2,sizeBytes:3,eTag:'stored'}]:[]}
    if(path.endsWith('/parts')) return {parts:options.body.partNumbers.map(partNumber=>({partNumber,url:String(partNumber)}))}
    if(path.endsWith('/complete')) {
      if(completionLost && !completeFailed){completeFailed=true;throw new ApiError('temporary',503)}
      return {item}
    }
    if(path.endsWith('/events')) phases.push(options.body.phase)
    return {}
  },put:async(url,blob,options)=>{
    puts.push(Number(url)); options.onProgress(blob.size)
    if(Number(url)===2 && (!putFailed||alwaysFails)){
      putFailed=true
      if(permanent) throw new TransferError('denied','http',403)
      throw new TransferError('network','network')
    }
    return 'sent'
  }})
  return {task,calls,puts,phases,online:()=>release?.()}
}

test('reuses the stored second part if the PUT response was lost',async()=>{
  const {task,puts,phases}=fixture({stored:true})
  await task.start()
  assert.equal(task.state,'completed')
  assert.deepEqual(puts,[1,2])
  assert.ok(phases.includes('put-error'))
  assert.ok(phases.includes('recovered'))
})
test('retries only the failed part and confirms lost completion without another PUT', async()=>{
  const {task,puts,calls}=fixture({completionLost:true})
  await task.start()
  assert.equal(task.result?.id,'original')
  assert.deepEqual(puts,[1,2,2])
  assert.equal(calls.filter(path=>path.endsWith('/complete')).length,1)
})
test('explicit permission failure does not retry', async()=>{
  const {task,puts}=fixture({permanent:true})
  await task.start()
  assert.equal(task.state,'failed')
  assert.deepEqual(puts,[1,2])
})
test('pause while waiting online stops further PUTs',async()=>{
  const {task,puts,online}=fixture({offline:true})
  const running=task.start()
  for(let i=0;i<100 && !task.detail?.includes('等待网络');i++) await new Promise(resolve=>setTimeout(resolve,1))
  assert.match(task.detail,/等待网络/);task.pause();online();await running
  assert.equal(task.state,'paused')
  assert.deepEqual(puts,[])
})
test('persistent network errors stop after three automatic retries without replaying part 1', async()=>{
  const {task,puts}=fixture({alwaysFails:true})
  await task.start()
  assert.equal(task.state,'failed')
  assert.deepEqual(puts,[1,2,2,2,2])
  assert.match(task.error,/第 2 片/)
})

test('xhr missing ETag and a signed URL expiry are reported separately', async () => {
  const {putBlob}=await import('../src/upload.ts')
  const original=globalThis.XMLHttpRequest
  let response={status:200,responseText:''}
  class FakeXHR {
    upload={}
    open() {}
    send() {Object.assign(this,response);this.onload()}
    getResponseHeader() {return null}
  }
  globalThis.XMLHttpRequest=FakeXHR
  const send=()=>putBlob('https://object.test/part',new Blob(['a']),{signal:new AbortController().signal,onProgress:()=>{}})
  try {
    await assert.rejects(send(),{kind:'etag',status:200})
    response={status:403,responseText:'<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>'}
    await assert.rejects(send(),{kind:'expired',status:403})
    response={status:403,responseText:'<Error><Code>AccessDenied</Code></Error>'}
    await assert.rejects(send(),{kind:'http',status:403})
  } finally {globalThis.XMLHttpRequest=original}
})

test('xhr with no progress reaches the stall deadline and aborts',async()=>{
  const {putBlob}=await import('../src/upload.ts')
  const original=globalThis.XMLHttpRequest
  let aborted=false
  class FakeXHR {
    upload={}
    open() {}
    send() {}
    abort() { aborted=true; this.onabort() }
  }
  globalThis.XMLHttpRequest=FakeXHR
  try {
    await assert.rejects(putBlob('https://object.test/part',new Blob(['a']),{signal:new AbortController().signal,onProgress:()=>{},stallMs:5}),{kind:'stall'})
    assert.equal(aborted,true)
  } finally {globalThis.XMLHttpRequest=original}
})

for(const completionLost of [false,true])test(`upload without list permission succeeds with a null item (lost response: ${completionLost})`,async()=>{
  const {task,calls,puts}=fixture({hideItem:true,completionLost})
  await task.start()
  assert.equal(task.state,'completed')
  assert.equal(task.result,null)
  assert.deepEqual(puts,[1,2,2])
  assert.equal(calls.filter(path=>path.endsWith('/complete')).length,1)
})

test('creation retries only definite owner-lock conflicts, at most three times', async () => {
  const busy = new ApiError('上传尚未创建，当前账号正在处理文件，请稍后重试', 409)
  for (const [error, failures, expected] of [[busy, 1, 2], [busy, 8, 4],
    [new ApiError('当前账号正在处理文件，请稍后重试',409), 1, 1], [new ApiError('timeout',504), 1, 1]]) {
    let calls = 0
    const task = new MultipartUpload({
      file: new File(['a'], 'demo.png', {type:'image/png'}), parentId:null,
      policy:{offline:()=>false,delay:async()=>{},waitOnline:async()=>{}},
      put:async()=>'etag',
      request:async path=>{
        if (path==='/api/config') return {}
        if (path==='/api/uploads') {
          if (++calls <= failures) throw error
          return {id:'one',partSize:1,partCount:1}
        }
        if (path.endsWith('/parts')) return {parts:[{partNumber:1,url:'part'}]}
        return {item:{id:'file'}}
      }
    })
    await task.start()
    assert.equal(calls,expected)
    assert.equal(task.state,expected===2?'completed':'failed')
  }
})
