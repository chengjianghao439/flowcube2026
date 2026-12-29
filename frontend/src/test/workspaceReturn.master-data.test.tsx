// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { getByRole, queryByRole } from '@testing-library/dom'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { retentionHarness } from './workspaceRetention'
import { clearReadFixtures, readData, lastRead, paged, writeCalls } from './readOnlyApi'
import SuppliersPage from '@/pages/suppliers'
import CarriersPage from '@/pages/carriers'
import WarehouseStructurePage from '@/pages/warehouse-structure'
import { useWorkspaceStore } from '@/store/workspaceStore'
const routes=vi.hoisted(()=>({values:{} as Record<string,ComponentType>}))
vi.mock('@/router/routeRegistry',async original=>({...await original<typeof import('@/router/routeRegistry')>(),resolveRouteComponent:(path:string)=>routes.values[path]||null}))
vi.mock('@/api/suppliers',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'suppliers'))
vi.mock('@/api/carriers',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'carriers'))
vi.mock('@/api/warehouses',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'warehouses'))
vi.mock('@/api/locations',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'locations'))
vi.mock('@/api/racks',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'racks'))
vi.mock('@/api/sorting-bins',async original=>(await import('./readOnlyApi')).mockReadApi(await original(),'sorting-bins'))
const h=retentionHarness()
const row={id:42,code:'SYN42',name:'合成命中记录',warehouseId:42,warehouseName:'合成仓',zone:'A',aisle:'01',row:'01',column:'01',level:'01',locationType:1,rackNo:'A01',capacity:5,status:1,isActive:true,settlementType:2,settlementTypeName:'月结',paymentTermsDays:30,leadTimeDays:1,platformCode:null,barcode:'SYN42',remainingQty:1,remark:''}
beforeEach(()=>{
 h.httpData.set('/system/client-capabilities', { schemaVersion: 1, printerAreas: true })
 h.httpData.set('/racks/areas', [{ id: 4, warehouseId: 42, name: 'A', status: 1 }])
 clearReadFixtures();routes.values={'/suppliers':SuppliersPage,'/carriers':CarriersPage,...Object.fromEntries(['/warehouses','/locations','/racks','/sorting-bins'].map(p=>[p,WarehouseStructurePage]))}
 for(const api of ['suppliers','carriers','warehouses','locations','racks'])readData.set(api+'.get'+api[0].toUpperCase()+api.slice(1)+'Api',paged(row))
 readData.set('warehouses.getWarehousesActiveApi',[{id:42,name:'合成仓',isActive:true}]);readData.set('sorting-bins.getSortingBinsApi',[row])
})
afterEach(()=>expect(writeCalls).toEqual([]))
const masterDataLists = [
  { api: 'suppliers', operation: 'getSuppliersApi', placeholder: '搜索编码或名称' },
  { api: 'carriers', operation: 'getCarriersApi', placeholder: '搜索承运商名称或编号' },
  { api: 'warehouses', operation: 'getWarehousesApi', placeholder: '搜索编码或名称' },
  { api: 'locations', operation: 'getLocationsApi', placeholder: '请输入关键字…', menu: '更多操作 SYN42' },
  { api: 'racks', operation: 'getRacksApi', placeholder: '请输入关键字…', menu: '更多操作 SYN42' },
  { api: 'sorting-bins', operation: 'getSortingBinsApi', placeholder: '请输入关键字…', menu: '更多操作 SYN42' },
]
for (const item of masterDataLists) test('真实/' + item.api + '与BaseCrud编辑关闭保留已应用筛选、请求与结果', async () => {
  await h.render('/' + item.api)
  const field = () => document.querySelector<HTMLInputElement>(`[role="dialog"] input[placeholder="${item.placeholder}"]`)!
  await h.click('查询')
  await h.input(field(), 'KEEP')
  await h.enter(field())
  const params = lastRead(item.api, item.operation)?.args[0]
  expect(params).toMatchObject({ keyword: 'KEEP' })
  expect(h.activeText()).toContain('SYN42')

  if (item.menu) await h.click(item.menu)
  await h.click('编辑')
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await h.click('取消')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await h.go('/dashboard')
  await h.go('/' + item.api)
  expect(lastRead(item.api, item.operation)?.args[0]).toEqual(params)
  expect(h.activeText()).toContain('SYN42')
  await h.click('查询')
  expect(field().value).toBe('KEEP')
  await h.click('取消')
})

test('仓库页头 4 个 Tab 在当前工作区页内原地切换，不新开工作区标签页', async () => {
  await h.render('/warehouses')
  const tabsBefore = useWorkspaceStore.getState().tabs.map(t => t.key)
  const activeNav = () => [...h.host.querySelectorAll<HTMLElement>('nav[aria-label="仓库结构视图"]')].find(h.visible)!
  expect(activeNav().closest('.desktop-page-heading')?.querySelector('h1')?.textContent).toBe('仓库管理')
  expect(getByRole(activeNav(), 'tab', { name: '仓库' }).getAttribute('aria-selected')).toBe('true')

  await act(async () => getByRole(activeNav(), 'tab', { name: '库位' }).click())
  await h.settle()
  expect(h.current()).toBe('/warehouses')
  expect(useWorkspaceStore.getState().tabs.map(t => t.key)).toEqual(tabsBefore)
  expect(getByRole(activeNav(), 'tab', { name: '库位' }).getAttribute('aria-selected')).toBe('true')
  expect(activeNav().closest('.desktop-page-heading')?.querySelector('h1')?.textContent).toBe('库位管理')

  await act(async () => getByRole(activeNav(), 'tab', { name: '仓库' }).click())
  await h.settle()
  expect(getByRole(activeNav(), 'tab', { name: '仓库' }).getAttribute('aria-selected')).toBe('true')
  expect(useWorkspaceStore.getState().tabs.map(t => t.key)).toEqual(tabsBefore)
})

test('仓库结构页内切换 Tab 时不新开工作区标签，且切回保留库位筛选', async () => {
  await h.render('/locations')
  const tabsBefore = useWorkspaceStore.getState().tabs.map(t => t.key)
  const visibleNav = () => [...h.host.querySelectorAll<HTMLElement>('nav[aria-label="仓库结构视图"]')].find(h.visible)!
  const activePanel = () => visibleNav().closest<HTMLElement>('[data-workspace-scroll]')!
  const heading = getByRole(visibleNav().closest('.desktop-page-heading') as HTMLElement, 'heading', { name: '库位管理' })
  expect(heading.compareDocumentPosition(visibleNav()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(getByRole(visibleNav(), 'tab', { name: '库位' }).getAttribute('aria-selected')).toBe('true')

  await h.click('查询')
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="请输入关键字…"]')!
  await h.input(input, 'KEEP')
  await h.enter(input)

  await act(async () => getByRole(visibleNav(), 'tab', { name: '货架' }).click())
  await h.settle()
  expect(h.current()).toBe('/locations')
  expect(useWorkspaceStore.getState().tabs.map(t => t.key)).toEqual(tabsBefore)
  expect(getByRole(visibleNav().closest('.desktop-page-heading') as HTMLElement, 'heading', { name: '货架管理' })).toBeTruthy()

  await act(async () => getByRole(visibleNav(), 'tab', { name: '库位' }).click())
  await h.settle()
  expect(lastRead('locations', 'getLocationsApi')?.args[0]).toMatchObject({ keyword: 'KEEP' })
  expect(activePanel().textContent).toContain('KEEP')
  expect(useWorkspaceStore.getState().tabs.map(t => t.key)).toEqual(tabsBefore)
  await h.closeActive()
  expect(h.current()).toBe('/dashboard')
  expect(queryByRole(h.host, 'tab', { name: '库位管理' })).toBeNull()
})

test('页内切换到分拣格 Tab 不会再次进入旧订单分配交接', async () => {
  useWorkspaceStore.setState(state => ({ tabs: [
    ...state.tabs,
    { key: '/sorting-bins', title: '分拣格管理', path: '/sorting-bins?taskId=91&warehouseId=42', closable: true },
  ] }))
  await h.render('/locations')
  const tabsBefore = useWorkspaceStore.getState().tabs.map(t => t.key)
  const nav = [...h.host.querySelectorAll<HTMLElement>('nav[aria-label="仓库结构视图"]')].find(h.visible)!
  await act(async () => getByRole(nav, 'tab', { name: '分拣格' }).click())
  await h.settle()
  expect(h.current()).toBe('/locations')
  expect(useWorkspaceStore.getState().tabs.map(t => t.key)).toEqual(tabsBefore)
  expect(queryByRole(document.body, 'dialog')).toBeNull()
})
