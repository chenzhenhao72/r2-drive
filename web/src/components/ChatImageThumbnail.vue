<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ChatMessage } from '../chat'
import type { createDeviceChat } from '../device-chat'
import Icon from './Icon.vue'

const props=defineProps<{message:ChatMessage;device?:ReturnType<typeof createDeviceChat>;local:string}>()
const frame=ref<HTMLElement>(), visible=ref(false), src=ref(''), failed=ref(false)
let observer:IntersectionObserver|undefined
onMounted(()=>{
  if (!frame.value || !window.IntersectionObserver) {visible.value=true;return}
  observer=new IntersectionObserver(([entry])=>{visible.value=entry.isIntersecting})
  observer.observe(frame.value)
})
onBeforeUnmount(()=>observer?.disconnect())

// No render-time reads of burn media, no remote fallback for a device attachment.
const source=computed(()=>{
  const {message:m}=props
  if (!visible.value || !m.media || m.kind!=='image' || m.burnAfterSeconds!==null) return ''
  if (m.media.deviceDigest) return props.local
  const url=m.media.thumbnailUrl || m.media.url
  return url?.startsWith('/api/chat/') ? url : ''
})
watch([source,()=>props.message.id,()=>props.device],async ([value,id,device],_,onCleanup)=>{
  let active=true, owned=''
  onCleanup(()=>{active=false;if (owned) URL.revokeObjectURL(owned)})
  failed.value=false;src.value=''
  if (!value || !props.message.media?.deviceDigest) {src.value=value;return}
  try {
    const url=await device?.fileUrl(id)
    if (!url?.startsWith('blob:')) return
    if (!active) {URL.revokeObjectURL(url);return}
    owned=url;src.value=url
  } catch { /* The file icon remains usable for status or an intentional preview. */ }
},{immediate:true})
</script>
<template>
  <span ref="frame" class="thumbnail">
    <img v-if="src && !failed" :src="src" alt="" decoding="async" @error="failed=true" />
    <Icon v-else name="image" :size="19" />
  </span>
</template>
<style scoped>
.thumbnail { display:grid; place-items:center; flex:none; width:clamp(56px,16vw,88px); aspect-ratio:1; overflow:hidden; border-radius:8px; background:#edf3ff; color:var(--blue-dark); }
.thumbnail img { width:100%; height:100%; object-fit:cover; }
</style>
