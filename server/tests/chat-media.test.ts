import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import Fastify from 'fastify'
import { Pool } from 'pg'
import { registerAuth } from '../src/auth'
import { claimChatAttachment, chatAttachmentMetadataSql, createChatStore, registerChatMedia, runChatMediaCleanup, type ChatStore } from '../src/chat-media'
import { Storage, type ObjectRead } from '../src/storage'

const bytes = Buffer.from('0123456789')
const mime = 'image/png'
const tag = '"opaque-etag"'

class FakeStore implements ChatStore {
  pending = new Map<string, { key: string; type: string }>()
  objects = new Map<string, { sizeBytes: number; contentType: string }>()
  sizes: number[] = [bytes.length]
  completeCalls = 0
  lostResponse = false
  lostCreate = false
  retainOnDelete = false
  deleted: string[] = []
  reads: { key: string; range?: string }[] = []
  heads: string[] = []
  onHead?: () => Promise<void>
  onRead?: (signal?: AbortSignal) => Promise<ObjectRead | null>
  async createMultipart(key: string, type: string) {
    const id = randomUUID()
    this.pending.set(id, { key, type })
    if (this.lostCreate) throw new Error('create response lost')
    return id
  }
  async presignPart(_key: string, _id: string, n: number, size: number) {
    return `https://chat.invalid/upload/${n}/${size}`
  }
  async listParts(_key: string, id: string) {
    if (!this.pending.has(id)) throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' })
    return this.sizes.map((sizeBytes, i) => ({ partNumber: i + 1, eTag: tag, sizeBytes }))
  }
  async completeMultipart(key: string, id: string) {
    this.completeCalls++
    const upload = this.pending.get(id)!
    this.objects.set(key, { sizeBytes: this.sizes.reduce((a,b) => a+b, 0), contentType: upload.type })
    this.pending.delete(id)
    if (this.lostResponse) throw new Error('response lost')
  }
  async abortMultipartForKey(key: string) {
    for (const [id, entry] of this.pending) if (entry.key === key) this.pending.delete(id)
  }
  async head(key: string) {
    this.heads.push(key)
    await this.onHead?.()
    return this.objects.get(key) ?? null
  }
  async openRead(key: string, range?: string, signal?: AbortSignal) {
    this.reads.push({ key, range })
    if (this.onRead) return this.onRead(signal)
    const info = this.objects.get(key)
    if (!info) return null
    if (!range) return { body: Readable.from([bytes]), sizeBytes: bytes.length }
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)!
    return { body: Readable.from([bytes.subarray(+first, +last + 1)]), sizeBytes: +last - +first + 1, contentRange: `bytes ${first}-${last}/${info.sizeBytes}` }
  }
  async deleteObject(key: string) {
    this.deleted.push(key)
    if (!this.retainOnDelete) this.objects.delete(key)
  }
}

async function fixture(t: Parameters<Parameters<typeof test>[1]>[0]) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://localhost/invalid')
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/self_storage_test' &&
    !url.searchParams.has('host') && !url.searchParams.has('hostaddr'), 'local isolated TEST_DATABASE_URL required')
  const schema = `chat_media_test_${randomUUID().replaceAll('-', '')}`
  const root = new Pool({ connectionString: url.href, max: 1 })
  await root.query(`CREATE SCHEMA ${schema}`)
  const db = new Pool({ connectionString: url.href, options: `-c search_path=${schema}`, max: 4 })
  const app = Fastify()
  t.after(async () => {
    await app.close()
    await db.end()
    await root.query(`DROP SCHEMA ${schema} CASCADE`)
    await root.end()
  })
  for (const name of ['001_initial', '002_purge_state', '003_accounts_retention', '004_permissions', '100_chat', '101_chat_media', '102_chat_device']) {
    await db.query(await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'))
  }
  const [sender, peer, outsider] = [randomUUID(), randomUUID(), randomUUID()]
  const id = randomUUID()
  const [low, high] = [sender, peer].sort()
  const headers = new Map()
  for (const person of [sender, peer, outsider]) {
    const sid = person.replaceAll('-', '') + 'a'.repeat(11)
    await db.query("INSERT INTO users(id, username, password_hash,role) VALUES($1,$2,'fixture','USER')", [person, person])
    await db.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'csrf',now()+interval '1 day')", [sid, person])
    headers.set(person, { cookie: `storage_session=${sid}`, 'x-csrf-token': 'csrf' })
  }
  await db.query("INSERT INTO chat_conversations(id,user_low,user_high,requested_by,state) VALUES($1,$2,$3,$4,'accepted')", [id, low, high, sender])
  await db.query('INSERT INTO chat_members(conversation_id,user_id) VALUES($1,$2),($1,$3)', [id, sender, peer])
  const chat = new FakeStore()
  const drive = new FakeStore()
  await registerAuth(app, db)
  registerChatMedia(app, db, drive, chat)
  const base = `/api/chat/conversations/${id}`
  const post = (path: string, payload: object, who = sender) => app.inject({ method: 'POST', url: base + path, headers: headers.get(who), payload })
  const abandon = (uploadId: string) => app.inject({ method: 'DELETE', url: base + '/uploads/' + uploadId, headers: headers.get(sender) })
  const media = (message: string, who = peer, options: {method?: 'GET'|'HEAD'; range?: string; query?: string} = {}) => app.inject({
    method: options.method ?? 'GET', url: `${base}/messages/${message}/media${options.query ?? ''}`,
    headers: { ...headers.get(who), ...(options.range !== undefined ? { range: options.range } : {}) },
  })
  const upload = async () => {
    const response = await post('/uploads', { filename: '图.png', mimeType: mime, sizeBytes: bytes.length })
    assert.equal(response.statusCode, 200, response.body)
    return response.json<{uploadId: string; partSize: number}>()
  }
  const complete = (uploadId: string, parts = [{partNumber: 1, eTag: tag}]) => post(`/uploads/${uploadId}/complete`, { parts })
  const claim = async (attachment: string, who = sender) => {
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      const info = await claimChatAttachment(client, id, who, attachment)
      if (!info) { await client.query('ROLLBACK'); return null }
      const msg = randomUUID()
      const receipt = await client.query('INSERT INTO chat_send_receipts(id,conversation_id,sender_id,client_id) VALUES($1,$2,$3,$4) RETURNING seq',
        [msg,id,who,randomUUID()])
      await client.query(`INSERT INTO chat_messages(id,conversation_id,sender_id,kind,attachment_id,name,mime_type,size_bytes,seq)
        VALUES($1,$2,$3,'image',$4,$5,$6,$7,$8)`, [msg,id,who,attachment,info.name,info.mimeType,info.sizeBytes,receipt.rows[0].seq])
      await client.query('COMMIT')
      return msg
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }
  const sendAttachment = async () => {
    const {uploadId} = await upload()
    const done = await complete(uploadId)
    assert.equal(done.statusCode, 200, done.body)
    const attachmentId = done.json().attachmentId as string
    const message = await claim(attachmentId)
    assert.ok(message)
    return {message, attachmentId, uploadId}
  }
  return { app, db, id, sender, peer, outsider, chat, drive, headers, post, abandon, media, upload, complete, claim, sendAttachment }
}

test('upload validates the envelope, owner, part shape/size, reconciles lost completion, and claims once', async t => {
  const f = await fixture(t)
  for (const invalid of [
    { filename: '../foo.png', mimeType: mime, sizeBytes: 10 },
    { filename: 'x.html', mimeType: 'text/html', sizeBytes: 10 },
    { filename: 'mislabeled.svg', mimeType: mime, sizeBytes: 10 },
    { filename: 'x.mp3', mimeType: 'audio/mpeg', sizeBytes: 10 },
    { filename: 'x.png', mimeType: mime, sizeBytes: 512 * 1024 ** 2 + 1 },
  ]) assert.equal((await f.post('/uploads', invalid)).statusCode, 400)
  assert.equal((await f.post('/uploads', { filename: 'x.png', mimeType: mime, sizeBytes: 10 }, f.outsider)).statusCode, 404)
  assert.equal((await f.post('/uploads', { filename: 'x.mkv', mimeType: 'video/x-matroska', sizeBytes: 10 })).statusCode, 200)
  const {uploadId, partSize} = await f.upload()
  assert.ok(partSize >= 5 * 1024 ** 2)
  assert.equal((await f.post(`/uploads/${uploadId}/part`, {partNumber: 1}, f.peer)).statusCode, 404)
  assert.equal((await f.post(`/uploads/${uploadId}/part`, {partNumber: 2})).statusCode, 400)
  assert.deepEqual((await f.post(`/uploads/${uploadId}/part`, {partNumber: 1})).json(), { url: 'https://chat.invalid/upload/1/10' })
  f.chat.sizes = [9]
  assert.equal((await f.complete(uploadId)).statusCode, 409)
  assert.equal(f.chat.completeCalls, 0)
  f.chat.sizes = [10]
  f.chat.lostResponse = true
  const result = await Promise.all([f.complete(uploadId), f.complete(uploadId)])
  assert.deepEqual(result.map(r => r.statusCode), [200, 200], result.map(r => r.body).join())
  assert.equal(f.chat.completeCalls, 1)
  const {attachmentId} = result[0].json()
  assert.equal(result[1].json().attachmentId, attachmentId)
  assert.equal(await f.claim(attachmentId, f.peer), null)
  const msg = await f.claim(attachmentId)
  assert.ok(msg)
  assert.equal(await f.claim(attachmentId), null)
  const info = await f.db.query(`SELECT ca.name,ca.mime_type,ca.size_bytes FROM chat_messages m ${chatAttachmentMetadataSql} WHERE m.id=$1`, [msg])
  assert.deepEqual(info.rows, [{ name: '图.png', mime_type: mime, size_bytes: '10' }])
})

test('completion retries after a failed HEAD and cleanup recovers a multipart create with no returned ID', async t => {
  const f = await fixture(t)
  const {uploadId} = await f.upload()
  f.chat.lostResponse = true
  f.chat.onHead = async () => { throw new Error('HEAD temporarily unavailable') }
  const first = await f.complete(uploadId)
  assert.equal(first.statusCode, 502, first.body)
  f.chat.onHead = undefined
  const replay = await f.complete(uploadId)
  assert.equal(replay.statusCode, 200, replay.body)
  assert.equal(replay.json().attachmentId, uploadId)
  assert.equal(f.chat.completeCalls, 1)

  f.chat.lostCreate = true
  const failed = await f.post('/uploads', { filename: 'new.png', mimeType: mime, sizeBytes: bytes.length })
  assert.equal(failed.statusCode, 502)
  assert.equal(f.chat.pending.size, 1)
  await runChatMediaCleanup(f.db,f.chat)
  assert.equal(f.chat.pending.size, 1, 'grace period for an uncertain provider create')
  await f.db.query("UPDATE chat_attachments SET expires_at=clock_timestamp()-interval '1 second' WHERE state='initializing'")
  await runChatMediaCleanup(f.db,f.chat)
  assert.equal(f.chat.pending.size, 0)
  assert.deepEqual((await f.db.query('SELECT id,state FROM chat_attachments')).rows,[{id:uploadId,state:'completed'}])
})

test('GET/HEAD stream exact ranges without signing URLs or marking read; conceal inaccessible media', async t => {
  const f = await fixture(t)
  const {message} = await f.sendAttachment()
  const full = await f.media(message)
  assert.equal(full.statusCode, 200, full.body)
  assert.equal(full.body, bytes.toString())
  assert.equal(full.headers['content-type'], mime)
  assert.equal(full.headers['content-length'], '10')
  assert.match(String(full.headers['cache-control']), /no-store/)
  assert.equal(full.headers['x-accel-buffering'], 'no')
  assert.equal(full.headers['location'], undefined)
  assert.match(String(full.headers['content-disposition']), /^inline;/)
  assert.equal((await f.media(message, f.peer, {query:'?thumbnail=1'})).statusCode, 404)
  const head = await f.media(message, f.peer, {method:'HEAD', range:'bytes=1-2'})
  assert.equal(head.statusCode, 200)
  assert.equal(head.body, '')
  assert.equal(head.headers['content-length'], '10')
  for (const [range, expected, span] of [['bytes=3-5','345','3-5'],['bytes=-2','89','8-9'],['bytes=8-','89','8-9'],['bytes=9-30','9','9-9']]) {
    const part = await f.media(message, f.peer, {range})
    assert.equal(part.statusCode, 206, part.body)
    assert.equal(part.body, expected)
    assert.equal(part.headers['content-range'], `bytes ${span}/10`)
    assert.equal(part.headers['content-length'], String(expected.length))
  }
  for (const range of ['bytes=10-11', 'bytes=-0', 'bytes=1-0', 'bytes=0-1,2-3']) {
    const response = await f.media(message, f.peer, {range})
    assert.equal(response.statusCode, 416)
    assert.equal(response.headers['content-range'], 'bytes */10')
  }
  const calls = f.chat.reads.length
  assert.equal((await f.media(message, f.outsider)).statusCode, 404)
  assert.equal((await f.media(message + '%0A')).statusCode, 404)
  assert.equal((await f.media(message, 'anonymous')).statusCode, 401)
  await f.db.query("UPDATE users SET status='DISABLED' WHERE id=$1", [f.sender])
  assert.equal((await f.media(message)).statusCode, 404)
  await f.db.query("UPDATE users SET status='ACTIVE' WHERE id=$1", [f.sender])
  await f.db.query("UPDATE chat_conversations SET state='rejected' WHERE id=$1", [f.id])
  assert.equal((await f.media(message)).statusCode, 404)
  await f.db.query("UPDATE chat_conversations SET state='accepted' WHERE id=$1", [f.id])
  await f.db.query('UPDATE chat_members SET cleared_through=1 WHERE user_id=$1', [f.peer])
  assert.equal((await f.media(message)).statusCode, 404)
  assert.equal((await f.db.query('SELECT read_at FROM chat_messages WHERE id=$1', [message])).rows[0].read_at, null)
  await f.db.query("UPDATE chat_messages SET expires_at=clock_timestamp()-interval '1 second',read_at=now(),burn_after_seconds=1 WHERE id=$1", [message])
  assert.equal((await f.media(message, f.sender)).statusCode, 404)
  assert.equal(f.chat.reads.length, calls)
})

test('drive media uses only an active sender-owned file and keeps untrusted content as a download', async t => {
  const f = await fixture(t)
  const [node, msg] = [randomUUID(),randomUUID()]
  const key = 'fixture-drive-only'
  const thumb = 'fixture-drive-thumbnail'
  f.drive.objects.set(key, {sizeBytes: bytes.length, contentType: 'video/x-matroska'})
  await f.db.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','example.mkv','video/x-matroska',10,$3)", [node,f.sender,key])
  const receipt = await f.db.query('INSERT INTO chat_send_receipts(id,conversation_id,sender_id,client_id) VALUES($1,$2,$3,$4) RETURNING seq',
    [msg,f.id,f.sender,randomUUID()])
  await f.db.query(`INSERT INTO chat_messages(id,conversation_id,sender_id,kind,node_id,seq,name,mime_type,size_bytes)
    VALUES($1,$2,$3,'video',$4,$5,'example.mkv','video/x-matroska',10)`, [msg,f.id,f.sender,node,receipt.rows[0].seq])
  const full = await f.media(msg)
  assert.equal(full.statusCode, 200, full.body)
  assert.equal(full.headers['content-type'], 'application/octet-stream')
  assert.match(String(full.headers['content-disposition']), /^attachment;/)
  assert.equal((await f.media(msg, f.peer, {query:'?thumbnail=1'})).statusCode, 404)
  await f.db.query('UPDATE nodes SET thumbnail_key=$2 WHERE id=$1', [node,key])
  assert.equal((await f.media(msg, f.peer, {query:'?thumbnail=1'})).statusCode, 404, 'never return the original at the thumbnail URL')
  await f.db.query('UPDATE nodes SET thumbnail_key=$2 WHERE id=$1', [node,thumb])
  assert.equal((await f.media(msg, f.peer, {query:'?thumbnail=1'})).statusCode, 404, 'linked but missing object')
  f.drive.objects.set(thumb, {sizeBytes: bytes.length, contentType: 'image/jpeg'})
  const thumbnail = await f.media(msg, f.peer, {query:'?thumbnail=1',range:'bytes=1-2'})
  assert.equal(thumbnail.statusCode, 206, thumbnail.body)
  assert.equal(thumbnail.body, '12')
  assert.equal(thumbnail.headers['content-type'], 'image/jpeg')
  assert.equal((await f.media(msg, f.outsider, {query:'?thumbnail=1'})).statusCode, 404)
  assert.equal((await f.db.query('SELECT read_at FROM chat_messages WHERE id=$1', [msg])).rows[0].read_at, null)
  await f.db.query('UPDATE nodes SET archived_at=now() WHERE id=$1', [node])
  assert.equal((await f.media(msg)).statusCode, 404)
  await f.db.query('UPDATE nodes SET archived_at=NULL,deleted_at=now() WHERE id=$1', [node])
  assert.equal((await f.media(msg)).statusCode, 404)
  await f.db.query('UPDATE nodes SET deleted_at=NULL,owner_id=$2 WHERE id=$1', [node,f.peer])
  assert.equal((await f.media(msg)).statusCode, 404)
  await f.db.query('UPDATE nodes SET owner_id=$2 WHERE id=$1', [node,f.sender])
  f.drive.onHead = async () => {
    await f.db.query("INSERT INTO storage_node_rules VALUES($1,'USER',$2,'files.preview','DENY')", [node,f.sender])
  }
  assert.equal((await f.media(msg)).statusCode, 404, 'ACL revoked during upstream HEAD')
  f.drive.onHead = undefined
  const heads = f.drive.heads.length
  assert.equal((await f.media(msg)).statusCode, 404)
  assert.equal(f.drive.heads.length, heads, 'denied ACL must not reach drive storage')
  assert.equal((await f.media(msg, f.peer, {query:'?thumbnail=1'})).statusCode, 404)
  assert.deepEqual(f.drive.reads, [{key, range: undefined}, {key:thumb, range:'bytes=1-2'}])
  assert.equal(f.chat.reads.length, 0)
})

test('cleanup waits for both clears or expiry, survives lost message rows, and retries until absence', async t => {
  const f = await fixture(t)
  const one = await f.sendAttachment()
  await f.db.query('UPDATE chat_members SET cleared_through=1 WHERE user_id=$1', [f.peer])
  await runChatMediaCleanup(f.db, f.chat)
  assert.equal(f.chat.deleted.length, 0)
  await f.db.query('UPDATE chat_members SET cleared_through=1 WHERE user_id=$1', [f.sender])
  f.chat.retainOnDelete = true
  await runChatMediaCleanup(f.db, f.chat)
  assert.equal(f.chat.deleted.length, 1)
  const persisted = await f.db.query('SELECT cleanup_attempts FROM chat_attachments WHERE id=$1', [one.attachmentId])
  assert.equal(persisted.rows[0].cleanup_attempts, 1)
  f.chat.retainOnDelete = false
  await f.db.query("UPDATE chat_attachments SET next_cleanup_at=clock_timestamp() WHERE id=$1", [one.attachmentId])
  const expired = await f.sendAttachment()
  await f.db.query("UPDATE chat_messages SET expires_at=clock_timestamp()-interval '1 second',read_at=now(),burn_after_seconds=1 WHERE id=$1", [expired.message])
  const removed = await f.sendAttachment()
  await f.db.query('DELETE FROM chat_messages WHERE id=$1', [removed.message])
  const {uploadId} = await f.upload()
  assert.equal((await f.abandon(uploadId)).statusCode, 204)
  await Promise.all([runChatMediaCleanup(f.db, f.chat), runChatMediaCleanup(f.db, f.chat)])
  assert.equal((await f.db.query('SELECT count(*)::int AS n FROM chat_attachments')).rows[0].n, 0)
  assert.equal(f.chat.objects.size, 0)
  assert.equal(f.chat.pending.size, 0)
  assert.equal(f.drive.deleted.length, 0)
})

test('the delete adapter is scoped to generated chat keys and a separate bucket and credential pair', async t => {
  const calls: {method?: string; url?: string}[] = []
  const http = createServer((req,res) => { calls.push({method:req.method,url:req.url}); res.writeHead(204).end() })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections(); return new Promise<void>(resolve => http.close(() => resolve())) })
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  const chatConfig = {endpoint:`http://127.0.0.1:${addr.port}`,region:'auto',bucket:'chat-bucket',accessKeyId:'chat-key',secretAccessKey:'chat-secret'}
  const driveConfig = {bucket:'drive-bucket',accessKeyId:'drive-key',secretAccessKey:'drive-secret'}
  assert.throws(() => createChatStore(chatConfig,{ ...driveConfig, bucket: chatConfig.bucket }))
  assert.throws(() => createChatStore(chatConfig,{ ...driveConfig, accessKeyId: chatConfig.accessKeyId }))
  const store = createChatStore(chatConfig,driveConfig)
  await assert.rejects(store.deleteObject('drive/secret'))
  await assert.rejects(store.deleteObject(`chat-media/${randomUUID()}/../../escape`))
  assert.equal(calls.length,0)
  const key = `chat-media/${randomUUID()}`
  await store.deleteObject(key)
  assert.equal(calls.length,1)
  assert.equal(calls[0].method,'DELETE')
  assert.equal(new URL(calls[0].url!,chatConfig.endpoint).pathname,`/chat-bucket/${key}`)
})

test('normal Storage.openRead returns ranged bytes from the private object, without signing a URL', async t => {
  const calls: {method?: string; url?: string; range?: string}[] = []
  const http = createServer((req,res) => {
    calls.push({method:req.method,url:req.url,range:req.headers.range})
    res.writeHead(206,{'Content-Range':'bytes 1-2/10','Content-Length':'2'}).end('12')
  })
  await new Promise<void>(resolve => http.listen(0,'127.0.0.1',resolve))
  t.after(() => { http.closeAllConnections(); return new Promise<void>(resolve => http.close(() => resolve())) })
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  const endpoint = `http://127.0.0.1:${addr.port}`
  const store = new Storage({endpoint,region:'auto',bucket:'drive-bucket',accessKeyId:'drive-key',secretAccessKey:'drive-secret'})
  const result = await store.openRead('private/key','bytes=1-2')
  assert.ok(result)
  assert.equal(result.contentRange,'bytes 1-2/10')
  assert.equal(result.sizeBytes,2)
  let body = ''
  for await (const chunk of result.body) body += chunk
  assert.equal(body,'12')
  assert.equal(calls.length,1)
  assert.equal(calls[0].method,'GET')
  assert.equal(calls[0].range,'bytes=1-2')
  const request = new URL(calls[0].url!,endpoint)
  assert.equal(request.pathname,'/drive-bucket/private/key')
  assert.equal(request.searchParams.has('X-Amz-Signature'),false)
})

test('browser disconnect aborts the upstream stream and does not mark media read', { timeout: 5_000 }, async t => {
  const f = await fixture(t)
  const {message} = await f.sendAttachment()
  const address = await f.app.listen({host:'127.0.0.1',port:0})
  const canceled = new Promise<void>(resolve => {
    f.chat.onRead = async signal => {
      const body = new Readable({read() { if (!this.readableDidRead && this.readableLength === 0) this.push('0') }})
      signal?.addEventListener('abort',() => { body.destroy(); resolve() },{once:true})
      return {body,sizeBytes:10}
    }
  })
  await new Promise<void>((resolve,reject) => {
    const request = get(`${address}/api/chat/conversations/${f.id}/messages/${message}/media`, { headers: f.headers.get(f.peer) }, res => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Unexpected status ${res.statusCode}`)); return }
      res.once('data', () => { res.destroy(); resolve() })
      res.on('error',reject)
    })
    request.on('error',reject)
    request.setTimeout(2_000, () => request.destroy(new Error('test HTTP timeout')))
  })
  await canceled
  assert.equal((await f.db.query('SELECT read_at FROM chat_messages WHERE id=$1',[message])).rows[0].read_at,null)
})

test('opening bytes that no longer match authorization destroys the unread upstream body', async t => {
  const f = await fixture(t)
  const one = await f.sendAttachment()
  const body = Readable.from([bytes])
  f.chat.onRead = async () => {
    await f.db.query('UPDATE chat_members SET cleared_through=1 WHERE user_id=$1',[f.peer])
    return {body,sizeBytes:10}
  }
  const response = await f.media(one.message)
  assert.equal(response.statusCode,404)
  assert.ok(!response.body.includes(bytes.toString()))
  assert.equal(body.destroyed,true)
})

test('a normal storage stream aborts after upstream headers have arrived', {timeout:5_000}, async t => {
  let noteClosed!: () => void
  const closed = new Promise<void>(resolve => { noteClosed = resolve })
  const http = createServer((_req,res) => {
    res.once('close',noteClosed)
    res.writeHead(200,{'Content-Length':'10'}).write('0')
  })
  await new Promise<void>(resolve => http.listen(0,'127.0.0.1',resolve))
  t.after(() => { http.closeAllConnections(); return new Promise<void>(resolve => http.close(() => resolve())) })
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  const store = new Storage({endpoint:`http://127.0.0.1:${addr.port}`,region:'auto',bucket:'drive-bucket',accessKeyId:'drive-key',secretAccessKey:'drive-secret'})
  const controller = new AbortController()
  const result = await store.openRead('private/key',undefined,controller.signal)
  assert.ok(result)
  const streamClosed = new Promise<void>(resolve => result.body.once('close',resolve))
  controller.abort()
  await Promise.all([closed,streamClosed])
  assert.equal(result.body.destroyed,true)
})

test('an in-flight media body is closed when another device clears while bytes are pending', {timeout:6000}, async t => {
  const f=await fixture(t)
  const sent=await f.sendAttachment()
  const stalled=new Readable({read(){}})
  stalled.push(bytes.subarray(0,1))
  f.chat.onRead=async()=>({body:stalled,sizeBytes:bytes.length})
  const address=await f.app.listen({host:'127.0.0.1',port:0})
  const signal=AbortSignal.timeout(4500)
  const response=await fetch(address+'/api/chat/conversations/'+f.id+'/messages/'+sent.message+'/media',
    {headers:f.headers.get(f.peer),signal})
  assert.equal(response.status,200)
  const reader=response.body!.getReader()
  assert.deepEqual(Buffer.from((await reader.read()).value!),bytes.subarray(0,1))
  await f.db.query(`UPDATE chat_members SET cleared_through=(SELECT seq FROM chat_messages WHERE id=$1)
    WHERE conversation_id=$2 AND user_id=$3`,[sent.message,f.id,f.peer])
  await assert.rejects(reader.read(),(error:unknown)=>!signal.aborted && error instanceof Error)
  assert.equal(stalled.destroyed,true)
  assert.equal((await f.media(sent.message)).statusCode,404)
})
