// @vitest-environment jsdom
import { act } from 'react'
import { parse } from 'postcss'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import type { SaleOrder } from '@/types/sale'
import { mapSaleOrderToPrint, mapReturnOrderToPrint, mapInboundTaskToPrint, mapPurchaseOrderToPrint } from '@/lib/orderPrintData'
import { resolveLayout } from '@/lib/labelGeometry'
import type { PurchaseOrder } from '@/types/purchase'
import { defaultPreviewElements } from '@/lib/printTemplatePreview'
import type { InboundTask } from '@/types/inbound-tasks'
import { PRINT_DEFAULTS } from '@/generated/printDefaults'
import type { TemplateElement } from '@/types/print-template'
import TemplateRenderer from './TemplateRenderer'
import { continuationCss } from './printPaper'

const row = { productCode: 'HG-01', productName: '缓冲铰链', spec: '35mm', color: '镍色', unit: '只', quantity: 2, unitPrice: 9.8, amount: 19.60 }

test('桌面仅在屏幕上锁定视口高度，多页订单和发货清单可完整打印', () => {
  const locked = new Set<string>()
  const appCss = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../index.css'), 'utf8')
  parse(appCss).walkRules(rule => {
    const targets = rule.selectors.filter(selector => /^(?:html|body):has\(\.desktop-shell-sample\)$/.test(selector))
    if (!targets.length) return
    rule.walkDecls(/^(?:height|overflow|overflow-y)$/, decl => {
      if (!['100%', '100vh', '100dvh', 'hidden', 'clip'].includes(decl.value)) return
      const media = rule.parent
      expect(media?.type === 'atrule' && media.name === 'media' && media.params).toBe('screen')
      for (const target of targets) locked.add(target)
    })
  })
  expect(locked.size).toBe(2)
})

function page(type: 1 | 2 | 3, data: Record<string, string>, elements: TemplateElement[] = PRINT_DEFAULTS[type]) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    act(() => root.render(<TemplateRenderer layout={{ elements }} paperSize="A4" data={data} items={[row]} />))
    return host.cloneNode(true) as HTMLDivElement
  } finally { act(() => root.unmount()) }
}

test.each([1, 2, 3] as const)('单据 %i 换到 A6，给序号、单位留出完整两字的空间，A4 保持原来的间距', type => {
  const compact = page(type, {}, defaultPreviewElements(type, 105, 148))
  for (const header of ['序号', '单位']) {
    const find = (p: HTMLElement) => Array.from(p.querySelectorAll('th')).find(c => c.textContent === header)!
    const cell = find(compact)
    expect(cell.style.paddingLeft).toBe('0px')
    expect(cell.style.paddingRight).toBe('0px')
    expect(find(page(type, {})).style.paddingRight).toBe('0.34em')
  }
})

test('普通与出厂单据都保留自定义标题，取消标识和收货、退货类型随实际单据变化', () => {
  for (const style of ['document', undefined] as const) {
    const elements = defaultPreviewElements(3)
    const title = elements.find(el => el.type === 'title')!
    title.printStyle = style
    expect(page(3, { title: '销售退货单' }, elements).textContent).toContain('销售退货单')
    title.label = '门店确认联'
    const html = page(3, { title: '采购退货单（已取消）' }, elements).textContent
    expect(html).toContain('门店确认联（已取消）')
    expect(html).not.toContain('采购退货单')
  }
  expect(page(2, { title: '收货订单', documentKind: 'receipt' }).textContent).toContain('收货订单')
})

test.each([1,2,3] as const)('单据 %i 的新建模板与出厂版式同步，编辑不会污染默认数据', type => {
  const a = defaultPreviewElements(type)
  expect(a).toEqual(PRINT_DEFAULTS[type])
  a[0].x = 89
  a.find(e => e.type === 'table')!.tableColumns!.push('remark')
  expect(defaultPreviewElements(type)).toEqual(PRINT_DEFAULTS[type])
  expect(a).not.toEqual(PRINT_DEFAULTS[type])
})

test.each([1,2,3] as const)('默认 A4 单据 %i 的独立抬头跟随公司标识，缺图或移除时不擅自填图', type => {
  const data = { title: '单据样例', orderNo: 'DOC-01', companyLogo: '/api/settings/logo/image?v=3',
    companyName: '测试有限公司', companyContactLine: '客服部　0000 1234', companyAddress: '样例路 16 号' }
  const branded = page(type, data)
  const heading = branded.querySelector('[data-print-letterhead]')!
  expect(heading.textContent).toContain('DOC-01')
  expect(heading.querySelector('img')?.getAttribute('src')).toBe(data.companyLogo)
  for (const value of [data.companyName, data.companyContactLine, data.companyAddress]) expect(heading.textContent).toContain(value)
  for (const styled of branded.querySelectorAll<HTMLElement>('[style]')) {
    for (const match of styled.style.cssText.matchAll(/rgba?\((\d+), (\d+), (\d+)/g)) {
      expect(new Set(match.slice(1)).size).toBe(1)
    }
  }
  expect(heading.querySelector('img')?.style.objectFit).toBe('contain')
  expect(branded.querySelectorAll('img')).toHaveLength(1)
  expect(page(type, { ...data, companyLogo: '' }).querySelector('img')).toBeNull()
  const custom = page(type, data, PRINT_DEFAULTS[type].filter(el => el.type !== 'image'))
  expect(custom.querySelector('img')).toBeNull()
  expect(custom.querySelector('[data-print-letterhead]')).toBeNull()
})

test.each(['purchase','sale'] as const)('退货单 %s 直接使用详情里的退货号和对应往来方', type => {
  const r = mapReturnOrderToPrint({ returnNo: 'RT-42', type, supplierName: '供应甲', customerName:'客户乙', totalAmount:19.6, items:[row] })
  const view = page(3,r.data)
  expect(r.data.orderNo).toBe('RT-42')
  expect(view.textContent).toContain(type === 'sale' ? '客户乙' : '供应甲')
  expect(view.textContent).not.toContain(type === 'sale' ? '供应甲' : '客户乙')
  expect(view.textContent).toContain('¥19.60')
  expect(view.textContent).toContain('缓冲铰链')
})

test('收货不印金额或空合计，同时保留正常采购和用户自定字段', () => {
  const r=mapInboundTaskToPrint({ taskNo:'IN-14',supplierName:'江南五金',items:[] } as unknown as InboundTask)
  const receipt = page(2, r.data)
  expect(receipt.textContent).not.toMatch(/单价|金额|合计|¥/)
  expect(receipt.textContent).toContain('HG-01')
  expect(page(2,{title:'采购订单',totalAmount:'¥19.60'}).textContent).toContain('合计金额')
  const old=PRINT_DEFAULTS[2].map(e=>({...e,printStyle:undefined}))
  expect(page(2,r.data,old).textContent).toContain('单价')
})

test('销售单只有一处金额汇总，保留折扣和折后金额，明细型号和颜色单独成行', () => {
  const p=page(1,{title:'销售订单',totalAmount:'¥19.60',discountAmount:'¥0.60',netAmount:'¥19.00'})
  expect(p.querySelectorAll('[data-print-item]')).toHaveLength(1)
  const last = p.querySelector('[data-print-last-group]')!
  expect(last.querySelector('[data-print-item]')?.textContent).toContain('HG-01')
  expect(last.textContent).toContain('¥19.00')
  expect(last.querySelectorAll('[data-print-signature]')).toHaveLength(0)
  expect(p.textContent).toContain('35mm · 镍色')
  expect(p.textContent).toContain('订单金额')
  expect(p.textContent).toContain('¥19.00')
  expect(p.querySelector('[data-print-signature]')).toBeNull()
})

test('销售单把制单人放入抬头，白底客户信息不显示仓库，备注只出现在明细前', () => {
  const p = page(1, { title: '销售订单', operator: '样张员', customerName: '甲方', warehouseName: '主仓', remark: '分箱装运' })
  const field = (key: string) => p.querySelector<HTMLElement>(`[data-party-print-field="${key}"]`)!
  expect(p.querySelector('[data-print-letterhead]')?.textContent).toContain('制单人样张员')
  expect(p.textContent).not.toMatch(/经办人|复核|客户确认/)
  expect(field('customerName').style.background).toBe('')
  expect(field('warehouseName')).toBeNull()
  expect(p.textContent).not.toContain('主仓')
  expect(field('remark').textContent).toContain('分箱装运')
  expect(p.querySelectorAll('[data-party-print-field="remark"]')).toHaveLength(1)
  expect(field('remark').compareDocumentPosition(p.querySelector('[data-print-detail]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(p.querySelector('[data-print-last-group]')?.textContent).not.toMatch(/备注|制单人/)
})

test.each([2, 3] as const)('单据 %i 与销售单共用抬头、明细前备注和白底资料，保留业务岗位及仓库', type => {
  const p = page(type, { operator: '张先生', supplierName: '供应方', customerName: '甲方', returnParty: '甲方',
    warehouseName: '内部仓', remark: '分箱装运' })
  expect(p.querySelector('[data-print-letterhead]')?.textContent).toContain('经办人张先生')
  expect(p.querySelector('[data-print-flow-remark]')?.textContent).toContain('分箱装运')
  expect(p.querySelector('[data-print-signature]')).toBeNull()
  expect(p.textContent?.includes('内部仓')).toBe(type !== 3)
  for (const field of p.querySelectorAll<HTMLElement>('[data-party-print-field]')) expect(field.style.background).toBe('')
})

test('采购日期和预计到货日期分别取创建时间和开单填写值，空预计日期不借用创建时间', () => {
  const order = { createdAt: '2026-12-10 10:00:00', expectedDate: '2026-12-20', warehouseName: '南仓', remark: '整箱' }
  const view = (expectedDate?: string) => page(2, mapPurchaseOrderToPrint({ ...order, expectedDate } as PurchaseOrder).data)
  const p = view(order.expectedDate)
  expect(p.querySelector('[data-print-letterhead]')?.textContent).toContain('单据日期2026-12-10')
  expect(p.textContent).toContain('预计到货2026-12-20')
  expect(p.textContent).toContain('入库仓库南仓')
  expect(p.textContent).toContain('备注整箱')
  expect(view().textContent).not.toContain('预计到货')
})

test('收货订单的采购单号、备注和应到数量来自不同字段，既不臆测来源也不输出金额', () => {
  const receipt = (purchaseOrderNo?: string) => mapInboundTaskToPrint({ taskNo: 'IN-19', purchaseOrderNo,
    remark: '分两车到货', items: [{ ...row, orderedQty: 18, receivedQty: 2 }] } as unknown as InboundTask)
  const order = receipt('PO-01')
  const p = page(2, order.data)
  expect(p.textContent).toContain('采购单号PO-01')
  expect(p.textContent).toContain('备注分两车到货')
  expect(p.textContent).toContain('应到数量')
  expect(order.items[0].quantity).toBe(18)
  expect(p.textContent).not.toMatch(/单价|金额|预计到货|制单人/)
  expect(p.querySelector('[data-print-last-group]')).toBeNull()
  expect(page(2, receipt().data).textContent).not.toMatch(/混合采购|采购单号|预计到货/)
  const mixed = mapInboundTaskToPrint({ taskNo: 'IN-20', purchaseOrderId: null, purchaseOrderNo: null,
    items: ['PO-01', 'PO-02'].map(purchaseOrderNo => ({ ...row, purchaseOrderNo })) } as unknown as InboundTask)
  expect(page(2, mixed.data).textContent).toContain('混合采购')
  expect(page(2, mixed.data).textContent).not.toMatch(/备注|预计到货/)
})

test('仓库任务单退出模板，原有标签编号不顺延', () => {
  expect(Object.keys(PRINT_DEFAULTS).map(Number)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12])
  expect(defaultPreviewElements(7).some(el => el.fieldKey === 'box_code')).toBe(true)
})

test('自定义单据仍可使用仓库、旧底色和签名字段', () => {
  const elements = defaultPreviewElements(1)
  const field = elements.find(el => el.fieldKey === 'customerName')!
  elements.push({ ...field, id: 'myWarehouse', labelStyle: undefined, fieldKey: 'warehouseName', label: '自定义仓库' },
    { ...field, id: 'mySignature', fieldKey: 'signature1', label: '签字', printStyle: 'signature', y: 210 })
  const custom = page(1, { warehouseName: '保留仓' }, elements)
  expect(custom.querySelector<HTMLElement>('[data-party-print-field="warehouseName"]')?.style.background).toBeTruthy()
  expect(custom.textContent).toContain('自定义仓库保留仓')
  expect(custom.querySelector('[data-print-signature]')?.textContent).toBe('签字')
})

test('独占整行且贴着明细的备注可以向下展开，移入其他区域后保留画布位置', () => {
  const remark = '按货号装箱。\n请标明楼层。\n送货前电话联系。\n尾箱单独核对。'
  const elements = defaultPreviewElements(1)
  const flow = page(1, { remark }, elements).querySelector<HTMLElement>('[data-print-flow-remark]')!
  expect(flow.textContent).toContain(remark)
  expect(flow.style.minHeight).toBeTruthy()
  expect(flow.style.height).toBe('')
  const note = elements.find(el => el.fieldKey === 'remark')!
  note.width -= 1
  const moved = page(1, { remark }, elements)
  expect(moved.querySelector('[data-print-flow-remark]')).toBeNull()
  expect(moved.querySelector('[data-party-print-field="remark"]')?.textContent).toContain(remark)
})

test('续页只接收系统单号，单号不可混入样式', () => {
  expect(continuationCss('SL20261213-01')).toBe('')
  vi.stubGlobal('CSSMarginRule', class {})
  try {
    expect(continuationCss('SL20261213-01')).toContain('counter(pages)')
    expect(continuationCss('SL20261213-01')).toContain('第')
    expect(continuationCss('SL20261213-01')).toContain('共')
    expect(continuationCss('SL20261213-01')).not.toContain(':first')
    expect(continuationCss('SL20261213-01')).toContain('SL20261213-01')
    expect(continuationCss('foo"; } body {color:red}')).toBe('')
    expect(continuationCss('')).toBe('')
  } finally { vi.unstubAllGlobals() }
})

test('采购单价保留换算后的小数，收货信息缺失时留出手写位置', () => {
  const result = mapPurchaseOrderToPrint({ items: [{ ...row, unitPrice: 0.01234567 }] } as unknown as PurchaseOrder)
  expect(result.items[0].priceText).toBe('¥0.01234567')
  const p = page(1, { title: '销售订单', receiverName: '张师傅' })
  expect(p.querySelectorAll('[data-print-write-in]')).toHaveLength(2)
  expect(p.querySelector('[data-party-print-field="receiverName"] [data-print-write-in]')).toBeNull()
})

test('标签数量去掉多余的小数零，原始编码和自定义模板不作格式转换', () => {
  const testLayout = (qty: string) => resolveLayout({ elements: PRINT_DEFAULTS[6] }, { qty, product_code: '120.00' }, 'thermal75')
    .primitives.flatMap(p => p.kind === 'text' ? [p.text] : [])
  expect(testLayout('120.00')).toEqual(['库存', '120', '120.00'])
  expect(testLayout('0.50')).toContain('0.5')
  const el = { ...PRINT_DEFAULTS[6].find(e => e.fieldKey === 'qty')!, printStyle: undefined }
  expect(resolveLayout({ elements: [el] }, { qty: '120.00' }, 'thermal75').primitives[0]).toMatchObject({ text: '120.00' })
})

test('销售退货打印沿用详情的预计和实际净冲减口径，历史金额不自行舍入', () => {
  const order = { type: 'sale', returnNo: 'RT-42', moneyModel: 'ordinary-net-v1' as const,
    status: 2, amountBasis: 'estimated_net' as const, totalAmount: 0.005, items: [{ ...row, amount: 0.005 }] }
  const old = mapReturnOrderToPrint(order)
  expect(old.data.totalAmount).toBe('¥0.0050（待核）')
  expect(old.items[0].amountText).toBe('¥0.0050（待核）')
  expect(page(3, old.data).textContent).toContain('预计净冲减')
  const done = mapReturnOrderToPrint({ ...order, totalAmount: 0.01, amountBasis: 'executed_net', status: 3, cashPolicy: 'cash-cents-v1', moneyPrecision: 2 })
  expect(done.data.totalAmount).toBe('¥0.01')
  expect(page(3, done.data).textContent).toContain('实际净冲减')
})

test('分批调量的标准销售单区分原折扣与成交净额，保留自定义标签和模板', () => {
  const data = mapSaleOrderToPrint({ totalAmount: 180, discountAmount: 3, frozenNetAmount: 177.30,
    shippedNetAmount: 118.20, unshippedNetAmount: 59.10, items: [] } as unknown as SaleOrder).data
  const before = JSON.stringify(PRINT_DEFAULTS[1])
  const sale = page(1, data)
  for (const part of ['商品金额', '¥180.00', '原折扣', '¥3.00', '成交净额', '¥177.30']) {
    expect(sale.textContent).toContain(part)
  }
  expect(sale.textContent).not.toContain('¥177.00')
  const custom = PRINT_DEFAULTS[1].map(el => el.fieldKey === 'netAmount' ? { ...el, label: '双方确认净额' } : el)
  expect(page(1, data, custom).textContent).toContain('双方确认净额')
  expect(JSON.stringify(PRINT_DEFAULTS[1])).toBe(before)
})
