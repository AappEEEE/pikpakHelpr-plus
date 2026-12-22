import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { isFolder } from '../utils/queue.js'
import { describe, folderStatus, historyScope, isSent, needsCheck, reconcile, recordFor, retryable } from '../utils/history.js'

// 历史记录负责把 Aria2 任务映射回云盘文件；416 恢复的细节统一由 service.recovery 管理。
// 这里只读恢复任务快照，不再自行修复、取链或清理，因此不会出现两套清理逻辑互相覆盖。
export function useHistory(source, service, config, stage, rows, chosen, trail) {
  const { readHistory, saveHistory, canPersist } = service.storage
  const records = shallowRef(new Map())
  const tasks = shallowRef(new Map())
  const candidates = shallowRef(new Map())
  const members = shallowRef(new Map())
  const cached = shallowRef([])
  const scanned = shallowRef([])
  const syncing = ref(false)
  const warning = ref('')
  const offline = ref(false)
  const syncTime = ref('')
  const owner = ref(source.scope)
  const key = computed(() => {
    try { return historyScope(owner.value, config.value.host) } catch { return '' }
  })
  const storageNote = computed(() => warning.value || (!config.value.host ? '' :
    !key.value ? '无法识别账号，本次仅保留临时记录。' :
    !canPersist ? '当前油猴缺少存储权限，记录仅在本页有效。请更新安装脚本。' : ''))
  const known = computed(() => {
    const files = new Map()
    for (const r of [...cached.value, ...rows.value, ...chosen.value, ...scanned.value]) {
      if (!isFolder(r) && !r.missing) files.set(r.id, r)
    }
    return files
  })
  let serial = 0, cacheRun = 0, pending, disposed = false
  const ignored = new Set()

  function reload() {
    if (!key.value || warning.value) return
    try { records.value = readHistory(key.value) }
    catch { warning.value = '读取推送记录失败，当前仅显示本次结果。' }
  }
  function commit(updates) {
    if (!updates.size) return
    const next = new Map(records.value)
    for (const [id, record] of updates) next.set(id, record)
    records.value = next
    if (!warning.value) {
      try { saveHistory(key.value, next) }
      catch { warning.value = '历史记录写入失败，本次结果仅在当前窗口保留。' }
    }
  }
  function match() {
    if (!config.value.host) return
    reload()
    const files = [...known.value.values()].filter(item => !ignored.has(item.id))
    const result = reconcile(files, records.value, tasks.value, config.value)
    candidates.value = result.candidates
    commit(result.changes)
  }

  function sync() {
    if (!config.value.host || disposed) return
    if (pending) return pending
    const request = ++serial
    const stale = () => disposed || request !== serial
    syncing.value = true
    pending = (async () => {
      try {
        // App 的后台定时器也调用同一个同步入口；并发调用会复用 manager 的 running promise。
        if (service.recovery?.sync) await service.recovery.sync()
        if (stale()) return
        const incoming = await service.tasks(config.value, stale)
        if (stale()) return
        tasks.value = incoming
        offline.value = false
        match()
        syncTime.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      } catch {
        if (!stale()) offline.value = true
      } finally {
        if (!stale()) { pending = null; syncing.value = false }
      }
    })()
    return pending
  }
  watch([key, config], () => {
    serial++
    pending = null
    records.value = new Map()
    tasks.value = new Map()
    candidates.value = new Map()
    ignored.clear()
    syncing.value = offline.value = false
    warning.value = syncTime.value = ''
    reload()
    sync()
  }, { immediate: true, flush: 'sync' })
  watch(rows, async list => {
    if (!owner.value) {
      const id = list.find(r => r.user_id)?.user_id
      if (id) owner.value = 'drive:' + id
    }
    const run = ++cacheRun
    const stop = () => disposed || run !== cacheRun
    cached.value = []
    const folders = list.filter(isFolder)
    try {
      const result = await source.cachedChildren(folders, stop)
      if (!stop()) cached.value = result
    } catch { /* 缓存缺失仍可手动核对 */ }
  }, { immediate: true })
  watch(known, () => { if (stage.value !== 'sending') match() })
  watch(rows, () => {
    const current = trail.value.at(-1)?.id
    if (!current || !members.value.has(current)) return
    // 子目录重新加载后，之前扫描的祖先计数可能过期。
    const next = new Map(members.value)
    for (const part of trail.value) next.delete(part.id)
    members.value = next
  })
  const interval = setInterval(() => {
    if (!document.hidden && !['scan', 'sending'].includes(stage.value) && !offline.value) sync()
  }, 10000)
  onScopeDispose(() => { disposed = true; clearInterval(interval) })

  function remember(scan) {
    if (scan.failed.length) {
      members.value = new Map()
      return
    }
    const next = new Map(members.value)
    for (const [id, ids] of scan.members) next.set(id, ids)
    members.value = next
    const all = new Map(scanned.value.map(r => [r.id, r]))
    for (const r of scan.allFiles) all.set(r.id, r)
    scanned.value = [...all.values()]
    match()
  }

  // 把 recovery job 投影成旧界面仍在读取的 record.repair 字段。快照只用于显示，
  // 不属于恢复状态本身，也不写入历史存储。
  function withRecovery(record, job, base) {
    if (job?.phase === 'abandoned') {
      const prior = record?.repair || {}
      const ownId = job.ownId || prior.ownId || ''
      const warning = job.cancelWarning || ''
      const repair = {
        ...prior, ownId, state: 'failed', abandoned: true, cleanupError: '',
        message: warning ? '任务已放弃，但下载器取消未确认：' + warning : '已放弃任务，本次临时对象已回收'
      }
      const effective = record
        ? { ...record, gid: job.currentGid || record.gid, repair }
        : record
      const view = describe(effective, tasks.value, offline.value)
      return {
        ...view,
        state: 'failed',
        label: warning ? '已放弃 · 下载器取消待核对' : '已放弃',
        record: effective
      }
    }
    if (!job || job.phase === 'watching') return base
    const prior = record?.repair || {}
    const ownId = job.ownId || prior.ownId || ''
    const hasTemp = Boolean(ownId || job.manualRestore || job.containerId)
    if (!hasTemp && !['restoring', 'repush_pending', 'downloading', 'cleaning', 'needs_review'].includes(job.phase)) return base
    let repair
    if (job.phase === 'done') {
      repair = { ...prior, ownId, state: 'cleaned', cleanupDoneAt: job.updatedAt, cleanupError: '', message: '下载完成，本次临时文件已清理' }
    } else if (job.phase === 'failed') {
      repair = { ...prior, ownId, state: 'failed', cleanupError: '', message: job.lastError || '恢复下载失败' }
    } else if (job.phase === 'needs_review') {
      repair = { ...prior, ownId, state: 'failed', cleanupError: job.lastError || '自动恢复需要人工核对', message: job.lastError || '' }
    } else if (job.phase === 'cleaning') {
      repair = { ...prior, ownId, state: 'cleaning', message: '正在清理本次临时文件' }
    } else if (job.phase === 'downloading') {
      // 已改用个人云盘直链重推：让进度、完成和下载失败沿用正常的任务状态文案。
      repair = { ...prior, ownId, state: 'restored', message: '已从个人云盘重新推送，等待下载完成' }
    } else {
      repair = { ...prior, ownId, state: 'repairing', message: '正在自动恢复下载链接' }
    }
    const effective = record
      ? { ...record, gid: job.currentGid || record.gid, repair }
      : record
    const view = describe(effective, tasks.value, offline.value)
    if (['restoring', 'repush_pending', 'cleaning'].includes(job.phase)) {
      view.label = job.phase === 'cleaning' ? '正在清理临时文件' : '正在自动修复链接'
    }
    return { ...view, record: effective }
  }

  function fileStatus(id) {
    const record = records.value.get(id)
    const possible = candidates.value.get(id)
    const job = service.recovery?.jobFor?.(id) || null
    if (ignored.has(id) && record?.status === 'uncertain') {
      return withRecovery(record, job, describe(null, tasks.value))
    }
    if (possible?.length && !ignored.has(id)) {
      const hint = possible.length === 1 ? describe(possible[0], tasks.value, offline.value).label : ''
      return {
        state: 'possible', label: '疑似已推送' + (hint ? ' · ' + hint : ''),
        possible, record, temp: Boolean(record?.repair?.ownId),
        direct: describe(record, tasks.value, offline.value).direct
      }
    }
    return withRecovery(record, job, describe(record, tasks.value, offline.value))
  }
  const parentPending = computed(() => {
    const pending = new Set()
    for (const [id] of candidates.value) {
      const file = known.value.get(id)
      if (file?.parent_id && !ignored.has(id)) pending.add(file.parent_id)
    }
    for (const entry of records.value.values()) {
      if (entry.status === 'uncertain' && !ignored.has(entry.id)) for (const id of entry.parents) pending.add(id)
    }
    return pending
  })
  const parentHistory = computed(() => {
    const seen = new Set()
    for (const record of records.value.values()) {
      if (isSent(record.status)) for (const id of record.parents) seen.add(id)
    }
    return seen
  })
  function status(row) {
    if (!isFolder(row)) return fileStatus(row.id)
    if (!members.value.has(row.id) && parentPending.value.has(row.id)) {
      return { state: 'uncertain', label: '有待核对项' }
    }
    return folderStatus(members.value.get(row.id), id => fileStatus(id).state, parentHistory.value.has(row.id))
  }
  function category(row) {
    const { state } = status(row)
    if (row.missing) return 'check'
    if (state === 'error' || state === 'removed') return 'failed'
    if (needsCheck(state)) return 'check'
    if (state === 'history') return 'sent'
    if (['unknown', 'empty'].includes(state)) return 'folder'
    if (state === 'partial') return 'partial'
    return retryable(state) ? 'new' : 'sent'
  }
  function mark(row, task) {
    reload()
    if (task && [...records.value.values()].some(r => r.id !== row.id && r.gid === task.gid)) {
      match()
      return
    }
    const previous = records.value.get(row.id)
    const record = recordFor(row, config.value, task?.gid || '', task?.status || 'accepted', 'manual', task?.path)
    if (previous?.repair?.ownId && task?.gid) {
      record.repair = {
        state: 'restored', ownId: previous.repair.ownId, gids: [task.gid], forGid: task.gid,
        message: '已核对任务，保留临时副本以等待完成后清理'
      }
    }
    commit(new Map([[row.id, record]]))
    ignored.delete(row.id)
    match()
  }
  function allow(row) {
    // 仅本次忽略疑似旧任务，不会删除 Aria2 任务。
    ignored.add(row.id)
    candidates.value = new Map(candidates.value)
  }
  async function send(row, destination) {
    const result = await service.send(row, destination)
    const gid = typeof result === 'string' ? result : result?.gid
    const ownId = typeof result === 'object' ? result?.ownId || '' : ''
    // 先保留 RPC 回执。存储失败不会把已接收的任务误列为可重试。
    reload()
    ignored.delete(row.id)
    if (!gid) throw new Error('下载器未返回任务编号')
    const record = recordFor(row, destination, gid, 'accepted')
    record.sourceKind = String(owner.value).startsWith('share:') ? 'share' : 'drive'
    record.shareId = record.sourceKind === 'share' ? String(owner.value).slice(6) : ''
    if (ownId) {
      record.repair = {
        state: 'restored', ownId, gids: [gid], forGid: gid,
        message: '已转存临时副本并交给下载器，完成后永久删除副本', at: Date.now(), updatedAt: Date.now()
      }
    }
    const trailIds = trail.value.map(p => p.id).filter(id => id && id !== 'recent')
    if (trailIds.includes(row.parent_id)) {
      record.parents = [...new Set([...record.parents, ...trailIds.slice(0, trailIds.indexOf(row.parent_id) + 1)])]
    }
    commit(new Map([[row.id, record]]))
    return { gid, ownId }
  }
  return { status, category, remember, sync, syncing, syncTime, offline, storageNote, mark, allow, send, key }
}
