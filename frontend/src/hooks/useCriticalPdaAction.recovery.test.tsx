// @vitest-environment jsdom
import { act } from 'react'
import { webcrypto } from 'node:crypto'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useCriticalPdaAction } from './useCriticalPdaAction'
import { clearDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'
import { useAuthStore } from '@/store/authStore'
import { setApiClientBaseURL } from '@/api/client'
import type { User } from '@/types'
const api = vi.hoisted(()=>({receipt:vi.fn(),retry:vi.fn(),weak:vi.fn(),confirmed:vi.fn()}))
vi.mock('@/hooks/useNetworkStatus',()=>({useNetworkStatus:()=> 'online'}))
vi.mock('@/api/operation-requests',()=>({getOperationRequestStatusApi:api.receipt}))
let action = 'inbound.receive.7'
let root:Root, critical:ReturnType<typeof useCriticalPdaAction>
const body={productId:3,packages:[{qty:2},{qty:1}],confirmDuplicate:true}
async function mount(requestAction?: string){root=createRoot(document.createElement('div'));function Probe(){critical=useCriticalPdaAction({action,requestAction,label:'作业',onConfirmed:api.confirmed,resolveServerState:api.weak,retryExecutor:api.retry});return null}await act(async()=>root.render(<Probe/>))}
beforeEach(async()=>{
 Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })

 action = 'inbound.receive.7'
 Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});localStorage.clear()
 Object.defineProperty(navigator,'locks',{configurable:true,value:{request: async (_name: string, options: unknown, fn?: (lock: object) => unknown) => (typeof options === 'function' ? options : fn!)({})}})
 api.receipt.mockReset().mockResolvedValue({status:'not_found',data:null});api.retry.mockReset();api.confirmed.mockClear();api.weak.mockReset().mockResolvedValue({effective:true,data:{}})
 setApiClientBaseURL('/api');useAuthStore.getState().login('synthetic',null,{id:1,roleId:1} as User);await mount()
})
afterEach(async()=>{await act(async()=>root.unmount());vi.restoreAllMocks();useAuthStore.getState().logout()})
async function first(status=503){await act(async()=>{await critical.run(async()=>{throw Object.assign(Error('synthetic'),{status})},{taskId:7,requestBody:body})});await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25))});return critical.pendingRecord!}
test.each([500,502,503,504])('%s与原receipt缺失/处理中不能用当前进度认领原成功',async status=>{
 const original=await first(status)
 expect(critical.submitBlocked).toBe(true);expect(api.weak).not.toHaveBeenCalled();expect(api.confirmed).not.toHaveBeenCalled()
 expect(original.metadata?.requestBody).toEqual(body)
 api.receipt.mockResolvedValue({status:'pending',data:{}})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
 await act(async()=>critical.clearPending())
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
})
test('重挂、登出重登保留完整原正文/原键，换账号不继承正文',async()=>{
 const original=await first()
 await act(async()=>root.unmount());await mount()
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
 await act(async()=>{useAuthStore.getState().logout();useAuthStore.getState().login('other',null,{id:2} as User)})
 expect(critical.pendingRecord).toBeNull()
 await act(async()=>useAuthStore.getState().login('again',null,{id:1} as User))
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey);expect(critical.pendingRecord?.metadata?.requestBody).toEqual(body)
})
test('显式先查not_found后同键/body重试，恢复重试4xx仍保留原键',async()=>{
 const original=await first()
 api.retry.mockImplementation(async(record,key)=>{expect(record.metadata.requestBody).toEqual(body);expect(key).toBe(original.requestKey);throw Object.assign(Error('current conflict'),{status:409})})
 await act(async()=>{await critical.retryPending()})
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
 api.retry.mockResolvedValue({containers:[]})
 await act(async()=>{await critical.retryPending()})
 expect(critical.pendingRecord).toBeNull();expect(api.confirmed).toHaveBeenCalledOnce()
})
test('回执403/503仍未决，原success/failed才结束',async()=>{
 const original=await first()
 for(const status of [403,503]){api.receipt.mockRejectedValue(Object.assign(Error('receipt unavailable'),{status}));await act(async()=>{await critical.confirmPending()});expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)}
 api.receipt.mockResolvedValue({status:'failed',data:null,message:'明确未执行'})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord).toBeNull();expect(api.confirmed).not.toHaveBeenCalled()
})
test('服务器切换不将旧原键查询或重发到新服务器',async()=>{
 const original=await first(),receiptCalls=api.receipt.mock.calls.length
 await act(async()=>setApiClientBaseURL('/other-api'))
 await act(async()=>{await critical.confirmPending();await critical.retryPending().catch(()=>{})})
 expect(api.receipt).toHaveBeenCalledTimes(receiptCalls);expect(api.retry).not.toHaveBeenCalled()
 expect(critical.pendingRecord).toBeNull()
 expect(critical.submitBlocked).toBe(false)
 await expect(first()).resolves.toMatchObject({endpoint:new URL('/other-api', window.location.origin).href})
 const second = critical.pendingRecord!
 expect(second.requestKey).not.toBe(original.requestKey)
 expect(second.endpoint).not.toBe(original.endpoint)
 const stored = (key: string) => localStorage.getItem('pda_owned_request_v3:1:'+key)
 expect(stored(original.requestKey)).toBeTruthy()
 await act(async()=>setApiClientBaseURL('/api'))
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
 api.receipt.mockResolvedValue({status:'success',data:{containers:[]}})
 await vi.waitFor(()=>expect(critical.confirming).toBe(false))
 await act(async()=>{await critical.confirmPending()})
 expect(stored(original.requestKey)).toBeNull()
 expect(stored(second.requestKey)).toBeTruthy()
 api.receipt.mockResolvedValue({status:'pending',data:null})
 await act(async()=>setApiClientBaseURL('/other-api'))
 expect(critical.pendingRecord?.requestKey).toBe(second.requestKey)
})
test('Web Locks缺失或另一窗口持锁时首次不发送',async()=>{
 const executor=vi.fn()
 Object.defineProperty(navigator,'locks',{configurable:true,value:undefined})
 await act(async()=>{await expect(critical.run(executor)).rejects.toThrow('此客户端')})
 Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_n:string,_o:unknown,fn:(lock:null)=>unknown)=>fn(null)}})
 await act(async()=>{await expect(critical.run(executor)).rejects.toThrow('另一窗口')})
 expect(executor).not.toHaveBeenCalled()
})

test('正文与持久摘要不符时不查询、不重发、不确认原操作', async () => {
 const original=await first(),key=`pda_owned_request_v3:1:${original.requestKey}`
 localStorage.setItem(key,JSON.stringify({...original,metadata:{...original.metadata,requestBody:{...body,packages:[{qty:4}]}}}))
 const reads=api.receipt.mock.calls.length
 await act(async()=>window.dispatchEvent(new StorageEvent('storage',{key})))
 await act(async()=>{await critical.confirmPending();await critical.retryPending().catch(()=>{})})
 expect(api.receipt).toHaveBeenCalledTimes(reads);expect(api.retry).not.toHaveBeenCalled();expect(api.confirmed).not.toHaveBeenCalled()
 expect(critical.submitBlocked).toBe(true)
})
test('原记录缺失且无终态不会据此解除本页已观察过的原操作', async () => {
 const original=await first(),key=`pda_owned_request_v3:1:${original.requestKey}`
 localStorage.removeItem(key)
 await act(async()=>window.dispatchEvent(new StorageEvent('storage',{key})))
 expect(critical.submitBlocked).toBe(true);expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
 const executor=vi.fn()
 await act(async()=>{await critical.run(executor).catch(()=>{})})
 expect(executor).not.toHaveBeenCalled()
})

test.each([{ resourceType:'stockcheck',resourceId:7 },{ resourceType:'inbound_task',resourceId:8 }])('错资源结果不会结束原键：%j',async wrong=>{
 const original=await first()
 api.receipt.mockResolvedValue({status:'success',data:{},...wrong})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey);expect(api.confirmed).not.toHaveBeenCalled()
})
test('冷启动合法但不一致的收货单定位全域阻断，不自动选择另一单或换键',async()=>{
 const original=await first(),key=`pda_owned_request_v3:1:${original.requestKey}`
 localStorage.setItem(key,JSON.stringify({...original,action:'inbound.receive.8',requestAction:'inbound.receive.8'}))
 await act(async()=>window.dispatchEvent(new StorageEvent('storage',{key})))
 await act(async()=>root.unmount());await mount()
 expect(critical.submitBlocked).toBe(true)
 const executor=vi.fn()
 await act(async()=>{await critical.run(executor).catch(()=>{})})
 expect(executor).not.toHaveBeenCalled();expect(api.confirmed).not.toHaveBeenCalled()
})

test('盘点成功结果须精确原itemId，另一商品的相同条码数/总量不能确认',async()=>{
 await act(async()=>root.unmount());action='stockcheck.scan.11';await mount()
 await act(async()=>{await critical.run(async()=>{throw Object.assign(Error('synthetic'),{status:503})},{checkId:11,itemId:9,requestBody:{scans:[{barcode:'I1',countedQty:2},{barcode:'I2',countedQty:0}]}})})
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25))})
 const original=critical.pendingRecord!
 api.receipt.mockResolvedValue({status:'success',resourceType:'stockcheck',resourceId:11,data:{itemId:10,scannedContainers:2,actualQty:2}})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey);expect(api.confirmed).not.toHaveBeenCalled()
 api.receipt.mockResolvedValue({status:'success',resourceType:'stockcheck',resourceId:11,data:{itemId:9,scannedContainers:2,actualQty:2}})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord).toBeNull();expect(api.confirmed).toHaveBeenCalledOnce()
})

test('建箱丢响应并重挂后，只接受属于原仓库任务的箱码', async () => {
  await act(async () => root.unmount())
  action = 'package.create'
  await mount()
  const requestBody = { warehouseTaskId: 41 }
  const submit = vi.fn(async () => { throw Error('响应中断') })
  await act(async () => { await critical.run(submit, { taskId: 41, requestBody }) })
  const original = critical.pendingRecord!
  const receipt = { status: 'success', resourceType: 'warehouse_task', resourceId: 41 }
  const box = { id: 8, barcode: 'L000008', warehouseTaskId: 41 }
  await act(async () => root.unmount())
  api.receipt.mockResolvedValue({ ...receipt, data: { ...box, warehouseTaskId: 42 } })
  await mount()
  await vi.waitFor(() => expect(critical.phaseMessage).toContain('建箱结果与原任务不一致'))
  expect(critical.pendingRecord?.requestKey).toBe(original.requestKey)
  expect(critical.submitBlocked).toBe(true)
  expect(api.confirmed).not.toHaveBeenCalled()

  api.receipt.mockResolvedValue({ ...receipt, data: box })
  await act(async () => { await critical.confirmPending() })
  expect(critical.pendingRecord).toBeNull()
  expect(api.confirmed).toHaveBeenCalledWith(box, { recovered: true, requestKey: original.requestKey })
  expect(submit).toHaveBeenCalledOnce()
})

test('compact终态的旧标签只能GET原结果详情，缺结果不调用success或原键POST',async()=>{
 const original=await first(),requestKey=`pda_owned_request_v3:1:${original.requestKey}`
 const {completeTerminalSlot}=await import('@/lib/criticalTerminalStorage')
 await completeTerminalSlot(`pda_owned_terminal_v3:1:${original.requestKey}`,original,'success');localStorage.removeItem(requestKey)
 await act(async()=>window.dispatchEvent(new StorageEvent('storage',{key:requestKey})))
 expect(critical.pendingRecord?.requestKey).toBe(original.requestKey);expect(api.confirmed).not.toHaveBeenCalled()
 await act(async()=>{await critical.retryPending().catch(()=>{})});expect(api.retry).not.toHaveBeenCalled();expect(api.confirmed).not.toHaveBeenCalled()
 api.receipt.mockResolvedValue({status:'success',resourceType:'inbound_task',resourceId:7,data:{containers:[{containerId:123}]}})
 await act(async()=>{await critical.confirmPending()})
 expect(critical.pendingRecord).toBeNull();expect(api.confirmed).toHaveBeenCalledWith({containers:[{containerId:123}]},expect.objectContaining({recovered:true,requestKey:original.requestKey}))
})
test('年轻终态预算满或WebCrypto缺失，首次执行器不调用；未决完整正文不删',async()=>{
 const executor=vi.fn()
 for(let i=0;i<4096;i++)localStorage.setItem(`pda_owned_terminal_v3:2:${i}`,JSON.stringify({terminalVersion:2,requestHash:'a'.repeat(64),createdAt:Date.now(),state:'success'}))
 const unknown='pda_owned_request_v3:2:other';localStorage.setItem(unknown,'{"keep":"unknown"}')
 await act(async()=>{await expect(critical.run(executor)).rejects.toThrow('容量已满')})
 expect(executor).not.toHaveBeenCalled();expect(localStorage.getItem(unknown)).toBe('{"keep":"unknown"}')
 localStorage.clear();Object.defineProperty(globalThis,'crypto',{configurable:true,value:{}})
 await act(async()=>{await expect(critical.run(executor)).rejects.toThrow('无法安全保存')});expect(executor).not.toHaveBeenCalled()
})
test('实际执行成功但终态存储抛quota仍保留原键/body，恢复存储后GET结束零重发',async()=>{
 const set=Storage.prototype.setItem,executor=vi.fn().mockResolvedValue({containers:[{containerId:123}]})
 vi.spyOn(Storage.prototype,'setItem').mockImplementation(function(this:Storage,k,v){if(k.startsWith('pda_owned_terminal_v3:')&&v.includes('"state":"success"'))throw Error('synthetic quota');set.call(this,k,v)})
 await act(async()=>{expect((await critical.run(executor,{taskId:7,requestBody:body})).kind).toBe('pending')})
 const original=critical.pendingRecord!;expect(original.metadata?.requestBody).toEqual(body)
 vi.restoreAllMocks();api.receipt.mockResolvedValue({status:'success',data:{containers:[{containerId:123}]}})
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25))})
 await act(async()=>{await critical.confirmPending()});expect(critical.pendingRecord).toBeNull();expect(executor).toHaveBeenCalledOnce();expect(api.retry).not.toHaveBeenCalled()
})

test('另一窗口在预留await后完成原键，迟到首POST守卫不调用执行器',async()=>{
 Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(name:string,opts:unknown,fn?:(lock:object)=>unknown)=>{const value=await(typeof opts==='function'?opts():fn!({}));if(name==='flowcube-critical-terminal-v2'){const key=Array.from({length:localStorage.length},(_,i)=>localStorage.key(i)!).find(k=>k.startsWith('pda_owned_terminal_v3:'))!;const marker=JSON.parse(localStorage.getItem(key)!);if(marker.state==='reserved')localStorage.setItem(key,JSON.stringify({...marker,state:'success'}))}return value}}})
 const executor=vi.fn()
 await act(async()=>{expect((await critical.run(executor,{taskId:7,requestBody:body})).kind).toBe('pending')})
 expect(executor).not.toHaveBeenCalled();expect(critical.pendingRecord?.metadata?.requestBody).toEqual(body);expect(api.confirmed).not.toHaveBeenCalled()
})

test.each(['void', 'return'])('改单 %s 核对原明细回执且重试保持原键和原库位', async kind => {
  await act(async () => root.unmount())
  action = `warehouse.adjustment-${kind}.31`
  await mount()
  const entry = kind === 'return' ? {returnId: 17, locationId: 8} : {voidId: 17}
  const originalBody = {adjustmentId: 31, ...entry}
  await act(async () => {
    await critical.run(async () => { throw Object.assign(Error('合成连接中断'), {status: 503}) }, {...entry, requestBody: originalBody})
  })
  await vi.waitFor(() => expect(api.receipt).toHaveBeenCalled())
  const record = critical.pendingRecord!
  expect(api.receipt.mock.calls[0].slice(0,2)).toEqual([record.requestKey, `warehouse.adjustment-${kind}.17`])
  api.retry.mockResolvedValue({finalized:false})
  await act(async () => { await critical.retryPending() })
  expect(api.retry.mock.calls[0][0].metadata.requestBody).toEqual(originalBody)
  expect(api.retry.mock.calls[0][1]).toBe(record.requestKey)
  expect(critical.pendingRecord).toBeNull()
})

test('原服务器写入仍在等待时，新服务器不展示旧状态且可处理同号作业', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const executor = vi.fn(async () => { await gate; return {} })
  let prior!: ReturnType<typeof critical.run>
  await act(async () => { prior = critical.run(executor, {taskId:7,requestBody:body}) })
  await vi.waitFor(() => expect(executor).toHaveBeenCalledOnce())
  await act(async () => setApiClientBaseURL('/other-api'))
  let nextKey: string
  try {
    expect(critical.pendingRecord).toBeNull()
    expect(critical.phase).toBe('idle')
    const next = await first()
    nextKey = next.requestKey
    expect(next.endpoint).toBe(new URL('/other-api', window.location.origin).href)
  } finally { await act(async () => { release(); await prior }) }
  expect(critical.pendingRecord?.requestKey).toBe(nextKey!)
  expect(api.confirmed).not.toHaveBeenCalled()
})

test('原服务器保存的错单定位只阻断原服务器', async () => {
  const original = await first()
  const key = 'pda_owned_request_v3:1:' + original.requestKey
  localStorage.setItem(key, JSON.stringify({...original,metadata:{taskId:8}}))
  await act(async () => window.dispatchEvent(new StorageEvent('storage',{key})))
  expect(critical.blockedReason).toContain('原作业记录读取失败')
  await act(async () => setApiClientBaseURL('/other-api'))
  expect(critical.submitBlocked).toBe(false)
  expect((await first()).endpoint).toBe(new URL('/other-api', window.location.origin).href)
  expect(localStorage.getItem(key)).toBeTruthy()
  await act(async () => setApiClientBaseURL('/api'))
  expect(critical.blockedReason).toContain('原作业记录读取失败')
})

async function waitForPackLookup() {
  // 首次掉线后钩子自行查一次，等异步校验结束后再模拟用户点确认。
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.receipt).toHaveBeenCalled()
    expect(critical.confirming).toBe(false)
  })
}

test.each([
  ['package.finish', 'package.finish'],
  ['package.finish.7', 'package.finish'],
  ['package.print-label', 'package.print-label'],
  ['package.print.7', 'package.print-label'],
])('%s 断网后按原箱查回执，错箱、错单、错用途均保留原键', async (localAction, base) => {
  await act(async () => root.unmount())
  action = localAction
  await mount(base)
  await act(async () => {
    await critical.run(async () => { throw Object.assign(Error('offline'), { status: 503 }) }, { taskId: 7, packageId: 81 })
  })
  await waitForPackLookup()
  const key = critical.pendingRecord!.requestKey
  expect(api.receipt).toHaveBeenCalledWith(key, `${base}.81`, expect.anything())
  const envelope = { status: 'success', resourceType: 'package', resourceId: 81 }
  const job = { id: 47, refId: 81, refType: 'package', jobType: 'package_label' }
  const data = base === 'package.finish' ? { id: 81, warehouseTaskId: 7 } : { queued: true, job }
  const invalid = base === 'package.finish'
    ? [{ ...data, id: 76 }, { ...data, warehouseTaskId: 9 }]
    : [{ queued: true, job: { ...job, refId: 76 } }, { queued: true, job: { ...job, jobType: 'waybill' } }, { queued: true }]
  for (const wrong of [
    { ...envelope, data, resourceId: 76 }, { ...envelope, data, resourceId: null }, ...invalid.map(data => ({ ...envelope, data })),
  ]) {
    api.receipt.mockResolvedValue(wrong)
    await act(async () => { await critical.confirmPending() })
    expect(critical.pendingRecord?.requestKey).toBe(key)
    expect(api.confirmed).not.toHaveBeenCalled()
  }
  api.receipt.mockResolvedValue({ ...envelope, data })
  await act(async () => { await critical.confirmPending() })
  expect(critical.pendingRecord).toBeNull()
  expect(api.confirmed).toHaveBeenCalledExactlyOnceWith(data, { recovered: true, requestKey: key })
  expect(api.retry).not.toHaveBeenCalled()
})

test('箱贴直接响应指向另一箱时保留原键，确认缺机的原回执可以结束待核', async () => {
  await act(async () => root.unmount())
  action = 'package.print-label'
  await mount()
  await act(async () => {
    await critical.run(async () => ({ queued: true, job: { id: 9, refType: 'package', refId: 76 } }), { taskId: 7, packageId: 81 })
  })
  await waitForPackLookup()
  expect(critical.pendingRecord?.requestKey).toBeTruthy()
  expect(api.confirmed).not.toHaveBeenCalled()
  api.receipt.mockResolvedValue({ status: 'success', resourceType: 'package', resourceId: 81, data: { queued: false, job: null } })
  await act(async () => { await critical.confirmPending() })
  expect(critical.pendingRecord).toBeNull()
  expect(api.confirmed).toHaveBeenCalledOnce()
})

test.each(['package.finish', 'package.print-label'])('共用设备换仓时隐藏%s详情，切回原仓可核对原键', async base => {
  await act(async () => root.unmount())
  action = base
  const selectWarehouse = (warehouseId: number) =>
    saveDeviceSession({ token: crypto.randomUUID(), warehouseId, scopes: [], expiresAt: null }, true)
  await saveDeviceCredential('PACK-TEST', crypto.randomUUID())
  await selectWarehouse(1)
  await mount(base)
  try {
    await act(async () => {
      await critical.run(async () => { throw Object.assign(Error('offline'), { status: 503 }) }, { taskId: 7, packageId: 81 })
    })
    await waitForPackLookup()
    const key = critical.pendingRecord!.requestKey
    await act(async () => root.unmount())
    api.receipt.mockClear()
    await selectWarehouse(2)
    await mount(base)
    expect(critical.pendingRecord).toBeNull()
    expect(critical.submitBlocked).toBe(true)
    expect(critical.blockedReason).toContain('原仓库')
    expect(api.receipt).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    await selectWarehouse(1)
    await mount(base)
    await waitForPackLookup()
    expect(critical.pendingRecord?.requestKey).toBe(key)
  } finally { await clearDeviceBinding() }
})

test('期初落账断线重挂：旧服务查无、错单、无据拒绝均保留原键，重发后拒绝须另查原键', async () => {
  await act(async () => root.unmount())
  action = 'stock_init.complete.42'
  const original = {
    batchId: 42, batchNo: 'INIT-TEST', warehouseId: 8, kind: 'complete', expectedReviewVersion: 'a'.repeat(64),
  }
  const switchTo = (warehouseId: number) => saveDeviceSession({ token: crypto.randomUUID(), warehouseId, scopes: [], expiresAt: null }, true)
  await saveDeviceCredential('TEST-INIT', crypto.randomUUID())
  await switchTo(8)
  await mount()
  try {
    await act(async () => {
      await critical.run(async () => { throw new Error('断线') }, { taskId: original.batchId, requestBody: original })
    })
    await waitForPackLookup()
    const key = critical.pendingRecord!.requestKey
    expect(api.receipt).toHaveBeenCalledWith(key, action, expect.anything())
    expect(critical.canRetry).toBe(false)
    await act(async () => { await expect(critical.retryPending()).rejects.toThrow('当前服务') })
    expect(api.retry).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    api.receipt.mockClear()
    await switchTo(7)
    await mount()
    expect(critical.pendingRecord).toBeNull()
    expect(critical.submitBlocked).toBe(true)
    expect(api.receipt).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    await switchTo(8)
    const failed = { status: 'failed', data: null, resourceType: 'stock_init_batch', resourceId: 42, message: '期初未落账' }
    api.receipt.mockResolvedValue(failed)
    await mount()
    await waitForPackLookup()
    expect(critical.pendingRecord?.requestKey).toBe(key)
    api.receipt.mockResolvedValue({ ...failed, stockInitFailureFingerprint: 'a'.repeat(16) })
    await act(async () => { await critical.confirmPending() })
    expect(critical.pendingRecord?.requestKey).toBe(key)
    api.receipt.mockResolvedValue({ ...failed, status: 'success', data: { ...original, id: 42, batchNo: 'OTHER', status: 3 } })
    await act(async () => { await critical.confirmPending() })
    expect(critical.pendingRecord?.requestKey).toBe(key)
    expect(api.confirmed).not.toHaveBeenCalled()
    api.receipt.mockResolvedValueOnce({ status: 'not_found', data: null, stockInitReceiptVersion: 1 })
      .mockResolvedValueOnce({ ...failed, stockInitFailureFingerprint: '4d58c1d4ed4ca245' })
    api.retry.mockRejectedValueOnce(Object.assign(Error('过期'), { status: 409 }))
    await act(async () => { await critical.retryPending() })
    expect(api.retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestKey: key, metadata: expect.objectContaining({ requestBody: original }),
    }), key, expect.anything())
    expect(critical.pendingRecord).toBeNull()
    expect(critical.lastErrorMessage).toBe('期初未落账')
    expect(api.confirmed).not.toHaveBeenCalled()
  } finally { await clearDeviceBinding() }
})
