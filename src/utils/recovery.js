import { fileOptions } from './aria.js'

export const rangeError = task => Number(task?.errorCode) === 416 ||
  /416|range not satisfiable|remote file keeps changing|remote file.*chang/i.test(task?.errorMessage || '')

export const isOwnSubmission = record => ['accepted', 'push'].includes(record?.origin)

export function parseScope(record) {
  if (record?.sourceKind === 'share') return { kind: 'share', shareId: record.shareId || '' }
  if (record?.sourceKind === 'drive') return { kind: 'drive', shareId: '' }
  return String(record?.scope || '').startsWith('share:')
    ? { kind: 'share', shareId: String(record.scope).slice(6) }
    : { kind: 'drive', shareId: '' }
}

export function shouldAutoRepair(record, task, now = Date.now()) {
  if (!record?.gid || !task || task.gid !== record.gid || task.status !== 'error' || !rangeError(task)) return false
  if (!isOwnSubmission(record)) return false
  const repair = record.repair || {}
  if (repair.state === 'failed' && repair.forGid === record.gid) return false
  // 留出在途 RPC 的窗口，防止另一个标签页重复提交。
  if (repair.state === 'repairing' && now - Number(repair.updatedAt || repair.at || 0) < 120000) return false
  return true
}

export function needsCleanup(record, task, now = Date.now()) {
  const repair = record?.repair || {}
  if (!repair.ownId && !repair.gids?.length) return false
  if (repair.state === 'cleaned' || repair.cleanupDoneAt) return false
  if (!task || task.status !== 'complete') return false
  if (repair.cleanupTriedAt && now - Number(repair.cleanupTriedAt) < 30000) return false
  return true
}

export function retryGid(seed) {
  let a = 0x811c9dc5
  let b = 0x27d4eb2d
  const text = String(seed)
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x85ebca6b)
    b = (b << 13) | (b >>> 19)
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

export function dirname(path) {
  const value = String(path || '')
  const at = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  if (at < 0) return ''
  if (at === 0) return value[0]
  if (at === 2 && /^[a-z]:/i.test(value)) return value.slice(0, 3)
  return value.slice(0, at)
}

// 只修改任务提交参数，不改变历史记录中用于匹配的完整路径。
export function repairOptions(record, config) {
  const dir = record.dir || dirname(record.path)
  return fileOptions({ name: record.name, path: [] }, { path: dir, params: config.params || '' })
}
