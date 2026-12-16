import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { applyFixtureMigrations } from './drive-migrations'
import { registerAuth } from '../src/auth'
import { registerAdmin } from '../src/admin'
import { registerDrive } from '../src/drive'
import { registerShares } from '../src/shares'
import { registerUploads } from '../src/uploads'

const databaseUrl = process.env.TEST_DATABASE_URL
for (const kind of ['folder','upload','share'] as const) {
  test(`a ${kind} request authorized before disable cannot mutate afterward`, { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
    const schema = `stale_storage_${randomBytes(8).toString('hex')}`
    const host = new Pool({ connectionString: databaseUrl })
    await host.query(`CREATE SCHEMA "${schema}"`)
    const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    const user = randomUUID(), admin = randomUUID(), node = randomUUID()
    const password = randomBytes(24).toString('base64url')
    process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
    process.env.COOKIE_SECURE = 'false'
    let mark!: () => void, release!: () => void
    const reached = new Promise<void>(resolve => { mark = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const app = Fastify()
    try {
      await applyFixtureMigrations(pool)
      const hash = await argon2.hash(password)
      await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'admin',$3,'ADMIN'),($2,'person',$3,'USER')", [admin,user,hash])
      await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file','original.jpg','image/jpeg',100,$3)", [node,user,randomUUID()])
      await registerAuth(app, pool)
      await registerAdmin(app, pool)
      app.addHook('preHandler', async req => { if (req.headers['x-test-gated'] === 'yes') { mark(); await gate } })
      await registerDrive(app, pool)
      const storage = { createMultipart: async () => 'fixture', presignGet: async () => 'https://objects.invalid/short' }
      await registerUploads(app, pool, storage as never)
      await registerShares(app, pool, storage as never)
      async function headers(username: string) {
        const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
        assert.equal(login.statusCode, 200)
        return { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
      }
      const ah = await headers('admin'), uh = { ...await headers('person'), 'x-test-gated': 'yes' }
      const pending = kind === 'folder'
        ? app.inject({ method: 'POST', url: '/api/folders', headers: uh, payload: { name: 'late-folder', parentId: null } })
        : kind === 'upload'
          ? app.inject({ method: 'POST', url: '/api/uploads', headers: uh, payload: { filename: 'late.jpg', mimeType: 'image/jpeg', sizeBytes: 100, parentId: null } })
          : app.inject({ method: 'POST', url: `/api/files/${node}/share`, headers: uh })
      await reached
      assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${user}`, headers: ah, payload: { status: 'DISABLED' } })).statusCode, 200)
      release()
      assert.ok((await pending).statusCode >= 400)
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM nodes WHERE owner_id=$1 AND name='late-folder'", [user])).rows[0].n, 0)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM uploads WHERE owner_id=$1', [user])).rows[0].n, 0)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM shares WHERE node_id=$1', [node])).rows[0].n, 0)
    } finally {
      release()
      await app.close()
      await pool.end()
      await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await host.end()
    }
  })
}
