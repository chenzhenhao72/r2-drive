<script setup lang="ts">
import { ref, watch } from 'vue'
const props=defineProps<{src:string; mimeType:string; name:string; zoom?:number; readOnly?:boolean}>()
const emit=defineEmits<{error:[]; resumeBlocked:[]}>()
const video=ref<HTMLVideoElement|null>(null)
let pending:{time:number; playing:boolean; rate:number}|null=null

// A renewed source reloads the element. Capture just before Vue updates its src.
watch(()=>props.src,(src,previous)=>{
  const element=video.value
  if (src!==previous && previous && element && !pending) {
    pending={time:Number.isFinite(element.currentTime)?element.currentTime:0,playing:!element.paused,rate:element.playbackRate}
  }
},{flush:'sync'})
function restoreVideo() {
  const element=video.value, saved=pending
  if (!element || !saved) return
  // Ignore a metadata event queued by the previous source.
  if (element.currentSrc !== new URL(props.src,window.location.href).href) return
  pending=null
  const end=Number.isFinite(element.duration) ? Math.max(0,element.duration-0.01) : saved.time
  try { element.currentTime=Math.min(saved.time,end); element.playbackRate=saved.rate } catch { /* Browser may not expose seekability yet. */ }
  if (saved.playing) void element.play().catch(()=>emit('resumeBlocked'))
  else element.pause()
}
</script>
<template>
  <div v-if="mimeType.startsWith('image/')" class="image-viewport"><img :src="src" :alt="name" :style="zoom === undefined ? undefined : {width:`${zoom*100}%`}" @error="emit('error')" /></div>
  <video v-else-if="mimeType.startsWith('video/')" ref="video" :src="src" controls playsinline :controlslist="readOnly ? 'nodownload' : undefined" :aria-label="name" @loadedmetadata="restoreVideo" @error="emit('error')"></video>
  <p v-else class="muted">{{ readOnly ? '此文件暂不支持在线预览。' : '此文件暂不支持在线预览，请下载查看。' }}</p>
</template>
