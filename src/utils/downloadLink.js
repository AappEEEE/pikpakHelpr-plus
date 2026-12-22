const HTTP_URL = /^https?:\/\//i

export function validHttpUrl(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!HTTP_URL.test(text)) return ''
  try {
    const url = new URL(text)
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? text : ''
  } catch {
    return ''
  }
}

// 返回链接及字段名；字段名只用于日志，不包含签名参数。
export function findDownloadLink(payload) {
  const candidates = []
  const seen = new Set()
  const add = (value, source) => {
    const link = validHttpUrl(value)
    if (!link || seen.has(link)) return
    seen.add(link)
    candidates.push({ url: link, source })
  }
  const addContainer = (value, source) => {
    if (typeof value === 'string') add(value, source)
    else if (value && typeof value === 'object') {
      add(value.url, source + '.url')
      add(value.href, source + '.href')
      if (value.link) addContainer(value.link, source + '.link')
    }
  }
  const addLinks = (links, prefix) => {
    if (!links || typeof links !== 'object' || Array.isArray(links)) return
    const preferred = ['application/octet-stream', 'original', 'download', 'default']
    for (const key of preferred) {
      if (Object.prototype.hasOwnProperty.call(links, key)) addContainer(links[key], prefix + '.' + key)
    }
    for (const [key, value] of Object.entries(links)) {
      if (!preferred.includes(key)) addContainer(value, prefix + '.' + key)
    }
  }
  const addMedia = (media, path) => {
    if (typeof media === 'string') add(media, path)
    else if (media && typeof media === 'object') {
      if (typeof media.link === 'string') add(media.link, path + '.link')
      else if (media.link && typeof media.link === 'object') add(media.link.url, path + '.link.url')
      add(media.url, path + '.url')
    }
  }
  const addInfo = (info, prefix) => {
    if (!info || typeof info !== 'object' || Array.isArray(info)) return
    for (const key of ['web_content_link', 'webContentLink', 'download_url', 'downloadUrl']) {
      if (typeof info[key] === 'string') add(info[key], prefix + '.' + key)
    }
    if (info.links) addLinks(info.links, prefix + '.links')
    if (Array.isArray(info.medias)) {
      const origin = []
      const others = []
      info.medias.forEach((media, index) => {
        const path = prefix + '.medias[' + index + ']'
        if (media?.is_origin === true || media?.isOrigin === true) origin.push([media, path])
        else others.push([media, path])
      })
      for (const [media, path] of [...origin, ...others]) addMedia(media, path)
    }
  }

  // 先检查标准 file_info 位置，再兼容个别登录响应把链接放在外层或 data 中。
  addInfo(payload, 'response')
  addInfo(payload?.file_info, 'file_info')
  addInfo(payload?.fileInfo, 'fileInfo')
  addInfo(payload?.data, 'data')
  addInfo(payload?.data?.file_info, 'data.file_info')
  addInfo(payload?.data?.fileInfo, 'data.fileInfo')
  return candidates[0] || null
}

export function extractDownloadLink(payload) {
  return findDownloadLink(payload)?.url || ''
}

// 只有明确的 error 状态且错误文本指向 416 才触发转存；Aria2 的 errorCode 22 也用于其它 4xx。
export function isHttp416(task) {
  if (!task || task.status !== 'error') return false
  if (String(task.errorCode ?? task.error_code ?? '') === '416') return true
  const text = String(task.errorMessage || task.error_message || task.error || '')
  return /\b416\b|range\s+not\s+satisfiable|requested\s+range/i.test(text)
}

// PikPak Drive 的真实任务状态是 phase=PHASE_TYPE_PENDING/RUNNING/COMPLETE/ERROR。
// 少数兼容响应或测试使用 status/state；只有完全读不到状态时才参考 progress。
export function classifyDriveTask(task) {
  const raw = String(task?.phase || task?.status || task?.state || '').trim().toUpperCase()
  const state = raw.replace(/^PHASE_TYPE_/, '')
  if (/^(COMPLETE|COMPLETED|SUCCESS|SUCCEEDED|FINISH|FINISHED|DONE)$/.test(state)) return 'complete'
  if (/^(ERROR|FAILED|FAIL|CANCEL|CANCELLED|CANCELED|ABORTED|TIMEOUT)$/.test(state)) return 'error'
  if (!raw && Number(task?.progress) >= 100) return 'complete'
  return 'pending'
}

export function driveTaskError(task) {
  const status = String(task?.phase || task?.status || task?.state || '未知状态').trim()
  const detail = task?.params?.error_detail || task?.error_description || task?.message || task?.error || ''
  return detail ? status + '：' + String(detail).slice(0, 240) : status
}

// 真实 restore 回执为 restore_status / restore_task_id。不要把通用 file_id 误当作新副本编号。
export function readRestoreTaskId(payload) {
  if (!payload || typeof payload !== 'object') return ''
  return [payload.restore_task_id, payload.restoreTaskId, payload.task_id, payload.id]
    .find(value => typeof value === 'string' && value.trim()) || ''
}

// 仅转存当前选中的单个分享文件到本次独占目录；祖先目录编号用于子目录内文件。
export function buildShareRestorePayload(job = {}) {
  const shareId = typeof job.shareId === 'string' ? job.shareId : ''
  const source = job.source && typeof job.source === 'object' ? job.source : {}
  const fileId = typeof source.fileId === 'string' ? source.fileId : ''
  const containerId = typeof job.containerId === 'string' ? job.containerId : ''
  if (!shareId || !fileId) throw new Error('临时转存缺少分享编号或文件编号')
  if (!containerId || containerId === fileId) throw new Error('临时转存缺少本次创建的独立目录编号')
  const data = {
    share_id: shareId,
    file_ids: [fileId],
    pass_code_token: typeof job.passCodeToken === 'string' ? job.passCodeToken : '',
    parent_id: containerId,
    specify_parent_id: true,
    // PikPak 的转存请求用该字段追踪本次任务；任务详情会返回“分享文件 → 新副本”的映射。
    params: { trace_file_ids: fileId }
  }
  const ancestors = Array.isArray(source.ancestors)
    ? source.ancestors.filter(id => typeof id === 'string' && id && id !== fileId) : []
  if (ancestors.length) data.ancestor_ids = ancestors
  return data
}

// 临时目录由本次转存单独创建，正常只有一个新文件。优先使用
// original_share_id/original_file_id 归属标记；找不到标记时才接受目录内唯一的未标记文件。
export function pickRestoredFile(files, shareFileId, shareId = '') {
  if (!Array.isArray(files) || !shareFileId) return ''
  const candidates = files.filter(file => {
    if (!file || typeof file.id !== 'string' || !file.id || file.id === shareFileId) return false
    return file.kind !== 'drive#folder' && file.isFolder !== true
  })
  if (!candidates.length) return ''
  const paramsOf = file => file.params && typeof file.params === 'object' ? file.params : {}
  const orig = (params, snake, camel) => params[snake] ?? params[camel] ?? ''
  const sourceMarked = candidates.filter(file => {
    const params = paramsOf(file)
    const originalFile = orig(params, 'original_file_id', 'originalFileId')
    const originalShare = orig(params, 'original_share_id', 'originalShareId')
    if (originalFile && originalFile !== shareFileId) return false
    if (shareId && originalShare && originalShare !== shareId) return false
    return originalFile === shareFileId
  })
  const untagged = candidates.filter(file => {
    const params = paramsOf(file)
    return !orig(params, 'original_file_id', 'originalFileId') &&
      !orig(params, 'original_share_id', 'originalShareId')
  })
  const pool = sourceMarked.length ? sourceMarked : untagged
  return pool.length === 1 ? pool[0].id : ''
}

// 解析 share/restore 或转存任务返回的 trace_file_ids。无法唯一确认时返回 null，绝不猜测副本编号。
export function readRestoreOwnId(trace, shareFileId) {
  let value = trace
  for (let depth = 0; depth < 3 && typeof value === 'string'; depth++) {
    const text = value.trim()
    if (!text) return null
    if (text.startsWith('{') || text.startsWith('[') || text.startsWith('"')) {
      try { value = JSON.parse(text); continue } catch { return null }
    }
    // 单文件请求允许服务端直接返回一个编号，但必须与分享文件编号不同。
    if (text !== shareFileId && !/[\s,{}[\]]/.test(text) && text.length <= 256) return text
    return null
  }
  let ownId = ''
  if (Array.isArray(value)) {
    if (value.length === 1 && typeof value[0] === 'string') ownId = value[0]
  } else if (value && typeof value === 'object') {
    if (typeof value[shareFileId] === 'string') ownId = value[shareFileId]
    else if (Array.isArray(value[shareFileId]) && value[shareFileId].length === 1) ownId = value[shareFileId][0]
  }
  ownId = typeof ownId === 'string' ? ownId.trim() : ''
  if (!ownId || ownId === shareFileId || ownId.length > 256) return null
  return ownId
}

// share/restore 的直接回执或任务详情。trace_file_ids 仍是最可靠的来源；
// 对部分直接返回新编号的版本，只接受明确代表“本次新建副本”的字段，且在单文件请求中必须唯一。
export function readRestorePayload(payload, shareFileId) {
  if (!payload || typeof payload !== 'object') return null
  const containers = [
    payload?.params?.trace_file_ids,
    payload?.trace_file_ids,
    payload?.params?.traceFileIds,
    payload?.traceFileIds
  ]
  for (const trace of containers) {
    const id = readRestoreOwnId(trace, shareFileId)
    if (id) return id
  }
  for (const key of ['own_file_ids', 'restored_file_ids', 'new_file_ids']) {
    const value = payload[key]
    if (Array.isArray(value) && value.length === 1) {
      const id = readRestoreOwnId(value[0], shareFileId)
      if (id) return id
    }
  }
  // 不读取通用 file_ids：某些任务响应中它仍指向分享源文件。
  return null
}
