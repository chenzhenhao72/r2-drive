<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowReactive, shallowRef, watch } from 'vue'
import { api } from '../api'
import { MultipartUpload, putBlob } from '../upload'
import { UploadQueue } from '../upload-queue'
import { uploadThumbnail } from '../thumbnail'
import { formatBytes } from '../utils'
import Icon from './Icon.vue'
const props = defineProps<{parentId:string|null; disabled:boolean}>()
const emit = defineEmits<{changed:[]}>()
const input = ref<HTMLInputElement|null>(null), expanded = ref(true)
const uploads = shallowRef<MultipartUpload[]>([])
// Coarse pointers also cover phones in landscape, where viewport width can exceed 767px.
const concurrency = window.matchMedia('(max-width: 767px), (pointer: coarse)').matches ? 1 : 2
const queue = shallowReactive(new UploadQueue<MultipartUpload>(concurrency, task => { if (task.state === 'completed') emit('changed') }))
const active = computed(() => uploads.value.filter(u => ['queued','uploading','paused','failed','completing','cancelling'].includes(u.state)))
const copiedTask = ref('')
async function copyTask(id: string) {
  try { await navigator.clipboard.writeText(id); copiedTask.value=id } catch { copiedTask.value='' }
}
const labels: Record<string,string> = {queued:'等待上传',uploading:'上传中',paused:'已暂停',failed:'上传失败',completing:'正在完成',completed:'已完成',cancelling:'正在取消',cancelled:'已取消'}
function open() { if (!props.disabled) input.value?.click() }
function onFiles(event: Event) {
  const field = event.target as HTMLInputElement
  if (props.disabled) { field.value=''; return }
  for (const file of Array.from(field.files || [])) {
    const task = shallowReactive(new MultipartUpload({file,parentId:props.parentId,request:api.request,put:putBlob,thumbnail:(node,source)=>uploadThumbnail(node,source,api.request,putBlob)})) as MultipartUpload
    uploads.value = [...uploads.value, task]; expanded.value = true; queue.enqueue(task)
  }
  field.value = ''
}
function removeFinished() { uploads.value = uploads.value.filter(u => !['completed','cancelled'].includes(u.state)) }
watch(() => active.value.length, (count, previous) => { if (count === 0 && previous > 0 && uploads.value.length) expanded.value=false })
function beforeUnload(event: BeforeUnloadEvent) { if (active.value.length) { event.preventDefault(); event.returnValue = '' } }
async function cancelAll(): Promise<boolean> {
  await queue.cancelAll(active.value)
  return active.value.length === 0
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload))
defineExpose({open, active, cancelAll})
</script>
<template>
  <button type="button" class="button primary" :disabled="disabled" :title="disabled ? '当前位置未开放上传' : '上传图片或视频'" @click="open"><Icon name="upload" />上传文件</button>
  <input ref="input" class="visually-hidden" :disabled="disabled" type="file" accept="image/*,video/*,.jpg,.jpeg,.png,.gif,.webp,.avif,.heic,.heif,.bmp,.tif,.tiff,.mp4,.m4v,.mov,.webm,.mkv,.mpeg,.mpg,.3gp,.avi" multiple aria-label="选择图片或视频" @change="onFiles" />
  <section v-if="uploads.length" :class="['upload-panel',{collapsed:!expanded}]" aria-label="上传任务">
    <div class="upload-panel-head"><button class="upload-title" @click="expanded = !expanded" :aria-expanded="expanded"><Icon name="upload" />上传任务 <span>{{ active.length ? `${active.length} 项未完成 · 同时 ${concurrency} 项` : '任务已结束' }}</span><span class="upload-chevron">{{ expanded ? '−' : '+' }}</span></button><button v-if="expanded" class="small-link" @click="removeFinished">清除已完成</button></div>
    <div v-if="expanded" class="upload-items">
      <div v-for="(task,index) in uploads" :key="index" class="upload-item">
        <div class="upload-line"><span class="truncate" :title="task.file.name">{{ task.file.name }}</span><span>{{ task.progress }}%</span></div>
        <progress :value="task.progress" max="100" :aria-label="`${task.file.name} 上传进度`"></progress>
        <div class="upload-meta"><span>{{ queue.isWaiting(task) && task.state !== 'queued' ? '等待继续' : task.detail || labels[task.state] }} · {{ formatBytes(task.file.size) }}</span><span class="upload-controls">
          <button v-if="task.state === 'uploading' || task.state === 'queued' || queue.isWaiting(task)" type="button" @click="queue.pause(task)" :aria-label="`暂停 ${task.file.name}`">{{ queue.isWaiting(task) && task.state !== 'queued' ? '取消等待' : '暂停' }}</button>
          <button v-else-if="task.state === 'paused' || task.state === 'failed'" type="button" @click="queue.resume(task)" :aria-label="`${task.state === 'failed' ? '重试' : '继续'} ${task.file.name}`">{{ task.state === 'failed' ? '重试' : '继续' }}</button>
          <button v-if="!['completed','cancelled','completing','cancelling'].includes(task.state)" type="button" @click="queue.cancel(task)" :aria-label="`取消 ${task.file.name}`">取消</button>
        </span></div>
        <p v-if="task.error" class="upload-error" role="alert">{{ task.error }}</p>
        <p v-if="task.error && task.taskId" class="upload-task-id">任务号 <code>{{ task.taskId }}</code> <button type="button" class="small-link" @click="copyTask(task.taskId)">{{ copiedTask === task.taskId ? '已复制' : '复制' }}</button></p><p v-if="task.thumbnailWarning" class="upload-error">{{ task.thumbnailWarning }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.upload-task-id { margin: .4rem 0 0; font-size: .75rem; overflow-wrap: anywhere; }
.upload-task-id code { user-select: all; }
.upload-task-id button { margin-inline-start: .5rem; min-height: 28px; }
</style>
