import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { isIP } from 'node:net'
import type { Pool } from 'pg'
import type { ChatStore, DriveRead } from './chat-media'
import { PART_SIZE, uploadLimit } from './config'

export interface AppOptions {
  db: Pool
  storage: unknown
  registerRoutes?: boolean
  serveStatic?: boolean
  webRoot?: string
  r2Origin?: string
  maxUploadBytes?: number
  chatEnabled?: boolean
  chatStore?: ChatStore | null
  chatCleanup?: boolean
}

function trustLocalProxy(address: string, hop: number): boolean {
  if (hop !== 0) return false
  const normalized = address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address
  if (normalized === '::1') return true
  if (isIP(normalized) === 6) return /^(fc|fd)/i.test(normalized)
  if (isIP(normalized) !== 4) return false
  const [a, b] = normalized.split('.').map(Number)
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** Build without listening so integration tests can use an isolated database. */
export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: trustLocalProxy })
  app.register(cookie)

  const allowedR2 = options.r2Origin || (() => {
    try { return process.env.R2_ENDPOINT ? new URL(process.env.R2_ENDPOINT).origin : '' } catch { return '' }
  })()
  const remote = allowedR2 ? ` ${allowedR2}` : ''
  const csp = [
    "default-src 'self'", "base-uri 'self'", "object-src 'none'", "frame-ancestors 'none'",
    "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    `connect-src 'self'${remote}`, `img-src 'self' data: blob:${remote}`,
    `media-src 'self' blob:${remote}`, "form-action 'self'",
  ].join('; ')

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Content-Security-Policy', csp)
    if (request.url.startsWith('/api/') || request.url.startsWith('/s/')) {
      reply.header('Cache-Control', 'no-store')
    }
    return payload
  })

  app.setErrorHandler((error, _request, reply) => {
    const status = typeof error === 'object' && error !== null && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500
    if (status >= 400 && status < 500) {
      const message = status === 413 ? '请求内容过大' : status === 429 ? '操作过于频繁，请稍后重试' : '请求无效，请检查后重试'
      reply.code(status).send({ error: message })
    } else {
      // Do not log request paths, query strings, credentials or presigned URLs.
      reply.code(500).send({ error: '服务暂时出现问题，请稍后重试' })
    }
  })

  app.get('/api/config', async () => ({ maxUploadBytes: options.maxUploadBytes ?? uploadLimit(), partSize: PART_SIZE }))

  app.get('/api/health', async (_request, reply) => {
    try {
      await options.db.query('SELECT 1 AS ok')
      return { ok: true, database: 'ready' }
    } catch {
      return reply.code(503).send({ ok: false, database: 'unavailable' })
    }
  })

  if (options.registerRoutes !== false) {
    const [{ registerAuth }, { registerAdmin }, { registerDrive }, { registerUploads }, { registerShares }] = await Promise.all([
      import('./auth'), import('./admin'), import('./drive'), import('./uploads'), import('./shares'),
    ])
    const {chatV2For}=await import('./chat')
    await registerAuth(app, options.db, options.chatEnabled ? chatV2For : undefined)
    await registerAdmin(app, options.db)
    await registerDrive(app, options.db)
    await registerUploads(app, options.db, options.storage as never)
    await registerShares(app, options.db, options.storage as never)
    const { registerChat, startChatMessageCleanup } = await import('./chat')
    const { registerChatMedia, claimChatAttachment, startChatMediaCleanup } = await import('./chat-media')
    await registerChat(app, options.db, {
      enabled: options.chatEnabled === true, uploadsEnabled: !!options.chatStore, claimAttachment: claimChatAttachment,
    })
    if (options.chatEnabled) {
      const {registerDeviceSignals}=await import('./device-signals')
      registerDeviceSignals(app,options.db)
    }
    if (options.chatEnabled) await registerChatMedia(app, options.db, options.storage as DriveRead, options.chatStore ?? null)
    if (options.chatCleanup) {
      startChatMessageCleanup(app, options.db)
      if (options.chatStore) {
        const stop = startChatMediaCleanup(options.db, options.chatStore)
        app.addHook('onClose', async () => { await stop() })
      }
    }
  }

  if (options.serveStatic !== false) {
    const webRoot = options.webRoot || process.env.WEB_DIST || resolve(process.cwd(), 'web/dist')
    if (!existsSync(resolve(webRoot, 'index.html'))) {
      if (process.env.NODE_ENV === 'production') throw new Error('Built web application is missing')
    } else {
      app.register(fastifyStatic, { root: webRoot, prefix: '/' })
      app.get('/', async (_request, reply) => reply.header('Cache-Control', 'no-store').sendFile('index.html'))
      app.get('/s/:token', async (_request, reply) => reply.header('Cache-Control', 'no-store').sendFile('index.html'))
    }
  }

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: '未找到请求的内容' }))
  return app
}
