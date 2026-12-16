import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Storage, type StorageConfig, type StoredPart, type CompletedPart, type ObjectInfo, type ObjectRead } from '../storage'

export const CHAT_PART_SIZE = 16 * 1024 ** 2
export const CHAT_MAX_BYTES = 512 * 1024 ** 2
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && UUID.test(value)
}
const CHAT_KEY = /^chat-media\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export interface DriveRead {
  head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null>
  openRead(key: string, range?: string, signal?: AbortSignal): Promise<ObjectRead | null>
}
export interface ChatStore extends DriveRead {
  createMultipart(key: string, mimeType: string): Promise<string>
  presignPart(key: string, uploadId: string, partNumber: number, sizeBytes: number): Promise<string>
  listParts(key: string, uploadId: string): Promise<StoredPart[]>
  completeMultipart(key: string, uploadId: string, parts: CompletedPart[]): Promise<void>
  abortMultipartForKey(key: string): Promise<void>
  deleteObject(key: string): Promise<void>
}
export type ChatStoreConfig = StorageConfig

/** Never accept the normal Storage instance or its bucket/credentials for mutation. */
export function createChatStore(config: ChatStoreConfig, driveConfig: Pick<StorageConfig, 'bucket' | 'accessKeyId' | 'secretAccessKey'>): ChatStore {
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config
  if (!driveConfig?.bucket || !driveConfig.accessKeyId || !driveConfig.secretAccessKey ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !accessKeyId.trim() || !secretAccessKey.trim() ||
      bucket === driveConfig.bucket || accessKeyId.trim() === driveConfig.accessKeyId.trim() ||
      secretAccessKey.trim() === driveConfig.secretAccessKey.trim()) {
    throw new Error('聊天存储必须使用独立的存储桶和凭据')
  }
  const chatIO = new Storage(config)
  const requestTimeout = config.requestTimeoutMs ?? 30_000
  const deleteClient = new S3Client({
    endpoint, region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
    requestHandler: {
      connectionTimeout: config.connectionTimeoutMs ?? 5_000,
      requestTimeout, socketTimeout: requestTimeout, throwOnRequestTimeout: true,
    },
  })
  // Accept exactly our generated key shape, not user filenames or arbitrary
  // prefix descendants. All S3 calls bind the same chat-only bucket.
  function checked(key: string): string {
    if (!CHAT_KEY.test(key) || key.length !== 47) throw new Error('聊天对象键无效')
    return key
  }
  return {
    createMultipart: async (key, type) => chatIO.createMultipart(checked(key), type),
    presignPart: async (key, id, n, bytes) => chatIO.presignPart(checked(key), id, n, bytes),
    listParts: async (key, id) => chatIO.listParts(checked(key), id),
    completeMultipart: async (key, id, parts) => chatIO.completeMultipart(checked(key), id, parts),
    abortMultipartForKey: async key => chatIO.abortMultipartForKey(checked(key)),
    head: async (key, signal) => chatIO.head(checked(key), signal),
    openRead: async (key, range, signal) => chatIO.openRead(checked(key), range, signal),
    async deleteObject(key) {
      await deleteClient.send(new DeleteObjectCommand({ Bucket: bucket, Key: checked(key) }),
        { abortSignal: AbortSignal.timeout(requestTimeout) })
    },
  }
}
