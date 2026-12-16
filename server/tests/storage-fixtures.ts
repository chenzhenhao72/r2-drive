import Fastify from 'fastify'
import { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { registerUploads } from '../src/uploads'
import { registerShares } from '../src/shares'
import { registerDrive } from '../src/drive'
import type { Storage } from '../src/storage'
import { applyFixtureMigrations } from './drive-migrations'

// Advisory locks are database-wide, not schema-scoped: independent test
// workers must not reuse owner identifiers across their isolated schemas.
export const owner = { id: randomUUID(), username: 'owner', role: 'USER' as const }
export const other = { id: randomUUID(), username: 'other', role: 'USER' as const }
export const admin = { id: randomUUID(), username: 'admin', role: 'ADMIN' as const }
export const SMALL = 100
export const PART = 16 * 1024 * 1024

type Part = { partNumber: number; eTag: string; sizeBytes: number }
export class MemoryStorage {
  pending = new Map<string, { key: string; mime: string; parts: Part[] }>()
  objects = new Map<string, { sizeBytes: number; contentType: string }>()
  completeCalls = 0
  listCalls = 0
  abortCalls = 0
  failDelete = false
  failAfterDeletes: number | null = null
  afterDelete?: () => void
  afterComplete?: () => void
  beforeDelete?: () => Promise<void>
  beforeList?: () => Promise<void>
  afterList?: (call: number, upload: { key: string; mime: string; parts: Part[] }) => void
  failAbort = false
  failCreateAfterRegister = false
  failListError?: Error
  failHeadError?: Error
  headCalls = 0
  deleteCalls = 0
  headOverride: { sizeBytes: number; contentType: string } | null = null

  async createMultipart(key: string, mime: string) {
    const id = randomUUID()
    this.pending.set(id, { key, mime, parts: [] })
    if (this.failCreateAfterRegister) throw new Error('create response lost')
    return id
  }
  async presignPart() { return 'https://storage.invalid/part' }
  async listParts(_key: string, id: string) {
    await this.beforeList?.()
    if (this.failListError) throw this.failListError
    const upload = this.pending.get(id)
    if (!upload) throw Object.assign(new Error('missing'), { name: 'NoSuchUpload' })
    const result = upload.parts.map(part => ({ ...part }))
    this.listCalls++
    this.afterList?.(this.listCalls, upload)
    return result
  }
  async completeMultipart(key: string, id: string, _parts: { partNumber: number; eTag: string }[]) {
    this.completeCalls++
    const upload = this.pending.get(id)
    if (!upload) throw Object.assign(new Error('missing'), { name: 'NoSuchUpload' })
    this.objects.set(key, { sizeBytes: upload.parts.reduce((a, b) => a + b.sizeBytes, 0), contentType: upload.mime })
    this.pending.delete(id)
    this.afterComplete?.()
  }
  async abortMultipart(_key: string, id: string) {
    this.abortCalls++
    if (this.failAbort) throw new Error('abort failed')
    this.pending.delete(id)
  }
  async abortMultipartForKey(key: string) {
    if (this.failAbort) throw new Error('abort failed')
    for (const [id, upload] of this.pending) if (upload.key === key) this.pending.delete(id)
  }
  async presignThumbnail() { return { url: 'https://storage.invalid/thumb', headers: { 'Content-Type': 'image/jpeg' } } }
  async head(key: string) {
    this.headCalls++
    if (this.failHeadError) throw this.failHeadError
    return this.headOverride ?? this.objects.get(key) ?? null
  }
  async deleteObjects(keys: string[]) {
    this.deleteCalls++
    throw new Error(`unexpected physical object deletion (${keys.length} keys)`)
  }
  async presignGet(_key: string, _name: string, mode: string) { return `https://storage.invalid/${mode}` }
}

export async function fixture() {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('TEST_DATABASE_URL is required')
  const host = new URL(url).hostname
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) throw new Error('test database must be local')
  const schema = `r2_test_${randomUUID().replace(/-/g, '')}`
  const root = new Pool({ connectionString: url, max: 1 })
  try { await root.query(`CREATE SCHEMA ${schema}`) }
  catch (error) { await root.end(); throw error }
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4 })
  const storage = new MemoryStorage()
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 })
  try {
  await applyFixtureMigrations(pool)
  for (const u of [owner, other, admin]) await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)', [u.id, u.username, 'fixture', u.role])
  const sessionIds = new Map<string, string>()
  for (const u of [owner, other, admin]) {
    const id = randomUUID(); sessionIds.set(u.id, id)
    await pool.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'fixture',now()+interval '1 day')", [id,u.id])
  }
  app.decorateRequest('user', null)
  app.decorateRequest('authSessionId', null)
  app.addHook('onRequest', async req => {
    const who = req.headers['x-test-user']
    req.user = who === 'owner' ? owner : who === 'other' ? other : who === 'admin' ? admin : null
    req.authSessionId = req.user ? sessionIds.get(req.user.id)! : null
  })
  await registerDrive(app, pool)
  await registerUploads(app, pool, storage as unknown as Storage)
  await registerShares(app, pool, storage as unknown as Storage)
  await app.ready()
  return {
    app, pool, storage,
    async addFolder(userId = owner.id, parentId: string | null = null, deleted = false) {
      const id = randomUUID()
      await pool.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name,deleted_at,trash_batch) VALUES($1,$2,$3,'folder',$4,CASE WHEN $5 THEN now() ELSE NULL END,CASE WHEN $5 THEN $6::uuid ELSE NULL END)", [id, userId, parentId, `folder-${id}`, deleted, randomUUID()])
      return id
    },
    async addFile(userId = owner.id, parentId: string | null = null, deleted = false) {
      const id = randomUUID(); const uploadId = randomUUID(); const key = `self-storage/v1/objects/${userId}/${uploadId}/${randomUUID()}`
      await pool.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key,deleted_at,trash_batch) VALUES($1,$2,$3,'file',$4,'image/jpeg',100,$5,CASE WHEN $6 THEN now() ELSE NULL END,CASE WHEN $6 THEN $7::uuid ELSE NULL END)", [id, userId, parentId, `file-${id}.jpg`, key, deleted, randomUUID()])
      await pool.query("INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id) VALUES($1,$2,$3,$4,'image/jpeg',100,$5,'','COMPLETED',$6)", [uploadId, userId, parentId, `file-${id}.jpg`, key, id])
      storage.objects.set(key, { sizeBytes: 100, contentType: 'image/jpeg' })
      return { id, key }
    },
    async close() { await app.close(); await pool.end(); await root.query(`DROP SCHEMA ${schema} CASCADE`); await root.end() },
  }
  } catch (error) {
    await app.close().catch(() => {})
    await pool.end().catch(() => {})
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await root.end().catch(() => {})
    throw error
  }
}
