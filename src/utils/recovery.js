import { LOG_LABELS, redactLog } from './log.js'
import { validHttpUrl } from './downloadLink.js'

export const RECOVERY_LIMITS = Object.freeze({
  // 一次自动恢复 = 转存一次 + 取链一次 + 重推一次。任何一步失败都不再自动重来；
  // 下载完成后仍可能遇到短暂的云盘波动，因此独立的对象清理保留三次机会。
  restore: 1,
  link: 1,
  repush: 1,
  cleanup: 3,
  missing: 3,
  trashPolls: 4,
  retryDelayMs: 8000,
  trashPollMs: 750,
  maxJobs: 60,
  maxLogs: 80
})

export const RECOVERY_PHASES = {
  watching: '监控直链任务',
  restoring: '临时转存中',
  repush_pending: '等待云盘重推',
  downloading: '监控恢复任务',
  cleaning: '清理临时文件',
  needs_review: '需人工核对',
  failed: '恢复失败',
  abandoned: '已放弃',
  done: '已完成'
}

const PHASES = new Set(Object.keys(RECOVERY_PHASES))
const TERMINAL = new Set(['needs_review', 'failed', 'abandoned', 'done'])
const CANCELLABLE = new Set(['watching', 'restoring', 'repush_pending', 'downloading'])
const isTerminal = job => TERMINAL.has(job?.phase)
const shortId = value => String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 10) || '—'
const errorText = error => redactLog(error?.message || error || '未知错误')
const notFound = error => /not.?found|not exist|不存在|\b404\b/i.test(errorText(error))
const optionalId = value => typeof value === 'string' && value.trim() ? value.trim() : null
const cleanupTargetOf = job => optionalId(job?.containerId) || optionalId(job?.ownId) || ''

// 只有上一轮已确认没有遗留临时对象时才允许从日志再次手动发起；
// 清理结果不确定（needs_review）或仍在运行时必须先处理原任务，避免叠出多份副本。
export function canRetryRecoveryJob(job) {
  if (!job || !['failed', 'abandoned'].includes(job.phase)) return false
  return job.tempRemoved === true || !cleanupTargetOf(job)
}

export function emptyRecoveryState() {
  return { version: 1, jobs: [], logs: [] }
}

export function normalizeRecoveryState(raw) {
  if (!raw || typeof raw !== 'object') return emptyRecoveryState()
  const jobs = []
  for (const value of Array.isArray(raw.jobs) ? raw.jobs : []) {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id ||
        typeof value.originalGid !== 'string' || !value.originalGid ||
        typeof value.currentGid !== 'string' || !value.currentGid ||
        !PHASES.has(value.phase) || !value.source || typeof value.source !== 'object' ||
        typeof value.source.fileId !== 'string' || !value.source.fileId) continue
    const number = (key, fallback = 0) => Number.isFinite(Number(value[key])) ? Number(value[key]) : fallback
    jobs.push({
      ...value,
      host: typeof value.host === 'string' ? value.host : '',
      shareId: typeof value.shareId === 'string' ? value.shareId : '',
      passCodeToken: typeof value.passCodeToken === 'string' ? value.passCodeToken : '',
      manualRestore: value.manualRestore === true,
      ownId: optionalId(value.ownId),
      containerId: optionalId(value.containerId),
      source: {
        fileId: value.source.fileId,
        name: typeof value.source.name === 'string' ? value.source.name : '',
        size: numberIn(value.source.size),
        path: Array.isArray(value.source.path) ? value.source.path.map(String) : [],
        ancestors: Array.isArray(value.source.ancestors)
          ? value.source.ancestors.filter(id => typeof id === 'string' && id) : []
      },
      restoreAttempts: number('restoreAttempts'),
      linkAttempts: number('linkAttempts'),
      repushAttempts: number('repushAttempts'),
      cleanupAttempts: number('cleanupAttempts'),
      missingCount: number('missingCount'),
      unexpectedFailures: number('unexpectedFailures'),
      baselineTrashEmpty: value.baselineTrashEmpty === true ? true : value.baselineTrashEmpty === false ? false : null,
      stagedInTrash: value.stagedInTrash === true,
      cleanupAction: ['empty', 'purge'].includes(value.cleanupAction) ? value.cleanupAction : '',
      cleanupReason: ['complete', 'failed', 'abandoned'].includes(value.cleanupReason) ? value.cleanupReason : '',
      abandonRequested: value.abandonRequested === true,
      cancelAttempted: value.cancelAttempted === true,
      cancelWarning: typeof value.cancelWarning === 'string' ? redactLog(value.cancelWarning) : '',
      retryOf: typeof value.retryOf === 'string' ? value.retryOf : '',
      lastError: typeof value.lastError === 'string' ? redactLog(value.lastError) : '',
      nextAt: number('nextAt'),
      createdAt: number('createdAt'),
      updatedAt: number('updatedAt')
    })
  }
  const logs = (Array.isArray(raw.logs) ? raw.logs : [])
    .filter(entry => entry && typeof entry === 'object' && typeof entry.message === 'string')
    .map(entry => ({
      at: Number(entry.at) || 0,
      step: typeof entry.step === 'string' && LOG_LABELS[entry.step] ? entry.step : 'error',
      level: ['info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info',
      message: redactLog(entry.message),
      ...(typeof entry.jobId === 'string' ? { jobId: entry.jobId } : {})
    }))
  return { version: 1, jobs, logs }
}

function numberIn(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function defaultId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

// 依赖注入的恢复运行时：不直接接触 GM API / 网络，所有阶段均可独立测试。
export function createRecoveryManager(dependencies) {
  const {
    read, write, api, getConfig, now = Date.now, newId = defaultId,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    logger = console, sink, limits: overrides = {}
  } = dependencies
  const limits = { ...RECOVERY_LIMITS, ...overrides }
  let running = null

  function load() {
    try { return normalizeRecoveryState(read()) } catch { return emptyRecoveryState() }
  }

  function save(state) {
    state.logs = state.logs.slice(-limits.maxLogs)
    const active = state.jobs.filter(job => !isTerminal(job))
    const terminal = state.jobs.filter(job => isTerminal(job))
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
      .slice(-Math.max(0, limits.maxJobs - active.length))
    state.jobs = [...active, ...terminal]
    try { write(state) } catch (error) {
      try { logger?.warn?.('[PikPak助手][自动恢复] 保存恢复状态失败：' + errorText(error)) } catch { /* ignore */ }
    }
  }

  function emit(entry) {
    try { sink?.(entry) } catch { /* 监听到日志失败不影响任务 */ }
    const method = entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : 'info'
    try { logger?.[method]?.('[PikPak助手][' + (LOG_LABELS[entry.step] || entry.step) + '] ' + entry.message) } catch { /* ignore */ }
  }

  function recordLog(jobId, step, message, level = 'info') {
    const state = load()
    const entry = {
      at: now(), step, level, message: redactLog(message),
      ...(jobId ? { jobId } : {})
    }
    state.logs.push(entry)
    save(state)
    emit(entry)
    return entry
  }

  function updateJob(id, patch) {
    const state = load()
    const index = state.jobs.findIndex(job => job.id === id)
    if (index < 0) return null
    const current = state.jobs[index]
    const change = typeof patch === 'function' ? patch(current) : patch
    const next = { ...current, ...change, updatedAt: now() }
    if (isTerminal(next)) {
      next.passCodeToken = ''
      next.nextAt = 0
    }
    state.jobs[index] = next
    save(state)
    return next
  }

  function register(input = {}) {
    const forceRestore = input.forceRestore === true || input.mode === 'restore'
    const gid = typeof input.gid === 'string' ? input.gid.trim() : ''
    const shareId = typeof input.shareId === 'string' ? input.shareId.trim() : ''
    const item = input.item && typeof input.item === 'object' ? input.item : {}
    const fileId = typeof item.id === 'string' ? item.id.trim() : ''
    if ((!gid && !forceRestore) || !shareId || !fileId) return null
    try {
      const state = load()
      if (gid) {
        const existing = state.jobs.find(job => job.originalGid === gid && !job.manualRestore)
        if (existing) return existing
      }
      if (state.jobs.filter(job => !isTerminal(job)).length >= limits.maxJobs) {
        recordLog('', 'error', '自动恢复队列已满，未登记新任务；未对网盘执行任何操作', 'error')
        return null
      }
      const timestamp = now()
      const jobId = newId()
      const originalGid = gid || ('manual-' + shortId(jobId))
      const job = {
        id: jobId,
        originalGid,
        currentGid: originalGid,
        manualRestore: forceRestore,
        retryOf: typeof input.retryOf === 'string' ? input.retryOf : '',
        host: typeof input.host === 'string' ? input.host : '',
        shareId,
        passCodeToken: typeof input.passCodeToken === 'string' ? input.passCodeToken : '',
        source: {
          fileId,
          name: typeof item.name === 'string' ? item.name : '',
          size: numberIn(item.size),
          path: Array.isArray(item.path) ? item.path.map(String) : [],
          ancestors: Array.isArray(item.parents)
            ? item.parents.filter(id => typeof id === 'string' && id && id !== fileId) : []
        },
        phase: forceRestore ? 'restoring' : 'watching',
        ownId: null,
        containerId: null,
        restoreAttempts: 0,
        linkAttempts: 0,
        repushAttempts: 0,
        cleanupAttempts: 0,
        missingCount: 0,
        unexpectedFailures: 0,
        baselineTrashEmpty: null,
        stagedInTrash: false,
        cleanupAction: '',
        cleanupReason: '',
        abandonRequested: false,
        cancelAttempted: false,
        cancelWarning: '',
        tempRemoved: false,
        lastError: '',
        nextAt: 0,
        createdAt: timestamp,
        updatedAt: timestamp
      }
      state.jobs.push(job)
      save(state)
      if (forceRestore) {
        recordLog(job.id, 'restore', '收到显式临时转存请求；将按“独占目录 → 转存 → 个人云盘取链 → 重推 → 下载完成后清理”执行', 'info')
      } else {
        recordLog(job.id, 'push', `已登记直链任务 GID=${shortId(gid)}，下载失败时自动尝试一次临时转存`, 'info')
      }
      return job
    } catch (error) {
      try { logger?.warn?.('[PikPak助手][自动恢复] 登记任务失败：' + errorText(error)) } catch { /* ignore */ }
      return null
    }
  }

  // 仅由用户在恢复日志中显式调用。每次调用开启一个全新的任务及一次尝试预算，
  // 不复用、不修改旧任务；旧任务是否已有遗留对象、当前是否在原分享页均由这里把关。
  function retry(id, input = {}) {
    const state = load()
    const previous = state.jobs.find(job => job.id === id)
    if (!previous) throw new Error('原恢复任务不存在，可能已被清除')
    if (!canRetryRecoveryJob(previous)) {
      if (previous.phase === 'needs_review') throw new Error('上一轮临时对象尚未确认清理，不能再次转存；请先核对原任务')
      if (!isTerminal(previous)) throw new Error('该任务仍在处理中，请等待结束或先放弃原任务')
      throw new Error('当前任务不支持再次手动下载')
    }
    const hasShareId = typeof input.shareId === 'string'
    const shareId = hasShareId ? input.shareId.trim() : previous.shareId
    if (!shareId || shareId !== previous.shareId) throw new Error('请返回该文件的原分享页后再重试')
    const host = optionalId(input.host) || optionalId(previous.host)
    if (!host) throw new Error('下载器配置不可用，请先检查下载器设置')
    if (state.jobs.some(job => !isTerminal(job) && job.shareId === previous.shareId && job.source.fileId === previous.source.fileId)) {
      throw new Error('该文件已有进行中的恢复任务，请等待结束，避免重复转存')
    }
    const job = register({
      forceRestore: true,
      shareId,
      host,
      passCodeToken: typeof input.passCodeToken === 'string' ? input.passCodeToken : '',
      retryOf: previous.id,
      item: {
        id: previous.source.fileId,
        name: previous.source.name,
        size: previous.source.size,
        path: previous.source.path,
        parents: previous.source.ancestors
      }
    })
    if (!job) throw new Error('恢复队列不可用或已满，未创建临时副本')
    recordLog(
      job.id, 'restore',
      `用户手动重新下载（原任务 ${shortId(previous.originalGid)}）；上一轮临时对象已确认回收，本次重新开始且仍只尝试一次`,
      'info'
    )
    return load().jobs.find(item => item.id === job.id) || job
  }

  async function readTrashIds() {
    const values = await api.listTrash()
    if (!Array.isArray(values)) throw new Error('回收站列表格式异常')
    const ids = values.map(value => typeof value === 'string' ? value : value?.id)
    if (ids.some(id => typeof id !== 'string' || !id)) throw new Error('回收站列表包含无法识别的项目')
    return ids
  }

  async function waitForTrash(predicate) {
    let list = []
    for (let index = 0; index < limits.trashPolls; index++) {
      if (index) await sleep(limits.trashPollMs)
      list = await readTrashIds()
      if (predicate(list)) return list
    }
    return list
  }

  function finish(job, phase, patch = {}) {
    return updateJob(job.id, { ...patch, phase }) || { ...job, ...patch, phase }
  }

  function fail(job, message, step = 'restore') {
    const detail = redactLog(message)
    const updated = finish(job, 'failed', { lastError: detail })
    recordLog(job.id, step, detail, 'error')
    return updated
  }

  function markNeedsReview(job, message) {
    const detail = redactLog(message)
    const updated = finish(job, 'needs_review', { lastError: detail })
    recordLog(job.id, 'error', '已停止自动操作，需人工核对：' + detail, 'error')
    return updated
  }

  // 用户明确放弃：先尽力取消本任务在 Aria2 中的活动项，再回收已确认归属于本任务的
  // 独立临时目录/副本。取消结果不确定时照常回收临时对象，但保留明确警告供用户核对。
  async function runAbandon(job, config) {
    if (!CANCELLABLE.has(job.phase)) return job
    let warning = job.cancelWarning || ''
    if (!job.cancelAttempted) {
      try {
        if (typeof api.cancelAria !== 'function') throw new Error('下载器取消接口不可用')
        if (!config?.host) throw new Error('下载器配置不可用')
        const result = await api.cancelAria(config, job)
        const cancelled = Array.isArray(result?.cancelled) ? result.cancelled : []
        warning = result && Array.isArray(result.cancelled)
          ? redactLog(result.warning || '')
          : '下载器未返回可核验的取消结果'
        if (warning) {
          recordLog(job.id, 'abandon', `未能确认停止全部关联下载：${warning}；继续回收本任务的云盘临时对象`, 'warn')
        } else if (cancelled.length) {
          recordLog(job.id, 'abandon', `已取消关联的下载器活动任务 ${cancelled.length} 个，并收到移除回执`, 'info')
        } else {
          recordLog(job.id, 'abandon', '关联的下载器任务已不在活动队列，无需额外取消', 'info')
        }
      } catch (error) {
        warning = redactLog('未能取消下载器关联任务：' + errorText(error))
        recordLog(job.id, 'abandon', warning + '；继续回收本任务的云盘临时对象', 'warn')
      }
      job = updateJob(job.id, { cancelAttempted: true, cancelWarning: warning, lastError: '' }) || job
    }
    const currentAfterPush = load().jobs.find(item => item.id === job.id)
    if (!currentAfterPush) return job
    job = currentAfterPush
    if (!CANCELLABLE.has(job.phase)) return job
    if (cleanupTargetOf(job)) return beginCleanup(job, 'abandoned')
    const done = finish(job, 'abandoned', {
      cleanupReason: 'abandoned', tempRemoved: true, lastError: '', nextAt: 0
    })
    recordLog(
      job.id, 'abandon',
      warning ? '已停止监控并放弃任务；' + warning : '已停止监控并放弃任务；本次未创建临时对象，无需清理云盘',
      warning ? 'warn' : 'info'
    )
    return done
  }

  async function beginCleanup(job, reason, detail = '') {
    const target = cleanupTargetOf(job)
    const isFolder = !!(optionalId(job.containerId) && target === optionalId(job.containerId))
    const label = isFolder ? `本次临时目录 ${shortId(target)}（含副本 ${shortId(job.ownId)}）` : `本次临时副本 ${shortId(target)}`
    if (!target) {
      if (reason === 'complete') {
        const done = finish(job, 'done', { cleanupReason: 'complete', tempRemoved: true, lastError: '' })
        recordLog(job.id, 'download', '直链下载已完成，本次没有临时转存副本，无需清理', 'info')
        return done
      }
      return fail(job, detail || '下载失败，且未创建临时转存副本', 'download')
    }
    recordLog(
      job.id, 'delete',
      reason === 'complete'
        ? `下载已完成，开始清理${label}（仅限本任务创建的独立对象）`
        : reason === 'abandoned'
          ? `用户已放弃任务，开始回收${label}（仅限本任务创建的独立对象）`
        : '恢复下载已终止：' + (detail || '下载器报告下载失败') + `；开始回收${label}`,
      reason === 'complete' || reason === 'abandoned' ? 'info' : 'warn'
    )
    const updated = updateJob(job.id, {
      phase: 'cleaning', cleanupReason: reason, cleanupAttempts: 0, nextAt: 0,
      lastError: reason === 'abandoned' ? '' : detail || job.lastError || ''
    }) || job
    return runCleanup(updated)
  }

  function completeCleanup(job, target, label, mode, foreign = []) {
    const phase = job.cleanupReason === 'complete' ? 'done'
      : job.cleanupReason === 'abandoned' ? 'abandoned' : 'failed'
    const result = finish(job, phase, {
      tempRemoved: true, stagedInTrash: true,
      ...(phase === 'done' || phase === 'abandoned' ? { lastError: '' } : {})
    })
    const outcome = mode === 'empty'
      ? `已自动清空回收站；${label}已清除，无其它项目受影响`
      : `保护性跳过整桶清空${foreign.length ? `（回收站另有 ${foreign.length} 个项目）` : '（清理前回收站非空或状态未知）'}；仅精确永久删除${label}，未触碰任何其它项目`
    recordLog(job.id, 'trash', outcome, mode === 'empty' ? 'info' : 'warn')
    recordLog(
      job.id, 'delete',
      phase === 'done' ? '临时任务清理闭环完成，下载与回收均已确认'
        : phase === 'abandoned' ? '临时对象已回收；任务已按用户请求放弃，下载监控与自动重试已停止'
          : '临时对象已回收；恢复下载未成功，已停止自动重试',
      phase === 'failed' ? 'warn' : 'info'
    )
    return result
  }

  async function runCleanup(job) {
    const target = cleanupTargetOf(job)
    const isFolder = !!(optionalId(job.containerId) && target === optionalId(job.containerId))
    const label = isFolder ? `本次临时目录 ${shortId(target)}` : `本次临时副本 ${shortId(target)}`
    // 最后一道防线：只删除本任务创建时保存的目录/副本独立编号，绝不复用分享文件编号。
    if (!target || target === job.source.fileId) {
      return markNeedsReview(job, '缺少可验证的本次临时目录或副本编号，拒绝清理；原文件不会受影响')
    }
    // 移入回收站时，云端可能同时列出本次目录和其内的本次临时副本。
    // 两者都属于本任务，不能把副本误计成“用户的其它回收站项目”。
    const ownedIds = [...new Set([target, optionalId(job.ownId)])]
      .filter(id => id && id !== job.source.fileId)
    const isOwned = id => ownedIds.includes(id)
    const hasOwned = list => list.some(isOwned)
    const foreignOf = list => [...new Set(list.filter(id => !isOwned(id)))]
    const attempt = (job.cleanupAttempts || 0) + 1
    if (attempt > limits.cleanup) {
      return markNeedsReview(job, `清理重试已达上限 ${limits.cleanup} 次；${label} 未自动清除`)
    }
    job = updateJob(job.id, { phase: 'cleaning', cleanupAttempts: attempt, nextAt: 0 }) || job
    try {
      let before
      try {
        before = await readTrashIds()
      } catch (error) {
        if (job.baselineTrashEmpty === null) {
          job = updateJob(job.id, { baselineTrashEmpty: false }) || { ...job, baselineTrashEmpty: false }
          recordLog(job.id, 'trash', '无法读取清理前回收站，已禁用整桶清空：' + errorText(error), 'warn')
        }
        throw error
      }

      if (job.baselineTrashEmpty === null) {
        const baseline = before.every(isOwned)
        recordLog(
          job.id, 'trash',
          baseline ? '清理前回收站为空；已启用“仅本任务独占时自动清空”保护' : '清理前回收站已有其它项目；将保留它们并仅精确清除本任务对象',
          'info'
        )
        job = updateJob(job.id, { baselineTrashEmpty: baseline }) || { ...job, baselineTrashEmpty: baseline }
      }

      // 上次已经确认入桶并发出清空/永久删除，但响应丢失：回收站已查不到任何本任务对象，视作操作生效。
      if (job.stagedInTrash === true && !hasOwned(before)) {
        recordLog(job.id, 'trash', `回收站中已无${label}（上次${job.cleanupAction === 'empty' ? '清空' : '精确删除'}已生效），确认清理完成`, 'info')
        return completeCleanup(job, target, label, job.cleanupAction || 'purge')
      }

      // 目录已从回收站消失但副本编号仍在：只补删本任务的残留对象，绝不再次清空整桶。
      if (job.stagedInTrash === true && !before.includes(target)) {
        const remaining = before.filter(isOwned)
        recordLog(job.id, 'delete', `上次操作已移除${label}，但回收站仍残留本次临时副本；继续精确删除残留对象`, 'warn')
        job = updateJob(job.id, { stagedInTrash: true, cleanupAction: 'purge' }) || job
        await api.deletePermanently(remaining.length === 1 ? remaining[0] : remaining)
        const after = await waitForTrash(list => !hasOwned(list))
        if (hasOwned(after)) throw new Error('精确删除后仍发现本任务临时对象')
        return completeCleanup(job, target, label, 'purge', foreignOf(after))
      }

      let visible = before
      if (!visible.includes(target)) {
        recordLog(job.id, 'delete', `正在将${label}移入回收站（仅此一个独立编号）`, 'info')
        try {
          await api.trashOwn(target)
          recordLog(job.id, 'delete', `${label} 已请求移入回收站`, 'info')
        } catch (error) {
          if (!notFound(error)) throw error
          recordLog(job.id, 'delete', `${label} 已不在云盘列表中，继续核对回收站`, 'warn')
        }
        visible = await waitForTrash(list => list.includes(target))
        if (!visible.includes(target)) throw new Error('回收站暂未出现本任务临时对象，稍后重试')
      }
      const foreign = foreignOf(visible)

      if (job.baselineTrashEmpty === true && foreign.length === 0) {
        // 在发请求前先持久化暂存态，网络超时后的下一次核对才有据可查。
        job = updateJob(job.id, { stagedInTrash: true, cleanupAction: 'empty' }) || job
        recordLog(job.id, 'trash', `回收站仅包含${label}，开始自动清空回收站`, 'info')
        await api.emptyTrash()
        const after = await waitForTrash(list => !hasOwned(list))
        if (hasOwned(after)) throw new Error('清空回收站后仍发现本任务临时对象')
        return completeCleanup(job, target, label, 'empty')
      } else {
        const why = job.baselineTrashEmpty !== true
          ? '清理前回收站非空或状态未知'
          : `检测到 ${foreign.length} 个非本任务回收站项目`
        job = updateJob(job.id, { stagedInTrash: true, cleanupAction: 'purge' }) || job
        recordLog(job.id, 'trash', `保护性跳过整桶清空（${why}）；仅永久删除${label}`, 'warn')
        await api.deletePermanently(target)
        const after = await waitForTrash(list => !hasOwned(list))
        if (hasOwned(after)) throw new Error('精确删除后仍发现本任务临时对象')
        return completeCleanup(job, target, label, 'purge', foreignOf(after))
      }
    } catch (error) {
      const message = errorText(error)
      if (attempt >= limits.cleanup) {
        return markNeedsReview(
          job,
          `清理步骤已连续失败 ${attempt}/${limits.cleanup} 次：${message}；${label} 未自动清除`
        )
      }
      const updated = updateJob(job.id, {
        lastError: '清理失败：' + message,
        nextAt: now() + limits.retryDelayMs
      }) || job
      recordLog(job.id, 'trash', `清理${label}失败（${attempt}/${limits.cleanup}）：${message}；稍后重试`, 'warn')
      return updated
    }
  }

  async function runRepush(job, config) {
    if (job.abandonRequested) return runAbandon(job, config)
    if (!job.ownId) return markNeedsReview(job, '缺少临时副本编号，无法从个人云盘取链')
    if ((job.repushAttempts || 0) >= limits.repush) {
      return beginCleanup(job, 'failed', `从个人云盘重推已达上限 ${limits.repush} 次，下载仍未完成`)
    }
    const linkAttempt = (job.linkAttempts || 0) + 1
    if (linkAttempt > limits.link) {
      return beginCleanup(job, 'failed', `从个人云盘取链已达上限 ${limits.link} 次`)
    }
    job = updateJob(job.id, { phase: 'repush_pending', linkAttempts: linkAttempt, nextAt: 0 }) || job
    let rawLink
    try {
      rawLink = await api.getOwnDownloadLink(job.ownId)
    } catch (error) {
      const current = load().jobs.find(item => item.id === job.id)
      if (current?.abandonRequested) return runAbandon(current, config)
      if (!current) return job
      job = current
      const message = errorText(error)
      // 每日下载额度要到固定时间才恢复，短时间重试取链不会成功；立即停止重试并回收临时副本，
      // 避免任务虽已失败却继续保留转存文件。额度重置后由用户重新发起临时转存。
      if (error?.dailyDownloadQuota) {
        return beginCleanup(job, 'failed', `今日下载额度已用完（取链 ${linkAttempt}/${limits.link}）：${message}`)
      }
      if (linkAttempt >= limits.link) {
        return beginCleanup(job, 'failed', `从个人云盘取链失败（${linkAttempt}/${limits.link}）：${message}`)
      }
      updateJob(job.id, { lastError: '云盘取链失败：' + message, nextAt: now() + limits.retryDelayMs })
      recordLog(job.id, 'ownLink', `从个人云盘取链失败（${linkAttempt}/${limits.link}）：${message}；稍后重试`, 'warn')
      return job
    }
    const current = load().jobs.find(item => item.id === job.id)
    if (!current) return job
    job = current
    if (job.abandonRequested) return runAbandon(job, config)
    let link
    try {
      link = validHttpUrl(rawLink)
      if (!link) throw new Error('个人云盘响应中未找到可用直链')
    } catch (error) {
      const message = errorText(error)
      if (linkAttempt >= limits.link) {
        return beginCleanup(job, 'failed', `从个人云盘取链失败（${linkAttempt}/${limits.link}）：${message}`)
      }
      updateJob(job.id, { lastError: '云盘取链失败：' + message, nextAt: now() + limits.retryDelayMs })
      recordLog(job.id, 'ownLink', `从个人云盘取链失败（${linkAttempt}/${limits.link}）：${message}；稍后重试`, 'warn')
      return job
    }
    recordLog(job.id, 'ownLink', `已从个人云盘取得临时副本 ${shortId(job.ownId)} 的下载直链`, 'info')

    const pushAttempt = (job.repushAttempts || 0) + 1
    job = updateJob(job.id, { repushAttempts: pushAttempt }) || job
    let gid
    try {
      gid = await api.pushRecovered(config, job, link)
      if (typeof gid !== 'string' || !gid.trim()) {
        throw Object.assign(new Error('Aria2 未返回任务编号'), { uncertain: true })
      }
      gid = gid.trim()
    } catch (error) {
      const message = errorText(error)
      if (error?.uncertain) {
        return markNeedsReview(
          job,
          `重推 Aria2 未收到确定回执（${message}）；为避免重复任务及误删正在下载的临时副本，已停止自动操作`
        )
      }
      const current = load().jobs.find(item => item.id === job.id)
      if (current?.abandonRequested) return runAbandon(current, config)
      if (!current) return job
      job = current
      if (pushAttempt >= limits.repush) {
        return beginCleanup(job, 'failed', `重新推送 Aria2 失败（${pushAttempt}/${limits.repush}）：${message}`)
      }
      updateJob(job.id, {
        phase: 'repush_pending', linkAttempts: 0, lastError: '重推失败：' + message,
        nextAt: now() + limits.retryDelayMs
      })
      recordLog(job.id, 'push', `重新推送失败（${pushAttempt}/${limits.repush}）：${message}；稍后刷新链接重试`, 'warn')
      return job
    }
    const currentAfterPush = load().jobs.find(item => item.id === job.id)
    if (!currentAfterPush) return job
    job = currentAfterPush
    if (gid === job.currentGid) {
      return markNeedsReview(job, 'Aria2 返回了与原失败任务相同的 GID，无法确认新任务已建立')
    }
    if (job.abandonRequested) {
      // 回执已明确给出新 GID：先登记再取消，避免漏掉排队中的任务；不再让它开始新的恢复流程。
      job = updateJob(job.id, { currentGid: gid, repushAttempts: pushAttempt, nextAt: 0 }) || job
      recordLog(job.id, 'push', `重推回执已返回（新 GID=${shortId(gid)}），但用户已放弃此任务；取消关联下载后回收临时对象`, 'warn')
      return runAbandon(job, config)
    }
    const updated = updateJob(job.id, {
      phase: 'downloading', currentGid: gid, linkAttempts: 0, missingCount: 0,
      lastError: '', nextAt: 0
    }) || job
    recordLog(job.id, 'push', `已将个人云盘直链推送到 Aria2，新 GID=${shortId(gid)}（第 ${pushAttempt}/${limits.repush} 次重推）；等待下载完成`, 'info')
    return updated
  }

  async function runRestore(job, config) {
    const attempt = (job.restoreAttempts || 0) + 1
    if (attempt > limits.restore) {
      const limitMessage = `临时转存尝试已达上限 ${limits.restore} 次，已停止自动恢复`
      return cleanupTargetOf(job) ? beginCleanup(job, 'failed', limitMessage) : fail(job, limitMessage, 'restore')
    }
    const trigger = job.lastError || ''
    job = updateJob(job.id, { phase: 'restoring', restoreAttempts: attempt, nextAt: 0, lastError: '' }) || job
    recordLog(
      job.id, 'restore',
      trigger
        ? `${trigger}；开始第 ${attempt}/${limits.restore} 次临时转存（仅转存当前分享文件，本次流程不自动重试）`
        : `开始第 ${attempt}/${limits.restore} 次临时转存（仅转存当前分享文件）`,
      'warn'
    )

    // 转存前先创建本次任务独占的临时目录，并立即持久化它的独立编号。
    // 这样即使后续取链、推送或下载失败，也能只回收本次任务创建的对象。
    if (!optionalId(job.containerId)) {
      recordLog(job.id, 'restore', '正在本人云盘创建本次任务独占的临时目录', 'info')
      let containerId
      try {
        containerId = await api.createTempFolder(job)
      } catch (error) {
        const message = errorText(error)
        if (error?.uncertain) {
          return markNeedsReview(job, `创建临时转存目录结果不确定（${message}）；未获得可核验的目录编号，已停止自动重试`)
        }
        const current = load().jobs.find(item => item.id === job.id)
        if (current?.abandonRequested) return runAbandon(current, config)
        if (!current) return job
        job = current
        if (attempt >= limits.restore) {
          return fail(job, `创建临时转存目录失败（${attempt}/${limits.restore}）：${message}；未转存任何文件`, 'restore')
        }
        updateJob(job.id, { phase: 'restoring', lastError: message, nextAt: now() + limits.retryDelayMs })
        recordLog(job.id, 'restore', `创建临时转存目录失败（${attempt}/${limits.restore}）：${message}；稍后重试`, 'warn')
        return job
      }
      containerId = typeof containerId === 'string' ? containerId.trim() : ''
      if (!containerId || containerId === job.source.fileId) {
        return markNeedsReview(job, '服务端未返回可信的独立临时目录编号，已停止自动操作；未对任何文件执行清理')
      }
      job = updateJob(job.id, { containerId }) || { ...job, containerId }
      recordLog(job.id, 'restore', `已创建并记录本次独占临时目录 ${shortId(containerId)}；后续清理只针对该目录`, 'info')
      const created = load().jobs.find(item => item.id === job.id)
      if (!created) return job
      job = created
      if (job.abandonRequested) return runAbandon(job, config)
    }

    let ownId
    try {
      ownId = await api.startRestore(job)
    } catch (error) {
      const message = errorText(error)
      if (error?.uncertain) {
        return markNeedsReview(
          job,
          `临时转存结果不确定（${message}）；已保留本次临时目录 ${shortId(job.containerId)}，为避免误删或重复转存，已停止自动重试`
        )
      }
      const current = load().jobs.find(item => item.id === job.id)
      if (current?.abandonRequested) return runAbandon(current, config)
      if (!current) return job
      job = current
      if (error?.taskFailed) {
        return beginCleanup(job, 'failed', `临时转存后台任务失败（${attempt}/${limits.restore}）：${message}`)
      }
      if (attempt >= limits.restore) {
        return beginCleanup(job, 'failed', `临时转存失败（${attempt}/${limits.restore}）：${message}`)
      }
      updateJob(job.id, { phase: 'restoring', lastError: message, nextAt: now() + limits.retryDelayMs })
      recordLog(job.id, 'restore', `临时转存失败（${attempt}/${limits.restore}）：${message}；稍后重试`, 'warn')
      return job
    }
    ownId = typeof ownId === 'string' ? ownId.trim() : ''
    if (!ownId) {
      return markNeedsReview(job, `转存响应未返回可验证的独立副本编号；已保留本次临时目录 ${shortId(job.containerId)}，未自动清理`)
    }
    if (ownId === job.source.fileId || ownId === job.containerId) {
      return markNeedsReview(job, '服务端返回的副本编号与原文件或临时目录相同，无法确认为新建副本；已拒绝任何清理操作')
    }
    job = updateJob(job.id, {
      ownId, phase: 'repush_pending', linkAttempts: 0, nextAt: 0, lastError: ''
    }) || job
    recordLog(
      job.id, 'restore',
      `临时转存完成；本次独占临时目录 ${shortId(job.containerId)} 内已确认新副本 ${shortId(ownId)}，原分享文件未被操作`,
      'info'
    )
    const restored = load().jobs.find(item => item.id === job.id)
    if (!restored) return job
    if (restored.abandonRequested) return runAbandon(restored, config)
    job = restored
    return runRepush(job, config)
  }

  async function handleMissing(job) {
    const count = (job.missingCount || 0) + 1
    job = updateJob(job.id, { missingCount: count }) || { ...job, missingCount: count }
    if (count < limits.missing) {
      if (count === 1) recordLog(job.id, 'download', 'Aria2 暂无该任务快照（可能正在同步），继续观察', 'info')
      return job
    }
    if (job.phase === 'watching') {
      return fail(job, `Aria2 中连续 ${count} 次找不到直链任务，停止监控；未触发转存`, 'download')
    }
    return markNeedsReview(job, `Aria2 中连续 ${count} 次找不到恢复任务，无法确认下载成功；已保留临时副本编号且不自动删除`)
  }

  async function observeTask(job, task, config) {
    if (!task) return handleMissing(job)
    if (job.missingCount) job = updateJob(job.id, { missingCount: 0 }) || job
    const status = task.status
    if (status === 'complete') {
      if (job.phase === 'watching') return beginCleanup(job, 'complete')
      recordLog(job.id, 'download', '个人云盘直链任务下载完成（Aria2 状态 complete）', 'info')
      return beginCleanup(job, 'complete')
    }
    if (status === 'error') {
      const message = task.errorMessage || ('Aria2 errorCode=' + (task.errorCode || '未知'))
      if (job.phase === 'watching') {
        // 不尝试判断错误是否值得恢复：直链可能以任何 Aria2 错误中止。每次自动恢复只有这一次机会。
        job = updateJob(job.id, { lastError: 'Aria2 下载失败：' + message }) || job
        return runRestore(job, config)
      }
      return beginCleanup(job, 'failed', '临时转存后的下载仍然失败（不再自动转存或重推）：' + message)
    }
    if (status === 'removed') {
      if (job.phase === 'watching') return fail(job, 'Aria2 任务已被移除，未确认下载失败或成功；为避免重复下载未触发转存', 'download')
      return beginCleanup(job, 'failed', 'Aria2 恢复任务已被移除，无法确认下载成功')
    }
    return job
  }

  async function handleUnexpected(jobId, error) {
    const state = load()
    const job = state.jobs.find(item => item.id === jobId)
    if (!job || isTerminal(job)) return
    const failures = (job.unexpectedFailures || 0) + 1
    const message = errorText(error)
    if (failures >= limits.cleanup) {
      markNeedsReview(job, `连续发生 ${failures} 次未预期错误：${message}`)
      return
    }
    updateJob(job.id, {
      unexpectedFailures: failures,
      lastError: message,
      nextAt: now() + limits.retryDelayMs
    })
  }

  async function processJob(job, tasks, config) {
    if (job.abandonRequested && CANCELLABLE.has(job.phase)) return runAbandon(job, config)
    if (job.phase === 'watching' || job.phase === 'downloading') {
      return observeTask(job, tasks.get(job.currentGid), config)
    }
    if (job.phase === 'restoring') return runRestore(job, config)
    if (job.phase === 'repush_pending') return runRepush(job, config)
    if (job.phase === 'cleaning') return runCleanup(job)
    return job
  }

  function sync() {
    if (running) return running
    const task = (async () => {
      let config
      try { config = getConfig() } catch { return }
      if (!config?.host) return
      const pending = load().jobs.filter(job => !isTerminal(job) && job.host === config.host)
      if (!pending.length) return
      let tasks
      try { tasks = await api.listAriaTasks(config) } catch { return }
      if (!(tasks instanceof Map)) return
      for (const queued of pending) {
        if (now() < (queued.nextAt || 0)) continue
        // 网络等待期间可能有新任务登记或状态变化，处理前重新读取。
        const state = load()
        const job = state.jobs.find(item => item.id === queued.id)
        if (!job || isTerminal(job) || now() < (job.nextAt || 0)) continue
        try {
          await processJob(job, tasks, config)
        } catch (error) {
          await handleUnexpected(job.id, error)
        }
      }
    })()
    const guarded = task.finally(() => { if (running === guarded) running = null })
    running = guarded
    return running
  }

  function snapshot() {
    return load()
  }

  // 只清除已经记录的步骤日志，不改变任务、计数、临时目录编号或任何云盘对象。
  // 先按当前存储重新读取再保存，避免用旧快照覆盖后台刚更新的恢复进度。
  function clearLogs() {
    const state = load()
    const removed = state.logs.length
    if (!removed) return 0
    state.logs = []
    save(state)
    return removed
  }

  // 只清理已经停止的进度卡片。监控、转存、重推、清理中的任务仍是自动清理的唯一线索，
  // 必须保留；需人工核对的任务也属于已停止，但界面会在删除前单独警告编号将不再显示。
  function clearFinishedJobs() {
    const state = load()
    const active = state.jobs.filter(job => !isTerminal(job))
    const removed = state.jobs.length - active.length
    if (!removed) return 0
    state.jobs = active
    save(state)
    return removed
  }

  // 只请求放弃一条任务。先持久化“放弃”标记，同步/显式推进正在等待的回执返回后会
  // 重读该标记；此处再等待前一个临界区结束，避免两套流程并行写同一任务。
  async function abandon(id) {
    if (typeof id !== 'string' || !id) throw new Error('缺少恢复任务编号')
    const existing = load().jobs.find(item => item.id === id)
    if (!existing) throw new Error('恢复任务不存在，可能已被清空')
    if (isTerminal(existing)) return existing
    if (existing.phase === 'cleaning') {
      throw new Error('临时文件正在回收，不能放弃此任务；请等待清理结果')
    }
    if (!CANCELLABLE.has(existing.phase)) {
      throw new Error('当前恢复阶段不支持放弃，请查看进度')
    }
    if (!existing.abandonRequested) {
      updateJob(id, { abandonRequested: true, nextAt: 0, lastError: '' })
      recordLog(id, 'abandon', '用户请求放弃此任务：将取消关联的活动下载，并只回收本任务创建的临时对象', 'warn')
    }
    const previous = running
    const task = (async () => {
      if (previous) {
        try { await previous } catch { /* 前一轮错误由其自身处理，之后重读最新状态 */ }
      }
      const job = load().jobs.find(item => item.id === id)
      if (!job) throw new Error('恢复任务不存在，可能已被清空')
      if (isTerminal(job) || !job.abandonRequested) return job
      let config = null
      try { config = getConfig() } catch { /* 配置不可用时仍可回收已登记的云盘临时对象 */ }
      return runAbandon(job, config)
    })()
    const guarded = task.finally(() => { if (running === guarded) running = null })
    running = guarded
    return guarded
  }

  // 供“先转存再下载”和结果页显式重试等待新 GID。所有阶段仍复用 sync 的
  // 同一状态机与上限；下载完成后的清理继续由后台 sync 负责，不在 UI 线程长等。
  async function advance(id) {
    if (typeof id !== 'string' || !id) throw new Error('缺少恢复任务编号')
    const maxSteps = limits.restore * 2 + limits.repush * 3 + limits.link + limits.cleanup * 2 + 16
    for (let step = 0; step < maxSteps; step++) {
      let job = load().jobs.find(item => item.id === id)
      if (!job) throw new Error('恢复任务不存在，可能已被清理')
      if (job.phase === 'downloading') return job
      if (isTerminal(job)) {
        if (job.phase === 'abandoned') {
          throw new Error(job.cancelWarning ? '任务已放弃，但下载器取消状态待核对：' + job.cancelWarning : '任务已放弃，临时对象清理已完成')
        }
        throw new Error(job.lastError || (job.phase === 'done' ? '恢复任务已结束' : '恢复任务未成功完成'))
      }
      if ((job.nextAt || 0) > now()) await sleep(job.nextAt - now())
      const beforeUpdated = job.updatedAt
      const beforePhase = job.phase
      await sync()
      job = load().jobs.find(item => item.id === id)
      if (!job) throw new Error('恢复任务不存在，可能已被清理')
      if (job.phase === 'downloading') return job
      if (isTerminal(job)) {
        if (job.phase === 'abandoned') {
          throw new Error(job.cancelWarning ? '任务已放弃，但下载器取消状态待核对：' + job.cancelWarning : '任务已放弃，临时对象清理已完成')
        }
        throw new Error(job.lastError || '恢复任务未成功完成')
      }
      if (job.updatedAt === beforeUpdated && job.phase === beforePhase) {
        // 读取 Aria2 失败时 sync 会静默返回；显式操作有限次等待，不无限轮询。
        await sleep(Math.min(limits.trashPollMs || 750, 1000))
      }
    }
    throw new Error('恢复任务未在限定步数内完成，已保留状态并交由后台按上限继续')
  }

  return { register, sync, snapshot, advance, abandon, retry, clearLogs, clearFinishedJobs }
}
