import { GM_xmlhttpRequest } from '$'
import { isSharePage, getShareId, getSharePageData } from '../utils/index.js'

import { driveDeviceId } from '../utils/drive.js'
import { pikpakError, readResponse } from '../utils/pikpakResponse.js'
import { collectPages } from '../utils/queue.js'
import {
  extractDownloadLink, findDownloadLink, readRestorePayload,
  classifyDriveTask, driveTaskError, pickRestoredFile,
  buildShareRestorePayload, readRestoreTaskId
} from '../utils/downloadLink.js'
import { logStep } from '../utils/log.js'

// 对列表请求与 RPC 都校验 HTTP 状态，禁止把错误 JSON 当作空文件夹。
async function request(url, { method = 'GET', data, headers = {}, action = '读取目录', allowEmpty = false, pikpak = false } = {}) {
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
  if (allowEmpty && (status === 204 || status === 205 || response == null || response === '')) return {}
  const result = readResponse(status, response, method, action)
  if (pikpak && (result?.error || result?.error_description)) throw pikpakError(status, result, action)
  return result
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

// 仅在运行时判断登录态，不缓存、不上报任何令牌内容。
export function hasPikPakLogin() {
  return Boolean(getHeader().Authorization)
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

export async function getDownload(id) {
  // 分享页：使用 share/file_info 接口
  if (isSharePage()) {
    const shareId = getShareId()
    if (!shareId) throw new Error('无法获取下载链接：缺少 shareId')

    const data = getSharePageData()
    const passCodeToken = data?.data?.pass_code_token || ''
    const url = new URL('https://api-drive.mypikpak.com/drive/v1/share/file_info')
    url.searchParams.set('share_id', shareId)
    url.searchParams.set('file_id', id)
    // 无提取码的公开分享只带 share_id/file_id；有 pass_code_token 时继续携带。
    if (passCodeToken) url.searchParams.set('pass_code_token', passCodeToken)

    const res = await request(url.href, { headers: getHeader(), action: '取链', pikpak: true })
    const fileInfo = res?.file_info ?? res?.fileInfo ?? res?.data?.file_info ?? res?.data?.fileInfo ?? res?.data ?? res
    if (!fileInfo || typeof fileInfo !== 'object') throw new Error('无法获取下载链接：file_info 为空')

    // 登录后的分享响应可能把直链放在外层、data 或不同的链接字段中。
    // findDownloadLink 不直接访问缺失的 link.url，优先选择原始文件链接，随后用标准字段回填。
    const found = findDownloadLink(res)
    if (!found) throw new Error('无法获取下载链接：分享响应中没有可用的 HTTP(S) 直链')
    logStep('direct', '分享页直链抓取成功（响应字段 ' + found.source + '，登录/匿名自适应）')
    return { ...fileInfo, web_content_link: found.url }
  }

  // 普通页面
  return request(`https://api-drive.mypikpak.com/drive/v1/files/${encodeURIComponent(id)}?_magic=2021&usage=FETCH`, {
    headers: getHeader(), action: '取链', pikpak: true
  })
}

// ── 个人云盘取链 / 临时转存 / 回收站（仅自动恢复运行时调用） ──

function requireLoginHeader(action) {
  const headers = getHeader()
  if (!headers.Authorization || !/\s\S/.test(headers.Authorization)) {
    throw new Error(action + '需要已登录的 PikPak 账号')
  }
  return headers
}

export async function getOwnDownloadLink(id) {
  if (typeof id !== 'string' || !id) throw new Error('个人云盘取链缺少文件编号')
  const res = await request(`https://api-drive.mypikpak.com/drive/v1/files/${encodeURIComponent(id)}?_magic=2021&usage=FETCH`, {
    headers: requireLoginHeader('个人云盘取链'), action: '个人云盘取链', pikpak: true
  })
  const link = extractDownloadLink(res)
  if (!link) throw new Error('个人云盘响应中没有可用的 HTTP(S) 直链')
  return link
}

// 账号容量与月度传输额度只读查询（沿用 v2.5.2 的额度栏）。
export function getQuotaAbout() {
  return request('https://api-drive.mypikpak.com/drive/v1/about', { headers: getHeader(), action: '读取账号空间' })
}

export function getTransferQuota() {
  return request('https://api-drive.mypikpak.com/vip/v1/quantity/list?type=transfer', { headers: getHeader(), action: '读取月度传输额度' })
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const taskMissing = error => /\b404\b|not.?found|不存在/i.test(String(error?.message || ''))

function uncertain(message) {
  return Object.assign(new Error(message), { uncertain: true })
}

function markMutationUncertain(error) {
  if (error && typeof error === 'object' &&
      (error.status == null || error.status >= 500 || error.status === 408)) {
    error.uncertain = true
  }
  return error
}

async function waitForTask(taskId, { missingIsSuccess = false, timeout = 45000, interval = 900 } = {}) {
  if (!taskId) return {}
  const deadline = Date.now() + timeout
  for (;;) {
    let task
    try {
      task = await request(`https://api-drive.mypikpak.com/drive/v1/tasks/${encodeURIComponent(taskId)}`, {
        headers: requireLoginHeader('查询后台任务'), action: '查询后台任务', pikpak: true
      })
    } catch (error) {
      if (taskMissing(error)) {
        if (missingIsSuccess) return {}
        throw uncertain('后台任务在完成前已不可查询，无法确认是否已生成副本')
      }
      throw error
    }
    const state = classifyDriveTask(task)
    if (state === 'complete') return task
    if (state === 'error') {
      // phase=PHASE_TYPE_ERROR 是服务端明确的终态，不是网络不确定性。
      throw Object.assign(new Error('PikPak 后台任务失败（' + driveTaskError(task) + '）'), { taskFailed: true })
    }
    if (Date.now() >= deadline) throw uncertain('等待 PikPak 后台任务超时，结果不确定')
    await delay(interval)
  }
}

// 为本次临时转存单独建一个空目录。后续只对该目录做清理，绝不触碰网盘原有文件。
export async function createTempFolder() {
  const suffix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  let res
  try {
    res = await request('https://api-drive.mypikpak.com/drive/v1/files', {
      method: 'POST',
      data: { kind: 'drive#folder', name: 'PikPakHelperPlus_tmp_' + suffix },
      headers: requireLoginHeader('创建临时转存目录'), action: '创建临时转存目录', pikpak: true
    })
  } catch (error) {
    throw markMutationUncertain(error)
  }
  // 创建接口在不同服务端版本会返回 `{file:{id}}`、`{data:{file:{id}}}` 或文件对象本身。
  const id = res?.file?.id || res?.data?.file?.id || res?.data?.id || res?.id
  if (typeof id !== 'string' || !id) throw uncertain('创建临时转存目录后未返回可验证的目录编号')
  return id
}

export async function listOwnFolder(folderId) {
  if (typeof folderId !== 'string' || !folderId) throw new Error('读取临时目录缺少目录编号')
  const files = []
  const visited = new Set()
  let token = ''
  do {
    if (visited.has(token)) throw new Error('临时目录分页标记重复，列表不完整')
    visited.add(token)
    const url = new URL('https://api-drive.mypikpak.com/drive/v1/files')
    url.searchParams.set('parent_id', folderId)
    url.searchParams.set('limit', '500')
    url.searchParams.set('with_audit', 'false')
    url.searchParams.set('filters', JSON.stringify({ trashed: { eq: false } }))
    if (token) url.searchParams.set('page_token', token)
    const data = await request(url.href, {
      headers: requireLoginHeader('读取临时转存目录'), action: '读取临时转存目录', pikpak: true
    })
    if (!Array.isArray(data?.files)) throw new Error('临时转存目录响应缺少文件列表')
    files.push(...data.files)
    token = data.next_page_token ?? ''
    if (typeof token !== 'string') throw new Error('临时目录分页标记无效')
  } while (token)
  return files
}

// 真实 restore 回执为 restore_status/restore_task_id，任务不保证带 trace_file_ids。
// 因此先等任务到 PHASE_TYPE_COMPLETE，再从本次单独创建的目录按来源标记确认唯一副本。
export async function restoreShareFile(job = {}) {
  const source = job?.source && typeof job.source === 'object' ? job.source : {}
  const fileId = typeof source.fileId === 'string' ? source.fileId : ''
  const containerId = typeof job.containerId === 'string' ? job.containerId : ''
  const shareId = typeof job.shareId === 'string' ? job.shareId : ''
  const data = buildShareRestorePayload(job)
  const headers = requireLoginHeader('临时转存')
  let res
  try {
    res = await request('https://api-drive.mypikpak.com/drive/v1/share/restore', {
      method: 'POST', data, headers, action: '临时转存', pikpak: true, allowEmpty: true
    })
  } catch (error) {
    throw markMutationUncertain(error)
  }
  const direct = readRestorePayload(res, fileId)
  if (direct) return direct
  const taskId = readRestoreTaskId(res)
  if (!taskId) throw uncertain('临时转存回执缺少 restore_task_id 或可确认的新副本编号')
  let task
  try {
    task = await waitForTask(taskId)
  } catch (error) {
    if (error?.taskFailed) error.uncertain = false
    throw error
  }
  const traced = readRestorePayload(task, fileId)
  if (traced) return traced
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await delay(750)
    const files = await listOwnFolder(containerId)
    const found = pickRestoredFile(files, fileId, shareId)
    if (found) return found
    if (files.some(file => file?.kind !== 'drive#folder' && file?.id && file.id !== fileId)) break
  }
  throw uncertain('临时转存任务已完成，但临时目录中未找到唯一的新副本，无法安全取链或清理')
}

export async function listTrash() {
  const ids = []
  const visited = new Set()
  let token = ''
  do {
    if (visited.has(token)) throw new Error('回收站分页标记重复，列表不完整')
    visited.add(token)
    const url = new URL('https://api-drive.mypikpak.com/drive/v1/files')
    url.searchParams.set('parent_id', '*')
    url.searchParams.set('with_audit', 'false')
    url.searchParams.set('limit', '500')
    url.searchParams.set('filters', JSON.stringify({ trashed: { eq: true } }))
    if (token) url.searchParams.set('page_token', token)
    const data = await request(url.href, {
      headers: requireLoginHeader('读取回收站'), action: '读取回收站', pikpak: true
    })
    if (!Array.isArray(data?.files)) throw new Error('回收站响应缺少文件列表')
    for (const item of data.files) {
      if (typeof item?.id !== 'string' || !item.id) throw new Error('回收站列表包含无法识别的项目')
      ids.push(item.id)
    }
    token = data.next_page_token ?? ''
    if (typeof token !== 'string') throw new Error('回收站分页标记无效')
  } while (token)
  return [...new Set(ids)]
}

async function batchAction(action, target) {
  const ids = (Array.isArray(target) ? target : [target])
    .map(id => typeof id === 'string' ? id.trim() : '')
    .filter(Boolean)
  if (!ids.length || ids.some(id => !id)) throw new Error(action + '缺少明确的目标编号')
  const headers = requireLoginHeader(action)
  const res = await request('https://api-drive.mypikpak.com/drive/v1/files:' + action, {
    method: 'POST', data: { ids: [...new Set(ids)] }, headers, action, pikpak: true, allowEmpty: true
  })
  // 批量删除/移入回收站是后台任务。等待终态后再读回收站，避免刚发请求就误判“没删掉”。
  const taskId = typeof res?.task_id === 'string' ? res.task_id
    : (typeof res?.id === 'string' ? res.id : '')
  if (taskId) await waitForTask(taskId, { missingIsSuccess: true })
  return res
}

export function trashOwnedFile(id) {
  return batchAction('batchTrash', id)
}

export function deleteOwnedFilePermanently(id) {
  return batchAction('batchDelete', id)
}

export async function emptyTrash() {
  const res = await request('https://api-drive.mypikpak.com/drive/v1/files/trash:empty', {
    method: 'PATCH', headers: requireLoginHeader('清空回收站'), action: '清空回收站', pikpak: true, allowEmpty: true
  })
  const taskId = typeof res?.task_id === 'string' ? res.task_id
    : (typeof res?.id === 'string' ? res.id : '')
  if (taskId) await waitForTask(taskId, { missingIsSuccess: true })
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
      data: { share_id: shareId, file_ids: fileIds, pass_code_token: passCodeToken,
        params: { trace_file_ids: fileIds.join(',') } },
      headers: getHeader(), action: '转存', pikpak: true
    }
  )
}
