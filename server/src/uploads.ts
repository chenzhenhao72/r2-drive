import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { requireUser, type User } from './auth'
import { PART_SIZE, uploadLimit } from './config'
import type { CompletedPart, Storage } from './storage'
import { ActorAuthorizationError, revalidateActor } from './drive'
import { guardPermissions, permission, PolicyBusyError } from './permissions'

const MAX_THUMB = 2 * 1024 * 1024
const KEY_PREFIX = 'self-storage/v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TYPES: Record<string, string[]> = {
  'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'], 'image/gif': ['gif'],
  'image/webp': ['webp'], 'image/avif': ['avif'], 'image/heic': ['heic'], 'image/heif': ['heif'],
  'image/bmp': ['bmp'], 'image/tiff': ['tif', 'tiff'],
  'video/mp4': ['mp4', 'm4v'], 'video/x-m4v': ['m4v'], 'video/quicktime': ['mov'],
  'video/webm': ['webm'], 'video/x-matroska': ['mkv'], 'video/mpeg': ['mpeg', 'mpg'],
  'video/3gpp': ['3gp'], 'video/x-msvideo': ['avi'],
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
const bad = (message = '请求参数无效') => new HttpError(400, message)
const missing = () => new HttpError(404, '文件或上传任务不存在')
const conflict = (message: string) => new HttpError(409, message)
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const int = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const paramsId = (req: FastifyRequest) => (req.params as { id: string }).id

interface UploadRow {
  id: string; owner_id: string; created_by: string | null; parent_id: string | null; filename: string; mime_type: string;
  size_bytes: string | number; object_key: string; r2_upload_id: string; status: string;
  node_id: string | null; updated_at: Date | string; parts_digest: string | null
}
interface NodeRow {
  id: string; owner_id: string; owner_name?: string; parent_id: string | null; kind: 'folder' | 'file';
  name: string; mime_type: string | null; size_bytes: string | number; object_key: string | null;
  thumbnail_key: string | null; created_at: Date | string; deleted_at: Date | string | null; trash_batch: string | null;
  purge_started_at: Date | string | null; purge_root_id: string | null;
  archived_at: Date | string | null; archive_batch: string | null; archive_reason: string | null
}
const iso = (date: Date | string) => new Date(date).toISOString()
const nodeJSON = (row: NodeRow) => ({
  id: row.id, ownerId: row.owner_id, ownerName: row.owner_name ?? '', parentId: row.parent_id,
  kind: row.kind, name: row.name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes),
  createdAt: iso(row.created_at), deletedAt: row.deleted_at ? iso(row.deleted_at) : null,
  hasThumbnail: !!row.thumbnail_key, purgePending: !!(row.purge_started_at || row.purge_root_id),
  archivedAt: row.archived_at ? iso(row.archived_at) : null, archiveBatch: row.archive_batch, archiveReason: row.archive_reason,
})

async function transaction<T>(pool: Pool, body: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const value = await body(client)
    await client.query('COMMIT')
    return value
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}


async function authenticatedTransaction<T>(pool: Pool, user: User, sessionId: string | null, work: (client: PoolClient) => Promise<T>, exclusive = false): Promise<T> {
  return transaction(pool, async client => {
    await guardPermissions(client, user, exclusive)
    await revalidateActor(client, user, sessionId)
    const result = await work(client)
    // A slow DB or R2 operation must not release a response after session expiry.
    await revalidateActor(client, user, sessionId)
    return result
  })
}

async function handle(reply: FastifyReply, run: () => Promise<unknown>): Promise<unknown> {
  try { return await run() } catch (error) {
    if (error instanceof HttpError) return reply.code(error.status).send({ error: error.message })
    if (error instanceof ActorAuthorizationError) return reply.code(error.status).send({ error: error.message })
    if (error instanceof PolicyBusyError) return reply.code(error.status).send({ error: error.message })
    if ((error as { code?: string })?.code === '55P03') return reply.code(409).send({ error: '当前文件正在操作，请稍后重试' })
    // Never report provider error strings: they can contain signed URLs or credentials.
    return reply.code(502).send({ error: '存储操作暂时失败，请稍后重试' })
  }
}

async function checkDestination(client: PoolClient, user: User, parentId: string | null, ownerId: string, lock = false): Promise<void> {
  if (!await permission(client, user, 'files.upload', { nodeId: parentId, ownerId })) throw missing()
  if (!parentId) return
  const parent = await client.query<NodeRow>(`SELECT * FROM nodes WHERE id=$1${lock ? ' FOR UPDATE NOWAIT' : ''}`, [parentId])
  const row = parent.rows[0]
  if (!row || row.owner_id !== ownerId || row.kind !== 'folder' || row.deleted_at || row.archived_at || row.purge_started_at || row.purge_root_id) throw bad('目标文件夹不存在或不可用')
}

async function lockOwner(client: PoolClient, ownerId: string, busyMessage = '当前账号正在处理文件，请稍后重试'): Promise<void> {
  // Drive uses the same advisory lock before it mutates an owner tree.
  const result = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [ownerId])
  if (!result.rows[0]?.acquired) throw conflict(busyMessage)
}

async function lockFile(client: PoolClient, id: string, user: User): Promise<NodeRow> {
  const initial = (await client.query<{ owner_id: string }>('SELECT owner_id FROM nodes WHERE id=$1', [id])).rows[0]
  if (!initial || !await permission(client, user, 'files.upload', { nodeId: id, ownerId: initial.owner_id })) throw missing()
  await lockOwner(client, initial.owner_id)
  const result = await client.query<NodeRow>('SELECT * FROM nodes WHERE id=$1 FOR UPDATE NOWAIT', [id])
  const node = result.rows[0]
  if (!node || node.owner_id !== initial.owner_id || node.kind !== 'file' || node.deleted_at || node.archived_at || node.purge_started_at || node.purge_root_id) throw missing()
  return node
}

function validUploadBody(body: Record<string, unknown>) {
  const { filename, mimeType, sizeBytes, parentId, ownerId } = body
  if (typeof filename !== 'string' || !filename.trim() || filename !== filename.trim() || filename.length > 255 || /[\\/\x00-\x1f\x7f]/.test(filename) || filename === '.' || filename === '..') throw bad('文件名无效')
  if (typeof mimeType !== 'string' || !Object.hasOwn(TYPES, mimeType)) throw bad('仅支持指定格式的图片或视频')
  const extension = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
  if (!TYPES[mimeType].includes(extension)) throw bad('文件扩展名与类型不匹配')
  if (!int(sizeBytes) || sizeBytes < 1 || sizeBytes > uploadLimit()) throw bad('文件大小超出允许范围')
  if (parentId !== null && !isId(parentId)) throw bad('目标文件夹无效')
  if (ownerId !== undefined && !isId(ownerId)) throw bad('目标账号无效')
  return { filename, mimeType, sizeBytes, parentId: parentId?.toLowerCase() ?? null, ownerId: ownerId?.toLowerCase() }
}

function partList(body: Record<string, unknown>, count: number): CompletedPart[] {
  if (!Array.isArray(body.parts) || body.parts.length !== count) throw bad('分片列表不完整')
  return body.parts.map((value, index) => {
    const item = record(value)
    if (item.partNumber !== index + 1 || typeof item.eTag !== 'string' || !item.eTag.trim() || item.eTag.length > 512 || /[\r\n]/.test(item.eTag)) throw bad('分片列表无效')
    return { partNumber: index + 1, eTag: item.eTag.trim() }
  })
}
function comparableETag(tag: string): string {
  const value = tag.trim()
  if (!value || /[\r\n]/.test(value) || value.length > 512) throw bad('分片校验信息无效')
  const quoted = value.startsWith('"') && value.endsWith('"')
  if (value.startsWith('"') !== value.endsWith('"')) throw bad('分片校验信息无效')
  const unquoted = quoted ? value.slice(1, -1) : value
  if (!unquoted || unquoted.includes('"')) throw bad('分片校验信息无效')
  return unquoted
}

/**
 * Canonical compact-completion digest: SHA-256, lowercase hexadecimal, over
 * UTF-8 JSON.stringify([[partNumber, unquotedETag], ...]) in input order.
 * Strip exactly one matching outer double-quote pair after header whitespace.
 * Upload validation separately requires part numbers 1..partCount in order.
 */
export function canonicalPartsDigest(parts: CompletedPart[]): string {
  const tuples = parts.map(part => [part.partNumber, comparableETag(part.eTag)])
  return createHash('sha256').update(JSON.stringify(tuples), 'utf8').digest('hex')
}

function completionDigest(body: Record<string, unknown>, count: number): string {
  if ('parts' in body) {
    if ('partsDigest' in body || 'partCount' in body) throw bad('分片完成参数冲突')
    return canonicalPartsDigest(partList(body, count))
  }
  if (body.partCount !== count || typeof body.partsDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.partsDigest)) throw bad('分片摘要无效')
  return body.partsDigest
}

async function verifiedParts(storage: Storage, upload: UploadRow, count: number, expectedDigest: string): Promise<CompletedPart[]> {
  const actual = await storage.listParts(upload.object_key, upload.r2_upload_id)
  if (actual.length !== count || actual.some((part, i) => part.partNumber !== i + 1 || part.sizeBytes !== (i === count - 1 ? Number(upload.size_bytes) - i * PART_SIZE : PART_SIZE))) throw conflict('分片大小或编号不匹配')
  if (canonicalPartsDigest(actual) !== expectedDigest) throw conflict('分片校验信息不匹配')
  return actual.map(part => ({ partNumber: part.partNumber, eTag: part.eTag }))
}
function suffix(filename: string, n: number) {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? `${filename.slice(0, dot)} (${n})${filename.slice(dot)}` : `${filename} (${n})`
}

async function readNode(client: PoolClient, id: string): Promise<NodeRow | undefined> {
  return (await client.query<NodeRow>('SELECT n.*,u.username AS owner_name FROM nodes n JOIN users u ON u.id=n.owner_id WHERE n.id=$1', [id])).rows[0]
}

function ownedKey(key: string, ownerId: string): boolean {
  const pieces = key.split('/')
  if (pieces.length !== 6 || pieces[0] !== 'self-storage' || pieces[1] !== 'v1' || pieces[3] !== ownerId) return false
  if (pieces[2] === 'objects') return isId(pieces[4]) && isId(pieces[5])
  if (pieces[2] === 'thumbnails') return isId(pieces[4]) && pieces[5].endsWith('.jpg') && isId(pieces[5].slice(0, -4))
  return false
}

function ownedUploadKey(upload: UploadRow): boolean {
  if (!ownedKey(upload.object_key, upload.owner_id)) return false
  const parts = upload.object_key.split('/')
  if (parts[2] === 'objects') return parts[4] === upload.id
  // A deleted thumbnail deliberately retains its tracked key after node_id is cleared.
  return upload.node_id === null ? upload.status === 'THUMBNAIL_DELETE_PENDING' : parts[4] === upload.node_id
}

async function lockThumbnail(client: PoolClient, user: User, node: NodeRow, id: string): Promise<UploadRow> {
  const upload = (await client.query<UploadRow>(`SELECT * FROM uploads WHERE id=$1 AND node_id=$2 AND owner_id=$3 AND created_by=$4
    AND status LIKE 'THUMBNAIL_%' FOR UPDATE NOWAIT`, [id, node.id, node.owner_id, user.id])).rows[0]
  if (!upload) throw missing()
  if (!upload.object_key.startsWith(`${KEY_PREFIX}/thumbnails/`) || !ownedUploadKey(upload)) throw conflict('对象归属校验失败')
  return upload
}

async function readMultipart(client: PoolClient, user: User, id: string, lock = false): Promise<UploadRow> {
  const upload = (await client.query<UploadRow>(`SELECT * FROM uploads WHERE id=$1 AND created_by=$2
    AND status NOT LIKE 'THUMBNAIL%'${lock ? ' FOR UPDATE NOWAIT' : ''}`, [id, user.id])).rows[0]
  if (!upload) throw missing()
  if (!upload.object_key.startsWith(`${KEY_PREFIX}/objects/`) || !ownedUploadKey(upload)) throw conflict('对象归属校验失败')
  return upload
}

async function lockMultipart(client: PoolClient, user: User, id: string): Promise<UploadRow> {
  const initial = await readMultipart(client, user, id)
  await lockOwner(client, initial.owner_id)
  await checkDestination(client, user, initial.parent_id, initial.owner_id, initial.status === 'ACTIVE' || initial.status === 'INITIALIZING')
  const upload = await readMultipart(client, user, id, true)
  if (upload.owner_id !== initial.owner_id || upload.parent_id !== initial.parent_id) throw conflict('上传任务状态已改变')
  return upload
}

async function completedItem(client: PoolClient, user: User, upload: UploadRow, id: string) {
  const node = await readNode(client, id)
  if (!node || node.kind !== 'file' || node.owner_id !== upload.owner_id || node.object_key !== upload.object_key) throw conflict('文件已移入回收站或删除')
  // Uploading into the original destination does not grant browsing rights on
  // the result, especially after a move or a node-specific policy change.
  if (!await permission(client, user, 'files.list', { nodeId: id, ownerId: upload.owner_id })) return null
  if (node.deleted_at || node.archived_at || node.purge_started_at || node.purge_root_id) throw conflict('文件已移入回收站或删除')
  const visibleParent = node.parent_id && await permission(client,user,'files.list',{nodeId:node.parent_id,ownerId:node.owner_id})
    ? node.parent_id : null
  return nodeJSON({ ...node, parent_id:visibleParent })
}

/** Atomically archive one trash batch; all media and upload/share records remain intact. */
async function archiveTrashSubtree(pool: Pool, id: string, user: User | null, reason: 'manual' | 'retention', cutoff?: Date, sessionId: string | null = null): Promise<void> {
  const work = async (client: PoolClient) => {
    const initial = (await client.query<NodeRow>('SELECT * FROM nodes WHERE id=$1 AND deleted_at IS NOT NULL', [id])).rows[0]
    if (!initial || (user && !await permission(client, user, 'trash.archive', { nodeId: id, ownerId: initial.owner_id }))) throw missing()
    await lockOwner(client, initial.owner_id)
    const root = (await client.query<NodeRow>('SELECT * FROM nodes WHERE id=$1 AND owner_id=$2 AND deleted_at IS NOT NULL FOR UPDATE NOWAIT', [id, initial.owner_id])).rows[0]
    if (!root) throw missing()
    if (root.purge_started_at || root.purge_root_id) throw conflict('历史删除状态待核查')
    if (root.archived_at) return
    if (!root.trash_batch) throw conflict('回收记录无效')
    const rows = await client.query<NodeRow>(`WITH RECURSIVE tree(id) AS (
      SELECT id FROM nodes WHERE id=$1 AND owner_id=$2 AND trash_batch=$3 AND deleted_at IS NOT NULL AND archived_at IS NULL
      UNION SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id
        WHERE n.owner_id=$2 AND n.trash_batch=$3 AND n.deleted_at IS NOT NULL AND n.archived_at IS NULL
    ) SELECT n.* FROM nodes n JOIN tree t ON n.id=t.id ORDER BY n.id FOR UPDATE OF n NOWAIT`, [id, root.owner_id, root.trash_batch])
    if (user) for (const node of rows.rows) {
      if (node.id !== id && !await permission(client, user, 'trash.archive', { nodeId: node.id, ownerId: root.owner_id })) throw missing()
    }
    if (!rows.rows.length || rows.rows.some(node => node.purge_started_at || node.purge_root_id)) throw conflict('历史删除状态待核查')
    const ids = rows.rows.map(node => node.id)
    if (cutoff) {
      const recent = await client.query('SELECT id FROM nodes WHERE id=ANY($1::uuid[]) AND (deleted_at IS NULL OR deleted_at>$2::timestamptz) LIMIT 1', [ids, cutoff])
      if (recent.rowCount) throw conflict('回收站子树尚未全部到期')
    }
    const updated = await client.query(`UPDATE nodes SET archived_at=now(),archive_batch=$2,archive_reason=$3,updated_at=now()
      WHERE id=ANY($1::uuid[]) AND archived_at IS NULL AND purge_started_at IS NULL AND purge_root_id IS NULL`, [ids, randomUUID(), reason])
    if (updated.rowCount !== ids.length) throw conflict('回收状态已变化，请稍后重试')
  }
  if (user) await authenticatedTransaction(pool, user, sessionId, work, true)
  else await transaction(pool, async client => {
    await guardPermissions(client, undefined, true)
    await work(client)
  })
}

export async function registerUploads(app: FastifyInstance, pool: Pool, storage: Storage): Promise<void> {
  const allow = (key: string) => new Set((process.env[key] ?? '').split(',').map(value => value.trim()).filter(Boolean))
  const diagnosticUsers = allow('UPLOAD_DIAGNOSTIC_USERS')
  const recoveryUsers = allow('UPLOAD_RECOVERY_USERS')
  const enabled = (set: Set<string>, user: User) => set.has('*') || set.has(user.username)
  const writeEvent = (event: object) => console.info(JSON.stringify({ service: 'upload', ...event }))
  let eventMinute = 0
  const eventCounts = new Map<string, number>()
  const stages = new Set(['signed','put-start','put-ok','put-error','retry','recovered','done','failed','waiting-network'])
  const kinds = new Set(['offline','network','http','expired','stall','etag','api','csp','storage-state'])
  const operations = new Set(['prepare','sign','part','status','complete'])
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'POST' || req.routeOptions.url !== '/api/uploads' || !req.user || !enabled(diagnosticUsers, req.user)) return
    if (reply.statusCode >= 400) writeEvent({ phase: 'init-response', status: reply.statusCode })
  })

  app.get('/api/uploads/:id/status', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      const upload = await readMultipart(client, user, id)
      await checkDestination(client, user, upload.parent_id, upload.owner_id)
      if (upload.status === 'COMPLETED' && upload.node_id) {
        return { status: 'COMPLETED', item: await completedItem(client, user, upload, upload.node_id) }
      }
      if (upload.status !== 'ACTIVE') return { status: upload.status, parts: [] }
      // Once a manifest has been committed, /complete owns crash recovery.
      // Do not try to replay parts of an upload already in its commit phase.
      if (upload.parts_digest || (req.query as { summary?: string }).summary === '1') return { status: 'ACTIVE', manifestSaved: !!upload.parts_digest, parts: [] }
      const part = (req.query as { part?: string }).part
      const total = Math.ceil(Number(upload.size_bytes) / PART_SIZE)
      if (part !== undefined && (!/^[1-9][0-9]*$/.test(part) || Number(part) > total)) throw bad('分片编号无效')
      let parts
      try { parts = await storage.listParts(upload.object_key, upload.r2_upload_id) }
      catch (error) {
        if ((error as {name?: string})?.name !== 'NoSuchUpload') throw error
        // R2 may be committing concurrently with this read or the session expired.
        throw new HttpError(503, '存储状态暂不可用，请重试')
      }
      return { status: 'ACTIVE', parts: part === undefined ? parts : parts.filter(item => item.partNumber === Number(part)) }
    }))
  })

  app.post('/api/uploads/:id/events', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    if (!enabled(diagnosticUsers, user)) return reply.code(404).send({ error: '上传诊断未开启' })
    return handle(reply, async () => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      const { phase, operation, kind, part, bytes, status, attempt } = record(req.body)
      if (typeof phase !== 'string' || !stages.has(phase) ||
          (operation !== undefined && (typeof operation !== 'string' || !operations.has(operation))) ||
          (kind !== undefined && (typeof kind !== 'string' || !kinds.has(kind))) ||
          (part !== undefined && (!int(part) || part < 1 || part > 10000)) ||
          (bytes !== undefined && (!int(bytes) || bytes < 0 || bytes > PART_SIZE)) ||
          (status !== undefined && (!int(status) || status < 100 || status > 599)) ||
          (attempt !== undefined && (!int(attempt) || attempt < 1 || attempt > 3))) throw bad()
      const minute = Math.floor(Date.now() / 60000)
      if (eventMinute !== minute) { eventMinute = minute; eventCounts.clear() }
      const count = eventCounts.get(user.id) ?? 0
      if (count >= 120 || (!count && eventCounts.size >= 200)) throw new HttpError(429, '上传诊断上报过于频繁')
      eventCounts.set(user.id, count + 1)
      await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const upload = await readMultipart(client, user, id)
        await checkDestination(client, user, upload.parent_id, upload.owner_id)
      })
      // Fixed vocabulary only. No URLs, filenames, cookies or raw errors.
      writeEvent({ uploadId: id, phase, operation, kind, part, bytes, status, attempt })
      return reply.code(204).send()
    })
  })
  app.post('/api/uploads', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const input = validUploadBody(record(req.body))
      const id = randomUUID()
      // Commit the reservation before contacting R2, so even an interrupted create is recoverable.
      await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        // As with folder creation, a null parent is the actor's virtual root;
        // a concrete destination folder determines its actual owning account.
        let ownerId = user.id
        if (input.parentId) {
          const parent = (await client.query<{ owner_id: string }>("SELECT owner_id FROM nodes WHERE id=$1 AND kind='folder'", [input.parentId])).rows[0]
          if (!parent?.owner_id) throw missing()
          ownerId = parent.owner_id
        }
        if (input.ownerId && input.ownerId !== ownerId) throw missing()
        await checkDestination(client, user, input.parentId, ownerId)
        await lockOwner(client, ownerId, '上传尚未创建，当前账号正在处理文件，请稍后重试')
        await checkDestination(client, user, input.parentId, ownerId, true)
        const objectKey = `${KEY_PREFIX}/objects/${ownerId}/${id}/${randomUUID()}`
        await client.query(`INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,created_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,'','INITIALIZING',$8)`, [id, ownerId, input.parentId, input.filename, input.mimeType, input.sizeBytes, objectKey, user.id])
      })
      await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const upload = await lockMultipart(client, user, id)
        if (upload.status !== 'INITIALIZING') throw conflict('上传任务状态已改变')
        const uploadId = await storage.createMultipart(upload.object_key, upload.mime_type)
        await client.query("UPDATE uploads SET r2_upload_id=$2,status='ACTIVE',updated_at=now() WHERE id=$1", [id, uploadId])
      })
      if (enabled(diagnosticUsers, user)) writeEvent({ uploadId: id, phase: 'init-response', status: 200 })
      return { id, partSize: PART_SIZE, partCount: Math.ceil(input.sizeBytes / PART_SIZE),
        ...(enabled(diagnosticUsers, user) ? { diagnostics: true } : {}),
        ...(enabled(recoveryUsers, user) ? { recovery: true } : {}),
      }
    })
  })

  app.post('/api/uploads/:id/parts', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      const numbers = record(req.body).partNumbers
      return authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const upload = await lockMultipart(client, user, id)
        if (upload.status !== 'ACTIVE' || upload.parts_digest) throw conflict('上传任务当前不可用')
        const total = Math.ceil(Number(upload.size_bytes) / PART_SIZE)
        if (!Array.isArray(numbers) || numbers.length < 1 || numbers.length > total || new Set(numbers).size !== numbers.length || numbers.some(n => !int(n) || n < 1 || n > total)) throw bad('分片编号无效')
        await client.query('UPDATE uploads SET updated_at=now() WHERE id=$1', [id])
        const parts = await Promise.all(numbers.map(async partNumber => ({
          partNumber, url: await storage.presignPart(upload.object_key, upload.r2_upload_id, partNumber,
            partNumber === total ? Number(upload.size_bytes) - (total - 1) * PART_SIZE : PART_SIZE),
        })))
        return { parts }
      })
    })
  })

  app.post('/api/uploads/:id/complete', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      // Persist the digest before CompleteMultipartUpload can make ListParts
      // unavailable. A retry after a lost response/DB failure can then verify it.
      const prepared = await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const upload = await lockMultipart(client, user, id)
        const count = Math.ceil(Number(upload.size_bytes) / PART_SIZE)
        const digest = completionDigest(record(req.body), count)
        if (upload.status === 'COMPLETED' && upload.node_id) {
          if (upload.parts_digest && upload.parts_digest !== digest) throw conflict('分片摘要与已完成的上传不匹配')
          if (!upload.parts_digest && !('parts' in record(req.body))) throw conflict('历史上传缺少分片摘要')
          return { digest, done: true as const, item: await completedItem(client, user, upload, upload.node_id) }
        }
        if (upload.status !== 'ACTIVE') throw conflict('上传任务当前不可用')
        if (upload.parts_digest && upload.parts_digest !== digest) throw conflict('分片摘要与已开始的上传不匹配')
        if (!upload.parts_digest) {
          try {
            await verifiedParts(storage, upload, count, digest)
          } catch (error) {
            // Older versions could complete R2 before persisting a manifest.
            // Only a missing multipart upload permits HEAD-based recovery;
            // transient errors and unrelated keys must never take this path.
            if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error
            if (!upload.r2_upload_id || upload.node_id) throw conflict('历史上传记录状态异常')
            const info = await storage.head(upload.object_key)
            if (!info || info.sizeBytes !== Number(upload.size_bytes) || info.contentType !== upload.mime_type) throw conflict('历史文件大小或类型校验失败')
          }
          await client.query('UPDATE uploads SET parts_digest=$2,updated_at=now() WHERE id=$1', [id, digest])
        }
        return { digest, done: false as const }
      })
      if (prepared.done) return { item: prepared.item }
      return authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const upload = await lockMultipart(client, user, id)
        const count = Math.ceil(Number(upload.size_bytes) / PART_SIZE)
        if (upload.status === 'COMPLETED' && upload.node_id) {
          if (upload.parts_digest !== prepared.digest) throw conflict('分片摘要与已完成的上传不匹配')
          return { item: await completedItem(client, user, upload, upload.node_id) }
        }
        if (upload.status !== 'ACTIVE' || upload.parts_digest !== prepared.digest) throw conflict('上传任务当前不可用')
        let info = await storage.head(upload.object_key)
        // When completion succeeded but the DB transaction failed, HEAD permits safe retry.
        if (!info || info.sizeBytes !== Number(upload.size_bytes) || info.contentType !== upload.mime_type) {
          // A previously signed part PUT may have been replayed between phases.
          const actual = await verifiedParts(storage, upload, count, prepared.digest)
          await storage.completeMultipart(upload.object_key, upload.r2_upload_id, actual)
          info = await storage.head(upload.object_key)
        }
        if (!info || info.sizeBytes !== Number(upload.size_bytes) || info.contentType !== upload.mime_type) throw conflict('文件大小或类型校验失败')
        let nodeId = ''
        for (let n = 0; n < 10000; n++) {
          const name = n ? suffix(upload.filename, n) : upload.filename
          const candidate = randomUUID()
          const inserted = await client.query<{ id: string }>(`INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key,created_by)
            VALUES($1,$2,$3,'file',$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`, [candidate, upload.owner_id, upload.parent_id, name, upload.mime_type, upload.size_bytes, upload.object_key, user.id])
          if (inserted.rows[0]) { nodeId = inserted.rows[0].id; break }
        }
        if (!nodeId) throw conflict('文件名冲突过多')
        await client.query("UPDATE uploads SET status='COMPLETED',node_id=$2,updated_at=now() WHERE id=$1", [id, nodeId])
        return { item: await completedItem(client, user, upload, nodeId) }
      })
    })
  })

  app.delete('/api/uploads/:id', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      const upload = await lockMultipart(client, user, id)
      if (upload.status === 'ABORTED' || upload.status === 'ABORTED_RETAINED') return { ok: true }
      if (upload.status !== 'ACTIVE' && upload.status !== 'INITIALIZING') throw conflict('上传任务当前不可取消')
      let existing = await storage.head(upload.object_key)
      if (!existing) {
        if (upload.r2_upload_id) await storage.abortMultipart(upload.object_key, upload.r2_upload_id)
        else await storage.abortMultipartForKey(upload.object_key)
        // A completion may have succeeded after the first HEAD or after a timeout.
        existing = await storage.head(upload.object_key)
      }
      await client.query('UPDATE uploads SET status=$2,updated_at=now() WHERE id=$1', [id, existing ? 'ABORTED_RETAINED' : 'ABORTED'])
      return { ok: true }
    }))
  })

  app.post('/api/files/:id/thumbnail', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      const body = record(req.body)
      if (body.contentType !== 'image/jpeg' || !int(body.sizeBytes) || body.sizeBytes < 1 || body.sizeBytes > MAX_THUMB) throw bad('缩略图必须为不超过 2 MiB 的 JPEG')
      const size = body.sizeBytes
      const ref = randomUUID()
      // Reserve the key before creating a remote multipart upload, so a lost
      // create response leaves enough information for the expiry sweep.
      await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const node = await lockFile(client, id, user)
        const key = `${KEY_PREFIX}/thumbnails/${node.owner_id}/${node.id}/${randomUUID()}.jpg`
        await client.query(`INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id,created_by)
          VALUES($1,$2,$3,$4,'image/jpeg',$5,$6,'','THUMBNAIL_INITIALIZING',$7,$8)`, [ref, node.owner_id, node.parent_id, node.name, size, key, node.id, user.id])
      })
      return authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const node = await lockFile(client, id, user)
        const upload = await lockThumbnail(client, user, node, ref)
        if (upload.status !== 'THUMBNAIL_INITIALIZING') throw conflict('缩略图上传状态无效')
        const uploadId = await storage.createMultipart(upload.object_key, upload.mime_type)
        const url = await storage.presignPart(upload.object_key, uploadId, 1, size)
        await client.query("UPDATE uploads SET r2_upload_id=$2,status='THUMBNAIL_PENDING',updated_at=now() WHERE id=$1", [ref, uploadId])
        return { uploadUrl: url, key: ref, headers: { 'Content-Type': 'image/jpeg' } }
      })
    })
  })

  app.post('/api/files/:id/thumbnail/complete', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const id = paramsId(req), key = record(req.body).key
      if (!isId(id) || !isId(key)) throw bad('缩略图引用无效')
      const node = await lockFile(client, id, user)
      const upload = await lockThumbnail(client, user, node, key)
      // Legacy direct PUTs have no multipart ID. Never link them: their
      // signed URL can remain writable, and their maker may be unknown.
      if (!upload.r2_upload_id) throw missing()
      if (upload.status === 'THUMBNAIL_COMPLETE' && node.thumbnail_key === upload.object_key) return { ok: true }
      if (upload.status !== 'THUMBNAIL_PENDING') throw conflict('缩略图上传状态无效')
      const size = Number(upload.size_bytes)
      if (!int(size) || size < 1 || size > MAX_THUMB || upload.mime_type !== 'image/jpeg') throw conflict('缩略图大小或类型校验失败')
      const parts = await storage.listParts(upload.object_key, upload.r2_upload_id).catch((error: unknown) => {
        // Only a consumed upload ID allows HEAD recovery after a lost response.
        if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error
        return null
      })
      if (parts) {
        if (parts.length !== 1 || parts[0].partNumber !== 1 || parts[0].sizeBytes !== size) throw conflict('缩略图分片不完整或大小不匹配')
        comparableETag(parts[0].eTag)
        // UploadPart can replace an in-progress part, but completion consumes
        // its upload ID. A stale PUT can never replace the linked object.
        await storage.completeMultipart(upload.object_key, upload.r2_upload_id, [{ partNumber: 1, eTag: parts[0].eTag }])
      }
      const info = await storage.head(upload.object_key)
      if (!info || info.contentType !== 'image/jpeg' || info.sizeBytes !== size) throw conflict('缩略图大小或类型校验失败')
      await client.query("UPDATE uploads SET status='THUMBNAIL_SUPERSEDED',updated_at=now() WHERE node_id=$1 AND status='THUMBNAIL_COMPLETE' AND id<>$2", [id, key])
      await client.query("UPDATE uploads SET status='THUMBNAIL_COMPLETE',updated_at=now() WHERE id=$1", [key])
      await client.query('UPDATE nodes SET thumbnail_key=$2,updated_at=now() WHERE id=$1', [id, upload.object_key])
      return { ok: true }
    }))
  })

  const archive = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const id = paramsId(req); if (!isId(id)) throw missing()
      await archiveTrashSubtree(pool, id, user, 'manual', undefined, req.authSessionId)
      return { ok: true }
    })
  }
  app.delete('/api/trash/:id/permanent', archive)
  app.post('/api/trash/:id/archive', archive)

  let cleaning: Promise<void> | undefined
  const timer = setInterval(() => {
    if (cleaning) return
    cleaning = (async () => { await cleanupExpiredUploads(pool, storage); await cleanupExpiredTrash(pool, storage) })()
      .catch(() => { app.log.warn('存储清理将在下次重试') }).finally(() => { cleaning = undefined })
  }, 15 * 60 * 1000)
  timer.unref()
  app.addHook('onClose', async () => { clearInterval(timer); await cleaning })
}

// Old thumbnail rows contain no multipart ID and need no remote abort.
const cleanableMultipart = `(status IN ('ACTIVE','INITIALIZING','THUMBNAIL_INITIALIZING')
  OR (status='THUMBNAIL_PENDING' AND created_by IS NOT NULL AND r2_upload_id<>''))`

/** Abort stale incomplete multipart uploads; retain every completed object and thumbnail row. */
export async function cleanupExpiredUploads(pool: Pool, storage: Storage): Promise<void> {
  let cursor: string | null = null
  for (;;) {
    const candidates: { id: string }[] = (await pool.query<{ id: string }>(`SELECT id FROM uploads WHERE
      ${cleanableMultipart} AND updated_at < now()-interval '24 hours'
      AND ($1::uuid IS NULL OR id>$1::uuid) ORDER BY id LIMIT 100`, [cursor])).rows
    if (!candidates.length) break
    for (const candidate of candidates) {
      try {
        await transaction(pool, async client => {
          const upload = (await client.query<UploadRow>(`SELECT * FROM uploads WHERE id=$1 AND
            ${cleanableMultipart} AND updated_at < now()-interval '24 hours' FOR UPDATE SKIP LOCKED`, [candidate.id])).rows[0]
          if (!upload) return
          if (!ownedUploadKey(upload)) throw conflict('对象归属校验失败')
          if (await storage.head(upload.object_key)) return
          if (upload.r2_upload_id) await storage.abortMultipart(upload.object_key, upload.r2_upload_id)
          else await storage.abortMultipartForKey(upload.object_key)
          if (await storage.head(upload.object_key)) return
          await client.query('UPDATE uploads SET status=$2,updated_at=now() WHERE id=$1', [upload.id,
            upload.status.startsWith('THUMBNAIL_') ? 'THUMBNAIL_ABORTED' : 'ABORTED'])
        })
      } catch { /* Keep the row and retry on the next pass. */ }
    }
    cursor = candidates[candidates.length - 1].id
  }
}

/** Archive expired trash batches only; legacy physical-purge markers stay quarantined. */
export async function cleanupExpiredTrash(pool: Pool, _storage: Storage, now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
  let cursor: string | null = null
  for (;;) {
    const rows: { id: string }[] = (await pool.query<{ id: string }>(`SELECT n.id FROM nodes n
      WHERE n.deleted_at <= $1 AND n.trash_batch IS NOT NULL AND n.archived_at IS NULL AND n.purge_started_at IS NULL AND n.purge_root_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id=n.parent_id AND p.deleted_at IS NOT NULL AND p.archived_at IS NULL AND p.trash_batch=n.trash_batch)
        AND ($2::uuid IS NULL OR n.id > $2::uuid)
      ORDER BY n.id LIMIT 100`, [cutoff, cursor])).rows
    if (!rows.length) break
    for (const row of rows) {
      try { await archiveTrashSubtree(pool, row.id, null, 'retention', cutoff) }
      catch { /* Leave records and retry logical archive on the next sweep. */ }
    }
    cursor = rows[rows.length - 1].id
  }
}
