// @vitest-environment jsdom
import { chooseSelectOption } from '@/test/chooseSelectOption'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { getByRole } from '@testing-library/dom'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { DEFAULT_LABEL_ELEMENTS, DOC_PREVIEW_PARTIES, documentFieldDefs } from '@/constants/printFieldDefs'
import { defaultPreviewElements } from '@/lib/printTemplatePreview'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { _registerConfirmFn, type ConfirmOptions } from '@/lib/confirm'
import { useDirtyGuardStore } from '@/store/dirtyGuardStore'
import { canvasHitAreas, mkElement, TEMPLATE_TYPES } from './components/editorUtils'
import PrintTemplateEditor from './editor'

const mocks = vi.hoisted(() => ({ detail: vi.fn(), sample: vi.fn(), save: vi.fn(), raster: vi.fn(), logo: vi.fn(), company: vi.fn(), generation: 1, permissions: ['print.template.manage'] }))
vi.mock('@/api/print-templates', () => ({ getPrintCompanyInfoApi: mocks.company, getPrintTemplateDetailApi: mocks.detail, getPrintTemplatePreviewApi: mocks.sample, updatePrintTemplateApi: mocks.save, createPrintTemplateApi: mocks.save, renderLabelPreviewApi: mocks.raster }))
vi.mock('@/api/settings', () => ({ getLogoApi: mocks.logo }))
vi.mock('@/store/authStore', () => ({ useAuthStore: (select: (s: { sessionGeneration: number; isAuthenticated: boolean; user: { roleId: number; permissions: string[] } }) => unknown) => select({ sessionGeneration: mocks.generation, isAuthenticated: true, user: { roleId: 5, permissions: mocks.permissions } }) }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }))
let root: Root
let host: HTMLDivElement
let qc: QueryClient
const tpl = { id: 10, revision: 'start', type: 8, name: '商品标签', paperSize: 'thermal75', layout: { elements: DEFAULT_LABEL_ELEMENTS[8], canvasWidthMm: 75, canvasHeightMm: 50 } }
const real = { type: 8, kind: 'label', sourceLabel: 'REAL-001', data: { product_code: 'REAL-001', product_name: '真实测试商品', spec: '真实型号' } }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} unobserve() {} } })
  mocks.logo.mockReset().mockResolvedValue({ url: '/private-logo.png' })
  mocks.company.mockReset().mockResolvedValue({ companyName: '私有企业抬头' })
  mocks.generation = 1; mocks.permissions = ['print.template.manage']; mocks.detail.mockReset().mockResolvedValue(tpl); mocks.sample.mockReset().mockResolvedValue(real); mocks.save.mockReset().mockResolvedValue({ revision: 'saved' })
  mocks.raster.mockReset().mockResolvedValue({ imageDataUrl: 'data:image/png;base64,AA' })
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
})
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove(); vi.restoreAllMocks() })
async function render(path = '/settings/print-templates/10', active = true) {
  await act(async () => { root.render(<MemoryRouter><QueryClientProvider client={qc}><TabPathContext.Provider value={path}><SectionVisibilityContext.Provider value={active}><PrintTemplateEditor /></SectionVisibilityContext.Provider></TabPathContext.Provider></QueryClientProvider></MemoryRouter>) })
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(r => setTimeout(r, 20)) })
}
function btn(text: string) { return [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)! }
async function click(text: string) {
  if (text === '保存' && host.querySelector('.cursor-crosshair [role="status"]')?.textContent?.includes('生成标签')) {
    await act(async () => { await new Promise(r => setTimeout(r, 250)) })
  }
  await act(async () => { btn(text).click() }); await act(async () => { await new Promise(r => setTimeout(r, 20)) })
}

test.each([tpl, {
  ...tpl, type: 1, paperSize: 'A4', name: '旧销售单', layout: { elements: defaultPreviewElements(1) },
}])('打开并预览没有页边距的 $name 不应触发未保存保护', async saved => {
  const path = '/settings/print-templates/10'
  mocks.detail.mockResolvedValue(saved)
  if (saved.type === 1) mocks.sample.mockResolvedValue(null)
  await render(path)
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
  await click('预览')
  expect(host.textContent).not.toContain('未保存')
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
})

test('已有 A4 模板加载后按实际画布列宽缩放，手动重置不随窗口改变，保存仍使用原毫米坐标', async () => {
  let width = 573
  const measure = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.querySelector(':scope > .cursor-crosshair') ? width : measure.call(this)
  })
  const field = { ...DEFAULT_LABEL_ELEMENTS[8][1], x: 10, y: 12, width: 72, height: 14 }
  const saved = { ...tpl, type: 1, name: '销售单', paperSize: 'A4', layout: { elements: [field] } }
  mocks.detail.mockResolvedValue(saved)
  mocks.sample.mockResolvedValue(null)
  const canvasWidth = () => parseFloat(host.querySelector<HTMLElement>('.cursor-crosshair')!.style.width)
  const resize = (next: number) => act(() => {
    width = next
    window.dispatchEvent(new Event('resize'))
  })

  await render()
  const initial = canvasWidth()
  expect(initial).toBeGreaterThan(0)
  expect(initial).toBeLessThan(width)
  resize(888)
  expect(canvasWidth()).toBeGreaterThan(initial)
  expect(canvasWidth()).toBeLessThan(width)
  await click('重置缩放')
  const natural = canvasWidth()
  expect(natural).toBeGreaterThan(width)
  resize(573)
  expect(canvasWidth()).toBe(natural)
  await click('适应画布')
  expect(canvasWidth()).toBe(initial)
  await click('保存')
  expect(mocks.save).toHaveBeenCalledTimes(1)
  expect(mocks.save.mock.calls[0][0]).toMatchObject({ id: 10, type: 1, paperSize: 'A4', layout: { elements: [field] } })
})

test('可选模板只含三类单据及八类标签', () => {
  expect(TEMPLATE_TYPES.map(option => option.value)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12])
})

test.each([2, 3] as const)('单据 %i 只提供业务中有来源的字段', async type => {
  mocks.detail.mockResolvedValue({ ...tpl, type, paperSize: 'A4', layout: { elements: defaultPreviewElements(type) } })
  mocks.sample.mockResolvedValue(null)
  await render()
  if (host.querySelector('[aria-label="字段列表"]')?.getAttribute('aria-expanded') === 'false') await click('字段列表')
  const palette = Array.from(host.querySelectorAll('button[draggable="true"]'), el => el.textContent)
  expect(palette).toContain('经办人')
  expect(palette.join(' ')).not.toMatch(/收货人|联系电话|收货地址|折扣金额|业务员|制单人/)
  if (type === 2) expect(palette).toEqual(expect.arrayContaining(['供应商', '入库仓库', '预计到货']))
  if (type === 3) expect(palette).toContain('往来单位')
  const table = documentFieldDefs(type).find(field => field.type === 'table')!
  expect(mkElement(table, 10, 10).tableColumns).toEqual(['code', 'name', 'unit', 'qty', 'price', 'amount'])
  await act(async () => { await userEvent.setup().click(getByRole(host, 'button', { name: /^元素：商品明细（/ })) })
  expect(host.querySelector('input[placeholder="如 location_code"]')).toBeNull()
})

test('自定义单据可恢复出厂布局和撤销，预览展示全部明细，没有保存就不改旧模板', async () => {
  const field = { ...defaultPreviewElements(1)[0], label: '自定义抬头', x: 15 }
  const saved = { ...tpl, type: 1, name: '自定义销售单', paperSize: 'A4', layout: { elements: [field] } }
  mocks.detail.mockResolvedValue(saved)
  mocks.sample.mockResolvedValue({ type: 1, kind: 'sale', sourceLabel: 'SO-12', record: {
    orderNo: 'SO-12', operatorName: '林先生', remark: '合并发运', items: Array.from({ length: 12 }, (_, i) => ({
      productCode: `SKU-${i + 1}`, productName: '测试商品', unit: '件', quantity: 1, unitPrice: 2, amount: 2,
    })),
  } })
  await render()
  const count = () => host.querySelectorAll('[role="button"][aria-label^="元素："]').length
  expect(count()).toBe(1)
  if (host.querySelector('[aria-label="字段列表"]')?.getAttribute('aria-expanded') === 'false') await click('字段列表')
  const palette = Array.from(host.querySelectorAll('button[draggable="true"]'), el => el.textContent)
  expect(palette).toContain('制单人')
  expect(palette).not.toContain('经办人')
  expect(palette).not.toContain('业务员')
  expect(palette).not.toContain('供应商')
  await click('恢复默认布局')
  expect(count()).toBe(defaultPreviewElements(1).length)
  await click('预览')
  const preview = host.querySelector('[data-print-sheet="A4"]')!
  expect(preview.querySelectorAll('[data-print-item]')).toHaveLength(12)
  const last = preview.querySelector('[data-print-last-group]')!
  expect(last.querySelector('[data-print-item]')?.textContent).toContain('SKU-12')
  expect(preview.querySelector('[data-print-letterhead]')?.textContent).toContain(`制单人${DOC_PREVIEW_PARTIES.operator}`)
  expect(preview.querySelector('[data-party-print-field="warehouseName"]')).toBeNull()
  expect(preview.querySelector('[data-party-print-field="remark"]')?.textContent).toContain(DOC_PREVIEW_PARTIES.remark)
  expect(preview.textContent).not.toMatch(/林先生|合并发运/)
  expect(preview.textContent).toContain('SKU-12')
  expect(preview.querySelector('[data-print-signature]')).toBeNull()
  await click('退出预览')
  await click('撤销')
  expect(count()).toBe(1)
  expect(mocks.save).not.toHaveBeenCalled()
  await click('保存')
  expect(mocks.save.mock.calls[0][0]).toMatchObject({ layout: { elements: [field] } })
})

test.each([['A5', 148, 210], ['A6', 105, 148]] as const)('原版单据换纸到 %s 同步列宽并支持整张撤销', async (size, width, height) => {
  const elements = defaultPreviewElements(2).map(el => Object.fromEntries(Object.entries(el).reverse()))
  mocks.detail.mockResolvedValue({ ...tpl, type: 2, name: '采购单', paperSize: 'A4', layout: { elements } })
  mocks.sample.mockResolvedValue(null)
  await render()
  const paper = () => getByRole(host, 'combobox', { name: '纸张规格' })
  await chooseSelectOption(paper(), new RegExp(`^${size} `))
  expect(paper().textContent).toBe(size)
  await click('撤销')
  expect(paper().textContent).toBe('A4')
  await click('重做')
  await click('保存')
  expect(mocks.save.mock.calls[0][0]).toMatchObject({ paperSize: size, layout: { elements: defaultPreviewElements(2, width, height) } })
})

test('小窗口优先显示 A4 纸面，用户明确开关的面板不被预览或窗口变化覆盖', async () => {
  let width = 982
  const measure = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.querySelector(':scope > div > .cursor-crosshair') ? width : measure.call(this)
  })
  const open = (name: string) => btn(name).getAttribute('aria-expanded') === 'true'
  const resize = (next: number) => act(() => {
    width = next
    window.dispatchEvent(new Event('resize'))
  })
  mocks.sample.mockResolvedValue({ type: 1, kind: 'sale', sourceLabel: 'SL-1', record: { orderNo: 'SL-1', items: [] } })
  await render('/settings/print-templates/new')
  expect(open('字段列表')).toBe(false)
  expect(open('属性面板')).toBe(false)
  await click('属性面板')
  await click('预览')
  await click('退出预览')
  expect(open('属性面板')).toBe(true)
  expect(open('字段列表')).toBe(false)
  await click('字段列表')
  expect(open('字段列表')).toBe(true)
  expect(open('属性面板')).toBe(false)
  await click('属性面板')
  resize(1230)
  expect(open('字段列表')).toBe(true)
  expect(open('属性面板')).toBe(true)
  resize(918)
  expect(open('属性面板')).toBe(true)
  expect(open('字段列表')).toBe(false)
  const workspace = host.querySelector('.cursor-crosshair')!.parentElement!.parentElement!
  expect(workspace.classList.contains('flex-col')).toBe(false)
  // 同样的窗口宽度，常驻滚动条占走 16px 后不能挤小画布。
  const column = host.querySelector('.cursor-crosshair')!.parentElement!
  Object.defineProperty(column, 'offsetWidth', { value: column.clientWidth + 16 })
  resize(918)
  expect(workspace.classList.contains('flex-col')).toBe(true)
  resize(758)
  expect(workspace.classList.contains('flex-col')).toBe(true)
  const properties = document.getElementById(btn('属性面板').getAttribute('aria-controls')!)
  expect(properties?.classList.contains('order-first')).toBe(true)
  resize(1398)
  expect(workspace.classList.contains('flex-col')).toBe(false)
})

test('小字段可从留白点选，分隔线与邻行各自独立，预览与保存保留纸面尺寸', async () => {
  const elements = [
    { id: 'no', type: 'text', fieldKey: 'orderNo', label: '单据编号', y: 38, height: 6 },
    { id: 'line', type: 'divider', fieldKey: 'divider', label: '分隔线', y: 47, height: 3 },
    { id: 'tel', type: 'text', fieldKey: 'receiverPhone', label: '联系电话', y: 52, height: 6 },
  ].map(e => ({ ...e, x: 10, width: 90, fontSize: 10, fontWeight: 'normal', textAlign: 'left', border: false }))
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements } })
  mocks.sample.mockResolvedValue(null)
  await render()
  await click('缩小画布')
  await click('缩小画布')
  const nodes = [...host.querySelectorAll<HTMLElement>('[role="button"][aria-label^="元素："]')]
  expect(nodes).toHaveLength(3)
  const boxes = nodes.map(n => ({ top: parseFloat(n.style.top), height: parseFloat(n.style.height) }))
  for (const [i, box] of boxes.entries()) {
    expect(box.height).toBeGreaterThanOrEqual(24)
    if (i > 0) expect(box.top).toBeGreaterThanOrEqual(boxes[i - 1].top + boxes[i - 1].height)
  }
  expect(nodes[1].firstElementChild).toHaveProperty('style.height', '12px')
  await act(async () => { await userEvent.setup().click(nodes[1]) })
  expect((getByRole(host, 'spinbutton', { name: '高' }) as HTMLInputElement).value).toBe('3')
  await click('预览')
  expect(host.querySelector('[role="button"][aria-label^="元素："]')).toBeNull()
  await click('退出预览')
  await click('保存')
  expect(mocks.save.mock.calls[0][0].layout.elements).toEqual(elements)
})

test('960 宽度展开属性时，密排文字和细线能借用远侧空白，点击区不侵入相邻内容', () => {
  // 已有销售单从标题到明细表之间最紧凑的一段，特意按倒序提供图层。
  const rows = [[8, 10], [22, 6], [30, 6], [38, 6], [47, 3], [52, 6], [60, 6], [69, 3], [74, 100]]
  const fields = rows.map(([y, height]) => ({ x: 10, y, width: 80, height }))
  const scale = 3.2
  const areas = canvasHitAreas([...fields].reverse(), scale, 210 * scale, 297 * scale).reverse()
  for (const [i, box] of areas.entries()) {
    const { y, height } = fields[i]
    expect(box.height).toBeGreaterThanOrEqual(23.999)
    expect(box.y).toBeLessThanOrEqual(y * scale + 0.001)
    expect(box.y + box.height).toBeGreaterThanOrEqual((y + height) * scale - 0.001)
    if (i) expect(box.y).toBeGreaterThanOrEqual(areas[i - 1].y + areas[i - 1].height - 0.001)
  }
})

test('纸边、贴靠和故意重叠的字段不越界、不改变遮挡关系，旁边有空位时扩展窄字段', () => {
  const box = (x: number, y: number) => ({ x, y, width: 8, height: 8 })
  const overlap = [box(12, 15), box(15, 14)]
  expect(canvasHitAreas(overlap, 1, 100, 100)).toEqual(overlap)
  const [first, next, last] = canvasHitAreas([box(0, 0), box(8, 0), box(92, 92)], 1, 100, 100)
  expect(first).toEqual({ x: 0, y: 0, width: 8, height: 24 })
  expect(next).toEqual({ x: 8, y: 0, width: 24, height: 24 })
  expect(last).toEqual({ x: 76, y: 76, width: 24, height: 24 })
})

test('鼠标轻点或轻微抖动不改动小数坐标，真正拖动才产生一次撤销', async () => {
  const field = { ...DEFAULT_LABEL_ELEMENTS[8][1], id: 'precise', x: 10.4, y: 15.25, width: 24, height: 6 }
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements: [field] } })
  mocks.sample.mockResolvedValue(null)
  await render()
  const node = getByRole(host, 'button', { name: /^元素：/ })
  const pos = () => ['X', 'Y'].map(name => (getByRole(host, 'spinbutton', { name }) as HTMLInputElement).value)
  const drag = (dx: number) => act(() => {
    node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 90, clientY: 80 }))
    if (dx) document.dispatchEvent(new MouseEvent('mousemove', { clientX: 90 + dx, clientY: 80 }))
    document.dispatchEvent(new MouseEvent('mouseup'))
  })
  drag(0)
  expect(pos()).toEqual(['10.4', '15.25'])
  drag(1)
  expect(pos()).toEqual(['10.4', '15.25'])
  expect(btn('撤销').disabled).toBe(true)
  drag(35)
  expect(pos()[0]).toBe('17')
  await click('撤销')
  expect(pos()).toEqual(['10.4', '15.25'])
  expect(btn('撤销').disabled).toBe(true)
})

test('拖动尺寸手柄和表格分栏时忽略轻微抖动及无关方向的移动', async () => {
  const table = {
    ...DEFAULT_LABEL_ELEMENTS[8][1], id: 'items', type: 'table', fieldKey: 'items',
    x: 10.4, y: 15.25, width: 100, height: 40, showIndex: false, tableColumns: ['name', 'qty'],
  }
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements: [table] } })
  mocks.sample.mockResolvedValue(null)
  await render()
  const select = async () => {
    await act(async () => { await userEvent.setup().click(getByRole(host, 'button', { name: /^元素：/ })) })
  }
  const drag = (selector: string, dx: number, dy: number) => act(() => {
    host.querySelector(selector)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 90, clientY: 80 }))
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 90 + dx, clientY: 80 + dy }))
    document.dispatchEvent(new MouseEvent('mouseup'))
  })
  const width = '[style*="cursor: ew-resize"]'
  const column = '[title="拖动调整列宽"]'
  await select()
  drag(width, 1, 12)
  expect(btn('撤销').disabled).toBe(true)
  expect((getByRole(host, 'spinbutton', { name: 'X' }) as HTMLInputElement).value).toBe('10.4')
  drag(width, 20, 0)
  expect((getByRole(host, 'spinbutton', { name: '宽' }) as HTMLInputElement).value).toBe('104')
  expect((getByRole(host, 'spinbutton', { name: 'X' }) as HTMLInputElement).value).toBe('10.4')
  expect((getByRole(host, 'spinbutton', { name: 'Y' }) as HTMLInputElement).value).toBe('15.25')
  await click('撤销')
  await select()
  drag(width, 600, 0)
  expect((getByRole(host, 'spinbutton', { name: '宽' }) as HTMLInputElement).value).toBe('199.6')
  await click('撤销')
  await select()
  drag(column, 2, 18)
  expect(btn('撤销').disabled).toBe(true)
  drag(column, 20, 0)
  expect(host.querySelector('th')!.style.width).toBe('270px')
  await click('撤销')
  await click('保存')
  expect(mocks.save.mock.calls[0][0].layout.elements).toEqual([table])
})

test('模板编辑器查看权不授予保存，撤销管理权即时隐藏保存', async () => {
  mocks.permissions = ['print.template.view']
  await render(); expect(host.textContent).toContain('真实测试商品'); expect(btn('保存')).toBeUndefined()
  mocks.permissions.push('print.template.manage'); await render(); expect(btn('保存')).toBeTruthy()
  mocks.permissions = ['print.template.view']; await render(); expect(btn('保存')).toBeUndefined()
  expect(mocks.save).not.toHaveBeenCalled()
})

test('打开模板自动使用真实字段，保存不包含预览值', async () => {
  await render(); expect(host.textContent).toContain('真实测试商品'); expect(host.textContent).toContain('REAL-001')
  await click('保存')
  expect(mocks.save).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(mocks.save.mock.calls[0][0])).not.toContain('真实测试商品')
  expect(mocks.save.mock.calls[0][0].layout.elements).toEqual(DEFAULT_LABEL_ELEMENTS[8])
})
test('无真实记录保持原空白布局', async () => {
  mocks.sample.mockResolvedValue(null); mocks.detail.mockResolvedValue({ ...tpl, layout: { elements: [] } })
  await render(); expect(host.textContent).toContain('暂无可用业务数据'); expect(host.textContent).toContain('从左侧拖拽字段到这里'); expect(host.textContent).not.toContain('真实测试商品')
  const caption = host.querySelector('.desktop-page-description')!
  expect(host.querySelectorAll('.desktop-page-description')).toHaveLength(1)
  expect(caption.textContent).toContain('Delete 删除')
  expect(host.textContent?.match(/Delete 删除/g)).toHaveLength(1)
  expect(caption.textContent).toContain('毫米')
})
test('已保存的空画布不能由业务数据悄悄填回，必须主动恢复再保存', async () => {
  mocks.detail.mockResolvedValue({ ...tpl, layout: { elements: [] } })
  await render()
  expect(host.textContent).toContain('从左侧拖拽字段到这里')
  await click('保存')
  expect(mocks.save).not.toHaveBeenCalled()
  await click('恢复默认布局')
  expect(host.textContent).toContain('真实测试商品')
})
test('真实记录缺字段不混入假样例', async () => {
  mocks.sample.mockResolvedValue({ ...real, data: { product_code: 'REAL-001', product_name: '真实测试商品' } })
  await render(); expect(host.textContent).not.toContain('500g'); expect(host.textContent).not.toContain('示例 SKU')
})
test('加载失败明确提示，可重试取真实数据', async () => {
  mocks.sample.mockRejectedValueOnce(new Error('network'))
  await render(); expect(host.textContent).toContain('真实数据加载失败')
  await click('重试'); expect(host.textContent).toContain('真实测试商品')
})
test('切换账号后不继续展示旧账号真实数据', async () => {
  await render(); expect(host.textContent).toContain('真实测试商品')
  mocks.generation = 2; mocks.sample.mockReturnValue(new Promise(() => {})); await render()
  expect(host.textContent).not.toContain('真实测试商品')
})

test.each([true, false])('单据模板使用极序标识和虚拟往来资料，保存不带入样张，已有明细 %s', async hasSource => {
  const elements = defaultPreviewElements(1)
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, name: '销售订单', paperSize: 'A4', layout: { elements } })
  qc.setQueryData(['brand-logo'], { url: '/private-logo.png' })
  qc.setQueryData(['print-company-info'], { companyName: '私有企业抬头' })
  mocks.sample.mockResolvedValue(hasSource ? {
    type: 1, kind: 'sale', sourceLabel: 'SO-EXAMPLE', record: {
      orderNo: 'SO-EXAMPLE', customerName: '私有客户', receiverName: '私有收货人', receiverAddress: '私有地址',
      receiverPhone: '私有号码', remark: '私有备注', operatorName: '私有经办人', warehouseName: '私有仓',
      items: [{ productCode: 'ONE', productName: '已授权的商品', unit: '套', quantity: 2, unitPrice: 8, amount: 16 }],
    },
  } : null)
  await render()
  await click('预览')
  const doc = host.querySelector('[data-print-sheet]')!
  expect(doc.querySelector('img')?.getAttribute('src')).toContain('flow-lockup.svg')
  for (const part of ['极序五金供应链有限公司', '云川路', '陈思远', '021-0000 3056', '木棉路', '青禾木作设计有限公司']) {
    expect(doc.textContent).toContain(part)
  }
  expect(doc.textContent).not.toContain('私有')
  expect(mocks.logo).not.toHaveBeenCalled()
  expect(mocks.company).not.toHaveBeenCalled()
  expect(doc.textContent).toContain(hasSource ? '已授权的商品' : '层板托')
  if (hasSource) expect(doc.textContent).not.toContain('层板托')
  await click('退出预览')
  await click('保存')
  const layout = mocks.save.mock.calls[0][0].layout
  expect(layout.elements).toEqual(elements)
  expect(JSON.stringify(layout)).not.toMatch(/极序五金|flow-lockup|私有|陈思远|已授权的商品|层板托/)
})

test('单据表格使用真实明细，真实空明细不填假商品', async () => {
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements: [{ ...DEFAULT_LABEL_ELEMENTS[8][1], type: 'table', fieldKey: 'itemsTable', label: '明细', width: 180, height: 90, tableColumns: ['name', 'qty'] }] } })
  mocks.sample.mockResolvedValue({ type: 1, kind: 'sale', sourceLabel: 'SO-REAL', record: { orderNo: 'SO-REAL', items: [{ productCode: 'ONE', productName: '真实明细商品', unit: '件', quantity: 3, unitPrice: 2, amount: 6 }] } })
  await render(); expect(host.textContent).toContain('真实明细商品'); expect(host.textContent).not.toContain('层板托')
  mocks.generation = 2; mocks.sample.mockResolvedValue({ type: 1, kind: 'sale', sourceLabel: 'SO-EMPTY', record: { orderNo: 'SO-EMPTY', items: [] } })
  await render(); expect(host.textContent).not.toContain('真实明细商品'); expect(host.textContent).not.toContain('层板托')
})
test('旧类型迟到响应不覆盖新类型', async () => {
  let resolveOld!: (v: unknown) => void
  mocks.sample.mockImplementation(type => type === 8 ? new Promise(resolve => { resolveOld = resolve }) : Promise.resolve({ type: 5, kind: 'label', sourceLabel: 'H-REAL', data: { rack_barcode: 'H000001', rack_code: '真实货架' } }))
  await render()
  mocks.detail.mockResolvedValue({ ...tpl, id: 11, type: 5, layout: { elements: DEFAULT_LABEL_ELEMENTS[5] } })
  await render('/settings/print-templates/11')
  await act(async () => { resolveOld(real) })
  expect(host.textContent).toContain('真实货架'); expect(host.textContent).not.toContain('真实测试商品')
})
test('主动恢复布局可以撤销，数据刷新不会重新塞入', async () => {
  mocks.detail.mockResolvedValue({ ...tpl, layout: { elements: [] } })
  await render(); await click('恢复默认布局'); expect(host.textContent).toContain('真实测试商品')
  await click('撤销'); expect(host.textContent).toContain('从左侧拖拽字段到这里')
  await act(async () => { await qc.invalidateQueries({ queryKey: ['print-template-preview'] }) })
  expect(host.textContent).toContain('从左侧拖拽字段到这里')
})
test('没有业务权限时保持空白并解释来源', async () => {
  mocks.sample.mockRejectedValue({ status: 403 }); mocks.detail.mockResolvedValue({ ...tpl, layout: { elements: [] } })
  await render(); expect(host.textContent).toContain('暂无可用业务数据（无查看权限）'); expect(host.textContent).toContain('从左侧拖拽字段到这里')
})
test('已有真实数据后刷新失败也提供重试，保留当前预览', async () => {
  await render(); mocks.sample.mockRejectedValueOnce(new Error('断网'))
  await act(async () => { await qc.invalidateQueries({ queryKey: ['print-template-preview'] }) }); await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).toContain('真实测试商品'); expect(host.textContent).toContain('真实数据加载失败'); expect(btn('重试')).toBeDefined()
})
test('刷新时业务权限撤销，立即撤掉此前真实数据', async () => {
  await render(); mocks.sample.mockRejectedValue({ status: 403 })
  await act(async () => { await qc.invalidateQueries({ queryKey: ['print-template-preview'] }) }); await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  expect(host.textContent).not.toContain('真实测试商品'); expect(host.textContent).not.toContain('REAL-001'); expect(host.textContent).toContain('无查看权限')
})
test('撤权后重试仍失败不能恢复旧数据，重新成功才显示', async () => {
  await render(); mocks.sample.mockRejectedValueOnce({ status: 403 }).mockRejectedValueOnce(new Error('断网'))
  await act(async () => { await qc.invalidateQueries({ queryKey: ['print-template-preview'] }) }); await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  await click('重试'); expect(host.textContent).not.toContain('真实测试商品'); expect(host.textContent).not.toContain('REAL-001')
  await click('重试'); expect(host.textContent).toContain('真实测试商品')
})


test('新增标签字段可拖入并显示真实值，保存仅保存字段定义', async () => {
  mocks.sample.mockResolvedValue({ ...real, data: { ...real.data, article_number: 'SUP-REAL-99', color: '真实蓝色' } })
  await render()
  const field = [...host.querySelectorAll('[draggable="true"]')].find(el => el.textContent === '供应商型号')
  expect(field).toBeDefined()
  expect(host.textContent).not.toContain('SUP-REAL-99')
  await act(async () => { field!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true })) })
  const canvas = host.querySelector('.cursor-crosshair')!
  await act(async () => { canvas.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientX: 20, clientY: 120 })) })
  expect(host.textContent).toContain('SUP-REAL-99')
  await click('保存')
  const saved = mocks.save.mock.calls[0][0].layout.elements
  expect(saved).toHaveLength(DEFAULT_LABEL_ELEMENTS[8].length + 1)
  expect(saved.at(-1).fieldKey).toBe('article_number')
  expect(JSON.stringify(saved)).not.toContain('SUP-REAL-99')
})


test('DPI is saved and participates in undo/redo', async () => {
  await render()
  const select = () => getByRole(host, 'combobox', { name: '打印分辨率' })
  expect(select().textContent).toBe('203 DPI')
  await chooseSelectOption(select(), '300 DPI')
  await click('保存'); expect(mocks.save.mock.calls.at(-1)![0].layout.dpi).toBe(300)
  await click('撤销'); expect(select().textContent).toBe('203 DPI')
  await click('重做'); expect(select().textContent).toBe('300 DPI')
})

test('坐标完整输入只占一条撤销记录，另一次输入可独立撤销重做', async () => {
  const element = { ...DEFAULT_LABEL_ELEMENTS[8][1], id: 'position', label: '位置样本', x: 10 }
  mocks.detail.mockResolvedValue({ ...tpl, layout: { elements: [element] } })
  await render()
  act(() => getByRole(host, 'button', { name: /^元素：位置样本/ }).focus())
  const x = () => host.querySelector<HTMLInputElement>('input[type="number"][min="0"][step="1"]')!
  const user = userEvent.setup()
  expect(x().value).toBe('10')
  await act(async () => { await user.clear(x()); await user.type(x(), '11'); await user.tab() })
  expect(x().value).toBe('11')
  await click('撤销')
  expect(x().value).toBe('10')
  await click('重做')
  expect(x().value).toBe('11')

  await act(async () => { await user.clear(x()); await user.type(x(), '19'); await user.keyboard('{Enter}') })
  expect(x().value).toBe('19')
  await click('撤销')
  expect(x().value).toBe('11')
  await click('撤销')
  expect(x().value).toBe('10')
  await click('重做')
  expect(x().value).toBe('11')
  await click('重做')
  expect(x().value).toBe('19')
})

test('Tab 逐项选中模板字段，微调和删除只影响当前字段，反向移动也不累选', async () => {
  const elements = ['甲', '乙', '丙'].map((label, i) => ({
    ...DEFAULT_LABEL_ELEMENTS[8][1], label, id: label, x: 10, y: 5 + i * 10, width: 20, height: 5,
  }))
  mocks.detail.mockResolvedValue({ ...tpl, layout: { ...tpl.layout, elements } })
  await render()
  const user = userEvent.setup()
  const fields = () => [...host.querySelectorAll<HTMLElement>('[role="button"][aria-label^="元素："]')]
  const positions = () => fields().map(node => node.style.left)
  const initial = positions()
  const [first, second, third] = fields()
  act(() => first.focus())
  await act(async () => { await user.tab(); await user.tab() })
  expect(document.activeElement).toBe(third)
  await act(async () => { await user.keyboard('{ArrowRight}') })
  expect(positions().slice(0, 2)).toEqual(initial.slice(0, 2))
  expect(positions()[2]).not.toBe(initial[2])
  await act(async () => { await user.tab({ shift: true }) })
  expect(document.activeElement).toBe(second)
  await act(async () => { await user.keyboard('{Delete}') })
  expect(fields()).toEqual([first, third])
  await click('撤销')
  expect(fields()).toHaveLength(3)
  expect(mocks.save).not.toHaveBeenCalled()
})

test('打印模板中主动 Shift 点击仍能成组选中和取消选择', async () => {
  await render()
  const fields = [...host.querySelectorAll<HTMLElement>('[role="button"][aria-label^="元素："]')]
  const user = userEvent.setup()
  await act(async () => { await user.click(fields[0]) })
  await act(async () => {
    await user.keyboard('{Shift>}')
    await user.click(fields[1])
  })
  expect(host.textContent).toContain('已选 2 项')
  await act(async () => {
    await user.click(fields[1])
    await user.keyboard('{/Shift}')
  })
  expect(host.textContent).not.toContain('已选 2 项')
  expect(btn('复制选中元素').disabled).toBe(false)
})

test('新建模板的自动排版保持干净，键入坐标后保护未保存的模板', async () => {
  const path = '/settings/print-templates/new'
  mocks.sample.mockResolvedValue({ type: 1, kind: 'sale', sourceLabel: 'SL-1', record: { orderNo: 'SL-1', items: [] } })
  await render(path)
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
  const layer = getByRole(host, 'button', { name: /^元素：单据编号（/ })
  act(() => layer.focus())
  const x = getByRole(host, 'spinbutton', { name: 'X' }) as HTMLInputElement
  const user = userEvent.setup()
  await act(async () => { await user.clear(x); await user.type(x, '11'); await user.tab() })
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(true)
  await click('撤销')
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
})

test('A4 屏幕预览的长商品编码保留全文，优先按正常断点换行', async () => {
  const code = 'SYNTHETIC-LONG-SKU-00000123456789'
  mocks.detail.mockResolvedValue({
    ...tpl, type: 1, paperSize: 'A4',
    layout: { elements: [{
      ...DEFAULT_LABEL_ELEMENTS[8][1], type: 'table', fieldKey: 'itemsTable', label: '明细',
      width: 180, height: 90, tableColumns: ['code', 'name', 'qty'], tableColumnWidths: { code: 25 },
    }] },
  })
  mocks.sample.mockResolvedValue({
    type: 1, kind: 'sale', sourceLabel: 'SO-REAL',
    record: { orderNo: 'SO-REAL', items: [{ productCode: code, productName: '合成商品', unit: '件', quantity: 1, unitPrice: 2, amount: 2 }] },
  })
  await render()
  await click('预览')
  const cell = getByRole(host, 'cell', { name: code }) as HTMLTableCellElement
  expect(cell.title).toBe(code)
  expect(cell.style.wordBreak).toBe('normal')
  expect(cell.style.overflowWrap).toBe('anywhere')
  expect(getByRole(host, 'cell', { name: '合成商品' }).getAttribute('title')).toBeNull()
})

test('纸宽及独立的画布操作分别撤销，并保留原边界校验', async () => {
  await render()
  const width = () => host.querySelector<HTMLInputElement>('input[title="宽度 mm"]')!
  const user = userEvent.setup()
  await act(async () => { await user.clear(width()); await user.type(width(), '99'); await user.tab() })
  expect(width().value).toBe('99')
  const firstElement = getByRole(host, 'button', { name: `元素：${DEFAULT_LABEL_ELEMENTS[8][0].label}（Enter/空格选中，方向键微调，Delete 删除）` })
  act(() => firstElement.focus())
  await click('删除该元素')
  expect(firstElement.isConnected).toBe(false)
  await click('撤销')
  expect(width().value).toBe('99')
  expect(host.querySelectorAll('[role="button"][aria-label^="元素："]')).toHaveLength(DEFAULT_LABEL_ELEMENTS[8].length)
  await click('撤销')
  expect(width().value).toBe('75')
  await click('重做')
  expect(width().value).toBe('99')

  await act(async () => { await user.clear(width()); await user.type(width(), '999'); await user.tab() })
  expect(width().value).toBe('120')
  await click('撤销')
  expect(width().value).toBe('99')
})


test.each([58, 75, 80])('保存 %i mm 预设保持纸型与画布宽度一致', async width => {
  const paperSize = `thermal${width}`
  mocks.detail.mockResolvedValue({ ...tpl, paperSize, layout: { ...tpl.layout, elements: defaultPreviewElements(8, width, 50), canvasWidthMm: width } })
  await render()
  await click('保存')
  expect(mocks.save.mock.calls[0][0]).toMatchObject({ paperSize, layout: { canvasWidthMm: width } })
})

test('legacy thermal58 without explicit width hydrates the same dimensions as the printer', async () => {
  mocks.detail.mockResolvedValue({ ...tpl, paperSize: 'thermal58', layout: { elements: [] } })
  await render()
  expect(host.querySelector<HTMLInputElement>('input[title="宽度 mm"]')!.value).toBe('58')
})

test.each([
  { type: 8, kind: 'barcode', key: 'barcodeHRI', label: '显示可读数字', initial: true },
  { type: 8, kind: 'text', key: 'showLabel', label: '显示标签：前缀', initial: false },
  { type: 1, kind: 'text', key: 'border', label: '显示边框', initial: false },
  { type: 1, kind: 'table', key: 'showIndex', label: '显示序号列', initial: true },
  { type: 1, kind: 'table', key: 'tableRowWrap', label: '表格自动换行', initial: true },
])('$label 标签和开关关联，默认值、撤销重做和保存含义保持', async ({ type, kind, key, label, initial }) => {
  const element = { ...DEFAULT_LABEL_ELEMENTS[8][1], id: 'control', type: kind, label: '控件样本', fieldKey: 'product_code', tableColumns: ['name', 'qty'], border: false }
  mocks.detail.mockResolvedValue({ ...tpl, type, layout: { elements: [element] } })
  await render()
  act(() => getByRole(host, 'button', { name: /^元素：控件样本/ }).focus())
  const control = getByRole(host, 'switch', { name: label })
  expect(control.getAttribute('aria-checked')).toBe(String(initial))
  const associatedLabel = host.querySelector<HTMLLabelElement>(`label[for="${control.id}"]`)
  expect(associatedLabel).not.toBeNull()
  const user = userEvent.setup()
  await act(async () => { await user.click(associatedLabel!) })
  expect(control.getAttribute('aria-checked')).toBe(String(!initial))
  act(() => control.focus())
  await act(async () => { await user.keyboard(' ') })
  expect(control.getAttribute('aria-checked')).toBe(String(initial))
  await act(async () => { await user.keyboard(' ') })
  expect(control.getAttribute('aria-checked')).toBe(String(!initial))
  await click('撤销')
  expect(control.getAttribute('aria-checked')).toBe(String(initial))
  await click('重做')
  expect(control.getAttribute('aria-checked')).toBe(String(!initial))
  await click('保存')
  expect(mocks.save.mock.calls.at(-1)![0].layout.elements[0][key]).toBe(!initial)
})

test('对齐分段组支持方向键且不能清空已有对齐，多选附加字段保留原有未知字段', async () => {
  const element = { ...DEFAULT_LABEL_ELEMENTS[8][1], id: 'control', type: 'table', label: '控件样本', fieldKey: 'itemsTable', textAlign: 'left', tableColumns: ['name', 'qty'], nameAttrs: ['color', 'legacy'] }
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, layout: { elements: [element] } })
  await render()
  act(() => getByRole(host, 'button', { name: /^元素：控件样本/ }).focus())
  const align = getByRole(host, 'radiogroup', { name: '对齐方式' })
  const left = getByRole(align, 'radio', { name: '左对齐' })
  const center = getByRole(align, 'radio', { name: '居中对齐' })
  const user = userEvent.setup()
  act(() => left.focus())
  await act(async () => { await user.keyboard('{ArrowRight}{Enter}{Enter}{Delete}') })
  expect(document.activeElement).toBe(center)
  expect(center.getAttribute('aria-checked')).toBe('true')
  const attrs = getByRole(host, 'toolbar', { name: '名称后附加信息' })
  await act(async () => { await user.click(getByRole(attrs, 'button', { name: '单位' })) })
  await click('保存')
  expect(mocks.save.mock.calls.at(-1)![0].layout.elements[0]).toMatchObject({ x: element.x, y: element.y, textAlign: 'center', nameAttrs: ['color', 'legacy', 'unit'] })
  act(() => getByRole(host, 'button', { name: /^元素：控件样本/ }).focus())
  await act(async () => { await user.keyboard('{ArrowRight}') })
  await click('保存')
  expect(mocks.save.mock.calls.at(-1)![0].layout.elements[0]).toMatchObject({ x: element.x + 1, y: element.y })
})


test('隐藏模板不消费工作区撤销键，返回可见页才消费', async () => {
  await render(undefined, false)
  function undoKey() {
    const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
    act(() => { window.dispatchEvent(event) })
    return event.defaultPrevented
  }
  expect(undoKey()).toBe(false)
  await render(undefined, true)
  expect(undoKey()).toBe(true)
  await click('预览')
  expect(undoKey()).toBe(false)
})

test('带查询参数读取正确模板，读取失败显示重试', async () => {
  mocks.detail.mockRejectedValueOnce(new Error('模板暂不可读'))
  await render('/settings/print-templates/10?source=list')
  expect(mocks.detail).toHaveBeenCalledWith(10)
  expect(host.textContent).toContain('模板暂不可读')
  await click('重试')
  await render('/settings/print-templates/10?source=list')
  expect(host.textContent).toContain('真实测试商品')
})

test('拖到画布外释放后，下一次空白点选不沿用旧框选范围', async () => {
  await render()
  const canvas = host.querySelector<HTMLElement>('.cursor-crosshair')!
  const capture = vi.fn()
  canvas.setPointerCapture = capture
  const pointer = (type: string, x: number, y: number) => act(() => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    canvas.dispatchEvent(event)
  })
  pointer('pointerdown', 0, 0)
  pointer('pointerup', 1000, 1000)
  expect(capture).toHaveBeenCalledWith(1)
  expect(btn('复制选中元素').disabled).toBe(false)
  pointer('pointerdown', 900, 900)
  pointer('pointerup', 900, 900)
  expect(btn('复制选中元素').disabled).toBe(true)
})


test('空库新建就带订单版式，创建后关闭新建页，避免重复保存', async () => {
  const path = '/settings/print-templates/new'
  const store = useWorkspaceStore.getState()
  store.addTab({ key: path, path, title: '新建打印模板' })
  try {
    mocks.sample.mockResolvedValue(null)
    mocks.save.mockResolvedValueOnce({ id: 501 })
    await render(path)
    expect(host.querySelectorAll('[aria-label^="元素："]')).toHaveLength(defaultPreviewElements(1).length)
    expect(btn('撤销').disabled).toBe(true)
    expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
    const user = userEvent.setup()
    const input = getByRole(host, 'textbox', { name: '模板名称' })
    await act(async () => { await user.clear(input); await user.type(input, '门店订单') })
    expect(useWorkspaceStore.getState().tabs.some(t => t.key === path)).toBe(true)
    await click('保存')
    expect(mocks.save).toHaveBeenCalledTimes(1)
    expect(mocks.save.mock.calls[0][0].layout.elements).toEqual(defaultPreviewElements(1))
    expect(useWorkspaceStore.getState().tabs.some(t => t.key === path)).toBe(false)
    expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
  } finally {
    store.removeTab(path)
    store.removeTab('/settings/print-templates/501')
  }
})

test('清空单据后阻止保存，撤销后恢复，已有模板不可改类型', async () => {
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements: [defaultPreviewElements(1)[0]] } })
  mocks.sample.mockResolvedValue(null)
  await render()
  expect(getByRole(host, 'combobox', { name: '模板类型' }).matches(':disabled')).toBe(true)
  const field = host.querySelector<HTMLElement>('[aria-label^="元素："]')!
  act(() => field.focus())
  await click('删除该元素')
  await click('保存')
  expect(mocks.save).not.toHaveBeenCalled()
  await click('撤销')
  await click('保存')
  expect(mocks.save).toHaveBeenCalledTimes(1)
})

test('旧指令标签保留原纸型和正文，只传名称、类型及版本', async () => {
  const body = '^XA^FO11,22^FDKEEP-RAW^FS^XZ'
  mocks.detail.mockResolvedValue({ ...tpl, paperSize: 'thermal58', layout: { format: 'zpl', body } })
  await render()
  expect(host.textContent).toContain(body)
  expect(host.textContent).toContain('58')
  expect(host.querySelector('.cursor-crosshair')).toBeNull()
  const user = userEvent.setup()
  const input = getByRole(host, 'textbox', { name: '模板名称' })
  await act(async () => { await user.clear(input); await user.type(input, '原样保留') })
  await click('保存')
  expect(mocks.save).toHaveBeenCalledWith({ id: 10, type: 8, name: '原样保留', revision: 'start' })
  expect(mocks.raster).not.toHaveBeenCalled()
})

test.each([5, 6, 7, 8, 9, 10, 11, 12] as const)('标签 %i 切换窄纸缩放，整步撤销与重做保留自定义内容', async type => {
  const elements = defaultPreviewElements(type)
  elements[0].label = '手调字段'
  mocks.detail.mockResolvedValue({ ...tpl, type, layout: { ...tpl.layout, elements } })
  mocks.sample.mockResolvedValue(null)
  await render()
  const width = () => host.querySelector<HTMLInputElement>('input[title="宽度 mm"]')!.value
  await click('58×150')
  expect(width()).toBe('58')
  expect(btn('撤销').disabled).toBe(false)
  await click('撤销')
  expect(width()).toBe('75')
  await click('重做')
  await click('保存')
  const layout = mocks.save.mock.calls[0][0].layout
  expect(layout.elements[0].label).toBe('手调字段')
  expect(layout.elements[0].width).toBeCloseTo(elements[0].width * 58 / 75)
  for (const el of layout.elements) {
    expect(el.x + el.width).toBeLessThanOrEqual(58)
    expect(el.y + el.height).toBeLessThanOrEqual(150)
  }
  expect(mocks.raster.mock.calls.at(-1)![0].layout).toEqual(layout)
})

test('点阵绘制中和绘制失败时不能保存，重新绘制成功才放行', async () => {
  mocks.raster.mockRejectedValueOnce(new Error('条码宽度不足'))
  await render()
  expect(btn('保存').disabled).toBe(true)
  await act(async () => { await new Promise(r => setTimeout(r, 260)) })
  expect(host.textContent).toContain('条码宽度不足')
  await click('保存')
  expect(mocks.save).not.toHaveBeenCalled()
  await click('重新绘制')
  await act(async () => { await new Promise(r => setTimeout(r, 260)) })
  await click('保存')
  expect(mocks.save).toHaveBeenCalledTimes(1)
  await click('58×150')
  expect(btn('保存').disabled).toBe(true)
})

test('自定义抬头换到 A6，预览使用改过的标题，字段和明细列一起换纸', async () => {
  const elements = defaultPreviewElements(1)
  elements[0] = { ...elements[0], x: 16, label: '门店确认联' }
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements } })
  mocks.sample.mockResolvedValue(null)
  await render()
  await chooseSelectOption(getByRole(host, 'combobox', { name: '纸张规格' }), /^A6 /)
  await click('预览')
  expect(host.querySelector('[data-print-sheet="A6"]')?.textContent).toContain('门店确认联')
  await click('退出预览')
  await click('保存')
  const scaled = mocks.save.mock.calls[0][0].layout.elements
  expect(scaled[0]).toMatchObject({ label: '门店确认联', x: 8 })
  const i = elements.findIndex(e => e.type === 'table')
  expect(scaled[i].tableColumnWidths.name).toBeCloseTo(elements[i].tableColumnWidths!.name / 2)
  expect(scaled.every((e: {x: number; width: number}) => e.x + e.width <= 105)).toBe(true)
})

test('保存期间锁定编辑，后台刷新不能偷偷替换正在编辑的版本，成功后接续新版本', async () => {
  const path = '/settings/print-templates/10'
  mocks.detail.mockResolvedValue({ ...tpl, type: 1, paperSize: 'A4', layout: { elements: defaultPreviewElements(1) } })
  mocks.sample.mockResolvedValue(null)
  let finish!: (r: unknown) => void
  mocks.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await render()
  const user = userEvent.setup()
  const input = getByRole(host, 'textbox', { name: '模板名称' }) as HTMLInputElement
  await act(async () => { await user.clear(input); await user.type(input, '记录一') })
  await act(async () => { qc.setQueryData(['print-template', '10'], { ...tpl, revision: 'background' }) })
  await click('保存')
  expect(mocks.save.mock.calls[0][0].revision).toBe('start')
  expect(input.matches(':disabled')).toBe(true)
  await act(async () => { await user.type(input, '不允许'); finish({ revision: 'saved' }) })
  expect(input.value).toBe('记录一')
  await act(async () => { await new Promise(r => setTimeout(r, 25)) })
  expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
  await act(async () => { await user.type(input, '二') })
  await click('保存')
  expect(mocks.save.mock.calls[1][0].revision).toBe('saved')
})

test('窄纸点击和拖入原本更宽的标签字段，位置和尺寸都在纸内', async () => {
  await render()
  await click('58×150')
  const field = host.querySelectorAll<HTMLElement>('button[draggable="true"]')
  const text = Array.from(field).find(el => el.textContent === '供应商型号')!
  const canvas = host.querySelector('.cursor-crosshair')!
  await act(async () => { text.click() })
  await act(async () => { text.dispatchEvent(new MouseEvent('dragstart', { bubbles: true })) })
  await act(async () => { canvas.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientX: 800, clientY: 900 })) })
  await click('保存')
  const saved = mocks.save.mock.calls[0][0].layout.elements
  expect(saved).toHaveLength(DEFAULT_LABEL_ELEMENTS[8].length + 2)
  for (const el of saved.slice(-2)) {
    expect(el.fieldKey).toBe('article_number')
    expect(el.width).toBeGreaterThan(0)
    expect(el.x + el.width).toBeLessThanOrEqual(58)
    expect(el.y + el.height).toBeLessThanOrEqual(150)
  }
})

test('同一单据只有一张商品明细表，复制和快捷键都受约束，删后可重新添加', async () => {
  mocks.sample.mockResolvedValue(null)
  await render('/settings/print-templates/new')
  const option = () => Array.from(host.querySelectorAll<HTMLElement>('button[draggable="true"]')).find(el => el.textContent === '商品明细')
  const tables = () => host.querySelectorAll<HTMLElement>('[aria-label^="元素：商品明细"]')
  expect(tables()).toHaveLength(1)
  expect(option()).toBeUndefined()
  await act(async () => { await userEvent.setup().click(tables()[0]) })
  expect(btn('复制选中元素').disabled).toBe(true)
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true })) })
  expect(tables()).toHaveLength(1)
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' })) })
  expect(tables()).toHaveLength(0)
  await act(async () => { option()!.click() })
  expect(tables()).toHaveLength(1)
  expect(option()).toBeUndefined()
  await click('撤销')
  expect(tables()).toHaveLength(0)
})

test('版本冲突保留本地修改，取消重载或重载失败均不会丢失，重载成功后改用新版本', async () => {
  const path = '/settings/print-templates/10'
  const doc = { ...tpl, name: '初始订单', type: 1, paperSize: 'A4', layout: { elements: defaultPreviewElements(1) } }
  mocks.detail.mockResolvedValue(doc)
  mocks.sample.mockResolvedValue(null)
  mocks.save.mockRejectedValueOnce(Object.assign(new Error('模板版本冲突'), { code: 'PRINT_TEMPLATE_REVISION_CONFLICT' }))
  let dialog!: ConfirmOptions
  _registerConfirmFn(options => { dialog = options })
  try {
    await render()
    const input = () => getByRole(host, 'textbox', { name: '模板名称' }) as HTMLInputElement
    await act(async () => { await userEvent.setup().type(input(), '手调') })
    await click('保存')
    expect(btn('保存').disabled).toBe(true)
    await click('重新加载')
    dialog.onCancel?.()
    expect(input().value).toBe('初始订单手调')
    expect(mocks.detail).toHaveBeenCalledTimes(1)
    mocks.detail.mockRejectedValueOnce(new Error('读取失败'))
    await click('重新加载')
    await act(async () => { dialog.onConfirm(); await new Promise(r => setTimeout(r, 35)) })
    expect(input().value).toBe('初始订单手调')
    expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(true)
    mocks.detail.mockResolvedValue({ ...doc, name: '最新订单', revision: 'other' })
    await click('重新加载')
    await act(async () => { dialog.onConfirm(); await new Promise(r => setTimeout(r, 35)) })
    expect(input().value).toBe('最新订单')
    expect(useDirtyGuardStore.getState().isTabDirty(path)).toBe(false)
    await click('保存')
    expect(mocks.save.mock.calls.at(-1)![0].revision).toBe('other')
  } finally { _registerConfirmFn(() => {}) }
})
