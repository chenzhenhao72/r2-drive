export interface AppConfig {
  host: string
  port: number
  databaseUrl: string
  publicOrigin: string
  secureCookies: boolean
  maxUploadBytes: number
  storage: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string }
  chatEnabled: boolean
  chatStorage: AppConfig['storage'] | null
}

type Env = Record<string, string | undefined>

export const PART_SIZE = 16 * 1024 * 1024
export const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 ** 3
export function uploadLimit(env: Env = process.env): number {
  const raw = env.MAX_UPLOAD_BYTES?.trim() || String(DEFAULT_MAX_UPLOAD_BYTES)
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 10000 * PART_SIZE) throw new Error('Invalid configuration: MAX_UPLOAD_BYTES')
  return value
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`Missing required configuration: ${name}`)
  return value
}

function origin(env: Env, name: string, production: boolean): string {
  const value = required(env, name)
  let parsed: URL
  try { parsed = new URL(value) } catch { throw new Error(`Invalid configuration: ${name}`) }
  if (!['http:', 'https:'].includes(parsed.protocol) || (production && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error(`Invalid configuration: ${name}`)
  }
  return parsed.origin
}

export function loadConfig(env: Env): AppConfig {
  const production = env.NODE_ENV === 'production'
  const databaseUrl = required(env, 'DATABASE_URL')
  try {
    const database = new URL(databaseUrl)
    if (!['postgres:', 'postgresql:'].includes(database.protocol) || !database.hostname || database.pathname === '/') throw new Error('invalid')
  } catch { throw new Error('Invalid configuration: DATABASE_URL') }

  const publicOrigin = origin(env, 'PUBLIC_ORIGIN', production)
  const endpoint = origin(env, 'R2_ENDPOINT', production)
  const accessKeyId = required(env, 'R2_ACCESS_KEY_ID')
  const secretAccessKey = required(env, 'R2_SECRET_ACCESS_KEY')
  const bucket = required(env, 'R2_BUCKET')
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Invalid configuration: R2_BUCKET')
  const chatFlag = env.CHAT_ENABLED ?? 'false'
  if (chatFlag !== 'true' && chatFlag !== 'false') throw new Error('Invalid configuration: CHAT_ENABLED')
  const chatBucket = env.CHAT_R2_BUCKET?.trim(), chatAccess = env.CHAT_R2_ACCESS_KEY_ID?.trim(), chatSecret = env.CHAT_R2_SECRET_ACCESS_KEY?.trim()
  // Text and references to existing drive media do not write R2. An optional
  // device-attachment store is configured only as a complete, separate bundle.
  const chatConfigured = ['CHAT_R2_BUCKET','CHAT_R2_ACCESS_KEY_ID','CHAT_R2_SECRET_ACCESS_KEY'].some(key => env[key] !== undefined)
  const region = env.R2_REGION?.trim() || 'auto'
  let chatStorage: AppConfig['chatStorage'] = null
  if (chatConfigured) {
    if (!chatBucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(chatBucket) || chatBucket === bucket ||
        !chatAccess || !chatSecret || chatAccess === accessKeyId || chatSecret === secretAccessKey) {
      throw new Error('Invalid configuration: CHAT_R2 requires a separate bucket and credential')
    }
    chatStorage = {endpoint, region, bucket:chatBucket, accessKeyId:chatAccess, secretAccessKey:chatSecret}
  }
  const rawPort = env.PORT?.trim() || '3000'
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid configuration: PORT')
  const rawSecure = env.COOKIE_SECURE?.trim().toLowerCase()
  if (rawSecure && !['true', 'false'].includes(rawSecure)) throw new Error('Invalid configuration: COOKIE_SECURE')
  const secureCookies = rawSecure ? rawSecure === 'true' : production
  if (production && !secureCookies) throw new Error('Invalid configuration: COOKIE_SECURE')
  return {
    host: env.HOST?.trim() || '0.0.0.0', port, databaseUrl, publicOrigin, secureCookies, maxUploadBytes: uploadLimit(env),
    storage: { endpoint, region, bucket, accessKeyId, secretAccessKey }, chatEnabled: chatFlag === 'true', chatStorage,
  }
}
