// @vitest-environment jsdom
import '@/api/installClientSession'
import { QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { HashRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import api from '@/api/client'
import {
  clearDeviceBinding, clearDeviceSession, getDeviceCredential, getDeviceSession,
  getLastKnownDeviceWarehouseId, getPendingWarehouseChoice, saveDeviceCredential, saveDeviceSession,
} from '@/lib/pdaDeviceBinding'
import { queryClient } from '@/lib/queryClient'
import { secureStorage } from '@/lib/secureStorage'
import PdaWorkbench from '@/pages/pda'
import { PdaGuestRoute, PdaProtectedRoute } from '@/router/PdaAuthRoutes'
import { useAuthStore } from '@/store/authStore'
import { useLogin } from './useAuth'

vi.mock(import('@/lib/platform'), async original => ({ ...await original(), IS_CAPACITOR_PDA: true }))
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => 'online' }))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }))

const originalAdapter = api.defaults.adapter
const printer = 'flowcube:pdaLabelPrinterId'
const printerMeta = 'flowcube:pdaLabelPrinterMeta'
const pending = 'pda_pending_request_confirmations'
const options = [{ id: 2, name: '乙仓', code: 'B' }, { id: 3, name: '丙仓', code: 'C' }]
const user = { id: 2, username: 'fixture', realName: '合成操作员', roleId: 1, roleName: '管理员', permissions: ['*'] }
const credentials = { username: user.username, password: 'local-adapter-only' }
let root: Root
let host: HTMLDivElement
let login: ReturnType<typeof useLogin>

function LoginProbe() {
  login = useLogin('/pda')
  return null
}

function ok(config: InternalAxiosRequestConfig, data: unknown) {
  return { config, status: 200, statusText: 'OK', headers: {}, data: { success: true, data } }
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.history.replaceState(null, '', '/#/pda/login')
  await saveDeviceCredential('fixture', 'local-adapter-only')
  await saveDeviceSession({ token: 'previous', warehouseId: 1, warehouseName: '甲仓', scopes: [], expiresAt: null })
  localStorage.setItem(printer, '7')
  localStorage.setItem(printerMeta, JSON.stringify({ warehouseId: 1 }))
  localStorage.setItem(pending, JSON.stringify({ version: 2, userId: 1, records: [{ requestKey: 'unresolved' }] }))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<QueryClientProvider client={queryClient}><HashRouter><Routes>
    <Route element={<PdaGuestRoute />}><Route path="/pda/login" element={<LoginProbe />} /></Route>
    <Route element={<PdaProtectedRoute />}><Route path="/pda" element={<PdaWorkbench />} /></Route>
  </Routes></HashRouter></QueryClientProvider>))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  api.defaults.adapter = originalAdapter
  queryClient.clear()
  useAuthStore.getState().logout()
  await clearDeviceBinding()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

test.each(['单仓', '多仓', '断网', '旧选仓', '再次登录'])('冷启动换人后延迟换票，%s时工作台不用上一次的仓库和票据', async mode => {
  if (mode === '旧选仓') await clearDeviceSession({ choice: { options: [{ id: 1, name: '甲仓', code: 'A' }], message: '' } })
  const credential = getDeviceCredential()
  const calls: InternalAxiosRequestConfig[] = []
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  if (mode === '单仓') vi.spyOn(secureStorage, 'removeItem').mockRejectedValueOnce(new Error('存储暂不可用'))
  api.defaults.adapter = async config => {
    calls.push(config)
    if (config.url === '/auth/login') return ok(config, { token: 'current', user })
    if (config.url === '/pda/sessions') {
      await delayed
      if (mode === '断网') throw new AxiosError('offline', 'ECONNABORTED', config)
      if (mode === '多仓') throw new AxiosError('choose', 'ERR_BAD_REQUEST', config, undefined, {
        ...ok(config, null), status: 409, data: { code: 'PDA_WAREHOUSE_SELECTION_REQUIRED', data: { warehouse_options: options } },
      })
      return ok(config, { session_token: 'current-device', warehouse_id: 2, warehouse_name: '乙仓' })
    }
    return ok(config, {})
  }
  const atLogin: unknown[] = []
  const unsubscribe = useAuthStore.subscribe(state => {
    if (state.isAuthenticated) atLogin.push([getDeviceSession()?.warehouseId, getLastKnownDeviceWarehouseId(),
      getPendingWarehouseChoice(), localStorage.getItem(printer), localStorage.getItem(printerMeta)])
  })
  let result!: Promise<unknown>
  try {
    await act(async () => {
      result = login.mutateAsync(credentials)
      await vi.waitFor(() => expect(calls.some(c => c.url === '/pda/sessions')).toBe(true))
    })
    expect(atLogin).toEqual([[undefined, undefined, null, null, null]])
    expect(window.location.hash).toBe('#/pda')
    expect(host.textContent).not.toMatch(/甲仓|常用作业|未绑定设备|重新登录/)
    expect(calls.map(c => c.url)).toEqual(['/auth/login', '/pda/sessions'])
    expect(calls.some(c => c.headers.has('X-PDA-Session'))).toBe(false)
    expect(calls[0].headers.get('X-Client')).toBe('pda')
    expect(getDeviceCredential()).toBe(credential)
    expect(localStorage.getItem(pending)).toContain('unresolved')
    if (mode === '再次登录') await act(async () => {
      useAuthStore.getState().login('next', null, { ...user, id: 3 })
      await saveDeviceSession({ token: 'next-device', warehouseId: 3, warehouseName: '丙仓', scopes: [], expiresAt: null })
    })
  } finally {
    unsubscribe()
    await act(async () => { release(); await result })
  }
  const todo = calls.filter(c => c.url === '/pda/todo-counts')
  if (mode === '多仓' || mode === '断网') {
    expect(getDeviceSession()).toBeNull()
    expect(getDeviceCredential()).toBe(credential)
    expect(host.textContent).not.toMatch(/甲仓|常用作业/)
    expect(host.textContent).toContain(mode === '多仓' ? '乙仓' : '重新获取设备票据')
    expect(todo).toHaveLength(0)
    expect(calls.some(c => c.url === '/printer-bindings')).toBe(false)
  } else {
    expect(host.textContent).toContain('常用作业')
    expect(host.textContent).toContain(mode === '再次登录' ? '丙仓' : '乙仓')
    expect(todo.map(c => c.headers.get('X-PDA-Session'))).toEqual([mode === '再次登录' ? 'next-device' : 'current-device'])
    expect(calls.filter(c => c.url === '/printer-bindings')).toHaveLength(mode === '再次登录' ? 0 : 1)
  }
})

test('登录失败不发送旧设备票据，也不清除原作业会话和打印机', async () => {
  let sentTicket = false
  api.defaults.adapter = async config => {
    sentTicket = config.headers.has('X-PDA-Session')
    throw new AxiosError('rejected', 'ERR_BAD_REQUEST', config, undefined, { ...ok(config, null), status: 401 })
  }
  await act(async () => { await expect(login.mutateAsync(credentials)).rejects.toMatchObject({ status: 401 }) })
  expect(sentTicket).toBe(false)
  expect(getDeviceSession()?.warehouseId).toBe(1)
  expect(localStorage.getItem(printer)).toBe('7')
  expect(useAuthStore.getState().isAuthenticated).toBe(false)
})
