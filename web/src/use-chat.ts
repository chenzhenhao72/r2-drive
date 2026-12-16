import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { api, ApiError } from './api'
import { chatConversationPath, chatMessageExpired, chatMessagesPath, compareChatSeq, reconcileChatPage } from './chat'
import type { ChatMessage, ChatPage, ChatReceipt, ChatRoster } from './chat'
import { errorMessage } from './utils'

export interface ChatContext {
  id: string; signal: AbortSignal
  controller: AbortController
  refreshing: boolean; pending: boolean; older: boolean
  serverTime?: string; oldest: string | null; clearedThrough: string; revision: number
}

export function useChat() {
  const session = new AbortController()
  const context = shallowRef<ChatContext | null>(null), roster = shallowRef<ChatRoster>()
  const conversation = computed(() => roster.value?.friends.find(friend => friend.conversationId === context.value?.id))
  const messages = shallowRef<ChatMessage[]>([])
  const loadingRoster = ref(true), loading = ref(false), loadingOlder = ref(false), hasMore = ref(false)
  const rosterError = ref(''), timelineError = ref(''), connected = ref(false)
  const retention = ref<number | null>(null)
  let offset = 0, expiryTimer: ReturnType<typeof setTimeout> | undefined
  let events: EventSource | undefined, rosterRequest = 0
  let eventRetry: ReturnType<typeof setTimeout> | undefined
  let reloadingRoster = false, pendingRoster = false
  const active = (candidate: ChatContext) => context.value === candidate && !candidate.signal.aborted && !session.signal.aborted
  const serverNow = () => Date.now() + offset

  function prune() {
    clearTimeout(expiryTimer)
    if (session.signal.aborted) return
    const now = serverNow()
    let next = Infinity
    const remaining = messages.value.filter(message => {
      if (chatMessageExpired(message, now)) return false
      if (message.expiresAt !== null) next = Math.min(next, Date.parse(message.expiresAt) || Infinity)
      return true
    })
    if (remaining.length !== messages.value.length) messages.value = remaining
    if (Number.isFinite(next)) expiryTimer = setTimeout(prune, Math.min(Math.max(1, next - now), 2_147_483_647))
  }

  function select(id: string | null) {
    if ((context.value?.id ?? null) === id) return
    context.value?.controller.abort()
    messages.value = []; hasMore.value = false; retention.value = null
    loading.value = id !== null; loadingOlder.value = false; timelineError.value = ''
    clearTimeout(expiryTimer)
    const controller = new AbortController()
    const target: ChatContext | null = id === null ? null : {
      id, controller, signal:controller.signal, refreshing:false, pending:false, older:false,
      oldest:null, clearedThrough:'0', revision:0,
    }
    context.value = target
    if (target) void reloadTimeline(target)
  }

  function disposeEventSource() {
    if (events) { events.onopen = events.onmessage = events.onerror = null; events.close() }
    events = undefined; connected.value = false
  }

  function closeEvents() {
    clearTimeout(eventRetry); eventRetry = undefined
    disposeEventSource()
  }

  function recoverEvents() {
    if (eventRetry || session.signal.aborted || connected.value || !roster.value?.enabled) return
    eventRetry = setTimeout(() => {
      eventRetry = undefined
      if (connected.value || !roster.value?.enabled || session.signal.aborted) return
      openEvents()
      reload()
      recoverEvents()
    }, 3500)
  }

  function revokeSession() {
    closeEvents(); roster.value = undefined; select(null)
  }

  function openEvents() {
    if (events || session.signal.aborted) return
    if (typeof EventSource === 'undefined') { recoverEvents(); return }
    const stream = new EventSource('/api/chat/events')
    events = stream
    stream.onopen = () => { if (events === stream) {
      connected.value = true; clearTimeout(eventRetry); eventRetry = undefined; reload()
    } }
    stream.onmessage = () => { if (events === stream) reload() }
    stream.onerror = () => {
      if (events !== stream) return
      connected.value = false
      if (stream.readyState === 2) disposeEventSource() // Terminal HTTP error.
      recoverEvents()
      if (events) reload()
    }
  }

  async function reloadRoster() {
    if (session.signal.aborted) return
    pendingRoster = true
    if (reloadingRoster) return
    reloadingRoster = true
    const generation = ++rosterRequest
    try {
      while (pendingRoster && !session.signal.aborted) {
        pendingRoster = false
        try {
          const result = await api.request<ChatRoster>('/api/chat/friends', {signal:session.signal})
          if (session.signal.aborted || generation !== rosterRequest) break
          roster.value = result; rosterError.value = ''
          if (result.enabled) openEvents()
          else closeEvents()
          if (!result.enabled || (context.value && !conversation.value)) select(null)
        } catch (error) {
          if (session.signal.aborted) break
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) revokeSession()
          rosterError.value = errorMessage(error)
        } finally { if (!session.signal.aborted) loadingRoster.value = false }
      }
    } finally { reloadingRoster = false }
  }

  function observeWatermark(target: ChatContext, clearedThrough: string) {
    if (!active(target) || compareChatSeq(clearedThrough,target.clearedThrough)<=0) return
    target.clearedThrough=clearedThrough
    messages.value=messages.value.filter(message=>compareChatSeq(message.seq,clearedThrough)>0)
  }

  async function fetchSnapshot(target: ChatContext, older: boolean, retries = 2) {
    const fresh: ChatMessage[] = []
    const get = (before?: string) => api.request<ChatPage>(chatMessagesPath(target.id, before ? {before} : undefined), {signal:target.signal})
    const latest = await get()
    const latestReceivedAt = Date.now()
    observeWatermark(target,latest.clearedThrough)
    let page = latest, coveredOldest: string | null = null, extra = older
    // Re-read the loaded sequence window on invalidation, not just the newest 50.
    // An old open preview may disappear or acquire an expiry on another device.
    const anchor = target.oldest && compareChatSeq(target.oldest, latest.clearedThrough) > 0 ? target.oldest : null
    while (active(target)) {
      fresh.push(...page.messages)
      const first = page.messages[0]?.seq
      if (!page.hasMore || !first) break
      if (coveredOldest !== null && compareChatSeq(first, coveredOldest) >= 0) throw new Error('聊天分页未向前推进，请重试')
      coveredOldest = first
      const anchorReached = anchor === null || compareChatSeq(first, anchor) <= 0
      if (anchorReached && !extra) break
      if (anchorReached) extra = false
      page = await get(first)
      observeWatermark(target,page.clearedThrough)
      if (active(target) && (page.clearedThrough!==latest.clearedThrough || page.revision!==latest.revision)) {
        if (retries>0) return fetchSnapshot(target,older,retries-1)
        return { latest, latestReceivedAt, last:latest, oldest:latest.messages[0]?.seq ?? null, messages:latest.messages }
      }
    }
    return { latest, latestReceivedAt, last:page, oldest:page.messages[0]?.seq ?? coveredOldest, messages:fresh }
  }

  async function reloadTimeline(target = context.value, older = false) {
    if (!target || !active(target)) return
    target.pending = true
    if (older) { target.older = true; loadingOlder.value = true }
    if (target.refreshing) return
    target.refreshing = true
    try {
      while (active(target) && target.pending) {
        const extend = target.older, revision = target.revision
        target.pending = false; target.older = false
        try {
          const result = await fetchSnapshot(target, extend)
          if (!active(target)) return
          if (revision !== target.revision) {
            target.pending = true; target.older ||= extend
            continue
          }
          const serverTime = Date.parse(result.latest.serverTime)
          if (Number.isFinite(serverTime)) { offset = serverTime - result.latestReceivedAt; target.serverTime = result.latest.serverTime }
          if (compareChatSeq(result.latest.clearedThrough, target.clearedThrough) > 0) target.clearedThrough = result.latest.clearedThrough
          target.oldest = result.oldest
          hasMore.value = !!result.oldest && result.last.hasMore
          retention.value = result.latest.retentionSeconds
          messages.value = reconcileChatPage(messages.value, result.messages, {
            coveredFrom:hasMore.value ? result.oldest : null, clearedThrough:target.clearedThrough, now:serverNow(),
          })
          timelineError.value = ''
          prune()
        } catch (error) {
          if (!active(target)) return
          if (error instanceof ApiError && [401,403,404].includes(error.status)) {
            select(null); void reloadRoster()
            return
          }
          timelineError.value = errorMessage(error)
        } finally {
          if (active(target)) { loading.value = false; loadingOlder.value = target.older }
        }
      }
    } finally { target.refreshing = false }
  }

  function applyReceipts(target: ChatContext, receipts: ChatReceipt[]) {
    if (!active(target) || !receipts.length) return
    const updates = new Map(receipts.map(receipt => [receipt.id, receipt]))
    target.revision++
    messages.value = messages.value.map(message => {
      const update = updates.get(message.id)
      return update ? {...message, seenAt:update.seenAt ?? message.seenAt, readAt:update.readAt ?? message.readAt, expiresAt:update.expiresAt ?? message.expiresAt} : message
    })
    prune()
  }

  function applyClear(target: ChatContext, through: string) {
    if (!active(target)) return
    target.revision++
    if (compareChatSeq(through, target.clearedThrough) > 0) target.clearedThrough = through
    if (target.oldest && compareChatSeq(target.oldest, target.clearedThrough) <= 0) target.oldest = null
    messages.value = messages.value.filter(message => compareChatSeq(message.seq, target.clearedThrough) > 0)
    hasMore.value = false
    prune(); void reloadTimeline(target)
  }

  function applySettings(target: ChatContext, seconds: number | null) {
    if (!active(target)) return
    target.revision++
    retention.value = seconds
    void reloadTimeline(target)
  }

  function reload() { void reloadRoster(); void reloadTimeline() }
  function visibilityChanged() {
    prune()
    if (document.visibilityState === 'visible') reload()
  }
  onMounted(() => { reload(); document.addEventListener('visibilitychange', visibilityChanged) })
  onBeforeUnmount(() => {
    closeEvents(); session.abort(); rosterRequest++
    select(null); roster.value = undefined
    clearTimeout(expiryTimer)
    document.removeEventListener('visibilitychange', visibilityChanged)
  })

  return {
    session, context, active, roster, rosterError, loadingRoster, reloadRoster, connected, conversation, select,
    messages, loading, timelineError, reloadTimeline, loadingOlder, hasMore, retention, applySettings,
    applyReceipts, applyClear, serverNow, prune, reload,
  }
}
