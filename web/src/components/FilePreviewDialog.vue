<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { hasNode } from '../access-control'
import { api, ApiError } from '../api'
import { canOpenNode, previewPath, type PreviewMode } from '../file-preview'
import { SignedLinkRefresher } from '../signed-links'
import type { Access, DriveNode, PrivatePreview } from '../types'
import { errorMessage, formatBytes } from '../utils'
import Icon from './Icon.vue'
import MediaPreview from './MediaPreview.vue'
import Modal from './Modal.vue'

const props=defineProps<{ mode:PreviewMode; items:DriveNode[] }>()
const node=defineModel<DriveNode|null>({required:true})
const access=ref<PrivatePreview | Access | null>(null), loading=ref(false), error=ref(''), notice=ref(''), zoom=ref(1)
let epoch=0, mediaRetried=false
const readOnly=computed(()=>props.mode!=='active')
const images=computed(()=>props.items.filter(item=>item.kind==='file' && item.mimeType?.startsWith('image/') && canOpenNode(item,props.mode)))
const index=computed(()=>images.value.findIndex(item=>item.id===node.value?.id))
function downloadLink(value:PrivatePreview | Access | null | undefined) {
  return !readOnly.value && hasNode(node.value,'files.download') && value && 'downloadUrl' in value ? value.downloadUrl : null
}
const downloadUrl=computed(()=>downloadLink(access.value))
function terminal(reason:unknown) {
  return reason instanceof ApiError && [401,403,404,410].includes(reason.status)
}
const links=new SignedLinkRefresher<PrivatePreview | Access>({
  load:path=>api.request<PrivatePreview | Access>(path),
  onUpdate:value=>{
    access.value=value; loading.value=false; error.value=''; notice.value=''
  },
  onError:(reason,valid)=>{
    loading.value=false
    if (!valid || terminal(reason)) {
      access.value=null; error.value=errorMessage(reason); notice.value=''
      if (terminal(reason)) links.close()
    } else notice.value='预览链接刷新失败，正在自动重试'
  },
})

function start(resetZoom=true) {
  epoch++; mediaRetried=false; access.value=null; error.value=''; notice.value=''; loading.value=false
  if (resetZoom) zoom.value=1
  const item=node.value
  if (item?.kind==='file' && canOpenNode(item,props.mode)) {
    loading.value=true
    void links.open(previewPath(item.id,props.mode))
  } else links.close()
}
watch([node,()=>props.mode],()=>start(),{flush:'sync'})
function step(delta:number) {
  if (index.value<0) return
  const item=images.value[index.value+delta]
  if (item) node.value=item
}
function changeZoom(delta:number) { zoom.value=Math.max(0.5,Math.min(3,Math.round((zoom.value+delta)*100)/100)) }
async function mediaError() {
  const turn=epoch, previous=access.value?.viewUrl
  if (!mediaRetried) {
    mediaRetried=true
    const fresh=await links.refresh()
    if (turn!==epoch || !node.value || error.value || (fresh && fresh.viewUrl!==previous)) return
  }
  if (turn===epoch && node.value) error.value=readOnly.value ? '暂时无法预览：文件可能缺失，或此浏览器不支持该格式' : downloadUrl.value ? '预览失败，请尝试下载原文件' : '预览暂不可用'
}
async function download(event:MouseEvent) {
  if (links.isFresh(60_000)) return
  event.preventDefault()
  const turn=epoch, fresh=await links.refresh()
  if (turn!==epoch || !node.value) return
  const url=downloadLink(fresh)
  if (url) window.location.assign(url)
}
function visible() { if (document.visibilityState==='visible' && node.value) void links.onVisible() }
onMounted(()=>document.addEventListener('visibilitychange',visible))
onBeforeUnmount(()=>{epoch++; links.close(); document.removeEventListener('visibilitychange',visible)})
</script>

<template>
  <Modal :model-value="!!node" :title="node?.name || '文件预览'" wide @update:model-value="open=>{if(!open)node=null}">
    <div class="preview-content">
      <div v-if="loading" class="empty"><span class="spinner"></span><p>正在加载预览…</p></div>
      <div v-else-if="error" class="empty"><p class="form-error" role="alert">{{ error }}</p><button v-if="node" class="button secondary" @click="start(false)">重试</button></div>
      <MediaPreview v-else-if="access?.viewUrl && node" :key="node.id" :src="access.viewUrl" :name="node.name" :mime-type="node.mimeType || ''" :zoom="zoom" :read-only="readOnly" @error="mediaError" @resume-blocked="notice='点击播放继续观看'" />
      <p v-else class="muted">预览链接暂不可用</p>
    </div>
    <p v-if="notice" class="preview-notice" role="status">{{ notice }}</p>
    <div v-if="index>=0" class="preview-tools">
      <div><button class="button secondary small" :disabled="index<=0" @click="step(-1)">上一张</button><span>{{ index + 1 }} / {{ images.length }}</span><button class="button secondary small" :disabled="index>=images.length-1" @click="step(1)">下一张</button></div>
      <div><button class="button secondary small" aria-label="缩小图片" :disabled="zoom<=0.5" @click="changeZoom(-0.25)">−</button><span>{{ Math.round(zoom*100) }}%</span><button class="button secondary small" aria-label="放大图片" :disabled="zoom>=3" @click="changeZoom(0.25)">+</button></div>
    </div>
    <div class="modal-actions">
      <span v-if="node" class="muted preview-size">{{ formatBytes(node.sizeBytes) }}</span>
      <a v-if="downloadUrl" class="button primary" :href="downloadUrl" @click="download"><Icon name="down"/>下载原文件</a>
    </div>
  </Modal>
</template>
