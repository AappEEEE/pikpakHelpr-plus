const amount = value => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

const first = (...values) => {
  for (const value of values) {
    const parsed = amount(value)
    if (parsed !== null) return parsed
  }
  return null
}

const firstPositive = (...values) => {
  for (const value of values) {
    const parsed = amount(value)
    if (parsed !== null && parsed > 0) return parsed
  }
  return null
}

// /drive/v1/about 返回当前网盘空间；它不是当日或当月流量。
export function parseSpaceQuota(payload) {
  const root = payload?.quota || payload?.about?.quota || payload
  const used = first(root?.usage, root?.used, root?.usage_in_trash)
  const limit = firstPositive(root?.limit, root?.total, root?.quota)
  const trash = first(root?.usage_in_trash)
  if (used === null && limit === null) return null
  return { used, limit, trash }
}

function transferRoot(payload) {
  const data = payload?.data && !Array.isArray(payload.data) ? payload.data : null
  return payload?.quota || data?.quota || (data?.base || data?.transfer ? data : payload)
}

// /vip/v1/quantity/list?type=transfer 同时返回自然月传输量和每日下行下载量。
// 2024-12 后：base.download 是实际用量，transfer.download.total_assets 是含加量的月度上限；
// 旧结构（无 transfer.total_assets）回退到 base.download.total_assets 或 download.size/total。
export function parseTransferQuota(payload) {
  const root = transferRoot(payload)
  const base = root?.base || {}
  const transfer = root?.transfer || {}
  const baseDownload = base.download || {}
  const transferDownload = transfer.download || {}
  const plain = root?.download || {}
  const used = first(
    baseDownload.size, baseDownload.assets, base.download_used,
    transferDownload.used, plain.size, plain.used, root?.used
  )
  const limit = firstPositive(
    transferDownload.total_assets, transferDownload.limit, transfer.total_assets,
    baseDownload.total_assets, baseDownload.limit, plain.total_assets, plain.total, root?.total
  )
  if (used === null && limit === null) return null
  return { used, limit, scope: 'month' }
}

// 同一个 quantity/list 响应的 base.download_daily 才是“今日下载”：
// assets 为今日已用，total_assets 为每日上限；total_assets === 0 表示账号没有每日上限。
// 不能从月度 download 推算今日用量，也不能把下载额度当成网盘剩余空间。
export function parseDailyQuota(payload) {
  const root = transferRoot(payload)
  const daily = root?.base?.download_daily
  if (!daily || typeof daily !== 'object') return null
  const used = first(daily.assets, daily.size, daily.used, daily.usage)
  const limit = first(daily.total_assets, daily.limit, daily.total)
  if (used === null && limit === null) return null
  return { used, limit, scope: 'day' }
}

const DAY_MS = 86400000
const UTC8_MS = 8 * 3600000

// 每日下载额度在 UTC+8 的 00:00（北京时间/新加坡时间）重置。
// 用绝对时间戳计算，不依赖运行脚本的电脑所在时区。
export function dailyResetAt(now = Date.now()) {
  const time = Number(now)
  if (!Number.isFinite(time)) return null
  return (Math.floor((time + UTC8_MS) / DAY_MS) + 1) * DAY_MS - UTC8_MS
}

export function formatDailyReset(now = Date.now()) {
  const time = Number(now)
  const resetAt = dailyResetAt(time)
  if (resetAt === null) return ''
  const remaining = Math.max(0, resetAt - time)
  const countdown = remaining < 60000 ? '不到 1 分钟后重置' : `约 ${Math.ceil(remaining / 60000)} 分钟后重置`
  return `${countdown}（北京时间 00:00）`
}
