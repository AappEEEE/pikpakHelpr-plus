import { GM_getValue, GM_setValue } from '$'

const CONFIG_KEY = 'pikpakHelper.aria2'
const TEMP_CLEANUP_KEY = 'pikpakHelper.tempCleanup.v1'
const TRASH_AUTO_KEY = 'pikpakHelper.trashAuto.v1'
export const downloaders = { aria2: 'Aria2', motrix: 'Motrix', mdm: 'MDM' }
export const downloaderName = value => downloaders[value] || downloaders.aria2

export function getAriaConfig() {
  const config = typeof GM_getValue === 'function' && GM_getValue(CONFIG_KEY, null)
  if (config && typeof config.host === 'string') {
    // v2.4.2 曾默认开启 shareRestore，普通用户可能无意保存过该值。
    // 改用新的 restoreFirst 开关，避免升级后继续绕过直链优先策略。
    return {
      downloader: 'aria2', ...config,
      restoreFirst: config.restoreFirst === true,
      autoEmptyTrash: config.autoEmptyTrash !== false
    }
  }
  const host = localStorage.getItem('ariaHost') || ''
  return {
    downloader: 'aria2',
    host, legacy: !!host,
    path: localStorage.getItem('ariaPath') || '',
    token: localStorage.getItem('ariaToken') || '',
    params: localStorage.getItem('ariaParams') || '',
    restoreFirst: false,
    autoEmptyTrash: true
  }
}

export function validateConfig({ host, path, token, params, downloader = 'aria2', restoreFirst = false, autoEmptyTrash = true }) {
  let url
  try { url = new URL(host) } catch { throw new Error('请填写完整的 RPC 地址') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请使用 HTTP 或 HTTPS 地址，并单独填写密钥')
  }
  return {
    downloader: Object.hasOwn(downloaders, downloader) ? downloader : 'aria2',
    host: url.href, path: path.trim(), token, params: params.trim(),
    restoreFirst: restoreFirst === true,
    autoEmptyTrash: autoEmptyTrash !== false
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
let sessionCleanup = []
let sessionTrashAuto = { seen: [], pending: false, lastAt: 0 }
export const canPersist = typeof GM_getValue === 'function' && typeof GM_setValue === 'function'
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

// 待清理副本跨分享页/网盘页共享，不依赖当前页面的历史作用域，因此必须能在任意 PikPak 页面恢复。
export function readTempCleanup() {
  const rows = canPersist ? GM_getValue(TEMP_CLEANUP_KEY, []) : sessionCleanup
  return Array.isArray(rows) ? rows.filter(row => row?.ownId).map(row => ({ ...row, gids: [...(row.gids || [])] })) : []
}

export function saveTempCleanup(rows) {
  const value = JSON.parse(JSON.stringify(Array.isArray(rows) ? rows : []))
  if (canPersist) GM_setValue(TEMP_CLEANUP_KEY, value)
  else sessionCleanup = value
}

export function readTrashAuto() {
  const stored = canPersist ? GM_getValue(TRASH_AUTO_KEY, null) : sessionTrashAuto
  if (!stored || typeof stored !== 'object') return { seen: [], pending: false, lastAt: 0 }
  return {
    seen: Array.isArray(stored.seen) ? [...new Set(stored.seen.filter(id => typeof id === 'string'))] : [],
    pending: stored.pending === true,
    lastAt: Number(stored.lastAt) || 0
  }
}

export function saveTrashAuto(state) {
  const value = {
    seen: Array.isArray(state?.seen) ? [...new Set(state.seen)] : [],
    pending: state?.pending === true,
    lastAt: Number(state?.lastAt) || 0
  }
  if (canPersist) GM_setValue(TRASH_AUTO_KEY, value)
  else sessionTrashAuto = value
}
