import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cancelAriaTasks } from '../src/utils/aria.js'
import { createRecoveryManager, RECOVERY_LIMITS } from '../src/utils/recovery.js'

const HOST = 'http://aria.example:6800/jsonrpc'
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const error416 = { status: 'error', errorCode: '22', errorMessage: 'HTTP header was bad: 416' }

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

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
    async createTempFolder() { calls.push('createTempFolder'); return 'folder-own' },
    async startRestore(job) {
      calls.push(`startRestore:${job.source.fileId}`)
      if (options.startRestore) return options.startRestore(job)
      return 'copy-own'
    },
    async getOwnDownloadLink() {
      calls.push('getOwnDownloadLink')
      if (options.getOwnDownloadLink) return options.getOwnDownloadLink()
      return 'https://dl.example/private?token=secret-link'
    },
    async pushRecovered(config, job) {
      const gid = `gid-restored-${++pushes}`
      calls.push(`pushRecovered:${gid}`)
      if (options.pushRecovered) return options.pushRecovered(gid, job)
      tasks.set(gid, { gid, status: 'active' })
      return gid
    },
    async cancelAria(config, job) {
      const gids = [...new Set([job.originalGid, job.currentGid].filter(gid => gid && !gid.startsWith('manual-')))]
      calls.push('cancelAria:' + gids.join(','))
      if (options.cancelAria) return options.cancelAria(job)
      const cancelled = [], skipped = []
      for (const gid of gids) {
        const task = tasks.get(gid)
        if (!task || !['active', 'waiting', 'paused'].includes(task.status)) { skipped.push(gid); continue }
        tasks.delete(gid)
        cancelled.push(gid)
      }
      return { cancelled, skipped, warning: '' }
    },
    async listTrash() { calls.push('listTrash'); return [...trash] },
    async trashOwn(id) {
      calls.push(`trashOwn:${id}`)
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
      trash.splice(0)
      return { task_id: 'empty-task' }
    }
  }
  const manager = createRecoveryManager({
    read: () => clone(stored), write: value => { stored = clone(value) },
    getConfig: () => ({ host: HOST }), now: () => clock,
    newId: () => `job-${++ids}`, sleep: async () => {},
    logger: { info() {}, warn() {}, error() {} }, sink: entry => logs.push(entry),
    limits: { retryDelayMs: 8_000, trashPollMs: 1 }, api
  })
  return {
    manager, calls, logs, tasks, trash,
    current: id => manager.snapshot().jobs.find(job => job.id === id) || manager.snapshot().jobs.at(-1),
    advance(ms = RECOVERY_LIMITS.retryDelayMs + 1) { clock += ms },
    register(gid = 'gid-direct', fileId = 'share-file', name = 'movie.mkv') {
      return manager.register({
        gid, host: HOST, shareId: 'share-secret', passCodeToken: 'pass-secret',
        item: { id: fileId, name, size: 42, path: ['Movies', name], parents: ['folder-share', fileId] }
      })
    }
  }
}

async function recovered(h) {
  const job = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  await h.manager.sync()
  assert.equal(h.current(job.id).phase, 'downloading')
  return job
}

test('aria2.remove 只针对脚本提交且仍在队列的 GID，明确回执与不确定结果分开', async () => {
  const requests = []
  const tasks = new Map([
    ['active-a', { status: 'active' }], ['done-b', { status: 'complete' }],
    ['waiting-c', { status: 'waiting' }], ['unauth-d', { status: 'paused' }]
  ])
  const rpc = async (method, [gid]) => {
    requests.push([method, gid])
    if (gid === 'active-a') return { result: gid }
    if (gid === 'waiting-c') throw new Error('timeout token=must-not-log')
    return { error: { message: 'Unauthorized' } }
  }
  const result = await cancelAriaTasks(['active-a', 'active-a', 'done-b', 'waiting-c', 'unauth-d', 'manual-123'], rpc, async () => tasks)
  assert.deepEqual(result.cancelled, ['active-a'])
  assert.deepEqual(result.skipped, ['done-b'])
  assert.deepEqual(requests, [['aria2.remove', 'active-a'], ['aria2.remove', 'waiting-c'], ['aria2.remove', 'unauth-d']])
  assert.match(result.warning, /waiting-c.*timeout/)
  assert.match(result.warning, /unauth-d.*Unauthorized/)
  assert.equal(result.warning.includes('must-not-log'), false)
  const unavailable = await cancelAriaTasks(['active-a'], rpc, async () => { throw new Error('offline') })
  assert.deepEqual(unavailable.cancelled, [])
  assert.match(unavailable.warning, /offline/)
  const listed = await cancelAriaTasks(['paused-e'], async () => ({ error: { message: 'GID not found' } }), async () => new Map([['paused-e', { status: 'paused' }]]))
  assert.deepEqual(listed.skipped, ['paused-e'])
  assert.equal(listed.warning, '')
})

test('放弃仅监控中的直链任务：取消关联活动下载、停止该任务且不影响其它任务', async () => {
  const h = setup()
  h.tasks.set('gid-other', { gid: 'gid-other', status: 'active' })
  const job = h.register()
  const other = h.register('gid-other', 'another-file', 'another.mkv')
  const result = await h.manager.abandon(job.id)
  assert.equal(result.phase, 'abandoned')
  assert.equal(result.tempRemoved, true)
  assert.equal(result.cancelWarning, '')
  assert.equal(result.passCodeToken, '')
  assert.equal(h.tasks.has('gid-direct'), false)
  assert.equal(h.tasks.has('gid-other'), true)
  assert.equal(h.current(other.id).phase, 'watching')
  assert.equal(h.calls.some(call => /createTempFolder|startRestore|trashOwn|emptyTrash/.test(call)), false)
  assert.deepEqual(h.calls.filter(call => call.startsWith('cancelAria:')), ['cancelAria:gid-direct'])
  assert.ok(h.logs.some(entry => entry.step === 'abandon' && entry.level === 'info'))
  const callCount = h.calls.length
  await h.manager.sync()
  assert.equal(h.calls.length, callCount, '放弃后的直链任务不应被再次监控或恢复')
})

test('放弃已恢复任务：取消新 GID 并清理本任务临时目录；仅原回收站为空时清空', async () => {
  const h = setup()
  const job = await recovered(h)
  h.calls.length = 0
  const result = await h.manager.abandon(job.id)
  assert.equal(result.phase, 'abandoned')
  assert.equal(result.tempRemoved, true)
  assert.equal(result.ownId, 'copy-own')
  assert.equal(result.containerId, 'folder-own')
  assert.equal(h.tasks.has('gid-restored-1'), false)
  assert.deepEqual(h.trash, [])
  assert.ok(h.calls.includes('cancelAria:gid-direct,gid-restored-1'))
  assert.ok(h.calls.includes('trashOwn:folder-own'))
  assert.equal(h.calls.filter(call => call === 'emptyTrash').length, 1)
  assert.equal(h.calls.some(call => /pushRecovered|startRestore|share-file/.test(call)), false)
  assert.ok(h.logs.some(entry => entry.step === 'abandon' && entry.level === 'info'))
})

test('放弃已恢复任务时若回收站原有文件：绝不整桶清空，只永久删除本任务临时目录', async () => {
  const h = setup({ trash: ['user-original-file'] })
  const job = await recovered(h)
  h.calls.length = 0
  const result = await h.manager.abandon(job.id)
  assert.equal(result.phase, 'abandoned')
  assert.deepEqual(h.trash, ['user-original-file'])
  assert.equal(h.calls.includes('emptyTrash'), false)
  assert.equal(h.calls.includes('deletePermanently:folder-own'), true)
  assert.equal(h.calls.some(call => call.includes('share-file') || call.includes('user-original-file')), false)
})

test('取消下载器失败不伪称已停止；仍回收本任务对象并保留警告', async () => {
  const h = setup({ cancelAria: async () => { throw new Error('RPC offline token=secret') } })
  const job = await recovered(h)
  const result = await h.manager.abandon(job.id)
  assert.equal(result.phase, 'abandoned')
  assert.match(result.cancelWarning, /未能取消下载器关联任务.*RPC offline/)
  assert.equal(result.cancelWarning.includes('secret'), false)
  assert.deepEqual(h.trash, [])
  assert.ok(h.logs.some(entry => entry.step === 'abandon' && entry.level === 'warn'))
})

test('放弃后的临时清理仍受三次上限约束；耗尽后转需人工核对且不重复取消', async () => {
  const h = setup({ trash: ['user-original-file'], deletePermanently: async () => { throw new Error('delete unavailable') } })
  const job = await recovered(h)
  let result = await h.manager.abandon(job.id)
  assert.equal(result.phase, 'cleaning')
  assert.equal(result.cleanupAttempts, 1)
  assert.equal(result.cancelAttempted, true)
  h.advance()
  await h.manager.sync()
  assert.equal(h.current(job.id).phase, 'cleaning')
  assert.equal(h.current(job.id).cleanupAttempts, 2)
  h.advance()
  await h.manager.sync()
  result = h.current(job.id)
  assert.equal(result.phase, 'needs_review')
  assert.equal(result.cleanupAttempts, RECOVERY_LIMITS.cleanup)
  assert.match(result.lastError, /delete unavailable/)
  assert.equal(h.calls.filter(call => call.startsWith('cancelAria:')).length, 1)
  assert.equal(h.calls.includes('emptyTrash'), false)
  const terminal = await h.manager.abandon(job.id)
  assert.equal(terminal.phase, 'needs_review')
  assert.equal(h.calls.filter(call => call.startsWith('cancelAria:')).length, 1)
})

test('转存请求在途时放弃：回执确认的新副本登记后立即取消并只回收本次临时目录，不再推送到下载器', async () => {
  const started = deferred(), gate = deferred()
  const h = setup({ startRestore: async () => { started.resolve(); await gate.promise; return 'copy-own' } })
  const job = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  const running = h.manager.sync()
  await started.promise
  const abandoning = h.manager.abandon(job.id)
  assert.equal(h.current(job.id).abandonRequested, true)
  gate.resolve()
  const [, result] = await Promise.all([running, abandoning])
  assert.equal(result.phase, 'abandoned')
  assert.equal(result.ownId, 'copy-own')
  assert.equal(result.containerId, 'folder-own')
  assert.deepEqual(h.trash, [])
  assert.equal(h.calls.some(call => /getOwnDownloadLink|pushRecovered/.test(call)), false)
  assert.equal(h.calls.filter(call => call.startsWith('cancelAria:')).length, 1)
})

test('个人云盘取链在途时放弃：丢弃返回链接，不创建新 GID 并回收临时副本', async () => {
  const started = deferred(), gate = deferred()
  const h = setup({ getOwnDownloadLink: async () => { started.resolve(); await gate.promise; return 'https://dl.example/late?token=secret' } })
  const job = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  const running = h.manager.sync()
  await started.promise
  const abandoning = h.manager.abandon(job.id)
  gate.resolve()
  const [, result] = await Promise.all([running, abandoning])
  assert.equal(result.phase, 'abandoned')
  assert.equal(result.repushAttempts, 0)
  assert.equal(h.calls.some(call => call.startsWith('pushRecovered:')), false)
  assert.deepEqual(h.trash, [])
  const snapshot = JSON.stringify(h.manager.snapshot())
  assert.equal(snapshot.includes('pass-secret'), false)
  assert.equal(snapshot.includes('dl.example'), false)
  assert.equal(snapshot.includes('token=secret'), false)
  assert.equal(h.current(job.id).passCodeToken, '')
})

test('重推回执在途时放弃：先登记并取消新 GID，不恢复成正常下载监控', async () => {
  const started = deferred(), gate = deferred()
  let h
  h = setup({ pushRecovered: async gid => {
    started.resolve(); await gate.promise
    h.tasks.set(gid, { gid, status: 'active' }); return gid
  } })
  const job = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', ...error416 })
  const running = h.manager.sync()
  await started.promise
  const abandoning = h.manager.abandon(job.id)
  gate.resolve()
  const [, result] = await Promise.all([running, abandoning])
  assert.equal(result.phase, 'abandoned')
  assert.equal(result.currentGid, 'gid-restored-1')
  assert.equal(h.tasks.has('gid-restored-1'), false)
  assert.ok(h.calls.includes('cancelAria:gid-direct,gid-restored-1'))
  assert.deepEqual(h.trash, [])
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered:')).length, 1)
  assert.ok(h.logs.some(entry => entry.step === 'push' && entry.level === 'warn' && entry.message.includes('用户已放弃')))
})
