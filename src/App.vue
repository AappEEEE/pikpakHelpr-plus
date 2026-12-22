<script setup>
import { onMounted, onUnmounted, ref, shallowRef } from 'vue'
import AriaDownloadDialog from './components/AriaDownloadDialog.vue'
import FloatingWindow from './components/FloatingWindow.vue'
import { createSource } from './api/source.js'
import { getSelectedIds, isPluginPage } from './utils/index.js'
import { useAria2Connection } from './composables/useAria2Connection.js'

const source = shallowRef(null)
const service = useAria2Connection()
const visible = ref(isPluginPage())
const count = ref(0)
let timer
let recoveryTimer
// 页面与用户脚本可能使用不同的 Vue 运行时，不能用 computed 跟踪站点 Pinia。
function sync(force = false) {
  visible.value = isPluginPage()
  if (document.hidden && !force) return
  if (!source.value && visible.value) count.value = getSelectedIds().length
}
function refresh() {
  sync(true)
}
function runRecovery() {
  if (!document.hidden) service.recovery?.sync().catch(() => {})
}
function closeDialog() {
  source.value = null
  refresh()
}
onMounted(() => {
  refresh()
  runRecovery()
  document.addEventListener('visibilitychange', refresh)
  document.addEventListener('visibilitychange', runRecovery)
  timer = setInterval(sync, 600)
  recoveryTimer = setInterval(runRecovery, 2000)
})
onUnmounted(() => {
  clearInterval(timer)
  clearInterval(recoveryTimer)
  document.removeEventListener('visibilitychange', refresh)
  document.removeEventListener('visibilitychange', runRecovery)
})
</script>

<template>
  <FloatingWindow v-if="visible" :count="count" :recovery="service.recovery" @download="source = createSource()"/>
  <AriaDownloadDialog v-if="source" :source="source" :service="service" @close="closeDialog"/>
</template>
