import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { requireUser, type User } from './auth'
import { guardPermissions, permission, PolicyBusyError, revokeLostShares } from './permissions'

type NodeRow = {
  id: string; owner_id: string; owner_name: string; parent_id: string|null
  kind: 'file'|'folder'; name: string; mime_type: string|null; size_bytes: string|number
  created_at: Date|string; deleted_at: Date|string|null; has_thumbnail: boolean; purge_pending: boolean
  archived_at: Date|string|null; archive_batch: string|null; archive_reason: string|null; allowed_actions: string[]
}
type NodeRecord = { id: string; owner_id: string; parent_id: string|null; kind: 'file'|'folder'; name: string; original_parent_id: string|null; trash_batch: string|null; purge_started_at: Date|string|null; purge_root_id: string|null; archived_at: Date|string|null; archive_batch: string|null }
class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
export class ActorAuthorizationError extends HttpError {}
class RoutePermissionError extends HttpError {}
const PAGE_SIZE = 50
const OWNER_BUSY = '当前账号正在处理文件，请稍后重试'
const ROW_BUSY = '当前文件正在操作，请稍后重试'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type State = 'active'|'trash'|'archive'
type Tree = State|'branch'
type Scope = 'mine'|'all'|'shared'
type DriveAction = 'files.list'|'files.preview'|'files.download'|'files.upload'|'files.mkdir'|'files.rename'|'files.move'|'files.trash'|'shares.manage'
  |'trash.list'|'trash.restore'|'trash.archive'|'archive.list'|'archive.restore'|'archive.usage'
type Resource = { id: string; owner_id: string }
const locationActions = ['files.list', 'files.mkdir', 'files.upload', 'files.move'] as const
const listAction = { active: 'files.list', trash: 'trash.list', archive: 'archive.list' } as const
const missingMessage = { active: '文件不存在', trash: '文件不存在', archive: '归档文件不存在' }
const stateWhere = (state: State, alias: string) => state === 'archive' ? `${alias}.archived_at IS NOT NULL`
  : `${alias}.deleted_at IS ${state === 'trash' ? 'NOT ' : ''}NULL AND ${alias}.archived_at IS NULL`
const can = (actorArg: string, action: DriveAction, alias: string) =>
  `storage_has_permission(${actorArg},'${action}',${alias}.owner_id,${alias}.id)`

// The listing and write paths use the same subtree boundaries: active descendants
// for trash, or only descendants in the selected lifecycle batch otherwise.
function subtree(state: Tree, rootId: string) {
  const batch = state === 'archive' ? 'archive_batch' : 'trash_batch'
  const inBatch = state === 'trash' || state === 'archive'
  return `WITH RECURSIVE tree AS (
    SELECT r.id,r.owner_id${inBatch ? `,r.${batch}` : ''} FROM nodes r WHERE r.id=${rootId}
      ${state === 'branch' ? '' : ` AND ${stateWhere(state, 'r')}`}
    UNION SELECT child.id,child.owner_id${inBatch ? `,child.${batch}` : ''}
    FROM nodes child JOIN tree t ON child.parent_id=t.id AND child.owner_id=t.owner_id
    ${state === 'branch' ? '' : `WHERE ${stateWhere(state, 'child')}`}
    ${inBatch ? ` AND child.${batch}=t.${batch}` : ''}
  )`
}
const guardedSubtreeAction = (state: Tree, action: DriveAction, actorArg: string) =>
  `NOT EXISTS (${subtree(state, 'n.id')} SELECT 1 FROM tree JOIN nodes e ON e.id=tree.id
    WHERE NOT ${can(actorArg, action, 'e')}${state === 'trash' || state === 'archive' ? ' OR e.purge_started_at IS NOT NULL OR e.purge_root_id IS NOT NULL' : ''}
      ${action === 'trash.restore' ? ' OR e.original_parent_id IS DISTINCT FROM e.parent_id' : ''})`

// Moving a restored branch to the same owner's root can remove inherited
// rules, but cannot add new ones. Reject any inherited deny conservatively:
// losing one could expand rights for a different user, not just this actor.
const inheritsDeny = (alias: string) => `EXISTS (
  WITH RECURSIVE ancestors AS (
    SELECT p.id,p.parent_id FROM nodes p WHERE p.id=${alias}.parent_id AND p.owner_id=${alias}.owner_id
    UNION SELECT p.id,p.parent_id FROM nodes p JOIN ancestors a ON p.id=a.parent_id WHERE p.owner_id=${alias}.owner_id
  ) SELECT 1 FROM ancestors a JOIN storage_node_rules r ON r.node_id=a.id WHERE r.effect='DENY'
)`
const restoreDestination = (actorArg: string) => `CASE
  WHEN n.parent_id IS NULL OR EXISTS (SELECT 1 FROM nodes p WHERE p.id=n.parent_id
    AND p.owner_id=n.owner_id AND p.kind='folder' AND ${stateWhere('active', 'p')}) THEN true
  ELSE ${guardedSubtreeAction('branch', 'files.move', actorArg)}
    AND storage_has_permission(${actorArg},'files.move',n.owner_id,NULL)
    AND NOT ${inheritsDeny('n')} END`

function nodeColumns(state: State, actorArg: string) {
  const permitted = (action: DriveAction) => can(actorArg, action, 'n')
  const pending = `(n.purge_started_at IS NOT NULL OR n.purge_root_id IS NOT NULL)`
  let purge = pending
  let actions: [DriveAction, string][]
  if (state === 'active') {
    actions = [
      ['files.list', permitted('files.list')],
      ['files.preview', `n.kind='file' AND ${permitted('files.preview')}`],
      ['files.download', `n.kind='file' AND ${permitted('files.download')}`],
      ['files.mkdir', `n.kind='folder' AND ${permitted('files.mkdir')}`],
      ['files.upload', `n.kind='folder' AND ${permitted('files.upload')}`],
      ['files.rename', permitted('files.rename')],
      ['files.move', `CASE WHEN n.kind='folder' THEN ${guardedSubtreeAction('branch', 'files.move', actorArg)} ELSE ${permitted('files.move')} END`],
      ['files.trash', guardedSubtreeAction('active', 'files.trash', actorArg)],
      ['shares.manage', `n.kind='file' AND ${permitted('shares.manage')}`],
    ]
  } else {
    const action = listAction[state]
    const batch = state === 'trash' ? 'trash_batch' : 'archive_batch'
    const mutations: DriveAction[] = state === 'trash' ? ['trash.restore','trash.archive'] : ['archive.restore']
    actions = [[action, permitted(action)],
      ['files.preview', `n.kind='file' AND n.object_key IS NOT NULL AND NOT ${pending} AND ${permitted('files.preview')}`],
      ...mutations.map((mutation): [DriveAction,string] => [
      mutation, `n.${batch} IS NOT NULL AND ${guardedSubtreeAction(state, mutation, actorArg)}
        ${mutation === 'trash.restore' ? ` AND ${restoreDestination(actorArg)}` : ''}`,
    ])]
    purge = `(${pending} OR (n.${batch} IS NOT NULL AND EXISTS (${subtree(state, 'n.id')}
      SELECT 1 FROM tree JOIN nodes e ON e.id=tree.id
      WHERE (e.purge_started_at IS NOT NULL OR e.purge_root_id IS NOT NULL) AND ${can(actorArg, action, 'e')})))`
  }
  // A visible anchor must not disclose the ID of its unreadable parent.
  const parentState = state === 'active' ? stateWhere('active', 'p') :
    `(${stateWhere(state, 'p')} AND ${can(actorArg, listAction[state], 'p')}) OR
     (${stateWhere('active', 'p')} AND ${can(actorArg, 'files.list', 'p')})`
  const visibleParent = `CASE WHEN EXISTS (SELECT 1 FROM nodes p
    WHERE p.id=n.parent_id AND p.owner_id=n.owner_id AND (${parentState})
      ${state === 'active' ? `AND ${can(actorArg, 'files.list', 'p')}` : ''}) THEN n.parent_id END`
  return `n.id,n.owner_id,u.username AS owner_name,${visibleParent} AS parent_id,n.kind,n.name,
    n.mime_type,n.size_bytes,n.created_at,n.deleted_at,n.archived_at,n.archive_batch,n.archive_reason,
    (n.thumbnail_key IS NOT NULL) AS has_thumbnail,${purge} AS purge_pending,
    array_remove(ARRAY[${actions.map(([action, predicate]) => `CASE WHEN ${predicate} THEN '${action}'::text END`).join(',')}],NULL) AS allowed_actions`
}
function apiNode(n: NodeRow) {
  return { id: n.id, ownerId: n.owner_id, ownerName: n.owner_name, parentId: n.parent_id,
    kind: n.kind, name: n.name, mimeType: n.mime_type, sizeBytes: Number(n.size_bytes),
    createdAt: new Date(n.created_at).toISOString(), deletedAt: n.deleted_at ? new Date(n.deleted_at).toISOString() : null,
    hasThumbnail: n.has_thumbnail, purgePending: n.purge_pending,
    archivedAt: n.archived_at ? new Date(n.archived_at).toISOString() : null,
    archiveBatch: n.archive_batch, archiveReason: n.archive_reason, allowedActions: n.allowed_actions }
}
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof HttpError || error instanceof PolicyBusyError) return reply.code(error.status).send({ error: error.message })
  if ((error as { code?: string } | null)?.code === '55P03') return reply.code(409).send({ error: ROW_BUSY })
  return reply.code(500).send({ error: '操作失败，请稍后重试' })
}
function itemError(error: unknown, fallback: string): string {
  if (error instanceof HttpError) return error.message
  if ((error as { code?: string } | null)?.code === '55P03') return ROW_BUSY
  return fallback
}
function pageOf(value: unknown): number {
  if (value === undefined || value === '') return 1
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new HttpError(400, '页码无效')
  const page = Number(value)
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * PAGE_SIZE)) throw new HttpError(400, '页码无效')
  return page
}
function uuid(value: unknown, nullable = false): string|null {
  if (nullable && (value === null || value === undefined || value === '')) return null
  if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError(400, '标识无效')
  return value.toLowerCase()
}
function validName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, '名称无效')
  const name = value.trim()
  if (!name || Array.from(name).length > 255 || /[\\/\u0000-\u001f\u007f]/.test(name) || name === '.' || name === '..') throw new HttpError(400, '名称无效')
  return name
}
function scopeOf(value: unknown): Scope {
  if (value === undefined) return 'mine'
  if (value === 'mine' || value === 'all' || value === 'shared') return value
  throw new HttpError(400, '查询范围无效')
}
// Virtual-root rules have only all/mine scope; use a non-self UUID without
// resolving the requested owner or revealing whether that account exists.
const foreignRoot = (user: User) => user.id === '00000000-0000-0000-0000-000000000000'
  ? '00000000-0000-0000-0000-000000000001' : '00000000-0000-0000-0000-000000000000'
async function ownerFilter(client: PoolClient, user: User, scope: Scope, requested: unknown, actions: DriveAction[]): Promise<string|null> {
  if (scope === 'mine') return user.id
  if (scope === 'shared') return uuid(requested, true)
  // Foreign owner selection is a virtual-root capability. A node-only
  // delegate can use shared scope without exposing the owner's other rows.
  if (!requested) return null
  for (const action of actions) {
    if (await permission(client, user, action, { ownerId: foreignRoot(user) })) return uuid(requested, true)
  }
  return user.id
}
async function requireAction(client: PoolClient, user: User, action: DriveAction, target: { ownerId: string; nodeId: string|null }) {
  if (!await permission(client, user, action, target)) throw new HttpError(403, '没有执行此操作的权限')
}
async function requireSubtreeAction(client: PoolClient, user: User, action: DriveAction, ids: string[]) {
  const blocked = await client.query(`SELECT 1 FROM nodes e WHERE e.id=ANY($1::uuid[]) AND NOT ${can('$2', action, 'e')} LIMIT 1`, [ids,user.id])
  if (blocked.rowCount) throw new HttpError(403, '没有执行此操作的权限')
}
function endBulkOnAuthError(error: unknown) {
  if (error instanceof ActorAuthorizationError || error instanceof RoutePermissionError || error instanceof PolicyBusyError) throw error
}
async function requireArchiveRoute(client: PoolClient, user: User, action: 'archive.list'|'archive.restore') {
  if (await permission(client, user, action, { ownerId: user.id }) ||
      await permission(client, user, action, { ownerId: foreignRoot(user) })) return
  // Discover delegated entry points from the rules, not by scanning every
  // archived row. Row/state checks still happen separately.
  const grant = await client.query(`SELECT 1 FROM storage_node_rules r JOIN nodes n ON n.id=r.node_id
    WHERE r.action=$2 AND r.effect='ALLOW'
    AND ((r.subject_type='USER' AND r.subject_id=$1) OR (r.subject_type='ROLE' AND EXISTS (
      SELECT 1 FROM storage_memberships m WHERE m.user_id=$1 AND m.role_id=r.subject_id)))
    AND storage_has_permission($1,$2,n.owner_id,n.id) LIMIT 1`, [user.id,action])
  if (!grant.rowCount) throw new RoutePermissionError(403, '没有执行此归档操作的权限')
}
async function lockOwner(client: PoolClient, ownerId: string) {
  const result = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [ownerId])
  if (!result.rows[0]?.acquired) throw new HttpError(409, OWNER_BUSY)
}
/** Lock the acting account and this exact live session before owner/tree locks. */
export async function revalidateActor(client: PoolClient, user: User, sessionId: string | null) {
  try {
    const actor = await client.query(`SELECT u.id FROM users u JOIN sessions s ON s.user_id=u.id
      WHERE u.id=$1 AND u.status='ACTIVE' AND NOT u.permission_pending AND u.role=$3 AND s.id=$2 AND s.expires_at>clock_timestamp()
      FOR SHARE OF u NOWAIT`, [user.id,sessionId,user.role])
    if (!actor.rowCount) throw new ActorAuthorizationError(403, '账号或会话已失效')
    const session = await client.query('SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp() FOR SHARE NOWAIT', [sessionId,user.id])
    if (!session.rowCount) throw new ActorAuthorizationError(403, '账号或会话已失效')
  } catch (error) {
    if ((error as { code?: string })?.code === '55P03') throw new ActorAuthorizationError(409, '账号正在处理，请稍后重试')
    throw error
  }
}
async function lockAccountAdministration(client: PoolClient) {
  const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended('self-storage-account-admin',0)) AS acquired")
  if (!lock.rows[0]?.acquired) throw new ActorAuthorizationError(409, '用户管理正在处理，请稍后重试')
}
async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}

async function authenticatedTransaction<T>(pool: Pool, user: User, sessionId: string|null,
  work: (client: PoolClient) => Promise<T>, options: { topology?: boolean; accountAdministration?: boolean } = {}): Promise<T> {
  return transaction(pool, async client => {
    // Match adminMutation: account-admin advisory lock, then policy, then
    // actor/session, owner and node locks. Regular Drive routes skip the first.
    if (options.accountAdministration) await lockAccountAdministration(client)
    await guardPermissions(client, user, options.topology === true)
    await revalidateActor(client, user, sessionId)
    const result = await work(client)
    await revalidateActor(client, user, sessionId)
    return result
  })
}

async function getItem(client: PoolClient, id: string, user: User, created = false) {
  const r = await client.query<NodeRow>(`SELECT ${nodeColumns('active', '$2')} FROM nodes n JOIN users u ON u.id=n.owner_id
    WHERE n.id=$1${created ? '' : ` AND ${can('$2', 'files.list', 'n')}`}`, [id,user.id])
  return r.rows[0] ? apiNode(r.rows[0]) : null
}
async function activeParent(client: PoolClient, parentId: string|null, ownerId: string) {
  if (!parentId) return true
  const p = await client.query(`SELECT id FROM nodes n WHERE id=$1 AND owner_id=$2 AND kind='folder'
    AND ${stateWhere('active', 'n')} FOR UPDATE NOWAIT`, [parentId, ownerId])
  return !!p.rowCount
}
async function lockRecord(client: PoolClient, id: string, user: User, state: State, action: DriveAction): Promise<NodeRecord> {
  // Hide denied IDs before taking a tree lock; check again on the locked row.
  const allowed = `${stateWhere(state, 'n')} AND ${can('$2', action, 'n')}`
  const initial = await client.query<Resource>(`SELECT n.id,n.owner_id FROM nodes n WHERE n.id=$1 AND ${allowed}`, [id,user.id])
  const found = initial.rows[0]
  if (!found) throw new HttpError(404, missingMessage[state])
  await lockOwner(client, found.owner_id)
  const locked = await client.query<NodeRecord>(`SELECT n.* FROM nodes n WHERE n.id=$1 AND ${allowed} AND n.owner_id=$3 FOR UPDATE NOWAIT`,
    [id,user.id,found.owner_id])
  if (!locked.rows[0]) throw new HttpError(404, missingMessage[state])
  return locked.rows[0]
}
async function lockedSubtree(client: PoolClient, root: NodeRecord, state: State) {
  return (await client.query<NodeRecord>(`${subtree(state, '$1')} SELECT n.* FROM tree t JOIN nodes n ON n.id=t.id
    ORDER BY n.id FOR UPDATE OF n NOWAIT`, [root.id])).rows
}
async function requireBranchMove(client: PoolClient, nodeId: string, user: User) {
  const branch = await client.query(`SELECT 1 FROM nodes n WHERE n.id=$1 AND ${guardedSubtreeAction('branch', 'files.move', '$2')}`, [nodeId,user.id])
  if (!branch.rowCount) throw new HttpError(403, '没有执行此操作的权限')
}

async function moveEntitlementCheck(client: PoolClient, node: NodeRecord, parent: string|null, user: User) {
  // Same-owner moves can change effective permissions only if rules on the
  // old or new ancestor chain apply to the mover. Skip expensive snapshots in
  // the common case where there are no such rules.
  const policy = await client.query(`WITH RECURSIVE ancestors(id,parent_id) AS (
    SELECT id,parent_id FROM nodes WHERE id IN ($1,$2) AND owner_id=$3
    UNION SELECT n.id,n.parent_id FROM nodes n JOIN ancestors a ON n.id=a.parent_id WHERE n.owner_id=$3
  ) SELECT 1 FROM ancestors a JOIN storage_node_rules r ON r.node_id=a.id WHERE
    (r.subject_type='USER' AND r.subject_id=$4) OR
    (r.subject_type='ROLE' AND EXISTS (SELECT 1 FROM storage_memberships m
      WHERE m.user_id=$4 AND m.role_id=r.subject_id)) LIMIT 1`, [node.parent_id,parent,node.owner_id,user.id])
  if (!policy.rowCount) return
  const snapshot = async () => (await client.query<{ id: string; actions: string[] }>(`
    ${subtree('branch', '$1')} SELECT t.id,ARRAY(SELECT c.key FROM storage_catalog c WHERE c.resource
      AND storage_has_permission($2,c.key,t.owner_id,t.id)) AS actions FROM tree t`, [node.id,user.id])).rows
  const before = new Map((await snapshot()).map(row => [row.id,new Set(row.actions)]))
  return async () => {
    if ((await snapshot()).some(row => row.actions.some(action => !before.get(row.id)?.has(action)))) {
      throw new HttpError(403, '移动会扩大当前账号的访问权限')
    }
  }
}

async function nodePage(client: PoolClient, state: State, actorArg: string, where: string, args: unknown[], order: string, page: number) {
  // Count and page come from one authorization-filtered snapshot.
  const rows = await client.query<{ total: string; entries: NodeRow[] }>(`
    WITH visible AS MATERIALIZED (SELECT n.id FROM nodes n WHERE ${where})
    SELECT (SELECT count(*) FROM visible) AS total, ARRAY(
      SELECT to_jsonb(item) FROM (
        SELECT ${nodeColumns(state, actorArg)}
        FROM visible v JOIN nodes n ON n.id=v.id JOIN users u ON u.id=n.owner_id
        ORDER BY ${order} LIMIT $${args.length+1} OFFSET $${args.length+2}
      ) item
    ) AS entries`, [...args,PAGE_SIZE,(page-1)*PAGE_SIZE])
  return { items: rows.rows[0].entries.map(apiNode), total: Number(rows.rows[0].total), page, pageSize: PAGE_SIZE }
}

function ownerWhere(scope: Scope, actorArg: string, ownerArg: string) {
  return `(${ownerArg}::uuid IS NULL OR n.owner_id=${ownerArg})${scope === 'shared' ? ` AND n.owner_id<>${actorArg}` : ''}`
}
/** Honor the selected scope, phase and batch; unreadable ancestors end the breadcrumb. */
async function deletedPage(client: PoolClient, user: User, state: 'trash'|'archive', scope: Scope,
  owner: string|null, query: Record<string, unknown>) {
  const page = pageOf(query.page)
  const parentId = uuid(query.parentId,true)
  if (query.q !== undefined && typeof query.q !== 'string') throw new HttpError(400,'搜索内容无效')
  const search = (query.q as string|undefined)?.trim() ?? ''
  if (search.length > 255) throw new HttpError(400,'搜索内容过长')
  const action = listAction[state]
  const batch = state === 'trash' ? 'trash_batch' : 'archive_batch'
  const base = `${stateWhere(state,'n')} AND ${ownerWhere(scope,'$2','$1')} AND ${can('$2',action,'n')}
    AND ($3::text='' OR position(lower($3) in lower(n.name))>0)`
  let where = base
  const args: unknown[] = [owner,user.id,search]
  let breadcrumbs: { id:string; name:string }[] = []
  if (parentId) {
    const trail = (await client.query<{id:string; owner_id:string; batch_id:string; name:string}>(`
      WITH RECURSIVE folder AS (
        SELECT n.id,n.owner_id,n.parent_id,n.${batch} AS batch_id,n.name,ARRAY[n.id] AS seen,0 AS depth
        FROM nodes n WHERE n.id=$3 AND n.kind='folder' AND n.${batch} IS NOT NULL
          AND ${stateWhere(state,'n')} AND ${ownerWhere(scope,'$2','$1')} AND ${can('$2',action,'n')}
        UNION ALL
        SELECT p.id,p.owner_id,p.parent_id,p.${batch},p.name,f.seen||p.id,f.depth+1 FROM folder f
        JOIN nodes p ON p.id=f.parent_id AND p.owner_id=f.owner_id AND p.${batch}=f.batch_id
        WHERE p.kind='folder' AND ${stateWhere(state,'p')} AND ${can('$2',action,'p')} AND NOT p.id=ANY(f.seen)
      ) SELECT id,owner_id,batch_id,name FROM folder ORDER BY depth DESC`,[owner,user.id,parentId])).rows
    const selected=trail.at(-1)
    if (!selected) throw new HttpError(404,'文件夹不存在')
    breadcrumbs=trail.map(({id,name})=>({id,name}))
    where += ` AND n.parent_id=$4 AND n.${batch}=$5 AND n.owner_id=$6`
    args.push(parentId,selected.batch_id,selected.owner_id)
  } else if (state==='trash' || (query.parentId!==undefined && !search)) {
    // Existing archive clients without a parentId keep the flat archive view.
    where += ` AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id=n.parent_id AND p.owner_id=n.owner_id
      AND ${stateWhere(state,'p')} AND p.${batch}=n.${batch} AND ${can('$2',action,'p')})`
  }
  const result=await nodePage(client,state,'$2',where,args,
    state==='trash' ? 'n.deleted_at DESC,n.id DESC' : 'n.archived_at DESC,n.id DESC',page)
  return query.parentId!==undefined ? {...result,breadcrumbs} : result
}
function withSuffix(name: string, kind: 'folder'|'file', n: number): string {
  if (!n) return name
  const ext = kind === 'file' ? extname(name) : ''
  return `${ext ? name.slice(0, -ext.length) : name} (${n})${ext}`
}
async function retryUniqueName(client: PoolClient, name: string, kind: 'folder'|'file', operation: (candidate: string) => Promise<void>) {
  for (let n = 0; n < 10000; n++) {
    await client.query('SAVEPOINT choose_name')
    try {
      await operation(withSuffix(name, kind, n))
      await client.query('RELEASE SAVEPOINT choose_name')
      return
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT choose_name')
      await client.query('RELEASE SAVEPOINT choose_name')
      const e = error as { code?: string; constraint?: string }
      if (e.code !== '23505' || e.constraint !== 'nodes_active_unique_name') throw error
    }
  }
  throw new HttpError(409, '同名文件过多，请更换名称')
}
function idList(body: unknown): string[] {
  const ids = (body as { ids?: unknown } | null)?.ids
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500) throw new HttpError(400, '请选择 1 至 500 个文件')
  if (ids.some(id => typeof id !== 'string')) throw new HttpError(400, '文件标识无效')
  return ids
}

// Restoring in place has no effect on inherited policy: deleted and archived
// nodes keep their ancestry. Only a missing original parent may require a
// re-link, and that is a distinct move (source + destination), never something
// a trash.restore grant confers. If a re-link would remove an inherited deny,
// leave the batch intact and require restoring the original folder first.
async function restoreFallback(client: PoolClient, root: NodeRecord, user: User) {
  const target = { ownerId: root.owner_id, nodeId: null }
  await requireBranchMove(client, root.id, user)
  await requireAction(client, user, 'files.move', target)
  const blocked = await client.query(`SELECT 1 FROM nodes n WHERE n.id=$1 AND ${inheritsDeny('n')}`, [root.id])
  if (blocked.rowCount) {
    throw new HttpError(403, '恢复到根目录可能扩大访问权限，请先恢复原文件夹')
  }
}

export async function registerDrive(app: FastifyInstance, pool: Pool): Promise<void> {
  app.get('/api/users', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      return await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const allUsers = await permission(client, user, 'users.list')
        const result = await client.query<User>(
          'SELECT id,username,role,status FROM users WHERE $1::boolean OR id=$2 ORDER BY username,id', [allUsers,user.id],
        )
        return { items: result.rows }
      })
    } catch (error) { return failure(reply, error) }
  })

  app.get('/api/usage', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      return await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const q = req.query as Record<string, unknown>
        const scope = scopeOf(q.scope)
        const owner = await ownerFilter(client, user, scope, q.ownerId, [...Object.values(listAction),'archive.usage'])
        const result = await client.query<{
          active_bytes: string; trash_bytes: string; archived_bytes: string; active_files: string; trash_files: string; archived_files: string
        }>(`WITH visible AS (
          SELECT n.size_bytes, CASE WHEN n.archived_at IS NOT NULL THEN 'archive'
            WHEN n.deleted_at IS NOT NULL THEN 'trash' ELSE 'active' END AS state
          FROM nodes n WHERE n.kind='file' AND ${ownerWhere(scope, '$2', '$1')}
          AND CASE WHEN n.archived_at IS NOT NULL THEN ${can('$2', 'archive.usage', 'n')} OR ${can('$2', 'archive.list', 'n')}
            WHEN n.deleted_at IS NOT NULL THEN ${can('$2', 'trash.list', 'n')}
            ELSE ${can('$2', 'files.list', 'n')} END
        ) SELECT
          COALESCE(SUM(size_bytes) FILTER (WHERE state='active'), 0) AS active_bytes,
          COALESCE(SUM(size_bytes) FILTER (WHERE state='trash'), 0) AS trash_bytes,
          COALESCE(SUM(size_bytes) FILTER (WHERE state='archive'), 0) AS archived_bytes,
          COUNT(*) FILTER (WHERE state='active') AS active_files,
          COUNT(*) FILTER (WHERE state='trash') AS trash_files,
          COUNT(*) FILTER (WHERE state='archive') AS archived_files
          FROM visible`, [owner,user.id])
        const totals = result.rows[0]
        return { activeBytes: Number(totals.active_bytes), trashBytes: Number(totals.trash_bytes),
          archivedBytes: Number(totals.archived_bytes), activeFiles: Number(totals.active_files),
          trashFiles: Number(totals.trash_files), archivedFiles: Number(totals.archived_files) }
      })
    } catch (error) { return failure(reply, error) }
  })

  app.get('/api/files', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      return await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const q = req.query as Record<string, unknown>
        const page = pageOf(q.page)
        const parentId = uuid(q.parentId, true)
        const scope = scopeOf(q.scope)
        let owner = await ownerFilter(client, user, scope, q.ownerId, ['files.list','files.move'])
        const type = q.type ?? 'all'
        if (!['all', 'image', 'video'].includes(type as string)) throw new HttpError(400, '文件类型无效')
        if (q.q !== undefined && typeof q.q !== 'string') throw new HttpError(400, '搜索内容无效')
        const search = (q.q as string | undefined)?.trim() ?? ''
        if (search.length > 255) throw new HttpError(400, '搜索内容过长')
        let breadcrumbs: { id: string; name: string }[] = []
        if (parentId) {
          const parent = await client.query<Resource>(`SELECT n.id,n.owner_id FROM nodes n WHERE n.id=$1 AND n.kind='folder'
            AND ${stateWhere('active', 'n')} AND ${ownerWhere(scope, '$3', '$2')} AND ${can('$3', 'files.list', 'n')}`,
          [parentId,owner,user.id])
          if (!parent.rows[0]) throw new HttpError(404, '文件夹不存在')
          owner = parent.rows[0].owner_id
          const ancestors = await client.query<{ id: string; name: string }>(
            `WITH RECURSIVE a AS (
              SELECT id,parent_id,name,ARRAY[id] AS path,0 AS depth FROM nodes WHERE id=$1
              UNION ALL SELECT n.id,n.parent_id,n.name,a.path||n.id,a.depth+1 FROM nodes n JOIN a ON a.parent_id=n.id
              WHERE n.owner_id=$2 AND ${stateWhere('active', 'n')} AND NOT n.id=ANY(a.path) AND ${can('$3', 'files.list', 'n')}
            ) SELECT id,name FROM a ORDER BY depth DESC`, [parentId,owner,user.id],
          )
          breadcrumbs = ancestors.rows
        }
        const allowedActions: DriveAction[] = []
        // The Shared root is a discovery view, not a destination. A null
        // destination on a write always refers to the actor's own root.
        if (parentId || scope !== 'shared') {
          const locationOwner = owner ?? user.id
          for (const action of locationActions) {
            if ((action === 'files.list' || action === 'files.move' || parentId || locationOwner === user.id)
              && await permission(client, user, action, { ownerId: locationOwner, nodeId: parentId })) allowedActions.push(action)
          }
        }
        const location = scope === 'shared' && !parentId
          // Discovery requires files.list, not a preview/download/write
          // grant alone. Each visible entry whose parent is not visible is
          // an anchor, even for an individually authorized file.
          ? `$1::uuid IS NULL AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id=n.parent_id AND p.owner_id=n.owner_id
              AND ${stateWhere('active', 'p')} AND ${can('$5', 'files.list', 'p')})`
          : 'n.parent_id IS NOT DISTINCT FROM $1::uuid'
        const where = `${stateWhere('active', 'n')} AND ${location} AND ${ownerWhere(scope, '$5', '$2')}
          AND ${can('$5', 'files.list', 'n')}
          AND ($3::text='' OR position(lower($3) in lower(n.name))>0)
          AND ($4::text='all' OR n.kind='folder' OR (n.kind='file' AND n.mime_type LIKE ($4 || '/%')))`
        const list = await nodePage(client, 'active', '$5', where, [parentId,owner,search,type,user.id],
          "CASE WHEN n.kind='folder' THEN 0 ELSE 1 END,n.created_at DESC,n.id DESC", page)
        return { ...list, breadcrumbs, allowedActions }
      })
    } catch (error) { return failure(reply, error) }
  })

  app.post('/api/folders', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      const body = req.body as { name?: unknown; parentId?: unknown } | null
      const name = validName(body?.name)
      const parent = uuid(body?.parentId, true)
      const item = await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        let owner = user.id
        if (parent) {
          const p = await client.query<Resource>(`SELECT n.id,n.owner_id FROM nodes n WHERE n.id=$1 AND n.kind='folder'
            AND ${stateWhere('active', 'n')} AND ${can('$2', 'files.mkdir', 'n')}`, [parent,user.id])
          if (!p.rows[0]) throw new HttpError(400, '目标文件夹不存在或不可用')
          owner = p.rows[0].owner_id
        }
        await lockOwner(client, owner)
        if (!await activeParent(client, parent, owner)) throw new HttpError(400, '目标文件夹不存在或不可用')
        await requireAction(client, user, 'files.mkdir', { ownerId: owner, nodeId: parent })
        const id = randomUUID()
        await retryUniqueName(client, name, 'folder', candidate => client.query(
          "INSERT INTO nodes(id,owner_id,parent_id,kind,name,created_by) VALUES($1,$2,$3,'folder',$4,$5)", [id,owner,parent,candidate,user.id],
        ).then(() => {}))
        return getItem(client, id, user, true)
      })
      return { item }
    } catch (error) { return failure(reply, error) }
  })

  app.patch('/api/files/:id', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      const id = uuid((req.params as { id: unknown }).id)!
      const body = req.body as { name?: unknown; parentId?: unknown } | null
      if (!body || typeof body !== 'object') throw new HttpError(400, '修改内容无效')
      const changeName = Object.prototype.hasOwnProperty.call(body, 'name')
      const changeParent = Object.prototype.hasOwnProperty.call(body, 'parentId')
      if (!changeName && !changeParent) throw new HttpError(400, '请选择修改内容')
      const name = changeName ? validName(body.name) : undefined
      const parent = changeParent ? uuid(body.parentId, true) : undefined
      const item = await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const node = await lockRecord(client, id, user, 'active', changeName ? 'files.rename' : 'files.move')
        const target = parent === undefined ? node.parent_id : parent
        let verifyMove: (() => Promise<void>)|undefined
        if (changeParent) {
          if (changeName) await requireAction(client, user, 'files.move', { ownerId: node.owner_id, nodeId: id })
          // Null selects the actor's own virtual root; a foreign node can
          // only be moved to an explicit folder in its existing owner's tree.
          if (target === null && node.owner_id !== user.id) throw new HttpError(400, '目标文件夹不属于该账号')
          if (!await activeParent(client, target, node.owner_id)) throw new HttpError(400, '目标文件夹不存在或不属于该账号')
          await requireAction(client, user, 'files.move', { ownerId: node.owner_id, nodeId: target })
          if (node.kind === 'folder' && target) {
            const cycle = await client.query(`WITH RECURSIVE ancestors AS (
              SELECT id,parent_id FROM nodes WHERE id=$1 AND owner_id=$2
              UNION SELECT n.id,n.parent_id FROM nodes n JOIN ancestors a ON n.id=a.parent_id WHERE n.owner_id=$2
            ) SELECT id FROM ancestors WHERE id=$3`, [target,node.owner_id,id])
            if (cycle.rowCount) throw new HttpError(400, '文件夹不能移动到自身或其子目录')
          }
          if (target !== node.parent_id && user.role !== 'ADMIN') {
            // An ancestor move changes inherited rules even for older trash
            // and archived descendants. Require move on the entire branch.
            await requireBranchMove(client, id, user)
            verifyMove = await moveEntitlementCheck(client, node, target, user)
          }
        }
        await retryUniqueName(client, name ?? node.name, node.kind, async candidate => {
          if (changeParent) await client.query('UPDATE nodes SET name=$1,parent_id=$2,updated_at=now() WHERE id=$3', [candidate,target,id])
          else await client.query('UPDATE nodes SET name=$1,updated_at=now() WHERE id=$2', [candidate,id])
        })
        if (verifyMove) await verifyMove()
        if (target !== node.parent_id) await revokeLostShares(client)
        return getItem(client, id, user)
      }, { topology: changeParent })
      return { item }
    } catch (error) { return failure(reply, error) }
  })

  app.post('/api/files/trash', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      const ids = idList(req.body)
      const results: { id: string; ok: boolean; error?: string }[] = []
      for (const id of ids) {
        try {
          const validId = uuid(id)!
          await authenticatedTransaction(pool, user, req.authSessionId, async client => {
            const node = await lockRecord(client, validId, user, 'active', 'files.trash')
            const entries = (await lockedSubtree(client, node, 'active')).map(row => row.id)
            await requireSubtreeAction(client, user, 'files.trash', entries)
            await client.query(`UPDATE nodes SET original_parent_id=parent_id,trash_batch=$2,deleted_at=now(),updated_at=now()
              WHERE id=ANY($1::uuid[])`, [entries,randomUUID()])
          }, { topology: true })
          results.push({ id, ok: true })
        } catch (error) { endBulkOnAuthError(error); results.push({ id, ok: false, error: itemError(error, '移入回收站失败') }) }
      }
      return { results }
    } catch (error) { return failure(reply, error) }
  })

  app.get('/api/trash', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      return await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const query=req.query as Record<string,unknown>
        const scope=scopeOf(query.scope)
        const owner=await ownerFilter(client,user,scope,query.ownerId,['trash.list'])
        return deletedPage(client,user,'trash',scope,owner,query)
      })
    } catch (error) { return failure(reply, error) }
  })

  app.post('/api/trash/restore', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      const ids = idList(req.body)
      const results: { id: string; ok: boolean; error?: string }[] = []
      for (const id of ids) {
        try {
          const validId = uuid(id)!
          await authenticatedTransaction(pool, user, req.authSessionId, async client => {
            const root = await lockRecord(client, validId, user, 'trash', 'trash.restore')
            if (!root.trash_batch) throw new HttpError(400, '回收记录无效')
            const entries = await lockedSubtree(client, root, 'trash')
            await requireSubtreeAction(client, user, 'trash.restore', entries.map(row => row.id))
            if (entries.some(node => node.purge_started_at || node.purge_root_id)) throw new HttpError(409, '永久删除未完成，请重试删除')
            if (entries.some(node => node.parent_id !== node.original_parent_id)) throw new HttpError(409, '原始目录已变化，无法恢复')
            let rootParent = root.parent_id
            if (!await activeParent(client, rootParent, root.owner_id)) {
              await restoreFallback(client, root, user)
              rootParent = null
            }
            for (const node of entries) {
              const parent = node.id === root.id ? rootParent : node.parent_id
              await retryUniqueName(client, node.name, node.kind, async candidate => {
                const updated = await client.query(
                  'UPDATE nodes SET name=$1,parent_id=$2,deleted_at=NULL,trash_batch=NULL,original_parent_id=NULL,updated_at=now() WHERE id=$3 AND purge_started_at IS NULL AND purge_root_id IS NULL AND archived_at IS NULL', [candidate,parent,node.id],
                )
                if (!updated.rowCount) throw new HttpError(409, '永久删除未完成，请重试删除')
              })
            }
            if (rootParent !== root.parent_id) await revokeLostShares(client)
          }, { topology: true })
          results.push({ id, ok: true })
        } catch (error) { endBulkOnAuthError(error); results.push({ id, ok: false, error: itemError(error, '恢复失败') }) }
      }
      return { results }
    } catch (error) { return failure(reply, error) }
  })

  app.get('/api/admin/deleted-files', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      return await authenticatedTransaction(pool, user, req.authSessionId, async client => {
        const query = req.query as Record<string, unknown>
        await requireArchiveRoute(client,user,'archive.list')
        return deletedPage(client,user,'archive','all',uuid(query.ownerId,true),query)
      })
    } catch (error) { return failure(reply, error) }
  })

  app.post('/api/admin/deleted-files/restore', async (req, reply) => {
    const user = requireUser(req, reply)
    if (!user) return reply
    try {
      const ids = idList(req.body)
      const results: { id: string; ok: boolean; error?: string }[] = []
      for (const id of ids) {
        try {
          const validId = uuid(id)!
          await authenticatedTransaction(pool, user, req.authSessionId, async client => {
            await requireArchiveRoute(client, user, 'archive.restore')
            const root = await lockRecord(client, validId, user, 'archive', 'archive.restore')
            if (!root.archive_batch) throw new HttpError(409, '归档批次无效')
            const entries = await lockedSubtree(client, root, 'archive')
            await requireSubtreeAction(client, user, 'archive.restore', entries.map(row => row.id))
            if (entries.some(node => node.purge_started_at || node.purge_root_id)) throw new HttpError(409, '历史删除状态待核查')
            // Archive restore only changes lifecycle state; it never re-parents.
            const changed = await client.query(`UPDATE nodes SET archived_at=NULL,archive_batch=NULL,archive_reason=NULL,
              deleted_at=now(),updated_at=now() WHERE id=ANY($1::uuid[]) AND archived_at IS NOT NULL AND purge_started_at IS NULL AND purge_root_id IS NULL`, [entries.map(row => row.id)])
            if (changed.rowCount !== entries.length) throw new HttpError(409, '归档状态已变化，请稍后重试')
          }, { topology: true, accountAdministration: true })
          results.push({ id, ok: true })
        } catch (error) { endBulkOnAuthError(error); results.push({ id, ok: false, error: itemError(error, '恢复归档失败') }) }
      }
      return { results }
    } catch (error) { return failure(reply, error) }
  })
}
