import { GM_getValue, GM_setValue } from '$'

const CONFIG_KEY = 'pikpakHelper.aria2'
const RECOVERY_KEY = 'pikpakHelper.recovery.v1'
export const downloaders = { aria2: 'Aria2', motrix: 'Motrix', mdm: 'MDM' }
export const downloaderName = value => downloaders[value] || downloaders.aria2

export function getAriaConfig() {
  const config = typeof GM_getValue === 'function' && GM_getValue(CONFIG_KEY, null)
  if (config && typeof config.host === 'string') {
    // 只读取已知字段。旧版 shareRestore / autoEmptyTrash 不再生效：
    // 直链始终优先；清理只针对本任务的独立副本，不会按开关清空整个回收站。
    return {
      downloader: Object.hasOwn(downloaders, config.downloader) ? config.downloader : 'aria2',
      host: config.host,
      path: typeof config.path === 'string' ? config.path : '',
      token: typeof config.token === 'string' ? config.token : '',
      params: typeof config.params === 'string' ? config.params : ''
    }
  }
  const host = localStorage.getItem('ariaHost') || ''
  return {
    downloader: 'aria2',
    host, legacy: !!host,
    path: localStorage.getItem('ariaPath') || '',
    token: localStorage.getItem('ariaToken') || '',
    params: localStorage.getItem('ariaParams') || ''
  }
}

export function validateConfig({ host, path, token, params, downloader = 'aria2' }) {
  let url
  try { url = new URL(host) } catch { throw new Error('请填写完整的 RPC 地址') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请使用 HTTP 或 HTTPS 地址，并单独填写密钥')
  }
  return {
    downloader: Object.hasOwn(downloaders, downloader) ? downloader : 'aria2',
    host: url.href,
    path: String(path || '').trim(),
    token: String(token || ''),
    params: String(params || '').trim()
  }
}

export function saveAriaConfig(config) {
  if (typeof GM_setValue !== 'function' || typeof GM_getValue !== 'function') {
    throw new Error('请先更新油猴脚本，启用脚本独立存储')
  }
  GM_setValue(CONFIG_KEY, validateConfig(config))
}

export function buildAria2Payload(method, params) {
  return { jsonrpc: '2.0', method, id: String(Date.now()) + '-' + (++serial), params }
}
let serial = 0

// 旧安装头没有独立存储权限时只在当前页面保留记录，不把文件名和落盘目录写入网盘站点。
const sessionHistory = new Map()
export const canPersist = typeof GM_getValue === 'function' && typeof GM_setValue === 'function'

let sessionRecovery = null
export function readRecoveryState() {
  if (canPersist) return GM_getValue(RECOVERY_KEY, null)
  return sessionRecovery
}
export function saveRecoveryState(state) {
  // 只写恢复控制器整理后的结构；不含 RPC 密钥或签名下载链接。
  const rows = JSON.parse(JSON.stringify(state))
  if (canPersist) GM_setValue(RECOVERY_KEY, rows)
  else sessionRecovery = rows
}

export function readHistory(key) {
  if (!key) return new Map()
  const rows = canPersist ? GM_getValue(key, []) : sessionHistory.get(key) || []
  if (!Array.isArray(rows)) throw new Error('记录格式错误')
  return new Map(rows.filter(r => r?.id).map(r => [r.id, r]))
}
export function saveHistory(key, records) {
  if (!key) return
  const rows = JSON.parse(JSON.stringify([...records.values()]))
  if (canPersist) GM_setValue(key, rows)
  else sessionHistory.set(key, rows)
}
