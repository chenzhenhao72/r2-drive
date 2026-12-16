import { pathToFileURL } from 'node:url'

export function isIsolatedTestDatabase(value) {
  if (typeof value !== 'string' || !value) return false
  try {
    const url = new URL(value)
    return ['postgres:', 'postgresql:'].includes(url.protocol) &&
      ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) &&
      url.pathname === '/self_storage_test' && !url.searchParams.has('host') && !url.searchParams.has('hostaddr')
  } catch { return false }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && !isIsolatedTestDatabase(process.env.TEST_DATABASE_URL)) {
  console.error('请将 TEST_DATABASE_URL 配置为本机隔离的 self_storage_test PostgreSQL 测试库。')
  process.exitCode = 1
}
