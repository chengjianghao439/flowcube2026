// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SectionVisibilityContext } from '@/components/layout/SectionVisibilityContext'
import { OrderPrintOverlay } from './OrderPrintOverlay'

const mocks = vi.hoisted(() => ({ logo: vi.fn(), templates: vi.fn(), company: vi.fn() }))
vi.mock('@/api/settings', () => ({ getLogoApi: mocks.logo }))
vi.mock('@/api/print-templates', () => ({ getPrintTemplateListApi: mocks.templates, getPrintCompanyInfoApi: mocks.company }))
vi.mock('./TemplateRenderer', () => ({ default: ({ displayScale, data }: { displayScale: number; data: Record<string, string> }) =>
  <div data-testid="renderer" data-zoom={displayScale}><img alt="公司标志" />{data.companyName}{data.companyContactLine}{data.companyAddress}</div> }))
vi.mock('@/components/shared/PrintPreviewZoomControls', () => ({ PrintPreviewZoomControls: ({ onChange }: { onChange: (n: number) => void }) => <button onClick={() => onChange(1.5)}>放大测试</button> }))

let root: Root
let host: HTMLDivElement
let qc: QueryClient
let currentActive: boolean
let isOpen: boolean
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  mocks.logo.mockReset().mockResolvedValue({ url: '' })
  mocks.company.mockReset()
  mocks.templates.mockReset().mockResolvedValue([{ id: 1, name: '默认模板', isDefault: true, paperSize: 'A4', layout: { elements: [{ type: 'title', fieldKey: 'title', label: '标题', x: 1, y: 3, width: 50, height: 10 }] } }, { id: 2, name: '备用模板', paperSize: 'A5', layout: { elements: [{ type: 'title', fieldKey: 'title', label: '标题', x: 1, y: 3, width: 50, height: 10 }] } }])
  vi.spyOn(window, 'print').mockImplementation(() => {})
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }); currentActive = true; isOpen = true
})
afterEach(() => { act(() => root.unmount()); qc.clear(); host.remove(); vi.restoreAllMocks(); document.querySelectorAll('style[id^="fc-order-print-style"]').forEach(e => e.remove()) })
async function render(active = currentActive) {
  currentActive = active
  await act(async () => { root.render(<QueryClientProvider client={qc}><SectionVisibilityContext.Provider value={active}>{isOpen && <OrderPrintOverlay templateType={1} title="订单" data={{}} items={[]} onClose={() => { isOpen = false; root.render(null) }} />}</SectionVisibilityContext.Provider></QueryClientProvider>) })
  await settleTemplates()
}

async function settleTemplates() {
  // React Query 批量通知在请求完成后的下一轮事件循环触发。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}
function button(text: string) { return [...document.querySelectorAll('button')].find(b => b.textContent === text)! }
async function click(text: string) { await act(async () => { button(text).click() }) }
function portal() { return document.querySelector<HTMLDivElement>('div[id^="fc-print-root"]')! }
function preview() { return document.querySelector<HTMLElement>('[data-testid="renderer"]')! }
function styles() { return document.querySelectorAll('style[id^="fc-order-print-style"]') }

test('A6 使用明确毫米尺寸，移除打印时预览区留白', async () => {
  mocks.templates.mockResolvedValue([{ id: 3, name: '小单', isDefault: true, paperSize: 'A6', layout: { elements: [{ type: 'title', fieldKey: 'title', label: '标题', x: 1, y: 3, width: 50, height: 10 }] } }])
  await render()
  expect(styles()[0].textContent).toContain('size: 105mm 148mm')
  expect(styles()[0].textContent).toContain(`#${portal().id}-canvas { display: block !important; padding: 0`)
})

test('隐藏时保留预览DOM、模板和缩放，但撤销打印样式及监听', async () => {
  await render(); await click('放大测试')
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="选择打印模板"]')!.click() }); await click('备用模板')
  const oldPortal = portal(); const oldPreview = preview()
  await render(false)
  expect(portal()).toBe(oldPortal); expect(preview()).toBe(oldPreview)
  expect(portal().hidden).toBe(true); expect(portal().style.display).toBe('none'); expect(styles()).toHaveLength(0)
  act(() => window.dispatchEvent(new Event('beforeprint')))
  expect(preview().dataset.zoom).toBe('1.5')
  await render(true)
  expect(portal().hidden).toBe(false); expect(document.querySelector('[aria-label="选择打印模板"]')!.textContent).toBe('备用模板')
  expect(preview().dataset.zoom).toBe('1.5'); expect(styles()).toHaveLength(1)
})
test('隐藏预览不启动品牌查询，显示后再读取', async () => {
  await render(false); expect(mocks.logo).not.toHaveBeenCalled()
  await render(true); expect(mocks.logo).toHaveBeenCalledTimes(1)
  await render(false)
  await act(async () => { await qc.invalidateQueries({ queryKey: ['brand-logo'] }) })
  expect(mocks.logo).toHaveBeenCalledTimes(1)
})
test('有公司抬头的订单等资料和图片就绪才允许打印，隐藏时不读取资料', async () => {
  let resolveInfo!: (value: Record<string, string>) => void
  let resolveLogo!: (value: { url: string }) => void
  mocks.templates.mockResolvedValue([{ id: 1, name: '销售订单', paperSize: 'A4', layout: { elements: [
    { type: 'text', fieldKey: 'companyName', x: 0, y: 0, width: 80, height: 10 }, { type: 'image', fieldKey: 'companyLogo' },
  ] } }])
  mocks.company.mockReturnValue(new Promise(resolve => { resolveInfo = resolve }))
  mocks.logo.mockReturnValue(new Promise(resolve => { resolveLogo = resolve }))
  await render(false)
  expect(mocks.company).not.toHaveBeenCalled()
  await render(true)
  expect(button('打印').disabled).toBe(true)
  await click('打印')
  expect(window.print).not.toHaveBeenCalled()
  await act(async () => {
    resolveInfo({ companyName: '示例企业', companyContactLine: '客服部', companyAddress: '示例路' })
    await new Promise(resolve => setTimeout(resolve, 15))
  })
  expect(preview().textContent).toBe('示例企业客服部示例路')
  expect(button('打印').disabled).toBe(true)
  await act(async () => { resolveLogo({ url: '/logo.png' }); await new Promise(resolve => setTimeout(resolve, 15)) })
  expect(button('打印').disabled).toBe(false)
  document.querySelector('img')!.decode = () => Promise.resolve()
  await click('打印')
  expect(window.print).toHaveBeenCalledTimes(1)
})
test('不含公司字段的自定义模板无需查询公司信息', async () => {
  await render()
  expect(mocks.company).not.toHaveBeenCalled()
  expect(button('打印').disabled).toBe(false)
})
test('样式生命周期不得改写或删除其他实例持有的style', async () => {
  const other = document.createElement('style'); other.id = 'fc-order-print-style'; other.textContent = '/* other preview */'; document.head.append(other)
  await render(); expect(other.textContent).toBe('/* other preview */')
  await render(false); expect(other.isConnected).toBe(true)
})
test.each(['hidden', 'closed', 'hide-and-show'] as const)('图片decode期间%s后不能触发旧打印请求', async action => {
  await render()
  let finish!: () => void
  const image = document.querySelector('img')!
  image.decode = () => new Promise<void>(resolve => { finish = resolve })
  await click('打印')
  if (action === 'closed') { await click('关闭') } else { await render(false); if (action === 'hide-and-show') await render(true) }
  await act(async () => { finish(); await Promise.resolve() })
  expect(window.print).not.toHaveBeenCalled()
})
test('可见且解码完成后正常打印', async () => {
  await render(); const image = document.querySelector('img')!; image.decode = () => Promise.resolve()
  await click('打印'); expect(window.print).toHaveBeenCalledTimes(1)
})

test('打印阶段隐藏预览也恢复用户缩放，隐藏后不响应afterprint', async () => {
  await render(); await click('放大测试')
  act(() => window.dispatchEvent(new Event('beforeprint')))
  expect(preview().dataset.zoom).toBe('1')
  await render(false)
  expect(preview().dataset.zoom).toBe('1.5')
  act(() => window.dispatchEvent(new Event('afterprint')))
  expect(preview().dataset.zoom).toBe('1.5')
})

test('加载模板失败与空列表分开，失败可以直接重试，成功才允许打印', async () => {
  mocks.templates.mockRejectedValueOnce(new Error('503'))
  await render()
  expect(portal().textContent).toContain('模板加载失败')
  expect(portal().textContent).not.toMatch(/暂无|创建对应/)
  expect(button('打印').disabled).toBe(true)
  await click('重试')
  await settleTemplates()
  expect(preview()).toBeTruthy()
  expect(button('打印').disabled).toBe(false)
})

test('模板为空和模板异常可区分，不能打印空白模板', async () => {
  mocks.templates.mockResolvedValue([{ id: 1, isDefault: true, paperSize: 'A4', layout: { elements: [] } },
    { id: 2, invalidReason: '布局不可用' },
    { id: 3, paperSize: 'A4', layout: { elements: '[]' } },
    { id: 4, paperSize: 'A4', layout: { elements: [null] } }])
  await render()
  expect(preview()).toBeNull()
  expect(button('打印').disabled).toBe(true)
  expect(portal().textContent).toContain('修复')
})

test('只有成功得到空列表才提示创建模板', async () => {
  mocks.templates.mockResolvedValue([])
  await render()
  expect(portal().textContent).toContain('暂无可用的打印模板')
  expect(portal().textContent).not.toContain('加载失败')
})
