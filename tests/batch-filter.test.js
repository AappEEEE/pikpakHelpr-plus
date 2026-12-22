import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ref } from 'vue'
import { useBatchSelection } from '../src/composables/useBatchSelection.js'
import { mergeResult, submitBatch } from '../src/utils/queue.js'
import { readResponse } from '../src/utils/pikpakResponse.js'
import { resolveLink, submitFile } from '../src/utils/aria.js'

const rows = ['A.mp4','B.JPG','C.png','A.mp4'].map((name,i)=>({id:String(i),name,size:i+1,path:[i===3?'样片':'其他']}))
const ids = list => list.map(f=>f.id)
const noop = () => {}

test('确认清单按相对路径、后缀或名称过滤，忽略大小写，清空关键词保留手动取消项', () => {
  const s = useBatchSelection(ref(rows))
  s.keywords = '.jpg，.PNG; 样片、'
  assert.deepEqual(ids(s.items), ['0'])
  assert.equal(s.size, 1)
  s.toggle(rows[0], false)
  s.mode = 'include'
  assert.deepEqual(ids(s.items), ['1','2','3'])
  s.toggleAll(false)
  assert.equal(s.items.length, 0)
  s.toggleAll(true)
  s.keywords = ''
  assert.deepEqual(ids(s.items), ['1','2','3'])
  s.reset()
  assert.equal(s.size, 10)
  s.keywords = '[a-z]'
  assert.equal(s.items.length,4)
})

test('全选、重置和切换关键词均覆盖全部文件，不受历史状态影响', () => {
  const s = useBatchSelection(ref(rows))
  s.toggleAll(true)
  s.reset()
  assert.deepEqual(ids(s.items), ['0','1','2','3'])
  s.keywords = 'jpg'
  assert.deepEqual(ids(s.items), ['0','2','3'])
})

test('部分重试合并成功数，未勾选项和未发送项保留，已成功项不再留在失败列表', async () => {
  const prev = {accepted:20, succeeded:[], failed:rows.slice(0,2), unsent:[rows[2]]}
  const s = useBatchSelection(ref([...prev.failed,...prev.unsent]))
  s.keywords = '.jpg'
  const sent = []
  const result = await submitBatch(s.items,async f=>{sent.push(f.id);return 'gid'},noop,{interval:0})
  assert.deepEqual(sent, ['0','2'])
  const next = mergeResult(prev,s.items,result)
  assert.deepEqual(next,{accepted:22,succeeded:[{...rows[0],gid:'gid'},{...rows[2],gid:'gid'}],failed:[rows[1]],unsent:[]})
})

test('只读取链不回传到 RPC，明确限流暂停后续项，不输出签名、地址或服务端原文', async () => {
  const link = async () => readResponse(400, JSON.stringify({error:'too_many_requests',error_code:1234,
    error_description:'private https://example.invalid/?token=secret'}),'GET','取链')
  await assert.rejects(resolveLink('0',link),/取链失败.*400.*请求频繁.*too_many_requests.*1234/)
  const done = await submitBatch(rows, f=>submitFile(f,{params:'',path:''},link,()=>assert.fail()),noop)
  assert.equal(done.paused,true)
  assert.equal(done.failed.length,1)
  assert.deepEqual(ids(done.unsent),['1','2','3'])
  assert.doesNotMatch(done.failed[0].reason,/private|secret|example/)
  assert.throws(()=>readResponse(429,'<html>private</html>','GET'),{pauseBatch:true})
  assert.throws(()=>readResponse(400,{error:'captcha_required'},'GET'),{pauseBatch:true})
  assert.throws(()=>readResponse(400,{error:'invalid_argument'},'GET'),{pauseBatch:false})
  assert.throws(()=>readResponse(400,'not-json','GET','取链'),/PikPak 取链失败 · HTTP 400/)
  assert.deepEqual(readResponse(204, '', 'POST', '清理'), {})
  assert.deepEqual(readResponse(200, null, 'POST', '清理'), {})
})

test('RPC 的 HTTP 错误作为可重试失败，不误判成取链失败', async () => {
  const result = await submitBatch([rows[0]],f=>submitFile(f,{params:'',path:''},
    async()=>({web_content_link:'https://example.invalid/file'}),async()=>readResponse(400,{},'POST')),noop)
  assert.equal(result.uncertain,undefined)
  assert.equal(result.failed.length,1)
  assert.match(result.failed[0].reason,/未收到下载器回执/)
})
