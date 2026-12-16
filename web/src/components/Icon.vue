<script setup lang="ts">
import { computed } from 'vue'
const props = withDefaults(defineProps<{name:string; size?:number}>(), {size:18})
const paths: Record<string,string> = {
  cloud:'M4 16.5a4 4 0 0 1 .7-7.9A6 6 0 0 1 16 7.5a4.5 4.5 0 0 1 1 9H4Z',
  grid:'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z',
  list:'M9 6h11 M9 12h11 M9 18h11 M4 6h.01 M4 12h.01 M4 18h.01',
  folder:'M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  image:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M8 9h.01 M3 17l5-5 4 4 3-3 6 5',
  video:'M4 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M17 10l5-3v10l-5-3',
  chat:'M20 15a2 2 0 0 1-2 2H9l-5 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z M8 9h8 M8 13h5',
  clock:'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 7v5l3 2',
  trash:'M4 7h16 M10 11v6 M14 11v6 M5 7l1 13h12l1-13 M9 7V4h6v3',
  upload:'M12 16V4 M7 9l5-5 5 5 M4 16v4h16v-4',
  plus:'M12 4v16 M4 12h16',
  search:'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z M17 17l4 4',
  down:'M12 4v12 M7 11l5 5 5-5 M4 20h16',
  chevron:'M9 18l6-6-6-6',
  close:'M5 5l14 14 M19 5 5 19',
  share:'M8 12l8-5 M8 12l8 5 M6 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z M18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z M18 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  edit:'M4 20h4L19 9l-4-4L4 16v4Z M13 7l4 4',
  move:'M4 5h6l2 2h8v12H4Z M8 13h8 M13 10l3 3-3 3',
  restore:'M4 12a8 8 0 1 0 2-5 M4 4v4h4 M12 8v5l3 2',
  shield:'M12 3 4 6v6c0 5 3.5 7.5 8 9 4.5-1.5 8-4 8-9V6L12 3Z M9 12l2 2 4-4',
  archive:'M4 5h16v4H4z M5 9v11h14V9 M10 13h4',
  user:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M5 20a7 7 0 0 1 14 0',
  lock:'M6 10h12v10H6z M8 10V7a4 4 0 1 1 8 0v3',
  logout:'M10 5H5v14h5 M14 8l4 4-4 4 M9 12h9',
  check:'M5 12l5 5L20 7',
  pause:'M8 5v14 M16 5v14',
  play:'M8 5l11 7-11 7Z',
  refresh:'M20 7v5h-5 M4 17v-5h5 M6 9a7 7 0 0 1 12-3l2 1 M18 15a7 7 0 0 1-12 3l-2-1',
  info:'M12 17v-5 M12 8h.01 M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z',
}
const path = computed(() => paths[props.name] || paths.info)
</script>
<template><svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="path" /></svg></template>
