import type { AdminPage, ApiRequest, DriveNode, PermissionEffect, PermissionItem, PermissionScope, Role, Rule, User } from './types'

export const hasGlobal = (user:User, action:string):boolean => user.globalActions?.includes(action) === true
export const hasNode = (node:DriveNode|undefined|null, action:string):boolean => node?.allowedActions?.includes(action) === true
export const allNodesAllow = (nodes:DriveNode[], ids:string[], action:string):boolean => {
  const byId=new Map(nodes.map(node=>[node.id,node]))
  return ids.length>0 && ids.every(id=>hasNode(byId.get(id),action))
}

export async function listAll<T>(request:ApiRequest, path:string):Promise<T[]> {
  const first=await request<AdminPage<T>>(`${path}?page=1`)
  const items=[...first.items]
  for(let page=2;page<=Math.ceil(first.total/(first.pageSize || 50));page++) {
    items.push(...(await request<AdminPage<T>>(`${path}?page=${page}`)).items)
  }
  return items
}

export function catalogue(request:ApiRequest):Promise<PermissionItem[]> {
  return request<{items:PermissionItem[]}>('/api/admin/permission-catalog').then(result=>result.items)
}

export function catalogueGroups(items:PermissionItem[]):[string,PermissionItem[]][] {
  const groups=new Map<string,PermissionItem[]>()
  for(const item of items) {
    if(!groups.has(item.group))groups.set(item.group,[])
    groups.get(item.group)!.push(item)
  }
  return [...groups.entries()]
}

export function duplicateRule(rules:Rule[]):boolean {
  const keys=new Set(rules.map(rule=>`${rule.action}:${rule.scope}`))
  return keys.size!==rules.length
}

export function effectiveGrant(item:PermissionItem, scope:PermissionScope, roles:Role[], overrides:Rule[]) {
  const applies=(value:PermissionScope|undefined)=>value==='all' || (item.resource && scope==='mine' && value==='mine')
  const fixed=roles.filter(role=>role.systemKey==='ADMIN')
  const roleNames=(fixed.length ? fixed : roles.filter(role=>applies(role.permissions?.[item.key]))).map(role=>role.name)
  const rules=fixed.length ? [] : overrides.filter(rule=>rule.action===item.key && applies(rule.scope))
  const effect:PermissionEffect|null = rules.some(rule=>rule.effect==='DENY') ? 'DENY' : roleNames.length || rules.some(rule=>rule.effect==='ALLOW') ? 'ALLOW' : null
  return {effect,roleNames,rules}
}
