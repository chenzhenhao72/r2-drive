<script setup lang="ts">
import { ref, watch } from 'vue'
import { api } from '../api'
import { errorMessage } from '../utils'

interface Match { id: string; username: string; status: 'none' | 'incoming' | 'outgoing' | 'accepted' }
const emit = defineEmits<{ request: [id: string] }>()
const query = ref(''), results = ref<Match[]>([]), error = ref(''), searching = ref(false)
watch(query, (input, _, cleanup) => {
  const q = input.trim()
  results.value = []; error.value = ''; searching.value = Array.from(q).length >= 2
  if (!searching.value) return
  const controller = new AbortController()
  const timer = setTimeout(async () => {
    try {
      const {items} = await api.request<{items:Match[]}>('/api/chat/search?' + new URLSearchParams({q}), {signal:controller.signal})
      if (!controller.signal.aborted) results.value = items
    } catch (e) { if (!controller.signal.aborted) error.value = errorMessage(e) }
    finally { if (!controller.signal.aborted) searching.value = false }
  }, 250)
  cleanup(() => { clearTimeout(timer); controller.abort() })
})
const pending = ref(''), sent = ref<string[]>([])
async function invite(person: Match) {
  if (pending.value || sent.value.includes(person.id) || person.status !== 'none') return
  pending.value = person.id; error.value = ''
  try {
    await api.request('/api/chat/requests', {method:'POST', body:{userId:person.id}})
    sent.value.push(person.id); emit('request', person.id)
  } catch (e) { error.value = errorMessage(e) }
  finally { pending.value = '' }
}
</script>
<template>
  <div class="contact-search">
    <label for="contact-query">添加好友</label>
    <input id="contact-query" v-model="query" type="search" placeholder="搜索用户名" maxlength="255" autocomplete="off">
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-else-if="searching" class="muted" role="status">正在搜索…</p>
    <p v-else-if="query.trim() && Array.from(query.trim()).length < 2" class="muted">请输入至少两个字符</p>
    <p v-else-if="query.trim() && !results.length" class="muted">未找到匹配的用户</p>
    <ul class="chat-friends"><li v-for="person in results" :key="person.id" class="chat-request">
      <span>{{ person.username }}</span>
      <button v-if="person.status==='none' && !sent.includes(person.id)" class="small-link" :disabled="!!pending" @click="invite(person)">发送申请</button>
      <small v-else>{{ person.status==='accepted' ? '已是好友' : person.status==='incoming' ? '待你接受' : '申请已发送' }}</small>
    </li></ul>
  </div>
</template>
