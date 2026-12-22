import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickDownloadLink, shareLinkAction } from '../src/utils/downloadLink.js'
import { submitFile } from '../src/utils/aria.js'

test('安全提取直链：跳过没有 link 的媒体条目，优先使用有效直链', () => {
  assert.equal(pickDownloadLink(null), '')
  assert.equal(pickDownloadLink({ medias: [{ link: null }, { video: {} }] }), '')
  assert.equal(pickDownloadLink({ web_content_link: '  https://cdn.example/a.mp4  ', medias: [{ link: { url: 'https://cdn.example/b.mp4' } }] }), 'https://cdn.example/a.mp4')
  assert.equal(pickDownloadLink({ web_content_link: 'javascript:alert(1)', medias: [{ link: { url: 'https://cdn.example/later.mp4' } }] }), 'https://cdn.example/later.mp4')
  assert.equal(pickDownloadLink({ medias: [{ link: { url: '' } }, { link: { url: 'http://cdn.example/third.mp4' } }] }), 'http://cdn.example/third.mp4')
})

test('分享下载策略：检查只读，登录后默认先转存，选中直链及未登录仍有直连回退', () => {
  // 检查链接永远不触发转存。
  assert.equal(shareLinkAction({ hasDirectLink: true, loggedIn: true }), 'direct')
  assert.equal(shareLinkAction({ hasDirectLink: false, loggedIn: true }), 'missing')
  // 真正提交：已登录且开启“先转存”，即使有分享直链也直接取自有副本。
  assert.equal(shareLinkAction({ hasDirectLink: true, loggedIn: true, restoreMissing: true, restoreFirst: true }), 'restore')
  // 关闭“先转存”仍沿用原来的直链优先 + 416 后恢复策略。
  assert.equal(shareLinkAction({ hasDirectLink: true, loggedIn: true, restoreMissing: true, restoreFirst: false }), 'direct')
  // 未登录不阻断原本可用的免登录直链。
  assert.equal(shareLinkAction({ hasDirectLink: true, loggedIn: false, restoreMissing: true, restoreFirst: true }), 'direct')
  // 没有直链时必须登录才能转存临时副本。
  assert.equal(shareLinkAction({ hasDirectLink: false, loggedIn: false, restoreMissing: true, restoreFirst: true }), 'login-required')
  assert.equal(shareLinkAction({ hasDirectLink: false, loggedIn: true, restoreMissing: true, restoreFirst: true }), 'restore')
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
