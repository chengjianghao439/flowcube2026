// @vitest-environment jsdom
//
// PDA 收货订单列表：卡片按钮与跳转目标只看任务状态（1/2 收货、3 待上架），
// 不看「有没有容器在等上架」——每收一箱就会有待上架容器，多商品单收到一半时
// 若按后者判断，卡片会变成「扫码上架」，剩下没收完的商品连入口都没有
// （2026-09-15 生产 IN20260914001）。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import Page from './inbound'
import { useAuthStore } from '@/store/authStore'
import type { User } from '@/types'

const api = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('@/api/inbound-tasks', () => ({
  getInboundTasksApi: api.list,
}))

const TASK = {
  id: 7,
  taskNo: 'IN20260914001',
  status: 2,
  statusName: '收货中',
  submittedAt: '2026-09-14T16:12:00',
  warehouseId: 1,
  warehouseName: '主仓',
  supplierName: '某供应商',
  purchaseOrderNo: 'PC20260914001',
  receiptStatus: { key: 'receiving', label: '收货中' },
  printStatus: { key: 'queued', label: '待派发' },
  putawayStatus: { key: 'waiting', label: '待上架' },
  putawaySummary: { waitingContainers: 1, storedContainers: 0 },
  orderedQty: 12,
  receivedQty: 12,
  items: [{ id: 7, orderedQty: 12, receivedQty: 12 }],
}

let host: HTMLDivElement
let root: Root | null = null

async function mountPage(task: Record<string, unknown> | null = TASK) {
  if (task) api.list.mockResolvedValue({ list: [task], pagination: { page: 1, pageSize: 500, total: 1 } })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/pda/inbound']}>
          <Routes>
            <Route path="/pda/inbound" element={<Page />} />
            <Route path="/pda/receive/:id" element={<div>收货录入页</div>} />
            <Route path="/pda/putaway/:id" element={<div>上架扫码页</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

test('收货列表读取失败时提供重试，不显示暂无任务', async () => {
  api.list.mockRejectedValue(new Error('网络错误'))
  await mountPage(null)
  expect(host.textContent).toContain('加载失败')
  expect(host.textContent).toContain('重试')
  expect(host.textContent).not.toContain('暂无收货任务')
})

function buttonByText(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!found) throw new Error(`未找到按钮：${text}`)
  return found as HTMLButtonElement
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  api.list.mockReset()
  root = null
})

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
  useAuthStore.setState({ user: null })
})

test.each([
  [[], '查看收货进度', '查看上架进度'],
  [['inbound.receive.execute'], '继续收货', '查看上架进度'],
  [['inbound.putaway.execute'], '查看收货进度', '扫码上架'],
] as const)('收货与上架的动作文案分别按执行权限判定 %j', async (permissions, receive, putaway) => {
  useAuthStore.setState({ user: {
    id: 2, roleId: 9, permissions: ['pda.warehouse.execute', 'inbound.order.view', ...permissions],
  } as User })
  await mountPage()
  expect(buttonByText(receive)).toBeTruthy()
  expect(buttonByText(putaway)).toBeTruthy()
  await act(async () => { buttonByText(putaway).click() })
  expect(host.textContent).toContain('上架扫码页')
})

test('收到一半（有待上架容器但任务仍是收货中）仍给「继续收货」与上架双入口', async () => {
  await mountPage()

  expect(buttonByText('继续收货'), '不应被判定成已进入上架阶段').toBeTruthy()
  expect(buttonByText('扫码上架')).toBeTruthy()
  expect(buttonByText('扫码上架').classList.contains('min-h-11')).toBe(true)

  await act(async () => { buttonByText('继续收货').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(host.textContent, '应进收货录入页而不是上架页').toContain('收货录入页')
})

test('全部收满（任务已推进到待上架）才把入口换成「扫码上架」', async () => {
  await mountPage({
    ...TASK,
    status: 3,
    statusName: '待上架',
    receiptStatus: { key: 'printed_waiting_putaway', label: '待上架' },
  })

  expect(buttonByText('扫码上架')).toBeTruthy()
  expect(host.textContent).not.toContain('开始收货')

  await act(async () => { buttonByText('扫码上架').click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(host.textContent, '应进上架扫码页').toContain('上架扫码页')
})

test('收货中可独立进上架页，原收货入口保留', async () => {
  await mountPage()
  expect(buttonByText('继续收货')).toBeTruthy()
  await act(async () => { buttonByText('扫码上架').click() })
  expect(host.textContent).toContain('上架扫码页')
})

test('收货列表使用 submittedOnly 服务端分页，可翻页加载全部 201 张已下发单', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    ...TASK,
    id: 1000 + i,
    taskNo: `IN-PAGE1-${i + 1}`,
  }))
  const page2 = [{ ...TASK, id: 2001, taskNo: 'IN-PAGE2-201' }]
  api.list
    .mockResolvedValueOnce({ list: page1, pagination: { page: 1, pageSize: 100, total: 101 } })
    .mockResolvedValueOnce({ list: page2, pagination: { page: 2, pageSize: 100, total: 101 } })
  await mountPage(null)

  expect(api.list).toHaveBeenCalledWith(
    { page: 1, pageSize: 100, status: [1, 2], submittedOnly: 1 },
    { listMode: 'paged', skipGlobalError: true },
  )
  expect(host.textContent).toContain('待收货 · 已显示 100 / 共 101 个任务')
  const moreBtn = buttonByText('加载更多')
  await act(async () => { moreBtn.click(); await new Promise(r => setTimeout(r, 10)) })
  expect(api.list).toHaveBeenCalledWith(
    { page: 2, pageSize: 100, status: [1, 2], submittedOnly: 1 },
    { listMode: 'paged', skipGlobalError: true },
  )
  expect(host.textContent).toContain('IN-PAGE2-201')
  expect(host.textContent).toContain('待收货 · 101 个任务')
})

test('仅第 2 页加载失败时保留已加载的第 1 页任务，底部提供重试下一页', async () => {
  const page1 = [{ ...TASK, id: 3001, taskNo: 'IN-KEEP-P1' }]
  const page2 = [{ ...TASK, id: 3002, taskNo: 'IN-KEEP-P2' }]
  api.list
    .mockResolvedValueOnce({ list: page1, pagination: { page: 1, pageSize: 100, total: 2 } })
    .mockRejectedValueOnce(new Error('503 服务暂时不可用'))
    .mockResolvedValueOnce({ list: page2, pagination: { page: 2, pageSize: 100, total: 2 } })
  await mountPage(null)

  expect(host.textContent).toContain('IN-KEEP-P1')
  await act(async () => { buttonByText('加载更多').click(); await new Promise(r => setTimeout(r, 15)) })
  expect(host.textContent).toContain('IN-KEEP-P1')
  expect(host.textContent).toContain('下一页加载失败')
  expect(buttonByText('重试下一页')).toBeTruthy()

  await act(async () => { buttonByText('重试下一页').click(); await new Promise(r => setTimeout(r, 15)) })
  expect(host.textContent).toContain('IN-KEEP-P1')
  expect(host.textContent).toContain('IN-KEEP-P2')
})

test('全量加载完后刷新首页失败，展示「刷新失败」而非「下一页加载失败」，点击重新刷新可实际重拉', async () => {
  const page1 = [{ ...TASK, id: 4001, taskNo: 'IN-REFETCH-P1' }]
  const page1Fresh = [{ ...TASK, id: 4001, taskNo: 'IN-REFETCH-P1' }, { ...TASK, id: 4002, taskNo: 'IN-REFETCH-NEW' }]
  api.list
    .mockResolvedValueOnce({ list: page1, pagination: { page: 1, pageSize: 100, total: 1 } })
    .mockRejectedValueOnce(new Error('503 服务暂时不可用'))
    .mockResolvedValueOnce({ list: page1Fresh, pagination: { page: 1, pageSize: 100, total: 2 } })
  await mountPage(null)

  expect(host.textContent).toContain('IN-REFETCH-P1')
  const refreshBtn = buttonByText('刷新')
  await act(async () => { refreshBtn.click(); await new Promise(r => setTimeout(r, 15)) })

  expect(host.textContent).toContain('刷新失败，已保留当前 1 个任务')
  expect(host.textContent).not.toContain('下一页加载失败')
  expect(host.textContent).not.toContain('重试下一页')
  expect(api.list).toHaveBeenCalledTimes(2)

  await act(async () => { buttonByText('重新刷新').click(); await new Promise(r => setTimeout(r, 15)) })
  expect(api.list).toHaveBeenCalledTimes(3)
  expect(host.textContent).toContain('IN-REFETCH-NEW')
  expect(host.textContent).not.toContain('刷新失败')
})

test.each([
  [['米', '米'], '1 箱（10.5 米）'],
  [['个', '米'], '1 箱'],
  [['米'], '1 箱'],
  [[], '1 箱'],
] as const)('上架入口只在明细齐全且同单位时附上箱内数量 %j', async (units, label) => {
  await mountPage({
    ...TASK,
    putawaySummary: { ...TASK.putawaySummary, waitingQty: 10.5 },
    lineCount: 2,
    items: units.map((unit, id) => ({ id, unit })),
  })
  expect(buttonByText('扫码上架').textContent).toBe(`扫码上架 · ${label} →`)
})
