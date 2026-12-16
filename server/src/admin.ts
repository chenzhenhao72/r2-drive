import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import * as argon2 from 'argon2'
import { requireUser, type User, type UserStatus } from './auth'
import { accessContext, guardPermissions, permission, PolicyBusyError, revokeLostShares, type Scope, type UserRule, type NodeRule } from './permissions'

class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
type UserRow = { id: string; username: string; role: 'ADMIN'|'USER'; role_id: string; role_name: string; status: UserStatus; permission_pending: boolean }
type RoleRow = { id: string; name: string; description: string; system_key: 'ADMIN'|'USER'|null; effective_role: 'ADMIN'|'USER'; permissions: Record<string,Scope> }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 50
const userColumns = 'u.id,u.username,u.role,u.role_id,u.status,u.permission_pending,r.name AS role_name'
const roleColumns = `id,name,description,system_key,effective_role,
  CASE WHEN system_key='ADMIN' THEN (SELECT json_object_agg(key,'all'::text) FROM storage_catalog)
    ELSE COALESCE((SELECT json_object_agg(p.action,p.scope) FROM storage_role_rules p WHERE p.role_id=roles.id),'{}'::json)
  END AS permissions`
async function userJSON(client: PoolClient, row: UserRow, actor: User, canChangeStatus = false) {
  const { roles, globalActions } = await accessContext(client,{id:row.id,role:row.role})
  const { rows: permissionOverrides } = actor.role === 'ADMIN' ? await client.query<UserRule>(
    'SELECT action,scope,effect FROM storage_user_rules WHERE user_id=$1 ORDER BY action,scope',[row.id]) : {rows:[]}
  const allowedActions = actor.role === 'ADMIN'
    ? ['users.roles','users.edit','users.password','users.delete','users.restore','users.status']
    : canChangeStatus && row.id !== actor.id && row.status !== 'DELETED' && !await privilegedTarget(client,row) ? ['users.status'] : []
  return { id: row.id, username: row.username, role: row.role, roleId: row.role_id, roleName: row.role_name,
    status: row.status, permissionPending: row.permission_pending, roles, permissionOverrides, globalActions, allowedActions }
}
const roleJSON = (row: RoleRow) => ({ id: row.id, name: row.name, description: row.description, systemKey: row.system_key, effectiveRole: row.effective_role, permissions: row.permissions })

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError(400, '标识无效')
  return value.toLowerCase()
}
function bodyRecord(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求内容无效')
  const body = value as Record<string, unknown>
  if (Object.keys(body).some(key => !keys.includes(key))) throw new HttpError(400, '请求包含未知字段')
  return body
}
function nameValue(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new HttpError(400, `${label}无效`)
  const valueTrimmed = value.trim()
  if (!valueTrimmed || valueTrimmed.length > max || /[\u0000-\u001f\u007f]/.test(valueTrimmed)) throw new HttpError(400, `${label}无效`)
  return valueTrimmed
}
function descriptionValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new HttpError(400, '角色说明无效')
  return value.trim()
}
function passwordValue(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 1024) throw new HttpError(400, '密码长度须为 8 至 1024 个字符')
  return value
}
function pageValue(value: unknown): number {
  if (value === undefined || value === '') return 1
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new HttpError(400, '页码无效')
  const page = Number(value)
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * PAGE_SIZE)) throw new HttpError(400, '页码无效')
  return page
}
function searchValue(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > 255) throw new HttpError(400, '搜索内容无效')
  return value.trim()
}
function currentAdmin(req: FastifyRequest, reply: FastifyReply, delegated = false): User | null {
  const user = requireUser(req, reply)
  if (!user) return null
  if ((!delegated && user.role !== 'ADMIN') || user.status !== 'ACTIVE') {
    void reply.code(403).send({ error: '仅管理员可执行此操作' })
    return null
  }
  return user
}
async function handle(reply: FastifyReply, operation: () => Promise<unknown>) {
  try { return await operation() } catch (error) {
    if (error instanceof HttpError || error instanceof PolicyBusyError) return reply.code(error.status).send({ error: error.message })
    const code = (error as { code?: string } | null)?.code
    if (code === '23505') return reply.code(409).send({ error: '名称已存在' })
    if (code === '23503') return reply.code(409).send({ error: '角色仍被账号使用或数据已变化' })
    if (code === '55P03') return reply.code(409).send({ error: '当前账号正在处理文件，请稍后重试' })
    return reply.code(500).send({ error: '操作失败，请稍后重试' })
  }
}
async function ownerLock(client: PoolClient, id: string) {
  const result = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [id])
  if (!result.rows[0]?.acquired) throw new HttpError(409, '当前账号正在处理文件，请稍后重试')
}
async function assertActiveAdmin(client: PoolClient, req: FastifyRequest, actor: User, lock: 'SHARE'|'UPDATE', delegatedAction?: string) {
  const valid = await client.query(`SELECT u.id FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE u.id=$1 AND u.status='ACTIVE' AND NOT u.permission_pending AND u.role=$3 AND s.id=$2 AND s.expires_at>clock_timestamp()
    FOR ${lock} OF u NOWAIT`, [actor.id,req.authSessionId,actor.role])
  if (!valid.rowCount) throw new HttpError(403, '管理员会话已失效')
  // Logout deletes a session without locking its user row; lock and recheck it
  // separately so an already-revoked session never authorizes this transaction.
  const session = await client.query('SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp() FOR SHARE NOWAIT', [req.authSessionId,actor.id])
  if (!session.rowCount) throw new HttpError(403, '管理员会话已失效')
  if (actor.role !== 'ADMIN' && (!delegatedAction || !await permission(client,actor,delegatedAction))) throw new HttpError(403,'无权执行此操作')
}
async function adminRead<T>(pool: Pool, req: FastifyRequest, actor: User, action: (client: PoolClient) => Promise<T>, delegatedAction?: string): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await guardPermissions(client,actor)
    await assertActiveAdmin(client, req, actor, 'SHARE',delegatedAction)
    const result = await action(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}
async function adminMutation<T>(pool: Pool, req: FastifyRequest, actor: User, action: (client: PoolClient) => Promise<T>, delegatedAction?: string): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // All account/role changes share a lock so last-admin checks serialize.
    const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended('self-storage-account-admin',0)) AS acquired")
    if (!lock.rows[0]?.acquired) throw new HttpError(409, '用户管理正在处理，请稍后重试')
    await guardPermissions(client,actor,true)
    await assertActiveAdmin(client, req, actor, 'UPDATE',delegatedAction)
    const result = await action(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}
async function lockedUser(client: PoolClient, id: string): Promise<UserRow> {
  await ownerLock(client, id)
  const result = await client.query<UserRow>(`SELECT ${userColumns} FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1 FOR UPDATE OF u NOWAIT`, [id])
  if (!result.rows[0]) throw new HttpError(404, '账号不存在')
  return result.rows[0]
}
async function readUser(client: PoolClient, id: string): Promise<UserRow> {
  const result = await client.query<UserRow>(`SELECT ${userColumns} FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1`, [id])
  if (!result.rows[0]) throw new HttpError(404, '账号不存在')
  return result.rows[0]
}
async function readRole(client: PoolClient, id: string): Promise<RoleRow> {
  const result = await client.query<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE id=$1`, [id])
  if (!result.rows[0]) throw new HttpError(404, '角色不存在')
  return result.rows[0]
}
async function preserveAdmin(client: PoolClient, previous: UserRow, nextRole: 'ADMIN'|'USER', nextStatus: UserStatus) {
  if (previous.role !== 'ADMIN' || previous.status !== 'ACTIVE' || (nextRole === 'ADMIN' && nextStatus === 'ACTIVE')) return
  const count = await client.query<{ n: string }>("SELECT count(*) AS n FROM users WHERE role='ADMIN' AND status='ACTIVE'")
  if (Number(count.rows[0].n) <= 1) throw new HttpError(409, '至少保留一个启用的管理员')
}

function requestedRoles(body: Record<string,unknown>): string[] | undefined {
  if ('roleId' in body && 'roleIds' in body) throw new HttpError(400,'请使用一种角色字段')
  if ('roleId' in body) return [identifier(body.roleId)]
  if (!('roleIds' in body)) return undefined
  if (!Array.isArray(body.roleIds) || body.roleIds.length > 50) throw new HttpError(400,'最多可分配 50 个角色')
  const ids = body.roleIds.map(identifier)
  if (new Set(ids).size !== ids.length) throw new HttpError(400,'角色不可重复')
  return ids
}
async function resolveRoles(client: PoolClient, ids: string[]) {
  if (!ids.length) {
    const {rows} = await client.query<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE system_key='USER'`)
    if (!rows[0]) throw new HttpError(409,'缺少内置普通用户角色')
    return {primary:rows[0],extra:[],pending:true}
  }
  const roles = []
  for (const id of ids) roles.push(await readRole(client,id))
  if (roles.length > 1 && roles.some(role => role.effective_role === 'ADMIN')) {
    throw new HttpError(400,'内置管理员无需叠加其他角色')
  }
  return {primary:roles[0],extra:ids.slice(1),pending:false}
}
async function saveExtraRoles(client: PoolClient,userId: string,roles: string[]) {
  await client.query('DELETE FROM storage_user_roles WHERE user_id=$1',[userId])
  if (roles.length) await client.query('INSERT INTO storage_user_roles (user_id,role_id) SELECT $1,id FROM unnest($2::uuid[]) AS roles(id)',[userId,roles])
}
async function privilegedTarget(client: PoolClient,row: UserRow): Promise<boolean> {
  if (row.role === 'ADMIN') return true
  const {rows} = await client.query<{privileged:boolean}>(`SELECT
    EXISTS (SELECT 1 FROM storage_role_rules p JOIN storage_memberships m ON m.role_id=p.role_id
      JOIN storage_catalog c ON c.key=p.action WHERE m.user_id=$1 AND (p.scope='all' OR c.key IN ('archive.list','archive.restore')))
    OR EXISTS (SELECT 1 FROM storage_user_rules p JOIN storage_catalog c ON c.key=p.action
      WHERE p.user_id=$1 AND p.effect='ALLOW' AND (p.scope='all' OR c.key IN ('archive.list','archive.restore')))
    OR EXISTS (SELECT 1 FROM storage_node_rules p JOIN nodes n ON n.id=p.node_id
      WHERE p.effect='ALLOW' AND (n.owner_id IS DISTINCT FROM $1 OR p.action IN ('archive.list','archive.restore'))
      AND ((p.subject_type='USER' AND p.subject_id=$1) OR (p.subject_type='ROLE' AND p.subject_id IN
        (SELECT role_id FROM storage_memberships WHERE user_id=$1)))) AS privileged`,[row.id])
  return rows[0].privileged
}
async function catalog(client: PoolClient) {
  const {rows} = await client.query<{key:string;label:string;group:string;resource:boolean}>(
    `SELECT key,label,section AS "group",resource FROM storage_catalog ORDER BY CASE section WHEN '文件' THEN 1 WHEN '分享' THEN 2 WHEN '回收站' THEN 3 WHEN '归档' THEN 4 ELSE 5 END, key`)
  return rows
}
function effectValue(value: unknown): 'ALLOW'|'DENY' {
  if (value !== 'ALLOW' && value !== 'DENY') throw new HttpError(400,'权限取值无效')
  return value
}
async function replaceRoleRules(client: PoolClient,roleId:string,value:unknown) {
  const items = await catalog(client)
  const values = bodyRecord(value,items.map(item=>item.key))
  for (const {key,resource} of items) {
    if (!(key in values)) continue
    if (values[key] !== 'all' && (values[key] !== 'mine' || !resource)) throw new HttpError(400,'权限范围无效')
  }
  await client.query('DELETE FROM storage_role_rules WHERE role_id=$1',[roleId])
  await client.query('INSERT INTO storage_role_rules (role_id,action,scope) SELECT $1,key,value FROM json_each_text($2::json)',
    [roleId,JSON.stringify(values)])
}
async function replaceUserRules(client: PoolClient,userId:string,value:unknown,role:User['role']) {
  if (!Array.isArray(value) || value.length > 100) throw new HttpError(400,'个人权限规则无效')
  if (role==='ADMIN' && value.length) throw new HttpError(400,'内置管理员权限固定')
  const items = new Map((await catalog(client)).map(i=>[i.key,i]))
  const seen = new Set<string>()
  const rules: UserRule[] = value.map(rule => {
    const {action,scope,effect} = bodyRecord(rule,['action','scope','effect'])
    const item = typeof action==='string' ? items.get(action) : undefined
    if (!item || (scope !== 'all' && (scope !== 'mine' || !item.resource))) throw new HttpError(400,'权限规则或范围无效')
    const key = item.key + ':' + scope
    if (seen.has(key)) throw new HttpError(400,'权限规则不可重复')
    seen.add(key)
    return {action:item.key,scope,effect:effectValue(effect)}
  })
  await client.query('DELETE FROM storage_user_rules WHERE user_id=$1',[userId])
  await client.query(`INSERT INTO storage_user_rules(user_id,action,scope,effect)
    SELECT $1,action,scope,effect FROM json_to_recordset($2::json) AS rules(action text,scope text,effect text)`,[userId,JSON.stringify(rules)])
}
async function readNodeRules(client: PoolClient,id: string) {
  const {rows} = await client.query<NodeRule>(`SELECT subject_type AS "subjectType",subject_id AS "subjectId",action,effect
    FROM storage_node_rules WHERE node_id=$1 ORDER BY subject_type,subject_id,action`,[id])
  return {rules:rows}
}
async function replaceNodeRules(client: PoolClient,id:string,value:unknown) {
  if (!Array.isArray(value) || value.length > 500) throw new HttpError(400,'最多可配置 500 条文件权限')
  const items = new Set((await catalog(client)).filter(item=>item.resource).map(item=>item.key))
  const seen = new Set<string>()
  const lookedUp = new Set<string>()
  const rules: NodeRule[] = []
  for (const entry of value) {
    const {subjectType,subjectId,action,effect} = bodyRecord(entry,['subjectType','subjectId','action','effect'])
    if ((subjectType !== 'USER' && subjectType !== 'ROLE') || typeof action !== 'string' || !items.has(action)) throw new HttpError(400,'文件权限类型无效')
    const subject = identifier(subjectId)
    const pair = subjectType + ':' + subject
    const key = pair + ':' + action
    if (seen.has(key)) throw new HttpError(400,'文件权限规则不可重复')
    seen.add(key)
    if (!lookedUp.has(pair)) {
      const result = subjectType === 'USER'
        ? await client.query("SELECT id FROM users WHERE id=$1 AND role='USER' AND status<>'DELETED'",[subject])
        : await client.query("SELECT id FROM roles WHERE id=$1 AND effective_role='USER'",[subject])
      if (!result.rowCount) throw new HttpError(400,'请选择有效的用户或角色')
      lookedUp.add(pair)
    }
    rules.push({subjectType,subjectId:subject,action,effect:effectValue(effect)})
  }
  await client.query('DELETE FROM storage_node_rules WHERE node_id=$1',[id])
  await client.query(`INSERT INTO storage_node_rules(node_id,subject_type,subject_id,action,effect)
    SELECT $1,"subjectType","subjectId",action,effect FROM json_to_recordset($2::json)
      AS rules("subjectType" text,"subjectId" uuid,action text,effect text)`,[id,JSON.stringify(rules)])
}
export async function registerAdmin(app: FastifyInstance, pool: Pool): Promise<void> {
  app.get('/api/admin/permission-catalog', async (req, reply) => {
    const actor = currentAdmin(req,reply); if (!actor) return reply
    return handle(reply,()=>adminRead(pool,req,actor,async client=>({items:await catalog(client)})))
  })
  app.get('/api/admin/files/:id/permissions', async (req, reply) => {
    const actor = currentAdmin(req,reply); if (!actor) return reply
    return handle(reply,()=>adminRead(pool,req,actor,async client=>{
      const id = identifier((req.params as {id:unknown}).id)
      if (!(await client.query('SELECT id FROM nodes WHERE id=$1',[id])).rowCount) throw new HttpError(404,'文件或文件夹不存在')
      return readNodeRules(client,id)
    }))
  })
  app.put('/api/admin/files/:id/permissions', async (req, reply) => {
    const actor = currentAdmin(req,reply); if (!actor) return reply
    return handle(reply,()=>adminMutation(pool,req,actor,async client=>{
      const id = identifier((req.params as {id:unknown}).id)
      const body = bodyRecord(req.body,['rules'])
      if (!(await client.query('SELECT id FROM nodes WHERE id=$1 FOR SHARE NOWAIT',[id])).rowCount) throw new HttpError(404,'文件或文件夹不存在')
      await replaceNodeRules(client,id,body.rules)
      await revokeLostShares(client)
      return readNodeRules(client,id)
    }))
  })
  app.get('/api/admin/users', async (req, reply) => {
    const actor = currentAdmin(req, reply,true); if (!actor) return reply
    return handle(reply, async () => {
      if (actor.role !== 'ADMIN' && !await permission(pool,actor,'users.list')) throw new HttpError(403,'无权执行此操作')
      const query = req.query as Record<string, unknown>
      const page = pageValue(query.page), q = searchValue(query.q)
      const status = query.status === undefined || query.status === '' ? null : query.status
      if (status !== null && status !== 'ACTIVE' && status !== 'DISABLED' && status !== 'DELETED') throw new HttpError(400, '账号状态无效')
      const where = "($1::text='' OR position(lower($1) in lower(u.username))>0) AND ($2::text IS NULL OR u.status=$2)"
      return adminRead(pool, req, actor, async client => {
        const count = await client.query<{ n: string }>(`SELECT count(*) AS n FROM users u WHERE ${where}`, [q,status])
        const rows = await client.query<UserRow>(`SELECT ${userColumns} FROM users u JOIN roles r ON r.id=u.role_id WHERE ${where} ORDER BY u.username,u.id LIMIT $3 OFFSET $4`, [q,status,PAGE_SIZE,(page-1)*PAGE_SIZE])
        const canChangeStatus = actor.role === 'ADMIN' || await permission(client,actor,'users.status')
        const items = []
        for (const row of rows.rows) items.push(await userJSON(client,row,actor,canChangeStatus))
        return { items, total: Number(count.rows[0].n), page, pageSize: PAGE_SIZE }
      },'users.list')
    })
  })
  app.post('/api/admin/users', async (req, reply) => {
    const actor = currentAdmin(req, reply,true); if (!actor) return reply
    return handle(reply, async () => {
      if (actor.role !== 'ADMIN' && !await permission(pool,actor,'users.create')) throw new HttpError(403,'无权执行此操作')
      const body = bodyRecord(req.body, ['username','roleId','roleIds','password','permissionOverrides'])
      if (actor.role !== 'ADMIN' && ('roleId' in body || 'roleIds' in body || 'permissionOverrides' in body)) {
        throw new HttpError(403,'只有内置管理员可以分配角色和权限')
      }
      const username = nameValue(body.username, '用户名', 255), ids = requestedRoles(body)
      const hash = await argon2.hash(passwordValue(body.password), { type: argon2.argon2id })
      return adminMutation(pool, req, actor, async client => {
        const assigned = await resolveRoles(client,ids ?? [])
        const id = randomUUID()
        await client.query('INSERT INTO users(id,username,password_hash,role,role_id,status,permission_pending) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [id,username,hash,assigned.primary.effective_role,assigned.primary.id,'ACTIVE',assigned.pending])
        await saveExtraRoles(client,id,assigned.extra)
        if (body.permissionOverrides !== undefined) await replaceUserRules(client,id,body.permissionOverrides,assigned.primary.effective_role)
        return { user: await userJSON(client,await readUser(client,id),actor,await permission(client,actor,'users.status')) }
      },'users.create')
    })
  })
  app.patch('/api/admin/users/:id', async (req, reply) => {
    const actor = currentAdmin(req, reply,true); if (!actor) return reply
    return handle(reply, async () => {
      if (actor.role !== 'ADMIN' && !await permission(pool,actor,'users.status')) throw new HttpError(403,'无权执行此操作')
      const id = identifier((req.params as { id: unknown }).id)
      const body = bodyRecord(req.body, ['username','roleId','roleIds','status','permissionOverrides'])
      if (!Object.keys(body).length) throw new HttpError(400, '请选择修改内容')
      if (actor.role !== 'ADMIN' && (Object.keys(body).length !== 1 || !('status' in body))) {
        throw new HttpError(403,'只有内置管理员可以修改账号的角色和其他设置')
      }
      const username = body.username === undefined ? undefined : nameValue(body.username, '用户名', 255)
      const ids = requestedRoles(body)
      if (body.status !== undefined && body.status !== 'ACTIVE' && body.status !== 'DISABLED') throw new HttpError(400, '账号状态无效')
      return adminMutation(pool, req, actor, async client => {
        const user = await lockedUser(client, id)
        if (user.status === 'DELETED') throw new HttpError(409, '已删除账号请先恢复')
        if (actor.role !== 'ADMIN' && (actor.id === id || await privilegedTarget(client,user))) throw new HttpError(403,'无权启用或停用此账号')
        const assigned = ids === undefined ? undefined : await resolveRoles(client,ids)
        const role = assigned?.primary ?? await readRole(client,user.role_id)
        const pending = assigned?.pending ?? user.permission_pending
        const status = (body.status ?? user.status) as UserStatus
        if (user.id === actor.id && (role.effective_role !== 'ADMIN' || status !== 'ACTIVE')) {
          throw new HttpError(409, '请由其他管理员停用或降级当前账号')
        }
        await preserveAdmin(client, user, role.effective_role, status)
        const newName = username ?? user.username
        await client.query('UPDATE users SET username=$1,role_id=$2,role=$3,status=$4,permission_pending=$5 WHERE id=$6',
          [newName,role.id,role.effective_role,status,pending,id])
        if (assigned) await saveExtraRoles(client,id,assigned.extra)
        if (role.effective_role === 'ADMIN') await client.query('DELETE FROM storage_user_rules WHERE user_id=$1',[id])
        if (body.permissionOverrides !== undefined) await replaceUserRules(client,id,body.permissionOverrides,role.effective_role)
        if (newName !== user.username || role.effective_role !== user.role || ('roleId' in body && role.id !== user.role_id) ||
            status !== user.status || pending !== user.permission_pending) await client.query('DELETE FROM sessions WHERE user_id=$1',[id])
        if (assigned || body.permissionOverrides !== undefined || status !== user.status) await revokeLostShares(client)
        return { user: await userJSON(client,await readUser(client,id),actor,await permission(client,actor,'users.status')) }
      },'users.status')
    })
  })
  app.post('/api/admin/users/:id/password', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const id = identifier((req.params as { id: unknown }).id)
      const body = bodyRecord(req.body, ['password'])
      const hash = await argon2.hash(passwordValue(body.password), { type: argon2.argon2id })
      return adminMutation(pool, req, actor, async client => {
        const user = await lockedUser(client, id)
        if (user.status === 'DELETED') throw new HttpError(409, '已删除账号请先恢复')
        await client.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash,id])
        await client.query('DELETE FROM sessions WHERE user_id=$1', [id])
        return { ok: true }
      })
    })
  })
  app.delete('/api/admin/users/:id', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const id = identifier((req.params as { id: unknown }).id)
      return adminMutation(pool, req, actor, async client => {
        const user = await lockedUser(client, id)
        if (user.status === 'DELETED') throw new HttpError(409, '账号已删除')
        if (user.id === actor.id) throw new HttpError(409, '请由其他管理员删除当前账号')
        await preserveAdmin(client, user, user.role, 'DELETED')
        // Lock current links first; account status, sessions and revocations commit together.
        const links = await client.query<{ id: string }>(`SELECT s.id FROM shares s JOIN nodes n ON n.id=s.node_id
          WHERE n.owner_id=$1 AND s.revoked_at IS NULL ORDER BY s.id FOR UPDATE OF s NOWAIT`, [id])
        await client.query("UPDATE users SET status='DELETED' WHERE id=$1", [id])
        await client.query('DELETE FROM sessions WHERE user_id=$1', [id])
        if (links.rows.length) await client.query("UPDATE shares SET revoked_at=now(),revoked_reason='USER_DELETED' WHERE id=ANY($1::uuid[])", [links.rows.map(row => row.id)])
        await revokeLostShares(client)
        return { ok: true }
      })
    })
  })
  app.post('/api/admin/users/:id/restore', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const id = identifier((req.params as { id: unknown }).id)
      const body = bodyRecord(req.body, ['password'])
      const hash = await argon2.hash(passwordValue(body.password), { type: argon2.argon2id })
      return adminMutation(pool, req, actor, async client => {
        const user = await lockedUser(client, id)
        if (user.status !== 'DELETED') throw new HttpError(409, '账号未处于删除状态')
        await client.query("UPDATE users SET status='ACTIVE',password_hash=$1 WHERE id=$2", [hash,id])
        await client.query('DELETE FROM sessions WHERE user_id=$1', [id])
        return { user: await userJSON(client,await readUser(client,id),actor) }
      })
    })
  })
  app.get('/api/admin/roles', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const query = req.query as Record<string, unknown>
      const page = pageValue(query.page), q = searchValue(query.q)
      return adminRead(pool, req, actor, async client => {
        const count = await client.query<{ n: string }>("SELECT count(*) AS n FROM roles WHERE $1::text='' OR position(lower($1) in lower(name))>0", [q])
        const rows = await client.query<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE $1::text='' OR position(lower($1) in lower(name))>0 ORDER BY name,id LIMIT $2 OFFSET $3`, [q,PAGE_SIZE,(page-1)*PAGE_SIZE])
        return { items: rows.rows.map(roleJSON), total: Number(count.rows[0].n), page, pageSize: PAGE_SIZE }
      })
    })
  })
  app.post('/api/admin/roles', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const body = bodyRecord(req.body, ['name','description','permissions'])
      const name = nameValue(body.name, '角色名称', 100), description = descriptionValue(body.description)
      return adminMutation(pool, req, actor, async client => {
        const id = randomUUID()
        await client.query('INSERT INTO roles(id,name,description,system_key) VALUES($1,$2,$3,NULL)', [id,name,description])
        if (body.permissions !== undefined) await replaceRoleRules(client,id,body.permissions)
        return { role: roleJSON(await readRole(client, id)) }
      })
    })
  })
  app.patch('/api/admin/roles/:id', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const id = identifier((req.params as { id: unknown }).id)
      const body = bodyRecord(req.body, ['name','description','permissions'])
      if (!Object.keys(body).length) throw new HttpError(400, '请选择修改内容')
      const name = body.name === undefined ? undefined : nameValue(body.name, '角色名称', 100)
      const description = body.description === undefined ? undefined : descriptionValue(body.description)
      return adminMutation(pool, req, actor, async client => {
        const role = await readRole(client, id)
        if (role.system_key) throw new HttpError(409,'系统角色只读，请复制后自定义')
        await client.query('UPDATE roles SET name=$1,description=$2 WHERE id=$3', [name ?? role.name,description ?? role.description,id])
        if (body.permissions !== undefined) {
          await replaceRoleRules(client,id,body.permissions)
          await revokeLostShares(client)
        }
        return { role: roleJSON(await readRole(client, id)) }
      })
    })
  })
  app.delete('/api/admin/roles/:id', async (req, reply) => {
    const actor = currentAdmin(req, reply); if (!actor) return reply
    return handle(reply, async () => {
      const id = identifier((req.params as { id: unknown }).id)
      return adminMutation(pool, req, actor, async client => {
        const role = await readRole(client, id)
        if (role.system_key) throw new HttpError(409, '系统角色保留')
        const users = await client.query('SELECT role_id FROM storage_memberships WHERE role_id=$1 LIMIT 1', [id])
        if (users.rowCount) throw new HttpError(409, '角色仍被账号使用')
        await client.query("DELETE FROM storage_node_rules WHERE subject_type='ROLE' AND subject_id=$1",[id])
        await client.query('DELETE FROM roles WHERE id=$1', [id])
        return { ok: true }
      })
    })
  })
}
