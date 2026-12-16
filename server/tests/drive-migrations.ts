import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'

const directory = join(__dirname, '../migrations')

/** Test against the same ordered SQL files as production, not a hand-built schema. */
export async function fixtureMigrations(): Promise<string[]> {
  const files = (await readdir(directory)).filter(name => /^\d+_[a-zA-Z0-9_-]+\.sql$/.test(name)).sort()
  if (!['001_', '002_', '003_'].every(prefix => files.some(name => name.startsWith(prefix)))) {
    throw new Error('测试需要实际的 001、002 和 003 数据库迁移')
  }
  return files
}

export async function applyFixtureMigrations(pool: Pool): Promise<void> {
  for (const filename of await fixtureMigrations()) {
    await pool.query(await readFile(join(directory, filename), 'utf8'))
  }
}

/** Separate fixture schemas still share the application's database-wide lock. */
export async function retryGlobalAdminLock<T extends { statusCode: number; json(): { error?: string } }>(operation: () => PromiseLike<T>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const response = await operation()
    if (response.statusCode !== 409 || response.json().error !== '用户管理正在处理，请稍后重试') return response
    if (Date.now() >= deadline) throw new Error('fixture account-admin lock remained busy')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
