import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { applyFixtureMigrations } from './drive-migrations'

const databaseUrl = process.env.TEST_DATABASE_URL

test('disable pauses historical shares but revokes signed shares; delete and restore retain the object and owner', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  const schema = `share_auth_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  const password = randomBytes(24).toString('base64url')
  const adminId = randomUUID(), userId = randomUUID(), nodeId = randomUUID(), shareId = randomUUID()
  const newNodeId = randomUUID()
  const key = randomUUID(), token = randomBytes(32).toString('base64url')
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    await applyFixtureMigrations(pool)
    const hash = await argon2.hash(password)
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES($1,'admin',$3,'ADMIN'),($2,'owner',$3,'USER')", [adminId,userId,hash])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,object_key) VALUES($1,$2,'file','photo.jpg','image/jpeg',$3)", [nodeId,userId,key])
    await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,object_key) VALUES($1,$2,'file','new-photo.jpg','image/jpeg',$3)", [newNodeId,userId,randomUUID()])
    await pool.query('INSERT INTO shares(id,node_id,token) VALUES($1,$2,$3)', [shareId,nodeId,token])
    app = await createApp({ db: pool, storage: { presignGet: async () => 'https://objects.invalid/short-lived' }, serveStatic: false })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password } })
    assert.equal(login.statusCode, 200)
    const headers = { cookie: String(login.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': login.json().csrfToken as string }
    const ownerLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password } })
    assert.equal(ownerLogin.statusCode, 200)
    const ownerHeaders = { cookie: String(ownerLogin.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': ownerLogin.json().csrfToken as string }
    const newShare = await app.inject({ method: 'POST', url: `/api/files/${newNodeId}/share`, headers: ownerHeaders })
    assert.equal(newShare.statusCode, 200)
    const newToken = new URL(newShare.json().url).pathname.split('/').pop()
    const publicShare = () => app!.inject({ method: 'GET', url: `/api/public/shares/${token}` })
    assert.equal((await publicShare()).statusCode, 200)
    assert.equal((await app.inject(`/s/${newToken}/download`)).statusCode, 302)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${userId}`, headers, payload: { status: 'DISABLED' } })).statusCode, 200)
    assert.equal((await publicShare()).statusCode, 404)
    assert.equal((await pool.query('SELECT revoked_at FROM shares WHERE id=$1', [shareId])).rows[0].revoked_at, null)
    assert.equal((await pool.query('SELECT revoked_reason FROM shares WHERE token=$1', [newToken])).rows[0].revoked_reason, 'PERMISSION_REVOKED')
    assert.equal((await app.inject(`/s/${newToken}/download`)).statusCode, 404)
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/admin/users/${userId}`, headers, payload: { status: 'ACTIVE' } })).statusCode, 200)
    assert.equal((await publicShare()).statusCode, 200)
    assert.equal((await app.inject(`/s/${newToken}/download`)).statusCode, 404)
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/admin/users/${userId}`, headers })).statusCode, 200)
    assert.equal((await publicShare()).statusCode, 404)
    assert.equal((await app.inject({ method: 'POST', url: `/api/admin/users/${userId}/restore`, headers, payload: { password: randomBytes(24).toString('base64url') } })).statusCode, 200)
    assert.equal((await publicShare()).statusCode, 404)
    const preserved = (await pool.query('SELECT owner_id,object_key FROM nodes WHERE id=$1', [nodeId])).rows[0]
    assert.ok(preserved.owner_id === userId && preserved.object_key === key)
    const share = (await pool.query('SELECT revoked_at,revoked_reason FROM shares WHERE id=$1', [shareId])).rows[0]
    assert.ok(share.revoked_at)
    assert.equal(share.revoked_reason, 'USER_DELETED')
  } finally {
    await app?.close()
    await pool.end()
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
  }
})
