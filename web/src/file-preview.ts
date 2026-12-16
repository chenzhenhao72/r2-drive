import { onBeforeUnmount, ref } from 'vue'
import { hasNode } from './access-control'
import { api } from './api'
import type { DriveNode, PrivatePreview } from './types'

export type PreviewMode = 'active' | 'trash' | 'archive'

export function canOpenNode(node:DriveNode, mode:PreviewMode):boolean {
  if (node.kind==='folder') return hasNode(node,mode==='active' ? 'files.list' : `${mode}.list`)
  // The server includes files.preview only after checking the phase and node ACL.
  return (mode==='active' || !node.purgePending) && hasNode(node,'files.preview')
}
export function itemOpenLabel(node:DriveNode):string {
  return `${node.kind==='folder' ? '打开文件夹' : '预览'} ${node.name}`
}
export function previewPath(id:string, mode:PreviewMode, thumbnail=false):string {
  const key=encodeURIComponent(id)
  if (mode==='active') return `/api/files/${key}/access`
  const base=mode==='trash' ? '/api/trash' : '/api/admin/deleted-files'
  return `${base}/${key}/preview${thumbnail ? '?thumbnail=1' : ''}`
}

export function usePreviewThumbnails() {
  const thumbUrls=ref<Record<string,string>>({}), thumbSequence=ref(0)
  const retries=new Set<string>()
  function clear() {
    thumbSequence.value++; retries.clear(); thumbUrls.value={}
  }
  onBeforeUnmount(clear)

  async function load(node:DriveNode,mode:PreviewMode,sequence:number) {
    try {
      const {thumbnailUrl}=await api.request<Pick<PrivatePreview,'thumbnailUrl'>>(previewPath(node.id,mode,true))
      if (sequence===thumbSequence.value && thumbnailUrl) thumbUrls.value={...thumbUrls.value,[node.id]:thumbnailUrl}
    } catch { /* Keep the type icon if an object is missing or the ACL changed. */ }
  }
  function queue(items:DriveNode[],mode:PreviewMode) {
    const sequence=thumbSequence.value
    const eligible=items.filter(node=>node.kind==='file' && node.hasThumbnail && canOpenNode(node,mode))
    let next=0
    const fill=async()=>{
      while (sequence===thumbSequence.value && next<eligible.length) await load(eligible[next++],mode,sequence)
    }
    for (let i=0;i<Math.min(3,eligible.length);i++) void fill()
  }
  function retry(node:DriveNode,mode:PreviewMode,event:Event) {
    const image=event.target as HTMLImageElement, sequence=Number(image.dataset.thumbnailSequence)
    if (sequence!==thumbSequence.value || !canOpenNode(node,mode) || image.getAttribute('src')!==thumbUrls.value[node.id]) return
    const remaining={...thumbUrls.value}; delete remaining[node.id]; thumbUrls.value=remaining
    if (retries.has(node.id)) return
    retries.add(node.id)
    void load(node,mode,sequence)
  }
  return {thumbUrls,thumbSequence,clear,queue,retry}
}
