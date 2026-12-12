// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { getByRole } from '@testing-library/dom'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { BarcodePrintCategory, BarcodePrintRecord } from '@/types/print-jobs'
import { getBarcodePrintRecordsApi, releasePrintJobsApi, reprintBarcodeRecordApi } from '@/api/print-jobs'
import BarcodePrintQueryPage from './index'
import { createHash, webcrypto } from 'node:crypto'
import { toast } from '@/lib/toast'
import * as statusApi from '@/api/operation-requests'
import { submitReprintIntent } from '@/lib/printReprintIntent'
import { useAuthStore } from '@/store/authStore'
const controls = vi.hoisted(() => ({ active: true, permissions: new Set<string>(), addTab: vi.fn() }))
vi.mock('@/api/print-jobs', () => ({ getBarcodePrintRecordsApi: vi.fn(), releasePrintJobsApi: vi.fn(), reprintBarcodeRecordApi: vi.fn() }))
vi.mock('@/hooks/useActiveWorkspaceTab', () => ({ useActiveWorkspaceTab: () => controls.active }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: (code: string) => controls.permissions.has(code) }) }))
vi.mock('@/store/workspaceStore', () => ({ useWorkspaceStore: (select: (s: { addTab: typeof controls.addTab }) => unknown) => select({ addTab: controls.addTab }) }))
vi.mock('@/components/shared/DataTable', () => ({ default: ({ columns, data }: { columns: { key: string; render?: (v: unknown, r: BarcodePrintRecord) => React.ReactNode }[]; data: BarcodePrintRecord[] }) => <div>{data.map(r => <div key={r.recordId}>{columns.map(c => <div key={c.key}>{c.render?.(undefined, r)}</div>)}</div>)}</div> }))
vi.mock('@/components/shared/TableActionsMenu', () => ({ default: ({ primaryLabel, primaryDisabled, onPrimaryClick, items }: { primaryLabel: string; primaryDisabled: boolean; onPrimaryClick: () => void; items: { label: string; onClick: () => void }[] }) => <><button disabled={primaryDisabled} onClick={onPrimaryClick}>{primaryLabel}</button>{items.map(i => <button key={i.label} onClick={i.onClick}>{i.label}</button>)}</> }))
let host: HTMLDivElement, root: Root, qc: QueryClient
function record(category: BarcodePrintCategory, changes: Partial<BarcodePrintRecord> = {}) { return { category, recordId: 119, barcode: 'LABEL-119', inboundTaskId: 12, waveId: 11, waveNo: 'WAVE-11', canReprint: true, ...(category === 'outbound' ? { packageStatus: 2 } : {}), latestJob: { statusKey: 'success', printStateLabel: '已打印' }, ...changes } as BarcodePrintRecord }
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); vi.clearAllMocks(); onlineManager.setOnline(true); controls.active = true; controls.permissions = new Set([PERMISSIONS.PRINT_JOB_REPRINT, PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.PICKING_WAVE_VIEW]); host = document.createElement('div'); document.body.append(host); root = createRoot(host); qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300000 } } }); vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [], pagination: { total: 0 } } as never) })
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove(); onlineManager.setOnline(true) })
async function settle() { await act(async () => { await new Promise(r => setTimeout(r, 10)) }) }
async function render(category: BarcodePrintCategory, keyword = '') { await act(async () => root.render(<MemoryRouter initialEntries={['/settings/barcode-print-query?category=inbound&inboundTaskId=99']}><QueryClientProvider client={qc}><TabPathContext.Provider value={`/settings/barcode-print-query?category=${category}&keyword=${keyword}`}><BarcodePrintQueryPage /></TabPathContext.Provider></QueryClientProvider></MemoryRouter>)); await settle() }
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)
test.each(['inbound', 'outbound', 'logistics'] as const)('%s五分钟缓存重开/失败/重试后才恢复操作，筛选保持', async category => {
  qc.setQueryData(['barcode-print-records', category, false, '', '__all__', undefined, undefined], { list: [record(category)], pagination: { total: 1 } }); let finish!: (v: Awaited<ReturnType<typeof getBarcodePrintRecordsApi>>) => void
  vi.mocked(getBarcodePrintRecordsApi).mockImplementation(() => new Promise(resolve => { finish = resolve })); await render(category)
  expect(button('重新打印')?.disabled).toBe(true); expect(button('打开收货详情')).toBeUndefined(); expect(button('打开批次详情')).toBeUndefined()
  await act(async () => finish({ list: [record(category)], pagination: { total: 1 } } as never)); await settle(); expect(button('重新打印')?.disabled).toBe(false)
  vi.mocked(getBarcodePrintRecordsApi).mockRejectedValue(new Error('失败样例')); await act(async () => { await qc.invalidateQueries({ queryKey: ['barcode-print-records'] }) }); await settle()
  expect(host.textContent).toContain('打印记录读取失败'); expect(button('重新打印')?.disabled).toBe(true); expect(button('打开收货详情')).toBeUndefined(); expect(button('打开批次详情')).toBeUndefined(); expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record(category)], pagination: { total: 1 } } as never); await act(async () => button('重新读取打印记录')!.click()); await settle(); expect(button('重新打印')?.disabled).toBe(false); expect(getBarcodePrintRecordsApi).toHaveBeenLastCalledWith(expect.objectContaining({ category, keyword: '' }))
})
test('物流记录离线暂停和隐藏标签不补打，恢复激活会重读', async () => {
  qc.setQueryData(['barcode-print-records', 'logistics', false, '', '__all__', undefined, undefined], { list: [record('logistics')], pagination: { total: 1 } }); onlineManager.setOnline(false); await render('logistics'); expect(button('重新打印')?.disabled).toBe(true)
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('logistics')], pagination: { total: 1 } } as never); await act(async () => onlineManager.setOnline(true)); await settle(); expect(button('重新打印')?.disabled).toBe(false)
  controls.active = false; await render('logistics'); expect(button('重新打印')?.disabled).toBe(true); controls.active = true; await render('logistics'); expect(getBarcodePrintRecordsApi).toHaveBeenCalledTimes(2)
})
test('来源按钮按目标权限与安全ID，补打按真实route权限', async () => {
  controls.permissions.clear(); vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('inbound')], pagination: { total: 1 } } as never); await render('inbound'); expect(button('重新打印')?.disabled).toBe(true); expect(button('打开收货详情')).toBeUndefined()
  controls.permissions.add(PERMISSIONS.INBOUND_ORDER_VIEW); controls.permissions.add(PERMISSIONS.PRINT_JOB_REPRINT); qc.setQueryData(['barcode-print-records', 'inbound', false, '', '__all__', undefined, undefined], { list: [record('inbound', { inboundTaskId: 1.5 })], pagination: { total: 1 } }); await settle(); expect(button('打开收货详情')).toBeUndefined()
  qc.setQueryData(['barcode-print-records', 'inbound', false, '', '__all__', undefined, undefined], { list: [record('inbound')], pagination: { total: 1 } }); await settle(); await act(async () => button('打开收货详情')!.click()); expect(controls.addTab).toHaveBeenCalledWith(expect.objectContaining({ path: '/inbound-tasks/12?focus=print-batches' }))
})
test('有筛选的物流读取失败后手动重读保留关键字，不自动补打', async () => {
  vi.mocked(getBarcodePrintRecordsApi).mockRejectedValue(new Error('筛选读取失败')); await render('logistics', 'REF-119'); expect(host.textContent).toContain('关键字：REF-119')
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('logistics')], pagination: { total: 1 } } as never); await act(async () => button('重新读取打印记录')!.click()); await settle()
  expect(getBarcodePrintRecordsApi).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: 'REF-119', category: 'logistics' })); expect(host.textContent).toContain('关键字：REF-119'); expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
})
test('既有工作台入口使用别名规范化后的工作区标题', async () => {
  controls.permissions.add(PERMISSIONS.REPORT_VIEW); vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('logistics')], pagination: { total: 1 } } as never); await render('logistics')
  await act(async () => button('打开异常工作台')!.click()); expect(controls.addTab).toHaveBeenLastCalledWith({ key: '/reports/role-workbench', path: '/reports/role-workbench', title: '待办中心' })
})
test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('非法批次ID %s不生成来源导航', async waveId => {
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('outbound', { waveId })], pagination: { total: 1 } } as never); await render('outbound'); expect(button('打开批次详情')).toBeUndefined(); expect(button('返回批次详情')).toBeUndefined()
})
test.each([['success', '客户端已回报成功，请现场核对标签纸张'], ['queued', '打印结果尚待确认'], ['printing', '打印结果尚待确认'], ['failed', '先核对工作站、打印机和纸张'], ['timeout', '先核对工作站、打印机和纸张'], ['unassigned', '绑定打印机后到打印记录补打']] as const)('最近任务%s在打印记录中提供操作提示', async (statusKey, text) => {
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('logistics', { latestJob: { id: 31, statusKey, printStateLabel: statusKey } as never })], pagination: { total: 1 } } as never)
  await render('logistics')
  await act(async () => getByRole(host, 'button', { name: '查看打印记录 LABEL-119' }).click())
  expect(getByRole(document.body, 'dialog', { name: '打印记录' }).textContent).toContain(text)
  expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
})

test('查询弹窗未应用的草稿不被后台读取重置，也不提前改变已应用筛选', async () => {
  await render('inbound', '已应用'); await act(async () => button('查询')!.click()); await settle()
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
  expect(input.value).toBe('已应用')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '未应用草稿')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(input.value).toBe('未应用草稿')
  let finish!: (v: Awaited<ReturnType<typeof getBarcodePrintRecordsApi>>) => void
  vi.mocked(getBarcodePrintRecordsApi).mockImplementation(() => new Promise(resolve => { finish = resolve }))
  let reading!: Promise<void>
  await act(async () => { reading = qc.invalidateQueries({ queryKey: ['barcode-print-records'] }) })
  await settle()
  expect(input.value).toBe('未应用草稿')
  expect(getBarcodePrintRecordsApi).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: '已应用' }))
  await act(async () => finish({ list: [], pagination: { total: 0 } } as never)); await reading; await settle()
  expect(input.value).toBe('未应用草稿')
})


test('出库标签从已封箱切换到旧服务或开箱后，不能按旧缓存发起补打', async () => {
  for (const packageStatus of [2, undefined, 1, 3]) {
    vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({
      list: [record('outbound', { packageStatus })], pagination: { total: 1 },
    } as never)
    if (packageStatus === 2) await render('outbound')
    else {
      await act(async () => { await qc.invalidateQueries({ queryKey: ['barcode-print-records'] }) })
      await settle()
    }
    expect(button('重新打印')?.disabled).toBe(packageStatus !== 2)
  }
  expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
})

test.each(['无回执', '已排队', '未入队', '生成失败'])('重封后核对原补打只查原请求，不创建新任务，真实回执=%s', async result => {
  vi.stubGlobal('crypto', webcrypto)
  const success = vi.spyOn(toast, 'success').mockImplementation(() => {})
  const warning = vi.spyOn(toast, 'warning').mockImplementation(() => {})
  const error = vi.spyOn(toast, 'error').mockImplementation(() => {})
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks')
  const payload = { category: 'outbound', recordId: 119 }
  const lookup = vi.spyOn(statusApi, 'getOperationRequestStatusApi').mockResolvedValue(result === '无回执'
    ? { status: 'not_found' } as never
    : { status: 'success', resourceId: 119, data: {
        version: 1, action: 'print.barcodeReprint.119',
        fingerprint: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
        result: { ...payload, requestId: 18, queued: result === '已排队', renderFailed: result === '生成失败' },
      } } as never)
  const old = useAuthStore.getState()
  try {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_key: string, fn: () => unknown) => fn() } })
    useAuthStore.setState({ user: { id: 18 } as never, token: 'synthetic' })
    await expect(submitReprintIntent('barcode:outbound:119', payload,
      async () => { throw Error('断线') })).rejects.toThrow('断线')
    vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({ list: [record('outbound', { packageStatus: 2 })], pagination: { total: 1 } } as never)
    await render('outbound')
    await act(async () => button('核对原补打')!.click())
    await settle()
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
    expect(button('明确另补一份')).toBeDefined()
    if (result === '无回执') expect(error.mock.calls[0]?.[0]).toContain('结果未知')
    else if (result === '已排队') expect(success.mock.calls[0]?.[0]).toContain('已查到原补打记录')
    else expect(warning.mock.calls[0]?.[0]).toContain(result === '生成失败' ? '生成失败' : '未进入打印队列')
    expect(success.mock.calls.length + warning.mock.calls.length + error.mock.calls.length).toBe(1)
    if (result === '已排队') {
      // 查回原回执后，箱子可能又被打开、作废，或由旧服务返回。只能查原请求，不得再下发。
      for (const packageStatus of [1, 3, undefined] as const) {
        vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({
          list: [record('outbound', { packageStatus, canReprint: packageStatus == null })], pagination: { total: 1 },
        } as never)
        await act(async () => { await qc.invalidateQueries({ queryKey: ['barcode-print-records'] }) })
        await settle()
        expect(button('明确另补一份')).toBeUndefined()
        expect(button('核对原补打')?.disabled).toBe(false)
        lookup.mockClear()
        await act(async () => button('核对原补打')!.click())
        await settle()
        expect(lookup).toHaveBeenCalledTimes(1)
        expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
      }
    }
  } finally {
    lookup.mockRestore()
    success.mockRestore()
    warning.mockRestore()
    error.mockRestore()
    vi.unstubAllGlobals()
    if (locks) Object.defineProperty(navigator, 'locks', locks)
    else Reflect.deleteProperty(navigator, 'locks')
    for (const k of Object.keys(localStorage)) if (k.startsWith('flowcube:reprint:v2:') && k.endsWith(':18:barcode:outbound:119')) localStorage.removeItem(k)
    useAuthStore.setState(old)
  }
})

test.each(['已由另一台电脑完成', '原箱已重新封箱', '仍在待打印'])('出库立即打印按画面上的任务放行，%s 时不补打', async scenario => {
  const latestJob = { id: 33, statusKey: 'awaiting_print', printStateLabel: '待打印' } as const
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({
    list: [record('outbound', { packageStatus: 2, latestJob: latestJob as never })], pagination: { total: 1 },
  } as never)
  vi.mocked(releasePrintJobsApi).mockResolvedValue({
    releasedIds: scenario === '仍在待打印' ? [33] : [],
    alreadyQueuedIds: scenario === '已由另一台电脑完成' ? [33] : [],
    voidedIds: scenario === '原箱已重新封箱' ? [33] : [],
    failedIds: [], noPrinterCount: 0, renderFailedCount: 0,
  })
  const success = vi.spyOn(toast, 'success').mockImplementation(() => {})
  const warning = vi.spyOn(toast, 'warning').mockImplementation(() => {})
  try {
    await render('outbound')
    await act(async () => button('立即打印')!.click())
    await settle()
    expect(releasePrintJobsApi).toHaveBeenCalledTimes(1)
    expect(vi.mocked(releasePrintJobsApi).mock.calls[0][0]).toEqual([33])
    expect(reprintBarcodeRecordApi).not.toHaveBeenCalled()
    if (scenario === '仍在待打印') expect(success.mock.calls[0]?.[0]).toContain('已加入打印队列')
    else {
      expect(success).not.toHaveBeenCalled()
      expect(warning.mock.calls[0]?.[0]).toContain(scenario === '原箱已重新封箱' ? '已失效' : '未重复提交')
    }
  } finally {
    success.mockRestore()
    warning.mockRestore()
  }
})

test.each(['failed', 'unassigned'] as const)('旧箱贴详情保留 %s 事实，不提示补打已失效标签', async statusKey => {
  vi.mocked(getBarcodePrintRecordsApi).mockResolvedValue({
    list: [record('outbound', {
      packageStatus: 1, canReprint: false,
      latestJob: { id: 32, statusKey, refType: 'package', printStateLabel: '历史结果' } as never,
    })], pagination: { total: 1 },
  } as never)
  await render('outbound')
  await act(async () => getByRole(host, 'button', { name: '查看打印记录 LABEL-119' }).click())
  const dialog = getByRole(document.body, 'dialog')
  expect(dialog.textContent).toContain(statusKey === 'failed' ? '打印失败' : '未配置打印机')
  expect(dialog.textContent).not.toMatch(/可尝试补打|到打印记录补打/)
})
