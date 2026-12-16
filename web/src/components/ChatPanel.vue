<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { api, ApiNetworkError } from '../api'
import { canMarkChatRead, canMarkChatSeen, chatConversationPath, chatMessageExpired, chatMessagesPath, MAX_CHAT_TEXT, retentionDraft, retentionLabel, retentionSeconds } from '../chat'
import type { createDeviceChat } from '../device-chat'
import type { ChatMessage, ChatPayload, ChatReceipt, ReadEvidence, RetentionDraft } from '../chat'
import { chatDeviceFileError, prepareChatAttachment } from '../chat-upload'
import type { ChatAttachment } from '../chat-upload'
import type { DriveNode } from '../types'
import { useChat } from '../use-chat'
import type { ChatContext } from '../use-chat'
import { errorMessage, formatBytes, formatDate } from '../utils'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import ChatRetentionFields from './ChatRetentionFields.vue'
import ChatContactSearch from './ChatContactSearch.vue'
import ChatImageThumbnail from './ChatImageThumbnail.vue'
import ChatDrivePicker from './ChatDrivePicker.vue'

const props = withDefaults(defineProps<{userId:string; section?:'messages'|'contacts'; device?:ReturnType<typeof createDeviceChat>}>(), {section:'messages'})
const emit = defineEmits<{navigate:[section:'messages'|'contacts']}>()
const chat = inject<ReturnType<typeof useChat>>('drive-chat') ?? useChat()
const {
  roster, loadingRoster, rosterError, reloadRoster, connected, conversation, context, messages,
  loading, timelineError, reloadTimeline, loadingOlder, hasMore, retention,
} = chat

const v2 = computed(() => roster.value?.v2Enabled === true)
const showingContacts = computed(() => v2.value && props.section === 'contacts')
const friends = computed(() => [...(roster.value?.friends ?? [])].sort((a,b) =>
  (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || a.username.localeCompare(b.username)))
const toolsOpen = ref(false)
const previewUrl = ref(''), fetchingPreview = ref(false)
function deviceStatus(id:string) {
  // Reading the revision subscribes to updates from the out-of-component transfer manager.
  void props.device?.revision.value
  return props.device?.status(id) ?? ''
}

// Transfer failures may contain browser/transport details. Only present known states.
function transferLabel(m:ChatMessage) {
  const status=deviceStatus(m.id)
  if (/^(发送中|接收中) (100|[1-9]?\d)%$/.test(status) ||
      /^已接收 (100|[1-9]?\d)[％%][，,]等待续传$/.test(status) ||
      ['正在重新连接设备','等待发送设备','本机可用','已接收','已送达','请重新选择文件','当前设备没有此文件','附件已失效','暂不可用',
       '接收完成，等待确认','等待确认送达','等待设备重新连接','本机分片损坏，等待重新接收'].includes(status)) return status
  if (status) return '连接未完成，请重试'
  if (m.media?.deliveredAt) return '已送达'
  return m.senderId===props.userId ? '等待设备接收' : '等待发送设备'
}
// Delivery on another device is not proof of local bytes. fileUrl is authoritative.
function localAvailability(m:ChatMessage) {
  const status=deviceStatus(m.id)
  if (['本机可用','已接收','已送达'].includes(status)) return 'confirmed'
  if (['请重新选择文件','当前设备没有此文件','附件已失效','暂不可用'].includes(status)) return ''
  return m.senderId===props.userId || (!status && m.media?.deliveredAt) ? 'possible' : ''
}

const username = ref(''), requestBusy = ref(false), responding = ref<string[]>([])
const rosterActionError = ref(''), rosterNotice = ref('')
async function requestFriend() {
  if (requestBusy.value || !username.value.trim() || !roster.value?.enabled) return
  requestBusy.value = true; rosterActionError.value = ''; rosterNotice.value = ''
  try {
    await api.request('/api/chat/requests', {method:'POST',body:{username:username.value.trim()},signal:chat.session.signal})
    if (chat.session.signal.aborted) return
    username.value = ''; rosterNotice.value = '好友申请已发送'
    await reloadRoster()
  } catch (error) { if (!chat.session.signal.aborted) rosterActionError.value = errorMessage(error) }
  finally { requestBusy.value = false }
}
async function respond(id: string, accept: boolean) {
  if (responding.value.includes(id) || !roster.value?.enabled) return
  responding.value = [...responding.value, id]; rosterActionError.value = ''; rosterNotice.value = ''
  try {
    await api.request('/api/chat/requests/' + encodeURIComponent(id) + '/respond', {method:'POST',body:{accept},signal:chat.session.signal})
    if (!chat.session.signal.aborted) await reloadRoster()
  } catch (error) { if (!chat.session.signal.aborted) rosterActionError.value = errorMessage(error) }
  finally { responding.value = responding.value.filter(request => request !== id) }
}

type ModalKind = 'friendSettings' | 'messageSettings' | 'clear' | 'picker' | 'device' | 'preview' | 'transfer'
interface ChatModal { key: number; kind: ModalKind; target: ChatContext; message?: ChatMessage }
interface DeviceTask { controller: AbortController; attachment?: ChatAttachment; posting: boolean }
const modal = shallowRef<ChatModal>(), modalError = ref(''), modalBusy = ref(false)
const text = ref(''), sendError = ref(''), sending = ref(false)
const textLength = computed(() => Array.from(text.value.trim()).length)
const override = ref<number | null | undefined>(undefined)
const draft = ref<RetentionDraft>(retentionDraft(undefined))
const deviceFile = shallowRef<File>(), uploadProgress = ref(0)
const previewMedia = ref<HTMLImageElement | HTMLVideoElement>()
let modalKey = 0, deviceTask: DeviceTask | undefined
let retry: {key:string; id:string} | undefined
const nativeInput = ref<HTMLInputElement>(), staging = ref(false)
type Selection = {target:ChatContext; input:HTMLInputElement; burn:number|null|undefined}
let selection:Selection|undefined, nativeTask:{controller:AbortController; queued:boolean}|undefined
const busy = computed(() => sending.value || staging.value || modalBusy.value)
function resetNative() {
  selection=undefined
  if (nativeTask && !nativeTask.queued) nativeTask.controller.abort()
  nativeTask=undefined; staging.value=false
}
function openNative() {
  const target=context.value,input=nativeInput.value
  if (!v2.value || showingContacts.value || !target || !chat.active(target) || !input || busy.value || loading.value || modal.value) return
  selection={target,input,burn:override.value}
  input.value=''
  input.click() // Must stay synchronous with the user gesture on Safari.
}
function cancelNative(event:Event) {
  if (event.currentTarget===selection?.input) selection=undefined
}
async function sendNative(event:Event) {
  const chosen=selection,input=event.currentTarget as HTMLInputElement,file=input.files?.[0]
  input.value=''
  if (!chosen || chosen.input!==input) return
  selection=undefined
  if (!file || !chat.active(chosen.target) || !v2.value || showingContacts.value || busy.value) return
  toolsOpen.value=false
  sendError.value=chatDeviceFileError(file)
  if (sendError.value) return
  const manager=props.device
  if (!manager) {sendError.value='此设备尚未就绪，请稍后重试';return}
  const task={controller:new AbortController(),queued:false}
  nativeTask=task
  const current=()=>nativeTask===task && chat.active(chosen.target)
  staging.value=true
  try {
    await manager.enqueue(chosen.target.id,file,chosen.burn,task.controller.signal,()=>{
      task.queued=true
      if (current()) override.value=undefined
    })
    if (current()) {stickOnUpdate=true;void reloadTimeline(chosen.target)}
  } catch(e) {if (current()) sendError.value=errorMessage(e)}
  finally {if (current()) {nativeTask=undefined;staging.value=false}}
}
const effectiveRetention = computed(() => override.value === undefined ? retention.value : override.value)
const currentRetention = computed(() => effectiveRetention.value === null ? '不焚毁' : '对方看后 ' + retentionLabel(effectiveRetention.value))
const modalTitle = computed(() => ({
  friendSettings:'好友保留设置', messageSettings:'本条保留设置', clear:'清空聊天', picker:'从我的网盘选择',
  device:'从设备选择', transfer:'设备传送状态', preview:modal.value?.message?.kind === 'video' ? '视频预览' : '图片预览',
})[modal.value?.kind ?? 'clear'])
const isCurrent = (candidate: ChatModal) => modal.value === candidate && chat.active(candidate.target)

function openModal(kind: ModalKind, message?: ChatMessage) {
  const target = context.value
  if (!target || loading.value || busy.value || modal.value) return
  if (kind === 'device' && !v2.value && !roster.value?.uploadsEnabled) return
  if (!v2.value && kind==='preview' && message?.media?.deviceDigest && !message.media.deliveredAt && message.senderId!==props.userId) return
  if (kind === 'preview' && (!message?.media || chatMessageExpired(message, chat.serverNow()))) return
  if (kind === 'friendSettings') draft.value = retentionDraft(retention.value)
  if (kind === 'messageSettings') draft.value = retentionDraft(override.value)
  if (kind==='preview' && message?.media?.deviceDigest && v2.value && !localAvailability(message)) kind='transfer'
  mediaReady = null
  modalError.value = ''; modal.value = {kind, target, key:++modalKey, message}
  if (kind === 'preview' && message?.media?.deviceDigest) void loadDevicePreview(modal.value)
}
async function loadDevicePreview(view: ChatModal) {
  fetchingPreview.value = true
  try {
    const url = await props.device?.fileUrl(view.message!.id)
    if (!isCurrent(view)) { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); return }
    if (!url?.startsWith('blob:')) {
      fetchingPreview.value=false
      modalError.value='当前设备没有此文件。请保持收发设备在线，或在保存文件的设备上查看。'
      modal.value={...view,kind:'transfer'};return
    }
    previewUrl.value = url
  } catch (error) { if (isCurrent(view)) {fetchingPreview.value=false;modalError.value='读取本机文件失败';modal.value={...view,kind:'transfer'}} }
  finally { if (isCurrent(view)) fetchingPreview.value = false }
}
function closeModal(show = false) {
  if (show || !modal.value) return
  modal.value = undefined; modalBusy.value = false; modalError.value = ''; mediaReady = null
  const element = previewMedia.value
  if (element instanceof HTMLVideoElement) element.pause()
  element?.removeAttribute('src')
  if (element instanceof HTMLVideoElement) element.load()
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = ''; fetchingPreview.value = false
  const task = deviceTask
  deviceTask = undefined; deviceFile.value = undefined; uploadProgress.value = 0
  if (task) {
    if (!task.posting) task.controller.abort()
    if (!task.posting) void task.attachment?.abandon().catch(() => {})
  }
  if (retry?.key.includes('"attachmentId":')) retry = undefined
}

const transferMessage=computed(()=>messages.value.find(m=>m.id===modal.value?.message?.id))
async function retryConnection() {
  const view=modal.value, manager=props.device
  if (!view?.message || view.kind!=='transfer' || !manager || !isCurrent(view) || modalBusy.value) return
  modalBusy.value=true;modalError.value=''
  try {await manager.retryTransfer(view.message.id);if (isCurrent(view)) void reloadTimeline(view.target)}
  catch {if (isCurrent(view)) modalError.value='重试未完成，请稍后再试'}
  finally {if (isCurrent(view)) modalBusy.value=false}
}
function openAvailable() {
  const message=transferMessage.value
  if (!message || !localAvailability(message)) return
  closeModal();openModal('preview',message)
}
watch(()=>transferMessage.value?.media?.deviceDigest && localAvailability(transferMessage.value), local=>{
  const view=modal.value
  if (local==='' && view?.kind==='preview' && view.message?.media?.deviceDigest && v2.value) {
    closeModal()
    if (view.message) openModal('transfer',view.message)
  }
}, {flush:'sync'})

watch(context, () => {
  resetNative(); closeModal(); toolsOpen.value = false
  text.value = ''; override.value = undefined; sendError.value = ''; sending.value = false; retry = undefined
  skippedReads.clear(); readRetryAfter = 0
}, {flush:'sync'})
watch(() => roster.value?.uploadsEnabled, (enabled) => {
  if (!v2.value && enabled === false && modal.value?.kind === 'device') closeModal()
})
watch(messages, current => {
  const preview = modal.value?.message
  if (preview && !current.some(message => message.id === preview.id)) closeModal()
}, {flush:'sync'})

watch([showingContacts, v2, () => props.userId, () => props.device], () => { resetNative(); closeModal(); toolsOpen.value = false; scheduleReads() }, {flush:'sync'})

async function saveRetention() {
  const view = modal.value
  if (!view || !isCurrent(view) || modalBusy.value) return
  const next = draft.value.mode === 'custom' ? retentionSeconds(draft.value.amount, draft.value.unit) : draft.value.mode === 'never' ? null : undefined
  if (draft.value.mode === 'custom' && next === undefined) {
    modalError.value = '请输入有效的整数时长（1 秒至 365 天）'; return
  }
  if (view.kind === 'messageSettings') { override.value = next; closeModal(); return }
  if (view.kind !== 'friendSettings' || next === undefined) return
  modalBusy.value = true; modalError.value = ''
  try {
    await api.request(chatConversationPath(view.target.id) + '/settings', {method:'PATCH',body:{retentionSeconds:next},signal:view.target.signal})
    if (chat.active(view.target)) chat.applySettings(view.target, next)
    if (isCurrent(view)) closeModal()
  } catch (error) { if (isCurrent(view)) modalError.value = errorMessage(error) }
  finally { if (isCurrent(view)) modalBusy.value = false }
}

async function clearChat() {
  const view = modal.value
  if (!view || view.kind !== 'clear' || !isCurrent(view) || modalBusy.value) return
  modalBusy.value = true; modalError.value = ''
  try {
    const result = await api.request<{clearedThrough:string}>(chatConversationPath(view.target.id) + '/clear', {method:'POST',signal:view.target.signal})
    if (chat.active(view.target)) chat.applyClear(view.target, result.clearedThrough)
    if (isCurrent(view)) closeModal()
  } catch (error) { if (isCurrent(view)) modalError.value = errorMessage(error) }
  finally { if (isCurrent(view)) modalBusy.value = false }
}

async function postMessage(target: ChatContext, payload: ChatPayload, burnAfterSeconds: number | null | undefined, device = false) {
  if (!chat.active(target)) return
  const body = {...payload, ...(burnAfterSeconds !== undefined ? {burnAfterSeconds} : {})}
  const key = JSON.stringify(body)
  if (retry?.key !== key) retry = {key,id:crypto.randomUUID()}
  const attempt = retry
  // Once started, await a device send even if its dialog closes so successful sends
  // aren't followed by abandon. Conversation guards prevent any late UI writes.
  const result = await api.request<{id:string;seq:string} | null>(chatMessagesPath(target.id), {
    method:'POST',body:{...body,clientId:attempt.id}, ...(device ? {} : {signal:target.signal}),
  })
  if (!result?.id || !result.seq) throw new ApiNetworkError()
  if (retry === attempt) retry = undefined
  if (chat.active(target)) void reloadTimeline(target)
}

async function sendText() {
  const target = context.value, value = text.value.trim()
  if (!target || loading.value || busy.value || modal.value || !value) return
  if (textLength.value > MAX_CHAT_TEXT) { sendError.value = '消息最多 5000 字符'; return }
  if (value.includes('\0')) { sendError.value = '消息包含无效字符'; return }
  sending.value = true; sendError.value = ''
  try {
    await postMessage(target,{text:value},override.value)
    if (chat.active(target)) { text.value = ''; override.value = undefined; stickOnUpdate = true }
  } catch (error) { if (chat.active(target)) sendError.value = errorMessage(error) }
  finally { if (chat.active(target)) sending.value = false }
}

async function sendDrive(node: DriveNode) {
  const view = modal.value
  if (!view || view.kind !== 'picker' || !isCurrent(view) || modalBusy.value || node.ownerId !== props.userId || node.kind !== 'file') return
  modalBusy.value = true; modalError.value = ''
  try {
    await postMessage(view.target,{nodeId:node.id},override.value)
    if (isCurrent(view)) { override.value = undefined; stickOnUpdate = true; closeModal() }
  } catch (error) { if (isCurrent(view)) modalError.value = errorMessage(error) }
  finally { if (isCurrent(view)) modalBusy.value = false }
}

function chooseDevice(event: Event) {
  if (modalBusy.value) return
  const file = (event.currentTarget as HTMLInputElement).files?.[0]
  if (deviceTask?.attachment) void deviceTask.attachment.abandon().catch(() => {})
  deviceTask = undefined; uploadProgress.value = 0
  modalError.value = file ? chatDeviceFileError(file) : ''
  deviceFile.value = modalError.value ? undefined : file
}
async function sendDevice() {
  const view = modal.value, file = deviceFile.value
  if (!view || view.kind !== 'device' || !isCurrent(view) || !file || modalBusy.value || v2.value || !roster.value?.uploadsEnabled) return
  const burnAfterSeconds = override.value
  const task = deviceTask ??= {controller:new AbortController(),posting:false}
  modalBusy.value = true; modalError.value = ''
  try {
    task.attachment ??= await prepareChatAttachment({
      file, conversationId:view.target.id, request:api.request, signal:task.controller.signal,
      onProgress:bytes => { if (isCurrent(view)) uploadProgress.value = Math.round(bytes / file.size * 100) },
    })
    if (!isCurrent(view) || task.controller.signal.aborted) { void task.attachment.abandon().catch(() => {}); return }
    task.posting = true
    await postMessage(view.target,{attachmentId:task.attachment.attachmentId},burnAfterSeconds,true)
    task.attachment = undefined
    if (isCurrent(view)) { override.value = undefined; stickOnUpdate = true; closeModal() }
  } catch (error) {
    if (isCurrent(view)) {
      modalError.value = errorMessage(error)
      if (!task.attachment) { deviceTask = undefined; uploadProgress.value = 0 }
    } else if (task.attachment) void task.attachment.abandon().catch(() => {})
  } finally {
    task.posting = false
    if (isCurrent(view)) modalBusy.value = false
  }
}

const viewport = ref<HTMLElement>(), threadHeading = ref<HTMLElement>(), friendsHeading = ref<HTMLElement>()
let stickOnUpdate = false, scrollContext: ChatContext | null = null
const viewportBox = ref<Record<string,string>>({})
let viewportFrame = 0
function updateViewport() {
  if (viewportFrame) return
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = 0
    const vv = window.visualViewport, root = viewport.value
    const atBottom = root && root.scrollHeight - root.clientHeight - root.scrollTop < 36
    viewportBox.value = vv ? {
      '--chat-vv-top':vv.offsetTop+'px', '--chat-vv-left':vv.offsetLeft+'px',
      '--chat-vv-height':vv.height+'px', '--chat-vv-width':vv.width+'px',
    } : {}
    if (atBottom) void nextTick(() => { if (viewport.value === root) root.scrollTop = root.scrollHeight })
  })
}
async function reselectFile(message:ChatMessage, event:Event) {
  const input = event.currentTarget as HTMLInputElement, file = input.files?.[0], target = context.value
  input.value = ''
  if (!target || !file || !props.device) return
  try { await props.device.reselect(message.id, file); if (chat.active(target)) void reloadTimeline(target) }
  catch (e) { if (chat.active(target)) sendError.value = errorMessage(e) }
}
function openConversation(id: string) {
  if (showingContacts.value) emit('navigate','messages')
  if (context.value?.id === id) return
  chat.select(id)
  void nextTick(() => threadHeading.value?.focus({preventScroll:true}))
}
function back() {
  chat.select(null)
  void nextTick(() => friendsHeading.value?.focus({preventScroll:true}))
}

watch([messages, viewport], async () => {
  const root = viewport.value, target = context.value
  if (!root || !target) return
  const bounds = root.getBoundingClientRect()
  const stick = stickOnUpdate || target !== scrollContext || root.scrollHeight - root.clientHeight - root.scrollTop < 36
  stickOnUpdate = false; scrollContext = target
  const anchor = stick ? undefined : Array.from(root.querySelectorAll<HTMLElement>('[data-chat-seq]'))
    .find(el => el.getBoundingClientRect().bottom > bounds.top)
  const top = anchor?.getBoundingClientRect().top
  await nextTick()
  if (!chat.active(target) || viewport.value !== root) return
  if (stick) root.scrollTop = root.scrollHeight
  else if (anchor?.isConnected && top !== undefined) root.scrollTop += anchor.getBoundingClientRect().top - top
  scheduleReads()
})

interface MediaReady { key: number; element: HTMLImageElement | HTMLVideoElement; evidence: ReadEvidence }
let mediaReady: MediaReady | null = null
function previewEvidence(event: Event, evidence: ReadEvidence) {
  const view = modal.value
  const element = event.currentTarget as HTMLImageElement | HTMLVideoElement
  if (!view || view.kind !== 'preview' || !element.isConnected || Number(element.dataset.previewKey) !== view.key) return
  if (evidence === 'image-expanded' && (!(element instanceof HTMLImageElement) || element.naturalWidth === 0)) return
  mediaReady = {key:view.key,element,evidence}
  scheduleReads()
}
function stopPlaybackEvidence(event: Event) {
  if (mediaReady?.element === event.currentTarget) mediaReady = null
}
function mediaError(event: Event) {
  const view = modal.value
  if (!view || Number((event.currentTarget as HTMLElement).dataset.previewKey) !== view.key) return
  mediaReady = null
  modalError.value = '媒体加载失败。关闭后可重新打开预览。'
}
function foreground() {
  return document.visibilityState === 'visible' && document.hasFocus()
}
function intersects(el: Element, clip?: DOMRect) {
  const box = el.getBoundingClientRect()
  // The visual viewport can be smaller than the layout viewport on mobile (keyboard/zoom).
  const visual = window.visualViewport
  const x = visual?.offsetLeft ?? 0, y = visual?.offsetTop ?? 0
  const right = x + (visual?.width ?? window.innerWidth), bottom = y + (visual?.height ?? window.innerHeight)
  return Math.max(box.left,clip?.left ?? x,x) < Math.min(box.right,clip?.right ?? right,right) &&
    Math.max(box.top,clip?.top ?? y,y) < Math.min(box.bottom,clip?.bottom ?? bottom,bottom)
}

let seenFlight: ChatContext | null = null, seenRetryAfter = 0
const skippedSeen = new Set<string>()
let seenRetry: ReturnType<typeof setTimeout> | undefined
watch(context, () => { skippedSeen.clear(); seenRetryAfter = 0 }, {flush:'sync'})
let readFrame = 0, readFlight: ChatContext | null = null, readRetryAfter = 0
let readRetry: ReturnType<typeof setTimeout> | undefined
let observer: IntersectionObserver | undefined, dialogs: MutationObserver | undefined
const skippedReads = new Set<string>()
function scheduleReads() {
  if (!readFrame && !chat.session.signal.aborted) readFrame = requestAnimationFrame(() => { readFrame = 0; void sendReads(); void sendSeen() })
}
function observeBubbles() {
  observer?.disconnect()
  const root = viewport.value
  if (root && typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(scheduleReads, {root})
    root.querySelectorAll('[data-chat-unread],[data-chat-seen]').forEach(bubble => observer?.observe(bubble))
  }
  scheduleReads()
}
watch([messages, viewport], observeBubbles, {flush:'post'})
watch(modal, scheduleReads, {flush:'post'})

function visibleBubbles(attribute:string) {
  const root = viewport.value
  if (!root || !root.getClientRects().length || document.querySelector('dialog[open]') ||
      (root.checkVisibility && !root.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}))) return []
  const bounds = root.getBoundingClientRect()
  return Array.from(root.querySelectorAll<HTMLElement>('[' + attribute + ']'))
    .filter(el => intersects(el,bounds))
    .map(el => el.getAttribute(attribute)!)
}
async function postReceipts(target: ChatContext, action:'seen'|'read', ids:string[]) {
  const device = v2.value ? props.device : undefined, fallbackTime = target.serverTime
  // A receipt may already have committed when the user leaves the thread. Keep
  // the session request alive and persist expiry before applying any UI guard.
  const result = await api.request<{receipts:ChatReceipt[]; serverTime?:string}>(chatConversationPath(target.id)+'/'+action,
    {method:'POST',body:{messageIds:ids},signal:v2.value ? chat.session.signal : target.signal})
  const clock = result.serverTime ?? fallbackTime
  if (device && clock && !chat.session.signal.aborted) {
    await Promise.all(result.receipts.filter(r => r.expiresAt).map(r => device.rememberExpiry(r.id,r.expiresAt!,clock)))
  }
  return result.receipts
}

async function sendSeen() {
  const target = context.value
  if (!v2.value || showingContacts.value || !target || !chat.active(target) || !foreground() ||
      modal.value || seenFlight === target || Date.now() < seenRetryAfter) return
  const ids = visibleBubbles('data-chat-seen').filter(id => !skippedSeen.has(id))
  if (!ids.length) return
  const batch = ids.slice(0,25)
  seenFlight = target
  try {
    const receipts = await postReceipts(target,'seen',batch)
    if (chat.active(target)) {
      for (const id of batch) if (!receipts.some(r => r.id===id && r.seenAt)) skippedSeen.add(id)
      chat.applyReceipts(target, receipts)
      if (receipts.length) void reloadRoster()
    }
  } catch {
    if (chat.active(target)) { seenRetryAfter = Date.now()+1500; clearTimeout(seenRetry); seenRetry = setTimeout(scheduleReads,1500) }
  } finally { if (seenFlight === target) seenFlight = null; if (chat.active(target)) scheduleReads() }
}

async function sendReads() {
  const target = context.value
  if (!target || !chat.active(target) || readFlight === target || !foreground() || Date.now() < readRetryAfter) return
  if (showingContacts.value) return
  const now = chat.serverNow()
  const byId = new Map(messages.value.map(message => [message.id,message]))
  const ids: string[] = []
  function add(id: string, evidence: ReadEvidence) {
    const message = byId.get(id)
    if (v2.value && (message?.kind === 'text' || (message?.media?.deviceDigest && !message.media.deliveredAt))) return
    if (message && !skippedReads.has(id) && canMarkChatRead(message,props.userId,evidence,true,now)) ids.push(id)
  }
  const openDialog = document.querySelector('dialog[open]')
  const view = modal.value
  if (view) {
    const ready = mediaReady, message = view.message
    if (view.kind === 'preview' && isCurrent(view) && message && ready?.key === view.key &&
      ready.element.isConnected && ready.element.closest('dialog[open]') === openDialog && openDialog &&
      intersects(ready.element) && (ready.element instanceof HTMLImageElement ? ready.element.complete && ready.element.naturalWidth > 0 :
        !ready.element.paused && !ready.element.ended && ready.element.readyState >= 2)) add(message.id, ready.evidence)
  } else if (!openDialog && viewport.value) {
    const bounds = viewport.value.getBoundingClientRect()
    for (const bubble of viewport.value.querySelectorAll<HTMLElement>('[data-chat-unread]')) {
      if (intersects(bubble, bounds)) add(bubble.dataset.chatUnread!, 'text-visible')
      if (ids.length === 25) break
    }
  }
  if (!ids.length) return
  readFlight = target
  try {
    const receipts = await postReceipts(target,'read',ids)
    if (!chat.active(target)) return
    for (const id of ids) if (!receipts.some(receipt => receipt.id === id && receipt.readAt !== null)) skippedReads.add(id)
    chat.applyReceipts(target, receipts)
    if (receipts.length < ids.length) void reloadTimeline(target)
  } catch {
    if (chat.active(target)) {
      readRetryAfter = Date.now() + 1500
      clearTimeout(readRetry)
      readRetry = setTimeout(scheduleReads, 1500)
    }
  } finally {
    if (readFlight === target) readFlight = null
    if (chat.active(target)) scheduleReads()
  }
}
function refreshForeground() {
  chat.prune()
  scheduleReads()
}
onMounted(() => {
  updateViewport()
  window.visualViewport?.addEventListener('resize',updateViewport)
  window.visualViewport?.addEventListener('scroll',updateViewport)
  document.addEventListener('visibilitychange', refreshForeground)
  window.addEventListener('focus', refreshForeground)
  window.addEventListener('scroll', scheduleReads, {passive:true})
  window.addEventListener('resize', scheduleReads)
  window.visualViewport?.addEventListener('scroll',scheduleReads)
  window.visualViewport?.addEventListener('resize',scheduleReads)
  dialogs = new MutationObserver(scheduleReads)
  dialogs.observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']})
})
onBeforeUnmount(() => {
  resetNative()
  cancelAnimationFrame(viewportFrame)
  window.visualViewport?.removeEventListener('resize',updateViewport)
  window.visualViewport?.removeEventListener('scroll',updateViewport)
  closeModal()
  cancelAnimationFrame(readFrame); clearTimeout(readRetry); clearTimeout(seenRetry)
  observer?.disconnect(); dialogs?.disconnect()
  document.removeEventListener('visibilitychange', refreshForeground)
  window.removeEventListener('focus', refreshForeground)
  window.removeEventListener('scroll', scheduleReads)
  window.removeEventListener('resize', scheduleReads)
  window.visualViewport?.removeEventListener('scroll',scheduleReads)
  window.visualViewport?.removeEventListener('resize',scheduleReads)
})
</script>

<template>
  <section class="workspace chat-workspace" :class="{'chat-v2': v2}">
    <div class="page-heading chat-heading">
      <div><p class="eyebrow">{{ v2 ? '私人聊天' : 'PRIVATE CHAT' }}</p><h1>{{ v2 ? (showingContacts ? '通讯录' : '消息') : '好友与聊天' }}</h1><p v-if="!v2" class="muted">和好友私下聊天，按需保留消息。</p></div>
      <span v-if="roster?.enabled" class="chat-connection" role="status"><i :class="{connected}" />{{ connected ? '实时连接' : '正在连接…' }}</span>
    </div>
    <p v-if="loadingRoster" class="empty"><span class="spinner" /><span>正在加载好友…</span></p>
    <p v-else-if="!roster" class="empty"><span>{{ rosterError || '好友列表暂不可用' }}</span><button class="button secondary" @click="reloadRoster">重试</button></p>
    <div v-else-if="!roster.enabled" class="empty"><div class="empty-icon"><Icon name="chat" :size="28" /></div><h2>聊天未开启</h2><p>此账号目前未启用好友与聊天。</p><button class="small-link" @click="reloadRoster">重新检查</button></div>
    <div v-else :style="v2 && conversation ? viewportBox : undefined" :class="['chat-layout',{'has-thread':conversation && !showingContacts,'contacts-only':showingContacts}]">
      <aside class="chat-roster" aria-label="好友与申请">
        <div class="chat-roster-head">
          <h2 ref="friendsHeading" tabindex="-1">{{ v2 ? (showingContacts ? '我的好友' : '会话') : '好友' }} <small>{{ roster.friends.length }}</small></h2>
          <ChatContactSearch v-if="showingContacts" @request="reloadRoster" />
          <form v-else-if="!v2" class="chat-inline" @submit.prevent="requestFriend">
            <label class="chat-sr-only" for="chat-exact-user">对方的完整用户名</label>
            <input id="chat-exact-user" v-model="username" placeholder="输入对方完整用户名" :disabled="requestBusy" required autocapitalize="off" autocomplete="off" spellcheck="false" />
            <button class="button secondary" :disabled="requestBusy || !username.trim()">发送申请</button>
          </form>
          <p v-if="rosterActionError || rosterError" class="form-error" role="alert">{{ rosterActionError || rosterError }}</p>
          <p v-else-if="rosterNotice" class="muted" role="status">{{ rosterNotice }}</p>
        </div>
        <div v-if="(!v2 || showingContacts) && (roster.incoming.length || roster.outgoing.length)" class="chat-requests">
          <template v-if="roster.incoming.length">
            <h3>收到的申请</h3>
            <div v-for="request in roster.incoming" :key="request.id" class="chat-request">
              <span>{{ request.username }}</span><button class="small-link" :disabled="responding.includes(request.id)" @click="respond(request.id,true)">接受</button>
              <button class="small-link chat-reject" :disabled="responding.includes(request.id)" @click="respond(request.id,false)">拒绝</button>
            </div>
          </template>
          <template v-if="roster.outgoing.length">
            <h3>发出的申请</h3>
            <div v-for="request in roster.outgoing" :key="request.id" class="chat-request"><span>{{ request.username }}</span><small>待回应</small></div>
          </template>
        </div>
        <ul v-if="roster.friends.length" class="chat-friends">
          <li v-for="friend in (v2 && !showingContacts ? friends : roster.friends)" :key="friend.id"><button class="chat-friend" :aria-current="conversation?.id===friend.id ? 'true' : undefined" @click="openConversation(friend.conversationId)">
            <span class="avatar" aria-hidden="true">{{ friend.username.slice(0,1).toUpperCase() }}</span><span v-if="v2 && !showingContacts" class="chat-summary"><strong>{{ friend.username }}</strong><small>{{ friend.preview || '暂无消息' }}</small></span>
            <strong v-else>{{ friend.username }}</strong>
            <span v-if="v2 && !showingContacts" class="chat-activity"><time v-if="friend.lastMessageAt">{{ formatDate(friend.lastMessageAt) }}</time><b v-if="friend.unreadCount">{{ friend.unreadCount }}</b></span>
            <Icon v-else name="chevron" :size="15" />
          </button></li>
        </ul>
        <p v-else class="chat-roster-empty muted">{{ v2 ? (showingContacts ? '还没有好友，搜索用户名添加。' : '暂无会话，从通讯录选择好友开始聊天。') : '暂无好友，输入完整用户名添加。' }}
          <button v-if="v2 && !showingContacts" class="small-link" @click="emit('navigate','contacts')">去通讯录</button>
        </p>
      </aside>
      <section v-if="conversation && !showingContacts" class="chat-thread" aria-label="当前聊天">
        <header class="chat-thread-head">
          <button class="icon-button chat-back" :aria-label="v2 ? '返回消息列表' : '返回好友列表'" :title="v2 ? '返回消息列表' : '返回好友列表'" @click="back"><Icon name="chevron" /></button>
          <div class="chat-peer"><h2 ref="threadHeading" tabindex="-1">{{ conversation.username }}</h2><p class="muted">我的发送默认 · {{ retentionLabel(retention) }}</p></div>
          <div class="chat-thread-actions">
            <button class="icon-button" aria-label="好友保留设置" title="好友保留设置" :disabled="loading || busy" @click="openModal('friendSettings')"><Icon name="clock" /></button>
            <button class="icon-button" aria-label="清空聊天" title="清空聊天" :disabled="loading || busy" @click="openModal('clear')"><Icon name="trash" /></button>
          </div>
        </header>
        <p v-if="timelineError" class="chat-timeline-error form-error" role="alert">{{ timelineError }} <button class="small-link" @click="reloadTimeline()">重试</button></p>
        <div :key="conversation.conversationId" ref="viewport" class="chat-viewport" tabindex="0" aria-label="聊天消息" @scroll.passive="scheduleReads">
          <div v-if="loading" class="chat-placeholder"><span class="spinner" />正在加载消息…</div>
          <button v-if="hasMore" class="small-link chat-older" type="button" :disabled="loadingOlder" @click="reloadTimeline(context,true)">{{ loadingOlder ? '正在加载…' : '加载更早消息' }}</button>
          <p v-if="!loading && !messages.length && !timelineError" class="chat-placeholder">还没有消息</p>
          <div v-for="message in messages" :key="message.id" :data-chat-seq="message.seq" :class="['chat-row',{own:message.senderId===userId}]">
            <div class="chat-bubble" :data-chat-seen="v2 && canMarkChatSeen(message,userId,true,chat.serverNow()) ? message.id : undefined" :data-chat-unread="message.kind==='text' && message.senderId!==userId && !message.readAt ? message.id : undefined">
              <p v-if="message.kind==='text'">{{ message.text }}</p>
              <button v-else-if="message.media" class="chat-attachment" type="button" @click="openModal('preview',message)">
                <ChatImageThumbnail v-if="v2 && message.kind==='image' && message.burnAfterSeconds===null" :message="message"
                  :device="device" :local="localAvailability(message)" />
                <span v-else class="chat-file-icon"><Icon :name="message.kind" :size="19" /></span>
                <span><strong>{{ message.media.name }}</strong><small>{{ v2 && message.media.deviceDigest ? transferLabel(message) : message.media.deviceDigest && !message.media.deliveredAt ? '等待设备传送' : (message.kind==='image' ? '展开图片' : '打开视频') }} · {{ formatBytes(message.media.sizeBytes) }}</small></span>
              </button>
              <span v-else class="muted">附件已不可用</span>
            </div>
            <p class="chat-meta"><time :datetime="message.createdAt">{{ formatDate(message.createdAt) }}</time><span v-if="message.senderId===userId">{{ message.readAt ? '已读' : v2 && message.seenAt ? '已读' : v2 && message.media?.deviceDigest ? (message.media.deliveredAt ? '已送达' : '等待送达') : '未读' }}</span>
              <span v-if="!v2 && message.media?.deviceDigest">{{ deviceStatus(message.id) }}</span>
              <label v-if="message.media?.deviceDigest && message.senderId===userId && deviceStatus(message.id)==='请重新选择文件'" class="chat-reselect small-link">重新选择原文件<input type="file" :disabled="!device" @change="reselectFile(message,$event)" /></label><span v-if="message.burnAfterSeconds !== null">{{ message.expiresAt ? '到期焚毁' : '读后 ' + retentionLabel(message.burnAfterSeconds) + '焚毁' }}</span></p>
          </div>
        </div>
        <form class="chat-composer" @submit.prevent="sendText">
          <textarea v-model="text" aria-label="消息内容" placeholder="输入消息…" :rows="v2 ? 1 : 2" :maxlength="MAX_CHAT_TEXT * 2" :disabled="loading || sending" @keydown.ctrl.enter.prevent="sendText" @keydown.meta.enter.prevent="sendText" />
          <p v-if="textLength > MAX_CHAT_TEXT || sendError" class="form-error" role="alert">{{ textLength > MAX_CHAT_TEXT ? '消息最多 5000 字符' : sendError }}</p>
          <div class="chat-composer-actions">
            <button v-if="v2" class="icon-button chat-plus" type="button" aria-label="更多操作" :aria-expanded="toolsOpen" @click="toolsOpen=!toolsOpen"><Icon name="plus" /></button>
            <div v-show="!v2 || toolsOpen" class="chat-compose-tools">
              <button class="icon-button" type="button" aria-label="从网盘选择" title="从网盘选择" :disabled="loading || busy" @click="openModal('picker')"><Icon name="folder" /><span v-if="v2">从网盘选择</span></button>
              <button v-if="v2 || roster.uploadsEnabled" class="icon-button" type="button" aria-label="从设备选择" title="从设备选择" :disabled="loading || busy" @click="v2 ? openNative() : openModal('device')"><Icon name="upload" /><span v-if="v2">照片或视频</span></button>
              <input v-if="v2" :key="conversation.conversationId" ref="nativeInput" type="file" accept="image/*,video/*" hidden @change="sendNative" @cancel="cancelNative" />
              <button class="button subtle chat-retention-button" type="button" aria-label="本条保留设置" aria-describedby="chat-effective-retention"
                :title="'本条保留设置 · ' + currentRetention + (override === undefined ? '（跟随好友设置）' : '')" :disabled="loading || busy"
                @click="openModal('messageSettings')"><Icon name="clock" :size="16" /><span id="chat-effective-retention">{{ currentRetention }}</span></button>
            </div>
            <button class="button primary chat-send" :disabled="loading || busy || !textLength || textLength > MAX_CHAT_TEXT">{{ staging ? '正在处理文件…' : sending ? '正在发送…' : '发送消息' }}</button>
          </div>
        </form>
      </section>
      <div v-else-if="!showingContacts" class="chat-welcome empty"><div class="empty-icon"><Icon name="chat" :size="30" /></div><h2>选择一位好友</h2><p>消息只在当前账号的聊天中显示。</p></div>
    </div>
    <Modal v-if="modal" :key="modal.key" :model-value="true" :title="modalTitle" :wide="modal.kind==='preview' || modal.kind==='picker'" @update:model-value="closeModal">
      <p v-if="modalError" class="form-error chat-modal-error" role="alert">{{ modalError }}</p>
      <form v-if="modal.kind==='friendSettings' || modal.kind==='messageSettings'" class="form-stack chat-dialog" @submit.prevent="saveRetention">
        <p class="muted">{{ modal.kind==='friendSettings' ? '仅影响你之后发给这位好友的消息，不改变对方的设置。' : '仅用于下一条发送的消息或附件。' }}</p>
        <ChatRetentionFields v-model="draft" :allow-default="modal.kind==='messageSettings'" />
        <div class="modal-actions"><button class="button primary" :disabled="modalBusy">{{ modal.kind==='friendSettings' ? '保存设置' : '应用设置' }}</button></div>
      </form>
      <div v-else-if="modal.kind==='clear'" class="chat-dialog">
        <p>仅清空你自己的聊天记录，不影响好友的聊天记录。这项操作不可撤销。</p>
        <div class="modal-actions"><button class="button secondary" type="button" @click="closeModal()">取消</button><button class="button danger" type="button" :disabled="modalBusy" @click="clearChat">仅为我清空</button></div>
      </div>
      <ChatDrivePicker v-else-if="modal.kind==='picker'" :user-id="userId" :disabled="modalBusy" @send="sendDrive" />
      <form v-else-if="modal.kind==='device'" class="form-stack chat-dialog" @submit.prevent="sendDevice">
        <p class="muted">确认后直接上传到当前聊天，不会创建公开分享链接。</p>
        <label>图片或视频<input type="file" accept="image/*,video/*" :disabled="modalBusy" @change="chooseDevice" /></label>
        <label v-if="modalBusy && deviceFile && !v2">上传进度 <progress :value="uploadProgress" max="100">{{ uploadProgress }}%</progress></label>
        <div class="modal-actions"><button class="button secondary" type="button" @click="closeModal()">取消</button><button class="button primary" :disabled="!deviceFile || modalBusy">{{ modalBusy ? '正在处理…' : '上传并发送' }}</button></div>
      </form>
      <div v-else-if="modal.kind==='transfer' && transferMessage" class="chat-dialog">
        <strong>{{ transferMessage.media?.name }}</strong>
        <p role="status">{{ transferLabel(transferMessage) }}</p>
        <p class="muted">{{ transferMessage.media?.deliveredAt ? '请在保存原件的设备上查看。' : '请保持收发设备在线。重试连接会继续传送这条消息。' }}</p>
        <div class="modal-actions">
          <button v-if="!transferMessage.media?.deliveredAt" class="button secondary" type="button" :disabled="modalBusy || !device" @click="retryConnection">重试连接</button>
          <button v-if="localAvailability(transferMessage)" class="button primary" type="button" :disabled="modalBusy" @click="openAvailable">{{ transferMessage.kind==='image' ? '打开图片' : '打开视频' }}</button>
        </div>
      </div>
      <template v-else-if="modal.message?.media">
        <p v-if="fetchingPreview" class="muted">正在读取本机文件…</p>
        <div v-else-if="!modalError" class="chat-preview">
        <img v-if="modal.message.kind==='image'" ref="previewMedia" :data-preview-key="modal.key" :src="modal.message.media.deviceDigest ? previewUrl : modal.message.media.url" :alt="modal.message.media.name"
          @load="previewEvidence($event,'image-expanded')" @error="mediaError" />
        <video v-else ref="previewMedia" :data-preview-key="modal.key" :src="modal.message.media.deviceDigest ? previewUrl : modal.message.media.url" :aria-label="modal.message.media.name"
          controls playsinline preload="none" disablepictureinpicture disableremoteplayback
          @playing="previewEvidence($event,'video-playing')" @pause="stopPlaybackEvidence" @waiting="stopPlaybackEvidence" @ended="stopPlaybackEvidence" @error="mediaError" />
        </div>
        <div v-if="modalError && !modal.message.media.deviceDigest && modal.message.burnAfterSeconds===null" class="modal-actions">
          <a class="button secondary" :href="modal.message.media.url" :download="modal.message.media.name" referrerpolicy="no-referrer">下载附件</a>
        </div>
        <p v-else-if="modalError && !modal.message.media.deviceDigest" class="muted">此浏览器未能打开媒体。换用支持此格式的设备后，成功打开或播放才开始计时。</p>
      </template>
    </Modal>
  </section>
</template>

<style src="./chat.css"></style>
