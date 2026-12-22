import { safePart } from './queue.js'
import { redactLog } from './log.js'

export function fileOptions(item, config) {
  const options = {}
  for (const entry of config.params.split(';')) {
    if (!entry.trim()) continue
    const index = entry.indexOf('=')
    const key = entry.slice(0, index).trim()
    if (index <= 0 || !/^[\w-]+$/.test(key)) throw new Error('其他参数请使用 key=value 格式')
    if (['dir', 'out', '__proto__'].includes(key)) throw new Error('请使用下载目录设置，不要覆盖 dir 或 out')
    options[key] = entry.slice(index + 1).trim()
  }
  options.out = safePart(item.name)
  if (config.path) {
    const sep = config.path.includes('\\') ? '\\' : '/'
    options.dir = [config.path.replace(/[\\/]+$/, ''), ...item.path.map(safePart)].join(sep) || sep
  }
  return options
}

export async function resolveLink(id, fetchLink) {
  const info = await fetchLink(id)
  const link = info?.web_content_link
  if (!/^https?:\/\//i.test(link)) throw new Error('未获取到下载链接')
  return link
}

// useHistory 对普通直链推送保留字符串 GID 回执，对显式临时转存返回完整对象。
// 批量提交只需要判断下载器是否真的分配了 GID，不能假设回执一定是其中一种形态。
export function receiptGid(receipt) {
  const gid = typeof receipt === 'string' ? receipt.trim() : String(receipt?.gid || '').trim()
  if (!gid) throw new Error('下载器未返回任务 GID')
  return gid
}

// 已有直链时直接提交；与 submitFile 一样区分“明确拒绝”和“未收到回执”。
export async function submitLink(item, config, link, rpc) {
  const options = fileOptions(item, config)
  if (!/^https?:\/\//i.test(link || '')) throw new Error('未获取到下载链接')
  let response
  try {
    response = await rpc(config, 'aria2.addUri', [[link], options])
  } catch (error) {
    throw Object.assign(new Error('未收到下载器回执，请到下载器确认后再重试：' + (error?.message || '网络错误')), { uncertain: true })
  }
  if (response?.error) {
    const message = String(response.error.message || '未知错误')
    throw new Error(message === 'Unauthorized' ? 'RPC 密钥错误，下载器拒绝任务' : '下载器拒绝任务：' + message)
  }
  if (typeof response?.result !== 'string' || !response.result.trim()) {
    throw Object.assign(new Error('下载器未返回任务编号，请到下载器确认后再重试'), { uncertain: true })
  }
  return response.result.trim()
}

export async function submitFile(item, config, fetchLink, rpc) {
  fileOptions(item, config)
  const link = await resolveLink(item.id, fetchLink)
  return submitLink(item, config, link, rpc)
}

// 放弃恢复任务时，只取消确实由本脚本提交且仍在队列中的 Aria2 任务。
// 已完成/失败的历史项无需取消；任何不确定结果都作为警告交给调用者，不能声称已停止下载。
export async function cancelAriaTasks(gids, rpc, listTasks) {
  const wanted = [...new Set((Array.isArray(gids) ? gids : [])
    .filter(gid => typeof gid === 'string' && gid.trim() && !gid.startsWith('manual-'))
    .map(gid => gid.trim()))]
  const result = { cancelled: [], skipped: [], warning: '' }
  if (!wanted.length) return result
  let tasks
  try {
    tasks = await listTasks()
  } catch (error) {
    result.warning = redactLog('无法读取下载器任务清单，未能确认取消：' + (error?.message || error || '未知错误'))
    return result
  }
  if (!(tasks instanceof Map)) {
    result.warning = '下载器返回了无法识别的任务清单，未能确认取消'
    return result
  }
  const warnings = []
  for (const gid of wanted) {
    const task = tasks.get(gid)
    if (!task || !['active', 'waiting', 'paused'].includes(task.status)) {
      result.skipped.push(gid)
      continue
    }
    let response
    try {
      response = await rpc('aria2.remove', [gid])
    } catch (error) {
      warnings.push(`GID=${gid.slice(0, 10)} 取消请求未收到回执：${error?.message || error || '网络错误'}`)
      continue
    }
    if (typeof response?.result === 'string' && response.result.trim() === gid) {
      result.cancelled.push(gid)
      continue
    }
    const reply = String(response?.error?.message || '下载器未返回移除回执')
    // 列清单和移除之间任务可能刚好完成或被用户处理；仅这类明确终态按“已不在队列”处理。
    if (response?.error && /not.?found|not exist|no such gid|already (?:removed|cancelled|canceled|complete|completed|finished|stopped)/i.test(reply)) {
      result.skipped.push(gid)
      continue
    }
    warnings.push(`GID=${gid.slice(0, 10)} 取消失败：${reply}`)
  }
  result.warning = redactLog(warnings.join('；'))
  return result
}
