import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, ref, shallowRef } from 'vue'
import { useHistory } from '../src/composables/useHistory.js'
import { describe, recordFor, taskSummary } from '../src/utils/history.js'
import { scanSelection } from '../src/utils/queue.js'
import {
  dirname, needsCleanup, parseScope, rangeError, repairOptions, retryGid, shouldAutoRepair
} from '../src/utils/recovery.js'

const config = { downloader:'mdm', host:'http://localhost:6800/jsonrpc', path:'D:\\Downloads', token:'', params:'split=5' }
const file = id => ({ kind:'drive#file', id, name:id+'.mp4', size:100, parent_id:'p' })
const folder = { kind:'drive#folder', id:'p', name:'project' }
const errorTask = (gid = 'g1') => taskSummary({
  gid, status:'error', totalLength:'100', completedLength:'58', errorCode:'416',
  errorMessage:'The remote file keeps changing (range not satisfiable)',
  files:[{ path:'D:\\Downloads\\a.mp4', uris:[] }]
})

test('只识别 416 相关错误，并只对脚本提交的任务自动修复', () => {
  assert.equal(rangeError(errorTask()), true)
  assert.equal(rangeError({ errorCode: 416 }), true)
  assert.equal(rangeError({ errorMessage: 'HTTP 416' }), true)
  assert.equal(rangeError({ errorMessage: 'The remote file keeps changing' }), true)
  assert.equal(rangeError({ errorCode: '1', errorMessage: 'network timeout' }), false)
  const record = { ...recordFor(file('a'), config, 'g1', 'accepted'), sourceKind:'drive' }
  assert.equal(shouldAutoRepair(record, errorTask()), true)
  assert.equal(shouldAutoRepair({ ...record, origin:'sync' }, errorTask()), false)
  assert.equal(shouldAutoRepair({ ...record, origin:'manual' }, errorTask()), false)
  assert.equal(shouldAutoRepair({ ...record, repair:{ state:'failed', forGid:'g1' } }, errorTask()), false)
  assert.equal(shouldAutoRepair({ ...record, repair:{ state:'repairing', updatedAt: 1000 } }, errorTask(), 2000), false)
  assert.equal(shouldAutoRepair({ ...record, repair:{ state:'repairing', updatedAt: 1000 } }, errorTask(), 130001), true)
})

test('恢复参数保留落盘目录和参数，重试 GID 稳定且不重复', () => {
  assert.equal(dirname('D:\\Downloads\\a.mp4'), 'D:\\Downloads')
  assert.equal(dirname('/movies/a.mp4'), '/movies')
  assert.equal(dirname('/a.mp4'), '/')
  const record = { name:'a.mp4', path:'/downloads/a/b/a.mp4', dir:'/downloads/a/b' }
  assert.deepEqual(repairOptions(record, { path:'/ignored', params:'split=5;header=x=y' }),
    { split:'5', header:'x=y', out:'a.mp4', dir:'/downloads/a/b' })
  assert.equal(repairOptions({ ...record, dir:undefined }, { path:'/ignored', params:'' }).dir, '/downloads/a/b')
  const gid = retryGid('a:g1:retry')
  assert.match(gid, /^[0-9a-f]{16}$/)
  assert.equal(gid, retryGid('a:g1:retry'))
  assert.notEqual(gid, retryGid('a:g2:retry'))
})

test('作用域与清理条件覆盖新记录和旧版记录', () => {
  assert.deepEqual(parseScope({ sourceKind:'share', shareId:'s1' }), { kind:'share', shareId:'s1' })
  assert.deepEqual(parseScope({ scope:'share:s2' }), { kind:'share', shareId:'s2' })
  assert.deepEqual(parseScope({ scope:'drive:u1' }), { kind:'drive', shareId:'' })
  const complete = { gid:'g2', status:'complete' }
  const repair = { gids:['g1','g2'], ownId:'own1', state:'retried' }
  assert.equal(needsCleanup({ repair }, complete, 1000), true)
  assert.equal(needsCleanup({ repair }, { ...complete, status:'active' }, 1000), false)
  assert.equal(needsCleanup({ repair:{ ...repair, state:'cleaned' } }, complete, 1000), false)
  assert.equal(needsCleanup({ repair:{ ...repair, cleanupTriedAt: 1000 } }, complete, 2000), false)
  assert.equal(needsCleanup({ repair }, complete, 31001), true)
})

test('自动修复 416，完成后清理临时转存与重试任务', async t => {
  let live = new Map(), disk = new Map()
  const recovered = [], cleaned = []
  const service = {
    storage: { canPersist:true, readHistory:()=>new Map(disk), saveHistory:(_key, map)=>{ disk = new Map(map) } },
    tasks: async () => live,
    send: async row => 'gid-' + row.id,
    async recover(record, _config, checkpoint) {
      recovered.push(record)
      await checkpoint({ ownId:'own-a' })
      live = new Map([['retry-a', { gid:'retry-a', status:'active', size:100, done:20 }]])
      return { gid:'retry-a', ownId:'own-a' }
    },
    async cleanup(record) { cleaned.push(record) }
  }
  const scope = effectScope()
  t.after(() => scope.stop())
  const api = scope.run(() => useHistory(
    { scope:'drive:alice', cachedChildren:async () => [] }, service, ref(config), ref('pick'),
    shallowRef([folder]), ref([]), ref([{ id:'root' }])
  ))
  await api.sync()
  const scan = await scanSelection([folder], async () => [file('a')], {}, () => {}, () => false)
  api.remember(scan)
  await api.send(scan.items[0], config)
  live = new Map([['gid-a', errorTask('gid-a')]])
  await api.sync()
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].sourceKind, 'drive')
  assert.equal(recovered[0].repair.state, 'repairing')
  const record = api.status(file('a')).record
  assert.equal(record.repair.ownId, 'own-a')
  assert.equal(record.gid, 'retry-a')
  assert.equal(record.repair.state, 'retried')
  assert.deepEqual(record.repair.gids, ['gid-a'])
  assert.equal(record.repair.nextGid, '')
  assert.equal(cleaned.length, 0)

  live = new Map([['retry-a', { gid:'retry-a', status:'complete', size:100, done:100 }]])
  await api.sync()
  assert.equal(cleaned.length, 1)
  assert.deepEqual(cleaned[0].repair.gids, ['gid-a'])
  assert.equal(cleaned[0].repair.ownId, 'own-a')
  assert.equal(api.status(file('a')).label, '已完成')
  assert.equal(api.status(file('a')).record.repair.state, 'cleaned')
  assert.equal(api.status(file('a')).record.repair.message, '下载完成，临时副本已永久删除，重试任务已清理')
  await api.sync()
  assert.equal(recovered.length, 1)
  assert.equal(cleaned.length, 1)
})

test('自动修复失败不循环重提，手动重试沿用临时文件编号', async t => {
  let live = new Map(), disk = new Map(), mode = 'hold', attempts = 0
  const service = {
    storage: { canPersist:true, readHistory:()=>new Map(disk), saveHistory:(_key, map)=>{ disk = new Map(map) } },
    tasks: async () => live,
    send: async () => 'gid-a',
    async recover(record, _config, checkpoint) {
      attempts++
      await checkpoint({ ownId:'own-a' })
      if (mode === 'fail') throw new Error('RPC 暂不可用')
      live = new Map([['retry-a', { gid:'retry-a', status:'active', size:100, done:0 }]])
      return { gid:'retry-a', ownId:'own-a' }
    }
  }
  const scope = effectScope()
  t.after(() => scope.stop())
  const api = scope.run(() => useHistory(
    { scope:'drive:alice', cachedChildren:async () => [] }, service, ref(config), ref('pick'),
    shallowRef([folder]), ref([]), ref([{ id:'root' }])
  ))
  await api.sync()
  await api.send(file('a'), config)
  live = new Map([['gid-a', errorTask('gid-a')]])
  mode = 'fail'
  await api.sync()
  assert.equal(attempts, 1)
  assert.equal(api.status(file('a')).record.repair.state, 'failed')
  assert.equal(api.status(file('a')).label, '下载失败 · 自动修复未完成')
  await api.sync()
  assert.equal(attempts, 1)
  mode = 'ok'
  assert.equal(await api.retryRepair(file('a')), true)
  assert.equal(attempts, 2)
  assert.equal(api.status(file('a')).record.gid, 'retry-a')
  assert.equal(api.status(file('a')).record.repair.state, 'retried')
})

test('修复状态有独立文案，旧记录仍按原状态显示', () => {
  const tasks = new Map()
  const base = { gid:'g1', status:'error' }
  assert.equal(describe({ ...base, repair:{ state:'repairing' } }, tasks).label, '正在自动修复链接')
  assert.equal(describe({ ...base, repair:{ state:'failed' } }, tasks).label, '下载失败 · 自动修复未完成')
  assert.equal(describe({ gid:'g1', status:'complete', repair:{ cleanupError:'failed' } }, new Map([['g1', { status:'complete' }]])).label, '已完成 · 待清理任务')
  assert.equal(describe(base, tasks).label, '下载失败')
})
