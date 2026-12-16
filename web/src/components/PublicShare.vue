<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, ApiError } from '../api'
import { SignedLinkRefresher } from '../signed-links'
import type { PublicShare } from '../types'
import { errorMessage, formatBytes, formatDate } from '../utils'
import Icon from './Icon.vue'
import MediaPreview from './MediaPreview.vue'
const props = defineProps<{token:string}>()
const data = ref<PublicShare|null>(null), error = ref(''), warning = ref(''), loading = ref(true), previewFailed = ref(false)
let mediaRetried=false, pageVersion=0, mounted=false
const links=new SignedLinkRefresher<PublicShare>({
  load:token=>api.request<PublicShare>(`/api/public/shares/${encodeURIComponent(token)}`),
  onUpdate:value=>{data.value=value; loading.value=false; error.value=''; warning.value=''},
  onError:(reason,valid)=>{
    loading.value=false
    if (reason instanceof ApiError && [401,403,404,410].includes(reason.status)) {
      links.close(); data.value=null; warning.value=''; error.value='分享已失效或已被撤销'
    } else if (!valid) {data.value=null; warning.value=''; error.value=errorMessage(reason)}
    else warning.value='分享预览链接刷新失败，正在自动重试'
  },
})
function load() {
  pageVersion++
  loading.value=true; data.value=null; error.value=''; warning.value=''; previewFailed.value=false; mediaRetried=false
  void links.open(props.token)
}
function onVisible() {if (document.visibilityState==='visible') void links.onVisible()}
async function mediaError() {
  const version=pageVersion, previous=data.value?.viewUrl
  if (!mediaRetried) {
    mediaRetried=true
    const fresh=await links.refresh()
    if (!mounted || version!==pageVersion) return
    if (fresh && fresh.viewUrl!==previous) return
  }
  if (mounted && version===pageVersion && data.value) previewFailed.value=true
}
async function download() {
  // Revalidate the public token, so a just-revoked share is not presented as active.
  const version=pageVersion, fresh=await links.refresh()
  if (fresh?.downloadUrl && mounted && version===pageVersion) window.location.assign(fresh.downloadUrl)
}
onMounted(()=>{mounted=true;document.addEventListener('visibilitychange',onVisible);load()})
onBeforeUnmount(()=>{mounted=false;pageVersion++;links.close();document.removeEventListener('visibilitychange',onVisible)})
watch(()=>props.token,load)
</script>
<template>
  <main class="share-page">
    <header class="share-top"><div class="brand-mark"><Icon name="cloud" :size="22" /></div><strong>R2 Drive</strong><span class="share-tag">文件分享</span></header>
    <section class="public-content" aria-live="polite">
      <div v-if="loading" class="empty"><span class="spinner"></span><p>正在加载分享…</p></div>
      <div v-else-if="error" class="empty"><Icon name="info" :size="30"/><h1>分享暂时不可用</h1><p>{{ error }}</p><button class="button secondary" @click="load">重新加载</button></div>
      <template v-else-if="data">
        <div class="public-heading"><div><p class="eyebrow">收到一个分享文件</p><h1>{{ data.name }}</h1><p class="muted">{{ formatBytes(data.sizeBytes) }} · {{ data.mimeType }}</p></div><a v-if="data.downloadUrl" class="button primary" :href="data.downloadUrl" @click.prevent="download"><Icon name="down" />下载文件</a></div>
        <div class="public-preview">
          <MediaPreview v-if="data.viewUrl && !previewFailed" :key="token" :src="data.viewUrl" :name="data.name" :mime-type="data.mimeType" @error="mediaError" @resume-blocked="warning='点击播放继续观看'" />
          <div v-else class="empty"><Icon name="info"/><p>{{ !data.viewUrl ? '此分享仅开放下载。' : data.downloadUrl ? '预览失败，请下载原文件查看。' : '预览暂不可用。' }}</p></div>
        </div>
        <p v-if="warning" class="preview-notice" role="status">{{ warning }}</p>
        <p class="public-foot">{{ data.shareExpiresAt ? `分享有效期至 ${formatDate(data.shareExpiresAt)}` : data.shareExpiresAt === null ? '分享永久有效' : '分享可能设置有效期' }}；到期或撤销后将停止提供新的访问链接。</p>
      </template>
    </section>
  </main>
</template>
