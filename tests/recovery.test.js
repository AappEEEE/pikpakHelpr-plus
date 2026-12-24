import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRecoveryManager, RECOVERY_LIMITS, RECOVERY_PHASES } from '../src/utils/recovery.js'
import { readResponse } from '../src/utils/pikpakResponse.js'

const HOST = 'http://aria.example:6800/jsonrpc'
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

function setup(options = {}) {
  let stored
  let clock = 1_000
  let ids = 0
  let pushes = 0
  const calls = []
  const logs = []
  const trash = [...(options.trash || [])]
  const tasks = new Map(options.tasks || [['gid-direct', { gid: 'gid-direct', status: 'active' }]])
  const api = {
    async listAriaTasks() { return new Map(tasks) },
    async createTempFolder() {
      calls.push('createTempFolder')
      if (options.createFolderError) throw options.createFolderError
      return 'folder-own'
    },
    async startRestore(job) {
      calls.push(`startRestore:${job.containerId}:${job.source.fileId}:anc=${job.source.ancestors.join(',')}`)
      if (options.startRestore) return options.startRestore(job)
      return 'copy-own'
    },
    async getOwnDownloadLink(id) {
      calls.push(`getOwnDownloadLink:${id}`)
      if (options.getOwnDownloadLink) return options.getOwnDownloadLink(id)
      return `https://dl.example/private/${id}?token=link-secret`
    },
    async pushRecovered(config, job, link) {
      const gid = `gid-restored-${++pushes}`
      calls.push(`pushRecovered:${gid}:${job.ownId}`)
      if (options.pushRecovered) return options.pushRecovered(gid, link, job)
      tasks.set(gid, { gid, status: 'active' })
      return gid
    },
    async listTrash() {
      calls.push('listTrash')
      if (options.listTrash) return options.listTrash([...trash])
      return [...trash]
    },
    async trashOwn(id) {
      calls.push(`trashOwn:${id}`)
      if (options.trashOwn) return options.trashOwn(id, trash)
      if (!trash.includes(id)) trash.push(id)
      return { ids: [id] }
    },
    async deletePermanently(id) {
      calls.push(`deletePermanently:${id}`)
      if (options.deletePermanently) return options.deletePermanently(id, trash)
      const index = trash.indexOf(id)
      if (index >= 0) trash.splice(index, 1)
      return { ids: [id] }
    },
    async emptyTrash() {
      calls.push('emptyTrash')
      if (options.emptyTrash) return options.emptyTrash(trash)
      trash.splice(0)
      return { task_id: 'empty-task' }
    }
  }
  const manager = createRecoveryManager({
    read: () => clone(stored),
    write: value => { stored = clone(value) },
    getConfig: () => ({ host: HOST }),
    now: () => clock,
    newId: () => `job-${++ids}`,
    sleep: async () => {},
    logger: { info() {}, warn() {}, error() {} },
    sink: entry => logs.push(entry),
    limits: { retryDelayMs: 8_000, trashPollMs: 1 },
    api
  })
  return {
    manager, api, calls, logs, tasks, trash,
    current: () => manager.snapshot().jobs.at(-1),
    history: () => manager.snapshot().jobs,
    advance(ms = RECOVERY_LIMITS.retryDelayMs + 1) { clock += ms },
    register() {
      return manager.register({
        gid: 'gid-direct', host: HOST, shareId: 'share-1', passCodeToken: 'pass-secret',
        item: {
          id: 'share-file', name: 'movie.mkv', size: 42, path: ['Movies', 'movie.mkv'],
          parents: ['folder-a', '', 'folder-b', 'share-file']
        }
      })
    }
  }
}

const error416 = { status: 'error', errorCode: '22', errorMessage: 'HTTP response header was bad or unexpected: 416' }

async function prepareRecoveredDownload(h, expectedPhase = 'downloading') {
  const job = h.register()
  assert.equal(job.id, 'job-1')
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  const current = h.current()
  assert.equal(current.phase, expectedPhase)
  if (expectedPhase === 'downloading') assert.equal(current.currentGid, 'gid-restored-1')
  return current
}

test('下载失败后创建独立目录、转存单文件、云盘取链并重推；完成后只清本次目录并清空原本为空的回收站', async () => {
  const h = setup()
  const job = h.register()
  assert.equal(job.phase, 'watching')
  assert.deepEqual(job.source.ancestors, ['folder-a', 'folder-b'])
  await h.manager.sync()
  assert.equal(h.calls.filter(call => !call.startsWith('listAria')).length, 0)

  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  const restored = h.current()
  assert.equal(restored.phase, 'downloading')
  assert.equal(restored.containerId, 'folder-own')
  assert.equal(restored.ownId, 'copy-own')
  assert.equal(restored.currentGid, 'gid-restored-1')
  assert.equal(restored.repushAttempts, 1)
  assert.equal(restored.restoreAttempts, 1)
  assert.ok(h.calls.indexOf('createTempFolder') < h.calls.indexOf('startRestore:folder-own:share-file:anc=folder-a,folder-b'))
  assert.ok(!h.calls.some(call => call.startsWith('trashOwn')), '下载未完成前不应删除临时目录')

  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  const done = h.current()
  assert.equal(done.phase, 'done')
  assert.equal(done.tempRemoved, true)
  assert.equal(done.baselineTrashEmpty, true)
  assert.equal(done.stagedInTrash, true)
  assert.equal(done.cleanupAction, 'empty')
  assert.equal(done.passCodeToken, '')
  assert.deepEqual(h.trash, [])
  assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 1)
  assert.equal(h.calls.filter(call => call === 'startRestore:folder-own:share-file:anc=folder-a,folder-b').length, 1)
  assert.deepEqual(h.calls.filter(call => call === 'trashOwn:folder-own'), ['trashOwn:folder-own'])
  assert.equal(h.calls.some(call => call.startsWith('trashOwn:share-file') || call.startsWith('deletePermanently')), false)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  for (const step of ['restore', 'ownLink', 'push', 'download', 'delete', 'trash']) {
    assert.ok(h.logs.some(entry => entry.step === step), '应输出 ' + (RECOVERY_PHASES[step] || step) + ' 步骤日志')
  }
  assert.equal(JSON.stringify(h.logs).includes('pass-secret'), false)
  assert.equal(JSON.stringify(h.logs).includes('link-secret'), false)
  assert.equal(JSON.stringify(h.logs).includes('dl.example'), false)
})

test('回收站原有项目时绝不整桶清空，只精确删除本次临时目录', async () => {
  const h = setup({ trash: ['user-original-file'] })
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  const done = h.current()
  assert.equal(done.phase, 'done')
  assert.equal(done.tempRemoved, true)
  assert.equal(done.baselineTrashEmpty, false)
  assert.equal(done.cleanupAction, 'purge')
  assert.deepEqual(h.trash, ['user-original-file'])
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 0)
  assert.deepEqual(h.calls.filter(call => call === 'deletePermanently:folder-own'), ['deletePermanently:folder-own'])
  assert.equal(h.calls.some(call => call.includes('user-original-file')), false)
})

test('回收站同时列出本次临时目录与其子副本时，仍识别为同一任务并自动清空', async () => {
  const h = setup({
    trashOwn(id, trash) {
      trash.push(id, 'copy-own')
      return { ids: [id, 'copy-own'] }
    }
  })
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  const done = h.current()
  assert.equal(done.phase, 'done')
  assert.equal(done.tempRemoved, true)
  assert.equal(done.cleanupAction, 'empty')
  assert.deepEqual(h.trash, [])
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  assert.equal(h.calls.some(call => call.startsWith('deletePermanently')), false)
})

test('回收站有用户原文件且删除目录后残留本次子副本时，仅补删本任务对象', async () => {
  const h = setup({
    trash: ['user-original-file'],
    trashOwn(id, trash) {
      trash.push(id, 'copy-own')
      return { ids: [id, 'copy-own'] }
    },
    deletePermanently(id, trash) {
      // 模拟首次永久删除只移除了目录，云端暂时仍把子副本留在回收站。
      const index = trash.indexOf(id)
      if (index >= 0) trash.splice(index, 1)
      return { ids: [id] }
    }
  })
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'cleaning')
  assert.deepEqual(h.trash, ['user-original-file', 'copy-own'])
  h.advance()
  await h.manager.sync()
  const done = h.current()
  assert.equal(done.phase, 'done')
  assert.equal(done.tempRemoved, true)
  assert.equal(done.cleanupAction, 'purge')
  assert.deepEqual(h.trash, ['user-original-file'])
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 0)
  assert.deepEqual(
    h.calls.filter(call => call.startsWith('deletePermanently')),
    ['deletePermanently:folder-own', 'deletePermanently:copy-own']
  )
})

test('Aria2 明确报告的任意下载失败都自动临时转存一次并重推一次', async t => {
  const failures = [
    ['HTTP 416', error416],
    ['HTTP 403', { errorCode: '22', errorMessage: 'HTTP 403 Forbidden' }],
    ['No URI available', { errorCode: '1', errorMessage: 'No URI available.' }],
    ['只有通用错误码', { errorCode: '29' }]
  ]
  for (const [label, failure] of failures) {
    await t.test(label, async () => {
      const h = setup()
      h.register()
      h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'error', ...failure })
      await h.manager.sync()
      const job = h.current()
      assert.equal(job.phase, 'downloading')
      assert.equal(job.restoreAttempts, 1)
      assert.equal(job.linkAttempts, 0)
      assert.equal(job.repushAttempts, 1)
      assert.equal(job.containerId, 'folder-own')
      assert.equal(job.ownId, 'copy-own')
      assert.equal(job.currentGid, 'gid-restored-1')
      assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 1)
      assert.equal(h.calls.filter(call => call === 'startRestore:folder-own:share-file:anc=folder-a,folder-b').length, 1)
      assert.equal(h.calls.filter(call => call === 'getOwnDownloadLink:copy-own').length, 1)
      assert.equal(h.calls.filter(call => call === 'pushRecovered:gid-restored-1:copy-own').length, 1)
      assert.ok(h.logs.some(entry => entry.step === 'restore' &&
        entry.message.includes(label === '只有通用错误码' ? 'errorCode=29' : failure.errorMessage) &&
        entry.message.includes('不自动重试')))
    })
  }
})

test('任务被移除或快照连续缺失不是明确的下载失败，不自动转存', async () => {
  const removed = setup()
  removed.register()
  removed.tasks.set('gid-direct', { gid: 'gid-direct', status: 'removed' })
  await removed.manager.sync()
  assert.equal(removed.current().phase, 'failed')
  assert.match(removed.current().lastError, /为避免重复下载未触发转存/)
  assert.equal(removed.calls.some(call => /createTempFolder|startRestore|pushRecovered|trashOwn|emptyTrash/.test(call)), false)

  const missing = setup()
  missing.register()
  missing.tasks.clear()
  for (let i = 0; i < RECOVERY_LIMITS.missing; i++) await missing.manager.sync()
  assert.equal(missing.current().phase, 'failed')
  assert.equal(missing.current().restoreAttempts, 0)
  assert.equal(missing.calls.some(call => /createTempFolder|startRestore|pushRecovered|trashOwn|emptyTrash/.test(call)), false)
})

test('临时转存确定失败只尝试一次，立即回收本次目录并停止', async () => {
  let attempts = 0
  const h = setup({
    startRestore() {
      attempts++
      throw new Error('rate limited')
    }
  })
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  const failed = h.current()
  assert.equal(attempts, RECOVERY_LIMITS.restore)
  assert.equal(RECOVERY_LIMITS.restore, 1)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.tempRemoved, true)
  assert.equal(failed.restoreAttempts, RECOVERY_LIMITS.restore)
  assert.equal(failed.ownId, null)
  assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('getOwnDownloadLink')).length, 0)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered')).length, 0)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  assert.equal(h.trash.length, 0)
  assert.equal(h.logs.some(entry => entry.message.includes('稍后重试')), false)
  const externalCalls = h.calls.slice()
  h.advance(60_000)
  await h.manager.sync()
  await h.manager.sync()
  assert.equal(attempts, RECOVERY_LIMITS.restore, '终态后不再重试')
  assert.deepEqual(h.calls, externalCalls)
})

test('恢复任务结果不确定时停止自动操作，保留目录编号且不误删', async () => {
  const h = setup({
    startRestore() { throw Object.assign(new Error('gateway timeout'), { uncertain: true }) }
  })
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  const review = h.current()
  assert.equal(review.phase, 'needs_review')
  assert.equal(review.containerId, 'folder-own')
  assert.match(review.lastError, /结果不确定/)
  assert.equal(h.calls.some(call => call.startsWith('trashOwn') || call.startsWith('deletePermanently') || call === 'emptyTrash'), false)
  h.advance(60_000)
  await h.manager.sync()
  assert.equal(h.calls.filter(call => call.startsWith('startRestore')).length, 1)
})

test('后台转存任务明确进入 PHASE_TYPE_ERROR 时回收空目录并失败，不无限循环', async () => {
  const h = setup({
    startRestore() { throw Object.assign(new Error('后台任务失败（PHASE_TYPE_ERROR：quota）'), { taskFailed: true }) }
  })
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  assert.equal(h.current().phase, 'failed')
  assert.equal(h.current().tempRemoved, true)
  assert.equal(h.calls.filter(call => call === 'startRestore:folder-own:share-file:anc=folder-a,folder-b').length, 1)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
})

test('个人云盘取链失败只尝试一次，立即清理临时目录且不影响原文件', async () => {
  let calls = 0
  const h = setup({
    getOwnDownloadLink() {
      calls++
      throw new Error('temporarily unavailable')
    }
  })
  const failed = await prepareRecoveredDownload(h, 'failed')
  assert.equal(calls, RECOVERY_LIMITS.link)
  assert.equal(RECOVERY_LIMITS.link, 1)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.linkAttempts, RECOVERY_LIMITS.link)
  assert.equal(failed.repushAttempts, 0)
  assert.equal(failed.tempRemoved, true)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered')).length, 0)
  assert.equal(h.calls.filter(call => call === 'trashOwn:folder-own').length, 1)
  assert.equal(h.calls.some(call => call.includes('share-file') && call.startsWith('trashOwn')), false)
  assert.equal(h.logs.some(entry => entry.message.includes('稍后重试')), false)
  h.advance(60_000)
  await h.manager.sync()
  assert.equal(calls, RECOVERY_LIMITS.link)
})

test('每日下载额度耗尽时不重试取链，立即回收本次临时目录并保留明确原因', async () => {
  const h = setup({
    getOwnDownloadLink() {
      throw readResponse(400, {
        error: 'daily_download_size_exceeded',
        error_description: 'The daily download quota has been exceeded'
      }, 'GET', '个人云盘取链')
    }
  })
  const failed = await prepareRecoveredDownload(h, 'failed')
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.linkAttempts, 1)
  assert.equal(failed.repushAttempts, 0)
  assert.equal(failed.tempRemoved, true)
  assert.equal(failed.passCodeToken, '')
  assert.match(failed.lastError, /今日下载额度已用完/)
  assert.equal(h.calls.filter(call => call.startsWith('getOwnDownloadLink:')).length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered')).length, 0)
  assert.equal(h.calls.filter(call => call === 'trashOwn:folder-own').length, 1)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  assert.deepEqual(h.trash, [])
  assert.equal(h.logs.some(entry => entry.message.includes('稍后重试')), false)
})

test('重推 Aria2 确定失败只尝试一次，随后回收本次目录', async () => {
  let pushes = 0
  const h = setup({
    pushRecovered() {
      pushes++
      throw new Error('RPC 请求失败')
    }
  })
  const failed = await prepareRecoveredDownload(h, 'failed')
  assert.equal(pushes, RECOVERY_LIMITS.repush)
  assert.equal(RECOVERY_LIMITS.repush, 1)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.repushAttempts, RECOVERY_LIMITS.repush)
  assert.equal(failed.tempRemoved, true)
  assert.equal(h.calls.filter(call => call === 'getOwnDownloadLink:copy-own').length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered')).length, 1)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  h.advance(60_000)
  await h.manager.sync()
  assert.equal(pushes, RECOVERY_LIMITS.repush)
})

test('重推回执不明确时保留临时副本供核对，不执行清理', async () => {
  const h = setup({
    pushRecovered() { throw Object.assign(new Error('RPC timeout'), { uncertain: true }) }
  })
  await prepareRecoveredDownload(h, 'needs_review')
  assert.equal(h.current().phase, 'needs_review')
  assert.equal(h.current().ownId, 'copy-own')
  assert.equal(h.calls.some(call => call.startsWith('trashOwn') || call === 'emptyTrash'), false)
})

test('临时转存后的任务即使再次返回 416 也不重推，回收本次临时目录后停止', async () => {
  const h = setup()
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', ...error416 })
  await h.manager.sync()
  const job = h.current()
  assert.equal(job.phase, 'failed')
  assert.equal(job.currentGid, 'gid-restored-1')
  assert.equal(job.repushAttempts, 1)
  assert.equal(job.linkAttempts, 0)
  assert.equal(job.restoreAttempts, 1)
  assert.equal(job.tempRemoved, true)
  assert.equal(job.cleanupReason, 'failed')
  assert.match(job.lastError, /临时转存后的下载仍然失败.*不再自动转存或重推/)
  assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 1)
  assert.equal(h.calls.filter(call => call === 'startRestore:folder-own:share-file:anc=folder-a,folder-b').length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('getOwnDownloadLink')).length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered')).length, 1)
  assert.equal(h.calls.filter(call => call === 'trashOwn:folder-own').length, 1)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  assert.deepEqual(h.trash, [])
  const externalCalls = h.calls.slice()
  h.advance(60_000)
  await h.manager.sync()
  assert.deepEqual(h.calls, externalCalls, '终态后既不重推，也不再开启另一轮转存')
})

test('恢复任务连续丢失达到上限时保留现场并转人工核对', async () => {
  const h = setup()
  await prepareRecoveredDownload(h)
  h.tasks.delete('gid-restored-1')
  for (let i = 0; i < RECOVERY_LIMITS.missing; i++) await h.manager.sync()
  const job = h.current()
  assert.equal(job.phase, 'needs_review')
  assert.equal(job.missingCount, RECOVERY_LIMITS.missing)
  assert.equal(job.containerId, 'folder-own')
  assert.equal(h.calls.some(call => call.startsWith('trashOwn') || call === 'emptyTrash'), false)
})

test('清空回收站响应丢失后用暂存态核对，不重复删除或重建', async () => {
  const h = setup()
  await prepareRecoveredDownload(h)
  const baseEmptyTrash = h.api.emptyTrash
  let emptyCalls = 0
  h.api.emptyTrash = async () => {
    emptyCalls++
    await baseEmptyTrash()
    throw new Error('response timeout')
  }
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'cleaning')
  assert.equal(h.current().stagedInTrash, true)
  assert.equal(h.current().cleanupAction, 'empty')
  assert.equal(h.trash.length, 0)
  h.advance()
  await h.manager.sync()
  assert.equal(h.current().phase, 'done')
  assert.equal(h.current().tempRemoved, true)
  assert.equal(emptyCalls, 1)
  assert.equal(h.calls.filter(call => call === 'trashOwn:folder-own').length, 1)
})

test('清理连续失败最多三次，之后转人工核对而不循环', async () => {
  const h = setup({
    emptyTrash() { throw new Error('server error') }
  })
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'cleaning')
  assert.equal(h.current().cleanupAttempts, 1)
  for (let i = 1; i < RECOVERY_LIMITS.cleanup; i++) {
    h.advance()
    await h.manager.sync()
  }
  const job = h.current()
  assert.equal(job.phase, 'needs_review')
  assert.equal(job.cleanupAttempts, RECOVERY_LIMITS.cleanup)
  assert.equal(job.tempRemoved, false)
  assert.match(job.lastError, /清理步骤已连续失败 3\/3/)
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, RECOVERY_LIMITS.cleanup)
  assert.deepEqual(h.trash, ['folder-own'])
  h.advance(60_000)
  await h.manager.sync()
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, RECOVERY_LIMITS.cleanup)
})

test('清理前回收站暂时不可读时禁用整桶清空，恢复后只精确删除本次对象', async () => {
  const h = setup()
  await prepareRecoveredDownload(h)
  const baseListTrash = h.api.listTrash
  let failOnce = true
  h.api.listTrash = async () => {
    if (failOnce) { failOnce = false; throw new Error('temporary list failure') }
    return baseListTrash()
  }
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'cleaning')
  assert.equal(h.current().baselineTrashEmpty, false)
  h.advance()
  await h.manager.sync()
  assert.equal(h.current().phase, 'done')
  assert.equal(h.current().cleanupAction, 'purge')
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 0)
  assert.deepEqual(h.calls.filter(call => call.startsWith('deletePermanently')), ['deletePermanently:folder-own'])
  assert.deepEqual(h.trash, [])
})

test('重推任务下载失败同样触发本次临时目录清理，且不会误删用户其它文件', async () => {
  const h = setup({ trash: ['user-keep'] })
  await prepareRecoveredDownload(h)
  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'error', errorCode: '1', errorMessage: 'disk full' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'failed')
  assert.equal(h.current().tempRemoved, true)
  assert.equal(h.current().cleanupReason, 'failed')
  assert.deepEqual(h.trash, ['user-keep'])
  assert.equal(h.calls.some(call => call.includes('user-keep')), false)
})

test('个人云盘直链任务下载完成后，首次直链成功任务无需清理也不产生云盘写操作', async () => {
  const direct = setup()
  direct.register()
  direct.tasks.set('gid-direct', { gid: 'gid-direct', status: 'complete' })
  await direct.manager.sync()
  assert.equal(direct.current().phase, 'done')
  assert.equal(direct.current().tempRemoved, true)
  assert.equal(direct.calls.some(call => /createTempFolder|startRestore|trashOwn|emptyTrash|listTrash|deletePermanently/.test(call)), false)

  const recovered = setup()
  await prepareRecoveredDownload(recovered)
  recovered.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await recovered.manager.sync()
  const done = recovered.current()
  assert.equal(done.phase, 'done')
  assert.equal(done.tempRemoved, true)
  assert.equal(done.cleanupReason, 'complete')
  assert.equal(recovered.trash.length, 0)
})

test('清除日志只移除日志，不改变任务进度，也不触发任何网盘或下载器操作', async () => {
  const h = setup({ trash: ['user-keep'] })
  await prepareRecoveredDownload(h)
  const before = h.current()
  const logsBefore = h.manager.snapshot().logs
  const callsBefore = h.calls.slice()
  assert.ok(logsBefore.length > 0)

  assert.equal(h.manager.clearLogs(), logsBefore.length)
  const cleaned = h.manager.snapshot()
  assert.deepEqual(cleaned.logs, [])
  assert.deepEqual(cleaned.jobs, [before])
  assert.deepEqual(h.calls, callsBefore)
  assert.deepEqual(h.trash, ['user-keep'])

  // 幂等：没有日志时不写入、不报错，也不影响已有任务。
  assert.equal(h.manager.clearLogs(), 0)
  assert.deepEqual(h.manager.snapshot().jobs, [before])
})

test('清除日志后仍在进行的恢复任务继续完成，只保留清除之后产生的新日志', async () => {
  const h = setup()
  await prepareRecoveredDownload(h)
  const oldMessages = h.manager.snapshot().logs.map(entry => entry.message)
  assert.ok(oldMessages.length > 0)
  assert.equal(h.manager.clearLogs(), oldMessages.length)

  h.tasks.set('gid-restored-1', { gid: 'gid-restored-1', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().phase, 'done')
  assert.equal(h.current().tempRemoved, true)

  const newLogs = h.manager.snapshot().logs
  assert.ok(newLogs.length > 0, '清除后新发生的事件应继续记录')
  assert.equal(newLogs.some(entry => oldMessages.includes(entry.message)), false)
  assert.ok(newLogs.some(entry => entry.step === 'download' && entry.message.includes('下载完成')))
  assert.ok(newLogs.some(entry => entry.step === 'trash'))
})

test('清除已结束任务只移除完成的进度卡片，保留进行中的任务，同时不清除日志也不执行外部操作', async () => {
  const h = setup({
    startRestore: async () => { const error = new Error('转存回执丢失'); error.uncertain = true; throw error }
  })
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  assert.equal(h.current().phase, 'needs_review')
  const add = (gid, id) => h.manager.register({ gid, host: HOST, shareId: 'share-many', item: { id, name: id + '.mp4' } })
  add('gid-done', 'file-done')
  add('gid-removed', 'file-removed')
  add('gid-active', 'file-active')
  h.tasks.set('gid-done', { gid: 'gid-done', status: 'complete' })
  h.tasks.set('gid-removed', { gid: 'gid-removed', status: 'removed' })
  h.tasks.set('gid-active', { gid: 'gid-active', status: 'active' })
  await h.manager.sync()
  const before = h.manager.snapshot()
  // 快照新→旧；四种状态都须出现在待验证集合里，再确认只清掉其中三种终态。
  assert.deepEqual(before.jobs.map(job => job.phase), ['watching', 'failed', 'done', 'needs_review'])
  const callsBefore = h.calls.slice()

  assert.equal(h.manager.clearFinishedJobs(), 3)
  const after = h.manager.snapshot()
  assert.deepEqual(after.jobs.map(job => job.originalGid), ['gid-active'])
  assert.deepEqual(after.logs, before.logs)
  assert.deepEqual(h.calls, callsBefore)
  assert.equal(h.manager.clearFinishedJobs(), 0)

  h.tasks.set('gid-active', { gid: 'gid-active', status: 'complete' })
  await h.manager.sync()
  assert.equal(h.current().originalGid, 'gid-active')
  assert.equal(h.current().phase, 'done')
})

test('仍有进行中或需人工核对的任务时不会把未结束的进度当成已清理对象', async () => {
  const h = setup()
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'active' })
  await h.manager.sync()
  assert.equal(h.manager.clearFinishedJobs(), 0)
  const current = h.manager.snapshot()
  assert.equal(current.jobs.length, 1)
  assert.equal(current.jobs[0].phase, 'watching')
  assert.ok(current.logs.length > 0)
})

test('自动恢复只跑一次；失败后仍可由用户手动发起新的一次临时转存', async () => {
  let restores = 0
  let folders = 0
  const h = setup({
    startRestore() {
      restores++
      if (restores === 1) throw new Error('transient network failure')
      return 'copy-manual'
    }
  })
  h.api.createTempFolder = async () => {
    h.calls.push('createTempFolder')
    return `folder-${++folders}`
  }
  h.register()
  h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'error', errorMessage: 'No URI available.' })
  await h.manager.sync()
  const automatic = h.current()
  assert.equal(automatic.phase, 'failed')
  assert.equal(automatic.restoreAttempts, 1)
  assert.equal(automatic.tempRemoved, true)
  assert.equal(restores, 1)

  const manual = h.manager.register({
    forceRestore: true, host: HOST, shareId: 'share-1', passCodeToken: 'pass-secret',
    item: { id: 'share-file', name: 'movie.mkv', size: 42, path: ['movie.mkv'] }
  })
  assert.equal(manual.id, 'job-2')
  assert.equal(manual.manualRestore, true)
  const downloading = await h.manager.advance(manual.id)
  assert.equal(downloading.phase, 'downloading')
  assert.equal(downloading.manualRestore, true)
  assert.equal(downloading.restoreAttempts, 1)
  assert.equal(downloading.repushAttempts, 1)
  assert.equal(downloading.containerId, 'folder-2')
  assert.equal(downloading.ownId, 'copy-manual')
  assert.equal(downloading.currentGid, 'gid-restored-1')
  assert.equal(restores, 2)
  assert.equal(h.history().find(job => job.id === 'job-1').phase, 'failed')
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1, '第二个临时副本仍在下载，不提前清空回收站')
})
