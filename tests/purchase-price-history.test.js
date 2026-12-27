'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { findSupplierPriceHistory } = require('../backend/src/modules/purchase/purchase.price-history')

test('非法 supplierId / productId 返回 400 INVALID_PARAM 且不查库', async () => {
  let called = 0
  const db = { query: async () => { called++; return [[]] } }
  await assert.rejects(
    () => findSupplierPriceHistory({ supplierId: 'abc', productId: 10 }, db),
    (err) => err && err.statusCode === 400 && err.code === 'INVALID_PARAM',
  )
  await assert.rejects(
    () => findSupplierPriceHistory({ supplierId: 5, productId: 0 }, db),
    (err) => err && err.statusCode === 400 && err.code === 'INVALID_PARAM',
  )
  assert.equal(called, 0)
})

test('空仓库范围直接返回空数组且不查库', async () => {
  let called = 0
  const db = { query: async () => { called++; return [[]] } }
  const rows = await findSupplierPriceHistory({ supplierId: 5, productId: 10, scopeWarehouseIds: [] }, db)
  assert.deepEqual(rows, [])
  assert.equal(called, 0)
})

test('带仓库范围查询仅取已下单和已完成采购单，并按最近采购顺序返回', async () => {
  const captured = {}
  const db = {
    query: async (sql, params) => {
      captured.sql = sql
      captured.params = params
      return [[
        {
          order_id: 201,
          order_no: 'PO20261128001',
          created_at: new Date('2026-11-28T02:00:00Z'),
          unit_price: 18.5,
          amount: 1850,
          quantity: 100,
          unit: '个',
          entry_qty: 100,
          entry_unit: '个',
          conversion_rate: 1,
        },
      ]]
    },
  }
  const rows = await findSupplierPriceHistory({
    supplierId: '12',
    productId: '88',
    limit: 1,
    scopeWarehouseIds: [1, 2],
  }, db)

  assert.match(captured.sql, /po\.status IN \(\?, \?\)/)
  assert.match(captured.sql, /po\.warehouse_id IN \(\?,\?\)/)
  assert.deepEqual(captured.params, [12, 88, 2, 3, 1, 2, 1])
  assert.deepEqual(rows, [{
    orderId: 201,
    orderNo: 'PO20261128001',
    orderDate: '2026-11-28',
    unitPrice: 18.5,
    baseUnitPrice: 18.5,
    baseUnit: '个',
    conversionRate: 1,
    conversionVerified: true,
    quantity: 100,
    unit: '个',
  }])
})

test('采购取价只核对原基本价和换算。支持旧基本行，不从实付金额倒价', async () => {
  const line = {
    order_id: 201, order_no: 'PO-A', unit: '件', quantity: '24.00', unit_price: '1.18763750',
    entry_unit: '箱', entry_qty: '3.00', conversion_rate: '8.000000', amount: '28.50',
  }
  const asHistory = async (row) => {
    const db = { query: async () => [[row]] }
    return (await findSupplierPriceHistory({ supplierId: 12, productId: 88 }, db))[0]
  }
  const valid = await asHistory(line)
  assert.equal(valid.unitPrice, 9.5011)
  assert.equal(valid.baseUnitPrice, 1.18763750)
  assert.equal(valid.conversionVerified, true)
  assert.equal(valid.conversionRate, 8)
  assert.equal(valid.quantity, 3)
  for (const entry_unit of ['件', '', null]) for (const conversion_rate of [null, '1.000000']) {
    const legacy = await asHistory({ ...line, entry_unit, entry_qty: null, conversion_rate, unit_price: '1.23450000' })
    assert.equal(legacy.conversionVerified, true)
    assert.equal(legacy.conversionRate, 1)
    assert.equal(legacy.unitPrice, 1.2345)
    assert.equal(legacy.quantity, 24)
  }
  for (const delta of [
    { unit: '' }, { unit: ' ' }, { unit: null }, { unit: '件 ' }, { entry_unit: ' 箱' },
    { conversion_rate: 0 }, { conversion_rate: null }, { conversion_rate: 1 }, { conversion_rate: -1 },
    { conversion_rate: 1.5, quantity: 4.5 }, { entry_unit: '件' }, { entry_unit: null },
    { entry_qty: 0 }, { entry_qty: null }, { quantity: 25 }, { quantity: 0 },
    { unit_price: 0 }, { unit_price: null }, { unit_price: -1 },
    { entry_unit: '件', entry_qty: '23.99', conversion_rate: 1 },
  ]) {
    const item = await asHistory({ ...line, ...delta })
    assert.equal(item.conversionVerified, false, JSON.stringify(delta))
    assert.equal(item.orderNo, 'PO-A')
    assert.equal(item.unitPrice, 0, JSON.stringify(delta))
  }
})

test('原基本价保留八位精度，按现行包装换算一次并在四位处精确半入', () => {
  const { purchaseEntryQuote } = require('../backend/src/modules/purchase/purchase.price-history')
  assert.equal(purchaseEntryQuote('1.18763750', 8), 9.5011)
  assert.equal(purchaseEntryQuote('1.18763750', '12.000000'), 14.2517)
  assert.equal(purchaseEntryQuote('0.00021250', 12), 0.0026)
  assert.equal(purchaseEntryQuote('0.00021249', 12), 0.0025)
  assert.equal(purchaseEntryQuote('0.00021251', 12), 0.0026)
  assert.equal(purchaseEntryQuote('10.00000000', '24.000000'), 240)
})
