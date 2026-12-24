import { shallowRef } from 'vue'
import { readTasks } from '../utils/history.js'
import {
  getDownload, getOwnDownloadLink, pushToAria, restoreShareFile, createTempFolder, listTrash,
  trashOwnedFile, deleteOwnedFilePermanently, emptyTrash as emptyPikPakTrash, getQuotaAbout, getTransferQuota,
  hasPikPakLogin
} from '../api/index.js'
import {
  readHistory, saveHistory, canPersist, readRecoveryState, saveRecoveryState,
  getAriaConfig, saveAriaConfig, validateConfig, buildAria2Payload
} from '../utils/storage.js'
import { submitLink, fileOptions, resolveLink, cancelAriaTasks } from '../utils/aria.js'
import { createRecoveryManager } from '../utils/recovery.js'
import { isSharePage, getShareId, getSharePageData } from '../utils/index.js'

function rpc(config, method, params = []) {
  const args = config.token ? ['token:' + config.token, ...params] : params
  return pushToAria(config.host, buildAria2Payload(method, args))
}

export function useAria2Connection() {
  const connection = {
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
    // 仅由结果页的手动“清空回收站”按钮调用；自动恢复清理只使用 recovery 的归属校验路径。
    async emptyTrash() {
      await emptyPikPakTrash()
    },
    async send(item, config) {
      // forceRestore 只用于结果页显式“用临时转存重试”，不写入设置。
      const forceRestore = config?.forceRestore === true
      const target = validateConfig(config)
      const onShare = isSharePage()
      const shareId = onShare ? getShareId() : ''
      const shareContext = onShare && shareId ? {
        shareId,
        host: target.host,
        item,
        passCodeToken: getSharePageData()?.data?.pass_code_token || ''
      } : null
      const explicitRestore = !!shareContext && forceRestore

      if (explicitRestore) {
        if (!hasPikPakLogin()) {
          throw new Error('未登录 PikPak，无法临时转存；请先登录并刷新分享页')
        }
        const job = recovery.register({ ...shareContext, forceRestore: true })
        if (!job) throw new Error('自动恢复队列不可用或已满，未执行临时转存')
        try {
          const done = await recovery.advance(job.id)
          return { gid: done.currentGid, ownId: done.ownId, mode: 'temp', recoveryId: job.id }
        } catch (error) {
          throw new Error('临时转存下载未完成：' + (error?.message || '请查看自动恢复日志'))
        }
      }

      // 登录与匿名都走同一条直链优先路径；响应解析兼容多种外层结构。
      const link = await resolveLink(item.id, getDownload)
      const gid = await submitLink(item, target, link, rpc)
      // 只有已确认接收、且推送发生在分享页的直链任务才进入失败自动恢复监控队列。
      if (gid && shareContext) {
        recovery.register({ ...shareContext, gid })
      }
      return { gid, ownId: '', mode: 'direct' }
    }
  }

  const recovery = createRecoveryManager({
    read: readRecoveryState,
    write: saveRecoveryState,
    getConfig() {
      try { return validateConfig(getAriaConfig()) } catch { return null }
    },
    api: {
      listAriaTasks(config) { return connection.tasks(config) },
      createTempFolder(job) { return createTempFolder(job) },
      startRestore(job) { return restoreShareFile(job) },
      getOwnDownloadLink,
      cancelAria(config, job) {
        const gids = [job.originalGid, job.currentGid]
          .filter(gid => typeof gid === 'string' && gid && !gid.startsWith('manual-'))
        return cancelAriaTasks(gids, (method, args) => rpc(config, method, args), () => connection.tasks(config))
      },
      pushRecovered(config, job, link) {
        return submitLink({ name: job.source.name, path: job.source.path }, config, link, rpc)
      },
      listTrash,
      trashOwn: trashOwnedFile,
      deletePermanently: deleteOwnedFilePermanently,
      emptyTrash: emptyPikPakTrash
    }
  })
  const recoveryState = shallowRef(recovery.snapshot())
  const refreshRecovery = () => { recoveryState.value = recovery.snapshot() }
  connection.recovery = {
    get jobs() { return recoveryState.value.jobs },
    get logs() { return recoveryState.value.logs },
    snapshot: () => recoveryState.value,
    async sync() {
      try { await recovery.sync() } finally { refreshRecovery() }
    },
    register(input) {
      const job = recovery.register(input)
      refreshRecovery()
      return job
    },
    async advance(id) {
      try { return await recovery.advance(id) } finally { refreshRecovery() }
    },
    async retry(id) {
      let job
      try {
        if (!hasPikPakLogin()) throw new Error('未登录 PikPak，无法临时转存；请先在网页端登录并完成验证')
        const onShare = isSharePage()
        const target = validateConfig(getAriaConfig())
        job = recovery.retry(id, {
          shareId: onShare ? getShareId() : '',
          host: target.host,
          passCodeToken: onShare ? (getSharePageData()?.data?.pass_code_token || '') : ''
        })
        return await recovery.advance(job.id)
      } finally {
        refreshRecovery()
      }
    },
    async abandon(id) {
      try { return await recovery.abandon(id) } finally { refreshRecovery() }
    },
    clearLogs() {
      const removed = recovery.clearLogs()
      refreshRecovery()
      return removed
    },
    clearFinishedJobs() {
      const removed = recovery.clearFinishedJobs()
      refreshRecovery()
      return removed
    },
    jobFor(fileId) {
      return recoveryState.value.jobs
        .filter(job => job.source?.fileId === fileId)
        .sort((a, b) => ((b.createdAt || 0) - (a.createdAt || 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0)))[0] || null
    }
  }
  return connection
}
