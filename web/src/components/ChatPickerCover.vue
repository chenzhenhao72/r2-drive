<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api'
import { canOpenNode, previewPath } from '../file-preview'
import type { DriveNode, PrivatePreview } from '../types'
import Icon from './Icon.vue'

const props = defineProps<{node:DriveNode}>()
const tile = ref<HTMLElement>(), visible = ref(false)
const thumb = ref(''), imageOriginal = ref('')
const video = computed(() => props.node.mimeType?.startsWith('video/'))
let observer: IntersectionObserver | undefined
onMounted(() => {
  if (!tile.value || !('IntersectionObserver' in window)) { visible.value = true; return }
  observer = new IntersectionObserver(([entry]) => { visible.value = entry.isIntersecting })
  observer.observe(tile.value)
})
onBeforeUnmount(() => observer?.disconnect())

// The grid only loads images. Video originals belong to the explicit preview dialog.
watch(() => [props.node, visible.value] as const, async ([node, shown], _, cleanup) => {
  thumb.value = ''; imageOriginal.value = ''
  if (!shown || node.kind !== 'file' || !canOpenNode(node, 'active')) return
  const isVideo = node.mimeType?.startsWith('video/')
  if (isVideo && !node.hasThumbnail) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const links = await api.request<PrivatePreview>(previewPath(node.id, 'active'), {signal:controller.signal})
    if (!controller.signal.aborted) {
      thumb.value = links.thumbnailUrl !== links.viewUrl ? links.thumbnailUrl || '' : ''
      if (!isVideo) imageOriginal.value = links.viewUrl || ''
    }
  } catch { /* Denied, missing or offline: keep the file-type icon. */ }
})
</script>

<template>
  <span ref="tile" class="picker-cover" :class="{'video-cover':video}">
    <img v-if="thumb" key="thumb" :src="thumb" alt="" decoding="async" @error="thumb=''" />
    <img v-else-if="imageOriginal" key="original" :src="imageOriginal" alt="" decoding="async" @error="imageOriginal=''" />
    <span v-else-if="video" class="cover-hint"><Icon name="video" :size="26" />{{ canOpenNode(node,'active') ? '点此预览' : '无预览权限' }}</span>
    <Icon v-else :name="node.kind==='folder'?'folder':'image'" :size="30" />
    <span v-if="video" class="video-mark"><Icon name="play" :size="12" /> 视频</span>
  </span>
</template>

<style scoped>
.picker-cover { display:grid; place-items:center; position:relative; overflow:hidden; aspect-ratio:4/3; background:#edf3fb; color:#6184ae; }
.picker-cover img { display:block; width:100%; height:100%; position:absolute; inset:0; object-fit:cover; pointer-events:none; }
.cover-hint { display:grid; justify-items:center; gap:4px; font-size:12px; color:#46617d; }
.video-cover { background:#e7edf5; }
.video-mark { position:absolute; bottom:5px; left:5px; display:flex; align-items:center; gap:3px; padding:2px 6px; border-radius:8px; background:#1d304ee6; color:white; font-size:10px; }
</style>
