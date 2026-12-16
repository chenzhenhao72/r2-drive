import { test } from 'node:test'
import assert from 'node:assert/strict'
import { uploadThumbnail } from '../src/thumbnail.ts'

test('thumbnail bytes go directly to signed object URL before complete', async () => {
  const calls=[]
  const request=async (path,options)=>{ calls.push({kind:'api',path,options}); return path.endsWith('/thumbnail') ? {uploadUrl:'https://objects.example/thumb',key:'thumb-key',headers:{'Content-Type':'image/jpeg'}} : {ok:true} }
  const put=async (url,blob,options)=>{calls.push({kind:'put',url,blob,options}); return ''}
  const jpeg=new Blob(['jpg'],{type:'image/jpeg'})
  await uploadThumbnail({id:'file-1'}, new File(['x'],'a.jpg',{type:'image/jpeg'}), request, put, async()=>jpeg)
  assert.equal(calls[0].path,'/api/files/file-1/thumbnail')
  assert.deepEqual(calls[0].options.body,{contentType:'image/jpeg',sizeBytes:3})
  assert.equal(calls[1].url,'https://objects.example/thumb')
  assert.equal(calls[1].blob,jpeg)
  assert.equal(calls[1].options.requireEtag,false)
  assert.deepEqual(calls[2].options.body,{key:'thumb-key'})
  assert.equal(calls.filter(c=>c.kind==='api').some(c=>c.options.body instanceof Blob),false)
})
