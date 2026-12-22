import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TRASH_SEEN_LIMIT, emptyTrashPlan, markTrashPending, trashEmptySucceeded, trashPlanReady
} from '../src/utils/trashCleanup.js'

const task = (gid, status, pikpak = true) => [gid, { gid, status, pikpak }]

test('只把新完成的 PikPak 任务纳入清空回收站计划，并跳过已处理或无关任务', () => {
  const tasks = new Map([
    task('done-a', 'complete'),
    task('done-b', 'complete'),
    task('other', 'complete', false),
    task('active', 'active'),
    task('bad', 'error')
  ])
  const first = emptyTrashPlan(tasks, { pending: false, seen: ['done-b'] })
  assert.deepEqual(first, { pending: false, fresh: ['done-a'] })
  assert.equal(trashPlanReady(first), true)
  const none = emptyTrashPlan(new Map([task('done-b', 'complete')]), { pending: false, seen: ['done-b'] })
  assert.equal(trashPlanReady(none), false)
  assert.equal(trashPlanReady(emptyTrashPlan(new Map(), { pending: true, seen: [] })), true)
})

test('清空成功后记录 GID 去重并解除待重试；失败待重试不会丢掉历史去重记录', () => {
  let state = { pending: false, seen: [], lastAt: 0 }
  state = markTrashPending(state)
  assert.equal(state.pending, true)
  state = trashEmptySucceeded(state, ['done-a'], 100)
  assert.deepEqual(state, { seen: ['done-a'], pending: false, lastAt: 100 })
  const again = emptyTrashPlan(new Map([task('done-a', 'complete')]), state)
  assert.deepEqual(again, { pending: false, fresh: [] })
  const retry = markTrashPending(state)
  assert.deepEqual(retry, { seen: ['done-a'], pending: true, lastAt: 100 })
})

test('清空回收站成功后的 GID 去重列表只保留最近固定上限', () => {
  const fresh = Array.from({ length: TRASH_SEEN_LIMIT + 5 }, (_, i) => 'g' + i)
  const state = trashEmptySucceeded({ pending: true, seen: ['old'], lastAt: 0 }, fresh, 200)
  assert.equal(state.seen.length, TRASH_SEEN_LIMIT)
  assert.equal(state.seen[0], 'g5')
  assert.equal(state.seen.at(-1), 'g' + (TRASH_SEEN_LIMIT + 4))
  assert.equal(state.pending, false)
})
