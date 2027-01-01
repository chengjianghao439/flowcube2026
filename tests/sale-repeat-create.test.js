// 真实销售创建/路由/控制器，只有数据库及依赖业务边界stub；不启动HTTP或数据库。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const base = path.join(__dirname, '../backend/src')
const AppError = require('../backend/src/utils/AppError')
function load(file, replacements) {
  const filename = path.join(base, file), module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => Object.hasOwn(replacements, name) ? replacements[name] : {} }, { filename })
  return module.exports
}
function creation({ late = false, replay = false, rollbackFails = false, pending = false, storedReplay = false, storedHead = 8, storedLines = [9], missingResource = false } = {}) {
  const events = [], queries = []
  const conn = {
    async beginTransaction() { events.push('begin') }, async rollback() { events.push('rollback'); if (rollbackFails) throw Error('rollback lost') }, release() { events.push('release') },
    async query(sql) {
      queries.push(sql)
      if (sql.includes('FROM sale_customers')) return [[{ id: 4, name: '当前客户', is_active: late ? 1 : 0 }]]
      if (sql.includes('FROM inventory_warehouses')) return [[{ id: 8, name: '当前仓', is_active: 1 }]]
      if (sql.includes('FROM product_items')) return [[]]
      if (sql.includes('INSERT INTO sale_orders')) return [{ insertId: 81 }]
      if (sql.includes('INSERT INTO sale_order_events')) return [{}]
      if (sql.includes('FROM operation_requests')) return [missingResource ? [] : [{ resource_type: storedReplay ? 'sale_order' : 'wrong', resource_id: 81 }]]
      if (sql.includes('FROM sale_orders')) return [storedHead == null ? [] : [{ id: 81, warehouse_id: storedHead, commercial_model: null }]]
      if (sql.includes('FROM sale_order_items')) return [storedLines.map(warehouse_id => ({ warehouse_id }))]
      throw Error(`未stub SQL ${sql}`)
    },
  }
  const svc = load('modules/sale/sale.service.js', {
    './sale.events': require('../backend/src/modules/sale/sale.events'),
    '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/AppError': AppError,
    '../../utils/warehouseScope': storedReplay ? realScope : { assertInScope: () => {} }, '../../constants/settlementType': { SETTLEMENT_TYPE: { CASH: 1 } },
    './sale.commercial-store': { assertRequestKey: () => {} }, './sale.items': { insertSaleItems: async () => {} },
    '../../utils/unitConversion': { round2: n => n, foldEntryItems: async () => [] }, '../../utils/codeGenerator': { generateDailyCode: async () => 'S81' },
    './sale.contracts': { assertDiscountWithinTotal: () => {} },
    '../../utils/operationRequest': { beginCreationOperationRequest: async () => { if (pending) throw new AppError('处理中', 409, 'OPERATION_REQUEST_PENDING'); return { enabled: true, id: 1, replay, responseData: { id: 81, orderNo: 'S81' } } }, completeOperationRequest: async () => events.push('receipt') },
    '../fulfillment/fulfillment.refresh': { commitFulfillment: async () => { events.push('commit-started'); throw new AppError('提交阶段未知', 409, 'COMMIT_UNKNOWN') } },
  })
  return { svc, events, queries }
}
const input = { customerId: 4, warehouseId: 8, items: [], operator: { userId: 9 }, requestKey: 'original' }
test('重复创建首发事务明确回滚，返回修正出口；旧普通创建契约不变', async () => {
  const f = creation()
  await assert.rejects(f.svc.create({ ...input, repeatCreate: true }), e => e.statusCode === 400 && e.data?.saleCreateNotExecuted === true)
  assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
  await assert.rejects(creation().svc.create(input), e => e.statusCode === 400 && !e.data?.saleCreateNotExecuted)
})
test('待处理/回放领域拒绝/提交开始后/回滚失败均不能声称未执行', async () => {
  for (const options of [{ pending: true }, { replay: true }, { late: true }, { rollbackFails: true }]) {
    await assert.rejects(creation(options).svc.create({ ...input, repeatCreate: true, ...(options.replay ? { commercialModel: 'kit-v1' } : {}) }), e => !e.data?.saleCreateNotExecuted)
  }
})
test('来源GET保留SALE_VIEW原路由门；控制器只委派原scope与严格rawId', async () => {
  const registrations = [], permission = code => Object.assign(() => {}, { code }), ctrl = { reorderSource: () => {} }
  const router = { use() {}, get: (p, ...handlers) => registrations.push({ p, handlers }), post() {}, put() {}, delete() {} }
  load('modules/sale/sale.routes.js', { express: { Router: () => router }, './sale.controller': ctrl, '../../middleware/auth': { authMiddleware() {}, requirePermission: permission }, '../../constants/permissions': { PERMISSIONS: { SALE_ORDER_VIEW: 'sale.order.view' } }, '../../utils/route': { validateBody: () => () => {}, validatePositiveIntParam: () => () => {} } })
  const route = registrations.find(r => r.p === '/:id/reorder-source')
  assert.equal(route.handlers[0].code, 'sale.order.view'); assert.equal(route.handlers[1], ctrl.reorderSource)
  let args, sent
  const controller = load('modules/sale/sale.controller.js', { './sale.service': {}, './sale.reorder-source': { findReorderSource: async (...a) => { args = a; return { id: 80 } } }, '../../utils/response': { successResponse: (_res, d) => { sent = d } } })
  await controller.reorderSource({ params: { id: '080' }, user: { warehouseIds: [] } }, {}, e => { throw e })
  assert.equal(args[0], '080'); assert.deepEqual(args[1], []); assert.equal(sent.id, 80)
})
test('创建opt-in只读header，不信body冒充，原key/operator/scope保留', async () => {
  let input
  const controller = load('modules/sale/sale.controller.js', { './sale.service': { create: async p => { input = p; return { id: 81 } } }, '../../utils/response': { successResponse: () => {} }, '../../utils/operator': { getOperatorFromRequest: () => ({ userId: 9 }) }, '../../utils/requestKey': { extractRequestKey: () => 'original' } })
  for (const header of [undefined, '1']) {
    await controller.create({ body: { repeatCreate: true }, get: () => header, user: { warehouseIds: [] } }, {}, e => { throw e })
    assert.equal(input.repeatCreate, header === '1'); assert.equal(input.requestKey, 'original'); assert.equal(input.operator.userId, 9); assert.deepEqual(input.scopeWarehouseIds, [])
  }
})
const realScope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })

// 模拟同一事务的旧快照仍显示启用，锁定读才返回主档现值。真实并发另用隔离库验证。
function draftMasterFixture({ disabled, replay = false } = {}) {
  const reads = [], writes = [], events = []
  const order = { id: 81, warehouse_id: 8, status: 1 }
  const conn = {
    async beginTransaction() { events.push('begin') },
    async rollback() { events.push('rollback') },
    release() { events.push('release') },
    async query(sql, params) {
      const shared = /\bFOR SHARE\s*$/.test(sql)
      const master = (kind, id, name) => {
        reads.push({ kind, shared })
        return { id, name: shared ? name : '旧' + name, is_active: shared && disabled === kind ? 0 : 1 }
      }
      if (sql.includes('FROM sale_customers')) {
        assert.deepEqual([...params], [4])
        return [[master('customer', 4, '客户')]]
      }
      if (sql.includes('FROM inventory_warehouses')) {
        assert.deepEqual([...params[0]], [8, 9])
        if (shared) assert.match(sql, /ORDER BY id FOR SHARE$/)
        return [[master('head', 8, '主仓'), master('line', 9, '行仓')]]
      }
      if (sql.includes('FROM product_items')) return [[{ ...master('product', 11, '商品'), code: 'P11', unit: '件' }]]
      if (sql.includes('FROM carriers')) {
        assert.deepEqual([...params], [12])
        return [[master('carrier', 12, '承运商')]]
      }
      if (sql.includes('AS has_open_work')) {
        assert.deepEqual([...params], [81, 81, 81, 1, 81])
        return [[{ has_open_work: 0 }]]
      }
      if (sql.startsWith('SELECT * FROM sale_order_items')) return [[]]
      if (/^(INSERT INTO|UPDATE|DELETE FROM) sale_order/.test(sql)) {
        writes.push({ sql, params })
        return [{ insertId: 81 }]
      }
      throw Error('未建模的销售查询 ' + sql)
    },
  }
  const noop = () => {}
  const adjustment = (_id, body, helpers) => helpers.hydrateSaleInput(conn, body)
  const svc = load('modules/sale/sale.service.js', {
    '../../config/db': { pool: { getConnection: async () => conn } },
    '../../utils/AppError': AppError,
    '../../utils/cashMoney': require('../backend/src/utils/cashMoney'),
    '../../utils/backendTime': { beijingTodayYmd: () => '2027-01-02' },
    '../../utils/warehouseScope': realScope,
    './sale.reservation-ledger': require('../backend/src/modules/sale/sale.reservation-ledger'),
    '../../utils/statusTransition': { lockStatusRow: async () => order },
    '../../constants/documentStatusRules': require('../backend/src/constants/documentStatusRules'),
    '../../constants/settlementType': require('../backend/src/constants/settlementType'),
    '../../utils/operationRequest': {
      beginCreationOperationRequest: async () => ({ replay }),
      completeOperationRequest: async () => events.push('receipt'),
    },
    '../../utils/codeGenerator': { generateDailyCode: async () => 'S81' },
    '../fulfillment/fulfillment.refresh': { captureDimensions: noop, commitFulfillment: async () => events.push('commit') },
    '../fulfillment/fulfillment.sale-items': { snapshotItemCommitments: noop, restoreItemCommitments: noop },
    '../document-activity/document-change-audit': {
      normalizeReason: noop, assertChangeRequest: noop, bindChangeRequest: noop, captureSaleSnapshot: noop, appendChangeAudit: noop,
    },
    '../disposal/disposal.handling.target-guards': { readLink: noop, assertEditable: noop, assertSaleItems: noop },
    '../logistics/shipping-products': require('../backend/src/modules/logistics/shipping-products'),
    './sale.commercial-store': { ...require('../backend/src/modules/sale/sale.edit-baseline'), assertRequestKey: noop },
    './sale.edit-baseline': require('../backend/src/modules/sale/sale.edit-baseline'),
    './sale.contracts': require('../backend/src/modules/sale/sale.contracts'),
    './sale.shipping-quantity': require('../backend/src/modules/sale/sale.shipping-quantity'),
    './sale.items': require('../backend/src/modules/sale/sale.items'),
    './sale.events': require('../backend/src/modules/sale/sale.events'),
    './sale.adjust-command': { requestAdjustment: adjustment },
    './sale.adjustment-requests': { submitAdjustmentRequest: adjustment },
  })
  const body = { ...input, carrierId: 12, items: [{ productId: 11, warehouseId: 9, quantity: 2, unitPrice: 1.2345 }] }
  return { save: method => method === 'create' ? svc.create(body) : svc[method](81, body), reads, writes, events }
}

for (const method of ['create', 'update']) {
  for (const [kind, message] of [
    ['customer', /客户已停用/], ['head', /仓库「主仓」已停用/], ['line', /仓库「行仓」已停用/],
    ['product', /商品「商品」已停用/], ['carrier', /承运商「承运商」已停用/],
  ]) {
    test('销售草稿 ' + method + ' 旧快照启用但 ' + kind + ' 现已停用时不写单', async () => {
      const f = draftMasterFixture({ disabled: kind })
      await assert.rejects(f.save(method), e => e.statusCode === 400 && message.test(e.message))
      assert.ok(f.reads.some(x => x.kind === kind && x.shared))
      if (kind === 'customer') assert.deepEqual(f.reads, [{ kind: 'customer', shared: true }])
      assert.deepEqual(f.writes, [])
      assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
    })
  }
  test('销售草稿 ' + method + ' 按顺序锁定当前主档，使用最新名称并保留单价和行额', async () => {
    const f = draftMasterFixture()
    await f.save(method)
    assert.deepEqual(f.reads.map(x => x.kind), ['customer', 'head', 'line', 'product', 'carrier'])
    assert.ok(f.reads.every(x => x.shared))
    const header = f.writes[0].params
    assert.equal(header[method === 'create' ? 2 : 1], '客户')
    assert.equal(header[method === 'create' ? 4 : 3], '主仓')
    // 新建时 sale_date 取数据库当天，ship_date 使用北京时间。更新不补写缺失的原日期。
    const shipDateIndex = method === 'create' ? 5 : 4
    assert.equal(header[shipDateIndex], method === 'create' ? '2027-01-02' : null)
    assert.equal(header[shipDateIndex + 5], 12)
    assert.equal(header[shipDateIndex + 6], '承运商')
    const row = f.writes.find(x => x.sql.startsWith('INSERT INTO sale_order_items')).params[0][0]
    assert.equal(row[2], '行仓')
    assert.equal(row[5], '商品')
    assert.equal(row[14], 1.2345)
    assert.equal(row[15], 2.47)
    assert.deepEqual(f.events, ['begin', 'receipt', 'commit', 'release'])
  })
}
test('草稿编辑旧回执不重新校验客户，执行期与审批改单不提前取得客户共享锁', async () => {
  const prior = draftMasterFixture({ disabled: 'customer', replay: true })
  await prior.save('update')
  assert.deepEqual(prior.reads, [])
  assert.deepEqual(prior.writes, [])
  assert.deepEqual(prior.events, ['begin', 'rollback', 'release'])
  for (const method of ['requestAdjustment', 'submitAdjustmentRequest']) {
    const f = draftMasterFixture()
    await f.save(method)
    assert.deepEqual(f.reads.filter(x => x.shared).map(x => x.kind), ['product'])
  }
})

test('普通create同原载荷重放核已存头仓及全部行当前scope，不新建订单', async () => {
  const original = { ...input, repeatCreate: true, items: [{ productId: 11, quantity: 1, warehouseId: 9 }] }
  const allowed = creation({ replay: true, storedReplay: true })
  assert.equal((await allowed.svc.create({ ...original, scopeWarehouseIds: [8, 9] })).id, 81)
  const denied = creation({ replay: true, storedReplay: true })
  await assert.rejects(denied.svc.create({ ...original, scopeWarehouseIds: [8] }), e => e.statusCode === 403 && !e.data?.saleCreateNotExecuted)
  const movedHead = creation({ replay: true, storedReplay: true, storedHead: 9, storedLines: [8] })
  await assert.rejects(movedHead.svc.create({ ...original, scopeWarehouseIds: [8] }), e => e.statusCode === 403)
  for (const f of [allowed, denied, movedHead]) {
    assert.ok(!f.queries.some(sql => sql.includes('INSERT')))
    assert.ok(!f.queries.some(sql => sql.includes('FROM sale_customers')), 'replay does not rehydrate or price the old order')
    assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
  }
})
test('普通create重放缺原resource或存储单头failclosed而不编造成功', async () => {
  for (const options of [{ missingResource: true }, { storedHead: null }]) {
    const f = creation({ replay: true, storedReplay: true, ...options })
    await assert.rejects(f.svc.create({ ...input, scopeWarehouseIds: [8, 9] }), e => e.statusCode === 409)
    assert.ok(!f.queries.some(sql => sql.includes('INSERT')))
  }
})
const createReceipt = { status: 'success', resourceType: 'sale_order', resourceId: 81, data: { id: 81, orderNo: 'S81' } }
const createContext = { requestedAction: 'sale.create', matchedAction: 'sale.create.1234567890abcdef' }
function receiptFixture(rows = [{ id: 81, commercial_model: null, head_warehouse_id: 8, warehouse_id: 8 }]) {
  const queries = [], pool = { query: async (sql, params) => { queries.push({ sql, params }); return [rows] } }
  const guard = load('modules/sale/sale.commercial-receipts.js', { '../../utils/warehouseScope': realScope, '../../utils/AppError': AppError })
  return { pool, guard, queries }
}
// 真实异域回执守卫按 action 提前返回；越仓判定仍由上面的真实销售守卫完成。
const foreignReceiptDeps = {
  '../inbound-tasks/inbound-tasks.create-receipt': load('modules/inbound-tasks/inbound-tasks.create-receipt.js', { '../../utils/AppError': AppError, './inbound-tasks.edit-rules': {} }),
  '../inbound-tasks/inbound-tasks.edit-receipt': load('modules/inbound-tasks/inbound-tasks.edit-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': realScope }),
  '../print-jobs/print-jobs.reprint-intent': load('modules/print-jobs/print-jobs.reprint-intent.js', { crypto: require('node:crypto'), '../../utils/AppError': AppError, '../../utils/warehouseScope': realScope, '../../utils/operationRequest': {}, './print-jobs.reprint-source': {} }),
}
test('普通sale.create本人成功回执核完整头仓及每行当前范围，空范围拒绝且NULL全仓', async () => {
  const f = receiptFixture()
  await f.guard.assertReceiptScope(f.pool, createReceipt, [8], createContext)
  await assert.rejects(f.guard.assertReceiptScope(f.pool, createReceipt, [], createContext), e => e.statusCode === 403)
  for (const rows of [[{ id: 81, commercial_model: null, head_warehouse_id: 9, warehouse_id: 8 }], [{ id: 81, commercial_model: null, head_warehouse_id: 8, warehouse_id: 9 }]]) {
    const bad = receiptFixture(rows); await assert.rejects(bad.guard.assertReceiptScope(bad.pool, createReceipt, [8], createContext), e => e.statusCode === 403)
  }
  await f.guard.assertReceiptScope(f.pool, createReceipt, null, createContext)
  assert.equal(f.queries[0].params[0], 81)
})
test('create回执缺原资源/错类型ID/宽请求或不匹配action必须failclosed；pending/not_found不编造成功', async () => {
  for (const value of [{ ...createReceipt, resourceType: 'purchase_order' }, { ...createReceipt, resourceId: 0 }, { ...createReceipt, data: { id: 82 } }]) {
    const f = receiptFixture(); await assert.rejects(f.guard.assertReceiptScope(f.pool, value, [8], createContext), e => e.code === 'SALE_CREATE_RECEIPT_INVALID')
  }
  for (const context of [{ ...createContext, requestedAction: 'sale' }, { ...createContext, matchedAction: 'sale.adjust.81' }, { ...createContext, requestedAction: 'sale.create.aaaaaaaaaaaaaaaa' }]) {
    const f = receiptFixture(); await assert.rejects(f.guard.assertReceiptScope(f.pool, createReceipt, [8], context), e => e.code === 'SALE_CREATE_RECEIPT_INVALID')
  }
  const missing = receiptFixture([]); await assert.rejects(missing.guard.assertReceiptScope(missing.pool, createReceipt, [8], createContext), e => e.code === 'SALE_CREATE_RECEIPT_INVALID')
  const f = receiptFixture()
  for (const status of ['pending', 'not_found']) await f.guard.assertReceiptScope(f.pool, { status, data: null }, [], createContext)
  assert.equal(f.queries.length, 0)
})
test('真实本人status控制器传原action匹配和当前scope，普通create越仓不返回成功；其它旧动作不加权', async () => {
  const f = receiptFixture([{ id: 81, commercial_model: null, head_warehouse_id: 8, warehouse_id: 9 }])
  const controller = load('modules/system/system.controller.js', {
    ...foreignReceiptDeps,
    '../../utils/operationRequest': { getScopedOperationRequestStatus: async input => { assert.equal(input.userId, 9); input.receiptContext.matchedAction = createContext.matchedAction; return createReceipt } },
    '../../config/db': { pool: f.pool }, '../sale/sale.commercial-receipts': f.guard,
    './system.split-device': { ensureSplitReceiptDevice: async () => {} }, '../inventory/inventory.split-receipt': { assertSplitReceipt: async () => {} },
    '../packages/packages.receipt-guard': { assertPrintLabelReceiptConsistent: () => {} }, '../../utils/response': { successResponse: () => { throw Error('越仓不得成功') } },
  })
  let error
  await controller.requestStatus({ params: { key: 'original' }, query: { action: 'sale.create' }, user: { userId: 9, warehouseIds: [8] } }, {}, e => { error = e })
  assert.equal(error?.statusCode, 403)
  const old = receiptFixture([{ commercial_model: null, head_warehouse_id: 9, warehouse_id: 9 }])
  await old.guard.assertReceiptScope(old.pool, createReceipt, [8], { requestedAction: 'sale.ship', matchedAction: 'sale.ship.81' })
})
