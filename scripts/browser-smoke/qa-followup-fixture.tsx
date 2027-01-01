import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Routes, Route, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import api, { setApiClientBaseURL } from '../../frontend/src/api/client'
import { useAuthStore } from '../../frontend/src/store/authStore'
import { useWorkspaceStore, HOME_TAB } from '../../frontend/src/store/workspaceStore'
import { KeepAliveOutlet } from '../../frontend/src/components/layout/KeepAliveOutlet'
import { AppToast } from '../../frontend/src/components/shared/AppToast'
import Pick from '../../frontend/src/pages/pda/task'
import Sort from '../../frontend/src/pages/pda/sort'
import Inventory from '../../frontend/src/pages/pda/inventory-query'
import Forbidden from '../../frontend/src/pages/403'
import { PERMISSIONS as P } from '../../frontend/src/lib/permission-codes'
import { WT_STATUS, WT_STATUS_NAME } from '../../frontend/src/constants/warehouseTaskStatus'
import { initDeviceBinding, saveDeviceCredential, saveDeviceSession } from '../../frontend/src/lib/pdaDeviceBinding'

// 真实页面、Scanner、Axios拦截器、Query、HashRouter、注册表和KeepAlive权限闸门。
// 只隔离网络传输与设备凭据；不会访问后端、数据库或真实账号。
const mode = new URLSearchParams(location.search).get('mode') ?? 'pick'
const permissionsByMode: Record<string, string[]> = {
  pick: [P.PDA_WAREHOUSE_EXECUTE, P.WAREHOUSE_TASK_VIEW, P.WAREHOUSE_TASK_PICK, P.SCAN_LOG_CREATE],
  sort: [P.PDA_WAREHOUSE_EXECUTE, P.SORTING_BIN_VIEW, P.WAREHOUSE_TASK_SORT],
  inventory: [P.INVENTORY_VIEW],
  'template-denied': [P.PRINT_TEMPLATE_VIEW],
  'template-allowed': [P.PRINT_TEMPLATE_VIEW, P.PRINT_TEMPLATE_MANAGE],
}
localStorage.clear(); sessionStorage.clear()
setApiClientBaseURL('https://qa-followup.invalid/api')
useAuthStore.getState().login('synthetic-qa-token', null, {
  id: 990001, username: 'qa-followup', realName: '本地合成验收', roleId: 81, roleName: '合成验收角色',
  permissions: permissionsByMode[mode] ?? [],
})
useWorkspaceStore.setState({ tabs: [HOME_TAB], activeKey: HOME_TAB.key })
const calls: Array<{ method?: string; url?: string; at: number }> = []
const feedback: Array<{ pattern: number | number[]; at: number }> = []
Object.defineProperty(navigator, 'vibrate', { configurable: true, value: (pattern: number | number[]) => { feedback.push({ pattern, at: Date.now() }); return true } })
window.fetch = async (input: RequestInfo | URL) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url === 'https://qa-followup.invalid/api/health' || url.endsWith('/api/health')) {
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  throw Error('禁止未声明 fetch 端点: ' + url)
}
const errors: string[] = []
window.addEventListener('error', event => errors.push(event.message))
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)))
let releaseLookup: (() => void) | null = null
function reject(config: InternalAxiosRequestConfig, code: string, message: string): never {
  throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, {
    config, status: 404, statusText: 'Not Found', headers: {},
    data: { success: false, message, code },
  })
}
api.defaults.adapter = async config => {
  calls.push({ method: config.method, url: config.url, at: Date.now() })
  let data: unknown
  if (config.url === '/warehouse-tasks/7') data = {
    id: 7, taskNo: 'WT-QA-007', status: WT_STATUS.PICKING, statusName: WT_STATUS_NAME[WT_STATUS.PICKING], customerName: '合成验收',
    items: [{ id: 9, productId: 3, requiredQty: 2, pickedQty: 0 }],
  }
  else if (config.url === '/warehouse-tasks/7/pick-suggestions') data = { items: [{ id: 9, productId: 3, productCode: 'P003', productName: '合成测试商品', unit: '个', requiredQty: 2, pickedQty: 0, remaining: 2, suggestions: [] }] }
  else if (config.url === '/sorting-bins') data = []
  else if (config.url === '/warehouse-tasks/sorting-bin-pending') data = { list: [], pagination: { page: 1, pageSize: 100, total: 0 } }
  else if (config.url === '/inventory/query-by-location') return reject(config, 'LOCATION_NOT_FOUND', '库位编码不存在')
  else if (config.url === '/inventory/query-by-rack') return reject(config, 'RACK_OR_LOCATION_NOT_FOUND', '本仓未找到货架或库位')
  else if (config.url === '/inventory/query-by-product') data = []
  else if (config.url === '/inventory/query-by-barcode') data = config.params?.barcode === 'I000011'
    ? [{ containerId: 11, barcode: 'I000011', productId: 3, productName: '合成测试商品', warehouseId: 8, warehouseName: '合成仓', remainingQty: 2, containerStatus: 'stored', containerKind: 'inventory', unit: '个' }]
    : []
  else if (config.url === '/sorting-bins/scan' || config.url?.startsWith('/inventory/containers/barcode/')) {
    await new Promise<void>(resolve => { releaseLookup = resolve })
    if (config.url === '/sorting-bins/scan') data = null
    else return reject(config, 'INVENTORY_BARCODE_NOT_FOUND', '库存条码不存在或已失效')
  }
  else if (config.url === '/scan-logs/error') data = null
  else if (config.url === '/settings/logo') data = { url: '', updatedAt: null }
  else if (config.url === '/print-templates/preview-data') data = null
  else throw Error('禁止未声明网络端点: ' + config.method + ' ' + config.url)
  return { config, data: { success: true, data }, status: 200, statusText: 'OK', headers: {} }
}
const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
function Harness() {
  const current = useLocation()
  useEffect(() => { window.__qaReady = current.pathname }, [current.pathname])
  return <><Routes>
    <Route path="/pda/task/:id" element={<Pick />} />
    <Route path="/pda/sort" element={<Sort />} />
    <Route path="/pda/inventory-query" element={<Inventory />} />
    <Route path="/403" element={<Forbidden />} />
    <Route path="*" element={<KeepAliveOutlet />} />
  </Routes><AppToast placement="pda" /></>
}
async function mount() {
  await initDeviceBinding()
  await saveDeviceCredential('qa-device', 'synthetic-device-secret')
  await saveDeviceSession({ token: 'synthetic-device-ticket', warehouseId: 8, expiresAt: null, scopes: [] })
  createRoot(document.getElementById('root')!).render(<QueryClientProvider client={qc}><HashRouter><Harness /></HashRouter></QueryClientProvider>)
}
void mount().catch(error => errors.push(String(error)))
window.__qaInspect = () => {
  const input = document.querySelector<HTMLInputElement>('[data-scanner-manual][aria-label^="手动输入："]')
  const alerts = [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
  const header = document.querySelector('header')
  const alert = alerts[0]
  const scanner = input?.closest('[data-testid="pda-scan-area"]')
  const scanPanel = scanner?.parentElement
  const alertBounds = alert?.getBoundingClientRect()
  const alertByScanner = scanner && scanPanel && alert && alertBounds &&
    scanPanel.previousElementSibling === alert.parentElement &&
    alertBounds.height > 0 && alertBounds.top >= 0 && alertBounds.bottom <= window.innerHeight &&
    alertBounds.bottom <= scanner.getBoundingClientRect().top
  const scanFeedbackInPlace = alerts.length === 1 && (location.hash === '#/pda/sort'
    ? Boolean(alertByScanner)
    : header?.nextElementSibling === alert)
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    route: location.hash, input: input ? { value: input.value, readOnly: input.readOnly, focused: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd } : null,
    alerts: alerts.map(alert => alert.textContent), scanFeedbackInPlace,
    toasts: document.querySelectorAll('.fc-toast').length, calls, feedback, errors,
    title: document.querySelector('h1')?.textContent, save: [...document.querySelectorAll('button')].some(button => button.textContent === '保存'),
  }
}
window.__qaReleaseLookup = () => { const release = releaseLookup; releaseLookup = null; release?.() }
declare global { interface Window { __qaReady: string; __qaInspect: () => unknown; __qaReleaseLookup: () => void } }
