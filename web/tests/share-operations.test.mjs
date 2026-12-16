import {test} from 'node:test'
import assert from 'node:assert/strict'
import {ShareOperationGuard} from '../src/share-operations.ts'
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
const tick=()=>new Promise(resolve=>setTimeout(resolve,0))

test('a closed A response cannot update B, including reopening the same target',async()=>{
  const guard=new ShareOperationGuard(), a=deferred(), updates=[]
  const aToken=guard.begin('a')
  const first=guard.run('a',()=>a.promise).then(value=>{if(guard.isCurrent(aToken,'a'))updates.push(value)})
  guard.invalidate();const bToken=guard.begin('b')
  const second=guard.run('b',async()=> 'B').then(value=>{if(guard.isCurrent(bToken,'b'))updates.push(value)})
  await second;a.resolve('A');await first
  assert.deepEqual(updates,['B'])
  guard.invalidate();guard.begin('a');assert.equal(guard.isCurrent(aToken,'a'),false)
})

test('same-file revoke and reopen are serialized while another file is independent',async()=>{
  const guard=new ShareOperationGuard(), held=deferred(), order=[]
  const revoke=guard.run('a',async()=>{order.push('revoke-start');await held.promise;order.push('revoke-end')})
  const reopen=guard.run('a',async()=>{order.push('reopen')})
  const other=guard.run('b',async()=>{order.push('other')})
  await other;await tick();assert.deepEqual(order,['revoke-start','other'])
  held.resolve();await Promise.all([revoke,reopen]);assert.deepEqual(order,['revoke-start','other','revoke-end','reopen'])
})

test('a failed operation does not block later work for the same file',async()=>{
  const guard=new ShareOperationGuard()
  const first=guard.run('a',async()=>{throw new Error('failed')})
  const second=guard.run('a',async()=> 'new')
  await assert.rejects(first,/failed/);assert.equal(await second,'new')
})
