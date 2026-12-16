import { ApiError, ApiNetworkError } from './api.ts'
import { chatConversationPath } from './chat.ts'
import { inferMimeType, putBlob, TransferError } from './upload.ts'
import type { PutBlob } from './upload.ts'
import type { ApiRequest } from './types'

export interface ChatAttachment { attachmentId: string; abandon: () => Promise<void> }
interface UploadOptions {
  conversationId: string; file: File; signal: AbortSignal; request: ApiRequest
  onProgress: (bytes: number) => void; put?: PutBlob
  delay?: (ms: number, signal: AbortSignal) => Promise<void>
}

export function chatDeviceFileError(file: File) {
  if (!/^(image|video)\//.test(inferMimeType(file)) || inferMimeType(file) === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
    return '请选择图片或视频（不支持 SVG）'
  }
  return file.size <= 0 ? '文件为空，请选择有效文件' : ''
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(signal.reason) }
    signal.addEventListener('abort', cancel, {once:true})
    if (signal.aborted) cancel()
  })
}
function retryable(error: unknown) {
  if (error instanceof ApiNetworkError) return true
  if (error instanceof TransferError && ['network','expired','stall','etag'].includes(error.kind)) return true
  const status = error instanceof ApiError || error instanceof TransferError ? error.status : undefined
  return status === 408 || status === 429 || (status !== undefined && status >= 500)
}

export async function prepareChatAttachment({
  conversationId, file, signal, request, onProgress, put = putBlob, delay = wait,
}: UploadOptions): Promise<ChatAttachment> {
  const validation = chatDeviceFileError(file)
  if (validation) throw new Error(validation)
  signal.throwIfAborted()
  const base = chatConversationPath(conversationId) + '/uploads'
  // Keep allocation observable even on cancel so we can abandon a late server-side allocation.
  const {uploadId, partSize} = await request<{uploadId:string;partSize:number}>(base, {
    method:'POST', body:{filename:file.name,mimeType:inferMimeType(file),sizeBytes:file.size},
  })
  const path = base + '/' + encodeURIComponent(uploadId)
  let abandoning: Promise<void> | undefined
  const abandon = () => abandoning ??= request(path, {method:'DELETE'}).then(() => {})
  const parts: {partNumber:number; eTag:string}[] = []
  try {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(partSize) || partSize <= 0) throw new Error('上传分片大小无效')
    for (let offset = 0, partNumber = 1; offset < file.size; offset += partSize, partNumber++) {
      const part = file.slice(offset, offset + partSize)
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        try {
          const signed = await request<{url:string} | null>(path + '/part', {method:'POST',body:{partNumber},signal})
          if (!signed?.url) throw new ApiNetworkError()
          signal.throwIfAborted()
          const eTag = await put(signed.url, part, {
            signal, requireEtag:true, stallMs:60_000, onProgress:bytes => onProgress(offset + Math.min(bytes, part.size)),
          })
          parts.push({partNumber,eTag})
          onProgress(offset + part.size)
          break
        } catch (error) {
          if (signal.aborted || attempt === 3 || !retryable(error)) throw error
          await delay(350 * 2 ** attempt, signal)
        }
      }
    }
    signal.throwIfAborted()
    // Completion is idempotent; replay the same manifest if the response was lost.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try {
        const completed = await request<{attachmentId:string} | null>(path + '/complete', {method:'POST', body:{parts}})
        if (!completed?.attachmentId) throw new ApiNetworkError()
        signal.throwIfAborted()
        return {attachmentId:completed.attachmentId,abandon}
      } catch (error) {
        if (signal.aborted || attempt === 3 || !retryable(error)) throw error
        await delay(350 * 2 ** attempt, signal)
      }
    }
  } catch (error) {
    void abandon().catch(() => {})
    throw error
  }
}
