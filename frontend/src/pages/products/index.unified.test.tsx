// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useAuthStore } from '@/store/authStore'
import ProductsPage from './index'
import ProductFormPage from './form'

const fixtures = vi.hoisted(() => ({
  products: {
    list: [
      {
        id: 1,
        code: 'P000001',
        name: '65W 氮化镓快充头',
        articleNumber: 'GA-65W',
        spec: '65W',
        color: '黑',
        categoryId: 1,
        categoryName: '电源',
        unit: '个',
        supplierId: 10,
        supplierName: '深圳极速电子',
        isActive: true,
      },
    ],
    pagination: { total: 1 },
  },
  kits: {
    list: [
      {
        id: 1,
        code: 'K000001',
        name: '快充套装',
        articleNumber: 'KIT-65W',
        spec: '65W+2m线',
        color: '黑',
        categoryId: 1,
        categoryName: '电源',
        unit: '套',
        supplierId: 10,
        supplierName: '深圳极速电子',
        isActive: true,
        deletedAt: null,
        revision: 1,
        currentVersionId: 101,
        salePriceA: 88,
        version: {
          id: 101,
          kitId: 1,
          versionNo: 1,
          referenceUnitPrice: 88,
          createdBy: 1,
          createdAt: '2026-12-20T00:00:00.000Z',
          referenceBasis: 'version_product_a_snapshot_or_explicit_weights' as const,
          referenceSnapshotAt: null,
          referenceBasisExplanation: '',
          components: [{ id: 1, productId: 1, baseQty: 1, referencePrice: 48, amountWeight: '48', weightSource: 'product_a' as const, sortNo: 1, productCode: 'P000001', productName: '65W 氮化镓快充头', unit: '个', productActive: true, allowDecimal: false }],
        },
      },
    ],
    pagination: { total: 1 },
  },
}))

vi.mock('@/hooks/useProducts', () => ({
  useProducts: () => ({ data: fixtures.products, isLoading: false, isFetching: false, isError: false, refetch: vi.fn() }),
  useDeleteProduct: () => ({ mutate: vi.fn(), isPending: false }),
  useProduct: () => ({ data: null, isError: false, isFetchedAfterMount: true, refetch: vi.fn() }),
  useCreateProduct: () => ({ mutateAsync: vi.fn() }),
  useUpdateProduct: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('@/hooks/useKits', async (original) => ({
  ...await original<typeof import('@/hooks/useKits')>(),
  useKits: (_params: unknown, enabled = true) => ({
    data: enabled ? fixtures.kits : undefined,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: vi.fn(),
    readOwner: { baseURL: '/api', sessionGeneration: 1, userId: 1 },
  }),
}))
vi.mock('@/hooks/useCategories', () => ({ useCategoryTree: () => ({ data: [] }) }))
vi.mock('@/hooks/useSuppliers', () => ({ useSuppliers: () => ({ data: { list: [] } }) }))
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ can: () => true }) }))
vi.mock('@/api/settings', () => ({ getSettingsApi: () => Promise.resolve({ map: {} }) }))

let host: HTMLDivElement
let root: Root
let queryClient: QueryClient

function LocationProbe() {
  const loc = useLocation()
  return <output data-loc>{loc.pathname}{loc.search}</output>
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  useAuthStore.setState({ token: 'test-token', user: { id: 1, username: 'admin', name: '管理员', roleId: 1, permissions: ['*'] } as never, sessionGeneration: 1 })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  queryClient.clear()
  useAuthStore.setState({ token: null, user: null })
  vi.unstubAllGlobals()
})

test('商品管理同容器同时展示普通商品(P)与成套配件(K)，支持类型筛选与分路编辑', async () => {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/products']}>
        <LocationProbe />
        <ProductsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  ))

  const rows = host.querySelectorAll('tbody tr')
  expect(rows).toHaveLength(2)
  expect(host.querySelector('tbody')?.textContent).toContain('P000001')
  expect(host.querySelector('tbody')?.textContent).toContain('K000001')
  expect(host.querySelector('tbody')?.textContent).toContain('1 组件')

  // 切换到成套配件筛选
  const kitTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b => b.textContent === '成套配件')!
  await act(async () => kitTab.click())
  expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
  expect(host.querySelector('tbody')?.textContent).toContain('K000001')
  expect(host.querySelector('tbody')?.textContent).not.toContain('P000001')

  // 点击成套配件的编辑按钮，跳转到 /products/kit/1
  const editBtn = [...host.querySelectorAll<HTMLButtonElement>('tbody button')].find(b => b.textContent === '编辑')!
  await act(async () => editBtn.click())
  expect(host.querySelector('[data-loc]')?.textContent).toBe('/products/kit/1')
})

test('新增商品页在同一容器内自由切换普通商品(P)与成套配件(K)', async () => {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/products/new']}>
        <ProductFormPage />
      </MemoryRouter>
    </QueryClientProvider>,
  ))

  // 默认普通商品模式
  expect(host.textContent).toContain('商品类型')
  expect(host.textContent).toContain('计量单位')
  expect(host.textContent).not.toContain('固定组成')

  // 切换到成套配件模式
  const kitRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('成套配件'))!
  await act(async () => kitRadio.click())
  expect(host.textContent).toContain('固定组成')
  expect(host.textContent).toContain('配件编码')
})
