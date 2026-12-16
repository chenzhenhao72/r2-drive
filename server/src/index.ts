import { createApp } from './app'
import { loadConfig } from './config'
import { initializeDatabase, pool } from './db'
import { Storage } from './storage'
import { createChatStore } from './chat-media'

async function main(): Promise<void> {
  const config = loadConfig(process.env)
  process.env.PUBLIC_ORIGIN = config.publicOrigin
  process.env.COOKIE_SECURE = String(config.secureCookies)
  await initializeDatabase()
  const storage = new Storage(config.storage)
  const chatStore = config.chatStorage ? createChatStore(config.chatStorage, config.storage) : null
  if (config.chatEnabled && !chatStore &&
      (await pool.query('SELECT 1 FROM chat_attachments LIMIT 1')).rowCount) {
    // Never enable reference-only mode while objects from an old dedicated
    // upload store could still require cleanup.
    throw Object.assign(new Error('Chat uploads require the existing attachment store'), {code:'CHAT_ATTACHMENT_STORE_REQUIRED'})
  }
  const app = await createApp({ db: pool, storage, r2Origin: config.storage.endpoint, maxUploadBytes: config.maxUploadBytes,
    chatEnabled: config.chatEnabled, chatStore, chatCleanup: true })
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    await app.close()
    await pool.end()
    process.exit(0)
  }
  process.once('SIGINT', () => { void stop() })
  process.once('SIGTERM', () => { void stop() })
  await app.listen({ port: config.port, host: config.host })
  console.log(`Self Storage listening on port ${config.port}`)
}

void main().catch((error: unknown) => {
  // Error objects can contain signed URLs or credentials; never print them.
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : ''
  console.error(`服务启动失败，请检查配置与数据库连接${code}`)
  void pool.end().finally(() => process.exit(1))
})
