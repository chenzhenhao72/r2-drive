import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as drive from '../src/drive.ts'

test('partially purged nodes block restoration but ordinary nodes can be restored',()=>{
  const nodes=[{id:'ok',purgePending:false},{id:'pending',purgePending:true},{id:'legacy'}]
  assert.equal(drive.canRestoreSelection(nodes,['ok','legacy']),true)
  assert.equal(drive.canRestoreSelection(nodes,['pending']),false)
  assert.equal(drive.canRestoreSelection(nodes,['ok','pending']),false)
})

test('stale selections without a current trash record are not restored blindly',()=>{
  assert.equal(drive.canRestoreSelection([{id:'ok',purgePending:false}],['missing']),false)
  assert.equal(drive.canRestoreSelection([{id:'ok',purgePending:false}],['ok','missing']),false)
})
