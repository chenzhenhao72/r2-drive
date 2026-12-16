<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import { api, ApiError, buildFilesQuery } from '../api'
import { canRestoreSelection, pageCount, runBatch } from '../drive'
import { allNodesAllow, hasGlobal, hasNode, listAll } from '../access-control'
import { canOpenNode, itemOpenLabel, usePreviewThumbnails } from '../file-preview'
import { ShareOperationGuard } from '../share-operations'
import { ownerLabel, readShare, saveShare, revokeShare as revokeShareRequest, sharePayload, toLocalDateTime } from '../retention'
import type { ShareValidity } from '../retention'
import type { BatchAction } from '../drive'
import type { Access, Breadcrumb, DriveNode, FilePage, FileType, Scope, ShareRecord, TrashPage, User } from '../types'
import { errorMessage, formatBytes, formatDate } from '../utils'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import FilePreviewDialog from './FilePreviewDialog.vue'
import MoveDialog from './MoveDialog.vue'
import Uploader from './Uploader.vue'
import AdminPanel from './AdminPanel.vue'
import NodeAccessDialog from './NodeAccessDialog.vue'
import ChatPanel from './ChatPanel.vue'
import {useChat} from '../use-chat'
import type {createDeviceChat} from '../device-chat'
import ChatSendFile from './ChatSendFile.vue'

const props = defineProps<{user:User}>()
const emit = defineEmits<{logout:[]}>()
type AdminSection = 'users'|'roles'|'archived'
type Section = FileType | 'shared' | 'trash' | 'chat' | 'contacts' | AdminSection
interface Usage {activeBytes:number; trashBytes:number; activeFiles:number; trashFiles:number; archivedBytes?:number; archivedFiles?:number}
interface UploadPanel {active:unknown[]; cancelAll:()=>Promise<boolean>}
const can=(action:string)=>hasGlobal(props.user,action)
const canBrowseOwn=computed(()=>['files.list','files.mkdir','files.upload','files.crossScope'].some(can))
const section = ref<Section>(canBrowseOwn.value ? 'all' : 'shared'), ownerSelection = ref('mine'), users = ref<User[]>([])
const parentId = ref<string|null>(null), locationActions=ref<string[]>([])
const page = ref(1), total = ref(0), items = ref<DriveNode[]>([]), crumbs = ref<Breadcrumb[]>([])
const searchDraft = ref(''), search = ref(''), loading = ref(false), message = ref(''), error = ref(''), listError = ref('')
const selected = ref<string[]>([]), busy = ref(false)
const {thumbUrls,thumbSequence,clear:clearThumbnails,queue:queueThumbnails,retry:retryThumbnail}=usePreviewThumbnails()
const viewMode = ref<'grid'|'list'>('grid')
const usage = ref<Usage|null>(null), usageError = ref(''), usageLoading = ref(false)
const uploader = ref<UploadPanel|null>(null)
const createOpen = ref(false), folderName = ref(''), renameOpen = ref(false), renameName = ref(''), target = ref<DriveNode|null>(null)
const moveOpen = ref(false), moveTarget = ref<DriveNode|null>(null)
const aclOpen=ref(false), aclTarget=ref<DriveNode|null>(null)
const previewNode = ref<DriveNode|null>(null)
const shareOpen = ref(false), shareNode = ref<DriveNode|null>(null), shareUrl = ref(''), shareFileUrl = ref(''), shareError = ref(''), shareBusy = ref(false)
const shareReadFailed=ref(false), shareExists=ref(false), shareLegacy=ref(false), shareExpiresAt=ref<string|null>(null), shareExpired=ref(false), shareValidity=ref<ShareValidity>('forever'), shareCustom=ref('')
const passwordOpen = ref(false), oldPassword = ref(''), newPassword = ref(''), confirmPassword = ref(''), passwordError = ref('')
let loadSequence = 0, usageSequence = 0, searchTimer: ReturnType<typeof setTimeout>|undefined, shareExpiryTimer: ReturnType<typeof setTimeout>|undefined
const shareGuard = new ShareOperationGuard()
const canChooseScope=computed(()=>can('files.crossScope'))
const chat = props.user.chatV2 ? useChat() : undefined
if(chat)provide('drive-chat',chat)
const chatV2=computed(()=>chat?.roster.value?.enabled && chat?.roster.value?.v2Enabled)
const counts=computed(()=>({chat:chat?.roster.value?.friends.reduce((n,f)=>n+(f.unreadCount??0),0)??0,contacts:chat?.roster.value?.incoming.length??0}))
const countFor=(id:Section)=>chatV2.value && (id==='chat'||id==='contacts') ? counts.value[id] : 0
const device=shallowRef<ReturnType<typeof createDeviceChat>>()
watch(chatV2,async(enabled,_,onCleanup)=>{
  let live=true
  onCleanup(()=>{live=false;device.value?.stop();device.value=undefined})
  if(!enabled){
    if(section.value==='contacts') section.value='chat'
    return
  }
  const {createDeviceChat}=await import('../device-chat')
  if(live){device.value=createDeviceChat(props.user.id);device.value.start()}
})
const isChat = computed(() => section.value === 'chat' || section.value==='contacts')
watch(isChat,value=>{if(!value)chat?.select(null)})
const isShared=computed(()=>section.value==='shared')
const isTrash = computed(() => section.value === 'trash')
const inDeletedFolder=computed(()=>isTrash.value && parentId.value!==null)
const previewMode=computed(()=>isTrash.value ? 'trash' : 'active')
const searchLabel=computed(()=>isTrash.value && !inDeletedFolder.value ? '搜索最近删除' : '搜索当前文件夹')
const trashShared=ref(false)
const scopeChoice=computed({
  get:()=>isTrash.value && trashShared.value ? 'shared' : ownerSelection.value,
  set:(value:string)=>{
    if(isTrash.value)trashShared.value=value==='shared'
    if(value!=='shared')ownerSelection.value=value
  },
})
const scope = computed<Scope>(() => isShared.value || (isTrash.value && trashShared.value) ? 'shared' :
  canChooseScope.value && ownerSelection.value!=='mine' ? 'all' : 'mine')
const ownerId = computed(() => scope.value==='all' && ownerSelection.value!=='all' ? ownerSelection.value : '')
const isAdminSection = computed(() => ['users','roles','archived'].includes(section.value))
const fileType=computed<FileType>(()=>section.value==='image' || section.value==='video' ? section.value : 'all')
const pages = computed(() => pageCount(total.value))
const batchRight:Record<BatchAction,string>={trash:'files.trash',restore:'trash.restore',permanent:'trash.archive'}
const selectedRestorable = computed(() => canRestoreSelection(items.value,selected.value))
const allowedBatch=(action:BatchAction, ids=selected.value)=>allNodesAllow(items.value,ids,batchRight[action])
const selectable=(node:DriveNode)=>!inDeletedFolder.value && (isTrash.value
  ? hasNode(node,'trash.restore') || hasNode(node,'trash.archive')
  : hasNode(node,'files.trash'))
const selectableItems=computed(()=>items.value.filter(selectable))
const isAllSelected = computed(() => selectableItems.value.length > 0 && selectableItems.value.every(item=>selected.value.includes(item.id)))
const inLocation=(action:string)=>!isAdminSection.value && !isTrash.value && !loading.value && locationActions.value.includes(action)
const chatShareNode=ref<DriveNode | null>(null)
const canSendToFriend=(node:DriveNode)=>!isTrash.value && node.kind==='file' && node.ownerId===props.user.id
  && /^(image|video)\//.test(node.mimeType || '') && node.mimeType!=='image/svg+xml'
  && hasNode(node,'shares.manage') && hasNode(node,'files.preview')
function chatShareSent(username:string) {
  chatShareNode.value=null
  message.value='已在聊天中发给 '+username
}
const canOpen=(node:DriveNode)=>canOpenNode(node,previewMode.value)
const menuAvailable=(node:DriveNode)=>isTrash.value ? selectable(node) : can('permissions.manage') ||
  ['files.rename','files.move','files.trash'].some(action=>hasNode(node,action)) ||
  (node.kind==='file' && ['shares.manage','files.download'].some(action=>hasNode(node,action)))
const canSeeUsers=computed(()=>can('users.list') || can('users.create'))
const sectionMeta:Record<Section,{label:string;icon:string}>={
  all:{label:'全部文件',icon:'grid'},image:{label:'图片',icon:'image'},video:{label:'视频',icon:'video'},shared:{label:'共享给我',icon:'share'},
  chat:{label:'好友与聊天',icon:'chat'},contacts:{label:'通讯录',icon:'user'},
  trash:{label:'回收站',icon:'trash'},users:{label:'用户管理',icon:'user'},roles:{label:'角色管理',icon:'shield'},archived:{label:'已删除文件',icon:'archive'},
}
const labelFor=(s:Section)=>s==='chat' && chatV2.value ? '消息' : sectionMeta[s].label
const heading=computed(()=>labelFor(section.value))
const sections=computed(()=>[
  ...(canBrowseOwn.value ? ['all','image','video'] as const : []),'shared' as const,
  ...(can('trash.list') || can('trash.view') ? ['trash'] as const : []),
  'chat' as const, ...(chatV2.value ? ['contacts'] as const : []),
  ...(canSeeUsers.value ? ['users'] as const : []),
  ...(can('roles.manage') ? ['roles'] as const : []),
  ...(can('archive.list') || can('archive.view') ? ['archived'] as const : []),
].map(id=>({id,...sectionMeta[id],label:labelFor(id)})))

async function loadUsage() {
  const sequence = ++usageSequence; usageLoading.value=true; usageError.value=''
  try {
    const params = new URLSearchParams({scope:scope.value==='shared' ? 'mine' : scope.value,ownerId:ownerId.value})
    const result = await api.request<Usage>(`/api/usage?${params}`)
    if (sequence === usageSequence) usage.value=result
  } catch (e) { if (sequence === usageSequence) { usage.value=null; usageError.value=errorMessage(e) } }
  finally { if (sequence === usageSequence) usageLoading.value=false }
}
async function load() {
  if (isAdminSection.value || isChat.value) return
  const sequence = ++loadSequence; clearThumbnails(); previewNode.value=null; loading.value=true; listError.value=''; locationActions.value=[]
  try {
    const result = isTrash.value
      ? await api.request<TrashPage>(`/api/trash?${new URLSearchParams({page:String(page.value),scope:scope.value,ownerId:ownerId.value,parentId:parentId.value ?? '',q:search.value})}`)
      : await api.request<FilePage>(`/api/files?${buildFilesQuery({page:page.value,parentId:parentId.value,q:search.value,type:fileType.value,scope:scope.value,ownerId:ownerId.value})}`)
    if (sequence !== loadSequence) return
    const lastPage = pageCount(result.total, result.pageSize)
    if (page.value > lastPage) { page.value=lastPage; void load(); return }
    items.value=result.items; total.value=result.total
    crumbs.value=result.breadcrumbs ?? []
    locationActions.value=isTrash.value ? [] : (result as FilePage).allowedActions || []
    selected.value=selected.value.filter(id=>result.items.some(item=>item.id===id && selectable(item)))
    queueThumbnails(result.items,previewMode.value)
  } catch(e) {
    if (sequence!==loadSequence) return
    if (inDeletedFolder.value && e instanceof ApiError && e.status===404) { navigate(null); return }
    items.value=[]; total.value=0; crumbs.value=[]; selected.value=[]; listError.value=errorMessage(e)
  } finally { if (sequence === loadSequence) loading.value=false }
}
function refresh() { void load(); void loadUsage() }
function resetSelection() { selected.value=[]; message.value=''; error.value=''; listError.value='' }
function switchSection(next:Section) {
  if (section.value === next) return
  if (!sections.value.some(entry=>entry.id===next)) return
  previewNode.value=null; clearThumbnails(); crumbs.value=[]
  if (next==='trash') trashShared.value=isShared.value
  clearTimeout(searchTimer); section.value=next; parentId.value=null; page.value=1
  searchDraft.value=''; search.value=''; resetSelection()
  if (isChat.value) { loadSequence++; loading.value=false; return }
  if (isAdminSection.value) {loadSequence++;loading.value=false;void loadUsage()} else refresh()
}
function changeOwner() { parentId.value=null; crumbs.value=[]; page.value=1; resetSelection(); refresh() }
function navigate(id:string|null) {
  clearTimeout(searchTimer); parentId.value=id; page.value=1; searchDraft.value=''; search.value=''; resetSelection(); void load()
}
function setPage(next:number) { if (next<1 || next>pages.value) return; page.value=next; resetSelection(); void load() }
function toggleAll() { selected.value = isAllSelected.value ? [] : selectableItems.value.map(item => item.id) }
function toggle(id:string) { selected.value = selected.value.includes(id) ? selected.value.filter(value=>value!==id) : [...selected.value,id] }
watch(searchDraft, value => {
  clearTimeout(searchTimer)
  searchTimer=setTimeout(() => { if (!isAdminSection.value && search.value !== value.trim()) {search.value=value.trim(); page.value=1; resetSelection(); void load()} }, 300)
})
async function createFolder() {
  if (!inLocation('files.mkdir') || busy.value || !folderName.value.trim()) return
  busy.value=true; error.value=''
  try { await api.request('/api/folders',{method:'POST',body:{name:folderName.value.trim(),parentId:parentId.value}}); createOpen.value=false; folderName.value=''; message.value='文件夹已创建'; refresh() }
  catch(e) { error.value=errorMessage(e) }
  finally { busy.value=false }
}
function openRename(node:DriveNode) { if (!hasNode(node,'files.rename')) return; target.value=node; renameName.value=node.name; error.value=''; renameOpen.value=true }
async function rename() {
  if (!target.value || !hasNode(items.value.find(node=>node.id===target.value?.id),'files.rename') || !renameName.value.trim() || busy.value || loading.value) return
  busy.value=true; error.value=''
  try { await api.request(`/api/files/${encodeURIComponent(target.value.id)}`,{method:'PATCH',body:{name:renameName.value.trim()}}); renameOpen.value=false; message.value='名称已更新'; refresh() }
  catch(e) { error.value=errorMessage(e) }
  finally { busy.value=false }
}
function openMove(node:DriveNode) { if (hasNode(node,'files.move')) {moveTarget.value=node;moveOpen.value=true} }
function openAcl(node:DriveNode) { if (can('permissions.manage')) {aclTarget.value=node;aclOpen.value=true} }
async function perform(action:BatchAction, ids = selected.value) {
  if (inDeletedFolder.value || !ids.length || busy.value || loading.value || !allowedBatch(action,ids)) return
  if (action !== 'trash' && !canRestoreSelection(items.value,ids)) { error.value='选中项已变化或包含历史删除待核查的项目，请联系管理员核查'; return }
  const labels = {trash:'移入回收站',restore:'恢复',permanent:'移出回收站'}
  if (action !== 'restore' && !window.confirm(action === 'permanent' ? `确定将选中的 ${ids.length} 项移出回收站？文件仍保留在 R2，不会释放空间；管理员可恢复到回收站。` : `确定将选中的 ${ids.length} 项移入回收站？分享将暂时不可访问，恢复后仍可能有效。`)) return
  busy.value=true; error.value=''; message.value=''
  const names = new Map(items.value.map(item=>[item.id,item.name]))
  try {
    const results=await runBatch(api.request,action,ids)
    const failed=results.filter(result=>!result.ok)
    selected.value=failed.map(result=>result.id)
    const done=results.length-failed.length
    if (done) message.value=`已${labels[action]} ${done} 项`
    if (failed.length) error.value=failed.map(result=>`${names.get(result.id) || result.id}：${result.error || '操作失败'}`).join('；')
    refresh()
  } catch(e) { error.value=errorMessage(e) }
  finally { busy.value=false }
}
function openItem(node:DriveNode) {
  if (loading.value || !canOpen(node)) return
  if (node.kind==='folder') navigate(node.id)
  else previewNode.value=node
}
async function downloadItem(node:DriveNode) {
  if (!hasNode(node,'files.download') || loading.value) return
  const turn=loadSequence
  error.value=''
  try{
    const access=await api.request<Access>(`/api/files/${encodeURIComponent(node.id)}/access`)
    if(turn!==loadSequence)return
    if(!access.downloadUrl){error.value='下载链接暂不可用';return}
    window.location.assign(access.downloadUrl)
  }catch(e){if(turn===loadSequence)error.value=errorMessage(e)}
}
function shareCurrent(sequence:number,id:string):boolean { return shareGuard.isCurrent(sequence,id) && shareOpen.value && shareNode.value?.id===id }
const shareCanCreate=computed(()=>hasNode(shareNode.value,'files.preview') || hasNode(shareNode.value,'files.download'))
type ShareResponse = ShareRecord | {share:ShareRecord|null} | null
function scheduleShareExpiry() {
  clearTimeout(shareExpiryTimer)
  if(!shareExpiresAt.value)return
  const delay=new Date(shareExpiresAt.value).getTime()-Date.now()
  if(!Number.isFinite(delay))return
  if(delay<=0){shareExpired.value=true;return}
  shareExpiryTimer=setTimeout(scheduleShareExpiry,Math.min(delay,2147483647))
}
function applyShare(response:ShareResponse) {
  const value=response && 'share' in response ? response.share : response
  shareExists.value=!!value && typeof value.url==='string'
  shareLegacy.value=!!value?.legacy
  shareUrl.value=shareExists.value ? value!.url : ''; shareFileUrl.value=shareExists.value ? value!.fileUrl || '' : ''
  shareExpiresAt.value=shareExists.value ? (value!.shareExpiresAt || null) : null
  shareExpired.value=!!value && (!!value.expired || (!!shareExpiresAt.value && new Date(shareExpiresAt.value).getTime()<=Date.now()))
  scheduleShareExpiry()
  shareValidity.value=shareExpiresAt.value?'custom':'forever';shareCustom.value=toLocalDateTime(shareExpiresAt.value)
}
watch(shareOpen,open=>{
  if (!open) {clearTimeout(shareExpiryTimer);shareReadFailed.value=false;shareGuard.invalidate(); shareNode.value=null; shareUrl.value=''; shareFileUrl.value=''; shareExists.value=false;shareLegacy.value=false;shareExpiresAt.value=null;shareExpired.value=false;shareError.value=''; shareBusy.value=false}
},{flush:'sync'})
async function openShare(node:DriveNode) {
  if(node.kind!=='file' || !hasNode(node,'shares.manage')) return
  const id=node.id, sequence=shareGuard.begin(id)
  shareNode.value=node; shareReadFailed.value=false;shareUrl.value=''; shareFileUrl.value='';shareExists.value=false;shareLegacy.value=false;shareExpiresAt.value=null;shareExpired.value=false;shareValidity.value='forever';shareCustom.value='';shareError.value=''; shareOpen.value=true; shareBusy.value=true
  try {
    const result=await shareGuard.run(id,()=>shareCurrent(sequence,id) ? readShare<ShareResponse>(api.request,id) : Promise.resolve(null))
    if (shareCurrent(sequence,id)) applyShare(result)
  } catch(e) { if (shareCurrent(sequence,id)) {shareReadFailed.value=true;shareError.value=errorMessage(e)} }
  finally { if (shareCurrent(sequence,id)) shareBusy.value=false }
}
async function submitShare() {
  const id=shareNode.value?.id;if(!id||shareBusy.value||shareReadFailed.value||(!shareExists.value && !shareCanCreate.value))return
  let body
  try {body=sharePayload(shareValidity.value,shareCustom.value)} catch(e) {shareError.value=errorMessage(e);return}
  const exists=shareExists.value, sequence=shareGuard.begin(id);shareBusy.value=true;shareError.value=''
  try {
    const result=await shareGuard.run(id,async()=>{
      if(!shareCurrent(sequence,id))return null
      const saved=await saveShare<ShareResponse>(api.request,id,exists,body)
      if(!shareCurrent(sequence,id))return null
      return saved && ('share' in saved || 'url' in saved) ? saved : await readShare<ShareResponse>(api.request,id)
    })
    if(shareCurrent(sequence,id)) {applyShare(result);message.value=exists?'有效期已更新':'分享已创建'}
  }catch(e){if(shareCurrent(sequence,id)){shareReadFailed.value=true;shareError.value=`操作结果待确认：${errorMessage(e)}，请重新读取分享。`}}
  finally{if(shareCurrent(sequence,id))shareBusy.value=false}
}
async function copyLink(value:string) {
  const id=shareNode.value?.id, sequence=shareGuard.token
  if (!id || !value) return
  try { await navigator.clipboard.writeText(new URL(value,window.location.origin).href); if (shareCurrent(sequence,id)) message.value='链接已复制' }
  catch { if (shareCurrent(sequence,id)) shareError.value='复制失败，请手动选中链接复制' }
}
async function revokeShare() {
  const id=shareNode.value?.id
  if (!id || shareBusy.value || !window.confirm('确定撤销此文件的分享？')) return
  const sequence=shareGuard.begin(id); shareBusy.value=true; shareError.value=''
  try {
    await shareGuard.run(id,()=>shareCurrent(sequence,id) ? revokeShareRequest(api.request,id) : Promise.resolve(null))
    if (shareCurrent(sequence,id)) {applyShare(null); message.value='分享已撤销'}
  } catch(e) { if (shareCurrent(sequence,id)) {shareReadFailed.value=true;shareError.value=`撤销结果待确认：${errorMessage(e)}，请重新读取分享。`} }
  finally { if (shareCurrent(sequence,id)) shareBusy.value=false }
}
async function loadOwners() {
  if(!can('users.list') || !canChooseScope.value){users.value=[];return}
  try {users.value=await listAll<User>(api.request,'/api/admin/users')}
  catch(e) {
    try{users.value=(await api.request<{items:User[]}>('/api/users')).items}catch{users.value=[];error.value=errorMessage(e)}
  }
}
function adminChanged(){void loadOwners();void loadUsage()}

async function changePassword() {
  if (busy.value) return
  if (newPassword.value.length < 8) { passwordError.value='新密码至少需要 8 个字符'; return }
  if (newPassword.value !== confirmPassword.value) { passwordError.value='两次输入的新密码不一致'; return }
  busy.value=true; passwordError.value=''
  try { await api.request('/api/auth/password',{method:'PUT',body:{oldPassword:oldPassword.value,newPassword:newPassword.value}}); passwordOpen.value=false; oldPassword.value=''; newPassword.value=''; confirmPassword.value=''; message.value='密码已修改' }
  catch(e) { passwordError.value=errorMessage(e) }
  finally { busy.value=false }
}
async function logout() {
  if (uploader.value?.active.length) {
    if (!window.confirm('还有上传任务未完成，退出将取消这些任务。确定退出？')) return
    if (!await uploader.value.cancelAll()) { error.value='仍有上传任务正在处理或取消失败，请稍后重试'; return }
  }
  emit('logout')
}
onMounted(() => {
  refresh()
  void loadOwners()
})
onBeforeUnmount(() => { clearTimeout(searchTimer);clearTimeout(shareExpiryTimer); loadSequence++; usageSequence++; shareGuard.invalidate() })
</script>

<template>
  <div class="drive-shell">
    <aside class="sidebar">
      <div class="sidebar-brand"><div class="brand-mark"><Icon name="cloud" :size="23" /></div><div><strong>R2 Drive</strong><span>PRIVATE CLOUD</span></div></div>
      <div class="sidebar-caption">我的空间</div>
      <nav class="side-nav" aria-label="文件分类"><button v-for="entry in sections" :key="entry.id" :class="['nav-item',{active:section===entry.id}]" :aria-current="section===entry.id ? 'page' : undefined" @click="switchSection(entry.id)"><Icon :name="entry.icon" />{{ entry.label }}<span v-if="countFor(entry.id)" class="drive-chat-count" :aria-label="countFor(entry.id)+' 个待查看'">{{ countFor(entry.id) }}</span></button></nav>
      <div class="sidebar-bottom"><div class="usage-card"><div class="usage-title"><Icon name="cloud" :size="16" />空间用量</div><p v-if="usageLoading && !usage" class="usage-note">正在获取用量…</p><template v-else-if="usage"><div class="usage-row"><span>全部文件 <small>{{ usage.activeFiles }} 个</small></span><strong>{{ formatBytes(usage.activeBytes) }}</strong></div><div class="usage-row"><span>回收站 <small>{{ usage.trashFiles }} 个</small></span><strong>{{ formatBytes(usage.trashBytes) }}</strong></div><div class="usage-row"><span>已删除文件 <small v-if="usage.archivedFiles != null">{{ usage.archivedFiles }} 个</small></span><strong>{{ usage.archivedBytes == null ? '暂不可用' : formatBytes(usage.archivedBytes) }}</strong></div><p class="usage-note">仅统计原文件，不含缩略图等保留对象。文件保留在 R2，不会释放空间。</p></template><p v-else class="usage-note">{{ usageError || '暂无用量数据' }} <button class="small-link" @click="loadUsage">重试</button></p></div>
        <div class="account"><span class="avatar">{{ user.username.slice(0,1).toUpperCase() }}</span><span class="account-name"><strong>{{ user.username }}</strong><small>{{ user.roles?.map(role=>role.name).join('、') || '个人账号' }}</small></span><button class="icon-button" aria-label="修改密码" title="修改密码" @click="passwordOpen=true; passwordError='' "><Icon name="lock" /></button><button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><Icon name="logout" /></button></div>
      </div>
    </aside>
    <main class="drive-main">
      <header class="topbar"><div class="mobile-brand"><div class="brand-mark"><Icon name="cloud" :size="19" /></div><strong>R2 Drive</strong></div><div class="top-heading"><span>你的云端空间</span><strong>{{ heading }}</strong></div><div class="top-actions"><label v-if="(canChooseScope || isTrash) && !isAdminSection && !isShared && !isChat" class="owner-select"><span>查看范围</span><select v-model="scopeChoice" aria-label="查看用户范围" @change="changeOwner"><option value="mine">我的文件</option><option v-if="isTrash" value="shared">共享给我</option><option v-if="canChooseScope" value="all">所有用户</option><template v-if="canChooseScope"><option v-for="person in users.filter(u=>u.id!==user.id)" :key="person.id" :value="person.id">{{ ownerLabel(person) }}</option></template></select></label><div class="mobile-account"><button class="icon-button" aria-label="修改密码" title="修改密码" @click="passwordOpen=true; passwordError=''"><Icon name="lock" /></button><button class="icon-button" aria-label="退出登录" title="退出登录" @click="logout"><Icon name="logout" /></button></div><span class="desktop-user">{{ user.username }}</span></div></header>
      <nav class="mobile-nav" aria-label="文件分类"><button v-for="entry in sections" :key="entry.id" :class="['mobile-nav-item',{active:section===entry.id}]" @click="switchSection(entry.id)"><Icon :name="entry.icon" :size="16" />{{ entry.label }}<span v-if="countFor(entry.id)" class="drive-chat-count" :aria-label="countFor(entry.id)+' 个待查看'">{{ countFor(entry.id) }}</span></button></nav>
      <div v-if="(isTrash || section==='archived') && sections.some(entry=>entry.id==='archived') && sections.some(entry=>entry.id==='trash')"
        class="workspace retention-switch" role="group" aria-label="回收站状态">
        <button class="button secondary small" :aria-pressed="isTrash" @click="switchSection('trash')">最近删除</button>
        <button class="button secondary small" :aria-pressed="section==='archived'" @click="switchSection('archived')">已归档</button>
      </div>
      <AdminPanel v-if="isAdminSection" :view="section as AdminSection" :user="user" :users="users" @changed="adminChanged" />
      <ChatPanel v-if="isChat" :key="user.id" :user-id="user.id" :section="section==='contacts'?'contacts':'messages'" :device="device" @navigate="switchSection($event==='contacts'?'contacts':'chat')" />
      <div v-show="!isAdminSection && !isChat" class="workspace">
        <div class="mobile-usage"><template v-if="usage">原文件：全部文件 {{ formatBytes(usage.activeBytes) }} · 回收站 {{ formatBytes(usage.trashBytes) }} · 已删除 {{ usage.archivedBytes == null ? '暂不可用' : formatBytes(usage.archivedBytes) }}</template><button v-else class="small-link" @click="loadUsage">{{ usageLoading ? '正在获取用量…' : '用量获取失败，重试' }}</button></div>
        <div class="page-heading"><div><p class="eyebrow">{{ isTrash ? '最近移除' : 'YOUR FILES' }}</p><h1>{{ heading }}</h1><p class="muted">{{ isTrash ? '有预览权限的文件可直接打开；预览不会恢复文件。原文件保留在 R2。' : '让每一份珍贵的记录，都有自己的位置。' }}</p></div><div class="primary-actions"><button class="button secondary" :disabled="!inLocation('files.mkdir')" title="新建文件夹" @click="folderName=''; error=''; createOpen=true"><Icon name="plus" />新建文件夹</button><Uploader ref="uploader" :parent-id="parentId" :disabled="!inLocation('files.upload')" @changed="refresh" /></div></div>
        <div v-if="!isAdminSection" class="browse-bar">
          <nav class="breadcrumbs" aria-label="当前位置">
            <button :aria-label="isTrash ? '返回最近删除根目录' : undefined" :aria-current="!parentId ? 'location' : undefined" @click="navigate(null)">{{ isTrash ? '最近删除' : isShared ? '共享给我' : '全部文件' }}</button>
            <template v-for="crumb in crumbs" :key="crumb.id"><Icon name="chevron" :size="14"/><button :aria-current="crumb.id===parentId ? 'location' : undefined" @click="navigate(crumb.id)">{{ crumb.name }}</button></template>
          </nav>
          <label class="search-box"><Icon name="search" :size="17"/><input v-model="searchDraft" type="search" maxlength="255" :placeholder="searchLabel" :aria-label="searchLabel" /></label>
        </div>
        <div class="list-heading"><div><strong>{{ isTrash ? '已删除项目' : '文件列表' }}</strong><span>{{ total }} 项</span></div><div class="list-controls"><label v-if="selectableItems.length" class="select-all"><input type="checkbox" :checked="isAllSelected" :disabled="loading" @change="toggleAll" />全选本页</label><div class="view-switch" aria-label="视图切换"><button :class="{active:viewMode==='grid'}" aria-label="网格视图" :aria-pressed="viewMode==='grid'" @click="viewMode='grid'"><Icon name="grid" :size="17"/></button><button :class="{active:viewMode==='list'}" aria-label="列表视图" :aria-pressed="viewMode==='list'" @click="viewMode='list'"><Icon name="list" :size="17"/></button></div></div></div>
        <div v-if="selected.length" class="selection-bar"><span>已选择 <strong>{{ selected.length }}</strong> 项</span><div><template v-if="isTrash"><button class="button subtle" :disabled="busy || loading || !selectedRestorable || !allowedBatch('restore')" :title="!selectedRestorable ? '历史删除可能已部分执行，请联系管理员核查' : '恢复选中项目'" @click="perform('restore')"><Icon name="restore" :size="16"/>恢复</button><button class="button danger" :disabled="busy || loading || !selectedRestorable || !allowedBatch('permanent')" @click="perform('permanent')"><Icon name="trash" :size="16"/>移出回收站</button></template><button v-else class="button danger" :disabled="busy || loading || !allowedBatch('trash')" @click="perform('trash')"><Icon name="trash" :size="16"/>移入回收站</button><button class="icon-button" aria-label="取消选择" @click="selected=[]"><Icon name="close" /></button></div></div>
        <p v-if="isTrash && selected.length && !selectedRestorable" class="purge-help" role="status">选中项已变化或包含“历史删除待核查”的文件，可能已部分删除；请联系管理员核查。</p><p v-if="message" class="status-message" role="status">{{ message }}</p><p v-if="(error || listError) && !createOpen && !renameOpen" class="form-error page-error" role="alert">{{ error || listError }}</p>
        <div v-if="loading" class="empty"><span class="spinner"></span><p>正在加载文件…</p></div>
        <div v-else-if="!items.length" class="empty"><div class="empty-icon"><Icon :name="isTrash ? 'trash' : 'folder'" :size="29" /></div><h2>{{ search ? '没有找到相关文件' : inDeletedFolder ? '文件夹里没有项目' : isTrash ? '回收站是空的' : '这里还没有文件' }}</h2><p>{{ search ? '换个关键词试试。' : inDeletedFolder ? '此处只显示同一删除批次的可见文件。' : isTrash ? '移入回收站的文件会出现在这里。' : isShared ? '你有权访问的其他用户文件会出现在这里。' : '当前目录暂无可见项目。' }}</p></div>
        <div v-else :class="['file-grid',{'list-view':viewMode==='list'}]"><article v-for="node in items" :key="node.id" :class="['file-card',{selected:selected.includes(node.id)}]"><div class="card-check"><label v-if="selectable(node)"><input type="checkbox" :checked="selected.includes(node.id)" :aria-label="`选择 ${node.name}`" @change="toggle(node.id)" /></label><span v-if="scope!=='mine'" class="owner-badge">{{ node.ownerName }}</span></div><button class="file-open" :disabled="!canOpen(node)" :aria-label="itemOpenLabel(node)" @click="openItem(node)"><div :class="['file-art',node.kind==='folder' ? 'folder-art' : 'media-art']"><img v-if="thumbUrls[node.id]" :key="`${thumbSequence}-${thumbUrls[node.id]}`" :src="thumbUrls[node.id]" :data-thumbnail-sequence="thumbSequence" alt="" loading="lazy" @error="retryThumbnail(node,previewMode,$event)" /><Icon v-else :name="node.kind==='folder' ? 'folder' : node.mimeType?.startsWith('video/') ? 'video' : 'image'" :size="node.kind==='folder' ? 40 : 32" /><span v-if="node.mimeType?.startsWith('video/')" class="video-badge"><Icon name="play" :size="12"/></span></div><span class="file-name" :title="node.name">{{ node.name }}</span><span v-if="isTrash && node.purgePending" class="purge-badge" title="历史删除可能已部分执行，请联系管理员核查">历史删除待核查</span></button><div class="file-meta"><span>{{ node.kind==='folder' ? '文件夹' : formatBytes(node.sizeBytes) }}</span><time class="file-date" :title="formatDate(isTrash ? node.deletedAt : node.createdAt)"><span class="date-full">{{ formatDate(isTrash ? node.deletedAt : node.createdAt) }}</span><span class="date-short">{{ formatDate(isTrash ? node.deletedAt : node.createdAt).split(' ')[0] }}</span></time></div><details v-if="menuAvailable(node)" class="card-menu"><summary :aria-label="`${node.name} 的操作`"><span>•••</span></summary><div class="menu-panel"><template v-if="!isTrash"><button v-if="hasNode(node,'files.rename')" @click="openRename(node)"><Icon name="edit" :size="15" />重命名</button><button v-if="hasNode(node,'files.move')" @click="openMove(node)"><Icon name="move" :size="15" />移动</button><button v-if="can('permissions.manage')" @click="openAcl(node)"><Icon name="shield" :size="15" />访问权限</button><button v-if="node.kind==='file' && hasNode(node,'files.download')" @click="downloadItem(node)"><Icon name="down" :size="15" />下载原文件</button><button v-if="node.kind==='file' && hasNode(node,'shares.manage')" @click="openShare(node)"><Icon name="share" :size="15" />分享</button><button v-if="canSendToFriend(node)" @click="chatShareNode=node; ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"><Icon name="chat" :size="15" />发给好友</button><button v-if="hasNode(node,'files.trash')" @click="perform('trash',[node.id])"><Icon name="trash" :size="15" />移入回收站</button></template><template v-else><button v-if="hasNode(node,'trash.restore')" :disabled="node.purgePending" :title="node.purgePending ? '历史删除可能已部分执行，请联系管理员核查' : '恢复'" @click="perform('restore',[node.id])"><Icon name="restore" :size="15" />恢复</button><button v-if="hasNode(node,'trash.archive')" :disabled="node.purgePending" :title="node.purgePending ? '历史删除可能已部分执行，请联系管理员核查' : '移出回收站'" @click="perform('permanent',[node.id])"><Icon name="trash" :size="15" />移出回收站</button></template></div></details></article></div>
        <div class="pagination"><span>每页 50 项 · 共 {{ total }} 项</span><div><button class="button secondary small" :disabled="page<=1 || loading" @click="setPage(page-1)">上一页</button><span>{{ page }} / {{ pages }}</span><button class="button secondary small" :disabled="page>=pages || loading" @click="setPage(page+1)">下一页</button></div></div>
      </div>
    </main>
    <Modal v-model="createOpen" title="新建文件夹"><form class="form-stack" @submit.prevent="createFolder"><label>文件夹名称<input v-model="folderName" maxlength="255" required placeholder="输入文件夹名称" /></label><p v-if="error" class="form-error" role="alert">{{ error }}</p><div class="modal-actions"><button type="button" class="button secondary" @click="createOpen=false">取消</button><button class="button primary" :disabled="busy">{{ busy ? '创建中…' : '创建文件夹' }}</button></div></form></Modal>
    <Modal v-model="renameOpen" title="重命名"><form class="form-stack" @submit.prevent="rename"><label>名称<input v-model="renameName" maxlength="255" required /></label><p v-if="error" class="form-error" role="alert">{{ error }}</p><div class="modal-actions"><button type="button" class="button secondary" @click="renameOpen=false">取消</button><button class="button primary" :disabled="busy">保存</button></div></form></Modal>
    <NodeAccessDialog v-if="can('permissions.manage')" v-model="aclOpen" :node="aclTarget" @changed="message='访问权限已更新'; refresh()" />
    <MoveDialog v-model="moveOpen" :node="moveTarget" :user="user" :scope="scope" @moved="message='文件已移动'; refresh()" />
    <FilePreviewDialog v-model="previewNode" :items="items" :mode="previewMode" />
    <ChatSendFile v-if="chatShareNode" :key="chatShareNode.id" :node="chatShareNode" @close="chatShareNode=null" @sent="chatShareSent" />
    <Modal v-model="shareOpen" title="分享文件"><p class="modal-description">{{ shareNode?.name }} · 分享链接和直链遵循相同有效期，撤销后失效。</p><p v-if="shareBusy" class="muted">正在处理分享…</p><template v-else-if="shareReadFailed"><p class="form-error" role="alert">{{ shareError }}</p><div class="modal-actions"><button v-if="shareNode" class="button secondary" @click="openShare(shareNode)">重新读取分享</button></div></template><template v-else><p v-if="!shareExists && !shareError" class="muted share-state">尚未创建分享</p><template v-if="shareExists"><p v-if="shareLegacy" class="share-state"><span class="status-pill">历史分享</span></p><p class="share-state" :class="{'form-error':shareExpired}">{{ shareExpired ? '分享已过期，可修改有效期或撤销后重新创建。' : shareExpiresAt ? `有效期至 ${formatDate(shareExpiresAt)}` : '永久有效，直至撤销；文件在回收站时暂不可访问。' }}</p><label class="share-label">分享链接<input :value="shareUrl" readonly @focus="($event.target as HTMLInputElement).select()" /></label></template><p v-if="!shareExists && !shareCanCreate" class="muted share-state">创建分享需要预览或下载权限。</p><form v-if="shareExists || shareCanCreate" class="form-stack share-form" @submit.prevent="submitShare"><label>有效期<select v-model="shareValidity"><option value="forever">永久</option><option value="1h">1 小时</option><option value="1d">1 天</option><option value="7d">7 天</option><option value="30d">30 天</option><option value="custom">自定义</option></select></label><label v-if="shareValidity==='custom'">到期时间<input v-model="shareCustom" type="datetime-local" required /></label><p v-if="shareError" class="form-error" role="alert">{{ shareError }}</p><div class="modal-actions"><button v-if="shareExists" type="button" class="button secondary" @click="revokeShare">撤销分享</button><button v-if="shareExists && shareFileUrl" type="button" class="button secondary" @click="copyLink(shareFileUrl)">复制直链</button><button v-if="shareExists" type="button" class="button secondary" @click="copyLink(shareUrl)">复制分享链接</button><button class="button primary">{{ shareExists ? '保存有效期' : '创建分享' }}</button></div></form></template></Modal>
    <Modal v-model="passwordOpen" title="修改密码"><form class="form-stack" @submit.prevent="changePassword"><label>当前密码<input v-model="oldPassword" type="password" autocomplete="current-password" required /></label><label>新密码<input v-model="newPassword" type="password" autocomplete="new-password" minlength="8" required placeholder="至少 8 个字符" /></label><label>确认新密码<input v-model="confirmPassword" type="password" autocomplete="new-password" minlength="8" required /></label><p v-if="passwordError" class="form-error" role="alert">{{ passwordError }}</p><div class="modal-actions"><button type="button" class="button secondary" @click="passwordOpen=false">取消</button><button class="button primary" :disabled="busy">保存密码</button></div></form></Modal>
  </div>
</template>

<style scoped>
.drive-chat-count {display:inline-grid;place-items:center;min-width:1.5em;padding:0 .35em;border-radius:1em;background:#b42336;color:white;font:600 11px/1.5 system-ui;font-variant-numeric:tabular-nums;}
</style>
