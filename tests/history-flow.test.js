import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectScope, ref, shallowRef } from 'vue'
import { useHistory } from '../src/composables/useHistory.js'
import { splitPlan } from '../src/utils/history.js'
import { scanSelection, submitBatch } from '../src/utils/queue.js'

const config = { host:'http://localhost:6800/jsonrpc', path:'/downloads', params:'', token:'never-save' }
const source = { scope:'drive:alice', cachedChildren:async () => [] }
const folder = { kind:'drive#folder', id:'p', name:'project' }
const file = id => ({ kind:'drive#file', id, name:id+'.mp4', size:100, parent_id:'p' })
const scan = files => scanSelection([folder],async()=>files,{},()=>{},()=>false)

function setup(t) {
  const disk = new Map()
  const service = {
    storage: {
      canPersist:true,
      readHistory:key=>new Map(JSON.parse(disk.get(key)||'[]')),
      saveHistory:(key,items)=>disk.set(key,JSON.stringify([...items]))
    },
    send:async row=>'gid-'+row.id,
    tasks:async()=>new Map()
  }
  async function mount(src = source) {
    const scope = effectScope()
    t.after(()=>scope.stop())
    const api = scope.run(()=>useHistory(src,service,ref(config),ref('pick'),shallowRef([folder]),ref([]),ref([{id:'root'}])))
    await api.sync()
    return { ...api, close:()=>scope.stop() }
  }
  return { disk, service, mount }
}

test('批量提交、关闭重开、刷新进度、任务清理与增量再推送', async t => {
  const {disk,service,mount} = setup(t)
  const files = Array.from({length:12},(_,i)=>file(String(i)))
  const plan = await scan(files)
  const first = await mount()
  first.remember(plan)
  const done = await submitBatch(plan.items,x=>first.send(x,config),()=>{},{interval:0})
  assert.equal(done.accepted,12)
  assert.equal(first.status(files[0]).direct,true)
  assert.equal(first.status(files[0]).temp,false)
  assert.equal(first.status(folder).label,'全部已推送 12/12')
  assert.doesNotMatch([...disk.values()].join(),/never-save/)
  first.close()
  const second = await mount()
  assert.equal(second.status(folder).label,'曾推送')
  assert.equal(second.status(files[0]).record.gid,'gid-0')
  service.tasks = async()=>new Map([['gid-0',{gid:'gid-0',status:'active',size:100,done:62}]])
  await second.sync()
  assert.equal(second.status(files[0]).label,'下载中 62%')
  service.tasks = async()=>new Map([['gid-0',{gid:'gid-0',status:'complete'}]])
  await second.sync()
  service.tasks = async()=>new Map()
  await second.sync()
  assert.equal(second.status(files[0]).label,'已完成')
  const plus = await scan([...files,file('new')])
  second.remember(plus)
  assert.equal(second.status(folder).label,'已推送 12/13')
  assert.deepEqual(splitPlan(plus.items,second.status).send.map(x=>x.id),['new'])
  const other = await mount({...source,scope:'drive:bob'})
  assert.equal(other.status(files[0]).label,'未推送')
})

test('明确失败不写入成功记录，可重新推送；成功项保留回执', async t => {
  const {service,mount} = setup(t)
  const api = await mount()
  const plan = await scan([file('a'),file('b')])
  service.send = async row=>{
    if(row.id==='a') throw new Error('下载器拒绝')
    return {gid:'gid-b',ownId:''}
  }
  const result = await submitBatch(plan.items,async x=>(await api.send(x,config)).gid,()=>{},{interval:0})
  assert.equal(result.failed.length,1)
  assert.equal(result.accepted,1)
  assert.equal(result.succeeded[0].gid,'gid-b')
  api.close()
  const second = await mount()
  assert.equal(second.status(file('a')).label,'未推送')
  assert.equal(second.status(file('b')).label,'已推送')
  service.send = async row=>({gid:'gid-'+row.id,ownId:''})
  await second.send(file('a'),config)
  assert.equal(second.status(file('a')).label,'已推送')
})

test('本地写入异常不把已接收的 RPC 回执计为失败项', async t => {
  const {service,mount} = setup(t)
  service.storage.saveHistory=()=>{throw new Error('quota')}
  const api=await mount()
  assert.deepEqual(await api.send(file('a'),config),{gid:'gid-a',ownId:''})
  assert.match(api.storageNote.value,/写入失败/)
  await api.sync()
  assert.equal(api.status(file('a')).label,'已推送')
})

test('显式临时转存回执随历史保存，并随恢复任务快照显示下载与清理状态', async t => {
  const {service,mount}=setup(t)
  let received
  service.send=async (row,destination)=>{received=destination;return {gid:'gid-'+row.id,ownId:'own-'+row.id,mode:'temp'}}
  let job={id:'job-1',source:{fileId:'a'},phase:'downloading',currentGid:'gid-a',ownId:'own-a',containerId:'folder-own',manualRestore:true,updatedAt:100}
  service.recovery={jobFor:id=>id==='a'?job:null,sync:async()=>{}}
  const api=await mount()
  assert.deepEqual(await api.send(file('a'),{...config,forceRestore:true}),{gid:'gid-a',ownId:'own-a'})
  assert.equal(received.forceRestore,true)
  // 即使页面重开、内存记录清空，恢复任务也由持久化的历史重新映射到文件。
  api.close()
  service.tasks=async()=>new Map([['gid-a',{gid:'gid-a',status:'active',size:100,done:40}]])
  const reopened=await mount()
  let info=reopened.status(file('a'))
  assert.equal(info.record.repair.ownId,'own-a')
  assert.equal(info.temp,true)
  assert.equal(info.direct,false)
  assert.equal(info.label,'下载中 40%')
  job={...job,phase:'cleaning',updatedAt:200}
  await reopened.sync()
  info=reopened.status(file('a'))
  assert.equal(info.label,'正在清理临时文件')
  assert.equal(info.record.repair.state,'cleaning')
  job={...job,phase:'done',updatedAt:300,tempRemoved:true}
  service.tasks=async()=>new Map([['gid-a',{gid:'gid-a',status:'complete',size:100}]])
  await reopened.sync()
  info=reopened.status(file('a'))
  assert.equal(info.label,'已完成')
  assert.equal(info.temp,true)
  assert.equal(info.direct,false)
  assert.equal(info.record.repair.state,'cleaned')
  assert.equal(info.record.repair.cleanupDoneAt,300)
})

test('自动 416 恢复状态覆盖直链显示，失败快照会通知批量等待立即停止', async t => {
  const {service,mount}=setup(t)
  let job
  service.recovery={jobFor:id=>id==='a'?job:null,sync:async()=>{}}
  await mount()
  service.send=async()=>{job={id:'job-auto',source:{fileId:'a'},phase:'restoring',currentGid:'gid-a',ownId:'',containerId:'folder-own',manualRestore:false,updatedAt:100};return {gid:'gid-a',ownId:'',mode:'direct'}}
  const reopened=await mount()
  await reopened.send(file('a'),config)
  let info=reopened.status(file('a'))
  assert.equal(info.label,'正在自动修复链接')
  assert.equal(info.record.repair.state,'repairing')
  assert.equal(info.temp,false)
  job={...job,phase:'downloading',currentGid:'gid-recovered',ownId:'own-a',repushAttempts:1,updatedAt:200}
  service.tasks=async()=>new Map([['gid-recovered',{gid:'gid-recovered',status:'active',size:100,done:25}]])
  await reopened.sync()
  info=reopened.status(file('a'))
  assert.equal(info.label,'下载中 25%')
  assert.equal(info.record.gid,'gid-recovered')
  assert.equal(info.record.repair.ownId,'own-a')
  assert.equal(info.temp,true)
  assert.equal(info.direct,false)
  job={...job,phase:'failed',tempRemoved:true,lastError:'临时转存后的下载失败',updatedAt:300}
  info=reopened.status(file('a'))
  assert.equal(info.record.repair.state,'failed')
  assert.equal(info.temp,true)
})

test('用户放弃的任务显示已放弃，并保留下载器取消未确认的警告', async t => {
  const {service,mount}=setup(t)
  let job
  service.recovery={jobFor:id=>id==='a'?job:null,sync:async()=>{}}
  const api=await mount()
  await api.send(file('a'),config)
  job={id:'job-abandoned',source:{fileId:'a'},phase:'abandoned',originalGid:'gid-a',currentGid:'gid-a',ownId:'',containerId:'',cancelWarning:'',updatedAt:500}
  let info=api.status(file('a'))
  assert.equal(info.label,'已放弃')
  assert.equal(info.state,'failed')
  assert.equal(info.record.repair.state,'failed')
  assert.equal(info.record.repair.abandoned,true)
  assert.equal(info.record.repair.cleanupError,'')
  assert.equal(info.temp,false)
  job={...job,cancelWarning:'未能取消下载器关联任务：timeout'}
  info=api.status(file('a'))
  assert.equal(info.label,'已放弃 · 下载器取消待核对')
  assert.match(info.record.repair.message,/timeout/)
  assert.equal(info.record.gid,'gid-a')
})

test('临时转存重试失败时抛出可操作错误且不记成功，后续仍可再次重试', async t => {
  const {service,mount}=setup(t)
  let cleaned
  let attempts=0
  service.send=async()=>{attempts++;throw new Error('临时转存失败')}
  const api=await mount()
  await assert.rejects(api.send(file('a'),{...config,forceRestore:true}),/临时转存失败/)
  assert.equal(attempts,1)
  assert.equal(api.status(file('a')).state,'new')
  await assert.rejects(api.send(file('a'),{...config,forceRestore:true}),/临时转存失败/)
  assert.equal(attempts,2)
})
