<script setup>
import { computed } from 'vue'
const props = defineProps({ info: Object, folder: Boolean })
const emit = defineEmits(['inspect'])
const title = computed(() => {
  if (props.folder) return '核对文件夹内全部文件'
  const record = props.info.record
  if (!record) return props.info.possible ? '核对旧任务' : '没有匹配的推送记录'
  const source = { push: '推送', manual: '手动确认', sync: '同步识别' }[record.origin]
  const method = record.repair?.ownId
    ? '下载方式：临时转存（下载完成后永久删除副本）'
    : props.info.direct ? '下载方式：直接下载（直链）' : ''
  return [source + ' · ' + new Date(record.at).toLocaleString(), record.path, record.gid, method].filter(Boolean).join('\n')
})
</script>
<template>
  <span v-if="folder || info.record || info.possible" class="pp-status">
    <button type="button" class="pp-badge" :data-state="info.state" :title="title" @click="emit('inspect')">{{ info.label }}<span v-if="folder">核对</span></button>
    <span v-if="info.temp" class="pp-temp" title="已先转存到自己的网盘再下载，完成后永久删除临时副本">临时转存</span>
    <span v-else-if="info.direct" class="pp-direct" title="任务直接使用下载直链，没有转存临时副本">直链下载</span>
  </span>
  <span v-else class="pp-new">{{ info.label }}</span>
</template>
