<script setup lang="ts">
import { computed } from 'vue'
import { RETENTION_UNITS, MAX_CHAT_SECONDS } from '../chat'
import type { RetentionDraft, RetentionUnit } from '../chat'

const model = defineModel<RetentionDraft>({required:true})
defineProps<{ allowDefault?: boolean }>()
const max = computed(() => Math.floor(MAX_CHAT_SECONDS / RETENTION_UNITS[model.value.unit]))
const presets: {label:string; amount:string; unit:RetentionUnit}[] = [
  {label:'30 秒',amount:'30',unit:'second'},
  {label:'5 分钟',amount:'5',unit:'minute'},
  {label:'1 小时',amount:'1',unit:'hour'},
  {label:'1 天',amount:'1',unit:'day'},
]

function usePreset({amount,unit}: (typeof presets)[number]) {
  model.value = {mode:'custom',amount,unit}
}
</script>

<template>
  <label>保留方式
    <select v-model="model.mode" aria-label="保留方式">
      <option v-if="allowDefault" value="default">跟随好友设置</option>
      <option value="never">不焚毁</option>
      <option value="custom">自定义时长</option>
    </select>
  </label>
  <div class="chat-presets" role="group" aria-label="常用保留时长">
    <button v-for="preset in presets" :key="preset.label" type="button" class="button subtle"
      :aria-pressed="model.mode==='custom' && model.amount===preset.amount && model.unit===preset.unit"
      @click="usePreset(preset)">{{ preset.label }}</button>
  </div>
  <div v-if="model.mode==='custom'" class="chat-duration">
    <label>时长<input v-model="model.amount" inputmode="numeric" pattern="[0-9]+" required placeholder="输入整数" /></label>
    <label>单位<select v-model="model.unit" aria-label="单位"><option value="second">秒</option><option value="minute">分钟</option><option value="hour">小时</option><option value="day">天</option></select></label>
    <p class="muted">此单位可填 1 至 {{ max }} 的整数。对方实际阅读后开始计时。</p>
  </div>
</template>
