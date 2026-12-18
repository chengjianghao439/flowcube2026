// @vitest-environment jsdom
import { act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { queryClient } from './queryClient'
import { useCompanyStore } from '@/store/companyStore'
import { useInvoices } from '@/hooks/useInvoices'
import apiClient from '@/api/client'
import { downloadExport } from './exportDownload'
import { GlobalErrorBoundary } from '@/components/GlobalErrorBoundary'
import { useAuthStore } from '@/store/authStore'
import { reportReactRenderError } from './errorReporting'

vi.mock('@/api/accounting', () => ({ getInvoicesApi: vi.fn(async () => ({ list: [{ id: useCompanyStore.getState().companyId }], pagination: { total: 1 } })) }))
vi.mock('@/api/pda-session', () => ({ ensureDeviceSession: vi.fn(), renewDeviceSession: vi.fn() }))
vi.mock('@sentry/react', () => ({ withScope: vi.fn(), captureException: vi.fn() }))
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
afterEach(() => { vi.restoreAllMocks(); queryClient.clear(); useCompanyStore.setState({ companyId: 1, companyName: null }) })

it('切换账套后已挂载会计查询立即读取新账套', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  let visible: unknown
  function Probe() { const result = useInvoices({}); useEffect(() => { visible = result.data?.list[0]?.id }, [result.data]); return null }
  await act(async () => { root.render(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(visible).toBe(1)
  await act(async () => { useCompanyStore.getState().setCompany(2, '乙账套'); await new Promise(resolve => setTimeout(resolve, 20)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(visible).toBe(2)
  await act(async () => root.unmount())
})

it('导出使用统一客户端的二进制请求', async () => {
  const get = vi.spyOn(apiClient, 'get').mockResolvedValue({ data: new Blob(['excel']), headers: { 'content-disposition': "attachment; filename*=UTF-8''test.xlsx" } })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['old']), headers: new Headers() })))
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  await downloadExport('/export/finance-accounts', { keyword: '基本户' })
  expect(get).toHaveBeenCalledWith('/export/finance-accounts', expect.objectContaining({ responseType: 'blob', params: { keyword: '基本户' } }))
})

it('错误边界通过认证客户端上报，不单独拼服务器地址', async () => {
  useAuthStore.setState({ token: 'test-only-token' })
  const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ data: {} })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const boundary = new GlobalErrorBoundary({ children: null })
  boundary.componentDidCatch(new Error('audit render failure'), { componentStack: 'Audit' })
  await Promise.resolve()
  expect(post).toHaveBeenCalledWith('/system/error-report', expect.objectContaining({ message: 'audit render failure' }), expect.objectContaining({ skipGlobalError: true }))
})

it('错误边界只发送页面位置，保留错误与组件堆栈，未登录不向后端上报', () => {
  const previous = window.location.href
  const token = useAuthStore.getState().token
  const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ data: {} })
  const error = new Error('合成渲染错误')
  const info = { componentStack: 'at SyntheticPage' }
  try {
    useAuthStore.setState({ token: null })
    reportReactRenderError(error, info, { boundary: 'global' })
    expect(post).not.toHaveBeenCalled()
    useAuthStore.setState({ token: crypto.randomUUID() })
    for (const [path, page] of [
      ['/index.html?outer=private#/products?keyword=private#selection', '/products'],
      ['/#/settings/print-templates/572?filter=private', '/settings/print-templates'],
      ['/#/payments/ledger/customer/572?filter=private', '/payments/ledger/customer'],
      ['/#/assistant?session=private', '/assistant'],
      ['/#/assistant/sessions/00000000-0000-4000-8000-000000000002', '/assistant'],
      ['/#/pda/receive/572?barcode=private', '/pda/receive'],
      ['/#/pda/sort/bin/572', '/pda/sort/bin'],
      ['/#/unknown/abc%2Fprivate', '/'],
      ['/#/sales?keyword=private', '/sale'],
      ['/#/403?ref=private', '/403'],
    ]) {
      window.history.replaceState(null, '', path)
      reportReactRenderError(error, info, { boundary: 'global' })
      expect(post).toHaveBeenLastCalledWith('/system/error-report', {
        url: page, message: error.message, stack: error.stack, componentStack: info.componentStack,
      }, { skipGlobalError: true })
      expect(window.location.pathname + window.location.search + window.location.hash).toBe(path)
    }
    expect(post).toHaveBeenCalledTimes(10)
  } finally {
    window.history.replaceState(null, '', previous)
    useAuthStore.setState({ token })
  }
})
