import type { ApiRequest, BatchResult, User } from './types'

export type ShareValidity = '1h'|'1d'|'7d'|'30d'|'forever'|'custom'
export type SharePayload = {validity:ShareValidity; expiresAt?:string}
export type RestoreResult = BatchResult['results'][number]
const validities:ShareValidity[]=['1h','1d','7d','30d','forever','custom']

export function sharePayload(validity:ShareValidity,localValue:string,now=Date.now()):SharePayload {
  if (!validities.includes(validity)) throw new Error('请选择有效期')
  if (validity!=='custom') return {validity}
  const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localValue)
  if (!match) throw new Error('请选择有效的自定义到期时间')
  const [year,month,day,hour,minute]=match.slice(1).map(Number)
  const date=new Date(year,month-1,day,hour,minute)
  if (date.getFullYear()!==year || date.getMonth()!==month-1 || date.getDate()!==day || date.getHours()!==hour || date.getMinutes()!==minute || date.getTime()<=now) throw new Error('自定义到期时间须为有效的未来时间')
  return {validity,expiresAt:date.toISOString()}
}
export function toLocalDateTime(value:string|null|undefined):string {
  if (!value) return ''
  const date=new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad=(n:number)=>String(n).padStart(2,'0')
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
export function isBuiltinRole(role:{systemKey?:string|null}):boolean { return role.systemKey==='ADMIN' || role.systemKey==='USER' }
export function ownerLabel(user:Pick<User,'username'|'status'>):string {
  return `${user.username}${user.status==='DISABLED'?'（已停用）':user.status==='DELETED'?'（已删除）':''}`
}
export function archivedQuery(page:number,q:string,ownerId:string,parentId?:string|null):string {
  const query=new URLSearchParams({page:String(page),q,ownerId})
  if (parentId!==undefined) query.set('parentId',parentId ?? '')
  return query.toString()
}
export async function restoreArchived(request:ApiRequest,ids:string[]):Promise<RestoreResult[]> {
  if (!ids.length) return []
  const result=await request<BatchResult>('/api/admin/deleted-files/restore',{method:'POST',body:{ids}})
  const byId=new Map(result.results.map(item=>[item.id,item]))
  return ids.map(id=>byId.get(id) || {id,ok:false,error:'服务端未返回处理结果'})
}
export function readShare<T>(request:ApiRequest,id:string):Promise<T> {return request<T>(`/api/files/${encodeURIComponent(id)}/share`)}
export function saveShare<T>(request:ApiRequest,id:string,exists:boolean,body:SharePayload):Promise<T> {return request<T>(`/api/files/${encodeURIComponent(id)}/share`,{method:exists?'PATCH':'POST',body})}
export function revokeShare<T>(request:ApiRequest,id:string):Promise<T> {return request<T>(`/api/files/${encodeURIComponent(id)}/share`,{method:'DELETE'})}
export function resetUserPassword<T>(request:ApiRequest,id:string,password:string):Promise<T> {return request<T>(`/api/admin/users/${encodeURIComponent(id)}/password`,{method:'POST',body:{password}})}
export function restoreUser<T>(request:ApiRequest,id:string,password:string):Promise<T> {return request<T>(`/api/admin/users/${encodeURIComponent(id)}/restore`,{method:'POST',body:{password}})}
