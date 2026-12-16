import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canCreateInLocation, runBatch, pageCount } from '../src/drive.ts'

const admin = {id:'admin', username:'admin', role:'ADMIN'}
const user = {id:'demo', username:'demo', role:'USER'}

test('creation always targets the current user tree, including filtered admin roots', () => {
  assert.equal(canCreateInLocation(admin, null, null, ''), true)
  assert.equal(canCreateInLocation(admin, null, null, 'demo'), false)
  assert.equal(canCreateInLocation(admin, 'folder', 'demo', ''), false)
  assert.equal(canCreateInLocation(admin, 'folder', 'admin', ''), true)
  assert.equal(canCreateInLocation(user, 'folder', 'demo', ''), true)
  assert.equal(canCreateInLocation(user, 'folder', null, ''), false)
})

test('trash and restore preserve individual failures and use the contract endpoints', async () => {
  const calls = []
  const request = async (path, options) => { calls.push({path, options}); return {results:[{id:'one',ok:true},{id:'two',ok:false,error:'拒绝'}]} }
  const results = await runBatch(request, 'trash', ['one','two'])
  assert.deepEqual(calls[0], {path:'/api/files/trash',options:{method:'POST',body:{ids:['one','two']}}})
  assert.deepEqual(results, [{id:'one',ok:true},{id:'two',ok:false,error:'拒绝'}])
  await runBatch(request, 'restore', ['one','two'])
  assert.equal(calls[1].path, '/api/trash/restore')
})

test('permanent delete requests each selected item and reports failures individually', async () => {
  const calls = []
  const request = async (path, options) => { calls.push({path, options}); if (path.includes('two')) throw new Error('对象删除失败'); return {ok:true} }
  const results = await runBatch(request, 'permanent', ['one','two'])
  assert.deepEqual(calls, [
    {path:'/api/trash/one/permanent',options:{method:'DELETE'}},
    {path:'/api/trash/two/permanent',options:{method:'DELETE'}}
  ])
  assert.deepEqual(results, [{id:'one',ok:true},{id:'two',ok:false,error:'对象删除失败'}])
})

test('page count respects the 50-item server page and never falls below one', () => {
  assert.equal(pageCount(0),1)
  assert.equal(pageCount(50),1)
  assert.equal(pageCount(51),2)
})
