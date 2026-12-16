import { test } from 'node:test'
import assert from 'node:assert/strict'
import { count, CHUNK, manifest } from '../src/device-chat-store.ts'
import { bindWire, FRAME } from '../src/device-chat-wire.ts'
const signal = new AbortController().signal

test('512 MiB cap includes exactly 2048 chunks',()=>{
  assert.equal(count(512*1024**2),2048)
  for (const size of [0,-1,NaN,1.1,512*1024**2+1]) assert.throws(()=>count(size))
})

test('malformed frames, wrong manifest and corrupted chunks never advance the persisted prefix',async()=>{
  const file=new Blob(['x']), {digest,hashes}=await manifest(file,signal)
  for (const fault of ['oversize','manifest','chunk']) {
    let commit=0
    const requests=[]
    const dc={readyState:'open',bufferedAmount:0,send:x=>requests.push(x)}
    const result=Promise.withResolvers()
    bindWire(dc,{row:{next:0,sizeBytes:1,digest},db:{prefix:async()=>{},append:()=>{commit++}},sending:false,signal,
      touch(){},progress(){},finish:()=>assert.fail('completed corrupt transfer'),fail:result.resolve})
    assert.deepEqual(requests,['m:0'])
    let frame=fault==='oversize'?new ArrayBuffer(FRAME+1):hashes.slice(0)
    if (fault==='manifest') new Uint8Array(frame)[0]^=1
    dc.onmessage({data:frame})
    if (fault==='chunk') {
      while(requests.length===1) await new Promise(r=>setImmediate(r))
      assert.equal(requests[1],'c:0')
      dc.onmessage({data:new Uint8Array([121]).buffer})
    }
    assert.ok(await result.promise instanceof Error); assert.equal(commit,0)
  }
})

test('manifest hashing only reads bounded slices, including a short tail',async()=>{
  const sizes=[]
  const file={size:CHUNK*2+1,slice(a,b){const bytes=Math.min(b,this.size)-a; sizes.push(bytes);return new Blob([new Uint8Array(bytes)])}}
  const {hashes}=await manifest(file,signal)
  assert.deepEqual(sizes,[CHUNK,CHUNK,1]);assert.equal(hashes.byteLength,96)
})

test('resume rewinds a damaged prefix to its first missing chunk',async()=>{
  const file=new Blob([new Uint8Array(CHUNK*2+1)]), {digest,hashes}=await manifest(file,signal)
  const requests=[], prefix=[]
  const ready=Promise.withResolvers()
  const dc={readyState:'open',bufferedAmount:0,send:x=>{requests.push(x);if (x.startsWith('c:')) ready.resolve()}}
  bindWire(dc,{row:{next:2,sizeBytes:file.size,digest},db:{
    chunk:async(_,n)=>n===0?file.slice(0,CHUNK):undefined,
    prefix:async(_,old,next)=>prefix.push([old,next]),
  },sending:false,signal,touch(){},progress(){},finish(){},fail:ready.reject})
  dc.onmessage({data:hashes})
  await ready.promise
  assert.deepEqual(prefix,[[2,1]]);assert.deepEqual(requests,['m:0','c:1'])
})

test('receipt commitment hashes the binary domain-separated proof, not the manifest or its hex',async()=>{
  const {createHash}=await import('node:crypto')
  const data=Buffer.alloc(CHUNK+1,9), sha=b=>createHash('sha256').update(b).digest()
  const tagged=[data.subarray(0,CHUNK),data.subarray(CHUNK)].map(b=>sha(Buffer.concat([Buffer.of(1),b])))
  const proof=sha(Buffer.concat(tagged))
  const file=new Blob([data]), m=await manifest(file,signal)
  assert.equal(m.receiptCommitment,sha(proof).toString('hex'))
  assert.notEqual(m.receiptCommitment,m.digest)
  assert.ok(!('proof' in m))
})

test('burn clock never infers elapsed offline time from the wall clock',async()=>{
  const {BurnClock}=await import('../src/device-chat-clock.ts')
  const deadline='2025-01-01T00:00:02Z', saved=Date.parse('2025-01-01T00:00:00Z')
  let tick=9_000_000
  const clock=new BurnClock(()=>tick)
  assert.equal(clock.expired(deadline),false,'no authenticated clock sample')
  clock.observe(saved)
  tick+=1000;assert.equal(clock.expired(deadline),false)
  clock.observe(saved-500);assert.equal(clock.now(),saved+1000,'old response did not rewind time')
  const reloaded=new BurnClock(()=>tick)
  reloaded.observe(saved)
  assert.equal(reloaded.now(),saved,'new document did not count unproven downtime')
  tick+=2000
  assert.equal(reloaded.expired(deadline),true)
  assert.throws(()=>reloaded.observe('no server timestamp'))
})
