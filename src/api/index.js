import { GM_xmlhttpRequest } from '$'
import { isSharePage, getShareId, getSharePageData } from '../utils/index.js'

import { driveDeviceId } from '../utils/drive.js'
import { pikpakError, readResponse } from '../utils/pikpakResponse.js'
import { collectPages } from '../utils/queue.js'
import { pickDownloadLink, shareLinkAction } from '../utils/downloadLink.js'

// 对列表请求与 RPC 都校验 HTTP 状态，禁止把错误 JSON 当作空文件夹。
async function request(url, { method = 'GET', data, headers = {}, action = '读取目录' } = {}) {
  const body = data ? JSON.stringify(data) : undefined
  if (body) headers = { 'Content-Type': 'application/json', ...headers }
  const timeout = 30000
  let status, response
  if (typeof GM_xmlhttpRequest === 'function') {
    const result = await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, headers, data: body, timeout, responseType: 'json',
        onload: resolve,
        ontimeout: () => reject(new Error('请求超时')),
        onabort: () => reject(new Error('请求已取消')),
        onerror: () => reject(new Error(method === 'GET'
          ? '请求失败。请检查网络，更新油猴脚本并确认允许访问 api-drive.mypikpak.com。'
          : 'RPC 请求失败，请检查网络和脚本授权'))
      })
    })
    status = result.status
    response = result.response ?? result.responseText
  } else {
    const result = await fetch(url, { method, headers, body, cache: 'no-store', signal: AbortSignal.timeout(timeout) })
    status = result.status
    response = await result.text()
  }
  return readResponse(status, response, method, action)
}

// ── 请求头构造 ──

function getHeader() {
  let token = ''
  let captcha = ''
  let clientId = ''
  const storage = window.localStorage

  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (!key) continue

    if (key.startsWith('credentials')) {
      let tokenData
      try { tokenData = JSON.parse(storage.getItem(key) || '{}') } catch { continue }
      if (!tokenData) continue
      if (tokenData.access_token) token = (tokenData.token_type || 'Bearer') + ' ' + tokenData.access_token
      continue
    }

    if (key.startsWith('captcha')) {
      let tokenData
      try { tokenData = JSON.parse(storage.getItem(key) || '{}') } catch { continue }
      if (!tokenData) continue
      if (!tokenData.captcha_token) continue
      captcha = tokenData.captcha_token
      const match = key.match(/captcha_(.+)/)
      clientId = (match && match[1]) || ''
    }
  }

  const xDeviceId = driveDeviceId(storage.getItem('deviceid'))

  const headers = {
    Authorization: token,
    'x-device-id': xDeviceId,
    'x-client-id': clientId,
    'x-captcha-token': captcha
  }

  // 分享页 API 需要带 referer
  if (isSharePage()) {
    headers.Referer = location.href
  }

  return headers
}

// ── 文件列表 API ──

async function readDirectory(url, cancelled, recent = false) {
  const files = await collectPages(async token => {
    const page = new URL(url)
    if (token) page.searchParams.set('page_token', token)
    const data = await request(page.href, { headers: getHeader() })
    if (!recent) return data
    if (!Array.isArray(data.events)) throw new Error('最近保存列表不可用')
    return {
      next_page_token: data.next_page_token,
      files: data.events.map(event => event.reference_resource).filter(Boolean)
    }
  }, cancelled)
  return { files }
}

export function getList(parentId, cancelled) {
  const recent = parentId === 'recent'
  const url = new URL('https://api-drive.mypikpak.com/drive/v1/' + (recent ? 'events' : 'files'))
  url.searchParams.set('thumbnail_size', 'SIZE_MEDIUM')
  url.searchParams.set('limit', recent ? '100' : '500')
  if (!recent) {
    url.searchParams.set('parent_id', parentId || '')
    url.searchParams.set('with_audit', 'true')
    url.searchParams.set('filters', JSON.stringify({ phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } }))
  }
  return readDirectory(url, cancelled, recent)
}

// ── 下载链接 API ──

export async function getDownload(id, { restoreMissing = false, restoreFirst = false } = {}) {
  // 分享页：使用 share/file_info 接口
  if (isSharePage()) {
    const shareId = getShareId()
    if (!shareId) throw new Error('无法获取下载链接：缺少 shareId')

    const data = getSharePageData()
    const passCodeToken = data?.data?.pass_code_token || ''
    if (!passCodeToken) throw new Error('无法获取下载链接：缺少 pass_code_token')

    const url = `https://api-drive.mypikpak.com/drive/v1/share/file_info?share_id=${shareId}&file_id=${encodeURIComponent(id)}&pass_code_token=${encodeURIComponent(passCodeToken)}`
    const headers = getHeader()

    const res = await request(url, { headers, action: '取链' })
    const fileInfo = res?.file_info
    if (!fileInfo) throw new Error('无法获取下载链接：file_info 为空')

    // 检查链接保持只读；真正提交时默认优先分享直链，只有确实没有直链，
    // 或用户主动开启 restoreFirst 时才先转存。失效直链由 416 修复流程兜底。
    const link = pickDownloadLink(fileInfo)
    const action = shareLinkAction({
      hasDirectLink: !!link, loggedIn: !!headers.Authorization, restoreFirst, restoreMissing
    })
    if (action === 'direct') return { ...fileInfo, web_content_link: link }
    if (action === 'missing') {
      throw new Error('分享接口未返回可用直链。该文件可能受分享权限或转码限制；请直接点“重试”或重新提交，脚本会在登录状态下转存临时副本。')
    }
    if (action === 'login-required') {
      throw new Error('分享接口未返回可用直链，且当前未登录 PikPak，无法转存临时副本。请登录并刷新分享页后重试。')
    }

    const ancestors = await findShareAncestors(shareId, id, passCodeToken)
    const restored = await restoreShareFile(shareId, [id], passCodeToken, { ancestors })
    const ownId = restored[id]
    if (!ownId) throw new Error('临时转存任务完成，但没有返回副本编号')
    try {
      const ownInfo = await getOwnDownload(ownId)
      const ownLink = pickDownloadLink(ownInfo)
      if (!ownLink) throw new Error('临时副本已转存，但 PikPak 仍未返回可用直链，请稍后重试')
      return { ...ownInfo, web_content_link: ownLink, restored_own_id: ownId }
    } catch (error) {
      // 副本已经创建；即使后续取链失败，也必须把编号交给清理队列，否则会遗留“Pack From Shared”文件。
      if (error && typeof error === 'object') error.ownId = ownId
      throw error
    }
  }

  // 普通页面
  const fileInfo = await request(`https://api-drive.mypikpak.com/drive/v1/files/${encodeURIComponent(id)}?`, { headers: getHeader(), action: '取链' })
  const link = pickDownloadLink(fileInfo)
  if (!link) throw new Error('PikPak 未返回可用下载链接，请稍后重试或刷新页面')
  return { ...fileInfo, web_content_link: link }
}

// 恢复下载时，即使当前标签页是分享页，也明确读取自有云盘中的临时副本。
export function getOwnDownload(id) {
  return request(`https://api-drive.mypikpak.com/drive/v1/files/${encodeURIComponent(id)}?_magic=2021&usage=FETCH`, { headers: getHeader(), action: '取回下载链接' })
}

// 账号容量与月度传输额度只读查询。PikPak 没有公开的按日下载/转存用量接口。
export function getQuotaAbout() {
  return request('https://api-drive.mypikpak.com/drive/v1/about', { headers: getHeader(), action: '读取账号空间' })
}

export function getTransferQuota() {
  return request('https://api-drive.mypikpak.com/vip/v1/quantity/list?type=transfer', { headers: getHeader(), action: '读取月度传输额度' })
}

// ── Aria2 RPC 推送 ──

export function pushToAria(url, data) {
  return request(url, { method: 'POST', data })
}

// ── 分享页：fetch 拦截器追踪 parent_id ──

let shareObserverInstalled = false
let currentShareId
let currentShareParentId = undefined // undefined=未初始化, null=根目录, string=文件夹ID

export function installShareObserver() {
  if (shareObserverInstalled) return
  shareObserverInstalled = true

  const originalFetch = window.fetch.bind(window)

  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input
      : (input instanceof Request ? input.url : String(input))

    if (url.includes('/drive/v1/share/detail')) {
      try {
        const urlObj = new URL(url, location.origin)
        const parentId = urlObj.searchParams.get('parent_id') || null
        currentShareId = urlObj.searchParams.get('share_id')
        if (currentShareParentId !== parentId) {
          currentShareParentId = parentId
        }
      } catch (e) { /* ignore parse errors */ }
    }

    return originalFetch(input, init)
  }
}

// 从 Pinia store 初始化 parent_id
function initShareParentIdFromPinia() {
  const data = getSharePageData()
  if (!data) return

  const pathParts = location.pathname.split('/').filter(Boolean)

  // 根目录: /s/:shareId → pathParts = ['s', shareId], length = 2
  if (pathParts.length <= 2) {
    currentShareParentId = null
    return
  }

  // 子文件夹: /s/:shareId/:encodedFolderId → pathParts = ['s', shareId, encodedFolderId], length = 3
  // 注意：URL 中的 encodedFolderId 不能直接用作 API 的 parent_id，必须从 Pinia store 获取真实 ID
  const files = Array.isArray(data.curDirFiles) ? data.curDirFiles : data.curDirFiles?.files
  const dirs = data.dirs || []
  const detail = data.detail || {}
  const detailKeys = Object.keys(detail)

  currentShareParentId = files?.[0]?.parent_id
    || (dirs.length && detail[dirs[dirs.length - 1]] ? dirs[dirs.length - 1] : null)
    || detailKeys[detailKeys.length - 1]
    || undefined
}

// ── 分享页 API ──

export function fetchShareFiles(shareId, parentId, passCodeToken, cancelled) {
  const url = new URL('https://api-drive.mypikpak.com/drive/v1/share/detail')
  url.search = new URLSearchParams({
    share_id: shareId, limit: '100', thumbnail_size: 'SIZE_LARGE', order: '6', folders_first: 'true'
  })
  if (parentId) url.searchParams.set('parent_id', parentId)
  if (passCodeToken) url.searchParams.set('pass_code_token', passCodeToken)
  return readDirectory(url, cancelled)
}

export function getShareParentId() {
  if (location.pathname.split('/').filter(Boolean).length <= 2) return null
  if (currentShareId !== getShareId()) {
    currentShareId = getShareId()
    currentShareParentId = undefined
  }
  if (currentShareParentId == null) initShareParentIdFromPinia()
  return currentShareParentId
}

export function restoreToDrive(shareId, fileIds, passCodeToken) {
  return request(
    'https://api-drive.mypikpak.com/drive/v1/share/restore',
    {
      method: 'POST',
      data: { share_id: shareId, file_ids: fileIds, pass_code_token: passCodeToken },
      headers: getHeader()
    }
  )
}

export function shareRestoreToken() {
  return getSharePageData()?.data?.pass_code_token || ''
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function traceIds(trace, fileIds) {
  let value = trace
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = null }
  }
  if (Array.isArray(value)) return fileIds.map((_, i) => value[i])
  if (value && typeof value === 'object') return fileIds.map(id => value[id])
  return []
}

function traceMap(trace, ids) {
  const mapped = traceIds(trace, ids)
  return ids.every((_, i) => mapped[i]) ? Object.fromEntries(ids.map((id, i) => [id, mapped[i]])) : null
}

// 在分享根目录逐层定位文件，只有祖先链完整时才调用转存。
export async function findShareAncestors(shareId, fileId, passCodeToken, cancelled = () => false) {
  const queue = [{ parent: '', path: [] }]
  const seen = new Set()
  while (queue.length) {
    if (cancelled()) throw new Error('已停止读取')
    const { parent, path } = queue.shift()
    if (seen.has(parent)) continue
    seen.add(parent)
    const { files } = await fetchShareFiles(shareId, parent, passCodeToken, cancelled)
    if (files.some(file => file.id === fileId)) return path
    for (const file of files) {
      if (file.kind === 'drive#folder' && !seen.has(file.id)) {
        queue.push({ parent: file.id, path: [...path, file.id] })
      }
    }
  }
  throw new Error('未找到原分享文件，可能已被分享者移除或移动')
}

export async function restoreShareFile(shareId, fileIds, passCodeToken, { ancestors = [], timeout = 90000, interval = 1000 } = {}) {
  if (!shareId) throw new Error('缺少分享编号，无法恢复云端临时文件')
  if (!passCodeToken) throw new Error('分享访问令牌不可用，请刷新分享页后重试')
  const ids = Array.isArray(fileIds) ? fileIds : [fileIds]
  const body = {
    share_id: shareId, file_ids: ids, pass_code_token: passCodeToken,
    params: { trace_file_ids: ids.join(',') }
  }
  if (ancestors.length) body.ancestor_ids = ancestors
  const response = await request('https://api-drive.mypikpak.com/drive/v1/share/restore', {
    method: 'POST', data: body, headers: getHeader(), action: '恢复云端临时文件'
  })
  if (response?.error || response?.error_code) {
    throw new Error(response.error_description || response.error || '恢复云端临时文件失败')
  }
  const immediate = traceMap(response?.params?.trace_file_ids, ids)
  if (immediate) return immediate

  const taskId = response?.task_id || response?.id
  if (!taskId) throw new Error('恢复任务未返回任务编号')
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const task = await request(`https://api-drive.mypikpak.com/drive/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: getHeader(), action: '查询恢复任务'
    })
    const status = String(task?.status || task?.phase || task?.state || '').toUpperCase()
    if (/ERROR|FAILED|CANCEL/.test(status)) {
      throw new Error(task?.error_description || task?.error || '恢复云端临时文件失败')
    }
    const completed = /COMPLETE|SUCCESS|FINISH|DONE/.test(status) || Number(task?.progress) >= 100
    const trace = task?.params?.trace_file_ids
    if (completed || trace) {
      const mapped = traceMap(trace, ids)
      if (mapped) return mapped
    }
    await wait(interval)
  }
  throw new Error('恢复云端临时文件超时，请稍后重试')
}

async function waitForDriveTask(taskId, action, timeout = 60000, interval = 1000) {
  if (!taskId) return
  const until = Date.now() + timeout
  while (Date.now() < until) {
    let task
    try {
      task = await request(`https://api-drive.mypikpak.com/drive/v1/tasks/${encodeURIComponent(taskId)}`, {
        headers: getHeader(), action: '查询' + action + '任务'
      })
    } catch (error) {
      // 任务完成得很快时可能已经从任务列表移除，按已完成处理。
      if (/not.?found|not exist|不存在/i.test(String(error?.message || ''))) return
      throw error
    }
    const phase = String(task?.phase || task?.status || task?.state || '').toUpperCase()
    if (/ERROR|FAILED|CANCEL/.test(phase)) {
      throw new Error(task?.error_description || task?.error || (action + '失败'))
    }
    if (/COMPLETE|SUCCESS|FINISH|DONE/.test(phase) || Number(task?.progress) >= 100) return
    await wait(interval)
  }
  throw new Error(action + '超时，请稍后重试')
}

function assertDriveResult(response, action) {
  if (response?.error || response?.error_code || response?.error_description) {
    throw pikpakError(200, response, action)
  }
  return response
}

// 删除脚本创建的临时副本。batchTrash 只是移入回收站，仍会占用网盘空间；
// 这里按文件编号永久删除，不会动其他文件。
export async function deleteOwnFilesPermanently(fileIds) {
  const ids = (Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean)
  if (!ids.length) return {}
  const action = '永久删除临时转存文件'
  const response = assertDriveResult(await request('https://api-drive.mypikpak.com/drive/v1/files:batchDelete', {
    method: 'POST', data: { ids }, headers: getHeader(), action
  }), action)
  await waitForDriveTask(response?.task_id || response?.id, action)
  return response
}

// 清空整个回收站是用户的显式选择；只由界面确认或 opt-in 的自动清理调用。
export async function emptyTrash() {
  const action = '清空回收站'
  const response = assertDriveResult(await request('https://api-drive.mypikpak.com/drive/v1/files/trash:empty', {
    method: 'PATCH', headers: getHeader(), action
  }), action)
  await waitForDriveTask(response?.task_id || response?.id, action)
  return response
}
