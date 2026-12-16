import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { chatAttachmentMetadataSql, inTransaction } from './ledger'
import { CHAT_MAX_BYTES, CHAT_PART_SIZE, isUuid, type ChatStore, type DriveRead } from './store'

export const INLINE_CHAT_MEDIA = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'image/heic', 'image/heif', 'video/mp4', 'video/webm', 'video/quicktime', 'video/ogg',
])
const VALID_NAME = /^[^/\\\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+$/u
const VALID_ETAG = /^(?:"[!#-~]{1,126}"|[!#-~]{1,126})$/
const MAX_THUMBNAIL_BYTES = 2 * 1024 ** 2
const UPLOAD_TYPES = new Set([
  ...INLINE_CHAT_MEDIA,
  'image/tiff', 'video/mpeg', 'video/3gpp', 'video/x-msvideo', 'video/x-matroska',
])
const MAX_PARTS = CHAT_MAX_BYTES / CHAT_PART_SIZE
const COOLDOWN = "interval '15 minutes'"

const ACTOR_JOINS = `
  JOIN users lo ON lo.id=c.user_low AND lo.status='ACTIVE'
    AND NOT COALESCE((to_jsonb(lo)->>'permission_pending')::boolean,false)
  JOIN users hi ON hi.id=c.user_high AND hi.status='ACTIVE'
    AND NOT COALESCE((to_jsonb(hi)->>'permission_pending')::boolean,false)
  JOIN sessions s ON s.id=$1 AND s.expires_at>clock_timestamp() AND s.user_id IN (c.user_low,c.user_high)
  JOIN chat_members viewer ON viewer.conversation_id=c.id AND viewer.user_id=s.user_id
  JOIN chat_members peer ON peer.conversation_id=c.id
    AND peer.user_id=CASE WHEN s.user_id=c.user_low THEN c.user_high ELSE c.user_low END
`
const CHAT_UPLOAD = '/api/chat/conversations/:id/uploads'
const CHAT_MEDIA = '/api/chat/conversations/:id/messages/:messageId/media'
type ConversationParams = { id: string }
type UploadParams = ConversationParams & { uploadId: string }
type MediaParams = ConversationParams & { messageId: string }
type UploadRow = {
  id: string; object_key: string; mime_type: string; size_bytes: string; state: string;
  r2_upload_id: string | null; available: boolean
}
type MediaRow = { key: string; name: string; mime_type: string | null; size_bytes: string; source: 'chat' | 'drive'; expires_at: Date | null; server_now: Date }

class RouteError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message) }
}
function fail(statusCode: number, message: string): never { throw new RouteError(statusCode, message) }
const missing = () => fail(404, '未找到聊天内容')
const noStore = () => fail(503, '聊天上传暂不可用')
const invalidUpload = () => fail(400, '聊天上传参数无效')
const incomplete = () => fail(409, '聊天上传分片不完整或已变更')
const upstream = () => fail(502, '聊天存储暂不可用，请重试')

function withMediaErrors<T>(handler: (req: FastifyRequest<{Params: T}>, reply: FastifyReply) => Promise<unknown>) {
  return async (req: FastifyRequest<{Params: T}>, reply: FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store')
    try { return await handler(req, reply) }
    catch (error) {
      if (error instanceof RouteError) return reply.code(error.statusCode).send({ error: error.message })
      throw error
    }
  }
}

function identity(req: FastifyRequest, ...ids: string[]): string {
  if (!req.authSessionId || !req.user) return fail(401, '请先登录')
  if (!ids.every(isUuid)) return missing()
  return req.authSessionId
}

async function actor(db: Pool | PoolClient, sid: string, id: string): Promise<string> {
  const rows = await db.query<{user_id: string}>(`
    SELECT s.user_id FROM chat_conversations c ${ACTOR_JOINS}
    WHERE c.id=$2 AND c.state='accepted'`, [sid, id])
  return rows.rows[0]?.user_id ?? missing()
}

async function lockedUpload(client: PoolClient, sid: string, p: UploadParams): Promise<UploadRow> {
  const sender = await actor(client, sid, p.id)
  const result = await client.query<UploadRow>(`
    SELECT id,object_key,mime_type,size_bytes,state,r2_upload_id,expires_at>clock_timestamp() AS available
    FROM chat_attachments WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 FOR UPDATE`, [p.uploadId, p.id, sender])
  const row = result.rows[0] ?? missing()
  // A session or friendship may have changed while this request waited.
  if ((await actor(client, sid, p.id)) !== sender) return missing()
  return row
}

function envelope(body: unknown): {name: string; mime: string; size: number} {
  const input = body as {filename?: unknown; mimeType?: unknown; sizeBytes?: unknown} | null
  const name = typeof input?.filename === 'string' ? input.filename.trim().normalize('NFC') : ''
  const mime = typeof input?.mimeType === 'string' ? input.mimeType.trim().toLowerCase() : ''
  const size = input?.sizeBytes
  if (!VALID_NAME.test(name) || name === '.' || name === '..' || /\.svgz?$/i.test(name) || Buffer.byteLength(name) > 255 ||
      !UPLOAD_TYPES.has(mime) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > CHAT_MAX_BYTES) {
    return invalidUpload()
  }
  return {name, mime, size}
}

function completionParts(body: unknown) {
  const parts = (body as { parts?: unknown } | null)?.parts
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS) return invalidUpload()
  const normalized = parts.map((value: unknown) => {
    if (!value || typeof value !== 'object') return invalidUpload()
    const {partNumber, eTag} = value as {partNumber?: unknown; eTag?: unknown}
    if (typeof partNumber !== 'number' || !Number.isInteger(partNumber) || partNumber < 1 ||
        partNumber > MAX_PARTS || typeof eTag !== 'string' || eTag.trim() !== eTag || !VALID_ETAG.test(eTag)) return invalidUpload()
    return { partNumber, eTag }
  }).sort((a,b) => a.partNumber-b.partNumber)
  if (normalized.some((part,i) => part.partNumber !== i+1)) return invalidUpload()
  return normalized
}

const canonicalTag = (value: string) => value.replace(/^"|"$/g, '')
function partLength(size: number, n: number): number {
  return Math.min(CHAT_PART_SIZE, size - (n-1) * CHAT_PART_SIZE)
}

function registerUploadRoutes(app: FastifyInstance, db: Pool, store: ChatStore | null): void {
  app.post<{Params: ConversationParams}>(CHAT_UPLOAD, withMediaErrors(async req => {
    const sid = identity(req, req.params.id)
    const id = req.params.id
    const sender = await actor(db, sid, id)
    if (!store) return noStore()
    const {name,mime,size} = envelope(req.body)
    const uploadId = randomUUID()
    // Persist the server-generated key before the provider call. Cleanup can
    // recover a crashed or ambiguous create without a known multipart ID.
    await db.query(`INSERT INTO chat_attachments(id,conversation_id,sender_id,name,mime_type,size_bytes,state,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'initializing',clock_timestamp()+${COOLDOWN})`, [uploadId,id,sender,name,mime,size])
    await inTransaction(db, async client => {
      const row = await lockedUpload(client, sid, {id,uploadId})
      if (row.state !== 'initializing' || !row.available) return missing()
      const providerId = await store.createMultipart(row.object_key, mime).catch(upstream)
      await client.query(`UPDATE chat_attachments SET state='uploading',r2_upload_id=$2,
        expires_at=clock_timestamp()+interval '24 hours' WHERE id=$1`, [uploadId,providerId])
    })
    return {uploadId, partSize: CHAT_PART_SIZE}
  }))

  app.post<{Params: UploadParams}>(`${CHAT_UPLOAD}/:uploadId/part`, withMediaErrors(async req => {
    const sid = identity(req, req.params.id, req.params.uploadId)
    if (!store) return noStore()
    const n = (req.body as {partNumber?: unknown} | null)?.partNumber
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return invalidUpload()
    return await inTransaction(db, async client => {
      const row = await lockedUpload(client, sid, req.params)
      if (row.state !== 'uploading' || !row.available || !row.r2_upload_id) return missing()
      const size = partLength(Number(row.size_bytes), n)
      if (size <= 0) return invalidUpload()
      const url = await store.presignPart(row.object_key,row.r2_upload_id,n,size).catch(upstream)
      // A signed PUT can outlive abandonment. Delay physical cleanup until
      // the 10-minute signature lifetime plus an in-flight request margin.
      await client.query(`UPDATE chat_attachments SET next_cleanup_at=clock_timestamp()+${COOLDOWN} WHERE id=$1`, [row.id])
      return {url}
    })
  }))

  app.post<{Params: UploadParams}>(`${CHAT_UPLOAD}/:uploadId/complete`, withMediaErrors(async req => {
    const sid = identity(req, req.params.id, req.params.uploadId)
    if (!store) return noStore()
    const parts = completionParts(req.body)
    // Commit a cooldown before any possible Complete call. If the provider
    // finishes after a lost response or process death, a concurrent explicit
    // abandon will not release the cleanup work during that ambiguous window.
    const init = await inTransaction(db, async client => {
      const row = await lockedUpload(client, sid, req.params)
      if (row.state === 'claimed' || (row.state === 'completed' && row.available)) return row.id
      if (row.state !== 'uploading' || !row.available) return missing()
      if (parts.length !== Math.ceil(Number(row.size_bytes) / CHAT_PART_SIZE)) return incomplete()
      await client.query(`UPDATE chat_attachments SET next_cleanup_at=clock_timestamp()+${COOLDOWN} WHERE id=$1`, [row.id])
      return null
    })
    if (init) return {attachmentId: init}
    return await inTransaction(db, async client => {
      const row = await lockedUpload(client, sid, req.params)
      if (row.state === 'claimed' || (row.state === 'completed' && row.available)) return {attachmentId: row.id}
      if (row.state !== 'uploading' || !row.r2_upload_id || !row.available) return missing()
      const size = Number(row.size_bytes)
      const key = row.object_key
      const id = row.r2_upload_id
      const actual = await store.listParts(key, id).catch(error => {
        if ((error as { name?: string }).name === 'NoSuchUpload') return null
        return upstream()
      })
      let uncertain = false
      if (actual) {
        const listed = new Map(actual.map(part => [part.partNumber,part]))
        const ordered = parts.map((part) => {
          const saved = listed.get(part.partNumber)
          if (!saved || canonicalTag(saved.eTag) !== canonicalTag(part.eTag) ||
              saved.sizeBytes !== partLength(size,part.partNumber)) return incomplete()
          return {partNumber: part.partNumber, eTag: saved.eTag}
        })
        if (actual.length !== parts.length || listed.size !== parts.length) return incomplete()
        try { await store.completeMultipart(key, id, ordered) } catch { uncertain = true }
      }
      const head = await store.head(key).catch(upstream)
      if (!head) return uncertain || actual ? upstream() : incomplete()
      if (head.sizeBytes !== size || head.contentType.toLowerCase() !== row.mime_type) return incomplete()
      await client.query(`UPDATE chat_attachments SET state='completed',r2_upload_id=NULL,
        expires_at=clock_timestamp()+interval '24 hours',next_cleanup_at=clock_timestamp() WHERE id=$1`, [row.id])
      return {attachmentId: row.id}
    })
  }))

  app.delete<{Params: UploadParams}>(`${CHAT_UPLOAD}/:uploadId`, withMediaErrors(async (req,reply) => {
    const sid = identity(req, req.params.id, req.params.uploadId)
    if (!store) return noStore()
    await inTransaction(db, async client => {
      const row = await lockedUpload(client, sid, req.params)
      if (row.state === 'claimed') return missing()
      if (row.state !== 'abandoned') await client.query(`UPDATE chat_attachments SET state='abandoned',
        next_cleanup_at=CASE WHEN state='initializing' THEN GREATEST(expires_at,next_cleanup_at)
          ELSE next_cleanup_at END WHERE id=$1`, [row.id])
    })
    return reply.code(204).send()
  }))
}

const MEDIA_SQL = `
  SELECT CASE WHEN m.attachment_id IS NOT NULL THEN 'chat' ELSE 'drive' END AS source,
    media.key,m.expires_at,clock_timestamp() AS server_now,COALESCE(ca.name,m.name) AS name,
    COALESCE(ca.mime_type,n.mime_type) AS mime_type,COALESCE(ca.size_bytes,n.size_bytes) AS size_bytes
  FROM chat_conversations c ${ACTOR_JOINS}
  JOIN chat_messages m ON m.conversation_id=c.id AND m.id=$3 AND m.sender_id IN (c.user_low,c.user_high)
  ${chatAttachmentMetadataSql}
  LEFT JOIN nodes n ON n.id=m.node_id AND n.owner_id=m.sender_id AND n.kind='file'
    AND n.deleted_at IS NULL AND n.archived_at IS NULL AND m.attachment_id IS NULL
    AND n.object_key IS NOT NULL AND n.mime_type=m.mime_type AND n.size_bytes=m.size_bytes
    AND ((n.mime_type LIKE 'image/%' AND n.mime_type<>'image/svg+xml') OR n.mime_type LIKE 'video/%')
    AND chat_can_share_node(m.sender_id,m.node_id)
  CROSS JOIN LATERAL (SELECT CASE WHEN $4::boolean THEN NULLIF(n.thumbnail_key,n.object_key)
    ELSE COALESCE(ca.object_key,n.object_key) END AS key) media
  WHERE c.id=$2 AND c.state='accepted' AND m.seq>viewer.cleared_through
    AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
    AND media.key IS NOT NULL AND media.key<>''
`

function parseRange(raw: string, size: number) {
  if (size === 0 || raw.length > 128) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim())
  if (!match || (!match[1] && !match[2])) return null
  const total = BigInt(size)
  let start: bigint
  let end: bigint
  if (match[1]) {
    start = BigInt(match[1])
    end = match[2] ? BigInt(match[2]) : total-1n
    if (start >= total || end < start) return null
    if (end >= total) end = total-1n
  } else {
    const suffix = BigInt(match[2])
    if (suffix === 0n) return null
    start = suffix >= total ? 0n : total-suffix
    end = total-1n
  }
  return {request: `bytes=${start}-${end}`, contentRange: `bytes ${start}-${end}/${size}`, sizeBytes: Number(end-start+1n)}
}

function disposition(name: string, inline: boolean): string {
  const encoded = encodeURIComponent(Buffer.from(name).toString()).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${inline ? 'inline' : 'attachment'}; filename="media"; filename*=UTF-8''${encoded}`
}

export function registerChatMedia(app: FastifyInstance, db: Pool, driveRead: DriveRead, chatStore: ChatStore | null): void {
  registerUploadRoutes(app, db, chatStore)
  app.route<{Params: MediaParams}>({
    method: ['GET','HEAD'],
    url: CHAT_MEDIA,
    exposeHeadRoute: false,
    // Run after the global onSend hooks: even mislabeled bytes are isolated
    // if navigated to directly, and unrecognized types are downloads only.
    onSend: async (_req,reply,payload) => {
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'")
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Cross-Origin-Resource-Policy', 'same-origin')
      reply.header('Referrer-Policy', 'no-referrer')
      return payload
    },
    handler: withMediaErrors(async (req, reply) => {
      const {id,messageId} = req.params
      const sid = identity(req,id,messageId)
      const thumb = new URL(req.url,'http://local').searchParams.getAll('thumbnail')
      if (thumb.length && (thumb.length !== 1 || thumb[0] !== '1')) return missing()
      const isThumbnail = thumb.length === 1
      const source = async () => (await db.query<MediaRow>(MEDIA_SQL,[sid,id,messageId,isThumbnail])).rows[0] ?? missing()
      const row = await source()
      const reader = (row.source === 'chat' ? chatStore : driveRead) ?? missing()
      const recheck = async () => {
        const latest = await source()
        if (latest.key !== row.key || latest.source !== row.source || latest.name !== row.name ||
            latest.mime_type !== row.mime_type || latest.size_bytes !== row.size_bytes) return missing()
        return latest
      }

      const controller = new AbortController()
      let permissionTimer: NodeJS.Timeout | undefined, expiryTimer: NodeJS.Timeout | undefined
      const close = () => controller.abort()
      req.raw.once('aborted',close)
      reply.raw.once('close',close)
      const detach = () => {
        clearTimeout(permissionTimer); clearTimeout(expiryTimer)
        req.raw.removeListener('aborted',close)
        reply.raw.removeListener('close',close)
      }
      reply.raw.once('finish',detach)
      reply.raw.once('close',detach)
      if (req.raw.aborted || reply.raw.destroyed) close()
      const signal = controller.signal
      try {
        if (signal.aborted) return reply
        const head = await reader.head(row.key,signal)
        if (!head || !Number.isSafeInteger(head.sizeBytes) || head.sizeBytes < 1) return missing()
        const size = head.sizeBytes
        if (isThumbnail ? head.contentType !== 'image/jpeg' || size > MAX_THUMBNAIL_BYTES : size !== Number(row.size_bytes)) return missing()
        await recheck()
        if (signal.aborted) return reply
        // No validators are exposed for chat media. A client presenting
        // If-Range must receive a complete representation, not a partial.
        const requested = req.method === 'GET' && req.headers['if-range'] === undefined ? req.headers.range : undefined
        const range = requested === undefined ? null : parseRange(requested,size)
        reply.header('Accept-Ranges','bytes')
        if (requested !== undefined && !range) {
          return reply.header('Content-Range',`bytes */${size}`).code(416).send()
        }
        const mime = isThumbnail ? 'image/jpeg' : row.mime_type?.toLowerCase() ?? ''
        const inline = INLINE_CHAT_MEDIA.has(mime)
        function sendHeaders() {
          reply.type(inline ? mime : 'application/octet-stream')
          reply.header('X-Accel-Buffering','no')
          reply.header('Content-Disposition',disposition(isThumbnail ? 'thumbnail.jpg' : row.name,inline))
          reply.header('Content-Length',String(range?.sizeBytes ?? size))
          if (range) reply.header('Content-Range',range.contentRange).code(206)
        }
        if (req.method === 'HEAD') {
          sendHeaders()
          return reply.send()
        }
        const data = await reader.openRead(row.key,range?.request,signal)
        if (!data) return missing()
        let sent = false
        try {
          if (signal.aborted) return reply
          if (data.sizeBytes !== (range?.sizeBytes ?? size) || data.contentRange !== range?.contentRange) return upstream()
          const latest = await recheck()
          if (signal.aborted) return reply
          if (data.body.destroyed) return upstream()
          const revoke = () => {
            close()
            data.body.destroy()
            if (!reply.raw.destroyed) reply.raw.destroy()
          }
          const watchAccess = (current: MediaRow) => {
            clearTimeout(expiryTimer)
            if (signal.aborted || reply.raw.writableFinished || data.body.destroyed) return
            if (current.expires_at) {
              const remaining = current.expires_at.getTime() - current.server_now.getTime()
              if (remaining <= 0) { revoke(); return }
              if (remaining <= 2_147_483_647) {
                expiryTimer = setTimeout(revoke,remaining)
                expiryTimer.unref()
              }
            }
            permissionTimer = setTimeout(() => { void recheck().then(watchAccess,revoke) },1000)
            permissionTimer.unref()
          }
          sendHeaders()
          watchAccess(latest)
          sent = true
          return reply.send(data.body)
        } finally {
          if (!sent) data.body.destroy()
        }
      } catch (error) {
        if (signal.aborted) return reply
        throw error
      }
    }),
  })
}
