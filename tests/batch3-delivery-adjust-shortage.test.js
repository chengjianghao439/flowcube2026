'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const {
  adjustSaleSchema,
  updateDeliveryInfoSchema,
} = require('../backend/src/modules/sale/sale.contracts')

const ROOT = path.resolve(__dirname, '..')

test('3A 契约：updateDeliveryInfoSchema 校验收货与物流字段，路由与服务受权限与运单提交保护', () => {
  const ok = updateDeliveryInfoSchema.safeParse({
    carrierId: 5,
    freightType: 1,
    receiverName: '张三',
    receiverPhone: '13800138000',
    receiverAddress: '广东省深圳市南山区科技园',
    changeReason: '客户临时改收货地址',
  })
  assert.equal(ok.success, true)

  const badFreight = updateDeliveryInfoSchema.safeParse({ freightType: 9 })
  assert.equal(badFreight.success, false)

  const routesSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.routes.js'), 'utf8')
  assert.ok(routesSrc.includes("router.put('/:id/delivery-info'") && routesSrc.includes('PERMISSIONS.SALE_ORDER_UPDATE'))

  const svcSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.delivery-info.js'), 'utf8')
  assert.ok(svcSrc.includes('DELIVERY_INFO_WAYBILL_SUBMITTED'), '已提交快递平台的运单必须 409 拦截修改')
  assert.ok(svcSrc.includes('DELIVERY_INFO_PRINT_LOCKED'), '已打印箱贴或运单必须 409 拦截修改发货与物流信息')
  assert.ok(svcSrc.includes('getDeliveryInfoPrintLock'), '收货物流模块必须导出共用打印锁定检测')
  assert.ok(svcSrc.includes("j.ref_type = 'package'") && svcSrc.includes("j.ref_type = 'waybill'"), '打印锁定须同时覆盖箱贴与运单打印记录')
  assert.ok(svcSrc.includes('FROM logistics_waybills') && svcSrc.includes('FOR UPDATE'), '修改收货物流必须锁定关联运单防竞态')

  const adjustSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8')
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_HEADER_READ_ONLY'), '改单仍须锁定禁止修改的表头字段')
  assert.ok(adjustSrc.includes('headerUpdate') && adjustSrc.includes('SET total_amount=?, ship_date=?, carrier_id=?'), '未发送库房的占库期改单须支持同步更新发货与物流字段')
})

test('3B 契约：adjustSaleSchema 支持可选 targetTaskId 且单任务改单保护已出库量并批量更新', () => {
  const ordinaryWithTask = adjustSaleSchema.safeParse({
    customerId: 1,
    customerName: '测试客户',
    warehouseId: 2,
    warehouseName: '二号仓',
    targetTaskId: 99,
    items: [{ productId: 10, productCode: 'P10', productName: '商品', unit: '个', quantity: 3, unitPrice: 12 }],
  })
  assert.equal(ordinaryWithTask.success, true)
  assert.equal(ordinaryWithTask.data.targetTaskId, 99)

  const adjustSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/sale/sale.adjust-command.js'), 'utf8')
  assert.ok(adjustSrc.includes('async function adjustSingleTaskWithinTransaction('))
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_BELOW_SHIPPED'), '单任务改单必须保护已出库数量不被削减')
  assert.ok(adjustSrc.includes('SALE_ADJUSTMENT_TASK_MISMATCH'), '单任务改单必须核验任务归属当前销售单')
  assert.ok(adjustSrc.includes('SET quantity = CASE id'), '单任务改单写回销售明细必须使用批量 CASE UPDATE')
})

// 运行真实校验、金额、数量、仓权和资源回执逻辑，只替换数据库及无关副作用。
function adjustmentFixture({
  taskWarehouse = 1, lineWarehouse = taskWarehouse, requestWarehouse = taskWarehouse,
  discount = 0, legacy = false, taskParts = [4], extraLines = [], frozen = null,
} = {}) {
  const order = { id: 77, warehouse_id: 1, customer_id: 11, status: 3, task_id: 8, total_amount: 100, discount_amount: discount,
    cash_policy: frozen ? 'cash-cents-v1' : null }
  const creditAmounts = []
  const task = { id: 8, warehouse_id: taskWarehouse, sale_order_id: 77, status: 2 }
  const line = { id: 51, order_id: 77, warehouse_id: lineWarehouse, product_id: 42, product_name: '合成商品', unit: '件',
    unit_price: 10, quantity: 10, shipped_qty: 6, reserved_qty: 10, dispatched_qty: 10, amount: 100 }
  order.total_amount += extraLines.reduce((total, row) => total + row.amount, 0)
  const request = { id: 22, sale_order_id: 77, warehouse_task_id: 8, warehouse_id: requestWarehouse, task_warehouse_id: taskWarehouse, status: 1 }
  const events = []
  const conn = {
    async beginTransaction() {}, async rollback() { events.push('rollback') }, async commit() { events.push('commit') }, release() {},
    async query(sql, params = []) {
      if (sql.includes('FROM operation_requests')) {
        const [key, action] = params
        const creating = key === 'create'
        const resourceId = creating ? order.id : request.id
        if (action !== 'sale.adjustment-request.' + key + (legacy ? '' : '.' + resourceId)) return [[]]
        return [[{ id: 3, status: 1, resource_id: resourceId, resource_type: creating ? 'sale_order' : 'sale_order_adjustment_request',
          response_json: JSON.stringify({ id: request.id, warehouseTaskId: task.id, warehouseId: taskWarehouse, saleOrderId: order.id }) }]]
      }
      if (sql.includes('INSERT INTO operation_requests')) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' })
      if (sql.includes('FROM sale_orders WHERE')) return [[order]]
      if (sql.includes('FROM sale_ordinary_return_bases')) {
        assert.deepEqual([...params], [77])
        assert.match(sql, /FOR SHARE/)
        return [frozen ? [frozen] : []]
      }
      if (sql.includes('FROM sale_order_adjustments h')) {
        assert.deepEqual([...params], [order.id])
        return [[]]
      }
      if (sql.includes('FROM sale_order_items')) return [[line, ...extraLines]]
      if (sql.includes('FROM stock_reservations')) {
        assert.deepEqual([...params], [order.id])
        return [[{ product_id: 42, warehouse_id: lineWarehouse, active_qty: 4, minimum_qty: 4 }]]
      }
      if (sql.includes('FROM warehouse_task_items')) return [taskParts.map(required_qty => ({ product_id: 42, required_qty }))]
      if (sql.includes('FROM sale_order_adjustment_requests WHERE warehouse_task_id')) return [[]]
      if (sql.includes('FROM sale_order_adjustment_requests')) return [[request]]
      if (sql.includes('INSERT INTO sale_order_adjustment_requests')) {
        request.diff_snapshot_json = JSON.parse(params[6])
        events.push('insert')
        return [{ insertId: request.id }]
      }
      if (sql.includes('UPDATE warehouse_tasks')) { events.push('pause'); return [{ affectedRows: 1 }] }
      throw Error('未预期的 SQL ' + sql)
    },
  }
  const pool = { query: conn.query, getConnection: async () => conn }
  const deps = {
    '../../config/db': { pool }, '../config/db': { pool }, './runtimeLifecycle': {},
    '../../utils/statusTransition': { lockStatusRow: async (_, { table, id }) => table === 'sale_orders' ? { ...order, id } : task },
    '../../utils/codeGenerator': { generateDailyCode: async () => 'ADR' }, '../../utils/lockOrder': { resetLockOrder() {} },
    './sale.reservation-ledger': require('../backend/src/modules/sale/sale.reservation-ledger'),
    './sale.events': { appendSaleEvent: async () => {} }, './sale.commercial-store': require('../backend/src/modules/sale/sale.edit-baseline'),
    '../disposal/disposal.handling.target-guards': { readLink: async () => null, assertEditable() {} },
    '../warehouse-tasks/warehouse-task-events.service': { WT_EVENT: {}, record: async () => {} },
  }
  function load(modulePath) {
    const filename = path.join(ROOT, 'backend/src', modulePath + '.js')
    const realRequire = createRequire(filename)
    const mod = { exports: {} }
    const resolve = name => {
      if (Object.hasOwn(deps, name)) return deps[name]
      if (name === './sale.ordinary-return-money' || name === './sale.frozen-amounts') return realRequire(name)
      if (/^(?:node:crypto|\.\/AppError|\.\/sale\.(contracts|shipping-quantity|edit-baseline)|\.\.\/\.\.\/(?:utils\/(AppError|warehouseScope|saleDocumentScope|unitConversion|cashMoney)|constants\/\w+))$/.test(name)) return realRequire(name)
      return {}
    }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: mod, exports: mod.exports, require: resolve, Map, Set, Date, JSON }, { filename })
    return mod.exports
  }
  deps['../../utils/operationRequest'] = load('utils/operationRequest')
  deps['./sale.adjust-command'] = { ...load('modules/sale/sale.adjust-command'),
    assertCreditForAdjustedOrder: async (_, { newTotal, frozenAmounts }) => {
      creditAmounts.push(frozenAmounts)
      events.push('credit:' + newTotal)
    } }
  const service = load('modules/sale/sale.adjustment-requests')
  const options = (action, scopeWarehouseIds = [1]) => ({ scopeWarehouseIds, requestKey: action, operator: { userId: 9 } })
  const submit = (quantity, warehouseId = taskWarehouse, extra = {}) => service.submitAdjustmentRequest(order.id, {
    ...adjustSaleSchema.parse({ customerId: 11, customerName: '合成客户', warehouseId: 1, warehouseName: '一仓', targetTaskId: 8, discountAmount: discount,
      items: [{ productId: 42, productCode: 'P', productName: '合成商品', unit: '件', unitPrice: 10, quantity, warehouseId }] }),
    ...options(null, [1, 2]), ...extra,
  }, { hydrateSaleInput: async (_, input) => input, assertNoDuplicateSaleItemLines() {} })
  return { service, events, submit, options, creditAmounts }
}

test('单任务申请按剩余 4 件计算差异，按含已发 6 件的整单金额校验授信和折扣', async () => {
  const f = adjustmentFixture()
  const { diffSnapshot: snapshot } = await f.submit(5)
  assert.deepEqual([snapshot.oldTotal, snapshot.newTotal], [100, 110])
  assert.deepEqual(Array.from(snapshot.items, i => [i.oldQty, i.newQty, i.delta, i.changeType]), [[4, 5, 1, 'increase']])
  assert.deepEqual(f.events, ['credit:110', 'insert', 'pause', 'commit'])
  assert.equal((await adjustmentFixture({ discount: 60 }).submit(5)).diffSnapshot.newTotal, 110)
  assert.equal((await adjustmentFixture().submit(10)).diffSnapshot.newTotal, 160)
  assert.equal((await adjustmentFixture().submit(3)).diffSnapshot.newTotal, 90)
})

test('单任务改单量价先精确相乘再按分舍入，浮点尾差不阻止合法调整', async () => {
  for (const [unitPrice, expected] of [[9.98, 89.82], [1.005, 9.05], [0.0001, 0]]) {
    const f = adjustmentFixture()
    const extra = { items: [{ productId: 42, productName: '合成商品', unit: '件', unitPrice, quantity: 3, warehouseId: 1 }] }
    assert.equal((await f.submit(3, 1, extra)).diffSnapshot.newTotal, expected)
    assert.deepEqual(f.events, ['credit:' + expected, 'insert', 'pause', 'commit'])
  }
})

test('首发已冻结的原成交行不接受超量、换价、换源或新增行，未挂起前拒绝，范围内仍可调整', async () => {
  const source = { id: 51, productId: 42, warehouseId: 1, unitPrice: '10.00000000', quantity: '10.00', amount: '100.00' }
  const basis = (change = {}) => ({
    order_id: 77, basis_origin: 'first_real_ship', gross_basis: '100.00', discount_basis: '0.00', net_basis: '100.00',
    source_snapshot: JSON.stringify({ version: 2, items: [{ ...source, ...change }] }),
  })
  const item = { productId: 42, productCode: 'P', productName: '合成商品', unit: '件', unitPrice: 10, quantity: 3, warehouseId: 1 }
  for (const [frozen, quantity, extra] of [
    [basis(), 5], [basis({ warehouseId: 2 }), 3], [basis({ productId: 99 }), 3], [basis({ id: 53 }), 3],
    [basis(), 3, { items: [{ ...item, unitPrice: 9.98 }] }],
    [basis(), 3, { items: [item, { ...item, productId: 43 }] }],
  ]) {
    const f = adjustmentFixture({ frozen })
    await assert.rejects(f.submit(quantity, 1, extra), { code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' })
    assert.deepEqual(f.events, ['rollback'])
  }
  const f = adjustmentFixture({ frozen: basis() })
  assert.equal((await f.submit(3)).diffSnapshot.newTotal, 90)
  assert.deepEqual(f.events, ['credit:90', 'insert', 'pause', 'commit'])
  const corrupt = adjustmentFixture({ frozen: { ...basis(), net_basis: '98.00' } })
  await assert.rejects(corrupt.submit(3), { code: 'SALE_RETURN_NET_BASIS_REQUIRED' })
  assert.deepEqual(corrupt.events, ['rollback'])
})

test('同品任务行合计作基准，其他仓同品和本仓其他商品保留金额且不混入任务差异', async () => {
  const f = adjustmentFixture({ taskParts: [1, 3], extraLines: [
    { id: 52, product_id: 42, warehouse_id: 2, quantity: 2, amount: 20, reserved_qty: 0, shipped_qty: 0 },
    { id: 53, product_id: 43, warehouse_id: 1, quantity: 7, amount: 70, reserved_qty: 0, shipped_qty: 0 },
  ] })
  const { diffSnapshot: snapshot } = await f.submit(5)
  assert.deepEqual([snapshot.oldTotal, snapshot.newTotal], [190, 200])
  assert.deepEqual(Array.from(snapshot.items, i => [i.productId, i.oldQty, i.newQty]), [[42, 4, 5]])
  assert.deepEqual(f.events, ['credit:200', 'insert', 'pause', 'commit'])
})

test('任务原数量不变和改到其他仓库均不能挂起任务', async () => {
  const f = adjustmentFixture()
  await assert.rejects(f.submit(4), { code: 'SALE_ADJUSTMENT_NO_CHANGES' })
  await assert.rejects(f.submit(5, 2), { code: 'SALE_ADJUSTMENT_WAREHOUSE_READ_ONLY' })
  assert.equal(f.events.includes('pause'), false)
})

test('ERP 改单记录依整单、申请仓和任务仓验权，含已删除原明细对应的历史申请', async () => {
  for (const options of [
    { taskWarehouse: 2 }, { taskWarehouse: 2, lineWarehouse: 1 }, { lineWarehouse: 2 },
    { taskWarehouse: 2, lineWarehouse: 1, requestWarehouse: 1 }, { requestWarehouse: 2 },
  ]) {
    const { service } = adjustmentFixture(options)
    await assert.rejects(service.listAdjustmentRequestsBySale(77, [1]), { code: 'WAREHOUSE_SCOPE_DENIED' })
    assert.equal((await service.listAdjustmentRequestsBySale(77, [1, 2])).length, 1)
    assert.equal((await service.listAdjustmentRequestsBySale(77, null)).length, 1)
  }
})

for (const legacy of [true, false]) {
  test((legacy ? '历史' : '现行') + '改单回执重放必须先核对销售单、申请归属及当前仓库权限', async () => {
    const limited = adjustmentFixture({ taskWarehouse: 2, lineWarehouse: 1, legacy })
    const denied = { code: 'WAREHOUSE_SCOPE_DENIED' }
    await assert.rejects(limited.service.cancelAdjustmentRequest(77, 22, limited.options('cancel')), denied)
    await assert.rejects(limited.submit(5, 2, limited.options('create')), denied)
    const mixed = adjustmentFixture({ lineWarehouse: 2, legacy })
    await assert.rejects(mixed.service.confirmAdjustmentRequestByErp(77, 22, mixed.options('confirm')), denied)
    await assert.rejects(mixed.service.cancelAdjustmentRequest(77, 22, mixed.options('cancel')), denied)
    const f = adjustmentFixture({ legacy })
    await assert.rejects(f.service.cancelAdjustmentRequest(78, 22, f.options('cancel')), { statusCode: 404 })
    assert.equal((await f.service.cancelAdjustmentRequest(77, 22, f.options('cancel'))).id, 22)
    assert.equal((await f.service.confirmAdjustmentRequestByErp(77, 22, f.options('confirm'))).id, 22)
    assert.equal((await f.submit(5, 1, f.options('create'))).id, 22)
    await assert.rejects(f.submit(5, 1, { ...f.options('create'), targetTaskId: 9 }), { code: 'SALE_ADJUSTMENT_TASK_MISMATCH' })
    assert.equal(f.events.includes('commit'), false)
  })
}

test('3C 契约：迁移 321/324 幂等且报缺纯记录不挂起订单，专用审查页支持一键转为盘点任务草稿', () => {
  const sql321 = fs.readFileSync(path.join(ROOT, 'backend/src/database/321_warehouse_task_shortage_reports.sql'), 'utf8')
  assert.ok(sql321.includes('CREATE TABLE IF NOT EXISTS `warehouse_task_shortages`'))
  assert.ok(sql321.includes('`shortage_qty` DECIMAL(12,2) NOT NULL'))
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql321), '严禁在迁移中使用触发器')

  const sql324 = fs.readFileSync(path.join(ROOT, 'backend/src/database/324_shortage_review_and_stockcheck_draft.sql'), 'utf8')
  assert.ok(sql324.includes("COLUMN_NAME = 'stockcheck_id'") && sql324.includes("COLUMN_NAME = 'stockcheck_no'"))
  assert.ok(sql324.includes("COLUMN_NAME = 'source_type'"))
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql324), '严禁在迁移中使用触发器')

  const wtRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.routes.js'), 'utf8')
  const listIdx = wtRoutes.indexOf("'/shortages'")
  const draftIdx = wtRoutes.indexOf("'/shortages/to-stockcheck-draft'")
  const idIdx = wtRoutes.indexOf("'/:id'")
  assert.ok(listIdx > 0 && listIdx < idIdx, '/shortages 必须注册在 /:id 之前')
  assert.ok(draftIdx > 0 && draftIdx < idIdx, '/shortages/to-stockcheck-draft 必须注册在 /:id 之前')
  assert.ok(wtRoutes.includes("'/:id/shortage-report'") && wtRoutes.includes('pdaOnly, pdaSessionRequired()'))
  assert.ok(wtRoutes.includes("'/shortages/to-stockcheck-draft'") && wtRoutes.includes('PERMISSIONS.STOCKCHECK_CREATE'))
  assert.ok(!wtRoutes.includes('/shortages/:shortageId/resolve'), '已取消影响销售单的短发/挂起处置路由')

  const scRoutes = fs.readFileSync(path.join(ROOT, 'backend/src/modules/stockcheck/stockcheck.routes.js'), 'utf8')
  assert.ok(scRoutes.includes("'/:id/confirm'") && scRoutes.includes('PERMISSIONS.STOCKCHECK_CREATE'))
  assert.ok(scRoutes.includes("'/:id/items/:itemId'") && scRoutes.includes('PERMISSIONS.STOCKCHECK_UPDATE'))

  const pickSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.pick.js'), 'utf8')
  const shipSrc = fs.readFileSync(path.join(ROOT, 'backend/src/modules/warehouse-tasks/warehouse-tasks.ship.js'), 'utf8')
  assert.ok(!pickSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '拣货推进不再因现场异常记录而挂起')
  assert.ok(!shipSrc.includes('WAREHOUSE_TASK_SHORTAGE_PENDING'), '出库确认不再因现场异常记录而挂起')
})

test('首发后改单按全部原行预算计算用信，未改单仓的金额保留且原折扣仍可原样传入', async () => {
  const first = { id: 51, productId: 42, warehouseId: 1, unitPrice: '10.00000000', quantity: '10.00', amount: '100.00' }
  const second = { ...first, id: 52, warehouseId: 2, quantity: '5.00', amount: '50.00' }
  const frozen = { order_id: 77, basis_origin: 'first_real_ship', gross_basis: '150.00', discount_basis: '3.00',
    net_basis: '147.00', source_snapshot: JSON.stringify({version:2,items:[first,second]}) }
  const extraLines = [{ id:52, order_id:77, warehouse_id:2, product_id:42, quantity:5, amount:50, reserved_qty:2, shipped_qty:2, unit_price:10 }]
  const f = adjustmentFixture({ frozen, discount:3, extraLines })
  const result = await f.submit(3)
  assert.equal(result.diffSnapshot.newTotal,140)
  assert.deepEqual(f.events,['credit:140','insert','pause','commit'])
  assert.deepEqual({...f.creditAmounts[0]},{before:147,after:137.2})
  const historical = adjustmentFixture({ discount:3, extraLines })
  await historical.submit(3)
  assert.equal(historical.creditAmounts[0],undefined)
})

function deliveryFixture(status, printed, directRequest = null) {
  const filename = path.join(ROOT, 'backend/src/modules/sale/sale.delivery-info.js')
  const load = createRequire(filename)
  const mod = { exports: {} }
  const calls = []
  const conn = {
    async query(sql) {
      calls.push(sql)
      if (sql.includes('FROM sale_order_items')) return [[{ warehouse_id: 7 }]]
      if (sql.includes('FROM logistics_waybills')) return [[{
        id: 5, waybill_no: 'WB5', status, platform_code: 'sf', direct_request: directRequest,
      }]]
      if (sql.includes("j.ref_type = 'waybill'")) return [printed === 'waybill' ? [{ waybill_no: 'WB5' }] : []]
      if (sql.includes("j.ref_type = 'package'")) return [printed === 'package' ? [{ barcode: 'PKG9' }] : []]
      assert.fail(sql)
    },
    async beginTransaction() { calls.push('begin') },
    async rollback() { calls.push('rollback') },
    release() { calls.push('release') },
  }
  const mocks = {
    '../../config/db': { pool: { getConnection: async () => conn } },
    '../../utils/statusTransition': { lockStatusRow: async () => ({ id: 9, status: 3, warehouse_id: 7 }) },
    '../../utils/operationRequest': { beginOperationRequest: async () => ({ replay: false }) },
    '../logistics/shipping-products': {}, './sale.events': {},
    '../document-activity/document-change-audit': {
      captureSaleSnapshot: async () => ({}), normalizeReason: v => v,
      assertChangeRequest: async () => null, bindChangeRequest: async () => {},
    },
  }
  const resolve = key => {
    if (Object.hasOwn(mocks, key)) return mocks[key]
    assert.ok(['../../utils/AppError', '../../utils/warehouseScope', '../../constants/saleOrderStatus',
      '../logistics/logistics.direct', './sale.contracts', '../../utils/backendTime'].includes(key), key)
    return load(key)
  }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: mod, exports: mod.exports, require: resolve }, { filename })
  return { conn, calls, ...mod.exports }
}

for (const [status, printed, request, reason] of [
  [2, null, null, /WB5.*正在取号.*等待/],
  ['2', null, '{}', /WB5.*正在取号.*等待/],
  [3, null, null, /WB5.*快递平台.*作废/],
  [6, null, null, /WB5.*核实.*作废/],
  [4, null, '{}', /WB5.*快递平台.*作废/],
  [1, 'waybill', null, /运单 WB5.*打印/],
  [1, 'package', null, /箱贴 PKG9.*打印/],
  [1, null, null, null],
  [4, null, null, null],
]) {
  test('发货信息详情和修改按真实锁因提示 ' + [status, printed, request].join('/'), async () => {
    const { conn, calls, getDeliveryInfoPrintLock, updateDeliveryInfo } = deliveryFixture(status, printed, request)
    const result = await getDeliveryInfoPrintLock(conn, 9)
    assert.equal(result.locked, Boolean(reason))
    assert.ok(calls.every(sql => !sql.includes('FOR UPDATE')))
    if (!reason) {
      assert.equal(result.code, null)
      assert.equal(result.reason, null)
      return
    }
    assert.equal(result.code, printed ? 'DELIVERY_INFO_PRINT_LOCKED' : 'DELIVERY_INFO_WAYBILL_SUBMITTED')
    assert.match(result.reason, reason)
    if (Number(status) === 2) assert.doesNotMatch(result.reason, /作废|打印/)
    await assert.rejects(updateDeliveryInfo(9, { scopeWarehouseIds: [7] }), {
      statusCode: 409, code: result.code, message: result.reason,
    })
    assert.ok(calls.some(sql => sql.includes('FROM logistics_waybills') && sql.includes('FOR UPDATE')))
    assert.deepEqual(calls.slice(-2), ['rollback', 'release'])
  })
}
