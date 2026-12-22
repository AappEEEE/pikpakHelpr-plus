import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLEANUP_MISSING_GRACE, mergeTempCleanup, patchTempCleanup, pruneTempCleanup,
  removeTempCleanup, tempCleanupAction
} from '../src/utils/tempCleanup.js'

const task = (gid, status) => [gid, { gid, status }]

test('临时副本清理队列记录编号、追加重试 GID，并只观察最近一次任务', () => {
  let rows = mergeTempCleanup([], { ownId: 'own-a', gid: 'gid-1', pending: true, now: 100, rpcHost: 'http://host-a/jsonrpc' })
  rows = mergeTempCleanup(rows, { ownId: 'own-a', gid: 'gid-2', pending: true, now: 200 })
  rows = mergeTempCleanup(rows, { ownId: 'own-a', gid: 'gid-2', pending: false, now: 300 })
  assert.deepEqual(rows[0].gids, ['gid-1', 'gid-2'])
  assert.equal(rows[0].rpcHost, 'http://host-a/jsonrpc')
  rows = mergeTempCleanup(rows, { ownId: 'own-a', gid: 'gid-2', rpcHost: 'http://host-b/jsonrpc', now: 350 })
  assert.equal(rows[0].rpcHost, 'http://host-b/jsonrpc')
  assert.equal(rows[0].pendingSince, undefined)
  const tasks = new Map([task('gid-1', 'error'), task('gid-2', 'complete')])
  assert.equal(tempCleanupAction(rows[0], tasks, 400), 'clean')
  assert.equal(rows.length, mergeTempCleanup(rows, { ownId: 'own-a', gid: 'gid-3', now: 400 }).length)
  assert.equal(removeTempCleanup(rows, 'own-a').length, 0)
})

test('全局清理在任务完成后立即执行，短暂查不到任务时等待，超过宽限才清理', () => {
  let rows = mergeTempCleanup([], { ownId: 'own-a', gid: 'gid-1', pending: false, now: 100 })
  assert.equal(tempCleanupAction(rows[0], new Map(), 200), 'mark-missing')
  rows = patchTempCleanup(rows, 'own-a', { missingSince: 200 }, 200)
  assert.equal(tempCleanupAction(rows[0], new Map(), 200 + CLEANUP_MISSING_GRACE - 1), 'wait')
  assert.equal(tempCleanupAction(rows[0], new Map(), 200 + CLEANUP_MISSING_GRACE), 'clean')
  assert.equal(tempCleanupAction(rows[0], new Map([task('gid-1', 'complete')]), 300), 'clean')
  assert.equal(tempCleanupAction(rows[0], new Map([task('gid-1', 'active')]), 300), 'reset-missing')
})

test('提交在途或失败退避时不会提前清理；已清理记录形成短期墓碑', () => {
  let rows = mergeTempCleanup([], { ownId: 'own-a', pending: true, now: 100 })
  const tasks = new Map()
  // 尚未拿到 GID 的提交在途：先保留，超过宽限期仍没有任务就回收。
  assert.equal(tempCleanupAction(rows[0], tasks, 200), 'wait')
  assert.equal(tempCleanupAction(rows[0], tasks, 100 + CLEANUP_MISSING_GRACE), 'clean')
  rows = patchTempCleanup(rows, 'own-a', { retryAt: 1000 }, 200)
  assert.equal(tempCleanupAction(rows[0], new Map([task(undefined, 'complete')]), 999), 'wait')
  rows = patchTempCleanup(rows, 'own-a', { cleanedAt: 1000, gids: ['g'] }, 1000)
  assert.equal(tempCleanupAction(rows[0], new Map([task('g', 'complete')]), 2000), 'done')
  assert.equal(pruneTempCleanup(rows, 2000).length, 1)
  assert.equal(pruneTempCleanup(rows, 1000 + 24 * 60 * 60 * 1000).length, 0)
})
