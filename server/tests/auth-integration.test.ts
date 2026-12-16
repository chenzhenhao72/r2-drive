import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import * as argon2 from 'argon2'
import { createApp } from '../src/app'
import { applyFixtureMigrations } from './drive-migrations'

const databaseUrl = process.env.TEST_DATABASE_URL

test('full app preserves access controls and suspends shares across concurrent trash and restore', { skip: !databaseUrl && 'TEST_DATABASE_URL must point to an isolated PostgreSQL database' }, async () => {
  const schema = `fullapp_test_${randomBytes(8).toString('hex')}`
  const owner = new Pool({ connectionString: databaseUrl })
  await owner.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
  const password = randomBytes(24).toString('base64url')
  const alice = randomUUID(), bob = randomUUID()
  process.env.PUBLIC_ORIGIN = 'http://localhost:3000'
  process.env.COOKIE_SECURE = 'false'
  const storage = { presignGet: async () => 'https://objects.invalid/temporary' }
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    await applyFixtureMigrations(pool)
    const hash = await argon2.hash(password)
    await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES ($1,'alice',$3,'USER'),($2,'bob',$3,'USER')", [alice,bob,hash])
    app = await createApp({ db: pool, storage, serveStatic: false })
    async function login(username: string) {
      const response = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
      assert.equal(response.statusCode, 200)
      return { cookie: String(response.headers['set-cookie']).split(';', 1)[0], 'x-csrf-token': response.json().csrfToken as string }
    }
    const own = await login('alice'), other = await login('bob')
    for (let i = 0; i < 5; i++) {
      const id = randomUUID()
      await pool.query("INSERT INTO nodes(id,owner_id,kind,name,mime_type,size_bytes,object_key) VALUES($1,$2,'file',$3,'image/jpeg',123,$4)", [id,alice,`image-${i}.jpg`, randomBytes(24).toString('hex')])
      assert.equal((await app.inject({ method: 'GET', url: `/api/files/${id}/access`, headers: other })).statusCode, 404)
      const [share, firstTrash] = await Promise.all([
        app.inject({ method: 'POST', url: `/api/files/${id}/share`, headers: own }),
        app.inject({ method: 'POST', url: '/api/files/trash', headers: own, payload: { ids: [id] } }),
      ])
      let trash = firstTrash
      if (trash.statusCode === 409) {
        assert.equal(trash.json().error,'权限配置正在更新，请重试')
        trash = await app.inject({ method: 'POST', url: '/api/files/trash', headers: own, payload: { ids: [id] } })
      }
      if (!trash.json().results[0].ok) {
        assert.ok(['当前账号正在处理文件，请稍后重试', '当前文件正在操作，请稍后重试'].includes(trash.json().results[0].error))
        trash = await app.inject({ method: 'POST', url: '/api/files/trash', headers: own, payload: { ids: [id] } })
      }
      assert.equal(trash.json().results[0].ok, true)
      assert.ok(share.statusCode === 200 || share.statusCode === 404 || share.statusCode === 409)
      if (share.statusCode === 409) assert.ok(['当前文件正在操作，请稍后重试','权限配置正在更新，请重试'].includes(share.json().error))
      const token = share.statusCode === 200 ? new URL(share.json().url).pathname.split('/').pop() : null
      if (token) assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 404)
      const restore = await app.inject({ method: 'POST', url: '/api/trash/restore', headers: own, payload: { ids: [id] } })
      assert.equal(restore.json().results[0].ok, true)
      if (token) assert.equal((await app.inject({ method: 'GET', url: `/api/public/shares/${token}` })).statusCode, 200)
    }
    const usage = await app.inject({ method: 'GET', url: '/api/usage?scope=all', headers: other })
    assert.deepEqual(usage.json(), { activeBytes: 0, trashBytes: 0, archivedBytes: 0, activeFiles: 0, trashFiles: 0, archivedFiles: 0 })
  } finally {
    await app?.close()
    await pool.end()
    await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
  }
})
