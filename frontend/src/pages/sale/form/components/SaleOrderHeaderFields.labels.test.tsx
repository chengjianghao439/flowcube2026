// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { SaleOrderHeaderFields } from './SaleOrderHeaderFields'
const state = vi.hoisted(() => ({ warehouses: { data: [] as unknown[] | undefined, isError: false, isLoading: false, refetch: vi.fn() } }))
vi.mock('@/hooks/useWarehouses', () => ({ useWarehousesActive: () => state.warehouses }))
vi.mock('@/pages/sale/components/AddressBookDialog', () => ({ default: () => null }))
let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.() })
test('多标签同时保留承运商发货产品字段时，标签对应各自实例', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
  cleanup = async () => { await act(async () => root.unmount()); host.remove() }
  const change = vi.fn()
  const fields = ['sf', 'deppon'].map((platform, index) => <SaleOrderHeaderFields key={platform} customerId="" customerName="" customerError={false} setCustomerFinderOpen={change} warehouseId="" setWarehouseId={change} setWarehouseName={change} warehouseError={false} setWarehouseError={change} carrierId={String(index + 1)} setCarrierId={change} carrierOptions={[{ id: index + 1, name: '合成承运商', code: platform, platformCode: platform }]} shippingProduct="" setShippingProduct={change} freightType="" setFreightType={change} receiverName="" setReceiverName={change} receiverPhone="" setReceiverPhone={change} receiverAddress="" setReceiverAddress={change} remark="" setRemark={change} />)
  await act(async () => root.render(<MemoryRouter>{fields}</MemoryRouter>))
  const labels = [...host.querySelectorAll('label')].filter(node => node.textContent === '本单发货产品')
  expect(labels).toHaveLength(2)
  expect(new Set(labels.map(label => label.htmlFor)).size).toBe(2)
  for (const label of labels) expect(document.getElementById(label.htmlFor)?.parentElement).toBe(label.parentElement)
})
test('销售表头的每个可见字段标签对应具体控件，选择器不依靠占位文字充当名称', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
  cleanup = async () => { await act(async () => root.unmount()); host.remove() }
  const change = vi.fn()
  await act(async () => root.render(<MemoryRouter><SaleOrderHeaderFields customerId="" customerName="" customerError={false} setCustomerFinderOpen={change} warehouseId="" setWarehouseId={change} setWarehouseName={change} warehouseError={false} setWarehouseError={change} carrierId="" setCarrierId={change} carrierOptions={[]} shippingProduct="" setShippingProduct={change} freightType="" setFreightType={change} receiverName="" setReceiverName={change} receiverPhone="" setReceiverPhone={change} receiverAddress="" setReceiverAddress={change} remark="" setRemark={change} /></MemoryRouter>))
  for (const name of ['客户', '出库仓库', '发货日期', '承运商', '运费方式', '收货人', '联系电话', '收货地址', '备注']) {
    const label = [...host.querySelectorAll('label')].find(node => node.textContent?.includes(name))!
    expect(label, name).toBeDefined(); expect(label.htmlFor, name).not.toBe('')
    expect(host.querySelector(`[id="${label.htmlFor}"]`), name).not.toBeNull()
  }
})

test('销售表头对加载失败提供重试，成功空列表才显示暂无选项', async () => {
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
  const change = vi.fn(), retryCarrier = vi.fn()
  cleanup = async () => {
    await act(async () => root.unmount()); host.remove()
    Object.assign(state.warehouses, { data: [], isError: false })
  }
  const render = (carrierLoading: boolean, carrierError: boolean) => act(async () => root.render(
    <MemoryRouter><SaleOrderHeaderFields customerId="" customerName="" customerError={false}
      setCustomerFinderOpen={change} warehouseId="" setWarehouseId={change} setWarehouseName={change} warehouseError={false}
      setWarehouseError={change} carrierId="" setCarrierId={change} carrierOptions={[]} carrierLoading={carrierLoading}
      carrierError={carrierError} retryCarriers={retryCarrier} shippingProduct="" setShippingProduct={change}
      freightType="" setFreightType={change} receiverName="" setReceiverName={change} receiverPhone=""
      setReceiverPhone={change} receiverAddress="" setReceiverAddress={change} remark="" setRemark={change} /></MemoryRouter>,
  ))
  Object.assign(state.warehouses, { data: undefined, isLoading: true })
  await render(true, false)
  expect(host.textContent).toContain('正在加载仓库')
  expect(host.textContent).toContain('正在加载承运商')
  Object.assign(state.warehouses, { isLoading: false, isError: true })
  await render(false, true)
  expect(host.textContent).toContain('仓库加载失败')
  expect(host.textContent).toContain('承运商加载失败')
  expect(host.textContent).not.toContain('暂无')
  for (const button of host.querySelectorAll('button')) {
    if (button.textContent === '重试') await act(async () => button.click())
  }
  expect(retryCarrier).toHaveBeenCalledOnce()
  expect(state.warehouses.refetch).toHaveBeenCalledOnce()
  Object.assign(state.warehouses, { data: [], isError: false })
  await render(false, false)
  expect(host.textContent).toContain('暂无可用仓库')
  expect(host.textContent).toContain('暂无承运商')
})

test.each(['receiver', 'phone', 'address', 'remark'])('紧凑表头清空最后一项 %s 后可继续输入，手动收起才折叠', async field => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host)
  cleanup = async () => { await act(async () => root.unmount()); host.remove() }
  const change = vi.fn()
  const render = (value: string) => act(async () => root.render(
    <MemoryRouter><SaleOrderHeaderFields compact customerId="" customerName="" customerError={false}
      setCustomerFinderOpen={change} warehouseId="" setWarehouseId={change} setWarehouseName={change} warehouseError={false}
      setWarehouseError={change} carrierId="" setCarrierId={change} carrierOptions={[]} shippingProduct="" setShippingProduct={change}
      freightType="" setFreightType={change} receiverName={field === 'receiver' ? value : ''} setReceiverName={change}
      receiverPhone={field === 'phone' ? value : ''} setReceiverPhone={change}
      receiverAddress={field === 'address' ? value : ''} setReceiverAddress={change}
      remark={field === 'remark' ? value : ''} setRemark={change} /></MemoryRouter>,
  ))
  await render('')
  const group = host.querySelector<HTMLElement>('[id$="-shipping"]')!
  const input = group.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[id$="-${field}"]`)!
  expect(group.hidden).toBe(true)
  await render('123')
  expect(group.hidden).toBe(false)
  await act(async () => input.focus())
  await render('')
  expect(group.hidden).toBe(false)
  expect(document.activeElement).toBe(input)
  const toggle = host.querySelector<HTMLButtonElement>(`button[aria-controls="${group.id}"]`)!
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  await act(async () => toggle.click())
  expect(group.hidden).toBe(true)
})
