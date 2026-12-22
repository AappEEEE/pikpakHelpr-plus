import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSpaceQuota, parseTransferQuota } from '../src/utils/quota.js'

test('网盘空间解析 /drive/v1/about 的已用与上限，不标成流量', () => {
  assert.deepEqual(parseSpaceQuota({
    quota: { limit: '1099511627776', usage: '549755813888', usage_in_trash: '1024' }
  }), { used: 549755813888, limit: 1099511627776, trash: 1024 })
  assert.deepEqual(parseSpaceQuota({ limit: 100, usage: 0 }), { used: 0, limit: 100, trash: null })
  assert.equal(parseSpaceQuota({}), null)
  assert.equal(parseSpaceQuota(null), null)
})

test('月度传输额度优先读取 base.download 用量与 transfer.download.total_assets 上限', () => {
  const quota = parseTransferQuota({
    base: { download: { size: '10737418240', assets: '10737418240', total_assets: '10737418240' } },
    transfer: { download: { assets: 0, total_assets: '21474836480' } },
    data: [{ status: 'active', product: 'premium' }]
  })
  assert.deepEqual(quota, { used: 10737418240, limit: 21474836480, scope: 'month' })
})

test('旧版响应没有 transfer 上限时回退到 base.download.total_assets', () => {
  assert.deepEqual(parseTransferQuota({
    base: { download: { size: 1000, total_assets: 5000 } },
    transfer: {}
  }), { used: 1000, limit: 5000, scope: 'month' })
  assert.deepEqual(parseTransferQuota({
    quota: { base: { download: { assets: 300, total_assets: 900 } } }
  }), { used: 300, limit: 900, scope: 'month' })
  assert.deepEqual(parseTransferQuota({
    data: { base: { download: { size: '20' } }, transfer: { download: { total_assets: 0 } } }
  }), { used: 20, limit: null, scope: 'month' })
  assert.deepEqual(parseTransferQuota({
    data: { quota: { base: { download: { size: 25, total_assets: 50 } } } }
  }), { used: 25, limit: 50, scope: 'month' })
})

test('无法识别的额度响应返回空值，不伪造今日用量或 0 上限', () => {
  assert.equal(parseTransferQuota({}), null)
  assert.equal(parseTransferQuota({ base: {}, transfer: {} }), null)
  assert.deepEqual(parseTransferQuota({ download: { size: 10, total_assets: 100 } }),
    { used: 10, limit: 100, scope: 'month' })
})
