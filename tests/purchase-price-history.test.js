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

test('旧版报价在原仓域与最近条数内复核现行基本单位、包装及原四位单价', async () => {
  const common = {
    order_id: 15, order_no: 'PO-15', unit: '件', unit_price: '1.18763750', quantity: '24.00',
    entry_unit: '箱', entry_qty: '3.00', conversion_rate: '8.000000', current_unit: '件',
    current_entry_unit: '箱', current_entry_rate: '8.000000', current_entry_base: 0,
  }
  const request = { supplierId: 5, productId: 12, scopeWarehouseIds: [4, 9], limit: 1 }
  const asOld = async (delta = {}) => {
    let calls = 0
    const rows = await findSupplierPriceHistory({ ...request, legacyOnly: true }, {
      async query(sql, values) {
        calls += 1
        assert.deepEqual(values, [5, 12, 2, 3, 4, 9, 1])
        assert.match(sql, /ORDER BY po\.created_at DESC, po\.id DESC, poi\.id DESC\s+LIMIT \?\) recent/)
        assert.match(sql, /LEFT JOIN product_items p ON p\.id = recent\.product_id AND p\.deleted_at IS NULL AND p\.is_active = 1/)
        assert.match(sql, /LEFT JOIN product_units u ON u\.product_id = p\.id AND u\.unit_name = recent\.entry_unit AND u\.is_active = 1/)
        assert.match(sql, /ORDER BY recent\.created_at DESC, recent\.order_id DESC, recent\.item_id DESC/)
        return [[{ ...common, ...delta }]]
      },
    })
    assert.equal(calls, 1)
    return rows
  }
  const [valid] = await asOld()
  assert.equal(valid.unitPrice, 9.5011)
  assert.equal(valid.conversionVerified, true)
  assert.equal('current_unit' in valid, false)
  const basic = { entry_unit: null, entry_qty: null, conversion_rate: null, unit_price: '1.23450000',
    current_entry_rate: null, current_entry_unit: null, current_entry_base: null }
  assert.equal((await asOld(basic))[0].unitPrice, 1.2345)
  assert.equal((await asOld({ ...basic, entry_unit: '件', conversion_rate: '1.000000' }))[0].unitPrice, 1.2345)
  for (const delta of [
    { current_unit: null }, { current_unit: '包' }, { current_unit: '箱' }, { current_unit: '件 ' },
    { current_entry_unit: '装' }, { current_entry_unit: '箱 ' }, { current_entry_rate: 12 },
    { current_entry_base: 1 }, { current_entry_base: null }, { current_entry_rate: null },
    { conversion_rate: 0 }, { conversion_rate: 1 }, { entry_qty: null }, { quantity: '23.99' },
    { unit_price: '0.00000000' }, { unit_price: '1.18763751' },
    { ...basic, unit_price: '1.23456789' },
    { conversion_rate: 25000, current_entry_rate: 25000, unit_price: '0.10000000', quantity: '25000.00', entry_qty: 1 },
  ]) {
    assert.deepEqual(await asOld(delta), [], JSON.stringify(delta))
  }
  const db = { async query(sql) {
    assert.doesNotMatch(sql, /JOIN product_units/)
    return [[{ ...common, conversion_rate: 1 }, { ...common, current_entry_rate: 12 }]]
  } }
  const full = await findSupplierPriceHistory({ ...request, limit: 2 }, db)
  assert.deepEqual(full.map(r => [r.orderNo, r.baseUnitPrice, r.conversionVerified, r.unitPrice]), [
    ['PO-15', 1.1876375, false, 0], ['PO-15', 1.1876375, true, 9.5011],
  ])
  assert.deepEqual(await findSupplierPriceHistory({ ...request, legacyOnly: true, scopeWarehouseIds: [] },
    { query: () => assert.fail('空仓域不应查库') }), [])
})

test('采购历史价仅接受明确的证据版本标志，旧调用不丢仓库范围', async () => {
  const fs = require('node:fs')
  const vm = require('node:vm')
  const source = require.resolve('../backend/src/modules/purchase/purchase.controller.js')
  const module = { exports: {} }
  let captured
  const deps = {
    './purchase.service': {}, '../../utils/response': { successResponse: () => {} }, '../../utils/operator': {},
    '../../utils/requestKey': {}, '../../constants/permissions': {},
    './purchase.price-history': { findSupplierPriceHistory: async input => { captured = input; return [] } },
  }
  vm.runInNewContext(fs.readFileSync(source, 'utf8'), { module, require: name => {
    assert.ok(Object.hasOwn(deps, name), name)
    return deps[name]
  } })
  for (const quoteEvidence of [undefined, '0', 'true', '01', '2', ['1'], '1']) {
    const query = { supplierId: '9', productId: '5', limit: '1', quoteEvidence }
    await module.exports.supplierPriceHistory({ query, user: { warehouseIds: [11] } }, {}, e => { throw e })
    assert.equal(captured.legacyOnly, quoteEvidence !== '1')
    assert.deepEqual(captured.scopeWarehouseIds, [11])
    assert.equal(captured.supplierId, '9')
    assert.equal(captured.productId, '5')
    assert.equal(captured.limit, '1')
  }
})
