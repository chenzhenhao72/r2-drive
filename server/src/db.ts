import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Pool } from 'pg'
import * as argon2 from 'argon2'

export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 })

/** Apply migrations and perform first-install account initialization once. */
export async function initializeDatabase(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('必须设置 DATABASE_URL')
  // Both src/db.ts and dist/db.js resolve the same server/migrations directory.
  const migrationDir = join(__dirname, '../migrations')
  const migrations = (await readdir(migrationDir))
    .filter(name => name.endsWith('.sql'))
    .map(name => {
      const match = /^(\d+)_[a-zA-Z0-9_-]+\.sql$/.exec(name)
      if (!match) throw new Error('迁移文件名无效')
      return { name, version: match[1], sequence: BigInt(match[1]) }
    })
    .sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0)
  if (!migrations.length) throw new Error('缺少数据库迁移文件')
  if (migrations.some((m, i) => i > 0 && migrations[i - 1].sequence === m.sequence)) {
    throw new Error('数据库迁移版本重复')
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Serialize first startup/migrations across multiple app processes.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('self-storage-initialize'))")
    // Capture this before applying 001: an established installation must never
    // resurrect an account merely because a builtin username is now absent.
    const prior = await client.query<{ established: boolean }>(
      "SELECT (to_regclass('users') IS NOT NULL OR to_regclass('schema_migrations') IS NOT NULL) AS established",
    )
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    const applied = await client.query<{ version: string }>('SELECT version FROM schema_migrations')
    const appliedVersions = new Set(applied.rows.map(row => row.version))
    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue
      await client.query(await readFile(join(migrationDir, migration.name), 'utf8'))
      await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [migration.version])
    }
    const marker = await client.query("SELECT value FROM app_settings WHERE key='initial_users_seeded'")
    if (!marker.rowCount) {
      if (!prior.rows[0].established) {
        const initial = [
          { username: 'admin', role: 'ADMIN', env: 'ADMIN_INITIAL_PASSWORD' },
          { username: 'demo', role: 'USER', env: 'DEMO_INITIAL_PASSWORD' },
        ] as const
        for (const user of initial) {
          const password = process.env[user.env]
          if (!password) throw new Error(`首次创建账号需要设置 ${user.env}`)
          const hash = await argon2.hash(password, { type: argon2.argon2id })
          await client.query(
            'INSERT INTO users (id, username, password_hash, role) VALUES ($1,$2,$3,$4)',
            [randomUUID(), user.username, hash, user.role],
          )
        }
      }
      await client.query("INSERT INTO app_settings(key,value) VALUES('initial_users_seeded','true')")
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}
