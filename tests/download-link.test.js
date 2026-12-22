import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validHttpUrl, findDownloadLink, extractDownloadLink, isHttp416,
  classifyDriveTask, driveTaskError, pickRestoredFile, readRestoreOwnId,
  readRestorePayload, readRestoreTaskId, buildShareRestorePayload
} from '../src/utils/downloadLink.js'

test('只接受绝对 HTTP(S) 链接，不让脚本或相对地址进入下载器', () => {
  assert.equal(validHttpUrl(' https://dl.example/a?sign=x '), 'https://dl.example/a?sign=x')
  assert.equal(validHttpUrl('http://dl.example/a'), 'http://dl.example/a')
  assert.equal(validHttpUrl('javascript:alert(1)'), '')
  assert.equal(validHttpUrl('data:text/plain,x'), '')
  assert.equal(validHttpUrl('/relative'), '')
  assert.equal(validHttpUrl(null), '')
})

test('匿名分享的 file_info 链接结构仍可正常提取', () => {
  const payload = {
    file_info: {
      file_id: 'f1', file_name: 'a.mkv',
      links: { 'application/octet-stream': { url: 'https://dl.example/anonymous?sign=a' } }
    }
  }
  assert.equal(extractDownloadLink(payload), 'https://dl.example/anonymous?sign=a')
  assert.equal(findDownloadLink(payload).source, 'file_info.links.application/octet-stream.url')
})

test('登录后外层 links、data.file_info、download_url 和 web_content_link 均可取链', () => {
  assert.equal(extractDownloadLink({
    file_info: { id: 'f1' },
    links: { original: { url: 'https://dl.example/outer?sign=b' } }
  }), 'https://dl.example/outer?sign=b')
  assert.equal(extractDownloadLink({
    file_info: { id: 'f1' },
    data: { file_info: { download_url: 'https://dl.example/data?sign=c' } }
  }), 'https://dl.example/data?sign=c')
  assert.equal(extractDownloadLink({
    file_info: { id: 'f1' },
    web_content_link: 'https://dl.example/web?sign=d'
  }), 'https://dl.example/web?sign=d')
})

test('缺少 file_info.links 或 links 形状异常时不再读取 undefined.url', () => {
  const payload = {
    file_info: { id: 'f1', links: null, web_content_link: 'https://dl.example/fallback?sign=e' },
    links: { original: {} },
    medias: [{ is_origin: true }]
  }
  assert.doesNotThrow(() => extractDownloadLink(payload))
  assert.equal(extractDownloadLink(payload), 'https://dl.example/fallback?sign=e')
  assert.equal(extractDownloadLink({ file_info: { links: undefined } }), '')
})

test('跳过非 HTTP(S) 的脏字段并选择首个可信的原始/下载链接', () => {
  const payload = {
    file_info: {
      links: {
        'application/octet-stream': { url: 'javascript:bad' },
        original: { link: { href: 'https://dl.example/original?sign=f' } },
        download: 'https://dl.example/download?sign=g'
      },
      medias: [
        { is_origin: false, link: { url: 'https://dl.example/transcoded' } },
        { is_origin: true, link: { url: 'https://dl.example/raw' } }
      ]
    }
  }
  assert.equal(extractDownloadLink(payload), 'https://dl.example/original?sign=f')
})

test('只有明确 error 且错误码或错误文本指向 416 才触发恢复', () => {
  assert.equal(isHttp416({ status: 'error', errorCode: '416' }), true)
  assert.equal(isHttp416({ status: 'error', errorCode: '22', errorMessage: 'HTTP response header was bad or unexpected: 416' }), true)
  assert.equal(isHttp416({ status: 'error', errorMessage: 'Range Not Satisfiable' }), true)
  assert.equal(isHttp416({ status: 'error', errorCode: '22', errorMessage: 'HTTP 403 Forbidden' }), false)
  assert.equal(isHttp416({ status: 'active', errorMessage: 'HTTP 416' }), false)
  assert.equal(isHttp416({ status: 'error', errorCode: '4160' }), false)
  assert.equal(isHttp416(null), false)
})

test('真实 PHASE_TYPE_* 任务状态可正确分类', () => {
  assert.equal(classifyDriveTask({ phase: 'PHASE_TYPE_PENDING' }), 'pending')
  assert.equal(classifyDriveTask({ phase: 'PHASE_TYPE_RUNNING' }), 'pending')
  assert.equal(classifyDriveTask({ phase: 'PHASE_TYPE_COMPLETE' }), 'complete')
  assert.equal(classifyDriveTask({ phase: 'PHASE_TYPE_ERROR', params: { error_detail: 'quota' } }), 'error')
  assert.equal(classifyDriveTask({ status: 'SUCCESS', progress: 10 }), 'complete')
  assert.equal(classifyDriveTask({ state: 'CANCELLED' }), 'error')
  assert.equal(classifyDriveTask({ progress: 100 }), 'complete')
  assert.equal(classifyDriveTask({ progress: 50 }), 'pending')
  assert.equal(classifyDriveTask(null), 'pending')
  assert.match(driveTaskError({ phase: 'PHASE_TYPE_ERROR', params: { error_detail: 'quota exceeded' } }), /PHASE_TYPE_ERROR.*quota exceeded/)
})

test('restore 请求只投递当前单文件到独立临时目录并携带祖先目录', () => {
  const body = buildShareRestorePayload({
    shareId: 'share-1', passCodeToken: 'pass-secret', containerId: 'box-own',
    source: { fileId: 'file-1', ancestors: ['anc-1', 'anc-2', '', null, 'file-1'] }
  })
  assert.deepEqual(body, {
    share_id: 'share-1', file_ids: ['file-1'], parent_id: 'box-own',
    specify_parent_id: true, ancestor_ids: ['anc-1', 'anc-2'], pass_code_token: 'pass-secret',
    params: { trace_file_ids: 'file-1' }
  })
  assert.equal('pass_code_token' in buildShareRestorePayload({
    shareId: 's', source: { fileId: 'f' }, containerId: 'box'
  }), true)
  assert.throws(() => buildShareRestorePayload({ shareId: 's', source: { fileId: 'f' }, containerId: '' }), /独立目录/)
  assert.throws(() => buildShareRestorePayload({ shareId: 's', source: { fileId: 'same' }, containerId: 'same' }), /独立目录/)
})

test('restore 回执只识别任务及明确的新副本字段，再解析 trace', () => {
  assert.equal(readRestoreTaskId({ restore_status: 'RESTORE_START', restore_task_id: 'task-9', file_id: 'src' }), 'task-9')
  assert.equal(readRestoreTaskId({ task_id: 'task-8' }), 'task-8')
  assert.equal(readRestoreTaskId({ file_id: 'src' }), '')
  assert.equal(readRestoreOwnId(JSON.stringify({ src: ['copy-1'] }), 'src'), 'copy-1')
  assert.equal(readRestoreOwnId(JSON.stringify({ trace: { src: 'copy-1' } }), 'src'), null)
  assert.equal(readRestoreOwnId({ src: 'copy-1' }, 'src'), 'copy-1')
  assert.equal(readRestoreOwnId({ src: 'src' }, 'src'), null)
  assert.equal(readRestoreOwnId({ src: ['copy-1', 'copy-2'] }, 'src'), null)
  assert.equal(readRestoreOwnId('["copy-1"]', 'src'), 'copy-1')
  assert.equal(readRestorePayload({ restore_task_id: 'task-9', file_id: 'src' }, 'src'), null)
  assert.equal(readRestorePayload({ params: { trace_file_ids: { src: 'copy-1' } } }, 'src'), 'copy-1')
  assert.equal(readRestorePayload({ own_file_ids: ['copy-2'] }, 'src'), 'copy-2')
})

test('临时目录定位新副本：优先来源标记，拒绝源文件、目录和歧义列表', () => {
  const src = 'share-file'
  assert.equal(pickRestoredFile([
    { id: src, kind: 'drive#file' },
    { id: 'sub', kind: 'drive#folder' },
    { id: 'copy-a', kind: 'drive#file', params: { original_file_id: 'other' } },
    { id: 'copy-b', kind: 'drive#file', params: { original_file_id: src, original_share_id: 's1' } }
  ], src, 's1'), 'copy-b')
  assert.equal(pickRestoredFile([{ id: 'copy-only', kind: 'drive#file', params: {} }], src, 's1'), 'copy-only')
  assert.equal(pickRestoredFile([
    { id: 'copy-1', kind: 'drive#file' }, { id: 'copy-2', kind: 'drive#file' }
  ], src, 's1'), '')
  assert.equal(pickRestoredFile([
    { id: 'copy-x', kind: 'drive#file', params: { original_file_id: src, original_share_id: 'other-share' } }
  ], src, 's1'), '')
  assert.equal(pickRestoredFile([], src, 's1'), '')
})
