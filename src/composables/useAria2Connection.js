import { readTasks } from '../utils/history.js'
import {
  deleteOwnFilesPermanently, emptyTrash as emptyPikPakTrash, findShareAncestors, getDownload, getOwnDownload,
  getQuotaAbout, getTransferQuota, pushToAria, restoreShareFile, shareRestoreToken
} from '../api/index.js'
import {
  readHistory, saveHistory, canPersist, getAriaConfig, saveAriaConfig, validateConfig, buildAria2Payload,
  readTempCleanup, saveTempCleanup, readTrashAuto, saveTrashAuto
} from '../utils/storage.js'
import { submitFile, fileOptions, resolveLink } from '../utils/aria.js'
import { parseScope, repairOptions, retryGid } from '../utils/recovery.js'
import {
  CLEANUP_CLAIM_AGE, mergeTempCleanup, patchTempCleanup, pruneTempCleanup,
  removeTempCleanup, tempCleanupAction
} from '../utils/tempCleanup.js'
import { emptyTrashPlan, markTrashPending, trashEmptySucceeded, trashPlanReady } from '../utils/trashCleanup.js'

function rpc(config, method, params = []) {
  const args = config.token ? ['token:' + config.token, ...params] : params
  return pushToAria(config.host, buildAria2Payload(method, args))
}

const purgeLocks = new Map()
let sweepJob = null

function tempNotFound(error) {
  return /文件不存在|not.?found|already.*(?:trash|removed|deleted)/i.test(String(error?.message || ''))
}

function ignorableRpcError(error) {
  const message = String(error?.message || '')
  return /not found|not active|not a download|not in the finished|not completed|cannot be removed|already (?:removed|complete)|gid.*(?:not found|does not exist)/i.test(message)
}

function trackTemp(rpcHost, { ownId, gid, pending } = {}) {
  if (!ownId) return
  saveTempCleanup(mergeTempCleanup(readTempCleanup(), { ownId, gid, pending, rpcHost, now: Date.now() }))
}

function markTempCleaned(ownId) {
  if (!ownId) return
  saveTempCleanup(patchTempCleanup(readTempCleanup(), ownId, {
    cleanedAt: Date.now(), trashingAt: 0, retryAt: 0, pendingSince: 0, missingSince: 0
  }))
}

function markAutoEmptyPending() {
  if (getAriaConfig().autoEmptyTrash !== true) return
  saveTrashAuto(markTrashPending(readTrashAuto()))
}

function dropTemp(ownId) {
  if (!ownId) return
  saveTempCleanup(removeTempCleanup(readTempCleanup(), ownId))
}

async function purgeTrackedTemp(ownId) {
  if (!ownId) return
  const running = purgeLocks.get(ownId)
  if (running) return running
  const job = (async () => {
    let rows = readTempCleanup()
    let entry = rows.find(row => row.ownId === ownId)
    if (!entry) {
      rows = mergeTempCleanup(rows, { ownId, now: Date.now() })
      saveTempCleanup(rows)
      entry = rows.find(row => row.ownId === ownId)
    }
    if (entry.cleanedAt) return
    const now = Date.now()
    if (Number(entry.trashingAt) && now - Number(entry.trashingAt) < CLEANUP_CLAIM_AGE) {
      throw new Error('临时文件正在清理，请稍后重试')
    }
    saveTempCleanup(patchTempCleanup(readTempCleanup(), ownId, { trashingAt: now }))
    try {
      await deleteOwnFilesPermanently(ownId)
    } catch (error) {
      if (tempNotFound(error)) {
        markTempCleaned(ownId)
        return
      }
      const failures = Number(entry.failures || 0) + 1
      saveTempCleanup(patchTempCleanup(readTempCleanup(), ownId, {
        trashingAt: 0,
        failures,
        retryAt: Date.now() + Math.min(60000, 2000 * 2 ** Math.min(5, failures - 1))
      }))
      throw error
    }
    markTempCleaned(ownId)
  })().finally(() => purgeLocks.delete(ownId))
  purgeLocks.set(ownId, job)
  return job
}

// 全局清理不依赖提交对话框。只要任意 PikPak 页面可见，就定期永久删除临时副本；
// 用户开启 autoEmptyTrash 后，还会在发现新完成的 PikPak 任务时清空整个回收站。
async function sweepTempCleanup() {
  if (sweepJob) return sweepJob
  sweepJob = (async () => {
    let rows = readTempCleanup()
    const kept = pruneTempCleanup(rows)
    if (kept.length !== rows.length) saveTempCleanup(kept)
    let target
    try { target = validateConfig(getAriaConfig()) } catch { return { checked: 0, cleaned: 0, waiting: true } }
    const autoEmpty = target.autoEmptyTrash === true
    if (!kept.length && !autoEmpty) return { checked: 0, cleaned: 0 }
    let tasks
    try { tasks = await readTasks((method, args) => rpc(target, method, args)) }
    catch { return { checked: 0, cleaned: 0, offline: true } }
    let cleaned = 0
    for (const entry of readTempCleanup()) {
      // 曾切换过下载器/RPC 时，不能拿当前任务列表误判另一台下载器里的任务已完成或已消失。
      if (entry.rpcHost && entry.rpcHost !== target.host) continue
      const action = tempCleanupAction(entry, tasks)
      if (action === 'reset-missing') {
        const task = tasks.get(entry.gids.at(-1))
        saveTempCleanup(patchTempCleanup(readTempCleanup(), entry.ownId, {
          missingSince: 0,
          ...(task?.status === 'active' ? { pendingSince: 0 } : {})
        }))
      } else if (action === 'mark-missing') {
        saveTempCleanup(patchTempCleanup(readTempCleanup(), entry.ownId, { missingSince: Date.now() }))
      } else if (action === 'clean') {
        try { await purgeTrackedTemp(entry.ownId); cleaned++ }
        catch { /* 保留队列，下次按退避时间重试 */ }
      }
    }
    let emptied = false, emptyFailed = false
    if (autoEmpty) {
      const plan = emptyTrashPlan(tasks, readTrashAuto())
      if (trashPlanReady(plan)) {
        try {
          await emptyPikPakTrash()
          saveTrashAuto(trashEmptySucceeded(readTrashAuto(), plan.fresh, Date.now()))
          emptied = true
        } catch {
          saveTrashAuto(markTrashPending(readTrashAuto()))
          emptyFailed = true
        }
      }
    }
    return { checked: kept.length, cleaned, emptied, emptyFailed }
  })().finally(() => { sweepJob = null })
  return sweepJob
}

export function useAria2Connection() {
  return {
    storage: { readHistory, saveHistory, canPersist },
    config: getAriaConfig,
    save: saveAriaConfig,
    validate(form) {
      const config = validateConfig(form)
      fileOptions({ name: 'test', path: [] }, config)
      return config
    },
    async check(config) {
      const response = await rpc(validateConfig(config), 'aria2.getVersion')
      if (!response.result) throw new Error('无法连接，请检查 RPC 地址和密钥')
    },
    tasks(config, cancelled) {
      const target = validateConfig(config)
      return readTasks((method, args) => rpc(target, method, args), cancelled)
    },
    async checkLink(id) {
      await resolveLink(id, getDownload)
    },
    async quota() {
      const [about, transfer] = await Promise.allSettled([getQuotaAbout(), getTransferQuota()])
      if (about.status === 'rejected' && transfer.status === 'rejected') {
        throw new Error('无法读取账号额度，请确认已登录 PikPak 并刷新页面')
      }
      return {
        about: about.status === 'fulfilled' ? about.value : null,
        transfer: transfer.status === 'fulfilled' ? transfer.value : null
      }
    },
    async send(item, config) {
      let ownId = ''
      const target = validateConfig(config)
      try {
        const gid = await submitFile(
          item, target,
          id => getDownload(id, { restoreMissing: true, restoreFirst: target.restoreFirst === true }),
          rpc,
          info => { ownId = info?.restored_own_id || '' }
        )
        trackTemp(target.host, { ownId, gid, pending: false })
        return { gid, ownId }
      } catch (error) {
        const trackedId = ownId || error?.ownId || ''
        if (!trackedId) throw error
        trackTemp(target.host, { ownId: trackedId, pending: true })
        // 本次提交没有成功回执，立即尽力清理刚创建的副本，避免占用网盘空间。
        try {
          await purgeTrackedTemp(trackedId)
          dropTemp(trackedId)
        }
        catch {
          // 立即清理失败也保留在持久化队列里，由全局 worker 退避重试。
          if (error && typeof error === 'object') error.tempOwnId = trackedId
        }
        throw error
      }
    },
    async emptyTrash() {
      await emptyPikPakTrash()
      // 手动清空后把当前已完成任务记为已处理，避免后台随后再次清空。
      try {
        const target = validateConfig(getAriaConfig())
        const tasks = await readTasks((method, args) => rpc(target, method, args))
        const gids = [...tasks.values()].filter(t => t.status === 'complete').map(t => t.gid)
        saveTrashAuto(trashEmptySucceeded(readTrashAuto(), gids, Date.now()))
      } catch { /* 额度栏已清空成功；后台只会按自身状态继续处理 */ }
    },
    async recover(record, config, checkpoint = async () => {}) {
      const target = validateConfig(config)
      const scope = parseScope(record)
      const repair = record.repair || {}
      let ownId = repair.ownId || ''
      const restoreCopy = async () => {
        const token = shareRestoreToken()
        const ancestors = await findShareAncestors(scope.shareId, record.id, token)
        const restored = await restoreShareFile(scope.shareId, [record.id], token, { ancestors })
        ownId = restored[record.id] || ''
        if (!ownId) throw new Error('恢复任务完成，但没有返回临时文件编号')
        await checkpoint({ ownId })
        trackTemp(target.host, { ownId, gid: record.gid, pending: true })
      }
      if (scope.kind === 'share') {
        if (!ownId) await restoreCopy()
        else trackTemp(target.host, { ownId, gid: record.gid, pending: true })
      }
      let info
      try {
        info = ownId ? await getOwnDownload(ownId) : await getDownload(record.id)
      } catch (error) {
        if (ownId && scope.kind === 'share' && tempNotFound(error)) {
          // 全局清理可能已回收旧副本；再次修复时重新转存一份。
          markTempCleaned(ownId)
          ownId = ''
          await restoreCopy()
          info = await getOwnDownload(ownId)
        } else {
          throw error
        }
      }
      const link = await resolveLink(record.id, async () => info)
      const options = repairOptions(record, target)
      const gid = repair.nextGid && repair.nextGid !== record.gid
        ? repair.nextGid : retryGid(`${record.id}:${record.gid}:retry`)
      await checkpoint({ nextGid: gid })
      options.gid = gid
      trackTemp(target.host, { ownId, gid, pending: true })
      let response
      try {
        response = await rpc(target, 'aria2.addUri', [[link], options])
      } catch {
        throw Object.assign(new Error('重新提交时未收到 RPC 回执，请到下载器核对后再试'), { uncertain: true })
      }
      if (response?.error) {
        const message = String(response.error.message || '')
        // 同一恢复任务使用固定 GID。上一次回执丢失但任务已经落库时按成功处理，避免重复下载。
        if (/gid|already|exist|duplicate|已存在/i.test(message)) {
          trackTemp(target.host, { ownId, gid, pending: false })
          return { gid, ownId }
        }
        trackTemp(target.host, { ownId, gid: record.gid, pending: true })
        throw new Error(message === 'Unauthorized' ? 'RPC 密钥错误，自动修复未提交' : '下载器拒绝重新提交任务')
      }
      const submittedGid = typeof response?.result === 'string' ? response.result : gid
      trackTemp(target.host, { ownId, gid: submittedGid, pending: false })
      return { gid: submittedGid, ownId }
    },
    async cleanup(record, config) {
      const target = validateConfig(config)
      const scope = parseScope(record)
      const repair = record.repair || {}
      const ownId = scope.kind === 'share' ? repair.ownId || '' : ''
      if (ownId) {
        await purgeTrackedTemp(ownId)
        // 这里是“下载已完成”的清理路径；失败提交或缺失任务的兜底删除不应触发清空整个回收站。
        markAutoEmptyPending()
      }
      const gids = [...new Set([...(repair.gids || []), record.gid].filter(Boolean))]
      let failure
      for (const gid of gids) {
        for (const method of ['aria2.remove', 'aria2.removeDownloadResult']) {
          try {
            const response = await rpc(target, method, [gid])
            if (response?.error && !ignorableRpcError(response.error)) {
              failure ||= new Error(response.error.message || '下载器返回错误')
            }
          } catch (error) { failure ||= error }
        }
      }
      if (failure) throw new Error('下载已完成，但下载器任务清理未确认：' + failure.message)
      dropTemp(ownId)
    },
    sweepTempCleanup
  }
}
