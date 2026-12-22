export const CLEANUP_MISSING_GRACE = 60000
export const CLEANUP_TOMBSTONE_AGE = 24 * 60 * 60 * 1000
export const CLEANUP_CLAIM_AGE = 30000

// 临时转存只在下载期间需要保留，用作 416 重试时重新取链。清理队列独立于下载对话框，
// 这样用户切换页面或关闭对话框后，只要仍有 PikPak 页面打开就还能继续清理。
export function mergeTempCleanup(rows, { ownId, gid, now = Date.now(), pending, rpcHost } = {}) {
  if (!ownId) return rows
  const next = rows.map(row => ({ ...row, gids: [...(row.gids || [])] }))
  let entry = next.find(row => row.ownId === ownId)
  if (!entry) {
    entry = { ownId, gids: [], at: now }
    next.push(entry)
  }
  if (rpcHost) entry.rpcHost = rpcHost
  if (gid && !entry.gids.includes(gid)) entry.gids.push(gid)
  entry.updatedAt = now
  if (pending === true) {
    entry.pendingSince = now
  } else if (pending === false) {
    delete entry.pendingSince
    entry.missingSince = 0
  }
  return next
}

export function patchTempCleanup(rows, ownId, patch, now = Date.now()) {
  return rows.map(row => row.ownId === ownId ? { ...row, ...patch, updatedAt: now } : row)
}

export function removeTempCleanup(rows, ownId) {
  return rows.filter(row => row.ownId !== ownId)
}

export function pruneTempCleanup(rows, now = Date.now()) {
  return rows.filter(row => !(row.cleanedAt && now - Number(row.cleanedAt) >= CLEANUP_TOMBSTONE_AGE))
}

// 只看最近一次提交的 GID。旧 GID 可能仍以 416 错误留在下载器中，不能因此误判新任务状态。
export function tempCleanupAction(entry, tasks, now = Date.now()) {
  if (!entry?.ownId) return 'skip'
  if (entry.cleanedAt) return 'done'
  if (Number(entry.retryAt) > now) return 'wait'
  if (Number(entry.trashingAt) && now - Number(entry.trashingAt) < CLEANUP_CLAIM_AGE) return 'wait'
  const gid = entry.gids?.at(-1)
  if (!gid) return entry.pendingSince && now - Number(entry.pendingSince) >= CLEANUP_MISSING_GRACE ? 'clean' : 'wait'
  const task = tasks?.get?.(gid)
  if (task) {
    if (task.status === 'complete') return 'clean'
    if (task.status === 'error' && entry.pendingSince && now - Number(entry.pendingSince) >= CLEANUP_MISSING_GRACE) return 'clean'
    return 'reset-missing'
  }
  if (!entry.missingSince) return 'mark-missing'
  return now - Number(entry.missingSince) >= CLEANUP_MISSING_GRACE ? 'clean' : 'wait'
}
