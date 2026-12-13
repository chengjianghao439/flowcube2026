'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { defaultLabelLayout } = require('../backend/src/modules/print-jobs/labelRasterDefaults')
const { renderLabel } = require('../backend/src/modules/print-jobs/labelRaster')
const { resolveLayout } = require('../backend/src/modules/print-jobs/labelGeometry')
const { decodeLabelZpl } = require('./helpers/decodeLabelZpl')
const { validateDocumentLayout } = require('../backend/src/modules/print-templates/document-layout')

const keys = { 5: 'rack_barcode', 6: 'container_code', 7: 'box_code', 8: 'product_code', 9: 'container_code', 10: 'location_barcode', 11: 'container_code' }

test('七种热敏标签共用同一默认版式，条码在 203 和 300 DPI 都能从打印内容解码', () => {
  for (const [id, key] of Object.entries(keys)) {
    const type = Number(id)
    const layout = defaultLabelLayout(type)
    const barcode = layout.elements.filter(e => e.type === 'barcode')
    assert.equal(barcode.length, 1)
    assert.equal(barcode[0].fieldKey, key)
    assert.ok(layout.elements.some(e => e.printStyle === 'badge'), id)
    assert.ok(layout.elements.some(e => e.printStyle === 'headline'), id)
    const code = `L${id}260814001283`
    const data = { [key]: code, product_name: '不锈钢缓冲铰链 110°', qty: '10.25', unit: '件',
      warehouse_name: '一号仓', task_no: 'WT26081409', rack_code: 'A-03', location_code: 'A-03-01-02',
      customer_name: '北宁家具', sale_order_no: 'SL26081415', spec: 'S-110', zone: '五金区', name: '主通道' }
    for (const dpi of [203, 300]) {
      const out = renderLabel({ layout: { ...layout, dpi }, data })
      assert.equal(out.widthMm, 75)
      assert.equal(out.heightMm, 50)
      assert.equal(decodeLabelZpl(out.zpl), code)
      assert.equal(renderLabel({ layout: { ...layout, dpi }, data, preview: false }).zpl, out.zpl)
    }
    layout.elements.length = 0
    assert.ok(defaultLabelLayout(type).elements.length)
  }
})

test('库存与取货默认标签仅精简数量末尾的零，不重写品号', () => {
  for (const type of [6, 11]) {
    for (const [qty, expected] of [['120.00', '120'], ['0.50', '0.5'], ['0.01', '0.01'], ['0.00', '0']]) {
      const { primitives } = resolveLayout(defaultLabelLayout(type), { qty, product_code: '001.00' }, 'thermal75')
      assert.ok(primitives.some(p => p.text === expected))
      assert.ok(primitives.some(p => p.text === '001.00'))
    }
  }
})

test('四种单据和七种标签的默认字段均在纸内、不互相遮挡，保留原值字段', () => {
  const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')
  for (let type = 1; type <= 11; type++) {
    const layout = builtinLayout(type)
    const { elements } = layout
    assert.equal(new Set(elements.map(e => e.id)).size, elements.length)
    for (const [i, e] of elements.entries()) {
      assert.ok(e.x >= 0 && e.y >= 0 && e.width > 0 && e.height > 0)
      assert.ok(e.x + e.width <= (type < 5 ? 210 : 75) && e.y + e.height <= (type < 5 ? 281 : 50), e.id)
      for (const f of elements.slice(0, i)) {
        assert.ok(e.x + e.width <= f.x || f.x + f.width <= e.x || e.y + e.height <= f.y || f.y + f.height <= e.y,
          `${e.id} / ${f.id}`)
      }
    }
    if (type > 4) {
      assert.deepEqual(layout, defaultLabelLayout(type))
      assert.ok(!elements.some(e => e.fieldKey === 'price'))
      continue
    }
    validateDocumentLayout(layout)
    const table = elements.find(el => el.type === 'table')
    assert.equal(Object.values(table.tableColumnWidths).reduce((s, x) => s + x, 0), table.width)
    assert.equal(table.tableColumns.includes('price'), type !== 4)
    assert.equal(elements.some(e => e.fieldKey === 'totalAmount'), type !== 4)
    assert.equal(elements.some(e => e.fieldKey === 'discountAmount'), type === 1)
    assert.equal(elements.some(e => e.fieldKey === 'netAmount'), type === 1)
  }
})

test('小满销售与采购草稿沿用同一套默认字段，Excel 价格仍是数值，长 PDF 可续页', async () => {
  const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')
  const { resolveTemplate, buildDraftXlsxBuffer, buildDraftPdfBuffer } = require('../backend/src/modules/assistant/draft-export')
  const { Workbook } = require('../backend/node_modules/exceljs')
  for (const orderType of ['sale', 'purchase']) {
    const type = orderType === 'sale' ? 1 : 2
    const line = { productCode: 'H003', productName: '快装铰链', spec: '35 mm', color: '镍色', unit: '只', qty: 10, unitPrice: 9.1234, lineAmountCents: 9123 }
    const section = { counterpartyName: '模拟往来单位', warehouseName: '样品仓', totalCents: 9123, lines: [line] }
    const model = { orderType, revision: 3, builtAt: '2026-08-18T03:00:00.000Z', sections: [section] }
    const tpl = resolveTemplate(model, null)
    assert.deepEqual(tpl.layout, builtinLayout(type))
    const wb = new Workbook()
    await wb.xlsx.load(await buildDraftXlsxBuffer(model, tpl))
    const sheet = wb.worksheets[0]
    const values = []
    sheet.eachRow(row => { values.push(row.values) })
    assert.match(String(values[0][1]), /订单（草稿）/)
    assert.ok(values[0].some(v => String(v).includes('草稿-v3')))
    const product = values.find(row => row.includes('H003'))
    assert.ok(product.includes('快装铰链\n35 mm · 镍色'))
    assert.ok(product.includes(9.1234) && product.includes(91.23))
    assert.ok(values.at(-1).includes('复核'))
    assert.equal(sheet.pageSetup.fitToWidth, 1)
    const longProduct = {
      ...line, productName: '加厚型全拉出三节缓冲导轨（左右一对，适用于厨房高柜及超宽抽屉）',
      productCode: 'SLIDE-LEFT-RIGHT-HEAVY-650MM',
    }
    const long = new Workbook()
    await long.xlsx.load(await buildDraftXlsxBuffer({ ...model, sections: [{ ...section, lines: [longProduct] }] }, tpl))
    const detailRow = long.worksheets[0].getRows(1, long.worksheets[0].rowCount)
      .find(row => row.getCell(2).value === longProduct.productCode)
    assert.ok(detailRow)
    assert.ok(detailRow.height >= 52, '长品名、型号和颜色不得锁在两行内')
    assert.equal(detailRow.getCell(2).alignment.wrapText, true)
    assert.equal(detailRow.getCell(3).value, longProduct.productName + '\n35 mm · 镍色')
    assert.equal(detailRow.getCell(6).value, line.unitPrice)
    const pdf = await buildDraftPdfBuffer({ ...model, sections: [{ ...section, lines: Array(39).fill(line), totalCents: 39 * 9123 }] }, tpl)
    assert.equal(pdf.toString('ascii', 0, 5), '%PDF-')
    const pages = Number(pdf.toString('latin1', 0, 500).match(/\/Count (\d+)/)?.[1])
    assert.ok(pages >= 2 && pages <= 4)
    const custom = { ...tpl, name: '自定义版', layout: { elements: [{ ...tpl.layout.elements[0], label: '专用抬头' }] } }
    assert.equal(resolveTemplate(model, custom), custom)
  }
})
