// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { releasePrintJobsApi, type ReleasePrintJobsResult } from '@/api/print-jobs'
import { triggerPrintPoll } from '@/lib/printQueue'
import { useAuthStore } from '@/store/authStore'
import { PERMISSIONS } from '@/lib/permission-codes'
import PdaManualPrintButton from './PdaManualPrintButton'

vi.mock('@/api/print-jobs', () => ({ releasePrintJobsApi: vi.fn() }))
vi.mock('@/lib/printQueue', () => ({ triggerPrintPoll: vi.fn() }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const release = vi.mocked(releasePrintJobsApi)
const onPrinted = vi.fn()
const host = document.createElement('div')
let root: Root
const button = () => host.querySelector('button')!
const render = (jobIds: number[]) => act(() => {
  root.render(<PdaManualPrintButton jobIds={jobIds} onPrinted={onPrinted} />)
})
const result = (releasedIds: number[]): ReleasePrintJobsResult => ({
  releasedIds, alreadyQueuedIds: [], failedIds: [], voidedIds: [], noPrinterCount: 0, renderFailedCount: 0,
})
function delayed() {
  let resolve!: (res: ReleasePrintJobsResult) => void
  let reject!: (e: Error) => void
  release.mockReturnValueOnce(new Promise((accept, refuse) => { resolve = accept; reject = refuse }))
  return { resolve, reject }
}
beforeEach(() => {
  vi.resetAllMocks()
  useAuthStore.getState().login('fixture', null, { id: 6, roleId: 5, permissions: [PERMISSIONS.PRINT_JOB_REPRINT] } as never)
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAuthStore.getState().logout()
})

test('只读账号不显示放行按钮，原账号退出后不能接着放行下一批', async () => {
  const pending = delayed()
  render(Array.from({ length: 101 }, (_, i) => i + 1))
  act(() => host.querySelector('button')!.click())
  expect(release).toHaveBeenCalledTimes(1)
  act(() => { useAuthStore.getState().login('fixture', null, { id: 7, roleId: 5, permissions: [PERMISSIONS.WAREHOUSE_TASK_VIEW] } as never) })
  expect(host.querySelector('button')).toBeNull()
  await act(async () => { pending.resolve(result(Array.from({ length: 100 }, (_, i) => i + 1))) })
  expect(release).toHaveBeenCalledTimes(1)
  expect(onPrinted).not.toHaveBeenCalled()
})

test.each(['成功', '失败'])('旧任务晚到的%s不覆盖新增标签，也不刷新新页面', async outcome => {
  const old = delayed()
  render([10])
  act(() => button().click())
  render([10, 11])
  await act(async () => {
    if (outcome === '成功') old.resolve(result([10]))
    else old.reject(Error('旧任务网络故障'))
  })
  expect(onPrinted).not.toHaveBeenCalled()
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(button().disabled).toBe(false)
  expect(button().textContent).toBe('打印标签（2 张）')
  release.mockResolvedValueOnce({ ...result([11]), alreadyQueuedIds: [10] })
  await act(async () => button().click())
  expect(release.mock.calls.map(([ids]) => ids)).toEqual([[10], [10, 11]])
  expect(host.textContent).toContain('已提交 1 张标签打印')
  expect(host.textContent).toContain('1 张已处理，未重复提交')
  expect(onPrinted).toHaveBeenCalledOnce()
})

test('同一组任务乱序或重复不重置已提交状态', async () => {
  release.mockResolvedValueOnce(result([1, 2]))
  render([1, 2, 2])
  await act(async () => button().click())
  render([2, 1, 0])
  expect(button().disabled).toBe(true)
  expect(button().textContent).toBe('已处理（2 张）')
  expect(release).toHaveBeenCalledOnce()
})

test('离开原作业后不再用当前会话提交后续分片，回到原列表也不能接受旧回执', async () => {
  const old = delayed()
  const many = Array.from({ length: 101 }, (_, i) => i + 1)
  render(many)
  act(() => button().click())
  render([])
  render(many)
  await act(async () => old.resolve(result(many.slice(0, 100))))
  expect(release).toHaveBeenCalledOnce()
  expect(onPrinted).not.toHaveBeenCalled()
  expect(button().disabled).toBe(false)
})

test('同一次连续放行跨过 100 张时仍沿用第一批的打印点', async () => {
  const many = Array.from({ length: 101 }, (_, i) => i + 1)
  release.mockResolvedValueOnce(result(many.slice(0, 100))).mockResolvedValueOnce(result([101]))
  render(many)
  await act(async () => button().click())
  expect(release.mock.calls[1]).toEqual([[101], 1])
  expect(button().textContent).toBe('已处理（101 张）')
  expect(triggerPrintPoll).toHaveBeenCalledOnce()
})

test('旧服务仅返回部分结果时不能整批报成功，后续任务改用新编号仍按实际回报计算', async () => {
  release.mockResolvedValueOnce(result([1]))
  render([1, 2])
  await act(async () => button().click())
  expect(host.querySelector('[role=alert]')?.textContent).toContain('核对打印记录')
  expect(host.textContent).not.toContain('已处理（2 张）')
  expect(onPrinted).not.toHaveBeenCalled()
  release.mockResolvedValueOnce({ ...result([12]), alreadyQueuedIds: [1] })
  await act(async () => button().click())
  expect(button().textContent).toBe('已处理（2 张）')
})

test('有任务已失效或未放行时保留原列表，不触发清空整批的完成回调', async () => {
  release.mockResolvedValueOnce({ ...result([1]), failedIds: [2], voidedIds: [3] })
  render([1, 2, 3])
  await act(async () => button().click())
  expect(host.querySelector('[role=alert]')?.textContent).toContain('1 张标签已失效')
  expect(onPrinted).not.toHaveBeenCalled()
  expect(triggerPrintPoll).toHaveBeenCalledOnce()
})
