import Fastify from 'fastify'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applyFixtureMigrations } from './drive-migrations'
import { registerDrive } from '../src/drive'
import { registerUploads } from '../src/uploads'
import { registerShares } from '../src/shares'
import type { Storage } from '../src/storage'

export type Media = { id: string; key: string; uploadId: string }
export class RetentionStorage {
  objects = new Map<string, { sizeBytes: number; contentType: string }>()
  pending = new Map<string, { key: string; mime: string }>()
  deletes = 0
  aborts = 0
  headError = false
  async createMultipart(key: string, mime: string) { const id = randomUUID(); this.pending.set(id, { key, mime }); return id }
  async presignPart() { return 'https://storage.invalid/part' }
  async listParts() { return [{ partNumber: 1, eTag: '"fixture"', sizeBytes: 100 }] }
  async completeMultipart(key: string, id: string) { const p = this.pending.get(id); if (!p) throw new Error('missing fixture'); this.objects.set(key, { sizeBytes: 100, contentType: p.mime }); this.pending.delete(id) }
  async abortMultipart(_key: string, id: string) { this.aborts++; this.pending.delete(id) }
  async abortMultipartForKey(key: string) { this.aborts++; for (const [id, item] of this.pending) if (item.key === key) this.pending.delete(id) }
  async head(key: string) { if (this.headError) throw new Error('fixture head failure'); return this.objects.get(key) ?? null }
  async deleteObjects(_keys: string[]) { this.deletes++; throw new Error('R2 deletion is forbidden') }
  async presignThumbnail() { return { url: 'https://storage.invalid/put', headers: { 'Content-Type': 'image/jpeg' } } }
  async presignGet(_key: string, _name: string, mode: string) { return `https://storage.invalid/${mode}` }
}

export async function retentionFixture() {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('TEST_DATABASE_URL is required')
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname)) throw new Error('isolated test database required')
  const schema = `retention_test_${randomUUID().replace(/-/g, '')}`
  const root = new Pool({ connectionString: url, max: 1 })
  await root.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
  const storage = new RetentionStorage()
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 })
  const users = {
    admin: { id: randomUUID(), username: 'admin-fixture', role: 'ADMIN' as const },
    owner: { id: randomUUID(), username: 'owner-fixture', role: 'USER' as const },
    other: { id: randomUUID(), username: 'other-fixture', role: 'USER' as const },
    deleted: { id: randomUUID(), username: 'deleted-fixture', role: 'USER' as const },
  }
  try {
    await applyFixtureMigrations(pool)
    const migrations = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='nodes' AND column_name='archived_at'")
    if (!migrations.rowCount) throw new Error('migration 003 is required before retention tests')
    for (const user of Object.values(users)) {
      const status = user === users.deleted ? 'DELETED' : 'ACTIVE'
      await pool.query('INSERT INTO users(id,username,password_hash,role,role_id,status) VALUES($1,$2,$3,$4,(SELECT id FROM roles WHERE system_key=$4),$5)', [user.id, user.username, 'fixture', user.role, status])
    }
    const sessionIds = new Map<string, string>()
    for (const user of Object.values(users)) {
      const id = randomUUID(); sessionIds.set(user.id, id)
      await pool.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,'fixture',now()+interval '1 day')", [id,user.id])
    }
    app.decorateRequest('user', null)
    app.decorateRequest('authSessionId', null)
    app.addHook('onRequest', async req => {
      const who = req.headers['x-test-user']
      req.user = who === 'admin' ? users.admin : who === 'owner' ? users.owner : who === 'other' ? users.other : null
      req.authSessionId = req.user ? sessionIds.get(req.user.id)! : null
    })
    await registerDrive(app, pool)
    await registerUploads(app, pool, storage as unknown as Storage)
    await registerShares(app, pool, storage as unknown as Storage)
    await app.ready()
    return {
      app, pool, storage, users,
      async folder(ownerId = users.owner.id, parentId: string | null = null) {
        const id = randomUUID()
        await pool.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name) VALUES($1,$2,$3,'folder',$4)", [id, ownerId, parentId, `folder-${id}`])
        return id
      },
      async file(ownerId = users.owner.id, parentId: string | null = null, name?: string): Promise<Media> {
        const id = randomUUID(), uploadId = randomUUID()
        const key = `self-storage/v1/objects/${ownerId}/${uploadId}/${randomUUID()}`
        const filename = name ?? `file-${id}.jpg`
        await pool.query("INSERT INTO nodes(id,owner_id,parent_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,$3,'file',$4,'image/jpeg',100,$5)", [id, ownerId, parentId, filename, key])
        await pool.query("INSERT INTO uploads(id,owner_id,parent_id,filename,mime_type,size_bytes,object_key,r2_upload_id,status,node_id) VALUES($1,$2,$3,$4,'image/jpeg',100,$5,'fixture','COMPLETED',$6)", [uploadId, ownerId, parentId, filename, key, id])
        storage.objects.set(key, { sizeBytes: 100, contentType: 'image/jpeg' })
        return { id, key, uploadId }
      },
      async share(nodeId: string, expiresAt: Date | null = null, revokedAt: Date | null = null) {
        const token = randomBytes(32).toString('base64url')
        await pool.query('INSERT INTO shares(id,node_id,token,share_expires_at,revoked_at) VALUES($1,$2,$3,$4,$5)', [randomUUID(), nodeId, token, expiresAt, revokedAt])
        return token
      },
      async close() { await app.close(); await pool.end(); await root.query(`DROP SCHEMA "${schema}" CASCADE`); await root.end() },
    }
  } catch (error) {
    await app.close().catch(() => {})
    await pool.end().catch(() => {})
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
    await root.end().catch(() => {})
    throw error
  }
}
