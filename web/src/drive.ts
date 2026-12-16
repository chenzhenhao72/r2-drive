import type { ApiRequest, BatchResult, DriveNode, User } from './types'

export type BatchAction = 'trash' | 'restore' | 'permanent'
export type ItemResult = BatchResult['results'][number]

// Uploads and new folders are always created in the signed-in user's tree.
export function canCreateInLocation(user: User, parentId: string | null, parentOwner: string | null, selectedOwner: string): boolean {
  return parentId ? parentOwner === user.id : !selectedOwner || selectedOwner === user.id
}

export function canRestoreSelection(nodes:Pick<DriveNode, 'id'|'purgePending'>[], ids:string[]):boolean {
  const byId=new Map(nodes.map(node=>[node.id,node]))
  return ids.every(id=>byId.has(id) && byId.get(id)?.purgePending !== true)
}

export function pageCount(total: number, pageSize = 50): number {
  return Math.max(1, Math.ceil(total / pageSize))
}

export async function runBatch(request: ApiRequest, action: BatchAction, ids: string[]): Promise<ItemResult[]> {
  if (!ids.length) return []
  if (action === 'permanent') {
    const results: ItemResult[] = []
    for (const id of ids) {
      try {
        await request(`/api/trash/${encodeURIComponent(id)}/permanent`, {method:'DELETE'})
        results.push({id,ok:true})
      } catch (error) {
        results.push({id,ok:false,error:error instanceof Error ? error.message : '删除失败'})
      }
    }
    return results
  }
  const path = action === 'trash' ? '/api/files/trash' : '/api/trash/restore'
  const response = await request<BatchResult>(path, {method:'POST',body:{ids}})
  const byId = new Map(response.results.map(result => [result.id,result]))
  return ids.map(id => byId.get(id) || {id,ok:false,error:'服务端未返回处理结果'})
}
