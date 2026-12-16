import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiNetworkError } from '../src/api.ts'
import { canMarkChatRead, chatMessagesPath, compareChatSeq, reconcileChatPage, retentionSeconds } from '../src/chat.ts'
import { prepareChatAttachment } from '../src/chat-upload.ts'

const msg = (seq, extra = {}) => ({id: String(seq), seq: String(seq), senderId:'friend', kind:'text', readAt:null, expiresAt:null, ...extra})
const ids = messages => messages.map(m => m.id)
const now = Date.parse('2026-11-28T00:00:05Z')

test('retention supports exact integer seconds through 365 days', () => {
  assert.equal(retentionSeconds('1', 'second'), 1)
  assert.equal(retentionSeconds('8', 'minute'), 480)
  assert.equal(retentionSeconds('2', 'hour'), 7200)
  assert.equal(retentionSeconds('365', 'day'), 31536000)
  for (const v of ['0', '366', '0.5', '1e2', '', '-1']) assert.equal(retentionSeconds(v, 'day'), undefined)
})

test('conversation path uses one opaque cursor; sequences retain bigint precision', () => {
  assert.equal(chatMessagesPath('friend/a'), '/api/chat/conversations/friend%2Fa/messages')
  assert.equal(chatMessagesPath('A', {before:'9007199254740995'}), '/api/chat/conversations/A/messages?before=9007199254740995')
  assert.equal(chatMessagesPath('A', {after:'2'}), '/api/chat/conversations/A/messages?after=2')
  assert.equal(compareChatSeq('9007199254740995', '9007199254740994'), 1)
})

test('authoritative reconciliation removes missing and expired messages only in the covered window', () => {
  const original = [msg(1), msg(2), msg(3), msg(4), msg(5)]
  const latest = [msg(4, {readAt:'now'}), msg(6), msg(7, {expiresAt:'2026-11-28T00:00:04Z'})]
  const reconciled = reconcileChatPage(original, latest, {coveredFrom:'3', clearedThrough:'1', now})
  assert.deepEqual(ids(reconciled), ['2','4','6'])
  assert.equal(reconciled[1].readAt, 'now')
  assert.deepEqual(ids(reconcileChatPage(reconciled, [], {coveredFrom:null, clearedThrough:'6', now})), [])
})

test('read gates require incoming unread message and matching foreground presentation', () => {
  const read = (message, evidence, active = true) => canMarkChatRead(message, 'me', evidence, active, now)
  assert.equal(read(msg(1), 'text-visible'), true)
  assert.equal(read(msg(1), 'text-visible', false), false)
  assert.equal(read(msg(1, {senderId:'me'}), 'text-visible'), false)
  assert.equal(read(msg(1, {readAt:'then'}), 'text-visible'), false)
  assert.equal(read(msg(1, {expiresAt:'2026-11-28T00:00:04Z'}), 'text-visible'), false)
  assert.equal(read(msg(1, {kind:'image'}), 'text-visible'), false)
  assert.equal(read(msg(1, {kind:'image'}), 'image-expanded'), true)
  assert.equal(read(msg(1, {kind:'video'}), 'image-expanded'), false)
  assert.equal(read(msg(1, {kind:'video'}), 'video-playing'), true)
})

test('chat device send uses only multipart, retries with a new signed URL, and completes with ordered ETags', async () => {
  const calls = [], writes = []
  const base = '/api/chat/conversations/c%2Fd/uploads'
  const file = new File(['abcdefg'], 'clip.mp4', {type:'video/mp4'})
  const attachment = await prepareChatAttachment({
    conversationId:'c/d', file, signal:new AbortController().signal, delay:async () => {},
    onProgress() {},
    request:async (path, options) => {
      calls.push([path,options.method,options.body])
      if (path === base) return {uploadId:'u', partSize:3}
      if (path.endsWith('/part')) return {url:'https://fixture.invalid/put/' + calls.length}
      if (path.endsWith('/complete')) return {attachmentId:'attachment'}
      if (options.method === 'DELETE') return undefined
      assert.fail(path)
    },
    put:async (url, blob, options) => {
      writes.push([url, await blob.text(), options.requireEtag])
      if (writes.length === 1) throw new ApiNetworkError()
      return '"etag-' + writes.length + '"'
    },
  })
  assert.equal(attachment.attachmentId,'attachment')
  assert.deepEqual(writes, [
    ['https://fixture.invalid/put/2','abc',true],
    ['https://fixture.invalid/put/3','abc',true],
    ['https://fixture.invalid/put/4','def',true],
    ['https://fixture.invalid/put/5','g',true],
  ])
  assert.deepEqual(calls, [
    [base,'POST',{filename:'clip.mp4',mimeType:'video/mp4',sizeBytes:7}],
    ...[1,1,2,3].map(partNumber => [base+'/u/part','POST',{partNumber}]),
    [base+'/u/complete','POST',{parts:[{partNumber:1,eTag:'"etag-2"'},{partNumber:2,eTag:'"etag-3"'},{partNumber:3,eTag:'"etag-4"'}]}],
  ])
  await attachment.abandon()
  assert.deepEqual(calls.at(-1), [base+'/u','DELETE',undefined])
})

test('cancellation during allocation abandons the returned upload without uploading any part', async () => {
  const controller = new AbortController(), calls = []
  await assert.rejects(prepareChatAttachment({
    conversationId:'c', file:new File(['a'], 'photo.png'), signal:controller.signal, onProgress() {},
    request:async (path, options) => {
      calls.push([path,options.method])
      if (options.method === 'POST') {
        controller.abort()
        return {uploadId:'late',partSize:42}
      }
    },
    put:async () => assert.fail('No PUT after abort'),
  }), {name:'AbortError'})
  assert.deepEqual(calls, [
    ['/api/chat/conversations/c/uploads','POST'],
    ['/api/chat/conversations/c/uploads/late','DELETE'],
  ])
})

test('completion retries a lost response with the exact same upload ID and parts', async () => {
  const completions = []
  const attachment = await prepareChatAttachment({
    conversationId:'c', file:new File(['abc'], 'photo.png'), signal:new AbortController().signal,
    onProgress() {}, delay:async () => {},
    request:async (path, options) => {
      if (path.endsWith('/uploads')) return {uploadId:'same-upload',partSize:3}
      if (path.endsWith('/part')) return {url:'https://fixture.invalid/part'}
      if (path.endsWith('/complete')) {
        completions.push([path,options.body])
        if (completions.length === 1) throw new ApiNetworkError()
        if (completions.length === 2) return null // headers arrived, response body was lost
        return {attachmentId:'same-attachment'}
      }
      assert.fail('Unexpected request: ' + path)
    },
    put:async () => '"stable-etag"',
  })
  assert.equal(attachment.attachmentId, 'same-attachment')
  assert.deepEqual(completions, Array(3).fill(['/api/chat/conversations/c/uploads/same-upload/complete', {
    parts:[{partNumber:1,eTag:'"stable-etag"'}],
  }]))
})

test('seen requires a visible delivered incoming bubble, including media without opening it', async () => {
  const { canMarkChatSeen } = await import('../src/chat.ts')
  const seen = (m, visible = true) => canMarkChatSeen(m, 'me', visible, now)
  assert.equal(seen(msg(1)), true)
  assert.equal(seen(msg(2, {kind:'video', media:{deviceDigest:'sha256', deliveredAt:null}})), false)
  assert.equal(seen(msg(3, {kind:'image', media:{deviceDigest:'sha256', deliveredAt:'now'}})), true)
  assert.equal(seen(msg(4, {senderId:'me'})), false)
  assert.equal(seen(msg(5, {seenAt:'then'})), false)
  assert.equal(seen(msg(6), false), false)
  assert.equal(seen(msg(7, {expiresAt:'2026-11-28T00:00:00Z'})), false)
})
