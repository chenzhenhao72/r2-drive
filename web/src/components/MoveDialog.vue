<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, buildFilesQuery } from '../api'
import { hasNode } from '../access-control'
import type { Breadcrumb, DriveNode, FilePage, Scope, User } from '../types'
import { errorMessage } from '../utils'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
const props = defineProps<{modelValue:boolean; node:DriveNode|null; user:User; scope:Scope}>()
const emit = defineEmits<{ 'update:modelValue':[boolean]; moved:[] }>()
const parent = ref<string|null>(null), page = ref(1), total = ref(0), folders = ref<DriveNode[]>([]), crumbs = ref<Breadcrumb[]>([])
const loading = ref(false), busy = ref(false), error = ref(''), destinationActions=ref<string[]>([])
let sequence = 0
const scope=computed<Scope>(()=>props.node?.ownerId===props.user.id ? 'mine' : props.scope==='all' ? 'all' : 'shared')
const canMove=computed(()=>hasNode(props.node,'files.move') && !loading.value && destinationActions.value.includes('files.move') &&
  (parent.value!==null || scope.value!=='shared') && !crumbs.value.some(crumb=>crumb.id===props.node?.id))
const pages = computed(() => Math.max(1, Math.ceil(total.value / 50)))
async function load() {
  if (!props.node) return
  const current=++sequence; loading.value=true; error.value=''; destinationActions.value=[]
  try {
    const query=buildFilesQuery({page:page.value,parentId:parent.value,q:'',type:'all',scope:scope.value,ownerId:scope.value==='mine'?'':props.node.ownerId})
    const result=await api.request<FilePage>(`/api/files?${query}`)
    if (current!==sequence) return
    folders.value=result.items.filter(item=>item.kind === 'folder' && item.ownerId===props.node?.ownerId && hasNode(item,'files.list') && item.id !== props.node?.id); total.value=result.total; crumbs.value=result.breadcrumbs; destinationActions.value=result.allowedActions || []
  } catch(e) { if (current===sequence) { error.value=errorMessage(e); folders.value=[]; crumbs.value=[]; total.value=0 } }
  finally { if (current===sequence) loading.value=false }
}
function navigate(id:string|null) { parent.value=id; page.value=1; void load() }
function changePage(delta:number) { page.value += delta; void load() }
async function move() {
  if (!props.node || busy.value || !canMove.value) return
  busy.value=true; error.value=''
  try { await api.request(`/api/files/${encodeURIComponent(props.node.id)}`, {method:'PATCH',body:{parentId:parent.value}}); emit('moved'); emit('update:modelValue',false) }
  catch(e) { error.value=errorMessage(e) }
  finally { busy.value=false }
}
watch(()=>props.modelValue, open=>{ if (open) { parent.value=null; page.value=1; void load() } else sequence++ })
</script>
<template>
  <Modal :model-value="modelValue" title="移动到" @update:model-value="emit('update:modelValue',$event)">
    <p class="modal-description">选择「{{ node?.name }}」在 {{ node?.ownerName }} 的空间中的目标文件夹。</p>
    <div class="move-crumbs"><button @click="navigate(null)">{{ scope==='shared' ? '共享位置' : '根目录' }}</button><template v-for="crumb in crumbs" :key="crumb.id"><Icon name="chevron" :size="14"/><button @click="navigate(crumb.id)">{{ crumb.name }}</button></template></div>
    <div class="move-folders" aria-live="polite"><p v-if="loading" class="muted">正在加载文件夹…</p><p v-else-if="!folders.length" class="muted">此页没有可进入的文件夹。</p><button v-for="folder in loading ? [] : folders" :key="folder.id" class="move-folder" @click="navigate(folder.id)"><Icon name="folder"/> <span>{{ folder.name }}</span><Icon name="chevron" :size="15"/></button></div>
    <div v-if="pages > 1" class="move-pages"><button class="small-link" :disabled="page<=1 || loading" @click="changePage(-1)">上一页</button><span>{{ page }} / {{ pages }}</span><button class="small-link" :disabled="page>=pages || loading" @click="changePage(1)">下一页</button></div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p><div class="modal-actions"><button class="button secondary" @click="emit('update:modelValue',false)">取消</button><button class="button primary" :disabled="busy || !canMove" @click="move">{{ busy ? '正在移动…' : '移动到此处' }}</button></div>
  </Modal>
</template>
