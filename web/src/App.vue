<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api } from './api'
import type { User } from './types'
import { errorMessage } from './utils'
import Drive from './components/Drive.vue'
import PublicShare from './components/PublicShare.vue'
import Icon from './components/Icon.vue'
const match = window.location.pathname.match(/^\/s\/([^/]+)\/?$/)
let token = ''
if (match) { try { token = decodeURIComponent(match[1]) } catch { token = match[1] } }
const user = ref<User | null>(null), loading = ref(!token), busy = ref(false), error = ref('')
const username = ref(''), password = ref('')
async function load() {
  loading.value = true; error.value = ''
  try { const response = await api.request<{user:User|null;csrfToken:string|null}>('/api/auth/me'); user.value=response.user; api.setCsrfToken(response.csrfToken) }
  catch (e) { error.value = errorMessage(e) }
  finally { loading.value = false }
}
async function login() {
  if (busy.value) return
  busy.value=true; error.value=''
  try { const response = await api.request<{user:User;csrfToken:string}>('/api/auth/login', {method:'POST',body:{username:username.value.trim(),password:password.value}}); user.value=response.user; api.setCsrfToken(response.csrfToken); password.value='' }
  catch(e) { error.value=errorMessage(e) }
  finally { busy.value=false }
}
async function logout() {
  try { await api.request('/api/auth/logout',{method:'POST'}); user.value=null; api.setCsrfToken(null); password.value='' }
  catch (e) { window.alert(errorMessage(e)) }
}
onMounted(() => { if (!token) void load() })
</script>
<template>
  <PublicShare v-if="token" :token="token" />
  <main v-else-if="loading" class="loading-screen"><span class="spinner"></span><span>正在打开网盘…</span></main>
  <Drive v-else-if="user" :user="user" @logout="logout" />
  <main v-else class="login-page">
    <div class="login-shell">
      <div class="login-brand"><div class="brand-mark"><Icon name="cloud" :size="24" /></div><div><strong>R2 Drive</strong><span>PRIVATE CLOUD</span></div></div>
      <section class="login-card"><p class="eyebrow">欢迎回来</p><h1>登录你的空间</h1><p class="muted">集中整理图片和视频，随时轻松找到。</p>
        <form class="form-stack" @submit.prevent="login">
          <label>用户名<input v-model="username" autocomplete="username" required placeholder="请输入用户名" /></label>
          <label>密码<input v-model="password" type="password" autocomplete="current-password" required placeholder="请输入密码" /></label>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          <button class="button primary full" :disabled="busy">{{ busy ? '正在登录…' : '登录' }} <Icon name="chevron" /></button>
        </form>
      </section><p class="login-foot">私人空间 · 妥善保管登录信息</p>
    </div>
  </main>
</template>
