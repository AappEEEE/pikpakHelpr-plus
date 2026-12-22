<script setup>
import { computed } from 'vue'
const props = defineProps({ info: Object, folder: Boolean })
const emit = defineEmits(['inspect'])
const title = computed(() => {
  if (props.folder) return '核对文件夹内全部文件'
  const record = props.info.record
  if (!record) return props.info.possible ? '核对旧任务' : '没有匹配的推送记录'
  const source = { push: '推送', manual: '手动确认', sync: '同步识别' }[record.origin]
  const temp = record.repair?.ownId ? '下载方式：临时转存（下载完成后自动清理副本）' : ''
  return [source + ' · ' + new Date(record.at).toLocaleString(), record.path, record.gid, temp].filter(Boolean).join('\n')
})
</script>
<template>
  <span v-if="folder || info.record || info.possible" class="pp-status">
    <button type="button" class="pp-badge" :data-state="info.state" :title="title" @click="emit('inspect')">{{ info.label }}<span v-if="folder">核对</span></button>
    <span v-if="info.temp" class="pp-temp" title="已先转存到自己的网盘再下载，完成后自动清理临时副本">临时转存</span>
  </span>
  <span v-else class="pp-new">{{ info.label }}</span>
</template>
