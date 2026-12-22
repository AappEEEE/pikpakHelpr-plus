<script setup>
import { computed, ref } from 'vue'

const props = defineProps({
  count: { type: Number, default: 0 },
  recovery: { type: Object, default: null },
  show: {
    type: Boolean,
    default: true
  }
})

const emit = defineEmits(['download'])
const recoveryJobs = computed(() => props.recovery?.jobs || [])
const recoveryActive = computed(() => recoveryJobs.value.filter(job =>
  !['done', 'failed', 'abandoned', 'needs_review'].includes(job.phase)).length)
const recoveryReview = computed(() => recoveryJobs.value.filter(job => job.phase === 'needs_review').length)
const buttonLabel = computed(() => {
  const base = props.count ? '查看已选 ' + props.count + ' 项' : '浏览当前目录并推送到 Aria2'
  if (!recoveryActive.value && !recoveryReview.value) return base
  return base + ' · ' + (recoveryActive.value ? '自动恢复进行中 ' + recoveryActive.value : '') +
    (recoveryReview.value ? ' 需人工核对 ' + recoveryReview.value : '')
})

const DRAG_THRESHOLD = 6
const position = ref(null)
let press = null
let dragged = false

const startDrag = (event) => {
  if (!event.isPrimary || event.button !== 0) return
  const button = event.currentTarget
  const rect = button.parentElement.getBoundingClientRect()
  press = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }
  dragged = false
  button.setPointerCapture(event.pointerId)
}

const onDrag = (event) => {
  if (press?.id !== event.pointerId) return
  const dx = event.clientX - press.x
  const dy = event.clientY - press.y
  // 按下到松开之间的轻微抖动仍然算点击。
  if (!dragged && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
  dragged = true
  position.value = { '--drag-x': `${press.left + dx}px`, '--drag-y': `${press.top + dy}px` }
}

const stopDrag = (event) => {
  if (press?.id === event.pointerId) press = null
}

const handleDownload = (event) => {
  if (!dragged || event.detail === 0) emit('download')
}
</script>

<template>
  <div v-if="show" class="floating-window" :style="position">
    <button
      type="button"
      class="download-button"
      :aria-label="buttonLabel"
      :title="buttonLabel"
      @pointerdown.stop="startDrag"
      @pointermove="onDrag"
      @lostpointercapture="stopDrag"
      @mousedown.stop.prevent
      @click.stop="handleDownload"
    >
      <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
        <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
      </svg>
      <span v-if="count" class="pp-count">{{ count > 99 ? '99+' : count }}</span>
      <span v-if="recoveryReview || recoveryActive" class="pp-recovery-dot" :class="{ alert: recoveryReview }"
        aria-hidden="true">{{ recoveryReview || recoveryActive }}</span>
    </button>
  </div>
</template>

<style scoped>
.floating-window {
  position: fixed;
  z-index: 9999;
  user-select: none;
  /* 视口临时缩小时仅限制显示位置，不覆盖默认位置或用户的拖动位置。 */
  left: clamp(0px, var(--drag-x, calc(100vw - 80px)), 100vw - 50px);
  top: clamp(0px, var(--drag-y, 150px), 100vh - 50px);
}

.download-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 50px;
  height: 50px;
  padding: 0;
  border: 0;
  touch-action: none;
  position: relative;
  background: #1964ed;
  border-radius: 50%;
  cursor: pointer;
  box-shadow: 0 4px 12px rgba(64, 158, 255, 0.3);
  color: white;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}

.pp-count {
  position: absolute;
  right: -2px;
  top: -4px;
  min-width: 18px;
  padding: 1px 4px;
  background: white;
  color: #1557d3;
  font: 650 12px/16px system-ui;
  border-radius: 12px;
  box-shadow: 0 1px 5px #153a7440;
}
.pp-recovery-dot {
  position: absolute;
  left: -3px;
  bottom: -3px;
  min-width: 19px;
  height: 19px;
  padding: 0 4px;
  display: grid;
  place-items: center;
  background: #fff3dd;
  color: #935509;
  font: 700 11px/19px system-ui;
  border-radius: 10px;
  box-shadow: 0 1px 5px #153a7440;
}
.pp-recovery-dot.alert { background: #b83623; color: white; }
.download-button:hover {
  transform: scale(1.05);
  box-shadow: 0 6px 16px rgba(64, 158, 255, 0.4);
}

.download-button:active {
  transform: scale(0.95);
}
</style>
