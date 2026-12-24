import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRecoveryManager, canRetryRecoveryJob, RECOVERY_LIMITS } from '../src/utils/recovery.js'

const HOST = 'http://aria.example:6800/jsonrpc'
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

function setup(options = {}) {
  let stored
  let clock = 1_000
  let ids = 0
  let folders = 0
  let pushes = 0
  let links = 0
  const calls = []
  const logs = []
  const trash = [...(options.trash || [])]
  const tasks = new Map([['gid-direct', { gid: 'gid-direct', status: 'active' }]])
  const api = {
    async listAriaTasks() { return new Map(tasks) },
    async createTempFolder() { calls.push('createTempFolder'); return `folder-own-${++folders}` },
    async startRestore(job) {
      calls.push(`startRestore:${job.source.fileId}`)
      return `copy-own-${folders}`
    },
    async getOwnDownloadLink() {
      links++
      calls.push('getOwnDownloadLink')
      if (links <= (options.linkFailures ?? 1)) throw new Error('PikPak 个人云盘取链失败 · HTTP 400 · captcha_invalid · 9')
      return 'https://dl.example/private?token=secret-link'
    },
    async pushRecovered() {
      const gid = `gid-restored-${++pushes}`
      calls.push(`pushRecovered:${gid}`)
      tasks.set(gid, { gid, status: 'active' })
      return gid
    },
    async cancelAria() { return { cancelled: [], skipped: [], warning: '' } },
    async listTrash() { calls.push('listTrash'); return [...trash] },
    async trashOwn(id) { calls.push(`trashOwn:${id}`); if (!trash.includes(id)) trash.push(id); return { ids: [id] } },
    async deletePermanently(id) {
      calls.push(`deletePermanently:${id}`)
      if (options.deleteUnavailable) throw new Error('delete unavailable')
      const index = trash.indexOf(id)
      if (index >= 0) trash.splice(index, 1)
      return { ids: [id] }
    },
    async emptyTrash() { calls.push('emptyTrash'); trash.splice(0); return { task_id: 'empty-task' } }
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
        gid, host: HOST, shareId: 'share-secret', passCodeToken: 'pass-old',
        item: { id: fileId, name, size: 42, path: ['Movies', name], parents: ['folder-share', fileId] }
      })
    }
  }
}

test('仅已结束且上一轮临时对象已确认回收的失败或放弃任务可从日志再次手动下载', () => {
  for (const phase of ['watching', 'restoring', 'repush_pending', 'downloading', 'cleaning', 'needs_review', 'done']) {
    assert.equal(canRetryRecoveryJob({ phase, tempRemoved: true }), false, phase)
  }
  assert.equal(canRetryRecoveryJob({ phase: 'failed', tempRemoved: true, containerId: 'folder-own', ownId: 'copy-own' }), true)
  assert.equal(canRetryRecoveryJob({ phase: 'abandoned', tempRemoved: true }), true)
  assert.equal(canRetryRecoveryJob({ phase: 'failed', tempRemoved: false }), true, '转存尚未创建对象就失败，无需清理')
  assert.equal(canRetryRecoveryJob({ phase: 'failed', tempRemoved: false, containerId: 'folder-own' }), false, '有临时对象但回收未确认')
  assert.equal(canRetryRecoveryJob({ phase: 'needs_review', tempRemoved: true, ownId: 'copy-own' }), false)
})

test('刷新后从日志手动重试：沿用原分享归属，开启新任务和新预算，只创建一份新副本', async () => {
  const h = setup()
  const first = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'error', errorMessage: 'No URI available' })
  await h.manager.sync()
  const failed = h.current(first.id)
  assert.equal(failed.phase, 'failed', '任意下载失败自动转存一次，取链失败即停止')
  assert.equal(failed.restoreAttempts, 1)
  assert.equal(failed.repushAttempts, 0)
  assert.equal(failed.tempRemoved, true)
  assert.equal(failed.passCodeToken, '')
  assert.match(failed.lastError, /captcha_invalid/)
  assert.equal(canRetryRecoveryJob(failed), true)
  assert.deepEqual(h.trash, [])
  h.calls.length = 0

  assert.throws(() => h.manager.retry(first.id, { shareId: 'another-share' }), /原分享页/)
  assert.equal(h.current().id, first.id, '页面不匹配时不应登记新任务')
  const next = h.manager.retry(first.id, { shareId: 'share-secret', passCodeToken: 'pass-new', host: HOST })
  assert.equal(next.id, 'job-2')
  assert.equal(next.retryOf, first.id)
  assert.equal(next.phase, 'restoring')
  assert.equal(next.manualRestore, true)
  assert.equal(next.restoreAttempts, 0)
  assert.equal(next.passCodeToken, 'pass-new')
  assert.deepEqual(next.source.ancestors, ['folder-share'])
  assert.equal(h.current(first.id).phase, 'failed', '旧任务仅保留历史，不被重置或复用')
  assert.equal(h.current(first.id).ownId, 'copy-own-1')
  assert.equal(h.calls.filter(call => /createTempFolder|startRestore|getOwnDownloadLink|trashOwn/.test(call)).length, 0, '登记本身不执行云盘操作')
  assert.match(h.logs.at(-1).message, /用户手动重新下载/)

  assert.throws(() => h.manager.retry(first.id, { shareId: 'share-secret' }), /已有进行中的恢复任务/)
  const done = await h.manager.advance(next.id)
  assert.equal(done.phase, 'downloading')
  assert.equal(done.currentGid, 'gid-restored-1')
  assert.equal(done.ownId, 'copy-own-2')
  assert.equal(done.restoreAttempts, 1)
  assert.equal(done.repushAttempts, 1)
  assert.equal(done.retryOf, first.id)
  assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 1)
  assert.equal(h.calls.filter(call => call === 'getOwnDownloadLink').length, 1)
  assert.equal(h.calls.filter(call => call.startsWith('pushRecovered:')).length, 1)
  assert.equal(h.tasks.has('gid-restored-1'), true)
})

test('手动重试仍遇验证码时只清理本轮新副本，旧记录保留且可稍后再次手动发起', async () => {
  const h = setup({ linkFailures: 2 })
  const first = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'error', errorMessage: 'No URI available' })
  await h.manager.sync()
  const next = h.manager.retry(first.id, { shareId: 'share-secret', passCodeToken: 'still-stale', host: HOST })
  await assert.rejects(h.manager.advance(next.id), /captcha_invalid/)
  const second = h.current(next.id)
  assert.equal(second.phase, 'failed')
  assert.equal(second.ownId, 'copy-own-2')
  assert.equal(second.tempRemoved, true)
  assert.equal(second.repushAttempts, 0)
  assert.equal(second.passCodeToken, '')
  assert.equal(canRetryRecoveryJob(second), true)
  assert.equal(h.current(first.id).phase, 'failed')
  assert.equal(h.calls.filter(call => call === 'createTempFolder').length, 2)
  assert.equal(h.calls.filter(call => call === 'getOwnDownloadLink').length, 2)
  assert.equal(h.calls.some(call => call.startsWith('pushRecovered:')), false)
  assert.deepEqual(h.trash, [])
  const third = h.manager.retry(second.id, { shareId: 'share-secret', passCodeToken: 'fresh', host: HOST })
  assert.equal(third.retryOf, second.id)
  assert.equal(third.phase, 'restoring')
})

test('清理结果不确定或仍占用时拒绝从日志重试，不创建新云盘对象', async () => {
  // 保留用户原有回收站内容：本轮临时目录只能走精确永久删除，才能单独验证删除失败时拒绝重试。
  const h = setup({ deleteUnavailable: true, trash: ['user-original-file'] })
  const first = h.register()
  await h.manager.sync()
  h.tasks.set('gid-direct', { gid: 'gid-direct', status: 'error', errorCode: '22', errorMessage: 'HTTP header was bad: 416' })
  await h.manager.sync()
  assert.equal(h.current(first.id).phase, 'cleaning')
  assert.equal(canRetryRecoveryJob(h.current(first.id)), false)
  h.calls.length = 0
  assert.throws(() => h.manager.retry(first.id, { shareId: 'share-secret' }), /仍在处理中/)
  for (let i = 0; i < RECOVERY_LIMITS.cleanup; i++) {
    h.advance()
    await h.manager.sync()
  }
  const review = h.current(first.id)
  assert.equal(review.phase, 'needs_review')
  assert.equal(canRetryRecoveryJob(review), false)
  assert.throws(() => h.manager.retry(first.id, { shareId: 'share-secret' }), /尚未确认清理/)
  assert.equal(h.current().id, first.id)
  assert.equal(h.calls.some(call => /createTempFolder|startRestore|getOwnDownloadLink|pushRecovered/.test(call)), false)
})

test('恢复日志模板将持久化失败任务接到带确认的手动重试，而非只依赖内存结果页', async () => {
  const dialog = await readFile(new URL('../src/components/AriaDownloadDialog.vue', import.meta.url), 'utf8')
  const connection = await readFile(new URL('../src/composables/useAria2Connection.js', import.meta.url), 'utf8')
  assert.match(dialog, /v-if="canRetryFromJournal\(job\)"[^>]*class="pp-retry-job"/)
  assert.match(dialog, /@click="retryRecoveryJob\(job\)"/)
  assert.match(dialog, /'重新下载（手动）'/)
  assert.match(dialog, /await service\.recovery\.retry\(job\.id\)/)
  assert.match(dialog, /pp-recovery-notice/)
  assert.match(dialog, /该文件已有进行中的恢复任务，请等待结束/)
  assert.match(connection, /recovery\.retry\(id,/)
  assert.match(connection, /return await recovery\.advance\(job\.id\)/)
})
