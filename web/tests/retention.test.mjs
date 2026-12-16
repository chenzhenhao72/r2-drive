import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as retention from '../src/retention.ts'

function requestFixture(result={}) { const calls=[]; return {calls,request:async(path,options)=>{calls.push({path,options});return result}} }

test('opening the share reads without creating it, while create and edit send the chosen validity',async()=>{
  const f=requestFixture({share:null})
  await retention.readShare(f.request,'id/a')
  await retention.saveShare(f.request,'id/a',false,{validity:'forever'})
  await retention.saveShare(f.request,'id/a',true,{validity:'7d'})
  await retention.revokeShare(f.request,'id/a')
  assert.deepEqual(f.calls,[
    {path:'/api/files/id%2Fa/share',options:undefined},
    {path:'/api/files/id%2Fa/share',options:{method:'POST',body:{validity:'forever'}}},
    {path:'/api/files/id%2Fa/share',options:{method:'PATCH',body:{validity:'7d'}}},
    {path:'/api/files/id%2Fa/share',options:{method:'DELETE'}},
  ])
})

test('custom share datetime is local time converted to UTC and must be in the future',()=>{
  const local='2034-05-06T14:30', expected=new Date(2034,4,6,14,30).toISOString()
  assert.deepEqual(retention.sharePayload('custom',local,0),{validity:'custom',expiresAt:expected})
  assert.equal(retention.toLocalDateTime(expected),local)
  assert.deepEqual(retention.sharePayload('forever','',0),{validity:'forever'})
  assert.throws(()=>retention.sharePayload('custom','',0))
  assert.throws(()=>retention.sharePayload('custom','2025-02-31T10:00',0))
  assert.throws(()=>retention.sharePayload('custom',local,Date.parse(expected)))
})

test('only explicitly built-in roles are protected and deleted owners remain identifiable',()=>{
  assert.equal(retention.isBuiltinRole({systemKey:'ADMIN'}),true)
  assert.equal(retention.isBuiltinRole({systemKey:'USER'}),true)
  assert.equal(retention.isBuiltinRole({systemKey:null}),false)
  assert.equal(retention.ownerLabel({username:'demo',status:'DISABLED'}),'demo（已停用）')
  assert.equal(retention.ownerLabel({username:'demo',status:'DELETED'}),'demo（已删除）')
  assert.equal(retention.ownerLabel({username:'demo',status:'ACTIVE'}),'demo')
})

test('archived list sends paging and filters and restore preserves per-item failures',async()=>{
  const f=requestFixture({results:[{id:'one',ok:true},{id:'two',ok:false,error:'冲突'}]})
  const query=new URLSearchParams(retention.archivedQuery(2,'旅行','owner'))
  assert.deepEqual(Object.fromEntries(query),{page:'2',q:'旅行',ownerId:'owner'})
  const result=await retention.restoreArchived(f.request,['one','two'])
  assert.deepEqual(f.calls,[{path:'/api/admin/deleted-files/restore',options:{method:'POST',body:{ids:['one','two']}}}])
  assert.deepEqual(result,[{id:'one',ok:true},{id:'two',ok:false,error:'冲突'}])
})

test('user password and restore endpoints send a manually supplied password only',async()=>{
  const f=requestFixture({ok:true})
  await retention.resetUserPassword(f.request,'u/1','manual-pass')
  await retention.restoreUser(f.request,'u/1','restore-pass')
  assert.deepEqual(f.calls,[
    {path:'/api/admin/users/u%2F1/password',options:{method:'POST',body:{password:'manual-pass'}}},
    {path:'/api/admin/users/u%2F1/restore',options:{method:'POST',body:{password:'restore-pass'}}},
  ])
})
