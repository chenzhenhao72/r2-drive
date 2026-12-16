export interface ChatFriend { id: string; username: string; conversationId: string; unreadCount?: number; preview?: string | null; lastMessageAt?: string | null }
export interface ChatRequest { id: string; username: string }
export interface ChatRoster {
  enabled: boolean; v2Enabled?: boolean; uploadsEnabled: boolean
  friends: ChatFriend[]; incoming: ChatRequest[]; outgoing: ChatRequest[]
}
export interface ChatMedia { name: string; mimeType: string; sizeBytes: number; url?: string; deviceDigest?: string | null; deliveredAt?: string | null; thumbnailUrl?: string }
export interface ChatReceipt { id: string; seenAt?: string | null; readAt: string | null; expiresAt: string | null }
export interface ChatMessage extends ChatReceipt {
  seq: string; senderId: string; kind: 'text' | 'image' | 'video'; text: string | null
  media: ChatMedia | null; createdAt: string; burnAfterSeconds: number | null
}
export interface ChatPage {
  messages: ChatMessage[]; retentionSeconds: number | null; clearedThrough: string
  hasMore: boolean; serverTime: string; revision?: string
}
export type ChatPayload = {text: string} | {nodeId: string} | {attachmentId: string}
export type ReadEvidence = 'text-visible' | 'image-expanded' | 'video-playing'
export type RetentionMode = 'default' | 'never' | 'custom'
export const RETENTION_UNITS = { second: 1, minute: 60, hour: 3600, day: 86400 } as const
export type RetentionUnit = keyof typeof RETENTION_UNITS
export interface RetentionDraft { mode: RetentionMode; amount: string; unit: RetentionUnit }
export const MAX_CHAT_SECONDS = 365 * RETENTION_UNITS.day
export const MAX_CHAT_TEXT = 5000

export function retentionSeconds(amount: string, unit: RetentionUnit): number | undefined {
  const seconds = Number(amount) * RETENTION_UNITS[unit]
  return /^\d+$/.test(amount) && Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_CHAT_SECONDS ? seconds : undefined
}

export function retentionDraft(seconds: number | null | undefined): RetentionDraft {
  if (seconds == null) return { mode: seconds === null ? 'never' : 'default', amount: '1', unit: 'minute' }
  const unit = (['day', 'hour', 'minute', 'second'] as const).find(unit => seconds % RETENTION_UNITS[unit] === 0) ?? 'second'
  return { mode: 'custom', amount: String(seconds / RETENTION_UNITS[unit]), unit }
}

export function retentionLabel(seconds: number | null) {
  if (seconds === null) return '不焚毁'
  const {amount, unit} = retentionDraft(seconds)
  return amount + {day:' 天', hour:' 小时', minute:' 分钟', second:' 秒'}[unit]
}

export const chatConversationPath = (id: string) => '/api/chat/conversations/' + encodeURIComponent(id)
export function chatMessagesPath(id: string, cursor?: {before:string} | {after:string}) {
  return chatConversationPath(id) + '/messages' + (cursor ? '?' + new URLSearchParams(cursor) : '')
}

export function compareChatSeq(a: string, b: string): number {
  const left = BigInt(a || '0'), right = BigInt(b || '0')
  return left === right ? 0 : left < right ? -1 : 1
}

export function chatMessageExpired(message: ChatReceipt, now: number) {
  return message.expiresAt !== null && Date.parse(message.expiresAt) <= now
}

export function reconcileChatPage(
  current: ChatMessage[], fresh: ChatMessage[],
  {coveredFrom, clearedThrough, now}: {coveredFrom: string | null; clearedThrough: string; now: number},
) {
  // Fresh results are authoritative only from the oldest covered cursor onward.
  const byId = new Map(current.filter(message => coveredFrom !== null &&
    compareChatSeq(message.seq, coveredFrom) < 0).map(message => [message.id, message]))
  for (const message of fresh) byId.set(message.id, message)
  return [...byId.values()]
    .filter(message => compareChatSeq(message.seq, clearedThrough) > 0 && !chatMessageExpired(message, now))
    .sort((a, b) => compareChatSeq(a.seq, b.seq))
}

export function canMarkChatRead(message: ChatMessage, self: string, evidence: ReadEvidence, foreground: boolean, now: number) {
  return foreground && message.senderId !== self && message.readAt === null && !chatMessageExpired(message, now) &&
    evidence === ({text:'text-visible', image:'image-expanded', video:'video-playing'} as const)[message.kind]
}

export function canMarkChatSeen(message: ChatMessage, self: string, visible: boolean, now: number) {
  return visible && message.senderId !== self && !message.seenAt && !chatMessageExpired(message, now) &&
    (!message.media?.deviceDigest || !!message.media.deliveredAt)
}
