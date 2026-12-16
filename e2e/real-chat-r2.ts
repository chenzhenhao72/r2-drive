/* Deliberate opt-in smoke test. Performs IO on a disposable, private R2 bucket only. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createChatStore } from '../server/src/chat-media'

async function main() {
  const env = process.env
  if (env.CHAT_R2_SMOKE !== 'yes' || !env.R2_ENDPOINT || !env.R2_BUCKET || !env.R2_ACCESS_KEY_ID ||
    !env.R2_SECRET_ACCESS_KEY || !env.CHAT_R2_BUCKET?.endsWith('-test') ||
    !env.CHAT_R2_ACCESS_KEY_ID || !env.CHAT_R2_SECRET_ACCESS_KEY) {
    throw new Error('SETUP: need CHAT_R2_SMOKE=yes, separate -test chat bucket/credential and drive config')
  }
  const endpoint = new URL(env.R2_ENDPOINT)
  if (!/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com\/?$/i.test(endpoint.href)) throw new Error('SETUP: expected an official R2 endpoint')
  const drive = {bucket:env.R2_BUCKET,accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY}
  const chat = createChatStore({
    endpoint:endpoint.origin,region:'auto',bucket:env.CHAT_R2_BUCKET,
    accessKeyId:env.CHAT_R2_ACCESS_KEY_ID,secretAccessKey:env.CHAT_R2_SECRET_ACCESS_KEY,
  },drive)
  const key='chat-media/'+randomUUID()
  const video=await readFile('e2e/fixtures/video.mp4')
  assert.ok(video.length>=16)
  try {
    const id=await chat.createMultipart(key,'video/mp4')
    const url=await chat.presignPart(key,id,1,video.length)
    const put=await fetch(url,{method:'PUT',body:new Uint8Array(video),signal:AbortSignal.timeout(30_000)})
    assert.equal(put.status,200)
    const etag=put.headers.get('etag')
    assert.ok(etag)
    const parts=await chat.listParts(key,id)
    assert.deepEqual(parts,[{partNumber:1,eTag:etag,sizeBytes:video.length}])
    await chat.completeMultipart(key,id,[{partNumber:1,eTag:etag}])
    assert.deepEqual(await chat.head(key),{sizeBytes:video.length,contentType:'video/mp4'})
    const range=await chat.openRead(key,'bytes=0-15')
    assert.ok(range)
    assert.equal(range.contentRange,'bytes 0-15/'+video.length)
    const chunks: Buffer[]=[]
    for await (const chunk of range.body) chunks.push(Buffer.from(chunk))
    assert.deepEqual(Buffer.concat(chunks),video.subarray(0,16))
  } finally {
    await chat.abortMultipartForKey(key)
    if (await chat.head(key)) await chat.deleteObject(key)
    assert.equal(await chat.head(key),null)
  }
  console.log('CHAT_R2_SMOKE PASS: multipart ETag, Range bytes, delete + HEAD absent')
}
void main().catch(error => {
  // Avoid inspecting provider exceptions which may include signed URLs.
  const setup=error instanceof Error && error.message.startsWith('SETUP:')
  console.error(setup ? error.message : 'CHAT_R2_SMOKE FAILED; check the test bucket, scopes and object cleanup')
  process.exitCode=setup ? 2 : 1
})
