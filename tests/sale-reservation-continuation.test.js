'use strict'

// Real service/state rules, with only connection and external domain boundaries stubbed.
// The owned HTTP/MySQL runner separately verifies locks, stock, AR and task execution.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const rules = require('../backend/src/constants/documentStatusRules')
const { SALE_STATUS } = require('../backend/src/constants/saleOrderStatus')
const scopeModule = { exports: {} }
const scopeFile = path.resolve(__dirname, '../backend/src/utils/warehouseScope.js')
vm.runInNewContext(fs.readFileSync(scopeFile, 'utf8'), { module: scopeModule, require: name => name === './AppError' ? AppError : {} }, { filename: scopeFile })
const { assertInScope } = scopeModule.exports
const { assertQtyPrecision } = require('../backend/src/utils/qtyPrecision')
const file = path.resolve(__dirname, '../backend/src/modules/sale/sale.service.js')
const source = () => fs.readFileSync(file, 'utf8')

// 使用真实内容摘要和主键绑定器，仅模拟持久化的 SQL 行。
function loadReceiptModule(relative, mocks) {
  const filename = path.resolve(__dirname, '../backend/src', relative)
  const mod = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: mod, require: name => {
    assert.ok(Object.hasOwn(mocks, name), name)
    return mocks[name]
  } }, { filename })
  return mod.exports
}
const requests = loadReceiptModule('utils/operationRequest.js', {
  'node:crypto': require('node:crypto'), './AppError': AppError, '../config/db': {}, './runtimeLifecycle': {},
})
const changeAudit = loadReceiptModule('modules/document-activity/document-change-audit.js', {
  'node:crypto': require('node:crypto'), '../../utils/AppError': AppError, '../../utils/operationRequest': requests,
})

function fixture({ receiptFingerprint = null, responseData = null, status = 3, quantity = 10, reserved = 4, shipped = 4, ledger, allowDecimal = 0, pending = false, fault = false, missedLine = false, replay = false, creditLimit = null, creditUsed = 0, frozenNet = null, code = source() } = {}) {
  const order = { id: 9, order_no: '合成续量单', status, customer_id: 5, warehouse_id: 2, total_amount: 200, discount_amount: 0 }
  const item = { id: 19, order_id: 9, product_id: 7, product_name: '合成商品', warehouse_id: 2, unit: '个', quantity, reserved_qty: reserved, dispatched_qty: reserved, shipped_qty: shipped }
  const calls = [], reserves = [], events = []
  let fingerprint = receiptFingerprint
  let readStart = null
  const initial = JSON.stringify({ order, item })
  const conn = {
    async beginTransaction() { calls.push('begin') },
    async commit() {
      assert.equal(JSON.stringify({ order, item }), readStart)
      readStart = null
      calls.push('read-commit')
    },
    async rollback() {
      calls.push('rollback')
      if (readStart != null) {
        // 旧账差异存在于只读事务开始之前，回滚不得更改它。
        assert.equal(JSON.stringify({ order, item }), readStart)
        readStart = null
        return
      }
      fingerprint = receiptFingerprint
      const old = JSON.parse(initial)
      Object.assign(order, old.order)
      Object.assign(item, old.item)
    },
    release() { calls.push('release') },
    async query(sql, params = []) {
      calls.push(sql)
      if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') return [[]]
      if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') {
        readStart = JSON.stringify({ order, item })
        return [[]]
      }
      if (sql.includes('FROM sale_order_items i LEFT JOIN product_items p')) {
        assert.match(sql, /p.allow_decimal_qty/)
        return [[{ ...item, allow_decimal_qty: allowDecimal }]]
      }
      if (sql === 'SELECT id,request_fingerprint FROM operation_requests WHERE id=? FOR SHARE') {
        assert.deepEqual([...params], [1])
        return [[{ id: 1, request_fingerprint: fingerprint }]]
      }
      if (sql === 'UPDATE operation_requests SET request_fingerprint=? WHERE id=?') {
        assert.equal(params[1], 1)
        assert.match(params[0], /^[a-f0-9]{16}$/)
        fingerprint = params[0]
        return [{ affectedRows: 1 }]
      }
      if (sql === 'SELECT payload_json FROM document_operation_events WHERE business_event_key=?') return [[]]
      if (sql.includes('FROM product_items')) return [[{ id: 7, name: item.product_name, allow_decimal_qty: allowDecimal }]]
      if (sql.includes('FROM sale_orders') && sql.startsWith('SELECT')) return [[order]]
      if (sql.includes('FROM sale_ordinary_return_bases')) {
        assert.deepEqual([...params], [9])
        assert.match(sql, /FOR SHARE/)
        return [order.has_frozen_source ? [{ order_id: 9 }] : []]
      }
      if (sql.includes('FROM sale_customers')) return [[{ id: 5, credit_limit: creditLimit }]]
      if (sql.includes('FROM warehouse_tasks')) return [pending ? [{ id: 30 }] : []]
      if (sql.includes('SELECT warehouse_id FROM sale_order_items')) return [[{ warehouse_id: 2 }]]
      if (sql.includes('SELECT * FROM sale_order_items')) return [[item]]
      if (sql.includes('FROM stock_reservations')) {
        assert.deepEqual([...params], [9])
        assert.match(sql, /status\s*=\s*1/)
        assert.match(sql, /ref_type\s*=\s*'sale_order'/)
        return [(ledger ?? (reserved > shipped ? [{ product_id: 7, warehouse_id: 2, active_qty: reserved - shipped }] : []))
          .map(row => ({ minimum_qty: row.active_qty, ...row }))]
      }
      if (sql.includes('SELECT id FROM sale_order_events')) return [[]]
      if (sql.includes('FROM sale_order_expected_bindings')) return [[]]
      if (sql.includes('FROM inventory_warehouses')) return [[{ id: 2, name: '合成仓', is_active: 1 }, { id: 3, name: '第二合成仓', is_active: 1 }]]
      if (sql.includes('UPDATE sale_order_items SET warehouse_id')) { item.warehouse_id = params[0]; return [{ affectedRows: 1 }] }
      if (missedLine && sql.includes('UPDATE sale_order_items SET reserved_qty = reserved_qty')) return [{ affectedRows: 0 }]
      if (sql.includes('UPDATE sale_order_items SET reserved_qty = reserved_qty +')) { item.reserved_qty += params[0]; return [{ affectedRows: 1 }] }
      if (sql.includes('UPDATE sale_order_items SET reserved_qty = reserved_qty -')) { item.reserved_qty -= params[0]; return [{ affectedRows: 1 }] }
      if (sql.includes('SUM(reserved_qty)')) return [[{ remaining: item.reserved_qty }]]
      if (sql.includes('COUNT(*) AS unfilled')) return [[{ unfilled: item.reserved_qty < item.quantity ? 1 : 0 }]]
      if (sql.includes('INSERT INTO sale_order_events')) { events.push(params); return [{ insertId: 11 }] }
      throw new Error(`未建模SQL: ${sql}`)
    },
  }
  const mocks = {
    '../disposal/disposal.handling.target-guards': { readLink: async () => null, assertSaleItems() {}, assertWarehouse() {} },
    './sale.commercial-store': { assertModel() {}, assertRequestKey() {}, assertRevision() {} },
    '../fulfillment/fulfillment.refresh': { captureDimensions: async () => [], commitFulfillment: async current => { assert.equal(current, conn); calls.push('commit') } },
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'),
    '../../config/db': { pool: { getConnection: async () => conn, query: (...args) => conn.query(...args) } },
    '../../utils/warehouseScope': { assertInScope },
    '../../utils/AppError': AppError,
    '../../utils/unitConversion': require('../backend/src/utils/unitConversion'),
    '../../utils/qtyPrecision': { assertQtyPrecision, loadQtyPolicies: async () => new Map([[7, { allowDecimal: allowDecimal === 1 }]]) },
    '../../utils/statusTransition': { lockStatusRow: async current => { assert.equal(current, conn); calls.push('SO-X'); return order }, compareAndSetStatus: async (current, args) => { assert.equal(current, conn); assert.ok(args.fromStatus.includes(order.status)); order.status = args.toStatus; calls.push(`status:${args.toStatus}`) } },
    '../../constants/documentStatusRules': rules,
    '../../constants/saleOrderStatus': { SALE_STATUS },
    '../../constants/settlementType': require('../backend/src/constants/settlementType'),
    '../../utils/creditAmounts': require('../backend/src/utils/creditAmounts'),
    '../../utils/creditExposure': { getSaleCreditExposure: async (_conn, customerId, orderId, nominalNet) => { assert.equal(customerId, 5); assert.equal(orderId, 9); return { used: creditUsed, thisAmount: frozenNet ?? nominalNet } }, hasCreditOverridePermission: async () => false },
    '../credit-overrides/credit-overrides.service': { hasApprovedOverride: async () => null },
    '../document-activity/document-change-audit': changeAudit,
    '../../utils/operationRequest': { creationFingerprint: requests.creationFingerprint, beginOperationRequest: async () => { calls.push('key'); return { enabled: true, id: 1, replay, responseData } }, completeOperationRequest: async () => { calls.push('receipt'); if (fault) throw new Error('合成回执写失败') } },
    '../../utils/expectedStock': { lockExpectedPurchaseOrders: async () => calls.push('PO-X') },
    '../../engine/containerEngine': { getStockProjection: async () => ({ available: 10 }) },
    '../../engine/reservationEngine': {
      reserve: async (current, args) => { assert.equal(current, conn); reserves.push(args) },
      partialReleaseByProduct: async current => { assert.equal(current, conn); calls.push('partial-release') },
    },
    './sale.contracts': { remainingSaleQty: require('../backend/src/modules/sale/sale.contracts').remainingSaleQty, getNetOrderAmount: (total, discount) => total - discount, saleOperationAction: (action, id) => `sale.${action}:${id}` },
    './sale.edit-baseline': require('../backend/src/modules/sale/sale.edit-baseline'),
    './sale.events': require('../backend/src/modules/sale/sale.events'),
    './sale.items': require('../backend/src/modules/sale/sale.items'),
    './sale.shipping-quantity': require('../backend/src/modules/sale/sale.shipping-quantity'),
    './sale.reservation-ledger': require('../backend/src/modules/sale/sale.reservation-ledger'),
    '../../utils/cashMoney': require('../backend/src/utils/cashMoney'),
    '../inventory/inventory.service': { getAvailabilityByProducts: async (_options, current) => { assert.equal(current, conn); calls.push('availability'); return [] } },
  }
  const mod = { exports: {} }
  vm.runInNewContext(code, { module: mod, require: name => mocks[name] || {} }, { filename: file })
  return { svc: mod.exports, order, item, conn, calls, reserves, events, fingerprint: () => fingerprint }
}
const actor = { userId: 1, roleId: 5 }
const options = { requestKey: 'original-synthetic-key', scopeWarehouseIds: [2, 3] }
const reserve = (f, qty = 6, warehouseId = 2) => f.svc.reserveStock(9, actor, [{ id: 19, qty, warehouseId }], options)

test('冻结后的补占预览只给出仓库限制，不返回成交依据', async () => {
  for (const locked of [false, true]) {
    const f = fixture()
    f.order.has_frozen_source = Number(locked)
    const preview = await f.svc.getReservePreview(9, [2])
    assert.equal(preview.warehouseChangesLocked, locked)
    assert.equal(Object.hasOwn(preview, 'source_snapshot'), false)
    assert.equal(Object.hasOwn(preview, 'has_frozen_source'), false)
  }
})
test('占库预览后首发已冻结，原行原仓可补占，拒绝拆行及未占行改仓', async () => {
  for (const split of [false, true]) {
    const f = fixture({ reserved: split ? 4 : 0, shipped: split ? 4 : 0 })
    f.order.has_frozen_source = 1
    const attempt = split
      ? f.svc.reserveStock(9, actor, [], { ...options, splits: [{ sourceItemId: 19, warehouseId: 3, qty: 2 }] })
      : reserve(f, 2, 3)
    await assert.rejects(attempt, { statusCode: 409, code: 'SALE_ADJUSTMENT_FROZEN_SOURCE_CONFLICT' })
    assert.equal(f.item.warehouse_id, 2)
    assert.equal(f.reserves.length + f.events.length, 0)
    assert.equal(f.calls.some(sql => /^(INSERT|UPDATE|DELETE) /.test(sql)), false)
    assert.ok(f.calls.includes('rollback'))
  }
  const same = fixture()
  same.order.has_frozen_source = 1
  await reserve(same)
  assert.equal(same.item.reserved_qty, 10)
  const open = fixture({ reserved: 0, shipped: 0 })
  await reserve(open, 2, 3)
  assert.equal(open.item.warehouse_id, 3)
})

test('执行中首批已发4后可补6，累计已占10且仍为执行中3', async () => {
  const f = fixture()
  await reserve(f)
  assert.equal(f.order.status, 3)
  assert.equal(f.item.quantity, 10)
  assert.equal(f.item.reserved_qty, 10)
  assert.equal(f.item.dispatched_qty, 4)
  assert.equal(f.item.shipped_qty, 4)
  assert.equal(f.reserves.length, 1)
  assert.equal(f.reserves[0].qty, 6)
  assert.equal(f.events.length, 1)
  assert.equal(f.events[0][1], 'reserved')
  assert.deepEqual(f.calls.slice(-3), ['receipt', 'commit', 'release'])
})
test('首批尚未实发也可补未占需求，部分补占仍保持3', async () => {
  const f = fixture({ shipped: 0 })
  await reserve(f, 2)
  assert.equal(f.order.status, 3)
  assert.equal(f.item.reserved_qty, 6)
  assert.equal(f.item.dispatched_qty, 4)
})
test('补量只认原需求减累计已占，不能重新占已履行的4', async () => {
  const f = fixture()
  await assert.rejects(reserve(f, 7), /超过未占余量 6/)
  assert.equal(f.reserves.length, 0)
  assert.ok(f.calls.includes('rollback'))
})
test('同一行重复输入在分配预占前拒绝', async () => {
  const f = fixture()
  await assert.rejects(f.svc.reserveStock(9, actor, [{ id: 19, qty: 4 }, { id: 19, qty: 4 }], options), /明细行 19 重复提交/)
  assert.equal(f.reserves.length, 0)
})
test('原仓不变：已发后累计预占非零仍禁止补占换仓', async () => {
  const f = fixture()
  await assert.rejects(reserve(f, 6, 3), { code: 'RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED' })
  assert.equal(f.item.warehouse_id, 2)
})
test('部分实发后旧单仅记录活动预占，预览、显式补占和整单补占均拒绝，不能把实发部分重复预占', async () => {
  for (const shipped of [1, 6]) {
    // 原预占 9，改单写回时漏加已实发数。已派可以小于现存活动量，不能只比较已派。
    const f = fixture({ quantity: 10, reserved: 9, shipped })
    f.item.reserved_qty = 9 - shipped
    f.item.dispatched_qty = shipped
    const conflict = { code: 'SALE_RESERVATION_LEDGER_MISMATCH' }
    await assert.rejects(f.svc.getReservePreview(9, [2]), conflict)
    assert.equal(f.item.reserved_qty, 9 - shipped)
    await assert.rejects(reserve(f, 1), conflict)
    assert.equal(f.reserves.length, 0)
    assert.equal(f.events.length, 0)
    f.item.reserved_qty = 9 - shipped
    await assert.rejects(f.svc.reserveStock(9, actor, [], options), conflict)
    assert.equal(f.reserves.length, 0)
    assert.equal(f.events.length, 0)
  }
})
test('旧单活动量缺失、串仓、串商品或多出账本行都阻止补占，合法小数按百分位核对', async () => {
  const held = { product_id: 7, warehouse_id: 2, active_qty: '0.20' }
  const partial = { quantity: 1, shipped: 0.1, reserved: 0.3, allowDecimal: 1 }
  for (const ledger of [[], [{ ...held, warehouse_id: 3 }], [{ ...held, product_id: 8 }], [held, { ...held, warehouse_id: 3 }]]) {
    const f = fixture({ ...partial, ledger })
    await assert.rejects(reserve(f, 0.7), { code: 'SALE_RESERVATION_LEDGER_MISMATCH' })
    assert.equal(f.reserves.length, 0)
  }
  const f = fixture({ ...partial, ledger: [held] })
  f.item.warehouse_id = null
  await reserve(f, 0.7)
  assert.equal(f.item.reserved_qty, 1)
})
test('无实发也逐商品仓核对，拒绝草稿错记、缺失和负数抵消', async () => {
  const held = { product_id: 7, warehouse_id: 2, active_qty: 4 }
  for (const [status, reserved, ledger] of [
    [1, 0, [held]], [1, 4, [{ ...held, active_qty: 3 }]], [6, 4, []], [6, 4, [{ ...held, minimum_qty: -1 }]],
    [3, 4, [{ ...held, warehouse_id: 3 }]],
  ]) {
    const f = fixture({ status, reserved, shipped: 0, ledger })
    const conflict = { statusCode: 409, code: 'SALE_RESERVATION_LEDGER_MISMATCH' }
    await assert.rejects(f.svc.getReservePreview(9, [2]), conflict)
    await assert.rejects(reserve(f, 1), conflict)
    assert.equal(f.reserves.length, 0)
    assert.equal(f.events.length, 0)
  }
})
test('补占或按行释放时累计数量丢写，业务、事件和回执不得提交', async () => {
  for (const increase of [false, true]) {
    const f = fixture({ status: 6, reserved: 4, shipped: 0, missedLine: true })
    const attempt = increase ? reserve(f, 1) : f.svc.releaseStock(9, actor, [{ id: 19, qty: 1 }], [2])
    await assert.rejects(attempt, { statusCode: 409, code: 'SALE_RESERVATION_LEDGER_MISMATCH' })
    assert.ok(f.calls.includes('rollback'))
    assert.ok(!f.calls.includes('commit') && !f.calls.includes('receipt'))
    assert.equal(f.events.length, 0)
    assert.equal(f.item.reserved_qty, 4)
  }
})
test('部分实发后保留原未派预占，只补确实剩余的一件', async () => {
  const f = fixture({ quantity: 10, reserved: 9, shipped: 6 })
  f.item.dispatched_qty = 6
  assert.equal((await f.svc.getReservePreview(9, [2])).items[0].remainToReserve, 1)
  await reserve(f, 1)
  assert.equal(f.item.reserved_qty, 10)
  assert.deepEqual(f.reserves.map(r => r.qty), [1])
})
test('取消或改单待仓库确认时补占拒绝，原请求未进入库存引擎', async () => {
  const f = fixture({ pending: true })
  await assert.rejects(reserve(f), { code: 'SALE_RESERVATION_EXECUTION_PENDING' })
  assert.equal(f.reserves.length, 0)
})
test('原键重放先于新阶段和挂起门，结束本次事务、不再次占库', async () => {
  const f = fixture({ status: 4, pending: true, replay: true })
  await reserve(f)
  assert.equal(f.reserves.length, 0)
  assert.ok(f.calls.includes('rollback'))
  assert.ok(!f.calls.includes('commit'))
})
test('当前仓范围仍先于原键，撤仓403无回放', async () => {
  const f = fixture({ replay: true })
  await assert.rejects(f.svc.reserveStock(9, actor, [], { ...options, scopeWarehouseIds: [3] }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.ok(!f.calls.includes('key'))
})
test('执行中占库预览仍展示原未占6，当前全部明细仓范围必须先于库存/授信读取', async () => {
  const f = fixture()
  const preview = await f.svc.getReservePreview(9, [2])
  assert.equal(preview.items[0].remainToReserve, 6)
  assert.equal(preview.items[0].quantity, 10)
  assert.match(preview.reserveFingerprint, /^[a-f0-9]{64}$/)
  assert.equal(preview.reservationEventId, 0)
  const denied = fixture()
  denied.item.warehouse_id = 3
  await assert.rejects(denied.svc.getReservePreview(9, [2]), { code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.ok(!denied.calls.includes('availability'))
})
test('执行中挂起原任务的预览与写入口均明确拒绝，正常WT不被状态查询误挡', async () => {
  await assert.rejects(fixture({ pending: true }).svc.getReservePreview(9, [2]), { code: 'SALE_RESERVATION_EXECUTION_PENDING' })
  await assert.doesNotReject(fixture().svc.getReservePreview(9, [2]))
})
for (const status of [2, 4, 5]) test(`状态${status}新补占仍拒绝`, async () => {
  const f = fixture({ status })
  await assert.rejects(reserve(f), /可以占用库存/)
  assert.equal(f.reserves.length, 0)
})
for (const status of [1, 6]) test(`原状态${status}全补仍推进已占库2`, async () => {
  const f = fixture({ status, shipped: 0 })
  await reserve(f)
  assert.equal(f.order.status, 2)
})
test('两位小数补量0.2保留当前允许规则，不重写固定单位与已发0.1', async () => {
  const f = fixture({ quantity: 0.3, reserved: 0.1, shipped: 0.1, allowDecimal: 1 })
  await reserve(f, 0.2)
  assert.equal(Math.round(f.item.reserved_qty * 100), 30)
  assert.equal(f.item.unit, '个')
  assert.equal(f.item.shipped_qty, 0.1)
  assert.equal(f.order.status, 3)
})
test('当前整数规则及两位原量规则没有被续量豁免', async () => {
  await assert.rejects(reserve(fixture(), 0.5), { code: 'QTY_INTEGER_REQUIRED' })
  await assert.rejects(reserve(fixture({ allowDecimal: 1 }), 0.005), { code: 'QTY_DECIMALS_EXCEEDED' })
})
test('授信仍先排除本单再计整单净额，邻单额度不足时补量拒绝', async () => {
  const f = fixture({ creditLimit: 220, creditUsed: 40 })
  await assert.rejects(reserve(f), { code: 'CREDIT_LIMIT_EXCEEDED' })
  assert.equal(f.reserves.length, 0)
})
test('完成回执写失败时原需求、累计量和状态全部回滚', async () => {
  const f = fixture({ fault: true })
  await assert.rejects(reserve(f), /合成回执写失败/)
  assert.equal(f.item.reserved_qty, 4)
  assert.equal(f.order.status, 3)
  assert.ok(!f.calls.includes('commit'))
})
test('恢复旧2/6回写会被真实service行为反证发现', async () => {
  const original = source()
  const changed = original.replace('const toStatus = wasExecuting ? SALE_STATUS.PICKING :', 'const toStatus = false ? SALE_STATUS.PICKING :')
  assert.ok(changed !== original, 'preservation branch must be present and changed by the mutation')
  const f = fixture({ code: changed })
  await reserve(f)
  assert.notEqual(f.order.status, 3)
})


test('部分释占拒绝同一行重复提交，即使合计未超过已占量', async () => {
  const f = fixture({ status: 2 })
  await assert.rejects(f.svc.releaseStock(9, actor, [{ id: 19, qty: 1 }, { id: 19, qty: 1 }]), /重复/)
  assert.ok(f.calls.includes('rollback'))
  assert.ok(!f.calls.includes('partial-release'))
  assert.equal(f.item.reserved_qty, 4)
  assert.equal(f.events.length, 0)
})

test('部分释占事件保留本次明细，可按原仓、原单位续占', async () => {
  const f = fixture({ status: 2 })
  await f.svc.releaseStock(9, actor, [{ id: 19, qty: 2 }])
  assert.equal(f.item.reserved_qty, 2)
  assert.equal(f.events.length, 1)
  const [orderId, eventType, , , payload] = f.events[0]
  assert.equal(eventType, 'released')
  const { releaseBatches, canSupplementRelease } = require('../backend/src/modules/sale/sale.release-batches')
  assert.deepEqual(JSON.parse(payload).released, [{ itemId: 19, qty: 2, warehouseId: 2, unit: '个' }])
  const [batch] = await releaseBatches(f.conn, orderId, [{ id: 11, event_type: eventType, payload_json: payload }], [2])
  assert.ok(canSupplementRelease(batch, [{ id: 19, warehouseId: 2, unit: '个', reserveQty: 2 }]))
})

test('执行中减量后的补占预检和实占均按冻结金额，原折扣仍是输入字段', async () => {
  const f = fixture({ creditLimit:197, creditUsed:19.8, frozenNet:177.3 })
  Object.assign(f.order, { total_amount:180, discount_amount:3 })
  const {credit} = await f.svc.getReservePreview(9,[2])
  assert.equal(credit.thisOrder,177.3)
  assert.equal(credit.willExceed,true)
  assert.equal(credit.overAmount,0.10)
  await assert.rejects(reserve(f),{code:'CREDIT_LIMIT_EXCEEDED'})
  assert.equal(f.reserves.length,0)
})

test('普通占库只在成功事务留下摘要，原键同内容跨阶段重放，改正文拒绝', async () => {
  const first = fixture()
  await reserve(first)
  const saved = first.fingerprint()
  assert.match(saved, /^[a-f0-9]{16}$/)
  const seen = { replay: true, receiptFingerprint: saved, responseData: { reservationEventId: 11 }, status: 4, pending: true }
  const replay = fixture(seen)
  await replay.svc.reserveStock(9, actor, [{ id: 19, warehouseId: 2, warehouseName: '名称改变', qty: 6 }], options)
  assert.equal(replay.fingerprint(), saved)
  assert.equal(replay.reserves.length, 0)
  assert.ok(!replay.calls.some(sql => sql.includes('FROM sale_customers') || sql.startsWith('UPDATE operation_requests')))
  for (const [items, changes] of [
    [[], {}],
    [[{ id: 19, warehouseId: 2, qty: 5 }], {}],
    [[{ id: 20, warehouseId: 2, qty: 6 }], {}],
    [[{ id: 19, warehouseId: 3, qty: 6 }], {}],
    [[{ id: 19, warehouseId: 2, qty: 6 }], { expectedReservationEventId: 7 }],
    [[{ id: 19, warehouseId: 2, qty: 6 }], { expectedReserveFingerprint: 'f'.repeat(64) }],
    [[{ id: 19, warehouseId: 2, qty: 6 }], { splits: [{ sourceItemId: 19, warehouseId: 3, qty: 1 }] }],
  ]) {
    const f = fixture(seen)
    await assert.rejects(f.svc.reserveStock(9, actor, items, { ...options, ...changes }), { statusCode: 409, code: 'CHANGE_REQUEST_CONFLICT' })
    assert.equal(f.fingerprint(), saved)
    assert.equal(f.reserves.length, 0)
    assert.ok(!f.calls.includes('commit'))
  }
  const failed = fixture({ fault: true })
  await assert.rejects(reserve(failed), /合成回执写失败/)
  assert.equal(failed.fingerprint(), null)
})

test('按原行量与有序分仓核对原键，拒绝只改拆出量、来源、目标、顺序及省略拆行', async () => {
  const items = [{ id: 19, warehouseId: 2, qty: 1 }, { id: 20, warehouseId: 2, qty: 1 }]
  const splits = [{ sourceItemId: 19, warehouseId: 3, qty: 2 }, { sourceItemId: 19, warehouseId: 4, qty: 1 }]
  const receiptFingerprint = requests.creationFingerprint({
    action: 'sale.reserve', version: 1, orderId: 9, items: [[19, 2, 1], [20, 2, 1]], splits: [[19, 3, 2], [19, 4, 1]],
    expectedReserveFingerprint: null, expectedReservationEventId: null,
  })
  const seen = { replay: true, receiptFingerprint, responseData: { reservationEventId: 11 }, status: 4 }
  const apply = (f, parts, rows = items) => f.svc.reserveStock(9, actor, rows, { ...options, scopeWarehouseIds: [2, 3, 4], splits: parts })
  await apply(fixture(seen), splits, items.slice().reverse())
  for (const parts of [
    [], splits.slice().reverse(), splits.slice(1), [{ ...splits[0], qty: 3 }, splits[1]],
    [{ ...splits[0], sourceItemId: 20 }, splits[1]], [{ ...splits[0], warehouseId: 2 }, splits[1]],
  ]) {
    const f = fixture(seen)
    await assert.rejects(apply(f, parts), { statusCode: 409, code: 'CHANGE_REQUEST_CONFLICT' })
    assert.equal(f.reserves.length, 0)
    assert.equal(f.fingerprint(), receiptFingerprint)
  }
  await assert.rejects(apply(fixture(seen), splits, []), { code: 'CHANGE_REQUEST_CONFLICT' })
  for (const legacy of [false, true]) {
    const f = fixture(legacy ? { replay: true } : seen)
    await assert.rejects(f.svc.reserveStock(9, actor, items, { ...options, splits }), { code: 'WAREHOUSE_SCOPE_DENIED' })
    assert.ok(!f.calls.includes('key'))
  }
})

test('无摘要旧回执保持原样，套单空正文重放及原释放批次保留各自契约', async () => {
  for (const responseData of [null, { reservationEventId: 11 }]) {
    const f = fixture({ replay: true, status: 4, responseData })
    await f.svc.reserveStock(9, actor, [], options)
    assert.equal(f.fingerprint(), null)
    assert.ok(!f.calls.some(sql => sql.startsWith('UPDATE operation_requests')))
  }
  const kit = fixture({ replay: true, status: 4, responseData: { reservationEventId: 11 } })
  kit.order.commercial_model = 'kit-v1'
  const marker = { ...options, commercialModel: 'kit-v1', expectedRevision: 1 }
  const splits = [{ sourceItemId: 19, warehouseId: 3, qty: 1 }]
  await kit.svc.reserveStock(9, actor, [], marker)
  kit.order.commercial_model = 'kit-v1'
  await assert.rejects(kit.svc.reserveStock(9, actor, [], { ...marker, splits }), { code: 'RESERVE_SPLIT_NOT_ALLOWED' })
  const ack = { releaseEventId: 8, reservationEventId: 11, reserved: [{ itemId: 19, warehouseId: 2, qty: 3, unit: '个' }] }
  const batch = fixture({ replay: true, status: 4, responseData: ack })
  const items = [{ id: 19, warehouseId: 2, qty: 3 }]
  await batch.svc.reserveStock(9, actor, items, { ...options, releaseEventId: 8 })
  await assert.rejects(batch.svc.reserveStock(9, actor, items, { ...options, releaseEventId: 7 }), { code: 'SALE_RESERVATION_PREVIEW_CONFLICT' })
  await assert.rejects(batch.svc.reserveStock(9, actor, items, { ...options, releaseEventId: 8, splits }), { statusCode: 400 })
})

const preview = f => ({
  expectedReserveFingerprint: require('../backend/src/modules/sale/sale.edit-baseline').editFingerprint(f.order, [f.item]),
  expectedReservationEventId: 0,
})
const releaseFrom = (f, basis, scope = [2]) =>
  f.svc.releaseStock(9, actor, [{ id: 19, qty: 2 }], scope, options.requestKey, basis)

test('普通释放接收预览依据，非法依据在校验阶段拒绝，旧正文不补默认字段', () => {
  const { ordinaryReleaseSaleSchema: schema } = require('../backend/src/modules/sale/sale.contracts')
  const basis = preview(fixture())
  const input = { items: [{ id: 19, qty: 2 }] }
  assert.deepEqual(schema.parse(input), input)
  assert.deepEqual(schema.parse({ ...input, ...basis }), { ...input, ...basis })
  for (const extra of [
    { expectedReserveFingerprint: 'invalid' }, { expectedReservationEventId: -1 },
    { expectedReservationEventId: 0.1 }, { expectedReservationEventId: '0' },
  ]) assert.equal(schema.safeParse({ ...input, ...extra }).success, false)
})

test('普通释放锁单后重新比对原占用和事件，旧数量、换仓、事件变更均不释放', async () => {
  for (const change of ['qty', 'warehouse', 'event']) {
    const f = fixture({ status: 2 })
    const basis = preview(f)
    if (change === 'qty') f.item.reserved_qty++
    if (change === 'warehouse') f.item.warehouse_id = 3
    if (change === 'event') basis.expectedReservationEventId = 9
    await assert.rejects(releaseFrom(f, basis, [2, 3]), { statusCode: 409, code: 'SALE_RESERVATION_PREVIEW_CONFLICT' })
    assert.ok(f.calls.includes('rollback') && !f.calls.includes('partial-release'))
    assert.equal(f.fingerprint(), null)
    assert.equal(f.events.length, 0)
  }
})

test('普通释放回放先核范围和原依据，成功后同键可查，篡改或遗漏预览拒绝', async () => {
  const first = fixture({ status: 2 })
  const basis = preview(first)
  await releaseFrom(first, basis)
  assert.equal(first.item.reserved_qty, 2)
  assert.ok(first.calls.some(sql => /FROM sale_order_events.*FOR SHARE/s.test(sql)))
  const seen = { replay: true, receiptFingerprint: first.fingerprint(), status: 4 }
  assert.match(seen.receiptFingerprint, /^[a-f0-9]{16}$/)
  const replay = fixture(seen)
  await releaseFrom(replay, basis)
  assert.ok(!replay.calls.includes('partial-release'))
  assert.ok(!replay.calls.some(sql => sql.includes('FROM sale_order_events')))
  await assert.rejects(releaseFrom(fixture(seen), basis, [3]), { code: 'WAREHOUSE_SCOPE_DENIED' })
  for (const invalid of [{}, { ...basis, expectedReservationEventId: 1 }, { ...basis, expectedReserveFingerprint: 'e'.repeat(64) }]) {
    await assert.rejects(releaseFrom(fixture(seen), invalid), { statusCode: 409, code: 'CHANGE_REQUEST_CONFLICT' })
  }
  const old = fixture({ status: 2 })
  await releaseFrom(old, {})
  assert.equal(old.fingerprint(), requests.creationFingerprint({
    action: 'sale.release', version: 1, orderId: 9, items: [[19, 2]], itemIds: [],
  }))
})

test('旧箱分仓和再次分仓保留首次报价来源，金额与录入规则独立守恒', async () => {
  const split = async (rate, inherited) => {
    const f = fixture({ status: 6, quantity: rate, reserved: 1, shipped: 0 })
    Object.assign(f.item, { unit_price: 2.5, amount: rate * 2.5, dispatched_qty: 0,
      entry_unit: inherited ? '个' : '箱', entry_qty: inherited ? rate : 1, conversion_rate: inherited ? 1 : rate,
      split_price_origin: inherited ?? null })
    f.order.total_amount = f.item.amount
    const original = f.conn.query
    let child
    f.conn.query = async (sql, args) => {
      if (sql.startsWith('UPDATE sale_order_items SET quantity = ')) {
        const columns = sql.split(' SET ')[1].split(' WHERE ')[0].split(', ').map(pair => pair.split(' = ')[0])
        assert.equal(columns.length + 2, args.length)
        assert.deepEqual([...args].slice(-2), [19, 9])
        columns.forEach((name, index) => { f.item[name] = args[index] })
        return [{ affectedRows: 1 }]
      }
      if (sql.startsWith('INSERT INTO sale_order_items (')) {
        const fields = sql.match(/\(([^)]+)\)/)[1].split(',')
        assert.equal(args[0].length, 1)
        assert.equal(fields.length, args[0][0].length)
        child = { id: 20, reserved_qty: 0, ...Object.fromEntries(fields.map((name, i) => [name, args[0][0][i]])) }
        return [{ insertId: 20 }]
      }
      if (sql.includes('SELECT * FROM sale_order_items') && sql.includes('id NOT IN')) return [[child]]
      if (sql.includes('UPDATE sale_order_items SET reserved_qty = reserved_qty +') && args[1] === 20) {
        child.reserved_qty += args[0]
        return [{ affectedRows: 1 }]
      }
      return original(sql, args)
    }
    await f.svc.reserveStock(9, actor, [], { requestKey: 'split', scopeWarehouseIds: [2, 3],
      splits: [{ sourceItemId: 19, warehouseId: 3, warehouseName: '第二合成仓', qty: 1 }] })
    assert.ok(f.calls.includes('commit'))
    assert.equal(f.reserves.length, 1)
    assert.equal(f.item.quantity, rate - 1)
    assert.equal(child.quantity, 1)
    assert.equal(child.reserved_qty, 1)
    assert.equal(f.item.amount + child.amount, rate * 2.5)
    assert.equal(f.item.unit_price, 2.5)
    assert.equal(child.unit_price, 2.5)
    assert.equal(child.entry_unit, rate === 10 ? '箱' : '个')
    assert.equal(child.entry_qty, rate === 10 ? 0.1 : 1)
    assert.equal(f.item.entry_unit, child.entry_unit)
    assert.equal(f.item.conversion_rate, rate === 10 ? 10 : 1)
    assert.ok(f.item.split_price_origin)
    assert.deepEqual(JSON.parse(child.split_price_origin), JSON.parse(f.item.split_price_origin))
    return JSON.parse(child.split_price_origin)
  }
  const root = await split(12)
  assert.deepEqual(root, { sourceItemId: 19, unit: '个', entryUnit: '箱', quantity: 12, entryQty: 1, conversionRate: 12 })
  assert.deepEqual(await split(11, root), root)
  assert.equal((await split(10)).conversionRate, 10)
})

test('额度刚好用满时预览和占库不误报超限，万分之一真实超额仍须批准', async () => {
  const equal = fixture({ creditLimit: '0.3000', creditUsed: 0.1, frozenNet: 0.2 })
  const { credit } = await equal.svc.getReservePreview(9, [2])
  assert.equal(credit.willExceed, false)
  assert.equal(credit.overAmount, 0)
  await reserve(equal)
  assert.equal(equal.item.reserved_qty, 10)
  const exceeded = fixture({ creditLimit: '0.2999', creditUsed: 0.1, frozenNet: 0.2 })
  const live = await exceeded.svc.getReservePreview(9, [2])
  assert.equal(live.credit.willExceed, true)
  assert.equal(live.credit.overAmount, 0.0001)
  await assert.rejects(reserve(exceeded), { code: 'CREDIT_LIMIT_EXCEEDED' })
  assert.equal(exceeded.reserves.length, 0)
  assert.ok(exceeded.calls.includes('rollback'))
})

test('预览和整单补占的 0.30−0.10 都传递 0.20，原始超精度仍拒绝', async () => {
  const input = { status: 6, quantity: 0.3, reserved: 0.1, shipped: 0, allowDecimal: 1 }
  const f = fixture(input)
  const preview = await f.svc.getReservePreview(9, [2])
  assert.equal(preview.items[0].remainToReserve, 0.2)
  const full = fixture(input)
  await full.svc.reserveStock(9, actor, [], options)
  assert.equal(full.reserves[0].qty, 0.2)
  assert.equal(full.reserves.length, 1)
  assert.ok(full.calls.some(sql => /FROM inventory_warehouses WHERE id IN \(\?\).*ORDER BY id FOR SHARE/.test(sql)))
  await assert.rejects(reserve(fixture(input), 0.199), { code: 'QTY_DECIMALS_EXCEEDED' })
})

test('占库预览在一个只读事务内完成，成功提交，跨仓回滚释放且不读取库存', async () => {
  for (const denied of [false, true]) {
    const f = fixture()
    if (denied) f.item.warehouse_id = 3
    const read = f.svc.getReservePreview(9, [2])
    if (denied) await assert.rejects(read, { code: 'WAREHOUSE_SCOPE_DENIED' })
    else {
      const result = await read
      assert.equal(result.items[0].allowDecimalQty, false)
    }
    assert.deepEqual(f.calls.slice(0, 2), [
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY',
    ])
    assert.deepEqual(f.calls.slice(-2), [denied ? 'rollback' : 'read-commit', 'release'])
    assert.equal(f.calls.filter(call => call === 'availability').length, denied ? 0 : 1)
    assert.ok(!f.calls.some(sql => /FOR (?:UPDATE|SHARE)|^UPDATE |^INSERT |^DELETE /.test(sql)))
  }
})
