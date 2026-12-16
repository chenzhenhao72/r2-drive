<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { api, buildFilesQuery } from '../api'
import { errorMessage, formatBytes } from '../utils'
import type { DriveNode, FilePage } from '../types'
import { hasNode } from '../access-control'
import { canOpenNode, itemOpenLabel } from '../file-preview'
import ChatPickerCover from './ChatPickerCover.vue'
import FilePreviewDialog from './FilePreviewDialog.vue'
import Icon from './Icon.vue'

const props = defineProps<{userId:string; disabled:boolean}>()
const emit = defineEmits<{send:[DriveNode]}>()
const response = shallowRef<FilePage>()
const parentId = ref<string | null>(null), page = ref(1), q = ref(''), search = ref('')
const selected = shallowRef<DriveNode>()
const preview = shallowRef<DriveNode | null>(null)
const canSelect = (node:DriveNode) => node.kind==='file' && canOpenNode(node,'active') && hasNode(node,'shares.manage')
const loading = ref(false), error = ref('')
let current: AbortController | undefined
const items = computed(() => (response.value?.items ?? []).filter(node =>
  node.ownerId === props.userId && !node.deletedAt && !node.archivedAt &&
  (node.kind === 'folder' || (/^(image|video)\//.test(node.mimeType ?? '') && node.mimeType !== 'image/svg+xml')),
))
const hasNext = computed(() => !!response.value && page.value * response.value.pageSize < response.value.total)

async function load() {
  current?.abort()
  const controller = new AbortController()
  current = controller
  loading.value = true; error.value = ''; selected.value = undefined; preview.value = null
  try {
    const result = await api.request<FilePage>('/api/files?' + buildFilesQuery({
      page:page.value, parentId:parentId.value, q:search.value, type:'all', scope:'mine', ownerId:'',
    }), {signal:controller.signal})
    if (!controller.signal.aborted) response.value = result
  } catch (e) {
    if (!controller.signal.aborted) { error.value = errorMessage(e); response.value = undefined }
  } finally { if (!controller.signal.aborted) loading.value = false }
}
watch([parentId,page,search,()=>props.userId], load, {immediate:true})
onBeforeUnmount(() => { current?.abort() })
function navigate(id: string | null) { parentId.value = id; page.value = 1; q.value = ''; search.value = '' }
function filter() { page.value = 1; search.value = q.value.trim() }
</script>

<template>
  <div class="chat-picker">
    <p class="muted">点封面预览，点文件名选择，再点「发送附件」发到当前聊天。不会创建公开分享链接。</p>
    <div class="breadcrumbs" aria-label="网盘位置">
      <button type="button" :disabled="disabled" @click="navigate(null)">我的文件</button>
      <template v-for="crumb in response?.breadcrumbs ?? []" :key="crumb.id">
        <Icon name="chevron" :size="14" /><button type="button" :disabled="disabled" @click="navigate(crumb.id)">{{ crumb.name }}</button>
      </template>
    </div>
    <form class="chat-inline" @submit.prevent="filter">
      <label class="search-box"><Icon name="search" :size="17" /><input v-model="q" type="search" maxlength="255" placeholder="搜索当前文件夹" aria-label="搜索我的文件" :disabled="disabled" /></label>
      <button class="button secondary" :disabled="disabled">搜索</button>
    </form>
    <p v-if="loading" class="muted" role="status">正在加载文件…</p>
    <p v-else-if="error" class="form-error" role="alert">{{ error }} <button class="small-link" type="button" :disabled="disabled" @click="load">重试</button></p>
    <p v-else-if="!items.length" class="muted">这里没有可发送的图片或视频。</p>
    <ul v-else class="chat-picker-grid" aria-label="我的网盘文件">
      <li v-for="node in items" :key="node.id" class="picker-card" :class="{'is-selected':selected?.id===node.id}">
        <button type="button" class="picker-open" :aria-label="itemOpenLabel(node)" :disabled="disabled || !canOpenNode(node,'active')"
          @click="node.kind==='folder' ? navigate(node.id) : preview=node">
          <ChatPickerCover :node="node" />
          <span v-if="node.kind==='folder'" class="picker-caption"><strong :title="node.name">{{ node.name }}</strong><small>文件夹</small></span>
        </button>
        <label v-if="node.kind==='file'" class="picker-select">
          <span class="picker-caption"><strong :title="node.name">{{ node.name }}</strong><small>{{ canSelect(node) ? formatBytes(node.sizeBytes) : '无发送权限' }}</small></span>
          <input type="checkbox" :aria-label="`选择 ${node.name}`" :checked="selected?.id===node.id"
            :disabled="disabled || !canSelect(node)" @change="selected=selected?.id===node.id ? undefined : node" />
        </label>
      </li>
    </ul>
    <div class="chat-inline" v-if="page>1 || hasNext">
      <button class="small-link" type="button" :disabled="disabled || loading || page===1" @click="page--">上一页</button>
      <span class="muted">第 {{ page }} 页</span>
      <button class="small-link" type="button" :disabled="disabled || loading || !hasNext" @click="page++">下一页</button>
    </div>
    <FilePreviewDialog v-model="preview" mode="active" :items="items" />
    <div class="modal-actions"><button type="button" class="button primary" :disabled="disabled || loading || !selected" @click="selected && emit('send', selected)">发送附件</button></div>
  </div>
</template>

<style scoped>
.chat-picker { min-width:0; }
.chat-picker-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(120px,100%),1fr)); grid-auto-rows:max-content; align-content:start; gap:8px; max-height:min(44dvh,420px); overflow:auto; overscroll-behavior:contain; margin:0; padding:3px; list-style:none; }
.picker-card { min-width:0; align-self:start; border:1px solid #dce5f0; border-radius:10px; overflow:hidden; background:white; }
.picker-card.is-selected { border-color:var(--blue); box-shadow:0 0 0 1px var(--blue); }
.picker-open,.picker-select { display:block; width:100%; border:0; padding:0; background:transparent; color:inherit; text-align:left; }
.picker-open:focus-visible,.picker-select:focus-within { outline:2px solid var(--blue); outline-offset:-3px; position:relative; z-index:1; }
.picker-select { display:flex; align-items:center; justify-content:space-between; min-height:44px; padding-right:8px; }
.is-selected .picker-select { background:#eef5ff; }
.picker-caption { display:grid; min-width:0; gap:2px; padding:7px 8px; }
.picker-caption strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; }
.picker-caption small { font-size:11px; color:#516780; }
.picker-select input { flex:none; width:17px; height:17px; margin:0; accent-color:var(--blue); }
@media (max-width:480px) { .chat-picker-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>
