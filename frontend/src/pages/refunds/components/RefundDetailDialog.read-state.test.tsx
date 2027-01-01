// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, expect, test, vi } from 'vitest'
import RefundDetailDialog from './RefundDetailDialog'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'

const fixture = vi.hoisted(() => ({ detail: vi.fn(), execute: vi.fn() }))
vi.mock('@/api/refund', async original => ({ ...await original<typeof import('@/api/refund')>(), getRefundDetailApi: fixture.detail, executeRefundApi: fixture.execute }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/components/shared/OrderDetailSections', () => ({ OrderDetailSections: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
const refund = (id: number) => ({ id, refundNo: `RF-${id}`, saleOrderNo: 'SL-1', customerName: '验收客户', amount: 1, status: 2, statusName: '已确认', refundDate: '2026-10-08',
  saleOrderId: 71, paymentRecordId: 91, accountId: 5, accountName: '合成结算账户',
  trace: { confirmationVersion: 'a'.repeat(64), fundState: 'ready', effectiveDate: '2026-10-08', fundConflict: false, outgoing: [], fundTransactions: [] },
})
const button = (text: string) => [...document.querySelectorAll('button')].find(button => button.textContent === text)
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) }) }
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); fixture.detail.mockReset(); fixture.execute.mockReset() })

async function page(run: (cache: QueryClient, render: (id: number, open?: boolean, active?: boolean) => Promise<void>) => Promise<void>) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  async function render(id: number, open = true, active = true) {
    await act(async () => root.render(<QueryClientProvider client={cache}><SectionVisibilityContext.Provider value={active}><RefundDetailDialog open={open} id={id} onClose={() => {}} /></SectionVisibilityContext.Provider></QueryClientProvider>)); await flush()
  }
  try { await run(cache, render) }
  finally { await act(async () => root.unmount()); cache.clear(); host.remove() }
}

test('详情首次失败能重试恢复，失败时无资金写动作', async () => {
  fixture.detail.mockRejectedValue(new Error('详情失败夹具'))
  await page(async (_, render) => {
    await render(7)
    expect(document.body.textContent).toContain('详情失败夹具')
    expect(button('执行退款')).toBeUndefined()
    expect(button('取消退款单')).toBeUndefined()
    expect(button('重试')).toBeTruthy()
    fixture.detail.mockResolvedValue(refund(7))
    await act(async () => button('重试')!.click()); await flush()
    expect(document.body.textContent).toContain('RF-7')
    expect(button('执行退款')).toBeTruthy()
  })
})

test.each(['error', 'fetching', 'switched', 'switched-back', 'recovered', 'hidden', 'section-hidden'])('已打开确认在 %s 后不能按旧详情执行退款', async scenario => {
  fixture.detail.mockImplementation(async (id: number) => refund(id))
  await page(async (cache, render) => {
    await render(7)
    await act(async () => button('执行退款')!.click())
    expect(button('确认执行退款')).toBeTruthy()
    if (scenario === 'hidden') await render(7, false)
    else if (scenario === 'section-hidden') await render(7, true, false)
    else if (scenario.startsWith('switched')) {
      await render(8)
      if (scenario === 'switched-back') await render(7)
    }
    else {
      fixture.detail.mockImplementation(() => scenario === 'fetching' ? new Promise(() => {}) : Promise.reject(new Error('刷新失败夹具')))
      await act(async () => { void cache.refetchQueries({ queryKey: ['refund-orders', 7] }) }); await flush()
      expect(button('执行退款')).toBeUndefined()
      if (scenario === 'recovered') {
        fixture.detail.mockResolvedValue(refund(7))
        await act(async () => { await cache.refetchQueries({ queryKey: ['refund-orders', 7] }) }); await flush()
        expect(button('执行退款')).toBeTruthy()
      }
    }
    expect(button('确认执行退款')).toBeUndefined()
    expect(fixture.execute).not.toHaveBeenCalled()
  })
})

const ready = refund(7)
const issued = { id: 80, businessDate: '2026-10-07', postingDate: '2026-10-07', backfillId: null }
test.each([
  ['缺少核对数据', { trace: undefined }, false],
  ['缺少版本', { trace: { ...ready.trace, confirmationVersion: '' } }, false],
  ['缺少原账款', { paymentRecordId: null, trace: { ...ready.trace, fundState: 'source_missing' } }, true],
  ['账户停用', { trace: { ...ready.trace, fundState: 'account_unavailable' } }, true],
  ['出账不符', { trace: { ...ready.trace, fundState: 'fund_conflict', fundConflict: true } }, false],
  ['返回了出账但提示就绪', { trace: { ...ready.trace, outgoing: [1] } }, false],
  ['实际日期与指定日不符', { trace: { ...ready.trace, effectiveDate: '2026-09-07' } }, false],
  ['非整分', { amount: 479.004, trace: { ...ready.trace, fundState: 'invalid_amount' } }, true],
  ['金额与核对状态冲突', { amount: 479.004 }, false],
  ['原账款标识异常', { paymentRecordId: 0 }, false],
] as const)('%s 时不提供执行，取消仅适用于确认无流水的可取消单据', async (scenario, diff, cancellable) => {
  fixture.detail.mockResolvedValue({ ...ready, ...diff })
  await page(async (_, render) => {
    await render(7)
    expect(button('执行退款')).toBeUndefined()
    expect(!!button('取消退款单')).toBe(cancellable)
    expect(button('刷新核对')).toBeTruthy()
    if (scenario === '非整分') expect(document.body.textContent).toContain('479.004')
    expect(fixture.execute).not.toHaveBeenCalled()
  })
})

test('未指定日期时显示服务给出的出账日，确认时明确账户、客户与金额', async () => {
  fixture.detail.mockResolvedValue({ ...ready, refundDate: null })
  await page(async (_, render) => {
    await render(7)
    expect(document.body.textContent).toContain('2026-10-08')
    await act(async () => button('执行退款')!.click())
    const warning = document.querySelector('[role=alert]')?.textContent
    for (const detail of ['合成结算账户', '验收客户', '¥1.00', '不可撤销']) expect(warning).toContain(detail)
  })
})

test('未指定退款日的已完成单显示实际出账业务日，不能取今天', async () => {
  fixture.detail.mockResolvedValue({ ...ready, refundDate: null, status: 3, statusName: '已完成',
    trace: { ...ready.trace, fundState: 'issued', confirmationVersion: undefined, outgoing: [1], fundTransactions: [issued] } })
  await page(async (_, render) => {
    await render(7)
    expect(document.body.textContent).toContain('2026-10-07')
    expect(document.body.textContent).not.toContain('2026-10-08')
    expect(button('执行退款')).toBeUndefined()
    expect(button('取消退款单')).toBeUndefined()
  })
})

test.each([true, false])('草稿有无已出账冲突 %s 决定能否确认和取消', async conflict => {
  fixture.detail.mockResolvedValue({ ...ready, status: 1, statusName: '草稿',
    trace: { ...ready.trace, fundState: conflict ? 'fund_conflict' : 'idle', fundConflict: conflict, confirmationVersion: undefined } })
  await page(async (_, render) => {
    await render(7)
    expect(!!button('确认退款')).toBe(!conflict)
    expect(!!button('取消退款单')).toBe(!conflict)
  })
})
