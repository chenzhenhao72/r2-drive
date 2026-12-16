<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../api'
import { chatMessagesPath, retentionDraft, retentionSeconds, type ChatRoster } from '../chat'
import type { DriveNode } from '../types'
import { errorMessage } from '../utils'
import ChatRetentionFields from './ChatRetentionFields.vue'
import Modal from './Modal.vue'

const props=defineProps<{node:DriveNode}>()
const emit=defineEmits<{close:[];sent:[username:string]}>()
const controller=new AbortController()
const roster=ref<ChatRoster>()
const destination=ref('')
const draft=ref(retentionDraft(undefined))
const loading=ref(false), pending=ref(false), error=ref('')
let attempt:{key:string;id:string}|undefined
async function load() {
  loading.value=true; error.value=''
  try { roster.value=await api.request<ChatRoster>('/api/chat/friends',{signal:controller.signal}) }
  catch(cause) { if (!controller.signal.aborted) error.value=errorMessage(cause) }
  finally { loading.value=false }
}
async function send() {
  const friend=roster.value?.friends.find(friend=>friend.conversationId===destination.value)
  if (!friend || pending.value) return
  const mode=draft.value.mode
  const seconds=mode==='never' ? null : mode==='custom' ? retentionSeconds(draft.value.amount,draft.value.unit) : undefined
  if (mode==='custom' && seconds===undefined) { error.value='请输入 1 秒至 365 天的保留时长'; return }
  const body={nodeId:props.node.id,...(seconds!==undefined ? {burnAfterSeconds:seconds} : {})}
  const key=JSON.stringify([friend.conversationId,body])
  if (attempt?.key!==key) attempt={key,id:crypto.randomUUID()}
  pending.value=true; error.value=''
  try {
    await api.request(chatMessagesPath(friend.conversationId),{method:'POST',body:{...body,clientId:attempt.id},signal:controller.signal})
    if (!controller.signal.aborted) emit('sent',friend.username)
  } catch(cause) { if (!controller.signal.aborted) error.value=errorMessage(cause) }
  finally { pending.value=false }
}
onMounted(load)
onBeforeUnmount(()=>controller.abort())
</script>

<template>
  <Modal :model-value="true" title="发给好友" @update:model-value="emit('close')">
    <p class="muted">{{ node.name }} · 好友在聊天中查看，网盘原件不变，也不会创建公开链接。</p>
    <p v-if="loading" role="status">正在加载好友…</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <button v-if="!loading && !roster" class="button secondary" type="button" @click="load">重新加载</button>
    <p v-else-if="roster && !roster.enabled">好友与聊天暂未启用。</p>
    <p v-else-if="roster && !roster.friends.length">暂无好友。先在「好友与聊天」中发送好友申请。</p>
    <form v-else-if="roster" class="form-stack" @submit.prevent="send">
      <label>选择好友
        <select v-model="destination" required :disabled="pending">
          <option value="" disabled>请选择一位好友</option>
          <option v-for="friend in roster.friends" :key="friend.id" :value="friend.conversationId">{{ friend.username }}</option>
        </select>
      </label>
      <ChatRetentionFields v-model="draft" allow-default />
      <div class="modal-actions"><button class="button primary" :disabled="!destination || pending">{{ pending ? '正在发送…' : '发送到聊天' }}</button></div>
    </form>
  </Modal>
</template>
