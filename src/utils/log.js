export const LOG_LABELS = {
  direct: '直链抓取',
  restore: '临时转存',
  ownLink: '云盘取链',
  push: '推送 Aria2',
  download: '下载监控',
  abandon: '放弃任务',
  delete: '删除临时文件',
  trash: '清理回收站',
  error: '自动恢复'
}

// 日志只保留步骤与状态，不记录签名链接、访问令牌或请求头。
export function redactLog(message) {
  return String(message ?? '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[签名链接已隐藏]')
    .replace(/\b(Bearer|token)\s*(?:[:=]\s*|\s+)[^\s;；,，。]+/gi, '$1 [已隐藏]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 600)
}

export function logStep(step, message, level = 'info', logger = console) {
  const entry = {
    at: Date.now(),
    step,
    level,
    message: redactLog(message)
  }
  const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'
  try {
    logger?.[method]?.('[PikPak助手][' + (LOG_LABELS[step] || step) + '] ' + entry.message)
  } catch { /* 控制台不可用时仍继续业务流程 */ }
  return entry
}
