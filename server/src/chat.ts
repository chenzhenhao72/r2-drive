import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { requireUser } from './auth'
import { INLINE_CHAT_MEDIA } from './chat-media/routes'
import { CHAT_MAX_BYTES } from './chat-media/store'

type Options = {
  enabled: boolean
  uploadsEnabled: boolean
  claimAttachment?: (client: PoolClient, conversationId: string, senderId: string, attachmentId: string) => Promise<{name:string; mimeType:string; sizeBytes:number} | null>
}
const prefix = '/api/chat'
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const seqPattern = /^(?:0|[1-9]\d{0,18})$/
const maxSeq = 9223372036854775807n
const pageSize = 50
const v2Users = () => (process.env.CHAT_V2_USERS ?? '').split(',').map(name=>name.trim()).filter(Boolean)
const v2Global = () => process.env.CHAT_V2_ENABLED === 'true'
const displaySearchName = (name:string) => name.replace(/^((?:\+?86)?1\d{2})\d{4}(\d{4})$/, '$1****$2')
export function chatV2For(username: string): boolean {
  return v2Global() || v2Users().includes(username)
}
class ChatError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const missing = () => new ChatError(404, '好友会话不存在或不可用')
const invalid = (message = '聊天请求无效') => new ChatError(400, message)
function uuid(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 36 || !idPattern.test(value)) throw invalid()
  return value.toLowerCase()
}
function cursor(value: unknown): string {
  if (typeof value !== 'string' || !seqPattern.test(value) || BigInt(value) > maxSeq) throw invalid()
  return value
}
function retention(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 31536000) throw invalid('请选择 1 秒到 365 天，或不自动焚毁')
  return value
}
function payload(req: FastifyRequest): Record<string, unknown> {
  if (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)) return {}
  return req.body as Record<string, unknown>
}
type Actor = { id: string; session: string; v2: boolean }
function requireV2(actor: Actor) {
  if (!actor.v2) throw new ChatError(404, '聊天新版功能暂未启用')
}
// This is the hex root of the ordered binary SHA-256 chunk hashes (256 KiB).
// Devices compute and verify it. The API neither receives nor hashes file bytes.
function deviceEnvelope(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const d=value as Record<string,unknown>
  const name=typeof d.name==='string' ? d.name.trim().normalize('NFC') : ''
  const mimeType=typeof d.mimeType==='string' ? d.mimeType.trim().toLowerCase() : ''
  if (Object.keys(d).some(k=>!['name','mimeType','sizeBytes','digest','receiptCommitment'].includes(k)) ||
      !name || /[/\\\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name) || Buffer.byteLength(name)>255 ||
      name==='.' || name==='..' || /\.svgz?$/i.test(name) || !INLINE_CHAT_MEDIA.has(mimeType) ||
      typeof d.sizeBytes!=='number' || !Number.isSafeInteger(d.sizeBytes) || d.sizeBytes<1 || d.sizeBytes>CHAT_MAX_BYTES ||
      typeof d.receiptCommitment!=='string' || !/^[0-9a-f]{64}$/.test(d.receiptCommitment) ||
      typeof d.digest!=='string' || d.digest.length!==64 || !/^[a-f0-9]+$/i.test(d.digest)) throw invalid('设备媒体信息无效')
  return {name,mimeType,sizeBytes:d.sizeBytes,digest:d.digest.toLowerCase(),receiptCommitment:d.receiptCommitment}
}
// Separate actor quotas: searching should not consume friend-request attempts.
function rateLimit(max: number, windowMs: number, message: string) {
  const entries=new Map<string,{count:number; until:number}>()
  let sweepAt=0
  return (id:string) => {
    const now=Date.now()
    if (now>=sweepAt) {
      for (const [key,value] of entries) if (value.until<=now) entries.delete(key)
      sweepAt=now+60_000
    }
    let value=entries.get(id)
    if (!value || value.until<=now) {
      if (!value && entries.size>=10_000) throw new ChatError(429,message)
      entries.set(id,value={count:0,until:now+windowMs})
    }
    if (++value.count>max) throw new ChatError(429,message)
  }
}
type Handler = (req: FastifyRequest, reply: FastifyReply, actor: Actor) => Promise<unknown>
type Conversation = { id: string; user_low: string; user_high: string; requested_by: string; state: string }
async function inTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}
async function lockActors(client: PoolClient, actor: Actor, peer: string) {
  const users = await client.query<{id:string;username:string}>("SELECT id,username FROM users WHERE id=ANY($1::uuid[]) AND status='ACTIVE' AND NOT permission_pending ORDER BY id FOR SHARE", [[actor.id,peer]])
  if (users.rowCount !== 2) throw missing()
  const session = await client.query('SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp() FOR SHARE',[actor.session,actor.id])
  if (!session.rowCount) throw new ChatError(401,'请先登录')
  return users.rows.find(user=>user.id===peer)!.username
}
async function lockConversation(client: PoolClient, actor: Actor, id: string, state: 'accepted'|'pending') {
  const params = [id,actor.id,state]
  const from = 'FROM chat_conversations WHERE id=$1 AND $2::uuid IN (user_low,user_high) AND state=$3'
  const initial = (await client.query<Conversation>('SELECT * '+from, params)).rows[0]
  if (!initial) throw missing()
  const peerUsername = await lockActors(client,actor,initial.user_low===actor.id?initial.user_high:initial.user_low)
  const locked = (await client.query<Conversation>('SELECT * '+from+' FOR UPDATE',params)).rows[0]
  if (!locked) throw missing()
  if (state==='accepted' && (await client.query(
    'SELECT 1 FROM chat_members WHERE conversation_id=$1 AND user_id IN ($2,$3) FOR SHARE',
    [id,locked.user_low,locked.user_high])).rowCount!==2) throw missing()
  return {...locked,peerUsername}
}
async function touch(client: PoolClient, id: string) {
  await client.query("UPDATE chat_conversations SET updated_at=clock_timestamp(),revision=nextval('chat_activity_seq') WHERE id=$1",[id])
}
const activeParticipants = `
  FROM chat_conversations c
  JOIN users u ON u.id=CASE WHEN c.user_low=$1 THEN c.user_high ELSE c.user_low END AND u.status='ACTIVE' AND NOT u.permission_pending
  JOIN users me ON me.id=$1 AND me.status='ACTIVE' AND NOT me.permission_pending
  JOIN sessions s ON s.id=$2 AND s.user_id=me.id AND s.expires_at>clock_timestamp()
  `
const participantFilter = '$1::uuid IN(c.user_low,c.user_high)'
const activeConversations = activeParticipants+' WHERE '+participantFilter
const messageVisibility = '(m.expires_at IS NULL OR m.expires_at>statement_timestamp()) AND m.seq>membership.cleared_through'
type MessageRow = {
  id:string; seq:string; sender_id:string; kind:string; text_content:string|null
  name:string|null; mime_type:string|null; size_bytes:string|null
  device_digest:string|null; delivered_at:Date|null; seen_at:Date|null; has_thumbnail:boolean; created_at:Date; read_at:Date|null; expires_at:Date|null; burn_after_seconds:number|null
}
function wireMessage(row: MessageRow, id: string) {
  const url = prefix+'/conversations/'+id+'/messages/'+row.id+'/media'
  return {id:row.id,seq:row.seq,senderId:row.sender_id,kind:row.kind,text:row.text_content,createdAt:row.created_at,
    seenAt:row.seen_at ?? row.read_at,readAt:row.read_at,expiresAt:row.expires_at,burnAfterSeconds:row.burn_after_seconds,
    media: row.name ? {name:row.name,mimeType:row.mime_type,sizeBytes:Number(row.size_bytes),url:row.device_digest?'':url,
      ...(row.device_digest ? {deviceDigest:row.device_digest,deliveredAt:row.delivered_at} : {}),
      ...(row.has_thumbnail ? {thumbnailUrl:url+'?thumbnail=1'} : {})} : null}
}
export async function purgeChatMessages(db: Pool): Promise<number> {
  const removed = await db.query<{conversation_id:string}>(`
    WITH batch AS (
      SELECT m.id FROM chat_messages m
      JOIN chat_conversations c ON c.id=m.conversation_id
      JOIN chat_members a ON a.conversation_id=c.id AND a.user_id=c.user_low
      JOIN chat_members b ON b.conversation_id=c.id AND b.user_id=c.user_high
      WHERE m.expires_at<=statement_timestamp() OR m.seq<=LEAST(a.cleared_through,b.cleared_through)
      LIMIT 200 FOR UPDATE OF m SKIP LOCKED
    )
    DELETE FROM chat_messages m USING batch WHERE m.id=batch.id RETURNING m.conversation_id`)
  if (removed.rows.length) await db.query("UPDATE chat_conversations SET revision=nextval('chat_activity_seq') WHERE id=ANY($1::uuid[])",[
    [...new Set(removed.rows.map(row=>row.conversation_id))],
  ])
  return removed.rowCount ?? 0
}
export function startChatMessageCleanup(app: FastifyInstance, db: Pool) {
  let job: Promise<unknown> | undefined
  const timer = setInterval(() => {
    if (!job) job = purgeChatMessages(db).catch(() => console.warn('聊天记录清理暂未完成，将重试')).finally(() => { job = undefined })
  }, 5000)
  timer.unref()
  app.addHook('onClose', async () => { clearInterval(timer); await job })
}

export async function registerChat(app: FastifyInstance, db: Pool, opts: Options) {
  // Auth/CSRF runs first. Match the registered route, not the raw URL: query
  // strings and escaped parameters must not bypass the legacy upload gate.
  app.addHook('onRequest',async (req,reply)=>{
    if (req.method==='POST' && req.routeOptions.url?.startsWith(prefix+'/conversations/:id/uploads') &&
        req.user && chatV2For(req.user.username)) {
      return reply.code(404).send({error:'新版聊天不使用云端直传'})
    }
  })
  const wrap = (handler: Handler, allowDisabled = false) => async (req: FastifyRequest, reply: FastifyReply) => {
    const me = requireUser(req,reply)
    if (!me || !req.authSessionId) return
    if (!opts.enabled && !allowDisabled) return reply.code(404).send({error:'聊天功能暂未启用'})
    try { return await handler(req,reply,{id:me.id,session:req.authSessionId,v2:chatV2For(me.username)}) }
    catch (error) {
      if (error instanceof ChatError) return reply.code(error.status).send({error:error.message})
      const code = (error as {code?:string}).code
      if (code === '40P01' || code === '55P03') return reply.code(409).send({error:'操作进行中，请稍后重试'})
      throw error
    }
  }
  app.get(prefix+'/friends', wrap(async (_req,_reply,actor) => {
    const v2Enabled=opts.enabled && actor.v2
    const visible=`FROM chat_messages m WHERE m.conversation_id=c.id AND ${messageVisibility}
      AND (m.device_digest IS NULL OR m.delivered_at IS NOT NULL OR m.sender_id=$1)`
    const result = opts.enabled ? await db.query<{
      conversation_id:string; id:string; username:string; state:string; requested_by:string
      unread:number; preview:string; last_at:Date|null
    }>(`SELECT c.id AS conversation_id,u.id,u.username,c.state,c.requested_by,
      ${v2Enabled ? `latest.created_at AS last_at,COALESCE(latest.preview,'') AS preview,
        (SELECT count(*)::int ${visible} AND m.sender_id=u.id AND m.badge_eligible
          AND m.read_at IS NULL AND m.seen_at IS NULL) AS unread` : "NULL::timestamptz AS last_at,'' AS preview,0 AS unread"}
      ${activeParticipants}
      LEFT JOIN chat_members membership ON membership.conversation_id=c.id AND membership.user_id=$1
      ${v2Enabled ? `LEFT JOIN LATERAL (SELECT m.created_at,CASE m.kind WHEN 'text' THEN left(m.text_content,120)
        WHEN 'image' THEN '[图片]' ELSE '[视频]' END AS preview ${visible} ORDER BY m.seq DESC LIMIT 1) latest ON true` : ''}
      WHERE ${participantFilter} AND (c.state='pending' OR (c.state='accepted' AND membership.user_id IS NOT NULL))
      ORDER BY last_at DESC NULLS LAST,c.updated_at DESC,c.id DESC`,[actor.id,actor.session]) : {rows:[]}
    const friends: {id:string; username:string; conversationId:string; unreadCount:number; preview:string; lastMessageAt:Date|null}[] = []
    const incoming: {id:string; username:string}[] = [], outgoing: typeof incoming = []
    for (const row of result.rows) {
      if (row.state === 'accepted') friends.push({id:row.id,username:row.username,conversationId:row.conversation_id,
        unreadCount:row.unread,preview:row.preview,lastMessageAt:row.last_at})
      else (row.requested_by === actor.id ? outgoing : incoming).push({id:row.conversation_id,username:v2Enabled?displaySearchName(row.username):row.username})
    }
    return {enabled:opts.enabled,v2Enabled,uploadsEnabled:opts.enabled && !v2Enabled && opts.uploadsEnabled,friends,incoming,outgoing}
  },true))

  const checkSearch=rateLimit(30,60_000,'搜索过于频繁，请稍后再试')
  app.get(prefix+'/search',wrap(async (req,_reply,actor)=>{
    requireV2(actor)
    checkSearch(actor.id)
    const input=(req.query as {q?:unknown}).q
    if (typeof input!=='string' || input.length>255 || Array.from(input.trim()).length<2 || input.includes('\x00')) throw invalid('请输入至少两个字符的用户名')
    const result=await db.query(`SELECT u.id,u.username,
      CASE WHEN c.state='accepted' THEN 'accepted' WHEN c.state='pending' THEN
        CASE WHEN c.requested_by=$1 THEN 'outgoing' ELSE 'incoming' END ELSE 'none' END AS status
      FROM users u JOIN sessions s ON s.id=$2 AND s.user_id=$1 AND s.expires_at>statement_timestamp()
      JOIN users me ON me.id=s.user_id AND me.status='ACTIVE' AND NOT me.permission_pending
      LEFT JOIN chat_conversations c ON c.user_low=LEAST(u.id,me.id) AND c.user_high=GREATEST(u.id,me.id)
      WHERE u.id<>me.id AND u.status='ACTIVE' AND NOT u.permission_pending AND strpos(lower(u.username),lower($3))>0
      ORDER BY lower(u.username),u.id LIMIT 10`,[actor.id,actor.session,input.trim()])
    return {items:result.rows.map(r=>({...r,username:displaySearchName(r.username)}))}
  }))

  const checkRequest=rateLimit(20,60*60_000,'发送申请过于频繁，请稍后再试')
  app.post(prefix+'/requests', wrap(async (req,_reply,actor) => {
    const data=payload(req), byId=Object.hasOwn(data,'userId')
    if (byId) requireV2(actor)
    checkRequest(actor.id)
    const username=typeof data.username==='string' ? data.username.trim() : ''
    const userId=byId ? uuid(data.userId) : null
    if (byId ? Object.hasOwn(data,'username') : !username || username.length>255 || username.includes('\x00')) throw invalid('请输入完整用户名')
    if (userId===actor.id || username===req.user!.username) throw invalid('不能添加自己')
    return inTx(db,async client => {
      const peer=(await client.query<{id:string}>(`SELECT id FROM users WHERE ${byId?'id':'username'}=$1 AND status='ACTIVE' AND NOT permission_pending`,[userId ?? username])).rows[0]
      if (!peer || peer.id===actor.id) throw new ChatError(404,'该用户名不可添加')
      await lockActors(client,actor,peer.id)
      const [low,high]=[actor.id,peer.id].sort()
      const row = (await client.query<{id:string}>(`
        INSERT INTO chat_conversations(id,user_low,user_high,requested_by,state) VALUES($1,$2,$3,$4,'pending')
        ON CONFLICT(user_low,user_high) DO UPDATE
          SET state='pending',requested_by=EXCLUDED.requested_by,updated_at=clock_timestamp(),revision=nextval('chat_activity_seq')
          WHERE chat_conversations.state='rejected' AND chat_conversations.updated_at<clock_timestamp()-interval '1 day'
        RETURNING id`,[randomUUID(),low,high,actor.id])).rows[0]
      if (!row) throw new ChatError(409,'已是好友、已有申请，或请明天再试')
      return {id:row.id}
    })
  }))

  app.post(prefix+'/requests/:id/respond', wrap(async (req,_reply,actor) => {
    const id = uuid((req.params as {id:string}).id)
    const accept = payload(req).accept
    if (typeof accept !== 'boolean') throw invalid()
    await inTx(db,async client => {
      const row = await lockConversation(client,actor,id,'pending')
      if (row.requested_by===actor.id) throw missing()
      await client.query("UPDATE chat_conversations SET state=$2,updated_at=clock_timestamp(),revision=nextval('chat_activity_seq') WHERE id=$1",[id,accept?'accepted':'rejected'])
      if (accept) await client.query('INSERT INTO chat_members(conversation_id,user_id) VALUES($1,$2),($1,$3)',[id,row.user_low,row.user_high])
    })
    return {ok:true}
  }))

  app.get(prefix+'/conversations/:id/messages',wrap(async (req,_reply,actor) => {
    const id = uuid((req.params as {id:string}).id)
    const {before,after} = req.query as {before?:string;after?:string}
    if (before!==undefined && after!==undefined) throw invalid()
    const edge = before!==undefined ? cursor(before) : after!==undefined ? cursor(after) : null
    return inTx(db,async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const session = (await client.query<{retention_seconds:number|null; cleared_through:string; server_time:Date; revision:string}>(`
        SELECT membership.retention_seconds,membership.cleared_through,c.revision,statement_timestamp() AS server_time
        FROM chat_conversations c
        JOIN chat_members membership ON membership.conversation_id=c.id AND membership.user_id=$1
        JOIN users me ON me.id=$1 AND me.status='ACTIVE' AND NOT me.permission_pending
        JOIN users peer ON peer.id=CASE WHEN c.user_low=$1 THEN c.user_high ELSE c.user_low END AND peer.status='ACTIVE' AND NOT peer.permission_pending
        JOIN sessions s ON s.id=$2 AND s.user_id=me.id AND s.expires_at>statement_timestamp()
        WHERE c.id=$3 AND c.state='accepted'`,[actor.id,actor.session,id])).rows[0]
      if (!session) throw missing()
      const rows=(await client.query<MessageRow>(`
        SELECT m.id,m.seq,m.sender_id,m.kind,m.text_content,m.name,m.mime_type,m.size_bytes,
          m.created_at,m.seen_at,m.read_at,m.expires_at,m.burn_after_seconds,m.device_digest,m.delivered_at,
          EXISTS(SELECT 1 FROM nodes n WHERE n.id=m.node_id AND n.thumbnail_key IS NOT NULL
          AND n.thumbnail_key<>n.object_key AND n.deleted_at IS NULL AND n.archived_at IS NULL) AS has_thumbnail
        FROM chat_messages m
        JOIN chat_members membership ON membership.conversation_id=m.conversation_id AND membership.user_id=$1
        WHERE m.conversation_id=$2 AND ${messageVisibility}
          AND ($3::bigint IS NULL OR m.seq ${after!==undefined ? '>' : '<'} $3::bigint)
        ORDER BY m.seq ${after!==undefined?'ASC':'DESC'} LIMIT ${pageSize+1}`,[actor.id,id,edge])).rows
      const page=rows.slice(0,pageSize)
      if (after===undefined) page.reverse()
      return {messages:page.map(row=>wireMessage(row,id)),hasMore:rows.length>pageSize,
        retentionSeconds:session.retention_seconds,clearedThrough:session.cleared_through,serverTime:session.server_time,revision:session.revision}
    })
  }))

  app.post(prefix+'/conversations/:id/messages',wrap(async (req,_reply,actor) => {
    const id = uuid((req.params as {id:string}).id)
    const data = payload(req)
    const clientId = uuid(data.clientId)
    const selection = ['text','nodeId','attachmentId','device'].filter(key=>Object.hasOwn(data,key))
    if (selection.length!==1) throw invalid()
    const text = typeof data.text==='string' ? data.text.trim() : null
    if (selection[0]==='text' && (!text || Array.from(text).length>5000 || text.includes('\x00'))) throw invalid('请输入 1 到 5000 个字符')
    const nodeId = selection[0]==='nodeId' ? uuid(data.nodeId) : null
    const attachmentId = selection[0]==='attachmentId' ? uuid(data.attachmentId) : null
    if (actor.v2 && attachmentId) throw new ChatError(404,'新版聊天不使用云端直传')
    let device: ReturnType<typeof deviceEnvelope> | null=null
    if (selection[0]==='device') {
      requireV2(actor)
      if (Object.keys(data).some(k=>!['clientId','device','burnAfterSeconds'].includes(k))) throw invalid()
      device=deviceEnvelope(data.device)
    }
    const explicit = Object.hasOwn(data,'burnAfterSeconds') ? retention(data.burnAfterSeconds) : undefined
    return inTx(db,async client => {
      const conversation=await lockConversation(client,actor,id,'accepted')
      const recipientV2=chatV2For(conversation.peerUsername)
      if (device && !recipientV2) throw new ChatError(404,'对方暂未启用设备传输')
      const prior = await client.query<{id:string;seq:string}>(
        'SELECT id,seq FROM chat_send_receipts WHERE conversation_id=$1 AND sender_id=$2 AND client_id=$3',[id,actor.id,clientId])
      if (prior.rows[0]) return prior.rows[0]
      const setting = (await client.query<{retention_seconds:number|null}>('SELECT retention_seconds FROM chat_members WHERE conversation_id=$1 AND user_id=$2',[id,actor.id])).rows[0]
      let media: {name:string; mimeType:string; sizeBytes:number} | null = device
      if (nodeId) {
        const node = (await client.query<{name:string;mime_type:string;size_bytes:string}>(`
          SELECT name,mime_type,size_bytes FROM nodes WHERE id=$1 AND owner_id=$2 AND kind='file'
          AND object_key IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL
          AND chat_can_share_node($2,id)
          AND (mime_type LIKE 'image/%' AND mime_type!='image/svg+xml' OR mime_type LIKE 'video/%')
          FOR SHARE`,[nodeId,actor.id])).rows[0]
        if (!node) throw new ChatError(404,'仅可发送自己的可用图片或视频')
        media={name:node.name,mimeType:node.mime_type,sizeBytes:Number(node.size_bytes)}
      } else if (attachmentId) {
        if (!opts.uploadsEnabled || !opts.claimAttachment) throw new ChatError(404,'聊天直传暂未启用')
        media=await opts.claimAttachment(client,id,actor.id,attachmentId)
        if (!media) throw new ChatError(404,'聊天附件不存在或不可用')
      }
      const effectiveRetention=explicit!==undefined ? explicit : setting.retention_seconds
      if (effectiveRetention!==null && media && !INLINE_CHAT_MEDIA.has(media.mimeType.toLowerCase())) {
        throw invalid('此格式仅支持下载。请选择不焚毁，或发送支持在线预览的图片或视频')
      }
      const created=(await client.query<{id:string;seq:string}>(`
        INSERT INTO chat_send_receipts(id,conversation_id,sender_id,client_id) VALUES($1,$2,$3,$4) RETURNING id,seq`,
        [randomUUID(),id,actor.id,clientId])).rows[0]
      const kind=media ? (media.mimeType.startsWith('image/')?'image':'video') : 'text'
      await client.query(`INSERT INTO chat_messages(id,seq,conversation_id,sender_id,kind,text_content,node_id,attachment_id,name,mime_type,size_bytes,burn_after_seconds,device_digest,badge_eligible,device_receipt_commitment)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [created.id,created.seq,id,actor.id,kind,text,nodeId,attachmentId,media?.name,media?.mimeType,media?.sizeBytes,effectiveRetention,device?.digest,recipientV2,device?.receiptCommitment])
      await touch(client,id)
      return created
    })
  }))

  app.patch(prefix+'/conversations/:id/settings',wrap(async (req,_reply,actor) => {
    const id=uuid((req.params as {id:string}).id)
    const seconds=retention(payload(req).retentionSeconds)
    await inTx(db,async client=>{
      await lockConversation(client,actor,id,'accepted')
      await client.query('UPDATE chat_members SET retention_seconds=$3 WHERE conversation_id=$1 AND user_id=$2',[id,actor.id,seconds])
      await touch(client,id)
    })
    return {retentionSeconds:seconds}
  }))

  function recordReceipts(seenOnly:boolean): Handler {
    return async (req,_reply,actor) => {
      if (seenOnly) requireV2(actor)
      const id=uuid((req.params as {id:string}).id)
      const messageIds=payload(req).messageIds
      if (!Array.isArray(messageIds) || messageIds.length<1 || messageIds.length>pageSize) throw invalid()
      const args=[id,actor.id,[...new Set(messageIds.map(uuid))],actor.v2]
      return inTx(db,async client=>{
        await lockConversation(client,actor,id,'accepted')
        const eligible=`m.conversation_id=$1 AND m.sender_id!=$2 AND m.id=ANY($3::uuid[])
          AND (m.device_digest IS NULL OR ($4 AND m.delivered_at IS NOT NULL))
          AND ${messageVisibility} AND membership.user_id=$2 AND membership.conversation_id=m.conversation_id`
        const opens=seenOnly ? "m.kind='text'" : 'true'
        const updated=await client.query(`UPDATE chat_messages m
          SET seen_at=COALESCE(m.seen_at,m.read_at,statement_timestamp()),
            read_at=CASE WHEN ${opens} THEN COALESCE(m.read_at,statement_timestamp()) ELSE m.read_at END,
            expires_at=CASE WHEN ${opens} AND m.read_at IS NULL
              THEN statement_timestamp()+m.burn_after_seconds*interval '1 second' ELSE m.expires_at END
          FROM chat_members membership WHERE ${eligible} AND (m.seen_at IS NULL OR (${opens} AND m.read_at IS NULL))`,args)
        if (updated.rowCount) await touch(client,id)
        const receipts=(await client.query(`SELECT m.id,m.seen_at AS "seenAt",m.read_at AS "readAt",m.expires_at AS "expiresAt"
          FROM chat_messages m,chat_members membership WHERE ${eligible}
          AND m.${seenOnly?'seen_at':'read_at'} IS NOT NULL ORDER BY m.seq`,args)).rows
        // Read the same database clock used for expires_at, also for empty batches.
        const clock=await client.query<{now:Date}>('SELECT clock_timestamp() AS now')
        return {receipts,serverTime:clock.rows[0].now.toISOString()}
      })
    }
  }
  app.post(prefix+'/conversations/:id/read',wrap(recordReceipts(false)))
  app.post(prefix+'/conversations/:id/seen',wrap(recordReceipts(true)))

  app.post(prefix+'/conversations/:id/messages/:messageId/delivered',wrap(async (req,_reply,actor)=>{
    requireV2(actor)
    const params=req.params as {id:string;messageId:string}
    const id=uuid(params.id), messageId=uuid(params.messageId)
    return inTx(db,async client=>{
      const c=await lockConversation(client,actor,id,'accepted')
      const sender=c.user_low===actor.id ? c.user_high : c.user_low
      const eligible=`m.conversation_id=$1 AND m.id=$2 AND m.sender_id=$3 AND m.device_digest IS NOT NULL
        AND membership.user_id=$4 AND membership.conversation_id=m.conversation_id AND ${messageVisibility}
        AND EXISTS(SELECT 1 FROM chat_members them WHERE them.conversation_id=m.conversation_id
          AND them.user_id=m.sender_id AND m.seq>them.cleared_through)`
      const result=await client.query<{device_receipt_commitment:string; delivered_at:Date|null}>(`
        SELECT m.device_receipt_commitment,m.delivered_at FROM chat_messages m,chat_members membership
        WHERE ${eligible} FOR UPDATE OF m`,[id,messageId,sender,actor.id])
      const row=result.rows[0]
      if (!row) throw missing()

      const body=payload(req), proof=body.proof
      if (Object.keys(body).length!==1 || typeof proof!=='string' || !/^[0-9a-f]{64}$/i.test(proof)) throw invalid()
      // Hash the decoded 32 bytes, not their hex spelling. Even an idempotent
      // replay must satisfy the verifier; neither value belongs in the response.
      const commitment=createHash('sha256').update(Buffer.from(proof,'hex')).digest()
      if (!timingSafeEqual(commitment,Buffer.from(row.device_receipt_commitment,'hex'))) throw missing()
      if (row.delivered_at) return {id:messageId,deliveredAt:row.delivered_at}

      const updated=await client.query(`UPDATE chat_messages SET delivered_at=statement_timestamp()
        WHERE id=$1 RETURNING id,delivered_at AS "deliveredAt"`,[messageId])
      await touch(client,id)
      return updated.rows[0]
    })
  }))

  app.get(prefix+'/device/pending',wrap(async (_req,reply,actor)=>{
    requireV2(actor)
    reply.header('Cache-Control','private, no-store')
    return inTx(db,async client=>{
      // A per-session, finite sweep: retries and new arrivals cannot pin the
      // first page forever. Tabs sharing a session serialize cursor advances.
      const authority=`FROM sessions s JOIN users me ON me.id=s.user_id AND me.status='ACTIVE' AND NOT me.permission_pending`
      const live='s.id=$2 AND s.user_id=$1 AND s.expires_at>clock_timestamp()'
      const actorArgs=[actor.id,actor.session]
      await client.query(`INSERT INTO chat_device_poll(session_id)
        SELECT s.id ${authority} WHERE ${live} FOR SHARE OF s,me
        ON CONFLICT(session_id) DO NOTHING`,actorArgs)
      const poll=await client.query<{after_seq:string;through_seq:string}>(`
        SELECT p.after_seq,p.through_seq ${authority} JOIN chat_device_poll p ON p.session_id=s.id
        WHERE ${live} FOR UPDATE OF p`,actorArgs)
      if (!poll.rowCount) throw new ChatError(401,'请先登录')
      let {after_seq,through_seq}=poll.rows[0]
      const fetchPage=async()=>{
        if (after_seq==='0') through_seq=(await client.query("SELECT COALESCE(max(seq),0) AS seq FROM chat_send_receipts")).rows[0].seq
        return (await client.query(`SELECT m.id,m.seq,m.conversation_id AS "conversationId",m.sender_id AS "senderId",
          m.name,m.mime_type AS "mimeType",m.size_bytes AS "sizeBytes",m.device_digest AS digest,m.delivered_at AS "deliveredAt"
          ${activeParticipants}
          JOIN chat_members membership ON membership.conversation_id=c.id AND membership.user_id=$1
          JOIN chat_members them ON them.conversation_id=c.id AND them.user_id=u.id
          JOIN chat_messages m ON m.conversation_id=c.id
          WHERE ${participantFilter} AND c.state='accepted' AND (u.username=ANY($5::text[]) OR $6)
          AND m.device_digest IS NOT NULL AND m.delivered_at IS NULL AND m.seq>them.cleared_through AND ${messageVisibility}
          AND m.seq>$3 AND m.seq<=$4 ORDER BY m.seq LIMIT ${pageSize+1}`,
          [actor.id,actor.session,after_seq,through_seq,v2Users(),v2Global()])).rows
      }
      let rows=await fetchPage()
      if (!rows.length && after_seq!=='0') { after_seq='0'; rows=await fetchPage() }
      const page=rows.slice(0,pageSize)
      // A finished sweep has no active upper bound. Unrelated sends should
      // not create a new cursor row version for an idle session.
      const more=rows.length>pageSize
      const nextAfter=more ? page[page.length-1].seq : '0'
      const nextThrough=more ? through_seq : '0'
      if (nextAfter!==poll.rows[0].after_seq || nextThrough!==poll.rows[0].through_seq) {
        await client.query('UPDATE chat_device_poll SET after_seq=$2,through_seq=$3 WHERE session_id=$1',
          [actor.session,nextAfter,nextThrough])
      }
      return {items:page.map(({seq,...row})=>({...row,sizeBytes:Number(row.sizeBytes)}))}
    })
  }))

  app.post(prefix+'/conversations/:id/clear',wrap(async (req,_reply,actor) => {
    const id=uuid((req.params as {id:string}).id)
    return inTx(db,async client=>{
      await lockConversation(client,actor,id,'accepted')
      const row=(await client.query<{cleared_through:string}>(`UPDATE chat_members SET cleared_through=GREATEST(cleared_through,
        COALESCE((SELECT max(seq) FROM chat_send_receipts WHERE conversation_id=$1),0))
        WHERE conversation_id=$1 AND user_id=$2 RETURNING cleared_through`,[id,actor.id])).rows[0]
      await touch(client,id)
      return {clearedThrough:row.cleared_through}
    })
  }))

  const streams = new Map<AbortController,string>()
  app.addHook('preClose', async () => { for (const controller of streams.keys()) controller.abort() })
  app.get(prefix+'/events',wrap(async (_req,reply,actor)=>{
    if (streams.size>=100 || [...streams.values()].filter(id=>id===actor.id).length>=8) {
      return reply.header('Retry-After','10').code(429).send({error:'在线聊天连接过多，请稍后重试'})
    }
    const controller=new AbortController()
    streams.set(controller,actor.id)
    const stop=()=>controller.abort()
    reply.raw.once('close',stop)
    async function* events() {
      let last=''
      try {
        while (!controller.signal.aborted) {
          const live=await db.query('SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id AND u.status=\'ACTIVE\' WHERE s.id=$1 AND s.user_id=$2 AND s.expires_at>clock_timestamp()',[actor.session,actor.id])
          if (!live.rowCount) break
          const {rows:[state]}=await db.query<{token:string}>(`
            SELECT COALESCE(max(revision)::text,'0')||':'||count(*)::text||':'||
              COALESCE(sum(revision)::text,'0') AS token ${activeConversations}`,[actor.id,actor.session])
          if (state.token!==last) { last=state.token; yield 'data: change\n\n' }
          else yield ': keepalive\n\n'
          await delay(1500,undefined,{signal:controller.signal})
        }
      } catch { /* reconnect using a fresh authenticated HTTP request */ }
      finally { streams.delete(controller); reply.raw.off('close',stop) }
    }
    return reply.header('Cache-Control','no-store').header('X-Accel-Buffering','no')
      .type('text/event-stream; charset=utf-8').send(Readable.from(events()))
  }))
}
