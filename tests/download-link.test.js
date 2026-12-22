import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickDownloadLink } from '../src/utils/downloadLink.js'
import { submitFile } from '../src/utils/aria.js'

test('安全提取直链：跳过没有 link 的媒体条目，优先使用有效直链', () => {
  assert.equal(pickDownloadLink(null), '')
  assert.equal(pickDownloadLink({ medias: [{ link: null }, { video: {} }] }), '')
  assert.equal(pickDownloadLink({ web_content_link: '  https://cdn.example/a.mp4  ', medias: [{ link: { url: 'https://cdn.example/b.mp4' } }] }), 'https://cdn.example/a.mp4')
  assert.equal(pickDownloadLink({ web_content_link: 'javascript:alert(1)', medias: [{ link: { url: 'https://cdn.example/later.mp4' } }] }), 'https://cdn.example/later.mp4')
  assert.equal(pickDownloadLink({ medias: [{ link: { url: '' } }, { link: { url: 'http://cdn.example/third.mp4' } }] }), 'http://cdn.example/third.mp4')
})

test('临时转存成功后的副本编号可随提交结果返回', async () => {
  const item = { id: 'file-a', name: 'a.mp4', path: [] }
  const config = { params: '', path: '/downloads' }
  let ownId = ''
  let rpcCall
  const gid = await submitFile(item, config, async () => ({
    medias: [{ link: null }, { link: { url: 'https://cdn.example/own.mp4' } }],
    restored_own_id: 'own-a'
  }), async (...args) => {
    rpcCall = args
    return { result: 'gid-a' }
  }, info => { ownId = info.restored_own_id || '' })
  assert.equal(gid, 'gid-a')
  assert.equal(ownId, 'own-a')
  assert.equal(rpcCall[2][0][0], 'https://cdn.example/own.mp4')
  assert.equal(rpcCall[2][1].dir, '/downloads')
})
