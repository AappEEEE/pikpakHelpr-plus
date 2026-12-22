import { readTasks } from '../utils/history.js'
import {
  findShareAncestors, getDownload, getOwnDownload, getQuotaAbout, getTransferQuota,
  pushToAria, restoreShareFile,
  shareRestoreToken, trashOwnFiles
} from '../api/index.js'
import { readHistory, saveHistory, canPersist, getAriaConfig, saveAriaConfig, validateConfig, buildAria2Payload } from '../utils/storage.js'
import { submitFile, fileOptions, resolveLink } from '../utils/aria.js'
import { parseScope, repairOptions, retryGid } from '../utils/recovery.js'

function rpc(config, method, params = []) {
  const args = config.token ? ['token:' + config.token, ...params] : params
  return pushToAria(config.host, buildAria2Payload(method, args))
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
      try {
        const gid = await submitFile(
          item, validateConfig(config),
          id => getDownload(id, { restoreMissing: true }),
          rpc,
          info => { ownId = info?.restored_own_id || '' }
        )
        return { gid, ownId }
      } catch (error) {
        if (!ownId) throw error
        if (error?.uncertain) {
          // 回执不明时保留临时副本编号，后续核对到任务后仍可自动清理。
          error.ownId = ownId
          throw error
        }
        // 下载器明确拒绝，没有任务会使用该副本，立即尽力清理避免占用网盘空间。
        try { await trashOwnFiles(ownId) }
        catch {
          if (error && typeof error === 'object') error.tempOwnId = ownId
        }
        throw error
      }
    },
    async recover(record, config, checkpoint = async () => {}) {
      const target = validateConfig(config)
      const scope = parseScope(record)
      const repair = record.repair || {}
      let ownId = repair.ownId || ''
      if (scope.kind === 'share') {
        if (!ownId) {
          const token = shareRestoreToken()
          const ancestors = await findShareAncestors(scope.shareId, record.id, token)
          const restored = await restoreShareFile(scope.shareId, [record.id], token, { ancestors })
          ownId = restored[record.id] || ''
          if (!ownId) throw new Error('恢复任务完成，但没有返回临时文件编号')
          await checkpoint({ ownId })
        }
      }
      const info = ownId ? await getOwnDownload(ownId) : await getDownload(record.id)
      const link = await resolveLink(record.id, async () => info)
      const options = repairOptions(record, target)
      const gid = repair.nextGid && repair.nextGid !== record.gid
        ? repair.nextGid : retryGid(`${record.id}:${record.gid}:retry`)
      await checkpoint({ nextGid: gid })
      options.gid = gid
      let response
      try {
        response = await rpc(target, 'aria2.addUri', [[link], options])
      } catch {
        throw Object.assign(new Error('重新提交时未收到 RPC 回执，请到下载器核对后再试'), { uncertain: true })
      }
      if (response?.error) {
        const message = String(response.error.message || '')
        // 同一恢复任务使用固定 GID。上一次回执丢失但任务已经落库时按成功处理，避免重复下载。
        if (/gid|already|exist|duplicate|已存在/i.test(message)) return { gid, ownId }
        throw new Error(message === 'Unauthorized' ? 'RPC 密钥错误，自动修复未提交' : '下载器拒绝重新提交任务')
      }
      return { gid: typeof response?.result === 'string' ? response.result : gid, ownId }
    },
    async cleanup(record, config) {
      const target = validateConfig(config)
      const scope = parseScope(record)
      const repair = record.repair || {}
      if (scope.kind === 'share' && repair.ownId) await trashOwnFiles(repair.ownId)
      const gids = [...new Set([...(repair.gids || []), record.gid].filter(Boolean))]
      let failure
      for (const gid of gids) {
        for (const method of ['aria2.remove', 'aria2.removeDownloadResult']) {
          try { await rpc(target, method, [gid]) }
          catch (error) { failure ||= error }
        }
      }
      if (failure) throw new Error('下载已完成，但下载器任务清理未确认：' + failure.message)
    }
  }
}
