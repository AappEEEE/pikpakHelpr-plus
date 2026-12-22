// PikPak 的直链可能在不同版本中放在 web_content_link 或 medias[].link.url。
// 部分受限分享只返回媒体信息而不返回 link，必须逐项判空后再决定是否走转存恢复。
export function pickDownloadLink(info) {
  if (!info || typeof info !== 'object') return ''
  const candidates = [info.web_content_link]
  if (Array.isArray(info.medias)) {
    for (const media of info.medias) candidates.push(media?.link?.url)
  }
  for (const value of candidates) {
    if (typeof value !== 'string') continue
    const link = value.trim()
    if (/^https?:\/\//i.test(link)) return link
  }
  return ''
}

// 默认优先分享直链，只有真实失败（416）后才转存恢复。
// 只有用户明确开启“先转存”且已登录时才直接取自有副本；检查链接始终保持只读。
export function shareLinkAction({ hasDirectLink = false, loggedIn = false, restoreFirst = false, restoreMissing = false } = {}) {
  if (!restoreMissing) return hasDirectLink ? 'direct' : 'missing'
  if (hasDirectLink && !(restoreFirst && loggedIn)) return 'direct'
  if (!loggedIn) return 'login-required'
  return 'restore'
}
