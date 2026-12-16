import type { Pool, PoolClient } from 'pg'
import { isUuid, type ChatStore } from './store'

export type AttachmentMetadata = { name: string; mimeType: string; sizeBytes: number }
type AttachmentRow = { name: string; mime_type: string; size_bytes: string }

/** LEFT JOIN fragment for a query with chat_messages aliased as m. */
export const chatAttachmentMetadataSql = `LEFT JOIN chat_attachments ca ON ca.id=m.attachment_id
  AND ca.conversation_id=m.conversation_id AND ca.sender_id=m.sender_id AND ca.state='claimed'`

export async function inTransaction<T>(db: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { discard = true }
    throw error
  } finally { client.release(discard) }
}

/** Call in the same transaction as the INSERT into chat_messages. */
export async function claimChatAttachment(client: PoolClient, conversationId: string, senderId: string, attachmentId: string): Promise<AttachmentMetadata | null> {
  if (![conversationId, senderId, attachmentId].every(isUuid)) return null
  // Lock before comparing the clock, including after any wait for cleanup.
  await client.query('SELECT id FROM chat_attachments WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 FOR UPDATE',
    [attachmentId, conversationId, senderId])
  const result = await client.query<AttachmentRow>(
    `UPDATE chat_attachments SET state='claimed'
     WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 AND state='completed' AND expires_at>clock_timestamp()
     RETURNING name,mime_type,size_bytes`, [attachmentId, conversationId, senderId])
  const row = result.rows[0]
  return row ? { name: row.name, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes) } : null
}

type CleanupRow = { id: string; object_key: string }
const ELIGIBLE = `a.next_cleanup_at <= clock_timestamp() AND (
  a.state='abandoned'
  OR (a.state IN ('initializing','uploading','completed') AND a.expires_at <= clock_timestamp())
  OR (a.state='claimed' AND NOT EXISTS (
    SELECT 1 FROM chat_messages m WHERE m.attachment_id=a.id
    AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
    AND NOT EXISTS (
      SELECT 1 FROM chat_conversations c
      JOIN chat_members lo ON lo.conversation_id=c.id AND lo.user_id=c.user_low
      JOIN chat_members hi ON hi.conversation_id=c.id AND hi.user_id=c.user_high
      WHERE c.id=m.conversation_id AND lo.cleared_through>=m.seq AND hi.cleared_through>=m.seq
    )
  ))
)`

/** Each job stays in PostgreSQL until multipart abort and a definitive HEAD miss. */
export async function runChatMediaCleanup(db: Pool, store: ChatStore, limit = 8, signal?: AbortSignal): Promise<void> {
  for (let i = 0; i < limit && !signal?.aborted; i++) {
    const picked = await inTransaction(db, async client => {
      const record = await client.query<CleanupRow>(`
        SELECT a.id,a.object_key FROM chat_attachments a WHERE ${ELIGIBLE}
        ORDER BY a.next_cleanup_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`)
      const row = record.rows[0]
      if (!row) return false
      // Fresh snapshot after acquiring the lock: a concurrent claim may have
      // transitioned the row and published a message in a single transaction.
      if (!(await client.query(`SELECT 1 FROM chat_attachments a WHERE a.id=$1 AND ${ELIGIBLE}`, [row.id])).rowCount) return true
      try {
        await store.abortMultipartForKey(row.object_key)
        if (await store.head(row.object_key)) {
          await store.deleteObject(row.object_key)
          if (await store.head(row.object_key)) throw new Error('Chat object still present')
        }
      } catch {
        await client.query(`UPDATE chat_attachments SET cleanup_attempts=LEAST(cleanup_attempts+1,30),
          next_cleanup_at=clock_timestamp()+make_interval(secs => LEAST(3600,30 * (1 << LEAST(cleanup_attempts,7))))
          WHERE id=$1`, [row.id])
        return true
      }
      await client.query('DELETE FROM chat_attachments WHERE id=$1', [row.id])
      return true
    })
    if (!picked) break
  }
}

export function startChatMediaCleanup(db: Pool, store: ChatStore): () => Promise<void> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout
  let active: Promise<void> | undefined
  const schedule = (ms: number) => {
    timer = setTimeout(() => {
      active = runChatMediaCleanup(db, store, undefined, controller.signal)
        .catch(() => { console.warn('Chat media cleanup pass failed; will retry') })
        .finally(() => {
          active = undefined
          if (!controller.signal.aborted) schedule(30_000)
        })
    }, ms)
    timer.unref()
  }
  schedule(0)
  return async () => {
    controller.abort()
    clearTimeout(timer)
    await active
  }
}
