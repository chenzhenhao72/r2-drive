import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { Readable } from 'node:stream'

export interface StorageConfig {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  requestTimeoutMs?: number
  connectionTimeoutMs?: number
}
export type StoredPart = { partNumber: number; eTag: string; sizeBytes: number }
export type CompletedPart = { partNumber: number; eTag: string }
export type ObjectInfo = { sizeBytes: number; contentType: string }
export type ObjectRead = { body: Readable; sizeBytes: number; contentRange?: string }
const URL_SECONDS = 600
const REQUEST_TIMEOUT_MS = 30_000
const CONNECTION_TIMEOUT_MS = 5_000

/** Private drive storage. Drive transfers are normally direct; chat can proxy reads. */
export class Storage {
  private readonly client: S3Client
  private readonly bucket: string
  private readonly requestTimeoutMs: number

  constructor(config: StorageConfig) {
    this.bucket = config.bucket
    this.requestTimeoutMs = config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    const connectionTimeoutMs = config.connectionTimeoutMs ?? CONNECTION_TIMEOUT_MS
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1 || !Number.isSafeInteger(connectionTimeoutMs) || connectionTimeoutMs < 1) throw new Error('存储超时配置无效')
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: true,
      // R2 does not support SDK-added CRC32 headers on every S3 operation.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 2,
      requestHandler: {
        connectionTimeout: connectionTimeoutMs,
        requestTimeout: this.requestTimeoutMs,
        socketTimeout: this.requestTimeoutMs,
        throwOnRequestTimeout: true,
      },
    })
    // The handler's response timer stops at headers. Keep the same absolute
    // abort signal attached while the SDK consumes an XML response body too.
    const handler = this.client.config.requestHandler
    const baseHandle = handler.handle.bind(handler)
    handler.handle = async (request, options) => {
      const response = await baseHandle(request, options)
      const body = response.response.body
      const signal = (options && 'abortSignal' in options ? options.abortSignal : undefined) as AbortSignal | undefined
      if (body instanceof Readable && signal) {
        const onAbort = () => body.destroy(new Error('存储请求超时'))
        const cleanup = () => signal.removeEventListener('abort', onAbort)
        if (signal.aborted) onAbort()
        else {
          signal.addEventListener('abort', onAbort, { once: true })
          body.once('end', cleanup)
          body.once('close', cleanup)
          body.once('error', cleanup)
        }
      }
      return response
    }
  }

  private deadline(): AbortSignal { return AbortSignal.timeout(this.requestTimeoutMs) }

  async createMultipart(key: string, mimeType: string): Promise<string> {
    const response = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: mimeType }), { abortSignal: this.deadline() })
    if (!response.UploadId) throw new Error('创建分片上传失败')
    return response.UploadId
  }

  async presignPart(key: string, uploadId: string, partNumber: number, sizeBytes?: number): Promise<string> {
    const input = { Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ...(sizeBytes === undefined ? {} : { ContentLength: sizeBytes }) }
    return getSignedUrl(this.client, new UploadPartCommand(input), {
      expiresIn: URL_SECONDS,
      ...(sizeBytes === undefined ? {} : { signableHeaders: new Set(['content-length']) }),
    })
  }

  async listParts(key: string, uploadId: string): Promise<StoredPart[]> {
    const result: StoredPart[] = []
    let marker: string | undefined
    const abortSignal = this.deadline()
    do {
      const page = await this.client.send(new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }), { abortSignal })
      for (const part of page.Parts ?? []) {
        if (part.PartNumber === undefined || !part.ETag || part.Size === undefined) throw new Error('分片元数据不完整')
        result.push({ partNumber: part.PartNumber, eTag: part.ETag, sizeBytes: part.Size })
      }
      if (!page.IsTruncated) break
      if (!page.NextPartNumberMarker || page.NextPartNumberMarker === marker) throw new Error('分片分页无效')
      marker = page.NextPartNumberMarker
    } while (true)
    return result
  }

  async completeMultipart(key: string, uploadId: string, parts: CompletedPart[]): Promise<void> {
    await this.client.send(new CompleteMultipartUploadCommand({
      Bucket: this.bucket, Key: key, UploadId: uploadId,
      MultipartUpload: { Parts: parts.map(part => ({ PartNumber: part.partNumber, ETag: part.eTag })) },
    }), { abortSignal: this.deadline() })
  }

  async abortMultipart(key: string, uploadId: string, abortSignal = this.deadline()): Promise<void> {
    try {
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }), { abortSignal })
    } catch (error) {
      if ((error as { name?: string }).name !== 'NoSuchUpload') throw error
    }
  }

  /** Recovers the create-upload/DB-commit crash window from an INITIALIZING row. */
  async abortMultipartForKey(key: string): Promise<void> {
    let keyMarker: string | undefined
    let uploadIdMarker: string | undefined
    const abortSignal = this.deadline()
    do {
      const page = await this.client.send(new ListMultipartUploadsCommand({
        Bucket: this.bucket, Prefix: key, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker,
      }), { abortSignal })
      for (const upload of page.Uploads ?? []) {
        if (upload.Key === key && upload.UploadId) await this.abortMultipart(key, upload.UploadId, abortSignal)
      }
      if (!page.IsTruncated) break
      if (!page.NextKeyMarker || (page.NextKeyMarker === keyMarker && page.NextUploadIdMarker === uploadIdMarker)) throw new Error('上传分页无效')
      keyMarker = page.NextKeyMarker
      uploadIdMarker = page.NextUploadIdMarker
    } while (true)
  }

  async head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null> {
    try {
      const deadline = this.deadline()
      const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: signal ? AbortSignal.any([deadline, signal]) : deadline })
      if (result.ContentLength === undefined) throw new Error('对象元数据不完整')
      return { sizeBytes: result.ContentLength, contentType: result.ContentType ?? '' }
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null
      throw error
    }
  }

  /** Server-side read only. The header deadline does not cap a healthy stream. */
  async openRead(key: string, range?: string, signal?: AbortSignal): Promise<ObjectRead | null> {
    const controller = new AbortController()
    signal?.throwIfAborted()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const detach = () => signal?.removeEventListener('abort', onAbort)
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    timeout.unref()
    let streaming = false
    try {
      const result = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket, Key: key, Range: range,
      }), { abortSignal: controller.signal })
      if (!(result.Body instanceof Readable) || result.ContentLength === undefined) {
        if (result.Body instanceof Readable) result.Body.destroy()
        throw new Error('对象流元数据不完整')
      }
      result.Body.once('end', detach)
      result.Body.once('close', detach)
      result.Body.once('error', detach)
      controller.signal.throwIfAborted()
      streaming = true
      return { body: result.Body, sizeBytes: result.ContentLength, contentRange: result.ContentRange }
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      if (e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null
      throw error
    } finally {
      clearTimeout(timeout)
      if (!streaming) detach()
    }
  }

  async presignThumbnail(key: string, sizeBytes: number): Promise<{ url: string; headers: Record<string, string> }> {
    const url = await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: 'image/jpeg', ContentLength: sizeBytes }), {
      expiresIn: URL_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length']),
    })
    // Browsers set Content-Length for a Blob; it is a forbidden JS request header.
    return { url, headers: { 'Content-Type': 'image/jpeg' } }
  }

  async presignGet(key: string, filename: string, mode: 'view' | 'download', mimeType: string, options: { expiresIn?: number; signingDate?: Date } = {}): Promise<string> {
    const expiresIn = options.expiresIn ?? URL_SECONDS
    if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > URL_SECONDS) throw new Error('签名有效期无效')
    const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    const disposition = `${mode === 'download' ? 'attachment' : 'inline'}; filename="file"; filename*=UTF-8''${encoded}`
    return getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: key, ResponseContentType: mimeType,
      ResponseContentDisposition: disposition,
    }), { expiresIn, ...(options.signingDate ? { signingDate: options.signingDate } : {}) })
  }

  async deleteObjects(keys: string[]): Promise<void> {
    // Retention is enforced here, below every caller, even if an obsolete
    // purge/cleanup path is still running. Never send a DeleteObject request.
    if (keys.some(Boolean)) throw new Error('对象删除已禁用')
  }
}
