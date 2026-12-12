// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import CheckDetailDialog from './CheckDetailDialog'
import type { StockCheck } from '@/types/stockcheck'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const f = vi.hoisted(() => ({
  error: new Error('另有 5 件正被拣货任务占用'),
  remove: vi.fn(async () => { throw f.error }),
  cancel: vi.fn(async () => { throw f.error }),
  toastError: vi.fn(),
  closed: vi.fn(),
  readError: null as unknown,
  refetch: vi.fn(),
  check: undefined as StockCheck | undefined,
}))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/hooks/useStockCheck', () => ({
  useCheckDetail: () => ({ data: f.check, isLoading: false, error: f.readError, refetch: f.refetch }),
  useConfirmCheckDraft: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRemoveCheckDraftItem: () => ({ mutateAsync: f.remove, isPending: false }),
  useCancelCheckDraft: () => ({ mutateAsync: f.cancel, isPending: false }),
}))
vi.mock('@/hooks/useProductQtyPolicies', () => ({ useProductQtyPolicies: () => () => false }))
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@/components/shared/ConfirmDialog', () => ({ ConfirmDialog: ({ open, title, onConfirm }: { open: boolean; title: string; onConfirm: () => void }) => open ? <button onClick={onConfirm}>{title}</button> : null }))
vi.mock('@/lib/toast', () => ({ toast: { error: f.toastError, success: vi.fn(), warning: vi.fn() } }))

const hosts: HTMLDivElement[] = []
beforeEach(() => {
  f.readError = null
  f.check = { id: 1, checkNo: 'CK001', warehouseId: 1, checkType: 1, scopeType: null, scopeValue: null, status: 1, statusName: '盘点中', warehouseName: '测试仓', operatorId: 1, operatorName: '测试员', createdAt: '2026-10-15', items: [{ id: 11, productId: 1, productCode: 'P001', productName: '测试品', bookQty: 5, actualQty: 3, diffQty: -2, unit: '个', scanDriven: false }] }
})
afterEach(() => { hosts.splice(0).forEach(h => h.remove()); vi.clearAllMocks() })

async function mount() {
  const host = document.createElement('div'); document.body.append(host); hosts.push(host)
  const root = createRoot(host)
  const draw = async (checkId: number | null = 1) => { await act(async () => root.render(<CheckDetailDialog open={checkId !== null} onClose={f.closed} checkId={checkId} />)) }
  await draw()
  const click = async (name: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!
    expect(button, name).toBeTruthy()
    await act(async () => button.click())
  }
  return { host, root, click, draw }
}

it('草稿移除和取消失败显示业务原因，不关闭任务', async () => {
  f.check = { ...f.check!, status: 0, statusName: '草稿' }
  const { root, click } = await mount()
  try {
    await click('移除')
    expect(f.toastError).toHaveBeenCalledWith(f.error.message)
    f.toastError.mockClear()
    await click('取消草稿')
    await click('取消盘点草稿')
    expect(f.toastError).toHaveBeenCalledWith(f.error.message)
    expect(f.closed).not.toHaveBeenCalled()
  } finally { await act(async () => root.unmount()) }
})

it('未知技术错误显示可理解的恢复提示', async () => {
  const previous = f.error
  f.error = new Error('Network Error')
  try {
    f.check = { ...f.check!, status: 0, statusName: '草稿' }
    const { root, click } = await mount()
    await click('移除')
    expect(f.toastError).toHaveBeenCalledWith('操作失败，请检查网络后重试')
    await act(async () => root.unmount())
  } finally {
    f.error = previous
  }
})

it.each([403, 404, 503])('首次详情GET失败%s提供重试，不显示空白成功或写入口', async status => {
  f.check = undefined
  f.readError = { status, response: { status, data: { message: '受控读取失败' } } }
  const { host, root, click } = await mount()
  try {
    expect(host.textContent).toMatch(/读取失败|无权|不存在/)
    expect(host.textContent).not.toContain('保存实盘数')
    await click('重试')
    expect(f.refetch).toHaveBeenCalledTimes(1)
    expect(f.remove).not.toHaveBeenCalled()
  } finally { await act(async () => root.unmount()) }
})

it.each([1, 4, 5] as const)('已下发的盘点单（状态 %s）即使有全部权限也只能查看', async status => {
  f.check = { ...f.check!, status, statusName: '已下发' }
  const { host, root } = await mount()
  try {
    expect(host.textContent).toContain('测试品')
    expect(host.textContent).not.toMatch(/确认盘点结果|驳回重盘|取消盘点|确认下发|刷新账面|提交盘点|移除|ERP 已确认/)
    expect(host.querySelector('input')).toBeNull()
  } finally { await act(async () => root.unmount()) }
})
