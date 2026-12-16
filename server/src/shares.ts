import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { requireUser, type User } from './auth'
import { ActorAuthorizationError, revalidateActor } from './drive'
import { accessContext, guardPermissions, permission, PolicyBusyError } from './permissions'
import type { Storage } from './storage'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const DURATIONS: Record<string, number> = { '1h': 3_600_000, '1d': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000 }
interface FileRow {
  id: string; owner_id: string; name: string; mime_type: string | null; size_bytes: string | number;
  object_key: string | null; thumbnail_key: string | null; deleted_at: Date | string | null; archived_at: Date | string | null; kind: string
}
interface ShareRow { token: string; share_expires_at: Date | string | null; created_by: string | null }
type ReadMode = 'view' | 'download'
type Reads = Record<ReadMode, boolean>
class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
const missing = () => new HttpError(404, '文件或分享不存在')
const invalidExpiry = () => new HttpError(400, '分享有效期无效')

async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try { await client.query('BEGIN'); const value = await fn(client); await client.query('COMMIT'); return value }
  catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
  finally { client.release() }
}
// A locked session may expire during signing or a slow database operation.
// Match Drive: validate before file locks and again before committing/returning.
async function authenticatedTransaction<T>(pool: Pool, user: User, sessionId: string | null, fn: (client: PoolClient) => Promise<T>, exclusive = false): Promise<T> {
  return transaction(pool, async client => {
    await guardPermissions(client, user, exclusive)
    await revalidateActor(client, user, sessionId)
    const result = await fn(client)
    await revalidateActor(client, user, sessionId)
    return result
  })
}
async function handle(reply: FastifyReply, fn: () => Promise<unknown>): Promise<unknown> {
  try { return await fn() } catch (error) {
    if (error instanceof HttpError || error instanceof ActorAuthorizationError || error instanceof PolicyBusyError) return reply.code(error.status).send({ error: error.message })
    if ((error as { code?: string })?.code === '55P03') return reply.code(409).send({ error: '当前文件正在操作，请稍后重试' })
    return reply.code(502).send({ error: '存储操作暂时失败，请稍后重试' })
  }
}
async function getFile(client: PoolClient, id: string, lock: 'SHARE' | 'UPDATE'): Promise<FileRow> {
  if (!UUID.test(id)) throw missing()
  const node = (await client.query<FileRow>(`SELECT * FROM nodes WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND kind='file' FOR ${lock} NOWAIT`, [id])).rows[0]
  if (!node?.object_key) throw missing()
  return node
}
async function getManageableFile(client: PoolClient, id: string, user: User, lock: 'SHARE' | 'UPDATE') {
  if (!UUID.test(id) || !await permission(client, user, 'shares.manage', { nodeId: id })) throw missing()
  return getFile(client, id, lock)
}
async function actorReads(client: PoolClient, user: User, nodeId: string): Promise<Reads> {
  const view = await permission(client, user, 'files.preview', { nodeId })
  const download = await permission(client, user, 'files.download', { nodeId })
  return { view, download }
}
// A creator never selects another creator's signed link. The owner keeps
// managing the existing historical link if they do not have a signed one.
const actorShare = `FROM shares
  WHERE node_id=$1 AND revoked_at IS NULL AND (created_by=$2 OR (created_by IS NULL AND $2=$3::uuid))
  ORDER BY (created_by IS NULL),created_at,id LIMIT 1`
async function lockActiveOwnerForShareChange(client: PoolClient, ownerId: string): Promise<void> {
  // Match the public-read owner lock: a simultaneous disable/delete must
  // finish first or make this request fail fast before changing any share.
  const owner = (await client.query<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR SHARE NOWAIT', [ownerId])).rows[0]
  if (owner?.status !== 'ACTIVE') throw new HttpError(409, '所属账号已停用或删除，请启用后再创建或修改分享')
}
async function getPublicFile(client: PoolClient, token: string): Promise<{ row: FileRow; shareExpiresAt: Date | string | null; reads: Reads }> {
  if (!TOKEN.test(token)) throw missing()
  const initial = (await client.query<{ node_id: string }>('SELECT node_id FROM shares WHERE token=$1 AND revoked_at IS NULL', [token])).rows[0]
  if (!initial) throw missing()
  // Take node before share, consistently with trash and revocation writers.
  const row = (await client.query<FileRow>("SELECT * FROM nodes WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND kind='file' FOR SHARE NOWAIT", [initial.node_id])).rows[0]
  if (!row?.object_key) throw missing()
  // Hold the owner status lock across signing so disable/delete cannot race it.
  const owner = (await client.query<{ status: string }>('SELECT status FROM users WHERE id=$1 FOR SHARE NOWAIT', [row.owner_id])).rows[0]
  if (owner?.status !== 'ACTIVE') throw missing()
  const share = (await client.query<ShareRow>('SELECT token,share_expires_at,created_by FROM shares WHERE token=$1 AND node_id=$2 AND revoked_at IS NULL FOR SHARE NOWAIT', [token, row.id])).rows[0]
  if (!share) throw missing()
  // Historical links have no creator to revalidate; scope their reads to the
  // owner. A signed link always uses its original creator, never the owner or
  // requesting visitor as a fallback, even if its revocation is not recorded.
  const authority = (await client.query<Reads & { manage: boolean }>(`SELECT
    ($1::uuid IS NULL OR storage_has_permission($1,'shares.manage',$2,$3)) AS manage,
    storage_has_permission(COALESCE($1,$2),'files.preview',$2,$3) AS view,
    storage_has_permission(COALESCE($1,$2),'files.download',$2,$3) AS download`, [share.created_by, row.owner_id, row.id])).rows[0]
  if (authority?.manage !== true || !(authority.view === true || authority.download === true)) throw missing()
  return { row, shareExpiresAt: share.share_expires_at, reads: { view: authority.view === true, download: authority.download === true } }
}
function origin(): string {
  const configured = process.env.PUBLIC_ORIGIN || 'http://localhost:3000'
  const parsed = new URL(configured)
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('PUBLIC_ORIGIN 无效')
  return parsed.origin
}
function shareResponse(share: ShareRow, reads: Reads) {
  const url = `${origin()}/s/${share.token}`
  const fileUrl = reads.view ? `${url}/file` : reads.download ? `${url}/download` : null
  return { url, fileUrl, legacy: share.created_by === null, shareExpiresAt: share.share_expires_at === null ? null : new Date(share.share_expires_at).toISOString() }
}
function requestedExpiry(body: unknown, defaultForever: boolean): Date | null {
  if ((body === undefined || body === null) && defaultForever) return null
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidExpiry()
  const { validity, expiresAt } = body as { validity?: unknown; expiresAt?: unknown }
  if (validity === 'forever') return null
  if (typeof validity === 'string' && Object.prototype.hasOwnProperty.call(DURATIONS, validity)) return new Date(Date.now() + DURATIONS[validity])
  if (validity === 'custom' && typeof expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(expiresAt)) {
    const time = Date.parse(expiresAt)
    if (Number.isFinite(time) && time > Date.now()) return new Date(time)
  }
  throw invalidExpiry()
}
function signingPlan(shareExpiresAt: Date | string | null = null) {
  const now = Date.now()
  const deadline = shareExpiresAt === null ? null : new Date(shareExpiresAt).getTime()
  const remaining = deadline === null ? 600 : Math.min(600, Math.floor((deadline - now) / 1000))
  if (!Number.isFinite(remaining) || remaining < 1) throw missing()
  // SigV4 timestamps have one-second precision; use the same signing time for
  // both URLs and for the JSON expiry, never a later guessed Date.now().
  const signingDate = new Date(Math.floor(now / 1000) * 1000)
  const signedExpiry = signingDate.getTime() + remaining * 1000
  return { options: { expiresIn: remaining, signingDate }, signedExpiry, deadline }
}
function ensureIssuable(plan: ReturnType<typeof signingPlan>) {
  const now = Date.now()
  if (plan.signedExpiry <= now || (plan.deadline !== null && plan.deadline - now < 1000)) throw missing()
}
async function urls(storage: Storage, row: FileRow, reads: Reads, plan: ReturnType<typeof signingPlan>) {
  const name = row.name
  const mime = row.mime_type ?? 'application/octet-stream'
  const [viewUrl, downloadUrl] = await Promise.all([
    reads.view ? storage.presignGet(row.object_key!, name, 'view', mime, plan.options) : null,
    reads.download ? storage.presignGet(row.object_key!, name, 'download', mime, plan.options) : null,
  ])
  ensureIssuable(plan)
  return { viewUrl, downloadUrl, expiresAt: new Date(plan.signedExpiry).toISOString() }
}

export async function registerShares(app: FastifyInstance, pool: Pool, storage: Storage): Promise<void> {
  app.get('/api/files/:id/access', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => {
      const { body, plan } = await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const nodeId = (req.params as { id: string }).id
        if (!UUID.test(nodeId)) throw missing()
        const reads = await actorReads(client, user, nodeId)
        if (!reads.view && !reads.download) throw missing()
        const row = await getFile(client, nodeId, 'SHARE')
        const plan = signingPlan()
        const signed = await urls(storage, row, reads, plan)
        const thumbnailUrl = reads.view && row.thumbnail_key ? await storage.presignGet(row.thumbnail_key, 'thumbnail.jpg', 'view', 'image/jpeg', plan.options) : null
        return { body: { ...signed, thumbnailUrl }, plan }
      })
      ensureIssuable(plan)
      return body
    })
  })

  // Deleted items are a private preview surface, never the public or download signer.
  for (const archived of [false,true]) {
    const action=archived ? 'archive.list' : 'trash.list'
    const route=archived ? '/api/admin/deleted-files/:id/preview' : '/api/trash/:id/preview'
    app.get(route,async (req,reply)=>{
      reply.header('Cache-Control','no-store')
      const user=requireUser(req,reply); if (!user) return reply
      return handle(reply,async ()=>{
        const {body,plan}=await authenticatedTransaction(pool,user,req.authSessionId,async client=>{
          const id=(req.params as {id:string}).id
          const thumbnailOnly=(req.query as {thumbnail?:unknown}).thumbnail==='1'
          if (!UUID.test(id)) throw missing()
          if (!await permission(client,user,action,{nodeId:id})) {
            if (archived && !(await accessContext(client,user)).globalActions.includes('archive.view')) {
              throw new HttpError(403,'没有查看归档的权限')
            }
            throw missing()
          }
          if (!await permission(client,user,'files.preview',{nodeId:id})) throw missing()
          const state=archived ? 'archived_at IS NOT NULL' : 'deleted_at IS NOT NULL AND archived_at IS NULL'
          const row=(await client.query<FileRow>(`SELECT * FROM nodes WHERE id=$1 AND ${state}
            AND kind='file' AND object_key IS NOT NULL AND purge_started_at IS NULL AND purge_root_id IS NULL
            FOR SHARE NOWAIT`,[id])).rows[0]
          if (!row?.object_key) throw missing()
          const plan=signingPlan()
          const thumbnailUrl=row.thumbnail_key
            ? await storage.presignGet(row.thumbnail_key,'thumbnail.jpg','view','image/jpeg',plan.options) : null
          if (thumbnailOnly) return {body:{thumbnailUrl},plan}
          const viewUrl=await storage.presignGet(row.object_key,row.name,'view',row.mime_type??'application/octet-stream',plan.options)
          return {body:{viewUrl,thumbnailUrl,expiresAt:new Date(plan.signedExpiry).toISOString()},plan}
        })
        ensureIssuable(plan)
        return body
      })
    })
  }

  app.get('/api/files/:id/share', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const row = await getManageableFile(client, (req.params as { id: string }).id, user, 'SHARE')
      const share = (await client.query<ShareRow>(`SELECT token,share_expires_at,created_by ${actorShare} FOR SHARE NOWAIT`, [row.id, user.id, row.owner_id])).rows[0]
      return { share: share ? shareResponse(share, await actorReads(client, user, row.id)) : null }
    }))
  })

  app.post('/api/files/:id/share', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const expiresAt = requestedExpiry(req.body, true)
      const row = await getManageableFile(client, (req.params as { id: string }).id, user, 'UPDATE')
      await lockActiveOwnerForShareChange(client, row.owner_id)
      const reads = await actorReads(client, user, row.id)
      if (!reads.view && !reads.download) throw new HttpError(403, '创建分享需要文件预览或下载权限')
      let share = (await client.query<ShareRow>(`SELECT token,share_expires_at,created_by ${actorShare}`, [row.id, user.id, row.owner_id])).rows[0]
      if (!share) {
        const token = randomBytes(32).toString('base64url')
        share = (await client.query<ShareRow>('INSERT INTO shares(id,node_id,token,share_expires_at,created_by) VALUES($1,$2,$3,$4,$5) RETURNING token,share_expires_at,created_by', [randomUUID(), row.id, token, expiresAt, user.id])).rows[0]
      }
      return shareResponse(share, reads)
    }))
  })

  app.patch('/api/files/:id/share', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const expiresAt = requestedExpiry(req.body, false)
      const row = await getManageableFile(client, (req.params as { id: string }).id, user, 'UPDATE')
      await lockActiveOwnerForShareChange(client, row.owner_id)
      const share = (await client.query<ShareRow>(`UPDATE shares SET share_expires_at=$4
        WHERE id=(SELECT id ${actorShare}) RETURNING token,share_expires_at,created_by`, [row.id, user.id, row.owner_id, expiresAt])).rows[0]
      if (!share) throw missing()
      return shareResponse(share, await actorReads(client, user, row.id))
    }))
  })

  app.delete('/api/files/:id/share', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = requireUser(req, reply); if (!user) return reply
    return handle(reply, async () => authenticatedTransaction(pool, user, req.authSessionId, async client => {
      const row = await getManageableFile(client, (req.params as { id: string }).id, user, 'UPDATE')
      // Revoke the actor's signed link first. Historical cleanup is available
      // to the owner or builtin admin only when no own signed link is selected.
      await client.query(`UPDATE shares SET revoked_at=now(),revoked_reason='MANUAL'
        WHERE node_id=$1 AND revoked_at IS NULL AND (created_by=$2 OR (created_by IS NULL AND $3 AND NOT EXISTS (
          SELECT 1 FROM shares own WHERE own.node_id=$1 AND own.created_by=$2 AND own.revoked_at IS NULL
        )))`, [row.id, user.id, user.id === row.owner_id || user.role === 'ADMIN'])
      return { ok: true }
    }, true))
  })

  app.get('/api/public/shares/:token', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return handle(reply, async () => {
      const result = await transaction(pool, async client => {
        await guardPermissions(client)
        const { row, shareExpiresAt, reads } = await getPublicFile(client, (req.params as { token: string }).token)
        const plan = signingPlan(shareExpiresAt)
        const body = { name: row.name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), ...await urls(storage, row, reads, plan), shareExpiresAt: shareExpiresAt === null ? null : new Date(shareExpiresAt).toISOString() }
        return { body, plan }
      })
      // A slow commit may consume the remaining lifetime after signing.
      ensureIssuable(result.plan)
      return result.body
    })
  })

  const redirect = (mode: ReadMode) => async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    return handle(reply, async () => {
      const { target, plan } = await transaction(pool, async client => {
        await guardPermissions(client)
        const { row, shareExpiresAt, reads } = await getPublicFile(client, (req.params as { token: string }).token)
        if (!reads[mode]) throw missing()
        const plan = signingPlan(shareExpiresAt)
        const target = await storage.presignGet(row.object_key!, row.name, mode, row.mime_type ?? 'application/octet-stream', plan.options)
        ensureIssuable(plan)
        return { target, plan }
      })
      ensureIssuable(plan)
      return reply.redirect(target, 302)
    })
  }
  app.get('/s/:token/file', redirect('view'))
  app.get('/s/:token/download', redirect('download'))
}
