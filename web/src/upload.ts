import { ApiError, ApiNetworkError } from './api.ts'
import type { ApiRequest, DriveNode } from './types'

const PART_SIZE = 16 * 1024 * 1024
const MAX_SIZE = 20 * 1024 ** 3
export type UploadState = 'queued' | 'uploading' | 'paused' | 'failed' | 'completing' | 'completed' | 'cancelling' | 'cancelled'
export interface PutOptions { signal: AbortSignal; onProgress: (bytes: number) => void; headers?: Record<string, string>; requireEtag?: boolean; stallMs?: number }
export type PutBlob = (url: string, blob: Blob, options: PutOptions) => Promise<string>
export interface UploadConfig { maxUploadBytes:number; partSize:number }
interface UploadOptions { file: File; parentId: string | null; request: ApiRequest; put: PutBlob; config?: UploadConfig; thumbnail?: (node: DriveNode, file: File) => Promise<void>; policy?: RecoveryPolicy }
interface UploadInit { id: string; partSize: number; partCount: number; recovery?: boolean; diagnostics?: boolean }
interface SignedParts { parts: { partNumber: number; url: string }[] }
type CompletedPart = {partNumber:number; eTag:string}
type UploadStatus = {status: string; item?: DriveNode|null; manifestSaved?: boolean; parts?: (CompletedPart & {sizeBytes:number})[]}
type FailureKind = 'network' | 'http' | 'expired' | 'stall' | 'etag' | 'api' | 'csp' | 'offline' | 'storage-state'
type Operation = 'prepare' | 'sign' | 'part' | 'status' | 'complete'
type Event = {phase: string; operation?: Operation; kind?: FailureKind; status?: number; bytes?: number; part?: number; attempt?: number}
export class TransferError extends Error {
  readonly kind: FailureKind
  readonly status?: number
  constructor(message: string, kind: FailureKind, status?: number) {
    super(message); this.name='TransferError'; this.kind=kind; this.status=status
  }
}
interface RecoveryPolicy {
  offline(): boolean
  waitOnline(signal: AbortSignal): Promise<void>
  delay(ms: number, signal: AbortSignal): Promise<void>
}
const defaultPolicy: RecoveryPolicy = {
  offline: () => globalThis.navigator?.onLine === false,
  waitOnline: signal => new Promise((resolve, reject) => {
    const cleanup=()=>{window.removeEventListener('online', online); signal.removeEventListener('abort', abort)}
    const online=()=>{cleanup();resolve()}
    const abort=()=>{cleanup();reject(signal.reason)}
    window.addEventListener('online',online,{once:true})
    signal.addEventListener('abort',abort,{once:true})
    if(signal.aborted) abort()
    else if(globalThis.navigator?.onLine !== false) online()
  }),
  delay: (ms, signal) => new Promise((resolve, reject) => {
    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},ms)
    const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(signal.reason)}
    signal.addEventListener('abort',abort,{once:true})
    if(signal.aborted) abort()
  }),
}
function failure(error: unknown): TransferError {
  if (error instanceof TransferError) return error
  if (error instanceof ApiNetworkError) return new TransferError(error.message,'network')
  if (error instanceof ApiError) return new TransferError(error.message,'api',error.status)
  return new TransferError(error instanceof Error ? error.message : '上传失败，请重试','storage-state')
}
function transient(error: TransferError): boolean {
  const {kind,status}=error
  return ['network','expired','stall','etag'].includes(kind) ||
    status === 408 || status === 429 || (kind === 'api' && status === 409 && /正在处理文件|当前文件正在操作/.test(error.message)) ||
    (status !== undefined && status >= 500)
}
const COMPACT_THRESHOLD = 240 * 1024
export async function createCompletionBody(parts:CompletedPart[]):Promise<{parts:CompletedPart[]} | {partCount:number;partsDigest:string}> {
  const encoder=new TextEncoder()
  if (encoder.encode(JSON.stringify({parts})).byteLength <= COMPACT_THRESHOLD) return {parts}
  if (!globalThis.crypto?.subtle) throw new Error('大文件摘要需要 HTTPS 安全连接，请检查访问地址')
  const canonical=parts.map(part=>[part.partNumber,part.eTag.trim().replace(/^"|"$/g,'')])
  const digest=await globalThis.crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(canonical)))
  return {partCount:parts.length,partsDigest:Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')}
}
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp', avif:'image/avif',
  heic:'image/heic', heif:'image/heif', bmp:'image/bmp', tif:'image/tiff', tiff:'image/tiff',
  mp4:'video/mp4', m4v:'video/mp4', mov:'video/quicktime', webm:'video/webm', mkv:'video/x-matroska',
  mpeg:'video/mpeg', mpg:'video/mpeg', '3gp':'video/3gpp', avi:'video/x-msvideo'
}
export function inferMimeType(file: {name: string; type: string}): string {
  if (file.type) return file.type.toLowerCase()
  const match = /\.([^.]+)$/.exec(file.name)
  return match ? (MIME_BY_EXTENSION[match[1].toLowerCase()] || '') : ''
}
export async function getUploadConfig(request: ApiRequest): Promise<UploadConfig> {
  try {
    const config = await request<Partial<UploadConfig>>('/api/config')
    return {
      maxUploadBytes: Number.isSafeInteger(config?.maxUploadBytes) && (config.maxUploadBytes as number) > 0 ? config.maxUploadBytes as number : MAX_SIZE,
      partSize: Number.isSafeInteger(config?.partSize) && (config.partSize as number) > 0 ? config.partSize as number : PART_SIZE,
    }
  } catch { return {maxUploadBytes:MAX_SIZE,partSize:PART_SIZE} }
}
function formatLimit(bytes:number):string {
  const units=['B','KiB','MiB','GiB','TiB']; const index=Math.min(Math.floor(Math.log(bytes)/Math.log(1024)),units.length-1)
  const value=bytes/1024**index; return `${Number(value.toFixed(2))} ${units[index]}`
}
export function validateFile(file: {name: string; type: string; size: number}, maxUploadBytes = MAX_SIZE): string | null {
  const mimeType = inferMimeType(file)
  if (!/^(image|video)\//i.test(mimeType) || /^image\/svg\+xml$/i.test(mimeType) || /\.svg$/i.test(file.name)) return '仅支持图片和视频，不支持 SVG'
  if (file.size > maxUploadBytes) return `文件大小不能超过 ${formatLimit(maxUploadBytes)}`
  if (file.size <= 0) return '文件为空，请选择有效文件'
  return null
}
export function putBlob(url: string, blob: Blob, options: PutOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let timer: ReturnType<typeof setTimeout> | undefined, sent = -1
    let settled = false
    const abort = () => xhr.abort()
    const blocked = (event: SecurityPolicyViolationEvent) => {
      // No reporting of the blocked URL (it can contain a credential).
      if (event.effectiveDirective === 'connect-src' && event.blockedURI &&
          (event.blockedURI === url || event.blockedURI === new URL(url).origin)) {
        finish(new TransferError('浏览器的站点安全策略阻止了存储连接','csp')); xhr.abort()
      }
    }
    const finish = (error: Error | null, value = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      globalThis.document?.removeEventListener('securitypolicyviolation', blocked)
      if (error) reject(error); else resolve(value)
    }
    const watchProgress = () => {
      clearTimeout(timer)
      if (options.stallMs) timer=setTimeout(()=>{
        finish(new TransferError('与存储服务连接超过 60 秒无进展','stall'));xhr.abort()
      },options.stallMs)
    }
    if (options.signal.aborted) { finish(new DOMException('Aborted', 'AbortError')); return }
    try {
      // Some browser implementations require upload listeners before open().
      xhr.upload.onprogress = event => {
        if (event.loaded > sent) { sent=event.loaded; watchProgress() }
        options.onProgress(event.loaded)
      }
      xhr.open('PUT', url)
      for (const [name, value] of Object.entries(options.headers || {})) xhr.setRequestHeader(name, value)
      xhr.onerror = () => finish(new TransferError('与存储服务的连接中断，浏览器未返回具体原因','network'))
      xhr.onabort = () => finish(new DOMException('Aborted', 'AbortError'))
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) {
          const expired=xhr.status===403 && /<Code>(?:ExpiredToken|RequestExpired)<\/Code>|<Message>Request has expired<\/Message>/i.test(xhr.responseText?.slice(0,4096) || '')
          finish(new TransferError(expired?'上传签名已过期':`存储服务拒绝请求（HTTP ${xhr.status}）`,expired?'expired':'http',xhr.status)); return
        }
        const etag = xhr.getResponseHeader('ETag')
        if (!etag && options.requireEtag !== false) { finish(new TransferError('存储已响应，但浏览器未读取到分片凭证 ETag','etag',xhr.status)); return }
        finish(null, etag || '')
      }
      options.signal.addEventListener('abort', abort, {once:true})
      globalThis.document?.addEventListener('securitypolicyviolation', blocked)
      watchProgress()
      xhr.send(blob)
    } catch {
      finish(new TransferError('浏览器未能发出存储请求','storage-state'))
    }
  })
}

export class MultipartUpload {
  readonly file: File
  readonly parentId: string | null
  state: UploadState = 'queued'
  error = ''
  detail = ''
  thumbnailWarning = ''
  result: DriveNode | null = null
  sentBytes = 0
  private activeBytes = 0
  private uploadId: string | null = null
  get taskId(): string | null { return this.uploadId }
  private readonly policy: RecoveryPolicy
  private recovery=false
  private diagnostics=false
  private foreground=false
  private confirmationStarted=false
  private partSize = PART_SIZE
  private partCount = 0
  private completed: { partNumber: number; eTag: string }[] = []
  private controller: AbortController | null = null
  private running: Promise<void> | null = null
  private readonly request: ApiRequest
  private readonly put: PutBlob
  private readonly thumbnail?: (node: DriveNode, file: File) => Promise<void>
  private config?: UploadConfig
  constructor(options: UploadOptions) {
    this.file = options.file; this.parentId = options.parentId; this.request = options.request; this.put = options.put; this.thumbnail = options.thumbnail; this.config = options.config; this.policy=options.policy ?? defaultPolicy
  }
  get progress(): number { return this.file.size > 0 ? Math.min(100, Math.floor((this.sentBytes + this.activeBytes) / this.file.size * 100)) : 0 }
  start(): Promise<void> {
    if (this.running) return this.running
    if (['completed', 'cancelled', 'cancelling'].includes(this.state)) return Promise.resolve()
    this.state = 'uploading'; this.error = ''
    const running = this.run().finally(() => { if (this.running === running) this.running = null })
    this.running = running
    return running
  }
  async resume(): Promise<void> {
    if (this.running) await this.running
    if (this.state === 'paused' || this.state === 'failed' || this.state === 'queued') await this.start()
  }
  pause(): void {
    if (this.state !== 'uploading') return
    this.state = 'paused'; this.activeBytes = 0; this.controller?.abort()
  }
  async cancel(): Promise<void> {
    if (this.state === 'completed' || this.state === 'cancelled' || this.state === 'completing' || this.state === 'cancelling') return
    this.state = 'cancelling'; this.activeBytes = 0; this.controller?.abort()
    if (this.running) await this.running
    try {
      if (this.uploadId) await this.request(`/api/uploads/${encodeURIComponent(this.uploadId)}`, {method:'DELETE'})
      this.state = 'cancelled'; this.error = ''
    } catch (error) { this.state = 'failed'; this.error = error instanceof Error ? `取消失败：${error.message}` : '取消失败，请重试' }
  }
  private path(suffix = '') { return `/api/uploads/${encodeURIComponent(this.uploadId!)}${suffix}` }

  private event(event: Event) {
    if (!this.diagnostics || !this.uploadId) return
    // Reporting must never block transfer, and successful large uploads sample part 1 only.
    const timeout=new AbortController()
    const timer=setTimeout(()=>timeout.abort(),5000)
    void this.request(this.path('/events'),{method:'POST',body:event,signal:timeout.signal}).catch(()=>{}).finally(()=>clearTimeout(timer))
  }
  private async hasNetwork(signal: AbortSignal) {
    while (this.policy.offline()) {
      this.detail='等待网络连接'
      this.event({phase:'waiting-network',kind:'offline'})
      await this.policy.waitOnline(signal)
      this.foreground=true
    }
    signal.throwIfAborted()
  }
  private async retry<T>(operation: Operation, signal: AbortSignal, perform: (again:boolean)=>Promise<T>, part?: number): Promise<T> {
    let attempt=0, again=false
    for (;;) {
      if (this.recovery) await this.hasNetwork(signal)
      signal.throwIfAborted()
      this.detail=operation==='complete'?'文件已传完，正在确认':''
      try { return await perform(again) }
      catch (error) {
        signal.throwIfAborted()
        const current=failure(error)
        if (!this.recovery || !transient(current)) throw error
        again=true
        if (this.policy.offline()) continue // Waiting for online is separate from the retry budget.
        if (attempt>=3) throw error
        attempt++
        this.detail=`正在重试第 ${attempt}/3 次`
        this.event({phase:'retry',operation,part,attempt,kind:current.kind,status:current.status})
        await this.policy.delay(1000 * 2 ** (attempt-1) + Math.floor(Math.random()*400),signal)
      }
    }
  }
  private async control<T>(suffix: string, signal: AbortSignal, options: {method?: string; body?: unknown} = {}) {
    if (!this.recovery) return this.request<T>(this.path(suffix),{...options,signal})
    const control=new AbortController()
    const abort=()=>control.abort()
    const deadline=setTimeout(()=>control.abort(),30000)
    signal.addEventListener('abort',abort,{once:true})
    try {
      signal.throwIfAborted()
      const result=await this.request<T>(this.path(suffix),{...options,signal:control.signal})
      signal.throwIfAborted()
      return result
    } catch (error) {
      signal.throwIfAborted()
      if (control.signal.aborted) throw new TransferError('上传状态响应超时','network')
      throw error
    } finally {
      clearTimeout(deadline)
      signal.removeEventListener('abort',abort)
    }
  }

  private readStatus(signal: AbortSignal, part?: number) {
    return this.control<UploadStatus>(`/status${part ? `?part=${part}` : '?summary=1'}`,signal)
  }
  private remember(number: number, eTag: string, size: number) {
    this.completed.push({partNumber:number,eTag})
    this.sentBytes+=size
    this.activeBytes=0
  }

  private async run(): Promise<void> {
    const controller=new AbortController()
    this.controller=controller
    const {signal}=controller
    const onVisible=()=>{ if (document.visibilityState==='visible') this.foreground=true }
    globalThis.document?.addEventListener('visibilitychange',onVisible)
    const phase: {operation:Operation}={operation:'prepare'}
    let number:number|undefined
    try {
      if (!this.uploadId) await this.hasNetwork(signal)
      this.config ||= await getUploadConfig(this.request)
      signal.throwIfAborted()
      const invalid = validateFile(this.file, this.config.maxUploadBytes)
      if (invalid) throw new Error(invalid)
      const resume = !!this.uploadId
      if (!this.uploadId) {
        // Creation is not idempotent; never blindly replay an ambiguous POST.
        let session: UploadInit
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted()
          try {
            session = await this.request<UploadInit>('/api/uploads', {method:'POST', body:{filename:this.file.name, mimeType:inferMimeType(this.file), sizeBytes:this.file.size, parentId:this.parentId}})
            break
          } catch (error) {
            // Only this explicit pre-insert lock rejection guarantees no session was created.
            if (!(error instanceof ApiError) || error.status !== 409 ||
                error.message !== '上传尚未创建，当前账号正在处理文件，请稍后重试' || attempt >= 3) throw error
            await this.policy.delay(250 * 2 ** attempt + Math.floor(Math.random() * 150), signal)
          }
        }
        this.uploadId = session.id; this.partSize = session.partSize; this.partCount = session.partCount
        this.recovery = session.recovery === true; this.diagnostics = session.diagnostics === true
        if (!Number.isSafeInteger(this.partSize) || this.partSize <= 0 || this.partCount !== Math.ceil(this.file.size / this.partSize)) throw new Error('服务端返回的分片参数不符合约定')
      }
      signal.throwIfAborted()
      if (resume) this.foreground=true
      let finishingOnly=false
      for (let n = 1; n <= this.partCount; n++) {
        if (this.completed.some(part => part.partNumber === n)) continue
        number=n
        const start = (n - 1) * this.partSize
        const blob = this.file.slice(start, Math.min(start + this.partSize, this.file.size))
        await this.retry('part',signal,async again=>{
          this.activeBytes=0
          if (this.recovery && (again || this.foreground)) {
            this.foreground=false
            phase.operation='status'
            const storage=await this.readStatus(signal,n)
            signal.throwIfAborted()
            if (storage.status==='COMPLETED' && storage.item!==undefined) { this.result=storage.item; finishingOnly=true; return }
            if (storage.status!=='ACTIVE' || storage.manifestSaved) throw new TransferError('上传任务已过期或状态已改变，请重新选择文件','storage-state')
            const received=storage.parts?.find(part=>part.partNumber===n && part.sizeBytes===blob.size && part.eTag)
            if (received) {
              this.remember(n,received.eTag,blob.size)
              this.event({phase:'recovered',operation:'part',part:n})
              return
            }
          }
          phase.operation='sign'
          const signed = await this.control<SignedParts>('/parts', signal, {method:'POST',body:{partNumbers:[n]}})
          signal.throwIfAborted()
          const part = signed.parts.find(item => item.partNumber === n)
          if (!part?.url) throw new Error('未获取到上传地址')
          phase.operation='part'
          if (n===1 || again) { this.event({phase:'signed',part:n}); this.event({phase:'put-start',part:n}) }
          try {
            const eTag = await this.put(part.url, blob, {signal,stallMs:this.recovery?60000:undefined,onProgress:bytes => { this.activeBytes = Math.min(blob.size, Math.max(0, bytes)) }})
            signal.throwIfAborted()
            this.remember(n,eTag,blob.size)
            if (n===1 || again) this.event({phase:'put-ok',part:n,bytes:blob.size})
            if (again) this.event({phase:'recovered',operation:'part',part:n})
          } catch (error) {
            signal.throwIfAborted()
            const {kind,status}=failure(error)
            this.event({phase:'put-error',part:n,bytes:this.activeBytes,kind,status})
            throw error
          }
        },n)
        if (finishingOnly) break
      }
      number=undefined
      phase.operation='complete'
      if (!finishingOnly) {
        const parts=[...this.completed].sort((a,b)=>a.partNumber-b.partNumber)
        const body=await createCompletionBody(parts)
        await this.retry('complete',signal,async again=>{
          if (this.recovery && (again || this.confirmationStarted)) {
            const status=await this.readStatus(signal)
            signal.throwIfAborted()
            if (status.status==='COMPLETED' && status.item!==undefined) {
              this.result=status.item
              this.event({phase:'recovered',operation:'complete'})
              return
            }
            if (status.status!=='ACTIVE') throw new TransferError('上传任务已过期或状态已改变','storage-state')
          }
          // Actual commit can finish server-side despite a client disconnect.
          // Disable cancel/pause only while the commit request is in flight.
          this.state='completing'
          this.confirmationStarted=true
          try {
            const result = await this.control<{item: DriveNode|null}>('/complete', signal, {method:'POST',body})
            if (result?.item===undefined || (result.item!==null && !result.item.id)) throw new TransferError('完成响应缺失，正在核对上传状态','network')
            this.result=result.item
            if (again) this.event({phase:'recovered',operation:'complete'})
          } finally { this.state='uploading' }
        })
      }
      this.state='completing'
      this.detail='文件已传完，正在确认'
      if (this.thumbnail && this.result) {
        try { await this.thumbnail(this.result, this.file) } catch { this.thumbnailWarning = '原文件已上传，缩略图生成或上传失败' }
      }
      this.state = 'completed'
      this.event({phase:'done'})
    } catch (error) {
      if (this.state === 'paused' || this.state === 'cancelling') return
      const current=failure(error)
      this.event({phase:'failed',operation:phase.operation,part:number,kind:current.kind,status:current.status})
      this.state = 'failed'
      const where=phase.operation==='complete'?'确认文件':phase.operation==='sign'?'获取分片签名':phase.operation==='status'?'核对分片':phase.operation==='part'?'直传 R2':'准备上传'
      this.error = `${where}${number ? `（第 ${number} 片）` : ''}：${current.message}`
    } finally {
      this.controller = null; this.activeBytes = 0; this.detail=''
      globalThis.document?.removeEventListener('visibilitychange',onVisible)
    }
  }
}
