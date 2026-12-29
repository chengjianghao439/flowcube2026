// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import PdaNetworkBar from './PdaNetworkBar'

const state = vi.hoisted(() => ({
  status: 'online' as 'online' | 'offline',
  pendingCount: 0,
  storageError: '',
  splitRecords: [] as Array<{ endpoint: string }>,
}))

vi.mock('@/hooks/useNetworkStatus', () => ({
  useNetworkStatus: () => state.status,
  recheckNetworkStatus: vi.fn(),
}))
vi.mock('@/hooks/useOfflineQueue', () => ({
  useOfflineQueue: () => ({ pendingCount: state.pendingCount, storageError: state.storageError }),
}))
vi.mock('@/hooks/usePdaSplitRecovery', () => ({
  usePdaSplitRecovery: () => ({ records: state.splitRecords }),
}))
vi.mock('@/lib/pdaSplitRecovery', () => ({
  splitEndpoint: () => 'https://erp.test/api',
}))

function PathProbe() {
  return <span data-testid="path">{useLocation().pathname}</span>
}

let host: HTMLDivElement
let root: Root | null = null

async function renderBar() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={['/pda']}>
        <PdaNetworkBar />
        <PathProbe />
      </MemoryRouter>,
    )
  })
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  state.status = 'online'
  state.storageError = ''
  state.pendingCount = 0
  state.splitRecords = []
  root = null
})

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
})

test('仅存在当前站点的拆分待确认记录时也展示顶部黄色提醒条并直达统一恢复页', async () => {
  state.splitRecords = [
    { endpoint: 'https://erp.test/api' },
    { endpoint: 'https://other.test/api' },
  ]
  await renderBar()
  expect(host.textContent).toContain('有 1 个操作待确认')
  const btn = host.querySelector('button') as HTMLButtonElement | null
  expect(btn).not.toBeNull()
  expect(btn?.querySelector('[role="status"]')).not.toBeNull()
  await act(async () => { btn!.click() })
  expect(host.querySelector('[data-testid="path"]')?.textContent).toBe('/pda/pending-requests')
  expect(host.textContent).not.toContain('点击查看并核对')
})

test('普通待确认与拆分待确认同时存在时展示合并总数', async () => {
  state.pendingCount = 2
  state.splitRecords = [{ endpoint: 'https://erp.test/api' }]
  await renderBar()
  expect(host.textContent).toContain('有 3 个操作待确认')
})

test('本机记录读取失败时即使零条也提示核对', async () => {
  state.storageError = '读取失败'
  await renderBar()
  expect(host.querySelector('button')?.textContent).toContain('记录读取不完整')
  expect(host.textContent).not.toContain('0 个操作')
})

test('读取不完整且同时断网时，断网提示优先', async () => {
  state.status = 'offline'
  state.storageError = '读取失败'
  await renderBar()
  expect(host.textContent).toContain('网络中断')
  expect(host.textContent).not.toContain('点击核对')
})
