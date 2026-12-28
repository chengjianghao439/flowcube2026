// @vitest-environment jsdom
import { waitForReact } from '@/test/waitForReact'
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {beforeEach,afterEach,expect,test,vi} from 'vitest'
import {webcrypto} from 'node:crypto'
import {useOrdinarySaleOperation,type OrdinarySaleBody,type OrdinarySaleKind} from './useOrdinarySaleOperation'
import {useAuthStore} from '@/store/authStore'
import {setApiClientBaseURL} from '@/api/client'
import {PERMISSIONS} from '@/lib/permission-codes'
const api=vi.hoisted(()=>({reserve:vi.fn(),release:vi.fn(),ship:vi.fn(),receipt:vi.fn()}))
vi.mock('@/api/sale',()=>({reserveSaleApi:api.reserve,releaseSaleApi:api.release,shipSaleApi:api.ship}))
vi.mock('@/api/operation-requests',()=>({getOperationRequestStatusApi:api.receipt}))
let root:Root,host:HTMLDivElement,write:ReturnType<typeof useOrdinarySaleOperation>
const user=(id=9)=>({id,username:'synthetic'+id,realName:'合成员工',roleId:9,roleName:'合成权限',permissions:[PERMISSIONS.SALE_ORDER_RESERVE,PERMISSIONS.SALE_ORDER_RELEASE,PERMISSIONS.SALE_ORDER_SHIP]})
const body=(kind:OrdinarySaleKind,qty=4):OrdinarySaleBody=>({items:[{id:17,qty,...(kind==='ship'?{}:{warehouseId:1,warehouseName:'合成仓'})}]})
const success=(kind:OrdinarySaleKind,id=7)=>({status:'success',resourceType:'sale_order',resourceId:id,data:kind==='ship'?{tasks:[{taskId:91,taskNo:'SYNTHETIC-WT',warehouseName:'合成仓'}],partial:true,remaining:1}:null})
const originalKey=(kind:OrdinarySaleKind)=>api[kind].mock.calls[0][2]
const saved=()=>Object.keys(localStorage).filter(k=>k.startsWith('flowcube-ordinary-sale-v1:request:'))
function Probe({id=7,active=true}:{id?:number;active?:boolean}){write=useOrdinarySaleOperation(id,active);return null}
async function mount(id=7,active=true){await act(async()=>root.render(<Probe id={id} active={active}/>))}
async function fail(kind:OrdinarySaleKind){api[kind].mockRejectedValue({status:0,message:'响应未知'});await act(async()=>{await expect(write.run(kind,body(kind))).rejects.toBeTruthy()});expect(saved()).toHaveLength(1)}
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(globalThis,'crypto',{configurable:true,value:webcrypto});Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(_n:string,fn:()=>unknown)=>fn()}});localStorage.clear();sessionStorage.clear();Object.values(api).forEach(m=>m.mockReset());setApiClientBaseURL('http://synthetic.invalid/api');useAuthStore.getState().login('synthetic',null,user());host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();useAuthStore.getState().logout();localStorage.clear();sessionStorage.clear();vi.restoreAllMocks()})
test.each(['reserve','release','ship'] as const)('%s 未知冻结body/key/actor/endpoint；pending不清；not_found显式原4重试',async kind=>{await mount();const value=body(kind);api[kind].mockRejectedValue({status:0});await act(async()=>{await expect(write.run(kind,value)).rejects.toBeTruthy()});value.items![0].qty=6;const key=originalKey(kind),record=JSON.parse(localStorage.getItem(saved()[0])!);expect(record).toMatchObject({saleId:7,userId:9,kind,action:`sale.${kind}:7`,path:`/sale/7/${kind}`,baseURL:'http://synthetic.invalid/api'});expect(Object.keys(record)).toHaveLength(11);expect(record.items).toBeUndefined();expect(record.body).toBeUndefined();expect(record.token).toBeUndefined();expect(record.bodyHash).toMatch(/^[a-f0-9]{64}$/)
 for(const other of ['reserve','release','ship'] as const)await act(async()=>{await expect(write.run(other,body(other,6))).rejects.toThrow('待确认')});expect(api[kind]).toHaveBeenCalledOnce();api.receipt.mockResolvedValue({status:'pending'});await act(async()=>{await write.retry()});expect(api[kind]).toHaveBeenCalledOnce();api.receipt.mockResolvedValue({status:'not_found'});api[kind].mockResolvedValue(null);await act(async()=>{await write.retry()});expect(api[kind]).toHaveBeenCalledTimes(2);expect(api[kind].mock.calls[1][1]).toEqual(body(kind).items);expect(api[kind].mock.calls[1][2]).toBe(key);expect(api[kind].mock.calls[1].at(-1)).toMatchObject({baseURL:'http://synthetic.invalid/api',automaticReplay:false,_erpApiFallbackTried:true});expect(saved()).toHaveLength(0)})
test.each(['reserve','release','ship'] as const)('%s 重挂cold只查询；not_found不POST；原success后允许明确新6',async kind=>{await mount();await fail(kind);const key=originalKey(kind);await act(async()=>root.unmount());root=createRoot(host);await mount();expect(write.canRetry).toBe(false);api.receipt.mockResolvedValue({status:'not_found'});await act(async()=>{await expect(write.retry()).rejects.toThrow('刷新后')});expect(api[kind]).toHaveBeenCalledOnce();expect(write.blocked).toBe(true);api.receipt.mockResolvedValue(success(kind));await act(async()=>{expect(await write.queryOriginal()).toMatchObject({status:'success',queryOnly:true})});expect(api.receipt.mock.calls.at(-1)!.slice(0,2)).toEqual([key,`sale.${kind}:7`]);expect(saved()).toHaveLength(0);api[kind].mockResolvedValue(null);await act(async()=>{await write.run(kind,body(kind,6))});expect(api[kind]).toHaveBeenCalledTimes(2);expect(api[kind].mock.calls[1][2]).not.toBe(key)})
test.each(['reserve','release','ship'] as const)('%s 错SO/查询503/retry4xx保留未知；failed回执才能结束',async kind=>{await mount();await fail(kind);api.receipt.mockResolvedValue(success(kind,8));await act(async()=>{await expect(write.queryOriginal()).rejects.toThrow('不一致')});expect(saved()).toHaveLength(1);api.receipt.mockRejectedValue({status:503});await act(async()=>{await expect(write.queryOriginal()).rejects.toBeTruthy()});api.receipt.mockResolvedValue({status:'not_found'});api[kind].mockRejectedValue({status:400,code:'BUSINESS_ERROR'});await act(async()=>{await expect(write.retry()).rejects.toBeTruthy()});expect(saved()).toHaveLength(1);api.receipt.mockResolvedValue({status:'failed',data:null});await act(async()=>{await write.queryOriginal()});expect(saved()).toHaveLength(0)})
test.each(['CREDIT_LIMIT_EXCEEDED','CREDIT_APPROVAL_INVALID'])('明确授信拒绝%s可重新申请，不留下未知结果锁；未知body不能被新载荷替换',async code=>{await mount();api.reserve.mockRejectedValue({status:409,code});await act(async()=>{await expect(write.run('reserve',body('reserve'))).rejects.toBeTruthy()});expect(saved()).toHaveLength(0);api.reserve.mockRejectedValue({status:503});await act(async()=>{await expect(write.run('reserve',body('reserve'))).rejects.toBeTruthy()});await act(async()=>{await expect(write.run('reserve',body('reserve',5))).rejects.toThrow('待确认')});expect(api.reserve).toHaveBeenCalledTimes(2)})
test('ship GET rawDTO null/空/重复WT/partial漂移不确认',async()=>{await mount();await fail('ship');for(const data of [null,{tasks:[],partial:false,remaining:0},{tasks:[{taskId:1,taskNo:'WT',warehouseName:'仓'},{taskId:1,taskNo:'WT',warehouseName:'仓'}],partial:false,remaining:0},{tasks:[{taskId:1,taskNo:'WT',warehouseName:'仓'}],partial:false,remaining:1}]){api.receipt.mockResolvedValue({...success('ship'),data});await act(async()=>{await expect(write.queryOriginal()).rejects.toThrow('不一致')});expect(saved()).toHaveLength(1)}})
test('成功终态旧pending副本：not_found也只能查询',async()=>{await mount();await fail('reserve');const k=saved()[0],raw=localStorage.getItem(k)!;api.receipt.mockResolvedValue(success('reserve'));await act(async()=>{await write.queryOriginal()});localStorage.setItem(k,raw);await mount();api.receipt.mockResolvedValue({status:'not_found'});await act(async()=>{await write.retry()});expect(api.reserve).toHaveBeenCalledOnce();expect(saved()).toHaveLength(1)})
test('存储/锁能力失败均在发送前拒绝',async()=>{await mount();const set=Storage.prototype.setItem;vi.spyOn(Storage.prototype,'setItem').mockImplementation(function(this:Storage,k,v){if(k.startsWith('flowcube-ordinary-sale-v1:request:'))throw new DOMException('quota','QuotaExceededError');return set.call(this,k,v)});await act(async()=>{await expect(write.run('reserve',body('reserve'))).rejects.toBeTruthy()});expect(api.reserve).not.toHaveBeenCalled();vi.restoreAllMocks();Object.defineProperty(navigator,'locks',{configurable:true,value:undefined});await act(async()=>{await expect(write.run('reserve',body('reserve'))).rejects.toThrow('安全保存')});expect(api.reserve).not.toHaveBeenCalled()})
test('七天后原键仅查询，mounted not_found不POST',async()=>{const now=Date.now();vi.spyOn(Date,'now').mockReturnValue(now);await mount();await fail('reserve');vi.mocked(Date.now).mockReturnValue(now+7*86400000);api.receipt.mockResolvedValue({status:'not_found'});await act(async()=>{await expect(write.retry()).rejects.toThrow('安全重试时限')});expect(api.reserve).toHaveBeenCalledOnce()})
test('换账号/服务器/错SO阻迟到结果，原记录留下',async()=>{await mount();let resolve!:(v:null)=>void;api.reserve.mockImplementation(()=>new Promise(r=>{resolve=r}));let operation!:Promise<unknown>;await act(async()=>{operation=write.run('reserve',body('reserve')).catch(e=>e)});await waitForReact(()=>expect(api.reserve).toHaveBeenCalledOnce());await act(async()=>useAuthStore.getState().login('other-synthetic',null,user(10)));await act(async()=>{resolve(null);await operation});expect(saved()).toHaveLength(1);await act(async()=>{await expect(write.queryOriginal()).rejects.toThrow('账号')});expect(api.receipt).not.toHaveBeenCalled();await act(async()=>root.unmount());root=createRoot(host);useAuthStore.getState().login('synthetic',null,user());await mount();await act(async()=>{setApiClientBaseURL('http://other-synthetic.invalid/api')});await act(async()=>{await expect(write.queryOriginal()).rejects.toThrow('服务器')});expect(api.receipt).not.toHaveBeenCalled();await mount(8);await act(async()=>{await expect(write.run('ship',body('ship'))).rejects.toBeTruthy()});expect(api.ship).not.toHaveBeenCalled()})

test('初次409通用CONFLICT不能宣称未执行，继续保留原身份',async()=>{await mount();api.reserve.mockRejectedValue({status:409,code:'CONFLICT',message:'上次提交结果仍待确认'});await act(async()=>{await expect(write.run('reserve',body('reserve'))).rejects.toBeTruthy()});expect(saved()).toHaveLength(1);expect(write.blocked).toBe(true);expect(write.canRetry).toBe(true)})

test('列表发起占库后已持久确认成功，已打开的详情随之解除冻结', async () => {
  let detail!: ReturnType<typeof useOrdinarySaleOperation>
  function Detail() { detail = useOrdinarySaleOperation(7); return null }
  await act(async () => root.render(<><Probe /><Detail /></>))
  let resolve!: (data: null) => void
  api.reserve.mockImplementation(() => new Promise(r => { resolve = r }))
  let operation!: Promise<unknown>
  await act(async () => {
    operation = write.run('reserve', body('reserve'))
    await vi.waitFor(() => expect(api.reserve).toHaveBeenCalledOnce())
  })
  expect(detail.pending).toMatchObject({ requestKey: originalKey('reserve') })
  await act(async () => { resolve(null); await operation })
  await waitForReact(() => expect(detail.blocked).toBe(false))
  expect(detail.pending).toBeNull()
  expect(api.receipt).not.toHaveBeenCalled()
})

test('另一个页面丢失未终结的请求身份时仍保持冻结', async () => {
  let detail!: ReturnType<typeof useOrdinarySaleOperation>
  function Detail() { detail = useOrdinarySaleOperation(7); return null }
  await act(async () => root.render(<><Probe /><Detail /></>))
  await fail('reserve')
  expect(detail.pending).not.toBeNull()
  const key = saved()[0]
  await act(async () => {
    localStorage.removeItem(key)
    window.dispatchEvent(new StorageEvent('storage', { key }))
  })
  expect(detail.blocked).toBe(true)
  expect(detail.pending).toMatchObject({ requestKey: originalKey('reserve') })
})

test('隐藏仅暂停操作，已读取的原请求与存储错误仍保护离开', async () => {
  await mount()
  await mount(7, false)
  expect(write.blocked).toBe(true)
  expect(write.requiresLeaveProtection).toBe(false)

  await mount()
  await fail('reserve')
  const key = saved()[0]
  expect(write.requiresLeaveProtection).toBe(true)
  await mount(7, false)
  expect(write.requiresLeaveProtection).toBe(true)
  expect(api.receipt).not.toHaveBeenCalled()
  await mount()
  api.receipt.mockResolvedValue(success('reserve'))
  await act(async () => { await write.queryOriginal() })
  expect(write.requiresLeaveProtection).toBe(false)

  localStorage.setItem(key, '损坏的合成请求记录')
  await mount()
  expect(write.storageBlocked).toBe(true)
  await mount(7, false)
  expect(write.requiresLeaveProtection).toBe(true)
  localStorage.removeItem(key)
  await mount()
  expect(write.requiresLeaveProtection).toBe(false)
})

test('隐藏详情仍看见列表为同一订单发起及确认的原操作', async () => {
  let detail!: ReturnType<typeof useOrdinarySaleOperation>
  function Detail() { detail = useOrdinarySaleOperation(7, false); return null }
  await act(async () => root.render(<><Probe /><Detail /></>))
  expect(detail.requiresLeaveProtection).toBe(false)
  await fail('reserve')
  expect(detail.requiresLeaveProtection).toBe(true)
  await act(async () => { await expect(detail.queryOriginal()).rejects.toThrow('当前页面已变化') })
  expect(api.receipt).not.toHaveBeenCalled()

  api.receipt.mockResolvedValue(success('reserve'))
  await act(async () => { await write.queryOriginal() })
  await waitForReact(() => expect(detail.requiresLeaveProtection).toBe(false))
  expect(api.receipt).toHaveBeenCalledOnce()
})

test('首次冻结冲突允许重新核对补占，原结果不明后重试冲突仍保留原键', async () => {
  await mount()
  const conflict = { status: 409, code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' }
  api.reserve.mockRejectedValue(conflict)
  await act(async () => { await expect(write.run('reserve', body('reserve'))).rejects.toMatchObject(conflict) })
  expect(saved()).toHaveLength(0)
  await fail('reserve')
  const original = api.reserve.mock.calls.at(-1)![2]
  expect(original).not.toBe(originalKey('reserve'))
  api.receipt.mockResolvedValue({ status: 'not_found' })
  api.reserve.mockRejectedValue(conflict)
  await act(async () => { await expect(write.retry()).rejects.toMatchObject(conflict) })
  expect(api.reserve.mock.calls.at(-1)![2]).toBe(original)
  expect(saved()).toHaveLength(1)
})

const splitBody = (): OrdinarySaleBody => ({
  items: [{ id: 17, warehouseId: 1, warehouseName: '甲仓', qty: 3 }],
  splits: [{ sourceItemId: 17, warehouseId: 2, warehouseName: '乙仓', qty: 4 }],
})

test('普通占库响应丢失，事件编号回执经原单校验后解除冻结，不重发拆行', async () => {
  await mount()
  api.reserve.mockRejectedValue({ status: 0 })
  await act(async () => { await expect(write.run('reserve', splitBody())).rejects.toBeTruthy() })
  expect(saved()).toHaveLength(1)
  const key = originalKey('reserve')
  api.receipt.mockResolvedValue({ ...success('reserve'), data: { reservationEventId: 81 } })
  await act(async () => { expect((await write.retry()).status).toBe('success') })
  expect(api.receipt.mock.calls[0].slice(0, 2)).toEqual([key, 'sale.reserve:7'])
  expect(api.reserve).toHaveBeenCalledOnce()
  expect(saved()).toHaveLength(0)
  expect(write.blocked).toBe(false)
})

test('占库重试始终沿用原键、原行与分仓量，重试的明确拒绝仍不能证明首笔失败', async () => {
  await mount()
  const original = splitBody()
  api.reserve.mockRejectedValueOnce({ status: 0 }).mockRejectedValueOnce({ status: 409, code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' })
  await act(async () => { await expect(write.run('reserve', original)).rejects.toBeTruthy() })
  original.items![0].qty = 1
  original.splits![0].qty = 2
  api.receipt.mockResolvedValue({ status: 'not_found' })
  await act(async () => { await expect(write.retry()).rejects.toBeTruthy() })
  expect(api.reserve).toHaveBeenCalledTimes(2)
  const [, items, key, , splits] = api.reserve.mock.calls[1]
  expect(key).toBe(originalKey('reserve'))
  expect(items).toEqual(splitBody().items)
  expect(splits).toEqual(splitBody().splits)
  expect(saved()).toHaveLength(1)
  expect(write.blocked).toBe(true)
})

test('首次明确拒绝冻结后改仓允许改回原仓，内容冲突和不确定结果仍冻结', async () => {
  await mount()
  const rejected = { status: 409, code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' }
  api.reserve.mockRejectedValueOnce(rejected).mockRejectedValueOnce({ status: 409, code: 'CHANGE_REQUEST_CONFLICT' })
  await act(async () => { await expect(write.run('reserve', splitBody())).rejects.toBeTruthy() })
  expect(saved()).toHaveLength(0)
  expect(write.blocked).toBe(false)
  await act(async () => { await expect(write.run('reserve', body('reserve'))).rejects.toBeTruthy() })
  expect(api.reserve).toHaveBeenCalledTimes(2)
  expect(api.reserve.mock.calls[1][2]).not.toBe(originalKey('reserve'))
  expect(saved()).toHaveLength(1)
  expect(write.blocked).toBe(true)
})

test('占库回执缺字段、混入批次、错单、错类型、非正整数均不确认，旧空回执可确认', async () => {
  await mount()
  await fail('reserve')
  const ack = { reservationEventId: 81 }
  for (const receipt of [
    ...[{}, { id: 81 }, { ...ack, releaseEventId: 8 }, { ...ack, extra: true },
      ...[0, -1, 1.5, '81', Number.MAX_SAFE_INTEGER + 1].map(reservationEventId => ({ reservationEventId })),
    ].map(data => ({ ...success('reserve'), data })),
    { ...success('reserve', 8), data: ack },
    { ...success('reserve'), resourceType: 'warehouse_task', data: ack },
  ]) {
    api.receipt.mockResolvedValue(receipt)
    await act(async () => { await expect(write.retry()).rejects.toBeTruthy() })
    expect(saved()).toHaveLength(1)
  }
  api.receipt.mockResolvedValue(success('reserve'))
  await act(async () => { expect((await write.queryOriginal()).status).toBe('success') })
  expect(saved()).toHaveLength(0)
  expect(api.reserve).toHaveBeenCalledOnce()
})

test('事件编号仅用于占库查询，不能代替释放回执或第一次 POST 的正常响应', async () => {
  await mount()
  const data = { reservationEventId: 81 }
  api.reserve.mockResolvedValue(data)
  await act(async () => { await expect(write.run('reserve', body('reserve'))).rejects.toBeTruthy() })
  expect(saved()).toHaveLength(1)
  api.receipt.mockResolvedValue(success('reserve'))
  await act(async () => { await write.queryOriginal() })
  await fail('release')
  api.receipt.mockResolvedValue({ ...success('release'), data })
  await act(async () => { await expect(write.queryOriginal()).rejects.toBeTruthy() })
  expect(saved()).toHaveLength(1)
})

test.each(['reserve', 'release'] as const)('首次 %s 明确拒绝旧占用后允许重新核对，未知结果仍按原依据恢复', async kind => {
  await mount()
  const before = { expectedReserveFingerprint: 'c'.repeat(64), expectedReservationEventId: 0 }
  const original = { ...body(kind), ...before }
  const conflict = { status: 409, code: 'SALE_RESERVATION_PREVIEW_CONFLICT' }
  api[kind].mockRejectedValueOnce(conflict).mockRejectedValueOnce({ status: 0 }).mockRejectedValueOnce(conflict)
  await act(async () => { await expect(write.run(kind, original)).rejects.toMatchObject(conflict) })
  expect(saved()).toHaveLength(0)
  await act(async () => { await expect(write.run(kind, original)).rejects.toBeTruthy() })
  expect(saved()).toHaveLength(1)
  expect(localStorage.getItem(saved()[0])).not.toContain(before.expectedReserveFingerprint)
  original.expectedReservationEventId = 12
  original.expectedReserveFingerprint = 'a'.repeat(64)
  api.receipt.mockResolvedValue({ status: 'not_found' })
  await act(async () => { await expect(write.retry()).rejects.toMatchObject(conflict) })
  const [, second, retry] = api[kind].mock.calls
  expect(retry[2]).toEqual(second[2])
  expect(retry[2]).not.toBe(originalKey(kind))
  const position = kind === 'reserve' ? 5 : 4
  expect(second[position]).toEqual(before)
  expect(retry[position]).toEqual(before)
  expect(saved()).toHaveLength(1)
  expect(write.blocked).toBe(true)
})
