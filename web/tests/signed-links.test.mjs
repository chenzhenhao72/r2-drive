import {test} from 'node:test'
import assert from 'node:assert/strict'
import {SignedLinkRefresher} from '../src/signed-links.ts'

class Clock {
  time=1_700_000_000_000; next=0; jobs=new Map()
  now=()=>this.time
  setTimer=(fn,delay)=>{const id=++this.next;this.jobs.set(id,{at:this.time+delay,fn});return id}
  clearTimer=id=>this.jobs.delete(id)
  async advance(ms) {
    const target=this.time+ms
    while(true){const entry=[...this.jobs].sort((a,b)=>a[1].at-b[1].at)[0];if(!entry||entry[1].at>target)break;this.jobs.delete(entry[0]);this.time=entry[1].at;entry[1].fn();await Promise.resolve();await Promise.resolve();await Promise.resolve()}
    this.time=target;await Promise.resolve()
  }
}
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
const expires=(clock,ms)=>new Date(clock.now()+ms).toISOString()

test('refreshes a ten-minute signed link one minute before expiration', async()=>{
  const clock=new Clock(), updates=[],calls=[]
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:async key=>{calls.push(key);return {url:`v${calls.length}`,expiresAt:expires(clock,600_000)}},onUpdate:value=>updates.push(value),onError:()=>assert.fail('unexpected error')})
  await manager.open('one'); assert.equal(calls.length,1)
  await clock.advance(539_999); assert.equal(calls.length,1)
  await clock.advance(1); assert.equal(calls.length,2);assert.deepEqual(updates.map(v=>v.url),['v1','v2'])
  manager.close(); await clock.advance(600_000);assert.equal(calls.length,2)
})

test('a delayed old request is discarded after close and open for another target', async()=>{
  const clock=new Clock(),old=deferred(),updates=[]
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:key=>key==='a'?old.promise:Promise.resolve({url:'B',expiresAt:expires(clock,600_000)}),onUpdate:(value,key)=>updates.push([key,value.url]),onError:()=>assert.fail('unexpected error')})
  const pending=manager.open('a');manager.close();await manager.open('b')
  old.resolve({url:'A',expiresAt:expires(clock,600_000)});await pending
  assert.deepEqual(updates,[['b','B']]);manager.close()
})

test('visibility restoration forces a revalidation even before expiry', async()=>{
  const clock=new Clock(),updates=[];let n=0
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:async()=>({url:`v${++n}`,expiresAt:expires(clock,600_000)}),onUpdate:value=>updates.push(value.url),onError:()=>assert.fail('unexpected error')})
  await manager.open('token'); await manager.onVisible()
  assert.deepEqual(updates,['v1','v2']);manager.close()
})

test('reports if an existing link is still valid after a transient refresh failure and retries before expiry', async()=>{
  const clock=new Clock(),errors=[];let n=0
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:async()=>{if(++n===2)throw new Error('offline');return {url:`v${n}`,expiresAt:expires(clock,600_000)}},onUpdate:()=>{},onError:(error,valid)=>errors.push([error.message,valid])})
  await manager.open('a');await manager.onVisible();assert.deepEqual(errors,[['offline',true]])
  await clock.advance(30_000);assert.equal(n,3);manager.close()
})

test('short-lived links refresh before expiry without an immediate tight loop', async()=>{
  const clock=new Clock();let n=0
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:async()=>({url:`v${++n}`,expiresAt:expires(clock,20_000)}),onUpdate:()=>{},onError:()=>assert.fail('unexpected error')})
  await manager.open('a');await clock.advance(9_999);assert.equal(n,1);await clock.advance(1);assert.equal(n,2);manager.close()
})

test('late errors from a closed target are ignored instead of replacing the current view',async()=>{
  const clock=new Clock(),old=deferred(),updates=[],errors=[]
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:key=>key==='a'?old.promise:Promise.resolve({url:'B',expiresAt:expires(clock,600_000)}),onUpdate:value=>updates.push(value.url),onError:error=>errors.push(error.message)})
  const a=manager.open('a');manager.close();await manager.open('b');old.reject(new Error('late A'));await a
  assert.deepEqual(updates,['B']);assert.deepEqual(errors,[]);manager.close()
})

test('already-expired responses are rejected and retried without publishing a stale URL',async()=>{
  const clock=new Clock(),updates=[],errors=[];let n=0
  const manager=new SignedLinkRefresher({now:clock.now,setTimer:clock.setTimer,clearTimer:clock.clearTimer,load:async()=>({url:`v${++n}`,expiresAt:expires(clock,n===1?-1000:600_000)}),onUpdate:value=>updates.push(value.url),onError:(error,valid)=>errors.push([error.message,valid])})
  await manager.open('a');assert.deepEqual(updates,[]);assert.match(errors[0][0],/过期/);assert.equal(errors[0][1],false)
  await clock.advance(30_000);assert.deepEqual(updates,['v2']);manager.close()
})
