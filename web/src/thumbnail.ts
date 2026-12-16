import type { ApiRequest, DriveNode } from './types'
import { inferMimeType } from './upload.ts'
import type { PutBlob } from './upload'

function waitFor(target: EventTarget, success: string, timeout = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => finish(false), timeout)
    const ok = () => finish(true), fail = () => finish(false)
    function finish(done: boolean) { clearTimeout(timer); target.removeEventListener(success, ok); target.removeEventListener('error', fail); done ? resolve() : reject(new Error('无法读取媒体')) }
    target.addEventListener(success, ok, {once:true}); target.addEventListener('error', fail, {once:true})
  })
}
export async function renderThumbnail(file: File): Promise<Blob> {
  const objectUrl = URL.createObjectURL(file)
  let video: HTMLVideoElement | null = null
  try {
    let source: CanvasImageSource, width: number, height: number
    if (inferMimeType(file).startsWith('image/')) {
      const image = new Image(); image.src = objectUrl
      await image.decode(); source = image; width = image.naturalWidth; height = image.naturalHeight
    } else {
      video = document.createElement('video'); video.preload = 'auto'; video.muted = true; video.playsInline = true
      const loaded = waitFor(video, 'loadeddata'); video.src = objectUrl; await loaded
      if (Number.isFinite(video.duration) && video.duration > 1) {
        const seeked = waitFor(video, 'seeked'); video.currentTime = Math.min(1, video.duration / 4); await seeked
      }
      source = video; width = video.videoWidth; height = video.videoHeight
    }
    if (!width || !height) throw new Error('媒体尺寸无效')
    const ratio = Math.min(1, 512 / Math.max(width, height))
    const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(width * ratio)); canvas.height = Math.max(1, Math.round(height * ratio))
    const context = canvas.getContext('2d'); if (!context) throw new Error('无法生成缩略图')
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('无法编码缩略图')), 'image/jpeg', 0.8))
    if (blob.type !== 'image/jpeg' || blob.size > 2 * 1024 * 1024) throw new Error('缩略图格式或大小不符合要求')
    return blob
  } finally { if (video) { video.removeAttribute('src'); video.load() }; URL.revokeObjectURL(objectUrl) }
}
export async function uploadThumbnail(node: Pick<DriveNode, 'id'>, file: File, request: ApiRequest, put: PutBlob, render: (file: File) => Promise<Blob> = renderThumbnail): Promise<void> {
  const jpeg = await render(file)
  const id = encodeURIComponent(node.id)
  const signed = await request<{uploadUrl: string; key: string; headers: Record<string, string>}>(`/api/files/${id}/thumbnail`, {method:'POST',body:{contentType:'image/jpeg',sizeBytes:jpeg.size}})
  await put(signed.uploadUrl, jpeg, {signal:new AbortController().signal, headers:signed.headers, onProgress:()=>{}, requireEtag:false})
  await request(`/api/files/${id}/thumbnail/complete`, {method:'POST',body:{key:signed.key}})
}
