/* Local, disposable API fixture for browser tests. Never used by deployment. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID, createHash } from 'node:crypto'
import { Pool } from 'pg'
import { Readable } from 'node:stream'
import argon2 from 'argon2'

async function main() {

const testUrl = process.env.TEST_DATABASE_URL
if (!testUrl) throw new Error('TEST_DATABASE_URL is required')
const parsed = new URL(testUrl)
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname) || parsed.pathname !== '/self_storage_test') {
  throw new Error('Browser fixture requires the dedicated local self_storage_test database')
}
const schema = `browser_${randomUUID().replace(/-/g, '')}`
const root = new Pool({ connectionString: testUrl })
await root.query(`CREATE SCHEMA ${schema}`)
parsed.searchParams.set('options', `-c search_path=${schema}`)
process.env.DATABASE_URL = parsed.toString()
process.env.PUBLIC_ORIGIN = 'http://127.0.0.1:4179'
process.env.COOKIE_SECURE = 'false'
process.env.ADMIN_INITIAL_PASSWORD = 'Admin-Fixture-2026!'
process.env.DEMO_INITIAL_PASSWORD = 'Demo-Fixture-2026!'

interface Upload { key: string; mime: string; parts: Map<number, {bytes: Buffer; eTag: string}> }
interface ObjectData { bytes: Buffer; mime: string }
const uploads = new Map<string, Upload>()
const objects = new Map<string, ObjectData>()
const thumbnails = new Map<string, {key: string; size: number}>()
let fixtureOrigin = ''

function cors(req: IncomingMessage, res: ServerResponse) {
  if (req.headers.origin === process.env.PUBLIC_ORIGIN) res.setHeader('Access-Control-Allow-Origin', process.env.PUBLIC_ORIGIN)
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Range')
  res.setHeader('Access-Control-Expose-Headers', 'ETag,Content-Length,Content-Range,Accept-Ranges')
  res.setHeader('Vary', 'Origin')
}
async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of req) {
    const part = Buffer.from(chunk); size += part.length
    if (size > 32 * 1024 * 1024) throw new Error('fixture request too large')
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}
const mockHttp = createServer((req, res) => {
  void (async () => {
    cors(req, res)
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const route = url.pathname.split('/').filter(Boolean)
    if (req.method === 'PUT' && route[0] === 'part' && route.length === 3) {
      const upload = uploads.get(route[1]); const number = Number(route[2]);
      if (!upload || !Number.isInteger(number) || number < 1) { res.writeHead(404); res.end(); return }
      const bytes = await body(req)
      const eTag = `"${createHash('md5').update(bytes).digest('hex')}"`
      upload.parts.set(number, {bytes, eTag}); res.setHeader('ETag', eTag); res.writeHead(200); res.end(); return
    }
    if (req.method === 'PUT' && route[0] === 'thumbnail' && route.length === 2) {
      const target = thumbnails.get(route[1]); if (!target) { res.writeHead(404); res.end(); return }
      const bytes = await body(req)
      if (bytes.length !== target.size) { res.writeHead(400); res.end(); return }
      objects.set(target.key, {bytes, mime: 'image/jpeg'}); res.writeHead(200); res.end(); return
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && route[0] === 'object' && route.length === 2) {
      const obj = objects.get(decodeURIComponent(route[1])); if (!obj) { res.writeHead(404); res.end(); return }
      res.setHeader('Content-Type', obj.mime); res.setHeader('Accept-Ranges', 'bytes'); res.setHeader('Cache-Control', 'no-store')
      if (url.searchParams.get('download') === '1') res.setHeader('Content-Disposition', 'attachment; filename="download"')
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
      if (range) {
        const start = Number(range[1]); const end = Math.min(range[2] ? Number(range[2]) : obj.bytes.length - 1, obj.bytes.length - 1)
        if (start > end) { res.writeHead(416); res.end(); return }
        const slice = obj.bytes.subarray(start, end + 1)
        res.setHeader('Content-Range', `bytes ${start}-${end}/${obj.bytes.length}`); res.setHeader('Content-Length', slice.length)
        res.writeHead(206); res.end(req.method === 'HEAD' ? undefined : slice); return
      }
      res.setHeader('Content-Length', obj.bytes.length); res.writeHead(200); res.end(req.method === 'HEAD' ? undefined : obj.bytes); return
    }
    res.writeHead(404); res.end()
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
})
await new Promise<void>(resolve => mockHttp.listen(0, '127.0.0.1', () => resolve()))
const address = mockHttp.address()
if (!address || typeof address === 'string') throw new Error('fixture listener unavailable')
fixtureOrigin = `http://127.0.0.1:${address.port}`
process.env.R2_ENDPOINT = fixtureOrigin

class MockStorage {
  async createMultipart(key: string, mime: string) { const id = randomUUID(); uploads.set(id, {key, mime, parts: new Map()}); return id }
  async presignPart(_key: string, id: string, number: number) { return `${fixtureOrigin}/part/${id}/${number}` }
  async listParts(_key: string, id: string) {
    const upload = uploads.get(id); if (!upload) throw Object.assign(new Error('missing'), {name:'NoSuchUpload'})
    return [...upload.parts.entries()].map(([partNumber, part]) => ({partNumber, eTag: part.eTag, sizeBytes: part.bytes.length})).sort((a,b) => a.partNumber - b.partNumber)
  }
  async completeMultipart(key: string, id: string, parts: {partNumber:number; eTag:string}[]) {
    const upload = uploads.get(id); if (!upload || upload.key !== key) throw Object.assign(new Error('missing'), {name:'NoSuchUpload'})
    const buffers = parts.map(part => { const found = upload.parts.get(part.partNumber); if (!found || found.eTag !== part.eTag) throw new Error('part mismatch'); return found.bytes })
    objects.set(key, {bytes:Buffer.concat(buffers), mime:upload.mime}); uploads.delete(id)
  }
  async abortMultipart(_key: string, id: string) { uploads.delete(id) }
  async abortMultipartForKey(key: string) { for (const [id, upload] of uploads) if (upload.key === key) uploads.delete(id) }
  async head(key: string) { const obj=objects.get(key); return obj ? {sizeBytes:obj.bytes.length,contentType:obj.mime} : null }
  async presignThumbnail(key: string, size: number) { const id=randomUUID(); thumbnails.set(id,{key,size}); return {url:`${fixtureOrigin}/thumbnail/${id}`,headers:{'Content-Type':'image/jpeg'}} }
  async presignGet(key: string, _name: string, mode: string) { return `${fixtureOrigin}/object/${encodeURIComponent(key)}${mode === 'download' ? '?download=1' : ''}` }
  async deleteObjects(keys: string[]) { for (const key of keys) objects.delete(key) }
  async deleteObject(key: string) {
    if (!key.startsWith('chat-media/')) throw new Error('fixture chat bucket boundary')
    objects.delete(key)
  }
  async openRead(key: string, range?: string) {
    const obj=objects.get(key)
    if (!obj) return null
    const selected = range?.match(/^bytes=(\d+)-(\d+)$/)
    const data = selected ? obj.bytes.subarray(Number(selected[1]),Number(selected[2])+1) : obj.bytes
    return {body:Readable.from([data]),sizeBytes:data.length,
      ...(selected ? {contentRange:`bytes ${selected[1]}-${selected[2]}/${obj.bytes.length}`} : {})}
  }
}

const { initializeDatabase, pool } = await import('../server/src/db')
const { createApp } = await import('../server/src/app')
await initializeDatabase()
await pool.query('INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',[
  randomUUID(), 'outsider', await argon2.hash('Outsider-Fixture-2026!'), 'ADMIN',
])
const v2=process.env.CHAT_E2E_V2==='1'
if(v2) process.env.CHAT_V2_USERS='demo,reference-member,outsider'
const referenceOnly=process.env.CHAT_E2E_REFERENCE_ONLY==='1'||v2
if(referenceOnly) {
  await pool.query(`INSERT INTO users(id,username,password_hash,role,role_id)
    SELECT $1,$2,$3,'USER',id FROM roles WHERE system_key='USER'`,[
    randomUUID(),'reference-member',await argon2.hash('Reference-Member-Fixture-2026!'),
  ])
}
const app = await createApp({db:pool,storage:new MockStorage(),chatStore:referenceOnly?null:new MockStorage(),chatEnabled:true,chatCleanup:true,r2Origin:fixtureOrigin,serveStatic:true})
if(v2) app.get('/fixture/storage-counts',async()=>({objects:objects.size,uploads:uploads.size,thumbnails:thumbnails.size,
  driveNodes:(await pool.query('SELECT count(*)::int AS n FROM nodes')).rows[0].n,
  chatLedger:(await pool.query('SELECT count(*)::int AS n FROM chat_attachments')).rows[0].n}))
await app.listen({host:'127.0.0.1',port:4179})
console.log('BROWSER_FIXTURE_READY http://127.0.0.1:4179')
let closing = false
async function close() {
  if (closing) return; closing = true
  await app.close(); await pool.end(); await new Promise<void>(resolve => mockHttp.close(() => resolve()))
  await root.query(`DROP SCHEMA ${schema} CASCADE`); await root.end(); process.exit(0)
}
process.on('SIGINT', () => { void close() }); process.on('SIGTERM', () => { void close() })

}
void main().catch((error: unknown) => { console.error('BROWSER_FIXTURE_FAILED', error instanceof Error ? error.name : 'unknown'); process.exitCode = 1 })
