export const TRASH_SEEN_LIMIT = 200

// 只把下载器中仍保留 URI 的已完成 PikPak 任务视为新完成事件；同一个 GID 不重复触发。
export function emptyTrashPlan(tasks, state) {
  const seen = new Set(Array.isArray(state?.seen) ? state.seen : [])
  const fresh = [...new Set([...tasks.values()]
    .filter(task => task?.status === 'complete' && task.pikpak && task.gid && !seen.has(task.gid))
    .map(task => task.gid))]
  return { pending: state?.pending === true, fresh }
}

export const trashPlanReady = plan => plan.pending || plan.fresh.length > 0

export function trashEmptySucceeded(state, fresh, now) {
  const seen = [...new Set([...(state?.seen || []), ...fresh])].slice(-TRASH_SEEN_LIMIT)
  return { seen, pending: false, lastAt: now }
}

export function markTrashPending(state) {
  return {
    seen: [...new Set(Array.isArray(state?.seen) ? state.seen : [])].slice(-TRASH_SEEN_LIMIT),
    pending: true,
    lastAt: Number(state?.lastAt) || 0
  }
}
