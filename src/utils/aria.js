import { safePart } from './queue.js'
import { pickDownloadLink } from './downloadLink.js'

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
  const link = pickDownloadLink(info)
  if (!link) throw new Error('未获取到下载链接')
  return link
}

export async function submitFile(item, config, fetchLink, rpc, onFetched) {
  const options = fileOptions(item, config)
  const link = await resolveLink(item.id, async id => {
    const info = await fetchLink(id)
    if (onFetched) await onFetched(info)
    return info
  })
  let response
  try {
    response = await rpc(config, 'aria2.addUri', [[link], options])
  } catch (error) {
    throw new Error('未收到下载器回执，请到下载器确认后再重试：' + (error?.message || '连接失败'))
  }
  if (response?.error) {
    throw new Error(response.error.message === 'Unauthorized' ? 'RPC 密钥错误' : '下载器拒绝任务')
  }
  if (typeof response?.result !== 'string' || !response.result) throw new Error('下载器未返回任务编号')
  return response.result
}
