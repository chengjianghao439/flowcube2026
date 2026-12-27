// 装载真实采购创建/控制器；数据库与业务副作用严格 stub，不等同 HTTP/MySQL 验收。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const base = path.join(__dirname, '../backend/src')
function load(relative, deps, transform = source => source) {
  const filename = path.join(base, relative), module = { exports: {} }
  vm.runInNewContext(transform(fs.readFileSync(filename, 'utf8')), { module, require: name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    if(name==='../../utils/cashMoney')return require('../backend/src/utils/cashMoney')
    if(name==='./purchase.cash-money')return require('../backend/src/modules/purchase/purchase.cash-money')
    if(name==='./purchase.edit-baseline')return require('../backend/src/modules/purchase/purchase.edit-baseline')
    if (name === '../purchase/purchase.price-history') return require('../backend/src/modules/purchase/purchase.price-history')
    if (name === './purchase.unit-guard') return require('../backend/src/modules/purchase/purchase.unit-guard')
    throw Error(`未 stub 依赖 ${name}`)
  } }, { filename })
  return module.exports
}
const scope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
const shortReceipt = load('modules/inbound-tasks/inbound-tasks.short-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, './inbound-tasks.cost': require('../backend/src/modules/inbound-tasks/inbound-tasks.cost') })
const closeReceipt = load('modules/purchase/purchase.close-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
const body = { supplierId: 3, supplierName: '合成供商', warehouseId: 8, warehouseName: '合成仓', items: [{ productId: 5, productCode: 'P5', productName: '合成商品', unit: '个', quantity: 2, unitPrice: 1.2345 }], operator: { userId: 7, realName: '合成制单人' }, requestKey: 'same-key' }
test('只有采购编辑保留原单版本字段。省略时兼容旧请求，空白和格式错误不能当作省略', () => {
  const routes = load('modules/purchase/purchase.routes.js', {
    express: require('../backend/node_modules/express'), zod: require('../backend/node_modules/zod'),
    './purchase.controller': new Proxy({}, { get: () => () => {} }),
    '../../middleware/auth': { authMiddleware() {}, requirePermission: () => () => {} },
    '../../constants/permissions': require('../backend/src/constants/permissions'),
    '../../utils/route': require('../backend/src/utils/route'),
  })
  const schema = (method, path) => routes.stack.find(layer => layer.route?.path === path && layer.route.methods[method])
    .route.stack.find(layer => layer.handle.__zodSchema).handle.__zodSchema
  const create = schema('post', '/'), edit = schema('put', '/:id')
  const expectedEditFingerprint = 'a'.repeat(64)
  assert.equal(edit.parse({ ...body, expectedEditFingerprint }).expectedEditFingerprint, expectedEditFingerprint)
  assert.equal(create.parse({ ...body, expectedEditFingerprint }).expectedEditFingerprint, undefined)
  assert.equal(edit.parse(body).expectedEditFingerprint, undefined)
  for (const invalid of [null, false, '', ' ', '0'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), expectedEditFingerprint + '\n']) {
    assert.equal(edit.safeParse({ ...body, expectedEditFingerprint: invalid }).success, false)
  }
})
function fixture({ replay = false, savedWarehouse = 8, missingReceipt = false, wrongResource = false, missingOrder = false, nullWarehouse = false, missingWarehouse = false, activeWarehouse = true, priceRefs = [], products = [{ id: 5, is_active: 1 }] } = {}) {
  const events = [], queries = []
  const conn = {
    async beginTransaction() { events.push('begin') }, async rollback() { events.push('rollback') }, release() { events.push('release') },
    async query(sql, params = []) {
      queries.push({ sql, params })
      if (sql.includes('FROM operation_requests')) return [missingReceipt ? [] : [{ resource_type: wrongResource ? 'sale_order' : 'purchase_order', resource_id: 81 }]]
      if (sql.includes('FROM purchase_orders')) return [missingOrder ? [] : [{ id: 81, warehouse_id: nullWarehouse ? null : savedWarehouse }]]
      if (sql.includes('FROM inventory_warehouses')) return [missingWarehouse ? [] : [{ id: 8, name: '合成仓', is_active: activeWarehouse ? 1 : 0 }]]
      if (sql.includes('FROM supply_suppliers')) return [[{ is_active: 1 }]]
      if (sql.includes('FROM product_items') && sql.includes('is_active')) {
        assert.match(sql, /WHERE id IN \(\?\) AND deleted_at IS NULL ORDER BY id FOR SHARE/)
        return [products.filter(p => !p.deleted_at && params[0].includes(p.id))]
      }
      if (sql.includes('INSERT INTO purchase_orders')) { events.push('head'); return [{ insertId: 81 }] }
      if (sql.includes('INSERT INTO purchase_order_items')) { events.push('item'); return [{}] }
      if (sql.startsWith('SELECT product_id AS productId')) return [[{ productId: 5, productName: '合成商品', unitPrice: 1.2345 }]]
      if (sql.includes('AVG(poi.unit_price)')) {
        assert.match(sql, /po2.status IN \(2, 3\)/)
        assert.match(sql, /poi.rn <= 3/)
        assert.deepEqual(Array.from(params[0]), [5])
        return [priceRefs]
      }
      if (sql.includes('FROM purchase_order_items')) {
        const inserted = queries.find(q => q.sql.startsWith('INSERT INTO purchase_order_items')).params[0]
        return [Array.from(inserted, (r, i) => ({ id: 91 + i, product_id: r[1], unit: r[4], quantity: r[9], unit_price: r[12], amount: r[13] }))]
      }
      if (sql.startsWith('UPDATE purchase_orders SET cash_basis='))return [{affectedRows:1}]
      throw Error(`未 stub SQL ${sql}`)
    },
  }
  const pool = {
    async getConnection() { return conn },
    async query() { throw Error('POOL_REENTRY: 采购参考价不得重复借连接') },
  }
  const priceReference = load('utils/priceReference.js', { '../config/db': { pool }, './warehouseScope': scope }, source => 'const process = { env: {} }\n' + source)
  const service = load('modules/purchase/purchase.service.js', {
    '../inbound-tasks/inbound-tasks.short-receipt': shortReceipt, './purchase.close-receipt': closeReceipt,
    '../fulfillment/fulfillment.refresh': { captureDimensions() {}, async commitFulfillment(actual) { assert.equal(actual, conn); events.push('commit') } },
    '../../config/db': { pool }, '../../utils/AppError': AppError,
    '../../utils/codeGenerator': { async generateDailyCode() { events.push('number'); return 'PO81' } },
    '../inbound-tasks/inbound-tasks.helpers': {}, '../inbound-tasks/inbound-tasks.query': {}, '../../utils/inboundThresholds': {}, '../../utils/statusTransition': {}, '../../constants/documentStatusRules': {},
    '../../utils/operationRequest': { async beginCreationOperationRequest() { events.push('request'); return { id: 21, enabled: true, replay, responseData: { id: 81, orderNo: 'PO81' } } }, async completeOperationRequest() { events.push('receipt') } },
    '../inbound-tasks/inbound-tasks.settle': {}, '../../utils/unitConversion': { round2: n => Math.round(n * 100) / 100, async foldEntryItems(actual, items) { assert.equal(actual, conn); events.push('fold'); return items.map(item => ({ ...item, entryQty: item.quantity, entryUnit: item.unit, conversionRate: 1, amount: 2.47 })) } },
    '../../utils/warehouseScope': scope, '../../utils/selfApprove': {}, '../../utils/pagination': {}, '../../utils/priceReference': priceReference, '../../constants/purchaseOrderStatus': {}, '../../utils/backendTime': {},
    './purchase.create-receipt': load('modules/purchase/purchase.create-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope }),
  })
  return { service, conn, events, queries }
}
function noWrite(f) {
  for (const event of ['request', 'head', 'item', 'number', 'fold', 'receipt', 'commit']) assert.ok(!f.events.includes(event), `拒绝不能触发 ${event}`)
}
test('controller 传实际用户范围覆盖正文伪造范围，保留原键和操作人', async () => {
  let actual
  const controller = load('modules/purchase/purchase.controller.js', { './purchase.service': { async create(input) { actual = input; return { id: 81 } } }, './purchase.price-history': { async findSupplierPriceHistory() { return [] } }, '../../utils/response': { successResponse() {} }, '../../utils/operator': { getOperatorFromRequest: () => body.operator }, '../../utils/requestKey': { extractRequestKey: () => 'actual-key' }, '../../constants/permissions': require('../backend/src/constants/permissions') })
  for (const warehouseIds of [[8], [], null]) {
    await controller.create({ body: { ...body, scopeWarehouseIds: null }, user: { warehouseIds } }, {}, e => { throw e })
    assert.deepEqual(actual.scopeWarehouseIds, warehouseIds)
    assert.equal(actual.requestKey, 'actual-key'); assert.equal(actual.operator.userId, 7)
  }
})
test('限仓/空范围创建外仓先拒绝，不取号、不建回执或业务行', async () => {
  for (const scopeWarehouseIds of [[9], []]) {
    const f = fixture()
    await assert.rejects(f.service.create({ ...body, scopeWarehouseIds }), e => e.statusCode === 403 && e.code === 'WAREHOUSE_SCOPE_DENIED')
    noWrite(f); assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
  }
})
test('本仓与null不限仓沿原数量/价格创建，草稿和明细同事务提交', async () => {
  for (const scopeWarehouseIds of [[8], null]) {
    const f = fixture(), result = await f.service.create({ ...body, scopeWarehouseIds })
    assert.equal(result.id, 81)
    assert.deepEqual(f.events, ['begin', 'request', 'number', 'fold', 'head', 'item', 'receipt', 'commit', 'release'])
    assert.equal(f.queries.find(q => q.sql.includes('INSERT INTO purchase_orders')).params[6], 2.47)
    const itemInsert = f.queries.find(q => q.sql.includes('INSERT INTO purchase_order_items'))
    const itemRow = Array.isArray(itemInsert.params[0]) ? itemInsert.params[0][0] : itemInsert.params
    assert.equal(itemRow[12], 1.2345)
  }
})
test('采购创建同连接读取最近三笔参考均价，保留预警阈值和成交单价', async () => {
  for (const average of [2, 1.2]) {
    const f = fixture({ priceRefs: [{ product_id: 5, avg_price: average, cnt: 3 }] })
    const result = await f.service.create({ ...body, scopeWarehouseIds: [8] })
    assert.equal(f.queries.filter(row => row.sql.includes('AVG(poi.unit_price)')).length, 1)
    if (average === 2) {
      assert.deepEqual({ ...result.priceWarnings[0] }, { productId: 5, productName: '合成商品', avgPrice: 2, count: 3, deviationPct: -38.3 })
    } else assert.equal(result.priceWarnings, undefined)
    assert.deepEqual(f.events.slice(-3), ['receipt', 'commit', 'release'])
  }
})
test('按当前仓过滤后再排最近三笔，无仓权限的历史不参与预警，来源不传客户端', async () => {
  for (const scopeWarehouseIds of [[8], [8, 9], null]) {
    const f = fixture({ priceRefs: [{ product_id: 5, avg_price: 2, cnt: 1, source_warehouses: [8] }] })
    const result = await f.service.create({ ...body, scopeWarehouseIds })
    const q = f.queries.find(row => row.sql.includes('AVG(poi.unit_price)'))
    assert.match(q.sql, /JSON_ARRAYAGG\(poi.warehouse_id\)/)
    if (scopeWarehouseIds) {
      assert.match(q.sql, /po2.warehouse_id IN \(\?\)[\s\S]*?\) poi\s+WHERE poi.rn <= 3/)
      assert.deepEqual(Array.from(q.params[1]), scopeWarehouseIds)
    } else {
      assert.doesNotMatch(q.sql, /po2.warehouse_id IN/)
      assert.equal(q.params.length, 1)
    }
    assert.equal(result._priceWarningSources, undefined)
    assert.deepEqual({ ...result.priceWarnings[0] }, { productId: 5, productName: '合成商品', avgPrice: 2, count: 1, deviationPct: -38.3 })
  }
})
test('事务内复用核心亦复核scope，非法计划组不能在已传conn中建采购', async () => {
  const f = fixture()
  await assert.rejects(f.service.createWithinTransaction(f.conn, { ...body, scopeWarehouseIds: [9] }), e => e.statusCode === 403)
  assert.equal(f.queries.length, 0); noWrite(f)
})
test('新建及计划组按商品编号去重排序一次锁读，停用、软删或缺失均不写采购头行', async () => {
  const products = [{ id: 9, is_active: 1 }, { id: 5, is_active: 1 }]
  const items = [9, 5, 9, 6].map(productId => ({ ...body.items[0], productId }))
  for (const [bad, status] of [[{ id: 6, is_active: 0 }, 400], [{ id: 6, is_active: 1, deleted_at: 1 }, 404], [null, 404]]) {
    for (const plan of [false, true]) {
      const f = fixture({ products: bad ? [...products, bad] : products })
      const input = { ...body, items, scopeWarehouseIds: [8] }
      const action = plan
        ? f.service.createWithinTransaction(f.conn, { ...input, sourcePlanId: 71 })
        : f.service.create(input)
      await assert.rejects(action, e => e.statusCode === status)
      const checks = f.queries.filter(q => q.sql.includes('FROM product_items'))
      assert.equal(checks.length, 1)
      assert.deepEqual(Array.from(checks[0].params[0]), [5, 6, 9])
      assert.ok(!f.events.some(e => ['head', 'item', 'receipt', 'commit'].includes(e)))
      if (!plan) assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
    }
  }
})
test('采购商品后来停用仍允许原成功键按原单查回，不重新折算或重建', async () => {
  const f = fixture({ replay: true, products: [{ id: 5, is_active: 0 }] })
  assert.equal((await f.service.create({ ...body, scopeWarehouseIds: [8] })).id, 81)
  assert.ok(!f.queries.some(q => q.sql.includes('FROM product_items')))
  assert.deepEqual(f.events, ['begin', 'request', 'rollback', 'release'])
})
test('成功同键回放核当前真实PO仓，允许不重复写、撤范围拒绝', async () => {
  const allow = fixture({ replay: true })
  assert.equal((await allow.service.create({ ...body, scopeWarehouseIds: [8] })).id, 81)
  assert.deepEqual(allow.events, ['begin', 'request', 'rollback', 'release'])
  assert.ok(allow.queries.every(q => /FOR SHARE/.test(q.sql)))
  const moved = fixture({ replay: true, savedWarehouse: 9 })
  await assert.rejects(moved.service.create({ ...body, scopeWarehouseIds: [8] }), e => e.statusCode === 403)
  assert.deepEqual(moved.events, ['begin', 'request', 'rollback', 'release'])
  for (const f of [allow, moved]) assert.ok(!f.queries.some(q => /INSERT|UPDATE/.test(q.sql)))
})
test('旧回执缺准确资源/原单/原仓时failclosed，不从正文猜原结果', async () => {
  for (const options of [{ missingReceipt: true }, { wrongResource: true }, { missingOrder: true }, { nullWarehouse: true }]) {
    const f = fixture({ replay: true, ...options })
    await assert.rejects(f.service.create({ ...body, scopeWarehouseIds: [8] }), e => e.statusCode === 409 && e.code === 'PURCHASE_CREATE_RECEIPT_INVALID')
    assert.deepEqual(f.events, ['begin', 'request', 'rollback', 'release'])
    assert.ok(!f.queries.some(q => /INSERT|UPDATE/.test(q.sql)))
  }
})
test('新建仅选择未删启用仓；历史成功回执不因仓后来停用而重建或拒绝', async () => {
  for (const [options, status] of [[{ missingWarehouse: true }, 404], [{ activeWarehouse: false }, 400]]) {
    const f = fixture(options)
    await assert.rejects(f.service.create({ ...body, scopeWarehouseIds: [8] }), e => e.statusCode === status)
    for (const event of ['head', 'item', 'fold', 'number', 'receipt', 'commit']) assert.ok(!f.events.includes(event))
  }
  const history = fixture({ replay: true, activeWarehouse: false })
  assert.equal((await history.service.create({ ...body, scopeWarehouseIds: [8] })).id, 81)
  assert.ok(!history.queries.some(q => q.sql.includes('FROM inventory_warehouses')))
})
const successReceipt = { status: 'success', resourceType: 'purchase_order', resourceId: 81, data: { id: 81, orderNo: 'PO81' } }
function receiptFixture(saved = { id: 81, warehouse_id: 8 }) {
  const queries = [], db = { async query(sql, params) { queries.push({ sql, params }); return [saved ? [saved] : []] } }
  const guard = load('modules/purchase/purchase.create-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
  return { queries, db, guard }
}
test('本人查回执按每种商品原成交仓收窄预警，保留原单和可见参考价，不披露内部来源', async () => {
  const warnings = [{ productId: 5, count: 1, avgPrice: 2 }, { productId: 6, count: 3, avgPrice: 6 }]
  const complete = { 5: [8], 6: [8, 9, 8] }
  for (const [scopeIds, sources, expected] of [
    [[8], complete, warnings.slice(0, 1)], [[8, 9], complete, warnings], [null, complete, warnings],
    [[8], undefined, undefined], [null, undefined, warnings], [[8], { 5: [], 6: [8] }, undefined],
    [[8], { 5: [null], 6: [8, '8x', 8] }, undefined],
  ]) {
    const data = { ...successReceipt.data, priceWarnings: warnings, _priceWarningSources: sources }
    const f = receiptFixture()
    await f.guard.assertPurchaseCreateReceipt(f.db, { ...successReceipt, data }, scopeIds, { matchedAction: 'purchase.create.1234567890abcdef' })
    assert.equal(data.id, 81)
    assert.equal(data.orderNo, 'PO81')
    assert.equal(Object.hasOwn(data, '_priceWarningSources'), false)
    assert.deepEqual(data.priceWarnings, expected)
  }
})
test('本人GET按实际命中create域核scope，不强加VIEW，base/精确/宽prefix均保护', async () => {
  for (const requestedAction of ['purchase.create', 'purchase.create.1234567890abcdef', 'purchase']) {
    const f = receiptFixture(), context = { requestedAction, matchedAction: 'purchase.create.1234567890abcdef' }
    await f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, [8], context)
    await f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, null, context)
    await assert.rejects(f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, [9], context), e => e.statusCode === 403 && e.code === 'WAREHOUSE_SCOPE_DENIED')
    await assert.rejects(f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, [], context), e => e.statusCode === 403)
    assert.ok(f.queries.every(q => /^SELECT/.test(q.sql) && !/FOR SHARE|FOR UPDATE/.test(q.sql)))
  }
})
test('本人GET缺失/不一致身份即409，NULL权限也不能把坏回执当成功', async () => {
  for (const receipt of [{ ...successReceipt, resourceType: 'sale_order' }, { ...successReceipt, resourceId: 0 }, { ...successReceipt, resourceId: true }, { ...successReceipt, data: { id: 82 } }]) {
    const f = receiptFixture()
    await assert.rejects(f.guard.assertPurchaseCreateReceipt(f.db, receipt, null, { matchedAction: 'purchase.create' }), e => e.code === 'PURCHASE_CREATE_RECEIPT_INVALID')
    assert.equal(f.queries.length, 0)
  }
  for (const saved of [null, { id: 82, warehouse_id: 8 }, { id: 81, warehouse_id: null }, { id: 81, warehouse_id: true }]) {
    const f = receiptFixture(saved)
    await assert.rejects(f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, null, { matchedAction: 'purchase.create' }), e => e.statusCode === 409)
  }
})
test('本人GET无原命中/未成功/其它领域不查采购，不编造success', async () => {
  const f = receiptFixture()
  for (const status of ['pending', 'failed', 'not_found']) await f.guard.assertPurchaseCreateReceipt(f.db, { status }, [], { matchedAction: 'purchase.create' })
  for (const matchedAction of [undefined, 'sale.create', 'purchase.requisition.create.1234567890abcdef', 'purchase.create.bad']) await f.guard.assertPurchaseCreateReceipt(f.db, successReceipt, [], { matchedAction })
  assert.equal(f.queries.length, 0)
})
test('计划预检通过后商品已停用，转采购要用同一连接重新核锁，不能消费原计划行', async () => {
  const row = { id: 11, product_id: 5, warehouse_id: 8, supplier_id: 3, adjusted_qty: 2, status: 1, unit: '个' }
  for (const active of [false, true]) {
    const { conn, service, events, queries } = fixture({ products: [{ id: 5, is_active: Number(active) }] })
    const query = conn.query
    conn.commit = async () => { events.push('commit') }
    conn.query = async (sql, args) => {
      if (sql.includes('SELECT * FROM procurement_plan_items')) return [[row]]
      if (sql.includes('ROW_NUMBER() OVER') || sql.includes('FROM supplier_product_purchase_policies')) return [[]]
      if (sql.startsWith('SELECT id, cost_price')) return [[{ id: 5, cost_price: 1.2345, allow_decimal_qty: 1 }]]
      if (sql.includes('SELECT COUNT(*) AS pending')) return [[{ pending: 0 }]]
      if (sql.startsWith('UPDATE procurement_')) { events.push('link'); return [{}] }
      return query(sql, args)
    }
    const planning = load('modules/procurement/procurement.service.js', {
      '../../config/db': { pool: { async getConnection() { return conn } } }, '../../utils/AppError': AppError, '../../utils/warehouseScope': scope,
      '../fulfillment/fulfillment.refresh': { notifyFulfillment() {} }, '../purchase/purchase.service': service,
      '../../utils/statusTransition': { async lockStatusRow() { return { id: 21, status: 1 } }, async compareAndSetStatus() { events.push('plan') } },
      '../../constants/documentStatusRules': { assertStatusAction() {} }, '../../utils/codeGenerator': {},
      '../../utils/operationRequest': { async beginOperationRequest() { return { replay: false } }, async completeOperationRequest() { events.push('receipt') } },
      '../inventory/inventory.procurement': { async getProcurementPlan() { return { list: [{ id: '5-8', netRequirement: 2 }] } } },
      './procurement.planning': { async lockPlanning() {}, roundPurchase: n => n }, '../../utils/backendTime': {},
      './procurement.policies': { async getPolicy() { events.push('precheck'); return { packMultiple: 1, conversionRate: 1, minimumOrderQty: 0 } } },
      '../../utils/pagination': {}, '../../utils/qtyPrecision': {},
    })
    const action = planning.convert(21, { itemIds: [11], operator: body.operator, requestKey: 'plan', scopeWarehouseIds: [8] })
    if (active) {
      assert.equal((await action).createdOrders.length, 1)
      assert.deepEqual(events.slice(-5), ['link', 'plan', 'receipt', 'commit', 'release'])
    } else {
      await assert.rejects(action, e => e.statusCode === 400)
      assert.deepEqual(events.slice(-2), ['rollback', 'release'])
      assert.ok(!events.some(e => ['head', 'item', 'link', 'plan', 'receipt', 'commit'].includes(e)))
    }
    assert.ok(events.includes('precheck'))
    assert.equal(queries.filter(q => q.sql.includes('FROM product_items') && q.sql.includes('FOR SHARE')).length, 1)
  }
})
test('计划转采购显式把同一已授权scope和事务传入复用创建核心', async () => {
  const items = [{ id: 11, product_id: 5, warehouse_id: 8, supplier_id: 3, adjusted_qty: 2, status: 1 }, { id: 12, product_id: 6, warehouse_id: 9, supplier_id: 3, adjusted_qty: 2, status: 1 }]
  for (const scopeWarehouseIds of [[8, 9], null, []]) {
    const calls = [], events = [], conn = { async beginTransaction() {}, async rollback() { events.push('rollback') }, async commit() { events.push('commit') }, release() {}, async query(sql) {
      if (sql.includes('SELECT * FROM procurement_plan_items')) return [items]
      if (sql.includes('FROM purchase_order_items')) return [[]]
      if (sql.includes('FROM product_items')) return [items.map(i => ({ id: i.product_id, cost_price: 10, allow_decimal_qty: 1 }))]
      if (sql.includes('FROM supplier_product_purchase_policies')) return [[]]
      if (sql.includes('SELECT COUNT(*)')) return [[{ pending: 0 }]]
      if (sql.startsWith('UPDATE procurement_plan_items')) return [{}]
      if (sql.startsWith('UPDATE procurement_demand_links')) return [{}]
      throw Error(`未 stub SQL ${sql}`)
    } }
    const planning = load('modules/procurement/procurement.service.js', {
      '../../config/db': { pool: { async getConnection() { return conn } } }, '../../utils/AppError': AppError, '../../utils/warehouseScope': scope,
      '../fulfillment/fulfillment.refresh': { notifyFulfillment() {} },
      '../../utils/statusTransition': { async lockStatusRow() { return { id: 21, status: 1 } }, async compareAndSetStatus() {} }, '../../constants/documentStatusRules': { assertStatusAction() {} },
      '../../utils/operationRequest': { async beginOperationRequest() { return { replay: false } }, async completeOperationRequest() {} }, '../../utils/codeGenerator': {},
      '../inventory/inventory.procurement': { async getProcurementPlan() { return { list: items.map(i => ({ id: `${i.product_id}-${i.warehouse_id}`, netRequirement: 2 })) } } },
      '../purchase/purchase.service': { async createWithinTransaction(actual, input) { assert.equal(actual, conn); calls.push(input); return { id: 81, orderNo: 'PO81' } } },
      './procurement.planning': { async lockPlanning() {}, roundPurchase: n => n }, '../../utils/backendTime': {}, './procurement.policies': { async getPolicy() { return { packMultiple: 1, conversionRate: 1, minimumOrderQty: 0 } } }, '../../utils/pagination': {}, '../../utils/qtyPrecision': {},
    })
    const action = () => planning.convert(21, { itemIds: [11, 12], operator: body.operator, requestKey: 'original-plan', scopeWarehouseIds })
    if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.length) {
      await assert.rejects(action(), e => e.statusCode === 403); assert.equal(calls.length, 0); assert.deepEqual(events, ['rollback'])
    } else {
      await action(); assert.equal(calls.length, 2); for (const input of calls) assert.equal(input.scopeWarehouseIds, scopeWarehouseIds); assert.deepEqual(events, ['commit'])
    }
  }
})
test('真实system控制器使用实际匹配action/本人userId/当前scope核采购回执，撤仓不返回ACK', async () => {
  for (const warehouseIds of [[8], [9]]) {
    const f = receiptFixture(), sent = [], controller = load('modules/system/system.controller.js', {
      '../../utils/AppError': AppError,
      '../../utils/response': { successResponse(_res, data) { sent.push(data) } }, '../../utils/operationRequest': { async getScopedOperationRequestStatus(input) { assert.equal(input.userId, 7); input.receiptContext.matchedAction = 'purchase.create.1234567890abcdef'; return successReceipt } },
      '../warehouse-tasks/warehouse-tasks.adjust-receipt': {
        assertAdjustmentReceipt() { assert.fail('其他领域的回执无需查询改单明细') },
      },
      '../packages/packages.receipt-guard': { assertPrintLabelReceiptConsistent() {} }, '../../utils/logger': {},
      '../inbound-tasks/inbound-tasks.create-receipt': { async ensureInboundCreateReceiptView() {}, async assertInboundCreateReceipt() {} },
      '../inbound-tasks/inbound-tasks.edit-receipt': { async ensureInboundEditReceiptView() {}, async assertInboundEditReceipt() {} },
      '../print-jobs/print-jobs.reprint-intent': { async ensureReprintReceiptPermission() {}, async assertReprintReceiptScope() {} }, './system.split-device': { async ensureSplitReceiptDevice() {} },
      '../inventory/inventory.split-receipt': { async assertSplitReceipt() {} }, '../sale/sale.commercial-receipts': { async assertReceiptScope() {} },
      '../purchase/purchase.create-receipt': f.guard, '../../config/db': { pool: f.db },
    })
    let error
    await controller.requestStatus({ params: { key: 'same-key' }, query: { action: 'purchase' }, user: { userId: 7, warehouseIds } }, {}, e => { error = e })
    if (warehouseIds[0] === 8) { assert.equal(error, undefined); assert.equal(sent[0], successReceipt) }
    else { assert.equal(error?.statusCode, 403); assert.equal(sent.length, 0) }
    assert.equal(f.queries.length, 1)
  }
})
const guardDeps = { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope }
const { assertReturnCreateReceipt } = load('modules/returns/returns.create-receipt.js', guardDeps)
const { assertReceiptScope } = load('modules/sale/sale.commercial-receipts.js', guardDeps)
const deniedWarehouse = error => error.code === 'WAREHOUSE_SCOPE_DENIED' && error.statusCode === 403
function readOnlyLookup(pattern, id, rows) {
  return { async query(sql, args) {
    assert.match(sql, pattern)
    assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE|INSERT|DELETE/)
    assert.deepEqual(Array.from(args), [id])
    return [rows]
  } }
}
test('采退、销退 GET 以实际命中动作验仓，兼容旧键及无来源，范围收窄后拒绝', async () => {
  for (const kind of ['purchase', 'sale']) {
    const result = { status: 'success', resourceType: kind + '_return', resourceId: 11, data: { id: 11, returnNo: 'R11' } }
    const owner = { id: 11, return_no: 'R11', warehouse_id: 8, source_id: 10, order_id: 10, order_warehouse_id: 8, item_warehouse_id: null }
    const action = kind + 'Return.create'
    for (const suffix of [':11', '.wrong']) {
      await assert.rejects(assertReturnCreateReceipt({}, result, null, { matchedAction: action + suffix }), { code: 'RETURN_CREATE_RECEIPT_INVALID' })
    }
    for (const suffix of ['', '.abcdef0123456789']) {
      const context = { matchedAction: action + suffix, requestedAction: kind + 'Return' }
      const check = (rows, warehouses = [8], receipt = result) => assertReturnCreateReceipt(
        readOnlyLookup(kind === 'sale' ? /FROM sale_returns r[\s\S]*JOIN sale_order_items/ : /FROM purchase_returns r[\s\S]*JOIN purchase_orders/, 11, rows),
        receipt, warehouses, context,
      )
      await check([owner])
      await check([{ ...owner, source_id: null, order_id: null, order_warehouse_id: null }])
      await check([{ ...owner, warehouse_id: 9 }], null)
      await assert.rejects(check([owner], []), deniedWarehouse)
      await assert.rejects(check([{ ...owner, warehouse_id: 9 }]), deniedWarehouse)
      await assert.rejects(check([{ ...owner, order_warehouse_id: 9 }]), deniedWarehouse)
      if (kind === 'sale') await assert.rejects(check([owner, { ...owner, item_warehouse_id: 9 }]), deniedWarehouse)
      for (const rows of [[], [{ ...owner, id: 99 }], [{ ...owner, warehouse_id: null }], [{ ...owner, order_id: null }]]) {
        await assert.rejects(check(rows, null), { code: 'RETURN_CREATE_RECEIPT_INVALID', statusCode: 409 })
      }
      for (const change of [{ resourceType: 'sale_order' }, { resourceId: 12 }, { data: { id: '011', returnNo: 'R11' } }]) {
        await assert.rejects(check([owner], null, { ...result, ...change }), { code: 'RETURN_CREATE_RECEIPT_INVALID' })
      }
    }
  }
})
const adjustmentOwner = {
  id: 22, request_no: 'R22', sale_order_id: 77, warehouse_task_id: 5,
  warehouse_id: 8, task_warehouse_id: 8, head_warehouse_id: 8, item_warehouse_id: null,
}
function adjustmentReceipt(action) {
  const create = action === 'create'
  return {
    status: 'success', resourceType: create ? 'sale_order' : 'sale_order_adjustment_request', resourceId: create ? 77 : 22,
    data: {
      id: 22, requestNo: 'R22', warehouseTaskId: 5, ...(action === 'cancel' ? {} : { saleOrderId: 77 }),
      ...(create ? { warehouseId: 8, diffSnapshot: { items: [] } } : {}),
    },
  }
}
test('ERP 申请、确认和撤回实际回执按原申请、任务和整张销售单复核，撤回结果不强求单号 ID', async () => {
  for (const action of ['create', 'confirm', 'cancel']) {
    const receipt = adjustmentReceipt(action)
    const base = 'sale.adjustment-request.' + action
    for (const matchedAction of [base, base + '.' + receipt.resourceId]) {
      const check = (rows, warehouses = [8], result = receipt) => assertReceiptScope(
        readOnlyLookup(/FROM sale_order_adjustment_requests r[\s\S]*JOIN warehouse_tasks[\s\S]*JOIN sale_orders[\s\S]*JOIN sale_order_items/, 22, rows),
        result, warehouses, { requestedAction: 'sale', matchedAction },
      )
      await check([adjustmentOwner])
      await check([{ ...adjustmentOwner, task_warehouse_id: 9 }], [8, 9])
      for (const field of ['warehouse_id', 'task_warehouse_id', 'head_warehouse_id', 'item_warehouse_id']) {
        await assert.rejects(check([adjustmentOwner, { ...adjustmentOwner, [field]: 9 }]), deniedWarehouse)
      }
      if (action === 'create') {
        await assert.rejects(check([adjustmentOwner], [8], { ...receipt, data: { ...receipt.data, warehouseId: 9 } }), deniedWarehouse)
      }
      for (const rows of [[], [{ ...adjustmentOwner, request_no: 'other' }], [{ ...adjustmentOwner, warehouse_task_id: 6 }], [{ ...adjustmentOwner, task_warehouse_id: null }]]) {
        await assert.rejects(check(rows, null), { code: 'SALE_ADJUSTMENT_RECEIPT_INVALID', statusCode: 409 })
      }
      await assert.rejects(check([adjustmentOwner], null, { ...receipt, resourceId: 99 }), { code: 'SALE_ADJUSTMENT_RECEIPT_INVALID' })
      await assert.rejects(assertReceiptScope({}, receipt, null, { matchedAction: base + '.99' }), { code: 'SALE_ADJUSTMENT_RECEIPT_INVALID' })
    }
  }
})
test('退货及改单结果待确认、未命中或已失败时不猜单据，不触发查单', async () => {
  for (const status of ['pending', 'not_found', 'failed']) {
    await assertReturnCreateReceipt({}, { status }, [], { matchedAction: 'saleReturn.create' })
    await assertReceiptScope({}, { status }, [], { matchedAction: 'sale.adjustment-request.create' })
  }
})
const taskHelpers = load('modules/warehouse-tasks/warehouse-tasks.helpers.js', {
  ...guardDeps, '../packages/package-label': {}, '../../utils/codeGenerator': {}, '../../constants/warehouseTaskStatus': {}, '../../utils/logger': {},
})
const { assertAdjustmentReceipt } = load('modules/warehouse-tasks/warehouse-tasks.adjust-receipt.js', {
  '../../utils/AppError': AppError, './warehouse-tasks.helpers': taskHelpers,
})
test('现场截停回报仅按申请和原任务单仓验用户与设备，兼容旧固定动作，其他销售行不能妨碍本仓', async () => {
  const base = 'warehouse.adjustment-request.report-intercept'
  const result = adjustmentReceipt('report')
  for (const action of [base, base + '.22']) {
    const check = (scopeWarehouseIds, pdaWarehouseId, rows = [adjustmentOwner], receipt = result) =>
      assertAdjustmentReceipt(readOnlyLookup(/FROM sale_order_adjustment_requests r[\s\S]*JOIN warehouse_tasks/, 22, rows),
        receipt, action, { scopeWarehouseIds, pdaWarehouseId })
    await check([8], 8, [{ ...adjustmentOwner, head_warehouse_id: 9, item_warehouse_id: 9 }])
    await check(null, 8)
    await check([8], null)
    await assert.rejects(check([9], 8), deniedWarehouse)
    await assert.rejects(check([8, 9], 9), { code: 'PDA_WAREHOUSE_MISMATCH', statusCode: 403 })
    await assert.rejects(check(null, 9), { code: 'PDA_WAREHOUSE_MISMATCH' })
    await assert.rejects(check([8], 8, [{ ...adjustmentOwner, task_warehouse_id: 9 }]), deniedWarehouse)
    await assert.rejects(check([8], 8, [{ ...adjustmentOwner, warehouse_id: 9 }]), deniedWarehouse)
    for (const rows of [[], [{ ...adjustmentOwner, sale_order_id: 78 }], [{ ...adjustmentOwner, warehouse_task_id: 6 }]]) {
      await assert.rejects(check(null, 8, rows), { statusCode: 409 })
    }
    await assert.rejects(check(null, 8, [adjustmentOwner], { ...result, resourceId: 23 }), { statusCode: 409 })
    await assertAdjustmentReceipt({}, { status: 'pending' }, action, { scopeWarehouseIds: [] })
  }
})
test('反向验证：移除实际采购回执范围门，既定403断言会自然失败', async () => {
  const f = receiptFixture()
  const mutant = load('modules/purchase/purchase.create-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope }, source => {
    const line = "  assertInScope(scopeWarehouseIds, order.warehouse_id, '采购单')"
    assert.equal(source.split(line).length, 2, 'Exactly one actual scope gate is removed only inside this VM')
    return source.replace(line, '')
  })
  await assert.rejects(async () => {
    await assert.rejects(mutant.assertPurchaseCreateReceipt(f.db, successReceipt, [9], { matchedAction: 'purchase.create' }), e => e.statusCode === 403)
  }, e => e.code === 'ERR_ASSERTION' && /Missing expected rejection/.test(e.message))
})

test('采购新建、计划转单在锁内复核商品基本单位，旧回执仍可读取', async () => {
  const products = [{ id: 5, unit: '包', is_active: 1 }]
  for (const plan of [false, true]) {
    const f = fixture({ products })
    const input = { ...body, scopeWarehouseIds: [8] }
    const write = plan ? f.service.createWithinTransaction(f.conn, { ...input, sourcePlanId: 7 }) : f.service.create(input)
    await assert.rejects(write, { statusCode: 409, code: plan ? 'PROCUREMENT_BASE_UNIT_CHANGED' : 'PURCHASE_BASE_UNIT_CHANGED' })
    const checks = f.queries.filter(q => q.sql.includes('FROM product_items'))
    assert.equal(checks.length, 1)
    assert.match(checks[0].sql, /\bunit\b.*FOR SHARE/)
    assert.ok(!f.events.some(e => ['head', 'item', 'receipt', 'commit'].includes(e)))
    if (!plan) assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
  }
  const replay = fixture({ products, replay: true })
  assert.equal((await replay.service.create({ ...body, scopeWarehouseIds: [8] })).id, 81)
  assert.ok(!replay.queries.some(q => q.sql.includes('FROM product_items')))
})
