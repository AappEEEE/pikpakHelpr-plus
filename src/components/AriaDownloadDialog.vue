<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { smartVideo } from '../utils/smartVideo.js'
import { usePicker } from '../composables/usePicker.js'
import { formatBytes } from '../utils/format.js'
import { isFolder, isVideo, scanSelection, submitBatch, mergeResult, linkInterval } from '../utils/queue.js'
import { useHistory } from '../composables/useHistory.js'
import { downloaderName } from '../utils/storage.js'
import { parseSpaceQuota, parseTransferQuota, parseDailyQuota, formatDailyReset } from '../utils/quota.js'
import { isSharePage, getShareId } from '../utils/index.js'
import { receiptGid } from '../utils/aria.js'
import { RECOVERY_LIMITS, RECOVERY_PHASES, canRetryRecoveryJob } from '../utils/recovery.js'
import { LOG_LABELS } from '../utils/log.js'
import { useBatchSelection } from '../composables/useBatchSelection.js'
import BatchFilter from './BatchFilter.vue'
import Icon from './Icon.vue'
import AriaConfigDialog from './AriaConfigDialog.vue'

const props = defineProps({ source: Object, service: Object })
const emit = defineEmits(['close'])
const { source, service } = props
const inspected = ref(null)
const { view, rows, filtered, visible, loading, error, selected, chosen, missing, query, sort, filter,
  known, incomplete, sizeOf, trail, all, checked, toggle, toggleAll, switchView, navigate, retryRoot, load } = usePicker(source, () => true)
const modal = ref()
const list = ref()
const stage = ref('pick')
const settings = ref(false)
const showRecovery = ref(false)
const config = ref(service.config())
// 历史只用于显示后台失败恢复、清理临时副本，以及串行转存时等待空间释放，不再作为界面推送门槛。
const { status, send, sync } = useHistory(source, service, config, stage, rows, chosen, trail)
const downloader = computed(() => downloaderName(config.value.downloader))
const connection = ref('')
const quota = ref({ loading: false, space: null, transfer: null, daily: null, error: '', updatedAt: '' })
const quotaNow = ref(Date.now())
const trashBusy = ref(false)
const notice = ref('')
const progress = ref({})
const plan = ref({ items: [], failed: [], skipped: 0 })
const emptyResult = () => ({ accepted: 0, failed: [], succeeded: [], unsent: [] })
const result = ref(emptyResult())
const submitted = ref([])
const sharePage = isSharePage()
const stopping = ref(false)
const checking = ref(false)
const stoppingCheck = ref(false)
const checks = ref(new Map())
const retrying = ref(new Set())
const abandoning = ref(new Set())
const recoveryRetrying = ref(new Set())
const cancellablePhases = ['watching', 'restoring', 'repush_pending', 'downloading']
const currentShareId = sharePage ? getShareId() : ''
const batch = ref({ active: false, cancel: false, index: 0, total: 0, current: '', waiting: false })
const failedVideos = computed(() => result.value.failed.filter(isVideo))
const recoveryJobs = computed(() => [...(service.recovery?.jobs || [])]
  .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)))
const recoveryLogs = computed(() => [...(service.recovery?.logs || [])].reverse())
const recoveryActive = computed(() => recoveryJobs.value.filter(job =>
  !['done', 'failed', 'abandoned', 'needs_review'].includes(job.phase)).length)
const recoveryReview = computed(() => recoveryJobs.value.filter(job => job.phase === 'needs_review').length)
const finishedRecovery = computed(() => recoveryJobs.value.filter(job =>
  ['done', 'failed', 'abandoned', 'needs_review'].includes(job.phase)))
const recoverySummary = computed(() => {
  if (!recoveryActive.value && !recoveryReview.value) return '无进行中的恢复'
  return (recoveryActive.value ? '进行中 ' + recoveryActive.value : '') +
    (recoveryReview.value ? (recoveryActive.value ? ' · ' : '') + '待核对 ' + recoveryReview.value : '')
})
const recoveryTime = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
const recoveryId = value => String(value || '—').slice(0, 8)
const retryRows = computed(() => [...result.value.unsent, ...result.value.failed])
const smart = ref(false)
const onlyPicked = ref(false)
const smartScope = computed(() => selected.size ? chosen.value : visible.value)
const suggestions = computed(() => smart.value && !plan.value.failed.length ? smartVideo(plan.value.items) : null)
// 全部扫描结果都可选，不按历史推送状态排除或暂缓任何文件。
const selection = useBatchSelection(computed(() => plan.value.items), suggestions)
const retrySelection = useBatchSelection(computed(() => result.value.unsent))
function smartReason(file) {
  const { pick, reason } = suggestions.value.get(file.id)
  if (selection.checked(file) === pick) return reason
  return pick ? '手动取消' : '手动补选'
}
function clearRecoveryLogs() {
  if (!recoveryLogs.value.length || !service.recovery?.clearLogs) return
  if (!window.confirm('确定清除已记录的全部恢复日志？\n\n只清除日志，不会取消、重置或重试恢复任务，也不会删除任何云盘文件。进行中的任务之后产生的新日志仍会继续显示。')) return
  service.recovery.clearLogs()
}
function clearRecoveryJobs() {
  const finished = finishedRecovery.value.length
  if (!finished || !service.recovery?.clearFinishedJobs) return
  const review = recoveryReview.value
  const message = `确定清除 ${finished} 条已结束任务的恢复进度？\n\n` +
    '只清除进度卡片，不会取消、重置或重试仍在进行中的任务，不会删除云盘文件或下载器任务，也不会清除步骤日志。' +
    (review ? `\n\n注意：其中 ${review} 条为“需人工核对”。清除后不再显示这些任务的临时副本编号和错误信息，请先确认已处理，或保留以便后续核对。` : '')
  if (!window.confirm(message)) return
  service.recovery.clearFinishedJobs()
}
const canAbandon = job => cancellablePhases.includes(job.phase)
const isPendingPush = job => job.mode === 'restore' || (job.manualRestore === true && job.phase === 'restoring')
// 刷新后结果列表会清空，但失败的恢复任务仍在日志里；入口跟随持久化任务，不再依赖内存结果页。
const canRetryFromJournal = job => Boolean(service.recovery?.retry && canRetryRecoveryJob(job))
function recoveryRetryHint(job) {
  if (!canRetryFromJournal(job)) return ''
  if (!currentShareId || currentShareId !== job.shareId) return '请返回该文件的原分享页后再手动重试'
  if (recoveryJobs.value.some(item => item.id !== job.id &&
    !['done', 'failed', 'abandoned', 'needs_review'].includes(item.phase) &&
    item.shareId === job.shareId && item.source?.fileId === job.source?.fileId)) {
    return '该文件已有进行中的恢复任务，请等待结束'
  }
  if (recoveryRetrying.value.size || retrying.value.size || batch.value.active || stage.value === 'sending' || stage.value === 'scan') {
    return '请等待当前推送、批量转存或手动恢复结束'
  }
  return ''
}
async function retryRecoveryJob(job) {
  const hint = recoveryRetryHint(job)
  if (hint) { notice.value = hint; return }
  const name = job.source?.name || '分享文件'
  const message = '确定手动重新下载？\n\n' + name + '\n\n' +
    '1. 将开启一个新的手动任务：重新创建独立临时目录、转存一份新副本、获取个人云盘直链并重推一次。\n' +
    '2. 不复用旧副本，也不会修改旧任务；本次手动操作只尝试一次，失败后不会自动开启下一轮。\n' +
    '3. 确认下载完成或失败后，只回收新任务创建的临时目录和副本；若验证仍失败，新副本同样需要回收，请关注日志。'
  if (!window.confirm(message)) return
  recoveryRetrying.value.add(job.id)
  notice.value = '正在为“' + name + '”重新临时转存并重推，请稍候…'
  try {
    const done = await service.recovery.retry(job.id)
    notice.value = '已手动重新下载并推送到下载器：新 GID ' + recoveryId(done.currentGid) +
      '。本次只推送一次；下载完成或失败后会按规则回收新任务的临时对象。'
  } catch (error) {
    notice.value = '手动重新下载未完成：' + (error?.message || '请查看最新恢复日志') + '。本次不会自动开启下一轮。'
  } finally {
    recoveryRetrying.value.delete(job.id)
  }
}
async function abandonRecovery(job) {
  if (!canAbandon(job) || abandoning.value.has(job.id) || !service.recovery?.abandon) return
  const inProgress = isPendingPush(job)
  const hasTemp = Boolean(job.containerId || job.ownId)
  const detail = inProgress && !hasTemp
    ? '当前处理尚未确认创建任何云盘临时对象。'
    : hasTemp
      ? '脚本将只回收本任务创建的临时目录/副本；若回收站原有其它内容或状态未知，则保护性跳过整桶清空，仅精确删除本任务对象。'
      : '本次直链下载尚未创建临时对象，无需清理云盘。'
  const message = '确定放弃此任务？\n\n' + (job.source?.name || '未命名任务') + '\n\n' +
    '1. 将尽力取消此任务关联的活动 Aria2 下载；已完成的文件不会撤销。\n' +
    '2. ' + detail + '\n' +
    '3. 若正在排队串行临时转存，将停止处理后续项，不影响其它任务。\n' +
    '4. 取消回执不明确时会明确提示，请到下载器核对。'
  if (!window.confirm(message)) return
  abandoning.value.add(job.id)
  try {
    const result = await service.recovery.abandon(job.id)
    if (result.phase === 'abandoned') {
      notice.value = result.cancelWarning
        ? '任务已放弃，临时对象已回收；但下载器取消未确认，请查看恢复日志并核对下载器：' + result.cancelWarning
        : '任务已放弃，临时对象已回收，关联的活动下载已停止或不在活动队列。'
    } else if (result.phase === 'needs_review') {
      notice.value = '任务已放弃，但临时对象清理或下载取消失败，请查看恢复日志中的编号与原因。'
    } else if (result.phase === 'cleaning') {
      notice.value = '任务已放弃；临时对象正在回收，请留意恢复日志中的进度。'
    } else if (result.phase === 'done' || result.phase === 'failed') {
      notice.value = '此任务在放弃请求到达前已结束：' + (RECOVERY_PHASES[result.phase] || result.phase)
    } else {
      notice.value = '已提交放弃请求，请查看恢复日志。'
    }
  } catch (error) {
    notice.value = '放弃任务失败：' + (error?.message || '请稍后重试')
  } finally {
    abandoning.value.delete(job.id)
  }
}
const reviewRows = computed(() => {
  if (!suggestions.value) return plan.value.items
  const first = [], rest = []
  for (const f of plan.value.items) {
    if (onlyPicked.value && !selection.checked(f)) continue
    if (suggestions.value.get(f.id)?.pick && selection.available.has(f.id)) first.push(f)
    else rest.push(f)
  }
  return first.concat(rest)
})
const tempSubmittedCount = computed(() => result.value.succeeded.filter(f => f.temp).length)
const directSubmittedCount = computed(() => result.value.succeeded.filter(f => !f.temp).length)
const outcomes = computed(() => [...result.value.succeeded, ...result.value.failed])

async function checkLinks() {
  if (checking.value) { stoppingCheck.value = true; return }
  if (source.route !== location.pathname) { notice.value = '页面已切换，请重新打开助手'; return }
  const items = retrySelection.items.slice()
  const run = ++generation
  checking.value = true
  stoppingCheck.value = false
  checks.value.clear()
  let ok = 0
  notice.value = '正在检查链接，不会推送到下载器'
  try {
    for (const f of items) {
      if (stoppingCheck.value || run !== generation || source.route !== location.pathname) break
      try {
        await service.checkLink(f.id)
        checks.value.set(f.id, '可获取链接')
        ok++
      } catch (error) {
        checks.value.set(f.id, error.message)
        if (error.pauseBatch) {
          notice.value = '已暂停检查 · ' + error.message
          break
        }
      }
      notice.value = '已检查 ' + checks.value.size + '/' + items.length + ' · 可取链 ' + ok + ' · 未提交下载'
      if (checks.value.size < items.length) await new Promise(resolve => setTimeout(resolve, linkInterval))
    }
  } finally { checking.value = false }
}
const hasFilter = computed(() => filter.video || filter.min > 0)
const estimateLabel = computed(() => {
  if (!selected.size) return ''
  if (incomplete.value && !known.value) return '大小待确认'
  return (incomplete.value ? '已知 ' : '预估 ') + formatBytes(known.value)
})
const percentage = computed(() => {
  const p = progress.value
  return p.count ? Math.floor(100 * (p.accepted + p.failed) / p.count) : 0
})
const size = n => n == null ? '—' : formatBytes(Number(n) || 0)
let generation = 0
let checkId = 0
let quotaRun = 0
let quotaTimer
const quotaTransferPercent = computed(() => {
  const transfer = quota.value.transfer
  if (!transfer || transfer.used == null || !transfer.limit) return null
  return Math.max(0, Math.min(100, Math.round(transfer.used / transfer.limit * 100)))
})
const quotaDailyPercent = computed(() => {
  const daily = quota.value.daily
  if (!daily || daily.used == null || !daily.limit) return null
  return Math.max(0, Math.min(100, Math.round(daily.used / daily.limit * 100)))
})
const quotaDailyOver = computed(() => {
  const daily = quota.value.daily
  return Boolean(daily && daily.used != null && daily.limit != null && daily.limit > 0 && daily.used >= daily.limit)
})
const quotaDailyReset = computed(() => quota.value.daily && quota.value.daily.limit > 0 ? formatDailyReset(quotaNow.value) : '')

async function check() {
  const id = ++checkId
  if (!config.value.host) { connection.value = '未配置'; return }
  connection.value = '检测中'
  try {
    await service.check(config.value)
    if (id === checkId) connection.value = '已连接'
  } catch {
    if (id === checkId) connection.value = '连接失败'
  }
}
async function refreshQuota(silent = false) {
  if (!service.quota) return
  const run = ++quotaRun
  if (!silent) quota.value = { ...quota.value, loading: true, error: '' }
  try {
    const raw = await service.quota()
    if (run !== quotaRun) return
    quota.value = {
      loading: false,
      space: parseSpaceQuota(raw.about),
      transfer: parseTransferQuota(raw.transfer),
      daily: parseDailyQuota(raw.transfer),
      error: '',
      updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
    }
    quotaNow.value = Date.now()
  } catch (error) {
    if (run !== quotaRun) return
    quota.value = { ...quota.value, loading: false, error: error?.message || '账号额度读取失败' }
  }
}
async function clearTrash() {
  if (trashBusy.value) return
  if (!window.confirm('这会永久清空整个 PikPak 回收站，包括你手动删除的文件，且无法恢复。自动清理只处理本任务的临时文件，不需要点这里。确定继续？')) return
  trashBusy.value = true
  notice.value = ''
  try {
    await service.emptyTrash()
    notice.value = '已清空回收站'
    await refreshQuota(true)
  } catch (error) {
    notice.value = '清空回收站失败：' + (error?.message || '请稍后重试')
  } finally {
    trashBusy.value = false
  }
}
function saved(value) {
  if (stage.value !== 'pick') back()
  selection.reset()
  retrySelection.reset()
  checks.value.clear()
  config.value = value
  settings.value = false
  notice.value = ''
  check()
}
function dismiss() {
  if (checking.value) { stoppingCheck.value = true; return }
  if (settings.value) { settings.value = false; return }
  if (stage.value === 'sending') { notice.value = '正在等待下载器回执，请稍候'; return }
  if (stage.value === 'scan') { back(); return }
  if (batch.value.active) batch.value.cancel = true
  modal.value.close()
  emit('close')
}
function back() {
  if (batch.value.active) batch.value.cancel = true
  generation++
  stage.value = 'pick'
  retrying.value.clear()
  notice.value = ''
}
async function prepare(useSmart = false) {
  const scope = useSmart ? smartScope.value : chosen.value
  if (!scope.length || missing.value || stage.value === 'scan') return
  if (useSmart || smart.value) selection.reset()
  smart.value = useSmart
  onlyPicked.value = false
  const run = ++generation
  stage.value = 'scan'
  notice.value = ''
  progress.value = { found: 0, scanned: 0 }
  const next = await scanSelection(scope, source.list, { ...filter },
    value => { if (run === generation) progress.value = value }, () => run !== generation)
  if (run !== generation) return
  plan.value = next
  stage.value = 'review'
}
async function submit(retry = false) {
  if (checking.value || stage.value !== (retry ? 'result' : 'review') || plan.value.failed.length) return
  if (source.route && source.route !== location.pathname) {
    notice.value = '页面已切换，请关闭后重新打开助手'
    return
  }
  if (!config.value.host) { settings.value = true; return }
  const batch = (retry ? retrySelection : selection).items.slice()
  if (!batch.length) return
  if (!retry) { submitted.value = []; result.value = emptyResult() }
  stopping.value = false
  const destination = { ...config.value }
  progress.value = { count: batch.length, accepted: 0, failed: 0 }
  notice.value = ''
  stage.value = 'sending'
  await sendBatch(batch, destination, retry)
}
async function sendBatch(batch, destination, retry) {
  submitted.value = [...new Set([...submitted.value, ...batch.map(f => f.id)])]
  const done = await submitBatch(batch, async item => {
    const receipt = await send(item, destination)
    // useHistory 对普通直链返回 GID 字符串，对显式临时转存返回回执对象。
    return receiptGid(receipt)
  }, step => { progress.value = { ...step, count: batch.length } },
  { stopped: () => stopping.value || source.route !== location.pathname })
  // 成功项带上下载方式，便于结果页明确显示直链或临时转存。
  const succeeded = []
  for (const item of done.succeeded) {
    const d = status(item)
    succeeded.push({ ...item, temp: d.temp === true })
  }
  result.value = mergeResult(retry ? result.value : emptyResult(), batch, { ...done, succeeded })
  for (const item of batch) checks.value.delete(item.id)
  notice.value = done.unsent.length
    ? (done.paused ? 'PikPak 要求限速或验证，已暂停。' : '已停止。') + '剩余 ' + done.unsent.length + ' 项尚未提交。'
    : ''
  stage.value = 'result'
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// 只有用户在结果页明确重试时才强制转存；普通推送始终直链优先，也不修改全局配置。
async function retryWithTemp(row, { fromBatch = false } = {}) {
  if (retrying.value.has(row.id) || retrying.value.size || stage.value === 'sending' || (!fromBatch && batch.value.active)) return false
  if (!sharePage || !config.value.host) { notice.value = '临时转存重试仅适用于分享页并需先配置下载器'; return false }
  retrying.value.add(row.id)
  notice.value = '正在转存临时副本并重新提交：' + row.name
  try {
    const destination = { ...config.value, forceRestore: true }
    const receipt = await send(row, destination)
    const attempt = { status: 'sending', failed: result.value.failed.filter(f => f.id !== row.id), succeeded: [...result.value.succeeded] }
    result.value = { ...result.value, ...attempt }
    // 刷新已保存记录的临时转存标记后再更新成功项。
    const record = status(row).record
    const { reason, ...clean } = row
    result.value.succeeded.push({ ...clean, gid: receipt.gid, temp: Boolean(record?.repair?.ownId) })
    result.value.accepted = result.value.succeeded.length
    result.value.unsent = result.value.unsent.filter(f => f.id !== row.id)
    notice.value = '已用临时转存重新推送：' + row.name + '。完成后会自动清理本次临时文件。'
    return true
  } catch (error) {
    const after = status(row).record?.repair || {}
    const abandoned = after.abandoned === true || service.recovery?.jobFor?.(row.id)?.abandonRequested === true
    if (abandoned && batch.value.active) batch.value.cancel = true
    const failed = result.value.failed.map(f => f.id === row.id ? { ...f, reason: error?.message || '临时转存重试失败' } : f)
    result.value.failed = failed
    notice.value = abandoned
      ? '任务已放弃；已停止此任务的重试并停止后续批量转存，请查看恢复日志确认下载与清理结果。'
      : '临时转存重试失败：' + (error?.message || '请稍后重试')
    return false
  } finally {
    retrying.value.delete(row.id)
  }
}

// 等本次临时副本下载完成并被永久删除，确认空间释放后才允许下一项。
async function waitTempCleaned(row) {
  while (batch.value.active && !batch.value.cancel && stage.value === 'result') {
    await sync()
    const info = status(row)
    const repair = info.record?.repair || {}
    if (repair.abandoned) {
      notice.value = '当前任务已放弃，已停止后续批量转存；临时对象由后台按日志回收。'
      return false
    }
    if (repair.state === 'cleaned' || repair.cleanupDoneAt) return true
    if (repair.cleanupError) {
      notice.value = '临时副本清理未确认，已停止后续转存：' + repair.cleanupError
      return false
    }
    if (repair.state === 'failed') {
      notice.value = '临时转存后的下载或恢复失败，已停止后续转存；本次临时文件由后台定向回收，请查看恢复日志后再继续。'
      return false
    }
    if (info.state === 'error') {
      notice.value = '临时转存后的下载失败，已停止后续转存；临时文件由后台定向回收，请查看恢复日志后再继续。'
      return false
    }
    await sleep(2000)
  }
  return false
}

// 逐个转存并等待清理：任何时刻最多只新增一份临时副本，因此失败视频总和超过免费空间也不会同时占满。
async function retryAllWithTemp() {
  if (batch.value.active || retrying.value.size || !sharePage) return
  const targets = result.value.failed.filter(isVideo).map(row => ({ ...row }))
  if (!targets.length) return
  batch.value = { active: true, cancel: false, index: 0, total: targets.length, current: '', waiting: false }
  let pushed = 0, failed = 0, stopped = false
  for (let i = 0; i < targets.length; i++) {
    if (batch.value.cancel || stage.value !== 'result') { stopped = true; break }
    const row = targets[i]
    batch.value.index = i + 1
    batch.value.current = row.name
    batch.value.waiting = false
    notice.value = `批量临时转存 ${i + 1}/${targets.length}：正在转存并推送 ${row.name}`
    const ok = await retryWithTemp(row, { fromBatch: true })
    if (ok) {
      pushed++
      batch.value.waiting = true
      notice.value = `批量临时转存 ${i + 1}/${targets.length}：等待下载完成并永久删除临时副本后继续`
      const freed = await waitTempCleaned(row)
      batch.value.waiting = false
      if (!freed) { stopped = true; break }
    } else {
      failed++
    }
  }
  const interrupted = batch.value.cancel || stopped
  const processed = batch.value.index
  batch.value.active = false
  batch.value.waiting = false
  batch.value.current = ''
  if (interrupted) {
    // 清理失败/下载失败时 notice 已是具体原因，不覆盖；仅取消或离开结果页时写汇总。
    if (batch.value.cancel || stage.value !== 'result') {
      notice.value = `已停止后续临时转存。已推送 ${pushed} 项，未处理 ${Math.max(0, targets.length - processed)} 项；当前任务的下载与清理不受影响。`
    }
  } else {
    notice.value = `失败视频逐个临时转存完成：已推送 ${pushed} 项` + (failed ? `，转存或推送失败 ${failed} 项（可单独重试）` : '') + '。每项均在上一个临时副本清理后才继续。'
  }
}
async function remove(row) {
  toggle(row)
  await nextTick()
  if (!modal.value?.contains(document.activeElement)) modal.value?.querySelector('.pp-tabs [aria-pressed=true]')?.focus()
}
function clearFilter() {
  filter.min = 0
  filter.video = false
  query.value = ''
}
function rowSize(row) {
  if (isFolder(row) && sizeOf(row) == null) return '—'
  return (isFolder(row) ? '约 ' : '') + size(sizeOf(row))
}
watch([view, () => trail.value.at(-1)?.id], () => { notice.value = '' })
watch([view, query, sort, () => trail.value.length], () => { if (list.value) list.value.scrollTop = 0 })
watch([stage, settings], async () => {
  await nextTick()
  modal.value?.querySelector('h2')?.focus()
})
onMounted(() => {
  modal.value.showModal()
  check()
  refreshQuota()
  quotaTimer = setInterval(() => { if (!document.hidden) { quotaNow.value = Date.now(); refreshQuota(true) } }, 30000)
})
onUnmounted(() => { stopping.value = true; batch.value.cancel = true; generation++; checkId++; quotaRun++; clearInterval(quotaTimer) })
</script>

<template>
  <dialog ref="modal" class="pp-helper" aria-label="PikPak 推送助手" @cancel.prevent="dismiss" @click.stop @mousedown.stop @keydown.stop>
    <AriaConfigDialog v-if="settings" :config="config" :service="service" @save="saved" @back="settings = false"/>
    <section v-else-if="inspected" class="pp-body">
      <div class="pp-bar">
        <button class="pp-icon" aria-label="返回清单" @click="inspected = null"><Icon name="back"/></button>
        <h2 tabindex="-1">{{ inspected.name }}</h2>
      </div>
      <div class="pp-scroll pp-detail"><p class="pp-note">文件详情不再作为推送门槛。提交结果请查看清单中的“推送成功 / 推送失败”。</p></div>
    </section>
    <template v-else>
      <header class="pp-bar">
        <span class="pp-brand"><Icon name="cloud" :size="23"/></span>
        <h2 tabindex="-1">推送到 {{ downloader }}</h2>
        <button class="pp-state" :class="{ ready: connection === '已连接' }" :disabled="checking || stage === 'sending'" title="重新测试连接" @click="check"><i/>{{ connection }}</button>
        <button class="pp-recovery-toggle" :class="{ alert: recoveryReview }" :aria-pressed="showRecovery"
          :aria-label="'自动恢复日志，' + recoverySummary" :title="'自动恢复日志 · ' + recoverySummary"
          @click="showRecovery = !showRecovery">日志<b v-if="recoveryReview || recoveryActive">{{ recoveryReview || recoveryActive }}</b></button>
        <button class="pp-icon" :aria-label="downloader + ' 设置'" :title="downloader + ' 设置'" :disabled="checking || stage === 'sending' || stage === 'scan'" @click="settings = true"><Icon name="settings"/></button>
        <button class="pp-icon" aria-label="关闭" title="关闭" :disabled="checking || stage === 'sending'" @click="dismiss"><Icon name="close" :size="21"/></button>
      </header>
      <aside v-if="showRecovery" class="pp-recovery-panel" aria-label="自动恢复步骤日志">
        <div class="pp-recovery-head">
          <h3>自动恢复 · 步骤日志</h3>
          <span>{{ recoverySummary }}</span>
          <button class="pp-link pp-clear-logs" :disabled="!recoveryLogs.length || !service.recovery?.clearLogs"
            title="只清除日志记录，不取消恢复任务，也不删除网盘文件" @click="clearRecoveryLogs">清除日志</button>
          <button class="pp-link" @click="showRecovery = false">返回下载助手</button>
        </div>
        <p class="pp-note">Aria2 明确报告下载失败时，不论错误类型（包括 HTTP 416），只为当前分享文件自动尝试一次完整恢复：临时转存 → 个人云盘取链 → 重推。本次流程的任一步失败或恢复后的下载再次失败，都不会自动进行第二轮，临时对象按规则回收。刷新页面后，已确认回收临时对象且尚未成功的任务卡片上仍提供“手动重新下载”；每次点击都是你新发起的一轮尝试。自动流程仅清理带本任务独立编号的临时目录/副本，清理前回收站非空或状态未知时绝不整桶清空。需要停止单个问题时点该任务的“放弃任务”：只取消关联的活动下载并回收本任务临时对象，不影响其它任务。手动“清空回收站”按钮不属于自动流程，会二次确认并永久清空整桶。日志不记录签名链接或 RPC 密钥。</p>
        <p v-if="notice" class="pp-note pp-recovery-notice" role="status">{{ notice }}</p>
        <div class="pp-scroll pp-recovery-list">
          <div v-if="!recoveryJobs.length && !recoveryLogs.length" class="pp-empty">暂无自动恢复任务或日志</div>
          <template v-if="recoveryJobs.length">
            <div class="pp-recovery-subhead">
              <h4>任务恢复进度（新→旧）</h4>
              <button class="pp-link pp-clear-jobs" :disabled="!finishedRecovery.length || !service.recovery?.clearFinishedJobs"
                :title="finishedRecovery.length ? '只清除已结束的任务进度卡片；进行中的任务保留，不删除云盘文件或步骤日志' : '没有已结束的任务可清除；进行中的任务会保留'"
                @click="clearRecoveryJobs">清除已结束<template v-if="finishedRecovery.length">（{{ finishedRecovery.length }}）</template></button>
            </div>
            <article v-for="job in recoveryJobs" :key="job.id" class="pp-recovery-job">
              <div>
                <strong :title="job.source.name">{{ job.source.name || '分享文件' }}</strong>
                <span class="pp-recovery-phase" :class="'pp-phase-' + job.phase">{{ RECOVERY_PHASES[job.phase] || job.phase }}</span>
                <button v-if="canAbandon(job)" class="pp-abandon-job" :disabled="abandoning.has(job.id) || job.abandonRequested"
                  :title="isPendingPush(job) ? '只放弃此任务：尽力取消尚未确认的推送并回收本次已创建的临时对象，不影响其它任务' : '只放弃此任务：取消关联的活动下载并回收本次临时对象，不影响其它任务'"
                  @click="abandonRecovery(job)">{{ abandoning.has(job.id) || job.abandonRequested ? '放弃中…' : '放弃任务' }}</button>
                <button v-if="canRetryFromJournal(job)" class="pp-retry-job" :disabled="Boolean(recoveryRetryHint(job))"
                  :title="recoveryRetryHint(job) || '手动再试一次：重新创建独立临时目录、临时转存、取个人云盘直链并重推；不复用旧副本'"
                  @click="retryRecoveryJob(job)">{{ recoveryRetrying.has(job.id) ? '重新转存中…' : '重新下载（手动）' }}</button>
              </div>
              <p>原 GID {{ recoveryId(job.originalGid) }}<template v-if="job.currentGid !== job.originalGid"> → 新 GID {{ recoveryId(job.currentGid) }}</template>
                · 转存 {{ job.restoreAttempts }}/{{ RECOVERY_LIMITS.restore }}
                · 重推 {{ job.repushAttempts }}/{{ RECOVERY_LIMITS.repush }}
                · 清理 {{ job.cleanupAttempts }}/{{ RECOVERY_LIMITS.cleanup }}</p>
              <p v-if="job.ownId">本次临时副本 {{ recoveryId(job.ownId) }}（清理范围仅限本次任务对象）</p>
              <p v-if="job.lastError" class="pp-danger">{{ job.lastError }}</p>
              <p v-if="job.cancelWarning" class="pp-warning">{{ job.cancelWarning }}</p>
            </article>
          </template>
          <template v-if="recoveryLogs.length">
            <h4>最近日志（新→旧）</h4>
            <div v-for="(entry, index) in recoveryLogs" :key="entry.at + '-' + index" class="pp-recovery-log" :class="'pp-log-' + entry.level">
              <time>{{ recoveryTime(entry.at) }}</time>
              <b>{{ LOG_LABELS[entry.step] || entry.step }}</b>
              <span>{{ entry.message }}</span>
            </div>
          </template>
        </div>
      </aside>
      <template v-else>
      <section v-if="stage === 'pick'" class="pp-quota" aria-label="PikPak 账号额度">
        <div class="pp-quota-row">
          <span class="pp-quota-title">账号额度</span>
          <span class="pp-quota-item" title="PikPak 传输额度按自然月统计">本月传输 <b v-if="quota.transfer">{{ size(quota.transfer.used) }} / {{ size(quota.transfer.limit) }}</b><b v-else>{{ quota.loading ? '读取中…' : '—' }}</b><progress v-if="quotaTransferPercent != null" :value="quotaTransferPercent" max="100" aria-label="本月传输额度已用比例"/></span>
          <span class="pp-quota-item" title="当前网盘已用空间，不是流量">网盘空间 <b v-if="quota.space">{{ size(quota.space.used) }} / {{ size(quota.space.limit) }}</b><b v-else>{{ quota.loading ? '读取中…' : '—' }}</b></span>
          <span v-if="quota.space && quota.space.trash != null" class="pp-quota-item" title="回收站中的文件仍占用网盘空间">回收站 <b>{{ size(quota.space.trash) }}</b></span>
          <span class="pp-quota-item pp-quota-today" :class="{ 'pp-quota-over': quotaDailyOver }" :title="quotaDailyOver ? '今日下载额度已用完：PikPak 个人云盘取链会报 daily_download_size_exceeded，等每日额度重置后再试' : 'PikPak 每日下行下载用量，不等于网盘空间或本月传输额度'">今日下载
            <template v-if="quota.daily && quota.daily.limit === 0"><b>无每日上限</b></template>
            <template v-else-if="quota.daily && quota.daily.limit != null"><b>{{ size(quota.daily.used) }} / {{ size(quota.daily.limit) }}</b><progress v-if="quotaDailyPercent != null" :value="quotaDailyPercent" max="100" aria-label="今日下载额度已用比例"/><em v-if="quotaDailyOver">已超限</em></template>
            <template v-else-if="quota.daily && quota.daily.used != null"><b>已用 {{ size(quota.daily.used) }}</b></template>
            <template v-else><b>{{ quota.loading ? '读取中…' : '—' }}</b></template>
          </span>
          <button v-if="service.emptyTrash" class="pp-link" :disabled="trashBusy" title="用户手动操作：永久清空整个回收站，包括手动删除的文件" @click="clearTrash">{{ trashBusy ? '清空中…' : '清空回收站' }}</button>
          <button class="pp-link pp-quota-refresh" :disabled="quota.loading" @click="refreshQuota(false)">{{ quota.loading ? '刷新中' : '刷新额度' }}</button>
        </div>
        <p v-if="quota.error" class="pp-quota-error">{{ quota.error }}</p>
        <p v-else class="pp-quota-note">本月传输按自然月统计；今日下载读取账号接口的每日下行用量，超限后取链会报额度不足。<template v-if="quotaDailyReset"> {{ quotaDailyReset }}。</template><template v-if="quota.updatedAt"> · {{ quota.updatedAt }} 更新</template></p>
      </section>
      <template v-if="stage === 'pick'">
        <div class="pp-tools">
          <div class="pp-tabs">
            <button :aria-pressed="view === 'directory'" @click="switchView('directory')">当前目录</button>
            <button :aria-pressed="view === 'selected'" @click="switchView('selected')">已选 <b>{{ selected.size }}</b></button>
          </div>
          <label class="pp-search"><Icon name="search" :size="17"/><input v-model="query" aria-label="搜索名称" type="search" placeholder="搜索名称"></label>
          <select v-model="sort" aria-label="排序"><option value="default">默认排序</option><option value="name">名称升序</option><option value="size">大小降序</option><option value="date">最近修改</option></select>
        </div>
        <div class="pp-path">
          <template v-if="view === 'directory'">
            <div class="pp-crumbs">
              <button v-if="trail.length > 1" class="pp-icon" aria-label="上一级" @click="navigate(null, trail.length - 2)"><Icon name="back"/></button>
              <template v-for="(part, i) in trail" :key="part.id"><Icon v-if="i" name="next" :size="13"/><button :disabled="i === trail.length - 1" :title="part.name" @click="navigate(null,i)">{{ part.name }}</button></template>
            </div>
            <button class="pp-icon" aria-label="重新加载目录" title="重新加载目录" :disabled="loading" @click="load(true)"><Icon name="refresh" :size="16"/></button>
          </template>
          <template v-else><span>本次清单 · 不改变网盘勾选</span><button class="pp-link" :disabled="!selected.size" @click="selected.clear()">清空已选</button></template>
        </div>
        <div class="pp-options">
          <label v-if="view === 'directory'"><input type="checkbox" :checked="all" :indeterminate="checked > 0 && !all" :disabled="!visible.length" @change="toggleAll">{{ query || hasFilter ? '全选筛选结果' : '全选已加载' }} ({{ visible.length }})</label>
          <span v-else>已选 {{ selected.size }} 项</span>
          <label><input v-model="filter.video" type="checkbox">仅视频</label>
          <select v-model="filter.min" aria-label="最小文件大小"><option :value="0">不限大小</option><option v-for="n in [10,100,500]" :key="n" :value="n">≥ {{ n }} MB</option></select>
        </div>
        <div v-if="hasFilter" class="pp-note">筛选条件也适用于文件夹内的文件。扫描后确认最终清单。<button class="pp-link" @click="clearFilter">重置</button></div>
        <div v-if="missing || error" role="alert" class="pp-alert">{{ error || (missing + ' 项未匹配，请重试或在已选中移除') }}<button class="pp-link" :disabled="loading" @click="missing ? retryRoot() : load(true)">重试</button></div>
        <div ref="list" class="pp-scroll" :aria-busy="loading">
          <div v-if="loading" class="pp-note" role="status">正在读取目录…</div>
          <div v-for="row in visible" :key="row.id" class="pp-row" :class="{ picked: selected.has(row.id) && view !== 'selected' }">
            <input v-if="view === 'directory'" type="checkbox" :aria-label="'选择 ' + row.name" :checked="selected.has(row.id)" @change="toggle(row)">
            <Icon :name="isFolder(row) ? 'folder' : isVideo(row) ? 'video' : 'file'" :size="23"/>
            <button v-if="isFolder(row) && view === 'directory'" class="pp-name" :title="row.name" @click="navigate(row)">{{ row.name }} <Icon name="next" :size="14"/></button>
            <span v-else class="pp-name" :title="row.name">{{ row.name }}</span>
            <span class="pp-size">{{ row.missing ? '待确认' : rowSize(row) }}</span>
            <button v-if="view === 'selected'" class="pp-icon" :aria-label="'移除 ' + row.name" @click="remove(row)"><Icon name="close" :size="16"/></button>
          </div>
          <div v-if="!visible.length && !loading" class="pp-empty"><Icon name="folder" :size="40"/>{{ query || (hasFilter && rows.length && view === 'directory') ? '没有符合条件的项目' : view === 'selected' ? '尚未选择文件' : error ? '目录读取失败' : '此目录为空' }}<button v-if="query || hasFilter" class="pp-link" @click="clearFilter(); query = ''">清除筛选</button><button v-else-if="view === 'selected'" class="pp-link" @click="switchView('directory')">浏览当前目录</button></div>
        </div>
      </template>
      <div v-else-if="stage === 'review'" class="pp-body">
        <div class="pp-heading"><button class="pp-icon" aria-label="返回选择" @click="back"><Icon name="back"/></button><h3>{{ plan.failed.length ? '目录扫描不完整' : '确认文件清单' }}</h3><span>本次推送 {{ selection.items.length }} 个文件 · {{ size(selection.size) }}</span></div>
        <p v-if="plan.failed.length" class="pp-alert">以下目录未能完整读取，尚未提交任何文件。</p>
        <div v-if="!plan.failed.length" class="pp-options pp-review"><span>共 {{ plan.items.length }} 个文件 · 已选 {{ selection.items.length }} 个<template v-if="selection.items.length < plan.items.length"> · 取消勾选 {{ plan.items.length - selection.items.length }} 个</template></span></div>
        <div v-if="suggestions && plan.items.length" class="pp-smart-info"><strong><Icon name="sparkle" :size="16"/>智能选片</strong><span title="排除非视频、疑似推广和小于 100 MB 的文件，再按同目录大小与分集、分段名称判断">{{ selection.bulk.length ? '按目录推荐 ' + selection.bulk.length + ' 个视频，可手动改选' : '没有推荐项，可手动勾选' }}</span><button class="pp-link" :aria-pressed="onlyPicked" @click="onlyPicked = !onlyPicked">{{ onlyPicked ? '显示全部' : '只看已选' }} ({{ onlyPicked ? plan.items.length : selection.items.length }})</button></div>
        <BatchFilter v-if="!plan.failed.length && plan.items.length" :selection="selection"/>
        <p v-if="sharePage && !plan.failed.length && plan.items.length" class="pp-note pp-temp-note"><b>直链优先：</b>登录和匿名都先抓取分享直链，不预先转存。推送成功后若 Aria2 明确报告下载失败（不论错误类型，包括 HTTP 416、403 或 No URI available），后台会自动临时转存一次、改用个人云盘直链并重推一次；恢复后仍失败就停止自动重试并回收临时文件。结果页仍可手动“用临时转存重试”。</p>
        <p v-if="plan.skipped" class="pp-note">筛选已排除 {{ plan.skipped }} 个文件</p>
        <div class="pp-scroll">
          <div v-for="f in plan.failed" :key="f.name" class="pp-row"><span class="pp-name">{{ f.name }}</span><span class="pp-danger">{{ f.reason }}</span></div>
          <div v-if="onlyPicked && !reviewRows.length" class="pp-empty">当前没有勾选文件<button class="pp-link" @click="onlyPicked = false">查看全部文件</button></div>
          <div v-for="f in reviewRows" :key="f.id" class="pp-row" :class="{ 'pp-skipped': !selection.checked(f) }">
            <input type="checkbox" :aria-label="'本次推送 ' + f.name" :checked="selection.checked(f)" :disabled="!selection.enabled.has(f.id) || !!plan.failed.length" @change="selection.toggle(f, $event.target.checked)">
            <Icon :name="isVideo(f) ? 'video' : 'file'"/>
            <span class="pp-name" :title="[...f.path,f.name].join('/')">{{ [...f.path,f.name].join('/') }}</span>
            <span v-if="selection.available.has(f.id) && !selection.enabled.has(f.id)" class="pp-new">关键词排除</span>
            <span v-else-if="suggestions && selection.available.has(f.id)" class="pp-reason" :class="{ 'pp-suggested': selection.checked(f) }">{{ smartReason(f) }}</span>
            <span class="pp-size">{{ size(f.size) }}</span>
          </div>
          <div v-if="!plan.items.length && !plan.failed.length" class="pp-empty">没有可提交的文件，请返回调整选择或筛选条件。</div>
        </div>
      </div>
      <div v-else-if="stage === 'result'" class="pp-body">
        <div class="pp-heading" role="status"><h3>提交结果</h3><span>推送成功 {{ result.succeeded.length }} · 推送失败 {{ result.failed.length }}<template v-if="result.unsent.length"> · 尚未提交 {{ result.unsent.length }}</template><template v-if="directSubmittedCount"> · 直链 {{ directSubmittedCount }}</template><template v-if="tempSubmittedCount"> · 临时转存 {{ tempSubmittedCount }}</template></span></div>
        <p class="pp-note">直链任务被 Aria2 报告下载失败时，不论错误原因都会自动临时转存一次并重新推送一次；恢复后的任务仍失败不再自动重试；尚未提交或推送失败的项目可手动“用临时转存重试”。下载完成或确认失败后会按规则回收本次任务创建的临时目录和文件；回收站有其它内容时只精确清理本次对象，不会删除网盘原有文件。</p>
        <div v-if="sharePage && (batch.active || failedVideos.length)" class="pp-temp-batch">
          <div class="pp-temp-batch-text">
            <strong v-if="batch.active">批量临时转存 {{ batch.index }}/{{ batch.total }}<template v-if="batch.waiting"> · 等待清理临时副本</template><template v-else> · 正在处理</template></strong>
            <strong v-else>失败视频 {{ failedVideos.length }} 个</strong>
            <span v-if="batch.active" class="pp-temp-batch-name" :title="batch.current">{{ batch.current }}</span>
            <span v-else>把所有失败视频逐个转存并推送；任意时刻只保留一份临时副本，超过 6 GB 也不会同时占满。</span>
          </div>
          <button v-if="batch.active" class="pp-secondary" @click="batch.cancel = true">停止后续</button>
          <button v-else class="pp-secondary pp-retry-temp" :disabled="retrying.size > 0 || checking" @click="retryAllWithTemp"><Icon name="sparkle" :size="14"/>一键临时转存全部（{{ failedVideos.length }}）</button>
        </div>
        <BatchFilter v-if="result.unsent.length" :selection="retrySelection" retry :checking="checking" @check="checkLinks"/>
        <div class="pp-scroll">
          <div v-for="f in outcomes" :key="f.id" class="pp-row pp-outcome">
            <Icon :name="isVideo(f) ? 'video' : 'file'"/>
            <span class="pp-name" :title="[...(f.path || []), f.name].join('/')">{{ f.name }}</span>
            <span v-if="f.reason" class="pp-danger pp-result-note" :title="f.reason">推送失败：{{ f.reason }}</span>
            <span v-else class="pp-ok">推送成功<template v-if="sharePage"> · {{ f.temp ? '临时转存' : '直链下载' }}</template></span>
            <button v-if="f.reason && sharePage && isVideo(f)" class="pp-secondary pp-retry-temp" :disabled="batch.active || retrying.size > 0 || stage === 'sending' || checking" @click="retryWithTemp(f)"><Icon name="sparkle" :size="14"/>{{ retrying.has(f.id) ? '转存重试中…' : '用临时转存重试' }}</button>
          </div>
          <div v-if="!outcomes.length && !result.unsent.length" class="pp-empty"><Icon name="check" :size="36"/>下载器已接收全部任务</div>
        </div>
      </div>
      <div v-else class="pp-empty" role="status">
        <h3>{{ stage === 'scan' ? '正在扫描目录' : '正在提交到 ' + downloader }}</h3>
        <template v-if="stage === 'scan'">已扫描 {{ progress.scanned }} 个文件夹，找到 {{ progress.found }} 个文件<span class="pp-name">{{ progress.name }}</span></template>
        <template v-else><progress :value="percentage" max="100"/>{{ percentage }}% · 推送成功 {{ progress.accepted }} · 推送失败 {{ progress.failed }}</template>
      </div>
      <p v-if="notice" class="pp-note" role="status">{{ notice }}</p>
      <footer class="pp-foot">
        <div class="pp-summary"><strong v-if="stage === 'pick' && !selected.size && visible.length">智能选片范围 · 当前 {{ visible.length }} 项及子目录</strong><strong v-else-if="stage === 'pick'">已选 {{ selected.size }} 项 <span v-if="selected.size">· {{ estimateLabel }}</span></strong><span class="pp-target" :title="config.path"><Icon name="drive" :size="15"/>{{ config.path || downloader + ' 默认目录' }}</span></div>
        <button v-if="stage === 'pick'" class="pp-smart" :disabled="loading || !!error || !!missing || !smartScope.length" :title="(selected.size ? '扫描已选项目' : '扫描当前列表') + '（含子目录），按大小和名称预选视频，确认后才推送'" @click="prepare(true)"><Icon name="sparkle" :size="17"/>智能选片</button>
        <button v-if="stage === 'pick'" class="pp-primary" :disabled="!selected.size || !!missing" @click="prepare()">下一步 <Icon name="next" :size="16"/></button>
        <button v-else-if="stage === 'scan'" class="pp-secondary" @click="back">取消扫描</button>
        <template v-else-if="stage === 'review'">
          <button v-if="plan.failed.length" class="pp-primary" @click="prepare(smart)">重新扫描</button>
          <button v-else-if="!plan.items.length" class="pp-secondary" @click="back">返回选择</button>
          <button v-else-if="!selection.items.length" class="pp-primary" disabled>未选择文件</button>
          <button v-else-if="!config.host" class="pp-primary" @click="settings = true">配置下载器</button>
          <button v-else class="pp-primary" @click="submit()"><Icon name="send" :size="16"/>推送 {{ selection.items.length }} 个文件</button>
        </template>
        <button v-else-if="stage === 'sending'" class="pp-secondary" :disabled="stopping" @click="stopping = true">{{ stopping ? '等待在途请求结束' : '停止后续推送' }}</button>
        <template v-else-if="stage === 'result'">
          <button v-if="result.unsent.length" class="pp-primary" :disabled="checking || !retrySelection.items.length" @click="submit(true)">提交所选 ({{ retrySelection.items.length }})</button>
          <button class="pp-secondary" :disabled="checking || retrying.size > 0" @click="dismiss">完成</button>
        </template>
      </footer>
      </template>
    </template>
  </dialog>
</template>
