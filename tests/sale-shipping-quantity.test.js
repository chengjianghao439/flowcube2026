'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { normalizeFixedSaleItems, assertTaskShipmentQuantity } = require('../backend/src/modules/sale/sale.shipping-quantity')
const { assertQtyPrecision } = require('../backend/src/utils/qtyPrecision')
const fs = require('node:fs')
const path = require('node:path')
const base = { productId: 1, warehouseId: 2, productName: '螺钉', unit: '箱', entryUnit: '箱', quantity: 2, unitPrice: 12, allowDecimalQtySnapshot: 0 }
test('新商品缺省及关闭时只允许正整数，固定单位本身为箱也不折算', () => {
  for (const policy of [undefined, 0]) {
    const item = { ...base, allowDecimalQtySnapshot: policy }
    assert.throws(() => normalizeFixedSaleItems([{ ...item, quantity: 0.5 }]), { code: 'QTY_INTEGER_REQUIRED' })
    assert.equal(normalizeFixedSaleItems([item])[0].conversionRate, 1)
    assert.equal(normalizeFixedSaleItems([item])[0].amount, 24)
  }
  for (const quantity of [0, -1, 10000000000]) assert.throws(() => normalizeFixedSaleItems([{ ...base, quantity }]), { code: 'QTY_INVALID' })
})
test('允许小数仍只收两位原量；单价和金额精度不随数量规则收窄', () => {
  const item = { ...base, unit: '件', entryUnit: '件', allowDecimalQtySnapshot: 1, unitPrice: 1.2345, quantity: 0.25 }
  const result = normalizeFixedSaleItems([item])[0]
  assert.equal(result.quantity, 0.25); assert.equal(result.unitPrice, 1.2345); assert.equal(result.amount, 0.31)
  for (const quantity of [0.005, 1.001, '1.2301']) assert.throws(() => normalizeFixedSaleItems([{ ...item, quantity }]), { code: 'QTY_DECIMALS_EXCEEDED' })
})
test('API 不能通过旧辅助单位或客户端换算率恢复新销售换算', () => {
  assert.throws(() => normalizeFixedSaleItems([{ ...base, entryUnit: '包', quantity: 1, conversionRate: 12 }]), { code: 'SALE_FIXED_UNIT_REQUIRED' })
  const result = normalizeFixedSaleItems([{ ...base, conversionRate: 12, entryQty: 999, amount: 1 }])[0]
  assert.equal(result.quantity, 2); assert.equal(result.entryQty, 2); assert.equal(result.conversionRate, 1); assert.equal(result.amount, 24)
})
test('历史原行使用保存的单位、数量、换算率、单价和金额，忽略主档变化', () => {
  const original = { product_id: 1, warehouse_id: 2, unit: '件', entry_unit: '包', quantity: '6.00', entry_qty: '0.50', conversion_rate: '12', unit_price: '1.23456667', amount: '7.40', allow_decimal_qty_snapshot: null }
  const input = { ...base, unit: '箱', entryUnit: '包', quantity: 0.5, unitPrice: 14.8148, allowDecimalQtySnapshot: 0 }
  const result = normalizeFixedSaleItems([input], [original])[0]
  assert.equal(result.unit, '件'); assert.equal(result.entryUnit, '包'); assert.equal(result.quantity, 6)
  assert.equal(result.entryQty, 0.5); assert.equal(result.conversionRate, 12)
  assert.equal(result.unitPrice, 1.23456667); assert.equal(result.amount, 7.4); assert.equal(result.allowDecimalQtySnapshot, null)
  assert.throws(() => normalizeFixedSaleItems([{ ...input, quantity: 0.25 }], [original]), { code: 'SALE_FIXED_UNIT_REQUIRED' })
  assert.throws(() => normalizeFixedSaleItems([input]), { code: 'SALE_FIXED_UNIT_REQUIRED' }, '复制不能获得旧行兼容待遇')
})
test('当前商品规则不能被历史快照或调用参数豁免', async () => {
  const conn = { query: async () => [[{ id: 1, name: '当前关闭', allow_decimal_qty: 0 }]] }
  for (const allowDecimalSnapshot of [null, 0, 1]) await assert.rejects(assertQtyPrecision(conn, [{ productId: 1, qty: 0.25, allowDecimalSnapshot }]), { code: 'QTY_INTEGER_REQUIRED' })
  await assert.rejects(assertQtyPrecision(conn, [{ productId: 1, qty: 0.25 }], { enforceShippingPolicy: false }), { code: 'QTY_INTEGER_REQUIRED' })
  await assert.rejects(assertQtyPrecision(conn, [{ productId: 1, qty: 0.005, allowDecimalSnapshot: null }]), { code: 'QTY_DECIMALS_EXCEEDED' })

})
test('仓库装箱使用当前商品规则，历史字段不能豁免', async () => {
  const conn = flag => ({ query: async sql => sql.includes('FROM product_items') ? [[{id:1,allow_decimal_qty:flag}]] : [[{id:8,allow_decimal_qty_snapshot:1}]] })
  await assert.rejects(assertTaskShipmentQuantity(conn(0),8,1,.5), {code:'QTY_INTEGER_REQUIRED'})
  await assert.doesNotReject(assertTaskShipmentQuantity(conn(1),8,1,.5))
  await assert.rejects(assertTaskShipmentQuantity({query:async()=>[[]]},8,1,1), {code:'SHIPMENT_ITEM_NOT_FOUND'})
  await assert.rejects(assertTaskShipmentQuantity(conn(1),8,1,.005), {code:'QTY_DECIMALS_EXCEEDED'})
})
test('迁移只改变新商品默认及增加空快照，不批量重写存量规则或原事实', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../backend/src/database/288_sale_shipping_quantity_policy.sql'), 'utf8')
  assert.match(sql, /ALTER COLUMN allow_decimal_qty SET DEFAULT 0/)
  assert.equal((sql.match(/ADD COLUMN allow_decimal_qty_snapshot TINYINT NULL DEFAULT NULL/g) || []).length, 2)
  assert.doesNotMatch(sql, /\bUPDATE\s+(?:product_items|sale_order_items|warehouse_task_items)\b/i)
  assert.match(sql, /information_schema\.COLUMNS/)
})

test('销售派发及出库回写只调用同连接的领域命令', () => {
  const modules = path.join(__dirname, '../backend/src/modules')
  const read = relative => fs.readFileSync(path.join(modules, relative), 'utf8')
  const sale = read('sale/sale.service.js').split('async function ship(')[1].split('async function releaseStock(')[0]
  const warehouse = read('warehouse-tasks/warehouse-tasks.ship.js')
  assert.match(sale, /warehouse-tasks\.sale-dispatch-command/)
  assert.doesNotMatch(sale, /warehouse-tasks\.service/)
  assert.doesNotMatch(warehouse, /\.\.\/(?:sale\/sale|returns\/returns-(?:sale|purchase))\.service/)
  assert.doesNotMatch(warehouse, /UPDATE sale_order_items/)
  const sources = path.dirname(modules)
  const facadeNames = new Set([
    'sale.service.js', 'returns-sale.service.js', 'returns-purchase.service.js', 'return-tasks.service.js',
    'warehouse-tasks.service.js', 'warehouse-tasks.command.js', 'warehouse-tasks.ship.js',
  ])
  for (const file of ['warehouse-tasks/warehouse-tasks.sale-dispatch-command.js', 'sale/sale.shipment-command.js', 'returns/returns.shipment-command.js']) {
    const command = read(file)
    assert.doesNotMatch(command, /(?:config\/db|getConnection|beginTransaction|\.(?:commit|rollback|release)\()/)
    const pending = [path.join(modules, file)], inspected = new Set()
    while (pending.length) {
      const current = pending.pop()
      if (inspected.has(current)) continue
      inspected.add(current)
      assert.ok(!facadeNames.has(path.basename(current)), `${file} must not reach ${path.relative(sources, current)}`)
      const code = fs.readFileSync(current, 'utf8').split('\n').filter(line => !line.trimStart().startsWith('//')).join('\n')
      for (const [, imported] of code.matchAll(/\brequire\(['"](\.[^'"]+)['"]\)/g)) {
        const location = path.resolve(path.dirname(current), imported)
        const resolved = [location, location + '.js', path.join(location, 'index.js')]
          .find(candidate => candidate.endsWith('.js') && fs.existsSync(candidate))
        if (resolved?.startsWith(sources + path.sep)) pending.push(resolved)
      }
    }
  }
})

test('同商品多仓独立报价、仅改数量、原价换仓与真正改价', () => {
  const { splitPriceOrigin } = require('../backend/src/modules/sale/sale.shipping-quantity')
  const old = { id: 9, product_id: 1, warehouse_id: 2, unit: '件', entry_unit: '箱', quantity: 12, entry_qty: 1,
    conversion_rate: 12, unit_price: 2.5, amount: 30 }
  const origin = splitPriceOrigin(old)
  const converted = { ...old, entry_unit: '件', quantity: 11, entry_qty: 11, conversion_rate: 1, amount: 27.5, split_price_origin: JSON.parse(origin) }
  const direct = { ...converted, id: 10, warehouse_id: 3, split_price_origin: null }
  const line = { ...base, unit: '件', entryUnit: '件', quantity: 11, unitPrice: 2.5, splitPriceOrigin: null }
  const result = normalizeFixedSaleItems([line, { ...line, warehouseId: 3 }, { ...line, warehouseId: 4 }], [converted, direct])
  assert.deepEqual(result.map(row => row.splitPriceOrigin), [origin, null, null])
  assert.equal(normalizeFixedSaleItems([{ ...line, quantity: 7 }], [converted])[0].splitPriceOrigin, origin)
  assert.equal(normalizeFixedSaleItems([{ ...line, warehouseId: 4 }], [converted])[0].splitPriceOrigin, origin)
  assert.equal(normalizeFixedSaleItems([{ ...line, unitPrice: 2.5001 }], [converted])[0].splitPriceOrigin, null)
  assert.equal(normalizeFixedSaleItems([{ ...line, splitPriceOrigin: origin }])[0].splitPriceOrigin, null)
  assert.equal(splitPriceOrigin(direct), null)
  assert.equal(splitPriceOrigin({ ...direct, entry_unit: null, entry_qty: null }), null)
  assert.ok(splitPriceOrigin({ ...direct, entry_unit: '箱' }))
  assert.ok(splitPriceOrigin({ ...direct, conversion_rate: 2 }))
  assert.ok(splitPriceOrigin({ ...direct, entry_qty: 1 }))
})

test('同一商品多仓换仓按原报价分别保留来源，同价独立行优先已有仓', () => {
  const saved = [2, 3, 4].map((warehouse_id, i) => ({
    id: i + 10, product_id: 1, warehouse_id, unit: '件', entry_unit: '件', conversion_rate: 1, entry_qty: 6,
    quantity: 6, unit_price: i === 1 ? 1.2234 : 1.2235, split_price_origin: i === 2 ? null : { sourceItemId: i + 10 },
  }))
  const inputs = [[5, 1.2234], [4, 1.2235], [6, 1.2235], [7, 1.2233]].map(([warehouseId, unitPrice]) => ({
    ...base, warehouseId, unitPrice, unit: '件', entryUnit: '件', quantity: 5,
  }))
  const result = normalizeFixedSaleItems(inputs, saved)
  assert.deepEqual(result.map(item => JSON.parse(item.splitPriceOrigin)?.sourceItemId ?? null), [11, null, 10, null])
  assert.deepEqual(result.map(item => item.unitPrice), inputs.map(item => item.unitPrice))
})

test('本次派发只汇总所选商品仓，包含同仓已派未出的所有物理行，按商品和仓库取锁', () => {
  const { dispatchPhysicalNeeds } = require('../backend/src/modules/sale/sale.shipping-quantity')
  const row = (product_id, warehouse_id, dispatched_qty, shipped_qty) => ({ product_id, warehouse_id, dispatched_qty, shipped_qty })
  const part = (productId, quantity) => ({ productId, productName: '货' + productId, quantity })
  const pending = [row(8, null, '1.25', '1.10'), row(8, 7, '0.10', '0'), row(8, 4, 5, 4),
    row(3, 7, 6, 6), row(8, 2, 99, 0), row(11, 7, 99, 0)]
  const groups = [
    { warehouseId: 7, items: [part(8, 0.15), part(3, 0.01), part(8, 0.10)] },
    { warehouseId: 4, items: [part(8, 0.25)] },
  ]
  assert.deepEqual(dispatchPhysicalNeeds(pending, groups, 7), [
    { productId: 3, productName: '货3', warehouseId: 7, qty: 0.01 },
    { productId: 8, productName: '货8', warehouseId: 4, qty: 1.25 },
    { productId: 8, productName: '货8', warehouseId: 7, qty: 0.5 },
  ])
})
