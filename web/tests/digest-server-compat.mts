import assert from 'node:assert/strict'
import { canonicalPartsDigest } from '../../server/src/uploads'
import { createCompletionBody } from '../src/upload'
const parts=Array.from({length:10_000},(_,index)=>({partNumber:index+1,eTag:`"fixture-${index+1}"`}))
const body=await createCompletionBody(parts)
assert.ok('partsDigest' in body)
assert.equal(body.partCount,10_000)
assert.equal(body.partsDigest,canonicalPartsDigest(parts))
assert.ok(Buffer.byteLength(JSON.stringify(body))<240*1024)
console.log('PASS 10000-part browser completion digest matches server canonicalPartsDigest')
