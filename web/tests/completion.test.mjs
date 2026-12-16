import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import * as upload from '../src/upload.ts'
const LIMIT=240*1024
const byteLength=parts=>Buffer.byteLength(JSON.stringify({parts}))
const hash=parts=>createHash('sha256').update(JSON.stringify(parts.map(p=>[p.partNumber,p.eTag.trim().replace(/^"|"$/g,'')]))).digest('hex')

test('legacy parts stay unchanged at or below the 240 KiB byte limit', async()=>{
  const overhead=byteLength([{partNumber:1,eTag:''}]),parts=[{partNumber:1,eTag:'x'.repeat(LIMIT-overhead)}]
  assert.equal(byteLength(parts),LIMIT);assert.deepEqual(await upload.createCompletionBody(parts),{parts})
})

test('large part lists use lowercase SHA-256 over ordered unquoted ETags',async()=>{
  const parts=Array.from({length:500},(_,i)=>({partNumber:i+1,eTag:` "${String(i).padStart(4,'0')}${'a'.repeat(500)}" `}))
  assert.ok(byteLength(parts)>LIMIT)
  assert.deepEqual(await upload.createCompletionBody(parts),{partCount:500,partsDigest:hash(parts)})
})

test('threshold counts UTF-8 bytes rather than JavaScript characters',async()=>{
  const parts=[{partNumber:1,eTag:'中'.repeat(Math.ceil(LIMIT/3))}]
  assert.ok(JSON.stringify({parts}).length<LIMIT);assert.ok(byteLength(parts)>LIMIT)
  assert.deepEqual(await upload.createCompletionBody(parts),{partCount:1,partsDigest:hash(parts)})
})

test('MultipartUpload sends compact completion for many parts',async()=>{
  const count=500,completed=[];let body
  const request=async(path,options={})=>{
    if(path==='/api/config')return {maxUploadBytes:1000,partSize:1}
    if(path==='/api/uploads')return {id:'up',partSize:1,partCount:count}
    if(path.endsWith('/parts'))return {parts:options.body.partNumbers.map(partNumber=>({partNumber,url:`https://object.example/${partNumber}`}))}
    if(path.endsWith('/complete')){body=options.body;return {item:{id:'file'}}}
    return {ok:true}
  }
  const put=async url=>{const n=Number(url.split('/').at(-1)),eTag=`"${String(n).padStart(4,'0')}${'a'.repeat(500)}"`;completed.push({partNumber:n,eTag});return eTag}
  const task=new upload.MultipartUpload({file:new File([new Uint8Array(count)],'a.png',{type:'image/png'}),parentId:null,request,put})
  await task.start();assert.equal(task.state,'completed');assert.ok(byteLength(completed)>LIMIT)
  assert.deepEqual(body,{partCount:count,partsDigest:hash(completed)})
})

test('large completion explains the HTTPS requirement when Web Crypto is unavailable',async()=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'crypto')
  const parts=[{partNumber:1,eTag:'x'.repeat(LIMIT)}]
  try { Object.defineProperty(globalThis,'crypto',{value:{},configurable:true});await assert.rejects(upload.createCompletionBody(parts),/HTTPS/) }
  finally { if(descriptor)Object.defineProperty(globalThis,'crypto',descriptor);else delete globalThis.crypto }
})
