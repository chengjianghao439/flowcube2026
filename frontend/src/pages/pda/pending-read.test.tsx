// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'
import { KIT_QUERY_KEY } from '@/lib/kitOperationRecovery'
import Pending from './pending-requests'

const read = vi.hoisted(() => ({ generic: '', split: '' }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/hooks/usePendingRequests', () => ({ usePendingRequests: () => ({ records: [], storageError: read.generic }) }))
vi.mock('@/hooks/usePdaSplitRecovery', () => ({ usePdaSplitRecovery: () => ({ records: [], error: read.split }) }))

test.each(['generic', 'split', 'kit', 'empty'])('待确认列表读取 %s 时严分未读取和空记录', async kind => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  read.generic = kind === 'generic' ? '读取失败' : ''
  read.split = kind === 'split' ? '读取失败' : ''
  if (kind === 'kit') sessionStorage.setItem(KIT_QUERY_KEY, '{')
  const host = document.createElement('div')
  const root = createRoot(host)
  const client = new QueryClient()
  try {
    await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><Pending /></QueryClientProvider></MemoryRouter>))
    expect(host.textContent?.includes('当前没有待确认操作')).toBe(kind === 'empty')
    expect(host.textContent).not.toContain('所有关键提交结果都已核对完毕')
    if (kind !== 'empty') {
      expect(host.querySelector('[role=alert]')?.textContent).toContain('核对')
      expect(host.textContent).toContain('请勿重复提交')
    }
    if (kind === 'kit') expect(sessionStorage.getItem(KIT_QUERY_KEY)).toBe('{')
  } finally {
    await act(async () => root.unmount())
    client.clear()
    sessionStorage.removeItem(KIT_QUERY_KEY)
  }
})
