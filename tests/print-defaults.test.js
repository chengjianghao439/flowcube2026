'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { defaultLabelLayout } = require('../backend/src/modules/print-jobs/labelRasterDefaults')
const { renderLabel } = require('../backend/src/modules/print-jobs/labelRaster')
const { resolveLayout } = require('../backend/src/modules/print-jobs/labelGeometry')
const { decodeLabelZpl } = require('./helpers/decodeLabelZpl')
const { validateDocumentLayout } = require('../backend/src/modules/print-templates/document-layout')

const keys = { 5: 'rack_barcode', 6: 'container_code', 7: 'box_code', 8: 'product_code', 9: 'container_code', 10: 'location_barcode', 11: 'container_code', 12: 'bin_barcode' }

test('八种热敏标签共用同一默认版式，条码在 203 和 300 DPI 都能从打印内容解码', () => {
  for (const [id, key] of Object.entries(keys)) {
    const type = Number(id)
    const layout = defaultLabelLayout(type)
    const barcode = layout.elements.filter(e => e.type === 'barcode')
    assert.equal(barcode.length, 1)
    assert.equal(barcode[0].fieldKey, key)
    assert.ok(layout.elements.some(e => e.printStyle === 'badge'), id)
    assert.ok(layout.elements.some(e => e.printStyle === 'headline' || e.printStyle === 'product'), id)
    const code = `L${id}260814001283`
    const data = { [key]: code, product_name: '不锈钢缓冲铰链 110°', qty: '10.25', unit: '件',
      warehouse_name: '一号仓', task_no: 'WT26081409', rack_code: 'A-03', location_code: 'A-03-01-02',
      bin_code: 'A01', capacity_line: '容量 20 件', remark: '打包台左侧',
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

test('四种小标签按品名实际宽度换行，保留角度、型号与末尾区别，长短品名不改变条码', () => {
  const { createCanvas } = require('../backend/node_modules/@napi-rs/canvas')
  const mixed = 'NOVA max SOFTCLOSE -30°HGE隐藏式全盖阻尼铰链，快装型，左右通用，110°开启角度'
  const names = ['缓冲铰链', mixed, '轨道'.repeat(73) + '右侧加厚', 'A'.repeat(146) + '-R35',
    'AAAA aaa AAAAAAAAA -00°AAA品品品品品品品品品，品品品，品品品品，000°品品品品']
  const proto = Object.getPrototypeOf(createCanvas(1, 1).getContext('2d'))
  const original = proto.fillText
  try {
    for (const type of [6, 8, 9, 11]) for (const dpi of [203, 300]) {
      const layout = { ...defaultLabelLayout(type), dpi }
      const field = layout.elements.find(e => e.fieldKey === 'product_name')
      assert.equal(field.printStyle, 'product')
      const dots = dpi / 25.4
      const code = 'K' + type + '260913001246'
      let shortSize
      for (const name of names) {
        const lines = new Map()
        proto.fillText = function (text, x, y, ...rest) {
          const transform = this.getTransform()
          const baseline = transform.f + y * transform.d
          if (baseline > field.y * dots && baseline < (field.y + field.height) * dots) {
            const m = this.measureText(text)
            const origin = x * transform.a + transform.e
            assert.ok(origin - m.actualBoundingBoxLeft * transform.a >= field.x * dots - 1)
            assert.ok(origin + m.actualBoundingBoxRight * transform.a <= (field.x + field.width) * dots + 1)
            assert.ok(baseline - m.actualBoundingBoxAscent >= field.y * dots - 1)
            assert.ok(baseline + m.actualBoundingBoxDescent <= (field.y + field.height) * dots + 1)
            lines.set(baseline, { text, size: parseFloat(this.font) })
          }
          return original.call(this, text, x, y, ...rest)
        }
        const data = { [keys[type]]: code, product_name: name, qty: '103.50', unit: '套',
          spec: 'HD-0350-X2 / 110° 35 mm', color: '镍色', sale_order_no: 'SL20261213001' }
        const result = renderLabel({ layout, data })
        assert.equal(decodeLabelZpl(result.zpl), code)
        const blocks = [...lines.values()]
        const output = blocks.map(b => b.text).join(' ')
        assert.equal(output.replace(/\s/g, ''), name.replace(/\s/g, ''), `${type} / ${dpi} / ${output}`)
        if (name === names[0]) {
          assert.equal(blocks.length, 1)
          shortSize = blocks[0].size
        }
        if (name === mixed) {
          assert.match(output, /SOFTCLOSE -30°HGE/)
          assert.match(output, /110°/)
          assert.ok(blocks[0].size < shortSize && blocks[0].size >= 3 * dots)
          assert.ok(blocks.every(b => !/^[，、。°）]/.test(b.text)))
        }
      }
    }
  } finally { proto.fillText = original }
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

test('三种单据和八种标签的默认字段均在纸内、不互相遮挡，保留原值字段', () => {
  const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')
  assert.throws(() => builtinLayout(4), /未知打印模板类型/)
  for (const type of [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12]) {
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
    const logos = elements.filter(e => e.type === 'image')
    assert.equal(logos.length, 1)
    assert.equal(logos[0].fieldKey, 'companyLogo')
    assert.deepEqual([logos[0].x, logos[0].y, logos[0].width, logos[0].height], [154, 0, 42, 9])
    assert.ok(logos[0].x > elements.find(e => e.type === 'title').x)
    assert.ok(!Object.hasOwn(logos[0], 'src'))
    for (const key of ['companyName', 'companyContactLine', 'companyAddress']) {
      const field = elements.find(el => el.fieldKey === key)
      assert.ok(field && field.y >= logos[0].y + logos[0].height)
      assert.equal(field.showLabel, false)
    }
    const table = elements.find(el => el.type === 'table')
    assert.equal(elements.filter(el => el.printStyle === 'signature').length, 0)
    const field = key => elements.find(el => el.fieldKey === key)
    assert.equal(field('operator').label, type === 1 ? '制单人' : '经办人')
    assert.equal(field('title').fontSize, 22)
    assert.equal(field('divider').y, 38)
    assert.ok(field('operator').y + field('operator').height <= field('divider').y)
    assert.equal(elements.filter(el => el.fieldKey === 'remark').length, 1)
    assert.equal(field('remark').y + field('remark').height, table.y)
    assert.equal(field('remark').width, table.width)
    assert.equal(field('remark').labelStyle, 'inline')
    assert.equal(Boolean(field('warehouseName')), type === 2)
    if (field('customerName')) assert.equal(field('customerName').width, table.width)
    if (field('returnParty')) assert.equal(field('returnParty').width, table.width)
    if (type === 1) {
      assert.ok(field('remark').y > field('receiverAddress').y)
      assert.deepEqual(elements.filter(el => el.y > table.y).map(el => el.fieldKey), ['totalAmount', 'discountAmount', 'netAmount'])
    }
    assert.ok(table.tableColumnWidths.name >= 64)
    assert.equal(Object.values(table.tableColumnWidths).reduce((s, x) => s + x, 0), table.width)
    assert.ok(table.tableColumns.includes('price'))
    assert.ok(elements.some(e => e.fieldKey === 'totalAmount'))
    assert.equal(elements.some(e => e.fieldKey === 'discountAmount'), type === 1)
    assert.equal(elements.some(e => e.fieldKey === 'netAmount'), type === 1)
  }
})

test('小满未保存和已保存都使用销售或采购订单格式，Excel 价格仍是数值，长 PDF 可续页', async () => {
  const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')
  const { resolveTemplate, buildDraftXlsxBuffer, buildDraftPdfBuffer, buildExportFilename } = require('../backend/src/modules/assistant/draft-export')
  const { Workbook } = require('../backend/node_modules/exceljs')
  for (const orderType of ['sale', 'purchase']) {
    const type = orderType === 'sale' ? 1 : 2
    const line = { productCode: 'H003', productName: '快装铰链', spec: '35 mm', color: '镍色', unit: '只', qty: 10, unitPrice: 9.1234, lineAmountCents: 9123 }
    const section = { title: orderType === 'sale' ? '销售草稿' : '采购草稿', counterpartyName: '模拟往来单位',
      remark: '分装两箱', expectedDate: '2026-08-21', warehouseName: '样品仓', totalCents: 9123, lines: [line] }
    const model = { orderType, operatorName: '样张员', revision: 3, builtAt: '2026-08-18T03:00:00.000Z', sections: [section] }
    const tpl = resolveTemplate(model, null)
    assert.deepEqual(tpl.layout, builtinLayout(type))
    const wb = new Workbook()
    const company = { companyName: '样张公司', companyContactLine: '客服　0000', companyAddress: '示例路 1 号' }
    await wb.xlsx.load(await buildDraftXlsxBuffer(model, tpl, undefined, async () => company))
    const sheet = wb.worksheets[0]
    const values = []
    sheet.eachRow(row => { values.push(row.values) })
    const orderTitle = orderType === 'sale' ? '销售订单' : '采购订单'
    assert.equal(values[0][1], orderTitle)
    assert.equal(sheet.name, orderTitle)
    assert.equal(buildExportFilename(model, tpl), `${orderTitle}_模拟往来单位_20260818`)
    assert.equal(buildExportFilename({ ...model, orderNo: 'REAL-37' }, tpl), `${orderTitle}_REAL-37_模拟往来单位_20260818`)
    assert.ok(values[1].includes('单据编号：'))
    assert.ok(values[2].includes('单据日期：2026-08-18'))
    assert.doesNotMatch(values.flat().join(' '), /草稿|待确认|已保存|第 3 版|undefined/)
    for (const value of Object.values(company)) assert.ok(values.slice(1, 4).flat().includes(value))
    assert.match(sheet.headerFooter.oddFooter, /第 &P 页.*共 &N 页/)
    const heading = sheet.getRows(1, sheet.rowCount).find(row => row.values.includes('商品名称'))?.number
    assert.ok(heading > 2)
    assert.equal(sheet.pageSetup.printTitlesRow, `1:${heading}`)
    assert.equal(sheet.pageSetup.paperSize, 9)
    assert.equal(sheet.pageSetup.fitToHeight, 0)
    sheet.eachRow(row => row.eachCell(cell => {
      for (const color of [cell.font?.color?.argb, cell.fill?.fgColor?.argb].filter(Boolean)) {
        assert.match(color, /^FF([0-9A-F]{2})\1\1$/i, '订单文字和底纹仅用灰阶')
      }
    }))
    const product = values.find(row => row.includes('H003'))
    assert.ok(product.includes('快装铰链\n35 mm · 镍色'))
    assert.ok(product.includes(9.1234) && product.includes(91.23))
    const header = values.slice(0, values.findIndex(row => row.includes('商品名称'))).flat()
    assert.ok(header.includes(orderType === 'sale' ? '制单人：样张员' : '经办人：样张员'))
    assert.ok(header.includes('备注：分装两箱'))
    assert.equal(values.filter(row => row.some(v => String(v).includes('金额：'))).length, orderType === 'sale' ? 3 : 1)
    assert.ok(!values.flat().some(v => ['制单', '复核', '客户确认', '供应商确认'].includes(v)))
    if (orderType === 'sale') {
      assert.ok(header.includes('客户名称：模拟往来单位'))
      assert.ok(header.includes('收货人：') && header.includes('收货地址：') && header.includes('联系电话：'))
      assert.ok(values.flat().includes('商品金额：¥91.23') && values.flat().includes('折扣金额：¥0.00'))
      assert.ok(values.flat().includes('订单金额：¥91.23'))
      assert.doesNotMatch(values.flat().join(' '), /仓库|样品仓/)
    } else {
      assert.ok(header.includes('供应商：模拟往来单位'))
      assert.ok(header.includes('预计到货：2026-08-21'))
      assert.ok(values.flat().includes('合计金额：¥91.23'))
      assert.ok(header.includes('入库仓库：样品仓'))
    }
    assert.equal(sheet.pageSetup.fitToWidth, 1)
    const saved = new Workbook()
    await saved.xlsx.load(await buildDraftXlsxBuffer({ ...model, orderNo: 'REAL-37', state: 'succeeded' }, tpl))
    const top = saved.worksheets[0].getRows(1, 6).flatMap(row => row.values)
    assert.ok(top.includes('单据编号：REAL-37'))
    assert.equal(saved.worksheets[0].getCell('A1').value, orderTitle)
    assert.doesNotMatch(top.join(' '), /草稿|已保存|待确认/)
    const edited = structuredClone(tpl)
    edited.layout.elements.find(el => el.fieldKey === 'remark').label = '保留原稿'
    const kept = new Workbook()
    await kept.xlsx.load(await buildDraftXlsxBuffer(model, edited))
    assert.ok(kept.worksheets[0].getRows(1, 10).some(row => row.values.some(v => String(v).startsWith('保留原稿：'))))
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

test('小满导出的订单只嵌入公司设置的图片，横版、方形等比，未配置、图片失效、删除标识字段仍能正常导出', async () => {
  const { buildDraftXlsxBuffer, buildDraftPdfBuffer, resolveTemplate } = require('../backend/src/modules/assistant/draft-export')
  const { Workbook } = require('../backend/node_modules/exceljs')
  const { createCanvas } = require('../backend/node_modules/@napi-rs/canvas')
  const model = { orderType: 'sale', sections: [{ counterpartyName: '甲方' }, { counterpartyName: '乙方' }] }
  const template = resolveTemplate(model)
  const without = { ...template, layout: { elements: template.layout.elements.filter(el => el.fieldKey !== 'companyLogo') } }
  async function read(tpl, loader) {
    const workbook = new Workbook()
    await workbook.xlsx.load(await buildDraftXlsxBuffer(model, tpl, loader))
    return workbook.worksheets.map(sheet => sheet.getImages())
  }
  let reads = 0
  for (const aspect of [4, 1]) {
    const image = createCanvas(60 * aspect, 60)
    const ctx = image.getContext('2d')
    ctx.fillStyle = '#DA5544'
    ctx.fillRect(0, 0, image.width, image.height)
    const source = image.toDataURL(aspect === 4 ? 'image/png' : 'image/webp')
    const loader = async () => { reads++; return source }
    const sheets = await read(template, loader)
    for (const images of sheets) {
      assert.equal(images.length, 1)
      const { width, height } = images[0].range.ext
      assert.ok(width > 0 && height > 0 && Math.abs(width / height - aspect) < 0.01)
    }
    assert.equal(sheets[0][0].imageId, sheets[1][0].imageId)
    assert.deepEqual(await read(without, loader), [[], []])
    const blank = await buildDraftPdfBuffer(model, template)
    assert.notDeepEqual(await buildDraftPdfBuffer(model, template, loader), blank)
  }
  assert.equal(reads, 4, '每个文件最多读取一次，删除图片字段不查 Logo')
  for (const invalid of ['', 'file:///somewhere', 'https://example.invalid/a.png', 'data:image/png;base64,PGh0bWw+', 'data:image/svg+xml;base64,PHN2Zy8+']) {
    assert.deepEqual(await read(template, async () => invalid), [[], []])
  }
  assert.deepEqual(await read(template, async () => { throw new Error('图像暂时不可用') }), [[], []])
})

test('多页 PDF 在本次导出内复用画布，销售与采购并发生成时互不污染', async () => {
  const Module = require('node:module')
  const filename = require.resolve('../backend/src/modules/assistant/draft-export')
  const canvas = require('../backend/node_modules/@napi-rs/canvas')
  const created = []
  const original = canvas.createCanvas
  const { buildDraftPdfBuffer, resolveTemplate } = require(filename)
  const models = ['sale', 'purchase'].map(orderType => ({
    orderType, operatorName: '样张员', revision: 1, builtAt: '2026-08-18T03:00:00.000Z',
    sections: [{ title: orderType, counterpartyName: '合成单位', totalCents: 39000,
      lines: Array.from({ length: 39 }, (_, i) => ({ productCode: orderType + i, productName: '演示商品' + i,
        unit: '件', qty: 1, unitPrice: 10, lineAmountCents: 1000 })) }],
  }))
  const expected = []
  for (const model of models) expected.push(await buildDraftPdfBuffer(model, resolveTemplate(model, null)))
  const fresh = new Module(filename, module)
  fresh.filename = filename
  const load = Module.createRequire(filename)
  fresh.require = name => name === '@napi-rs/canvas' ? {
    ...canvas,
    createCanvas(w, h, ...args) {
      if (w > 1 && h > 1) created.push([w, h])
      return original(w, h, ...args)
    },
  } : load(name)
  fresh._compile(require('node:fs').readFileSync(filename, 'utf8'), filename)
  const actual = await Promise.all(models.map(m => fresh.exports.buildDraftPdfBuffer(m, resolveTemplate(m, null))))
  assert.equal(created.length, 2)
  for (const [i, pdf] of actual.entries()) {
    assert.ok(Number(pdf.toString('latin1', 0, 500).match(/\/Count (\d+)/)?.[1]) >= 2)
    assert.ok(pdf.equals(expected[i]))
  }
})
