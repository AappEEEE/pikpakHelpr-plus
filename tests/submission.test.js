import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, ref, shallowRef } from 'vue'
import { receiptGid } from '../src/utils/aria.js'
import { submitBatch } from '../src/utils/queue.js'
import { useHistory } from '../src/composables/useHistory.js'

const config = { host: 'http://localhost:6800/jsonrpc', path: '/downloads', params: '', token: '' }

test('批量提交同时接受直链字符串回执与临时转存对象回执', async t => {
  for (const [receipt, expected] of [['gid-direct', 'gid-direct'], [{ gid: 'gid-temp' }, 'gid-temp']]) {
    const api = {
      send: async row => receipt.startsWith?.('gid-') ? receipt : { ...receipt, gid: receipt.gid + '-' + row.id }
    }
    const rows = [{ id: 'a', name: 'a.mp4' }]
    const result = await submitBatch(rows, async row => receiptGid(await api.send(row)), () => {}, { interval: 0 })
    assert.equal(result.accepted, 1)
    assert.equal(result.failed.length, 0)
    assert.equal(result.unsent.length, 0)
    if (expected === 'gid-direct') assert.equal(await api.send(rows[0]), expected)
  }
})

test('真实 useHistory 回执经过批量收据解析后均记为已推送', async t => {
  const source = { scope: 'drive:alice', cachedChildren: async () => [] }
  const disk = new Map()
  const service = {
    storage: {
      canPersist: true,
      readHistory: key => new Map(JSON.parse(disk.get(key) || '[]')),
      saveHistory: (key, items) => disk.set(key, JSON.stringify([...items]))
    },
    tasks: async () => new Map(),
    send: async row => row.id === 'temp'
      ? { gid: 'gid-temp', ownId: 'own-1', mode: 'temp', recoveryId: 'r1' }
      : 'gid-' + row.id
  }
  const scope = effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useHistory(source, service, ref(config), ref('sending'), shallowRef([]), ref([]), ref([{ id: 'root' }])))
  const rows = [{ id: 'direct', name: 'direct.mp4' }, { id: 'temp', name: 'temp.mp4' }]
  const result = await submitBatch(rows, async row => receiptGid(await history.send(row, config)), () => {}, { interval: 0 })
  assert.equal(result.accepted, 2)
  assert.equal(result.failed.length, 0)
  assert.equal(history.status(rows[0]).record.gid, 'gid-direct')
  assert.equal(history.status(rows[1]).record.gid, 'gid-temp')
  assert.equal(history.status(rows[1]).temp, true)
  assert.equal(history.status(rows[1]).direct, false)
  assert.equal(history.status(rows[0]).temp, false)
})

test('空回执不会被误判为成功提交', () => {
  for (const receipt of ['', '   ', {}, { gid: '' }, null, undefined]) {
    assert.throws(() => receiptGid(receipt), /未返回任务 GID/)
  }
})
