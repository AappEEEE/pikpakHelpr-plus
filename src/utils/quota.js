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

// /vip/v1/quantity/list?type=transfer 是自然月传输额度，不提供“今日”拆分。
// 2024-12 后：base.download 是实际用量，transfer.download.total_assets 是含加量的月度上限；
// 旧结构（无 transfer.total_assets）回退到 base.download.total_assets 或 download.size/total。
export function parseTransferQuota(payload) {
  const data = payload?.data && !Array.isArray(payload.data) ? payload.data : null
  const root = payload?.quota || data?.quota || (data?.base || data?.transfer ? data : payload)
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
