import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import * as argon2 from 'argon2'
import { accessContext } from './permissions'

export type UserStatus = 'ACTIVE' | 'DISABLED' | 'DELETED'
export type User = { id: string; username: string; role: 'ADMIN' | 'USER'; roleId: string; roleName: string; status: UserStatus }
type UserRow = { id: string; username: string; role: User['role']; role_id: string; role_name: string; status: UserStatus }
function publicUser(row: UserRow): User {
  return { id: row.id, username: row.username, role: row.role, roleId: row.role_id, roleName: row.role_name, status: row.status }
}
declare module 'fastify' {
  interface FastifyRequest {
    user: User | null
    authSessionId: string | null
    authCsrfToken: string | null
  }
}

const COOKIE = 'storage_session'
const SESSION_SECONDS = 7 * 24 * 60 * 60
const WINDOW_MS = 15 * 60 * 1000
const MAX_FAILURES = 10
const randomSecret = () => randomBytes(32).toString('base64url')
const safeMethod = (method: string) => method === 'GET' || method === 'HEAD' || method === 'OPTIONS'

function sessionCookie(id: string, maxAge: number): string {
  const secure = process.env.COOKIE_SECURE !== 'false'
  return `${COOKIE}=${id}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
}
function readCookie(header: string | undefined): string | null {
  if (!header) return null
  const matches = header.split(';').map(part => part.trim()).filter(part => part.startsWith(`${COOKIE}=`))
  if (matches.length !== 1) return null
  const id = matches[0].slice(COOKIE.length + 1)
  return /^[A-Za-z0-9_-]{43}$/.test(id) ? id : null
}
function equalsSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true
  try {
    const configured = process.env.PUBLIC_ORIGIN
    return !!configured && origin === new URL(configured).origin
  } catch { return false }
}

export function requireUser(req: FastifyRequest, reply: FastifyReply): User | null {
  if (!req.user) {
    void reply.code(401).send({ error: '请先登录' })
    return null
  }
  return req.user
}

export async function registerAuth(app: FastifyInstance, pool: Pool, chatV2?: (username:string)=>boolean): Promise<void> {
  app.decorateRequest('user', null)
  app.decorateRequest('authSessionId', null)
  app.decorateRequest('authCsrfToken', null)
  const failures = new Map<string, { count: number; until: number }>()
  // Keep unknown-user verification computationally comparable to a real login.
  const dummyHash = await argon2.hash(randomSecret(), { type: argon2.argon2id })

  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?')[0]
    if (!pathname.startsWith('/api/')) return
    if (!safeMethod(req.method) && !originAllowed(req.headers.origin)) {
      return reply.code(403).send({ error: '请求来源不受信任' })
    }
    const sessionId = readCookie(req.headers.cookie)
    if (sessionId) {
      const result = await pool.query<UserRow & { csrf_token: string }>(
        `SELECT u.id,u.username,u.role,u.role_id,u.status,r.name AS role_name,s.csrf_token FROM sessions s
         JOIN users u ON u.id=s.user_id JOIN roles r ON r.id=u.role_id AND r.effective_role=u.role
         WHERE s.id=$1 AND s.expires_at > now() AND u.status='ACTIVE' AND NOT u.permission_pending`, [sessionId],
      )
      const row = result.rows[0]
      if (row && (row.role === 'ADMIN' || row.role === 'USER')) {
        req.user = publicUser(row)
        req.authSessionId = sessionId
        req.authCsrfToken = row.csrf_token
      }
    }
    if (!safeMethod(req.method) && pathname !== '/api/auth/login' && req.user) {
      const token = req.headers['x-csrf-token']
      if (typeof token !== 'string' || !req.authCsrfToken || !equalsSecret(token, req.authCsrfToken)) {
        return reply.code(403).send({ error: '请求校验失败，请刷新页面后重试' })
      }
    }
  })

  app.get('/api/auth/me', async req => ({
    user: req.user ? { ...req.user, ...await accessContext(pool,req.user), ...(chatV2?.(req.user.username)?{chatV2:true}:{}) } : null,
    csrfToken: req.authCsrfToken,
  }))
  app.post('/api/auth/login', async (req, reply) => {
    const now = Date.now()
    // Bound the rate-limit map and remove expired clients without a background timer.
    for (const [key, entry] of failures) if (entry.until <= now) failures.delete(key)
    const key = req.ip
    const entry = failures.get(key)
    if (entry && entry.count >= MAX_FAILURES) {
      reply.header('Retry-After', String(Math.max(1, Math.ceil((entry.until - now) / 1000))))
      return reply.code(429).send({ error: '登录尝试过多，请稍后再试' })
    }
    // Reserve the attempt before any await, so parallel invalid logins cannot
    // all observe the same unincremented counter.
    const attempt = entry ?? { count: 0, until: now + WINDOW_MS }
    attempt.count++
    failures.set(key, attempt)
    const body = req.body as { username?: unknown; password?: unknown } | null
    const username = typeof body?.username === 'string' ? body.username.trim() : ''
    const password = typeof body?.password === 'string' && body.password.length <= 1024 ? body.password : ''
    const result = username.length <= 255 && username
      ? await pool.query<UserRow & { password_hash: string }>(
        `SELECT u.id,u.username,u.role,u.role_id,u.status,r.name AS role_name,u.password_hash
         FROM users u JOIN roles r ON r.id=u.role_id AND r.effective_role=u.role WHERE u.username=$1 AND NOT u.permission_pending`, [username],
      ) : { rows: [] }
    const row = result.rows[0]
    let matches = false
    try { matches = await argon2.verify(row?.password_hash ?? dummyHash, password) } catch { matches = false }
    if (!row || !matches || row.status !== 'ACTIVE' || (row.role !== 'ADMIN' && row.role !== 'USER')) {
      return reply.code(401).send({ error: '用户名或密码错误' })
    }
    const id = randomSecret()
    const csrf = randomSecret()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // A password change can race the expensive verification above. Recheck
      // under the same user-row lock used by password updates before issuing a
      // session; otherwise an old password could create a new valid session.
      const current = await client.query<UserRow & { password_hash: string }>(
        `SELECT u.id,u.username,u.password_hash,u.role,u.role_id,u.status,r.name AS role_name
         FROM users u JOIN roles r ON r.id=u.role_id AND r.effective_role=u.role WHERE u.id=$1 AND NOT u.permission_pending FOR UPDATE OF u`, [row.id],
      )
      if (!current.rows[0] || current.rows[0].password_hash !== row.password_hash || current.rows[0].username !== row.username ||
          current.rows[0].status !== 'ACTIVE' || current.rows[0].role !== row.role || current.rows[0].role_id !== row.role_id) {
        await client.query('ROLLBACK')
        return reply.code(401).send({ error: '用户名或密码错误' })
      }
      if (req.authSessionId) await client.query('DELETE FROM sessions WHERE id=$1', [req.authSessionId])
      await client.query("INSERT INTO sessions(id,user_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+($4 * interval '1 second'))", [id, row.id, csrf, SESSION_SECONDS])
      const user = publicUser(current.rows[0])
      const access = await accessContext(client,user)
      await client.query('COMMIT')
      reply.header('Set-Cookie', sessionCookie(id, SESSION_SECONDS))
      failures.delete(key)
      return { user: { ...user, ...access, ...(chatV2?.(user.username)?{chatV2:true}:{}) }, csrfToken: csrf }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally { client.release() }
  })
  app.post('/api/auth/logout', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    await pool.query('DELETE FROM sessions WHERE id=$1', [req.authSessionId])
    reply.header('Set-Cookie', sessionCookie('', 0))
    return { ok: true }
  })
  app.put('/api/auth/password', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    const body = req.body as { oldPassword?: unknown; newPassword?: unknown } | null
    if (typeof body?.oldPassword !== 'string' || typeof body.newPassword !== 'string' || body.newPassword.length < 8 || body.newPassword.length > 1024 || body.oldPassword.length > 1024) {
      return reply.code(400).send({ error: '新密码长度须为 8 至 1024 个字符' })
    }
    const record = await pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1', [user.id])
    let matches = false
    try { matches = !!record.rows[0] && await argon2.verify(record.rows[0].password_hash, body.oldPassword) } catch { matches = false }
    if (!matches) return reply.code(400).send({ error: '原密码不正确' })
    const newHash = await argon2.hash(body.newPassword, { type: argon2.argon2id })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const updated = await client.query(`UPDATE users SET password_hash=$1 WHERE id=$2 AND password_hash=$3 AND status='ACTIVE'
        AND EXISTS (SELECT 1 FROM sessions WHERE id=$4 AND user_id=$2 AND expires_at>now())`, [newHash, user.id, record.rows[0].password_hash, req.authSessionId])
      if (!updated.rowCount) {
        await client.query('ROLLBACK')
        return reply.code(409).send({ error: '密码已发生变化，请重新登录' })
      }
      await client.query('DELETE FROM sessions WHERE user_id=$1 AND id<>$2', [user.id, req.authSessionId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally { client.release() }
    return { ok: true }
  })
}
