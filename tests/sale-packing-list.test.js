'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')

const root = path.resolve(__dirname, '..')
const AppError = require('../backend/src/utils/AppError')
const { buildPackingListWorkbook } = require('../backend/src/utils/excelExport')

function loadPackingListModule(queryImpl) {
  const scopeFilename = path.join(root, 'backend/src/utils/warehouseScope.js')
  const scopeRequire = createRequire(scopeFilename)
  const scopeMod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(scopeFilename, 'utf8'), {
    module: scopeMod,
    exports: scopeMod.exports,
    require(id) {
      if (id === '../config/db') return { pool: { query: queryImpl } }
      if (id.endsWith('/AppError') || id === './AppError') return AppError
      return scopeRequire(id)
    },
  }, { filename: scopeFilename })

  const filename = path.join(root, 'backend/src/modules/sale/sale.packing-list.js')
  const localRequire = createRequire(filename)
  const module_ = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: module_,
    exports: module_.exports,
    require(id) {
      if (id === '../../config/db') return { pool: { query: queryImpl } }
      if (id === '../../utils/warehouseScope') return scopeMod.exports
      if (id.endsWith('/AppError')) return AppError
      return localRequire(id)
    },
  }, { filename })
  return module_.exports
}

function makeQueryMock({
  orderRow,
  orderItemRows = [],
  taskRows = [],
  pkgRows = [],
  pkgItemRows = [],
  waybillRows = [],
  settingRows = [],
}) {
  return async (sql, params) => {
    if (sql.includes('FROM sale_orders so')) return [orderRow ? [orderRow] : []]
    if (sql.includes('FROM sale_order_items')) return [orderItemRows]
    if (sql.includes('FROM warehouse_tasks')) return [taskRows]
    if (sql.includes('FROM packages')) {
      const taskIds = new Set(params[0])
      return [pkgRows.filter(p => taskIds.has(p.warehouse_task_id) && Number(p.status) === 2)]
    }
    if (sql.includes('FROM package_items')) {
      const pkgIds = new Set(params[0])
      return [pkgItemRows.filter(i => pkgIds.has(i.package_id))]
    }
    if (sql.includes('FROM logistics_waybills')) {
      const taskIds = new Set(params[1])
      return [waybillRows.filter(w => taskIds.has(w.warehouse_task_id) && Number(w.status) !== 5)]
    }
    if (sql.includes('FROM sys_settings')) return [settingRows]
    throw new Error(`Unexpected SQL: ${sql}`)
  }
}

const BASE_ORDER = {
  id: 101,
  order_no: 'SL20261204001',
  status: 3,
  customer_id: 12,
  customer_name: '远山门窗有限公司',
  warehouse_id: 1,
  warehouse_name: '深圳主仓',
  sale_date: '2026-12-04',
  created_at: '2026-12-04 08:00:00',
  carrier_id: 3,
  carrier: '顺丰速运',
  carrier_name: '顺丰速运',
  receiver_name: '王师傅',
  receiver_phone: '13800138000',
  receiver_address: '深圳市南山区科技园 88 号',
  remark: '送货前请致电',
  commercial_model: null,
}

test('formatBatchLabel 支持任意多批次中文格式（第一批至第十批、第十一批至第九十九批）', () => {
  const { formatBatchLabel } = loadPackingListModule(async () => [[]])
  assert.equal(formatBatchLabel(1), '第一批')
  assert.equal(formatBatchLabel(2), '第二批')
  assert.equal(formatBatchLabel(3), '第三批')
  assert.equal(formatBatchLabel(10), '第十批')
  assert.equal(formatBatchLabel(11), '第十一批')
  assert.equal(formatBatchLabel(12), '第十二批')
  assert.equal(formatBatchLabel(20), '第二十批')
  assert.equal(formatBatchLabel(23), '第二十三批')
  assert.equal(formatBatchLabel(100), '第100批')
})

test('未出库订单拒绝生成发货清单（409），越仓账号拒绝访问（403）', async () => {
  const unshippedMod = loadPackingListModule(makeQueryMock({
    orderRow: { ...BASE_ORDER, status: 2 },
    orderItemRows: [{ product_id: 1, product_code: 'P01', product_name: '铰链', unit: '个', quantity: 10, shipped_qty: 0, warehouse_id: 1 }],
    taskRows: [{ id: 10, task_no: 'WT01', warehouse_id: 1, warehouse_name: '深圳主仓', status: 5, shipped_at: null }],
  }))
  await assert.rejects(
    () => unshippedMod.getPackingList(101),
    err => err.statusCode === 409 && err.code === 'SALE_PACKING_LIST_NOT_SHIPPED',
  )
  await assert.rejects(
    () => unshippedMod.getPackingList(101, { scopeWarehouseIds: [2] }),
    err => err.statusCode === 403 && err.code === 'WAREHOUSE_SCOPE_DENIED',
  )
})

test('同一批次分两箱，数量只在同箱同商品内合并，导出没有第三份合计', async () => {
  const product = { product_id: 1, product_code: 'P01', product_name: '铰链', unit: '个' }
  const mod = loadPackingListModule(makeQueryMock({
    orderRow: { ...BASE_ORDER, status: 4 },
    orderItemRows: [{ ...product, quantity: 100, shipped_qty: 100, warehouse_id: 1 }],
    taskRows: [{ id: 10, task_no: 'WT01', warehouse_id: 1, status: 7, shipped_at: '2026-12-04 09:00:00' }],
    pkgRows: [1, 2].map(id => ({ id, warehouse_task_id: 10, barcode: `BOX${id}`, status: 2 })),
    pkgItemRows: [[1, 20], [1, 40], [2, 40]].map(([package_id, qty]) => ({ ...product, package_id, qty })),
  }))
  const result = JSON.parse(JSON.stringify(await mod.getPackingList(101)))
  assert.deepEqual(result.packages.map(pkg => [pkg.barcode, pkg.items.map(item => item.qty)]),
    [['BOX1', [60]], ['BOX2', [40]]])
  const lines = []
  buildPackingListWorkbook(result).worksheets[0].eachRow(row => {
    if (row.getCell(2).value === 'P01') lines.push(row.getCell(7).value)
  })
  assert.deepEqual(lines, [60, 40])
})

test('多批次部分发货按第一批/第二批/第三批分节、合并同箱同品数量、汇总未发货明细且不泄露价格，并可生成 Excel 工作簿', async () => {
  const mod = loadPackingListModule(makeQueryMock({
    orderRow: BASE_ORDER,
    orderItemRows: [
      { product_id: 1, product_code: 'P-HINGE', product_name: '304 缓冲铰链', article_number: 'H-304', spec: '直弯', color: '银色', unit: '个', quantity: 20, shipped_qty: 12, warehouse_id: 1 },
      { product_id: 2, product_code: 'P-LOCK', product_name: '静音门锁套装', article_number: 'L-01', spec: '标准', color: '哑黑', unit: '套', quantity: 5, shipped_qty: 5, warehouse_id: 1 },
      { product_id: 3, product_code: 'P-SEAL', product_name: '门底密封条', article_number: 'S-200', spec: '2米装', color: '灰色', unit: '条', quantity: 8, shipped_qty: 0, warehouse_id: 1 },
    ],
    taskRows: [
      { id: 10, task_no: 'WT20261204001', warehouse_id: 1, warehouse_name: '深圳主仓', status: 7, shipped_at: '2026-12-04 09:00:00' },
      { id: 11, task_no: 'WT20261204002', warehouse_id: 1, warehouse_name: '深圳主仓', status: 7, shipped_at: '2026-12-04 11:30:00' },
      { id: 12, task_no: 'WT20261204003', warehouse_id: 1, warehouse_name: '深圳主仓', status: 7, shipped_at: '2026-12-04 14:00:00' },
      { id: 13, task_no: 'WT20261204004', warehouse_id: 1, warehouse_name: '深圳主仓', status: 2, shipped_at: null },
    ],
    pkgRows: [
      { id: 100, warehouse_task_id: 10, barcode: 'BOX000100', status: 2, remark: '轻拿轻放' },
      { id: 101, warehouse_task_id: 10, barcode: 'BOX000101', status: 3, remark: '已作废箱应忽略' },
      { id: 102, warehouse_task_id: 11, barcode: 'BOX000102', status: 2, remark: null },
      { id: 103, warehouse_task_id: 12, barcode: 'BOX000103', status: 2, remark: null },
    ],
    pkgItemRows: [
      // 同箱同商品因多张取货标签拆分两行 → 应合并为 5 个
      { package_id: 100, product_id: 1, product_code: 'P-HINGE', product_name: '304 缓冲铰链', article_number: 'H-304', spec: '直弯', color: '银色', unit: '个', qty: '3.25' },
      { package_id: 100, product_id: 1, product_code: 'P-HINGE', product_name: '304 缓冲铰链', article_number: 'H-304', spec: '直弯', color: '银色', unit: '个', qty: '1.75' },
      { package_id: 100, product_id: 2, product_code: 'P-LOCK', product_name: '静音门锁套装', article_number: 'L-01', spec: '标准', color: '哑黑', unit: '套', qty: '2' },
      { package_id: 102, product_id: 1, product_code: 'P-HINGE', product_name: '304 缓冲铰链', article_number: 'H-304', spec: '直弯', color: '银色', unit: '个', qty: '7' },
      { package_id: 103, product_id: 2, product_code: 'P-LOCK', product_name: '静音门锁套装', article_number: 'L-01', spec: '标准', color: '哑黑', unit: '套', qty: '3' },
    ],
    waybillRows: [
      { id: 50, warehouse_task_id: 10, package_id: 100, carrier_name: '顺丰速运', tracking_no: 'SF1001', tracking_numbers: null, status: 3 },
      { id: 51, warehouse_task_id: 11, package_id: 102, carrier_name: '顺丰速运', tracking_no: 'SF1002', tracking_numbers: null, status: 3 },
      { id: 52, warehouse_task_id: 12, package_id: 103, carrier_name: '顺丰速运', tracking_no: 'SF1003', tracking_numbers: null, status: 5 }, // 作废运单忽略
    ],
    settingRows: [
      { key_name: 'company_name', value: '极序供应链有限公司' },
      { key_name: 'company_contact', value: '张经理' },
      { key_name: 'company_phone', value: '400-800-9900' },
      { key_name: 'company_address', value: '深圳市宝安区物流园 1 号' },
    ],
  }))

  const rawResult = await mod.getPackingList(101)
  const result = JSON.parse(JSON.stringify(rawResult))
  assert.equal(result.order.isPartialShipment, true)
  assert.equal(result.order.isMultiBatch, true)
  assert.equal(result.order.currentBatchLabel, '第一批～第三批（共 3 批）')
  assert.equal(result.summary.totalBoxes, 3)
  assert.deepEqual(result.batches.map(b => b.batchLabel), ['第一批', '第二批', '第三批'])
  assert.deepEqual(result.packages.map(p => [p.boxNo, p.batchLabel, p.barcode]), [
    [1, '第一批', 'BOX000100'],
    [2, '第二批', 'BOX000102'],
    [3, '第三批', 'BOX000103'],
  ])
  // 箱 1 同品两行合并为 5 个
  assert.equal(result.packages[0].items.length, 2)
  assert.equal(result.packages[0].items[0].qty, 5)
  assert.deepEqual(result.packages[0].qtyByUnit, [{ unit: '个', qty: 5 }, { unit: '套', qty: 2 }])
  assert.deepEqual(result.packages[0].trackingNos, ['SF1001'])
  assert.deepEqual(result.packages[2].trackingNos, []) // 作废运单不透出

  assert.equal(Object.hasOwn(result, 'skuSummary'), false)
  assert.equal(result.summary.totalSkuCount, 2)
  assert.deepEqual(result.packages.flatMap(pkg => pkg.items.filter(item => item.productId === 1)
    .map(item => [pkg.batchLabel, pkg.boxNo, item.qty])), [
    ['第一批', 1, 5],
    ['第二批', 2, 7],
  ])

  // 未发货明细：铰链剩 8 个、密封条剩 8 条，门锁已发齐不出现
  assert.deepEqual(result.unshippedItems.map(i => [i.productId, i.orderedQty, i.shippedQty, i.unshippedQty]), [
    [1, 20, 12, 8],
    [3, 8, 0, 8],
  ])
  assert.deepEqual(result.summary.unshippedQtyByUnit, [{ unit: '个', qty: 8 }, { unit: '条', qty: 8 }])

  // 不含任何价格/金额字段
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('unitPrice') && !serialized.includes('totalAmount') && !serialized.includes('costPrice'))

  // 按单批 taskId 筛选：仅返回第二批箱子，保留完整批次列表与未发货明细
  const batch2 = JSON.parse(JSON.stringify(await mod.getPackingList(101, { taskId: 11 })))
  assert.equal(batch2.selectedTaskId, 11)
  assert.equal(batch2.order.currentBatchLabel, '第二批')
  assert.equal(batch2.packages.length, 1)
  assert.equal(batch2.packages[0].barcode, 'BOX000102')
  assert.equal(batch2.shippedTasks.length, 3)
  assert.equal(batch2.unshippedItems.length, 2)

  // 生成 Excel 工作簿并核对核心文本
  const wb = buildPackingListWorkbook(result)
  const ws = wb.getWorksheet('发货清单')
  assert.ok(ws)
  const allText = []
  ws.eachRow(row => {
    row.eachCell(cell => {
      if (cell.value != null) allText.push(String(cell.value))
    })
  })
  const joined = allText.join('\n')
  assert.doesNotMatch(joined, /发货合计|本批共|本箱小计|共 \d+ (箱|种)|剩余未发|\d+ 个 \/ \d+ (套|条)/)
  for (const pkg of result.packages) {
    assert.ok(joined.includes(`第 ${pkg.boxNo} / ${pkg.totalBoxes} 箱`))
  }
  assert.doesNotMatch(joined, /商品汇总|商品反查表|所在箱号对照/)
  const hingeRows = []
  let box
  ws.eachRow(row => {
    const code = String(row.getCell(1).value).match(/箱码：(BOX\d+)/)
    if (code) box = code[1]
    if (row.getCell(2).value === 'P-HINGE' && row.getCell(9).value === '☐ 实收：') {
      hingeRows.push([box, row.getCell(7).value])
    }
  })
  assert.deepEqual(hingeRows, [['BOX000100', 5], ['BOX000102', 7]])
  assert.ok(allText.includes('未发货明细 / 后续待补发'))
  assert.match(joined, /第一批发货/)
  assert.match(joined, /第二批发货/)
  assert.match(joined, /第三批发货/)
  assert.match(joined, /BOX000100/)
  assert.match(joined, /门底密封条/)
  assert.match(joined, /收货人签字/)
  assert.match(joined, /签收日期/)
  assert.doesNotMatch(joined, /深圳主仓|发出仓|发货仓库|单价|金额/)
})

test('打印发货清单保留标识与单号，长品名在箱内和未发货明细都留足高度，忽略旧接口的反查数据', () => {
  const { createCanvas } = require('../backend/node_modules/@napi-rs/canvas')
  const product = { productName: '加厚隐藏式全拉出阻尼滑轨'.repeat(8), articleNumber: 'REF-45', spec: 'A-45', unit: '副', qty: 1 }
  const list = {
    order: { orderNo: 'SO-X001', remark: '测试订单备注', warehouseName: '客户不可见仓' },
    sender: { companyName: '示例发货方', contact: '客服部', phone: '0000', address: '示例地址' },
    packages: [{ items: [product], boxNo: 1, totalBoxes: 1, barcode: 'BOX000001', warehouseName: '本箱所在仓' }],
    skuSummary: [{ ...product, totalQty: 1, boxes: [{ boxNo: 1, qty: 1 }] }],
    unshippedItems: [{ ...product, orderedQty: 4, shippedQty: 1, unshippedQty: 3 }],
  }
  const sheet = buildPackingListWorkbook(list, createCanvas(180, 60)).worksheets[0]
  assert.equal(sheet.getImages().length, 1)
  assert.equal(sheet.getCell('A1').value, '发货清单')
  assert.equal(sheet.getCell('F2').value, '示例发货方')
  assert.equal(sheet.pageSetup.paperSize, 9)
  assert.equal(sheet.pageSetup.fitToWidth, 1)
  const end = Number(sheet.pageSetup.printTitlesRow.split(':')[1])
  assert.equal(sheet.getCell(`C${end}`).value, '商品名称')
  assert.equal(sheet.getCell(`G${end}`).value, '数量')
  assert.equal(sheet.getCell(`H${end}`).value, '单位')
  assert.equal(sheet.getCell(`I${end}`).value, '核验与说明')
  assert.equal(sheet.pageSetup.fitToHeight, 0)
  assert.match(sheet.headerFooter.oddFooter, /第 &P 页.*共 &N 页/)
  assert.match(sheet.getCell('A2').value, /SO-X001/)
  const heights = []
  const texts = []
  const sections = []
  sheet.eachRow(row => {
    texts.push(row.values.join(' '))
    row.eachCell(cell => {
      for (const color of [cell.font?.color?.argb, cell.fill?.fgColor?.argb].filter(Boolean)) {
        assert.match(color, /^FF([0-9A-F]{2})\1\1$/i, '发货清单文字和底纹仅用灰阶')
      }
    })
    if (row.getCell(3).value === product.productName) {
      assert.ok(row.number > end)
      assert.equal(row.getCell(5).value, 'REF-45')
      assert.equal(row.getCell(8).value, '副')
      sections.push([row.getCell(7).value, row.getCell(9).value])
      heights.push(row.height)
    }
  })
  for (const text of ['示例发货方', '测试订单备注', '客服部 0000', '示例地址', '打印日期']) {
    assert.ok(texts.some(row => row.includes(text)), text)
  }
  assert.equal(heights.length, 2)
  assert.doesNotMatch(texts.join(' '), /客户不可见仓|本箱所在仓|发出仓|发货仓库|发货合计|共 1 箱|本箱小计/)
  assert.deepEqual(sections, [[1, '☐ 实收：'], [3, '未发货\n订购 4 / 已发 1']])
  assert.equal(texts.filter(text => text.includes('商品名称')).length, 1)
  assert.ok(heights.every(h => h > 120))
  const simple = buildPackingListWorkbook({ ...list, sender: {}, order: {} }).worksheets[0]
  assert.equal(simple.getImages().length, 0)
  assert.equal(simple.getCell(`C${simple.pageSetup.printTitlesRow.split(':')[1]}`).value, '商品名称')
})

test('已出库但无装箱记录的历史订单返回空箱提示，无效 taskId 返回 404', async () => {
  const mod = loadPackingListModule(makeQueryMock({
    orderRow: { ...BASE_ORDER, status: 4 },
    orderItemRows: [{ product_id: 1, product_code: 'P01', product_name: '铰链', unit: '个', quantity: 5, shipped_qty: 5, warehouse_id: 1 }],
    taskRows: [{ id: 20, task_no: 'WT20', warehouse_id: 1, warehouse_name: '深圳主仓', status: 7, shipped_at: '2026-12-01 10:00:00' }],
    pkgRows: [],
  }))
  const res = await mod.getPackingList(101)
  assert.equal(res.packages.length, 0)
  assert.equal(res.emptyReason, 'NO_PACKAGE_RECORDS')
  assert.equal(res.unshippedItems.length, 0)

  await assert.rejects(
    () => mod.getPackingList(101, { taskId: 999 }),
    err => err.statusCode === 404 && err.code === 'SALE_PACKING_LIST_TASK_NOT_FOUND',
  )
})
