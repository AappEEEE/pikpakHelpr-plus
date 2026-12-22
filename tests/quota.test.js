import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseSpaceQuota, parseTransferQuota, parseDailyQuota, dailyResetAt, formatDailyReset
} from '../src/utils/quota.js'
import { readResponse } from '../src/utils/pikpakResponse.js'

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

test('每日下载额度从同一个 transfer 响应读取 base.download_daily，不混入月度额度', () => {
  // Piko 1.7.1 实测截图：今日下载 22.0 GB / 20.0 GB；月度传输 29.3 GB / 4 TB。
  const response = {
    base: {
      download: { size: '31457280000', assets: '31457280000', total_assets: '1024000000000' },
      download_daily: { assets: '23622320128', total_assets: '21474836480' },
      upload: { assets: '100', total_assets: '1000' }
    },
    transfer: { download: { total_assets: '4398046511104' } }
  }
  assert.deepEqual(parseDailyQuota(response),
    { used: 23622320128, limit: 21474836480, scope: 'day' })
  assert.deepEqual(parseTransferQuota(response),
    { used: 31457280000, limit: 4398046511104, scope: 'month' })
})

test('每日额度支持嵌套响应、无每日上限的账号与字段缺失，不伪造额度', () => {
  assert.deepEqual(parseDailyQuota({
    data: { quota: { base: { download_daily: { assets: '123', total_assets: '456' } } } }
  }), { used: 123, limit: 456, scope: 'day' })
  assert.deepEqual(parseDailyQuota({
    base: { download_daily: { assets: '0', total_assets: '0' } }
  }), { used: 0, limit: 0, scope: 'day' }, '0 上限代表无每日限制，不是额度耗尽')
  assert.deepEqual(parseDailyQuota({
    base: { download_daily: { assets: '7' } }
  }), { used: 7, limit: null, scope: 'day' })
  assert.equal(parseDailyQuota({ base: { download: { assets: '7', total_assets: '100' } } }), null)
  assert.equal(parseDailyQuota({ data: { download_daily: { assets: '7', total_assets: '100' } } }), null)
  assert.equal(parseDailyQuota(null), null)
})

test('每日额度按北京时间零点重置，倒计时由绝对时间计算', () => {
  const at2320 = Date.parse('2026-12-22T15:20:00Z') // 北京时间 23:20
  assert.equal(dailyResetAt(at2320), Date.parse('2026-12-22T16:00:00Z'))
  assert.equal(formatDailyReset(at2320), '约 40 分钟后重置（北京时间 00:00）')
  assert.equal(formatDailyReset(Date.parse('2026-12-22T15:59:40Z')), '不到 1 分钟后重置（北京时间 00:00）')
  // 刚过零点时计算的是下一个零点，而不是已经过去的重置时刻。
  assert.equal(dailyResetAt(Date.parse('2026-12-22T16:00:00Z')), Date.parse('2026-12-23T16:00:00Z'))
  assert.equal(dailyResetAt(new Date(at2320)), Date.parse('2026-12-22T16:00:00Z'))
  assert.equal(dailyResetAt('invalid'), null)
  assert.equal(formatDailyReset('invalid'), '')
})

test('daily_download_size_exceeded 明确提示今日下载额度不足，与空间或月流量错误区分', () => {
  let error
  try {
    readResponse(400, {
      error: 'daily_download_size_exceeded',
      error_description: 'The daily download quota has been exceeded'
    }, 'GET', '个人云盘取链')
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(error.dailyDownloadQuota, true)
  assert.equal(error.pauseBatch, false)
  assert.match(error.message, /今日下载额度已用完/)
  assert.match(error.message, /不是网盘空间或月度流量不足/)
  assert.match(error.message, /daily_download_size_exceeded/)

  let other
  try { readResponse(400, { error: 'quota_exceeded' }, 'GET', '转存') } catch (caught) { other = caught }
  assert.equal(other.dailyDownloadQuota, false)
  assert.match(other.message, /请检查账号额度/)
})
