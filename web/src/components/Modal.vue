<script setup lang="ts">
import { ref, watch, nextTick, onMounted } from 'vue'
import Icon from './Icon.vue'
const props = withDefaults(defineProps<{modelValue:boolean; title:string; wide?:boolean; dismissible?:boolean}>(), {dismissible:true})
const emit = defineEmits<{ 'update:modelValue':[boolean] }>()
const dialog = ref<HTMLDialogElement | null>(null)
async function sync() {
  await nextTick()
  const el = dialog.value; if (!el) return
  if (props.modelValue && !el.open) el.showModal()
  else if (!props.modelValue && el.open) el.close()
}
watch(() => props.modelValue, sync)
onMounted(sync)
</script>
<template>
  <Teleport to="body"><dialog ref="dialog" :aria-label="title" :class="['modal', {wide}]" @cancel="!dismissible && $event.preventDefault()" @close="emit('update:modelValue', false)">
    <div class="modal-head"><h2>{{ title }}</h2><button class="icon-button" type="button" aria-label="关闭" :disabled="!dismissible" @click="emit('update:modelValue', false)"><Icon name="close" /></button></div>
    <slot />
  </dialog></Teleport>
</template>
