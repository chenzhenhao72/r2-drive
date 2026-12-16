import type { Pool, PoolClient } from 'pg'

export type PermissionDb = Pick<Pool | PoolClient, 'query'>
export type Actor = { id: string; role: 'ADMIN'|'USER' }
export type RoleRef = { id: string; name: string }
export type Scope = 'mine'|'all'
export type Effect = 'ALLOW'|'DENY'
export type UserRule = { action: string; scope: Scope; effect: Effect }
export type NodeRule = { subjectType: 'ROLE'|'USER'; subjectId: string; action: string; effect: Effect }
export type Target = { nodeId?: string|null; ownerId?: string }

export class PolicyBusyError extends Error {
  readonly status = 409
  readonly statusCode = 409
  constructor() { super('权限配置正在更新，请重试') }
}

// Always acquired before session, user or tree locks. Keep unrelated schemas independent.
export async function guardPermissions(db: PermissionDb, _actor?: Actor, exclusive = false): Promise<void> {
  const { rows } = await db.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_xact_lock${exclusive ? '' : '_shared'}(hashtextextended('self-storage-permissions:' || current_schema()::text, 0)) AS acquired`,
  )
  if (!rows[0]?.acquired) throw new PolicyBusyError()
}

export async function permission(db: PermissionDb, actor: Actor, action: string, target?: Target): Promise<boolean> {
  const { rows } = await db.query<{ allowed: boolean }>(
    'SELECT storage_has_permission($1,$2,$3,$4) AS allowed', [actor.id, action, target?.ownerId ?? null, target?.nodeId ?? null],
  )
  return rows[0]?.allowed === true
}

export async function accessContext(db: PermissionDb, actor: Actor): Promise<{ roles: RoleRef[]; globalActions: string[] }> {
  const result = await db.query<{ roles: RoleRef[]; actions: string[]; cross: boolean; scoped_views: string[] }>(
    `WITH subject AS (
        SELECT $1::uuid AS actor, CASE WHEN $1::uuid='00000000-0000-0000-0000-000000000000'
          THEN '00000000-0000-0000-0000-000000000001'::uuid ELSE '00000000-0000-0000-0000-000000000000'::uuid END AS foreign_root
      ), memberships AS (SELECT role_id FROM storage_memberships WHERE user_id=$1)
      SELECT COALESCE((SELECT json_agg(json_build_object('id',r.id,'name',r.name) ORDER BY r.name,r.id)
          FROM roles r JOIN storage_memberships m ON m.role_id=r.id WHERE m.user_id=$1),'[]'::json) AS roles,
        ARRAY(SELECT c.key FROM storage_catalog c
          WHERE storage_has_permission($1,c.key,CASE WHEN c.resource THEN $1::uuid ELSE NULL END,NULL) ORDER BY c.key) AS actions,
        EXISTS(SELECT 1 FROM storage_catalog c WHERE c.resource
          AND storage_has_permission(actor,c.key,foreign_root,NULL)) AS cross,
        ARRAY(SELECT v.flag FROM (VALUES ('archive.list','archive.view'),('trash.list','trash.view')) AS v(action,flag)
          WHERE storage_has_permission(actor,v.action,actor,NULL)
            OR storage_has_permission(actor,v.action,foreign_root,NULL)
            OR EXISTS (SELECT 1 FROM storage_node_rules n WHERE n.action=v.action AND n.effect='ALLOW'
              AND ((n.subject_type='USER' AND n.subject_id=actor)
                OR (n.subject_type='ROLE' AND n.subject_id IN (SELECT role_id FROM memberships)))
              AND storage_has_permission(actor,v.action,NULL,n.node_id))) AS scoped_views
      FROM subject`,[actor.id],
  )
  const row = result.rows[0]
  const globalActions = [...row.actions, ...row.scoped_views]
  if (row.cross) globalActions.push('files.crossScope')
  if (actor.role === 'ADMIN') globalActions.push('roles.manage','permissions.manage')
  return { roles: row.roles, globalActions }
}

/** Revoke permanently, in the same policy/tree write transaction, never revive a token. */
export async function revokeLostShares(db: PermissionDb): Promise<void> {
  await db.query(`UPDATE shares s SET revoked_at=clock_timestamp(),revoked_reason='PERMISSION_REVOKED'
    FROM nodes n WHERE n.id=s.node_id AND s.created_by IS NOT NULL AND s.revoked_at IS NULL
      AND NOT storage_has_permission(s.created_by,'shares.manage',n.owner_id,n.id)`)
}
