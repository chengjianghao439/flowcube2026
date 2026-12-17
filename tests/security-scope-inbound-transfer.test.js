// 撤回与调拨真实函数 SQL 桩：读取形状、当前读与库存/应付副作用均独立观察。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const base = path.join(__dirname, '../backend/src')
function load(relative, deps) {
  const filename = path.join(base, relative), module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => Object.hasOwn(deps, name) ? deps[name] : require(path.resolve(path.dirname(filename), name)) }, { filename })
  return module.exports
}
const scope = load('utils/warehouseScope.js', { '../config/db': {} })
const statuses = { ACTIVE: 1, EMPTY: 2, PENDING_PUTAWAY: 4, VOID: 3 }
function inboundFixture({ warehouse = 8, transferred = false, outsideCandidates = false, inTransit = false, requested = true } = {}) {
  const events = [], calls = []
  const task = { id: 21, task_no: 'IT-OWNED', warehouse_id: 8, status: 3, void_requested_at: requested ? new Date() : null }
  const verified = new Set()
  const container = { id: 11, barcode: 'I11', product_id: 3, warehouse_id: warehouse, status: statuses.ACTIVE, initial_qty: 10, remaining_qty: 10, locked_by_task_id: null, transfer_order_id: inTransit ? 51 : null }
  const conn = {
    async beginTransaction() { events.push('begin') }, async commit() { events.push('commit') }, async rollback() { events.push('rollback') }, release() { events.push('release') },
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return [[]]
      if (sql.includes('SET void_requested_at = COALESCE')) task.void_requested_at = new Date()
      if (sql.includes('INSERT IGNORE INTO inbound_task_void_verifications')) {
        assert.deepEqual(Array.from(params).slice(0, 3), [21, 11, 'I11'])
        verified.add(params[1])
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('DELETE FROM inbound_task_void_verifications')) {
        verified.clear()
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('FROM inbound_task_void_verifications')) {
        assert.equal(params[0], 21)
        return [Array.from(verified, container_id => ({ container_id, barcode: container.barcode }))]
      }
      if (sql.includes('transfer_order_id, has_transfer_history') && sql.includes('FROM inventory_containers')) return [[container]]
      if (/^UPDATE/.test(sql.trim())) { events.push('write'); return [{ affectedRows: 1 }] }
      if (sql.includes('paid_amount')) return [[]]
      if (sql.includes('SELECT DISTINCT product_id')) return [outsideCandidates ? [] : [{ product_id: 3, warehouse_id: warehouse }]]
      if (sql.includes('FROM product_items')) return [[{ id: 3, avg_cost: 0 }]]
      if (sql.includes('SUM(remaining_qty)')) return [[{ total_qty: 0 }]]
      if (sql.includes('inventory_containers') && sql.includes('status IN')) return [outsideCandidates ? [] : [container]]
      if (sql.includes('SELECT id, has_transfer_history FROM inventory_containers')) return [[{ id: 11 }]]
      if (sql.includes('inventory_logs')) {
        // transferred=true 表示探维度快照建立后才提交的历史；普通 RR 读会漏掉它。
        assert.deepEqual(Array.from(params[0]), [11])
        return [transferred && /FOR SHARE|FOR UPDATE/.test(sql) ? [{ container_id: 11, ref_no: 'TR-OWNED' }] : []]
      }
      if (sql.includes('sale_order_expected_bindings')) return [[{ qty: 0 }]]
      if (sql.includes('SELECT quantity FROM inventory_stock')) return [[{ quantity: 10 }]]
      if (sql.includes('SELECT DISTINCT purchase_order_id')) return [[{ purchase_order_id: 31 }]]
      if (sql.includes('FROM inbound_task_items')) return [[]]
      if (sql.includes('SELECT status FROM purchase_orders')) return [[{ status: 2 }]]
      throw new Error(`未 stub SQL: ${sql}`)
    },
  }
  const service = load('modules/inbound-tasks/inbound-tasks.void.js', {
    '../../config/db': { pool: { async getConnection() { return conn } } }, '../../utils/warehouseScope': scope,
    '../../utils/costBasis': require('../backend/src/utils/costBasis'),
    '../fulfillment/fulfillment.refresh': { async commitFulfillment() { events.push('commit') } },
    '../../engine/containerEngine': { CONTAINER_STATUS: statuses, async lockStockDimension() { events.push('dimension') }, async getStockProjection() { return { quantity: 10, reserved: 0 } }, async syncStockFromContainers() { events.push('sync'); return 0 } },
    '../../engine/inventoryEngine': { MOVE_TYPE: { RECEIPT_VOID: 9 }, async writeInventoryLog() { events.push('log') } },
    './inbound-tasks.helpers': { async assertPurchaseOrdersOpen() {}, async appendInboundEvent() { events.push('event') } },
    // Allocation/reopen policy has its own actual-module guard; this fixture isolates permanent transfer facts.
    './inbound-tasks.short-receipt': { async assertShortReceiptCanReopen() {} },
    '../../utils/statusTransition': { async lockStatusRow() { return task }, async compareAndSetStatus() { events.push('status') } },
    '../../constants/documentStatusRules': { assertStatusAction: () => ({ from: [3], to: 1 }) },
    './inbound-tasks.settle': { async recomputePurchasePayable() { events.push('payable') } },
    './inbound-tasks.query': { async findById() { return { id: 21 } } },
    '../print-jobs/print-jobs.service': { async voidPendingPrintJobsForContainers() { events.push('print') } },
  })
  return { service, conn, events, calls }
}
function assertNoInboundWrite(f) {
  for (const event of ['write', 'sync', 'log', 'status', 'payable', 'print', 'commit']) assert.ok(!f.events.includes(event), `拒绝前不得 ${event}`)
  assert.ok(f.events.includes('rollback'))
}
test('完成调入别仓的收货容器必须拒绝撤回，不能消除另一仓库存/原采购应付', async () => {
  const f = inboundFixture({ warehouse: 9 })
  await assert.rejects(f.service.voidReceipt(21, { userId: 7 }, [8]), error => error.statusCode === 409 && error.code === 'INBOUND_TASK_CONTAINER_MOVED_AWAY')
  assertNoInboundWrite(f)
})
test('A→B→A及已force-close VOID容器仍按全部任务容器的当前调拨历史拒绝', async () => {
  for (const outsideCandidates of [false, true]) {
    const f = inboundFixture({ transferred: true, outsideCandidates })
    await assert.rejects(f.service.voidReceipt(21, { userId: 7 }, [8]), error => error.statusCode === 409 && error.code === 'INBOUND_TASK_CONTAINER_TRANSFERRED')
    assertNoInboundWrite(f)
    assert.match(f.calls.find(call => call.sql.includes('inventory_logs')).sql, /FOR SHARE/)
    assert.doesNotMatch(f.calls.find(call => call.sql.includes('SELECT id, has_transfer_history FROM inventory_containers')).sql, /status IN/)
  }
})
test('未调拨正常收货允许撤回，在途仍拒绝，任务越范围先于库存读拒绝', async () => {
  const normal = inboundFixture({ requested: false })
  const operator = { userId: 7 }
  const execute = () => normal.service.voidReceipt(21, operator, [8], { pdaWarehouseId: 8 })
  await assert.rejects(execute(), { statusCode: 409, code: 'INBOUND_VOID_REQUEST_REQUIRED' })
  await normal.service.requestVoidReceipt(21, { reason: '测试撤回' }, operator, [8])
  await assert.rejects(execute(), { statusCode: 409, code: 'INBOUND_VOID_BOXES_UNVERIFIED' })
  assert.ok(!normal.events.some(e => ['payable', 'log', 'sync', 'status', 'print'].includes(e)))
  const scan = await normal.service.verifyVoidContainer(21, { barcode: 'I11' }, operator, { scopeWarehouseIds: [8], pdaWarehouseId: 8 })
  assert.equal(scan.allVerified, true)
  normal.events.length = 0
  assert.equal((await execute()).id, 21)
  assert.ok(normal.events.includes('payable')); assert.ok(normal.events.includes('commit'))
  const transit = inboundFixture({ inTransit: true })
  await assert.rejects(transit.service.voidReceipt(21, { userId: 7 }, [8]), error => error.statusCode === 409 && /调拨在途/.test(error.message))
  assertNoInboundWrite(transit)
  const denied = inboundFixture()
  await assert.rejects(denied.service.voidReceipt(21, { userId: 7 }, []), error => error.statusCode === 403)
  assert.deepEqual(denied.calls.map(call => call.sql), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED']); assertNoInboundWrite(denied)
})
function transferFixture(direction = 'out') {
  const events = [], calls = [], recorded = []
  const order = { id: 51, order_no: 'TR-OWNED', from_warehouse_id: 8, to_warehouse_id: 9, status: direction === 'out' ? 2 : 3, discrepancy_status: 0 }
  let discrepancy
  const container = { id: 11, barcode: 'I11', product_id: 3, remaining_qty: 10, warehouse_id: direction === 'out' ? 8 : 9, status: direction === 'out' ? 1 : 4, locked_by_task_id: null, transfer_order_id: direction === 'out' ? null : 51 }
  const conn = {
    async beginTransaction() {}, async commit() { events.push('approvalCommit') }, async rollback() { events.push('rollback') }, release() {},
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (sql.includes('INSERT INTO transfer_discrepancies')) {
        discrepancy = { id: 81, transfer_order_id: params[0], reason: params[1], missing_containers_json: params[3], status: 1 }
        return [{ insertId: discrepancy.id }]
      }
      if (sql.includes('FROM transfer_discrepancies')) {
        assert.match(sql, /FOR UPDATE/)
        assert.equal(params[0], discrepancy.transfer_order_id)
        assert.ok(sql.includes('AND status = ' + discrepancy.status))
        return [[discrepancy]]
      }
      if (sql.includes('UPDATE transfer_orders SET discrepancy_status = ')) {
        order.discrepancy_status = Number(sql.match(/discrepancy_status = ([12])/)[1])
      }
      if (sql.includes('UPDATE transfer_discrepancies SET status = ')) discrepancy.status = Number(sql.match(/SET status = ([23])/)[1])
      if (/^UPDATE/.test(sql.trim())) { events.push('write'); return [{ affectedRows: 1 }] }
      if (sql.includes('inventory_containers')) {
        if (/\bproduct_name\b/.test(sql)) {
          assert.match(sql, /p\.name AS product_name/)
          assert.match(sql, /JOIN product_items p ON p\.id = c\.product_id/)
          assert.doesNotMatch(sql, /c\.product_name/)
          return [[{ ...container, product_name: '实际主档名' }]]
        }
        if (sql.includes('COUNT(*)')) return [[{ pending: 0 }]]
        return [[container]]
      }
      if (sql.includes('product_items') && sql.includes('allow_decimal_qty')) { assert.match(sql,/ORDER BY id FOR SHARE/); return [[{id:3,name:'实际主档名',allow_decimal_qty:0}]] }
      if (sql.includes('product_items')) { assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE/); return [[{ name: '实际主档名' }]] }
      if (sql.includes('warehouse_locations')) return [[{ id: 91, warehouse_id: 9 }]]
      if (sql.includes('transfer_order_items')) return [[{ id: 71, quantity: 10, deducted_qty: direction === 'out' ? 0 : 10, received_qty: sql.includes('WHERE order_id=? AND product_id=?') ? 0 : 10, product_name: '请求伪造名' }]]
      throw new Error(`未 stub SQL: ${sql}`)
    },
  }
  const service = load('modules/transfer/transfer.service.js', {
    '../../config/db': { pool: { async getConnection() { return conn } } }, '../../utils/warehouseScope': scope,
    '../fulfillment/fulfillment.refresh': { async commitFulfillment() { events.push('commit') }, captureDimensions: () => {} },
    '../../engine/inventoryEngine': { MOVE_TYPE: {}, async writeInventoryLog() { events.push('log') } },
    '../../engine/containerEngine': { SOURCE_TYPE: {}, CONTAINER_STATUS: statuses, async getAvailableStockForDecision() { return { available: 10 } }, async syncStockFromContainers() { return 0 }, async lockStockDimension() { events.push('dimension') } },
    '../../utils/codeGenerator': {}, '../../utils/statusTransition': { async lockStatusRow() { return order }, async compareAndSetStatus() { events.push('status') } },
    '../../constants/documentStatusRules': { assertStatusAction: () => ({}) },
    './transfer-events.service': { TRANSFER_EVENT: {}, async record(actual, event) { assert.equal(actual, conn); recorded.push(event) } },
    '../../utils/requestContext': { getRequestId: () => null }, '../../utils/operationRequest': { async completeOperationRequest() {} },
    './transfer-requests': { async beginTransferRequest() { return { replay: false } } }, '../../utils/qtyPrecision': require('../backend/src/utils/qtyPrecision'),
  })
  return { service, events, calls, recorded, container }
}
test('调拨核销按已批准的逐箱商品、数量和条码校验，依据变化时不作废任何箱', async () => {
  for (const changed of [{ remaining_qty: 9.99 }, { barcode: 'I12' }, { product_id: 4 }, { warehouse_id: 8 }, { id: 12 }]) {
    const f = transferFixture('in')
    const operator = { userId: 7 }
    const pda = { scopeWarehouseIds: [9], pdaWarehouseId: 9 }
    await f.service.reportDiscrepancy(51, { reason: '到货缺失' }, operator, { ...pda, requestKey: 'report' })
    await f.service.approveDiscrepancy(51, operator, [8])
    Object.assign(f.container, changed)
    f.events.length = 0
    await assert.rejects(f.service.executeDiscrepancy(51, operator, { ...pda, requestKey: 'execute' }),
      { statusCode: 409, code: 'TRANSFER_DISCREPANCY_SNAPSHOT_MISMATCH' })
    assert.deepEqual(f.events, ['rollback'])
  }
})
test('调入锁箱后必须复核在途条码仓库，异仓不得变为在库', async () => {
  const f = transferFixture('in')
  f.container.warehouse_id = 8
  await assert.rejects(f.service.scanIn(51, { containerBarcode: 'I11', locationId: 91 }, {}, 'owned', [9], 9),
    { statusCode: 409 })
  assert.ok(f.events.includes('rollback'))
  assert.ok(!f.events.includes('write'))
})
test('调出/调入显示商品真实主档名，不读容器无列或信任建单显示名，并保持维度先锁', async () => {
  for (const direction of ['out', 'in']) {
    const f = transferFixture(direction)
    const data = direction === 'out' ? await f.service.scanOut(51, { containerBarcode: 'I11' }, {}, 'owned', [8], 8) : await f.service.scanIn(51, { containerBarcode: 'I11', locationId: 91 }, {}, 'owned', [9], 9)
    assert.equal(data.productName, '实际主档名')
    assert.match(f.recorded[0].description, /实际主档名/)
    assert.doesNotMatch(f.recorded[0].description, /请求伪造名/)
    assert.ok(f.events.indexOf('dimension') < f.events.indexOf('write')); assert.ok(f.events.includes('commit'))
  }
})
test('在途拒绝 ERP 强制结案，调入仓登记、审批和核销只查询真实容器列且不加回任一仓库存', async () => {
  const f = transferFixture('in')
  const operator = { userId: 7 }
  const reason = '测试运输损失'
  const pda = { scopeWarehouseIds: [9], pdaWarehouseId: 9 }
  await assert.rejects(f.service.forceCloseInTransit(51, operator, { reason }, [8]),
    { statusCode: 409, code: 'TRANSFER_IN_TRANSIT_DISCREPANCY_REQUIRED' })
  assert.deepEqual(f.events, ['rollback'])
  const report = await f.service.reportDiscrepancy(51, { reason }, operator, { ...pda, requestKey: 'report' })
  assert.equal(report.discrepancyStatus, 1)
  assert.equal(report.missingContainers[0].productName, '实际主档名')
  assert.equal(report.missingContainers[0].qty, 10)
  await assert.rejects(f.service.executeDiscrepancy(51, operator, { ...pda, requestKey: 'early' }),
    { statusCode: 409, code: 'TRANSFER_DISCREPANCY_NOT_APPROVED' })
  assert.equal((await f.service.approveDiscrepancy(51, operator, [8])).discrepancyStatus, 2)
  assert.ok(!f.calls.some(call => /UPDATE inventory_containers/.test(call.sql)))
  const result = await f.service.executeDiscrepancy(51, operator, { ...pda, requestKey: 'execute' })
  assert.equal(result.voidedCount, 1)
  const [write] = f.calls.filter(call => /UPDATE inventory_containers/.test(call.sql))
  assert.match(write.sql, /transfer_order_id = NULL, has_transfer_history = 1/)
  assert.equal(write.params[0], statuses.VOID)
  assert.deepEqual(Array.from(write.params[1]), [11])
  assert.ok(f.events.includes('commit')); assert.ok(!f.events.includes('dimension')); assert.ok(!f.events.includes('log'))
  assert.equal(f.recorded.at(-1).payload.voidedContainers[0].qty, 10)
  assert.ok(f.calls.every(call => !/inventory_stock/.test(call.sql)))
})

// 收货 UI 只读契约：同一批汇总分组，显式分页不进入建单加锁路径。
function inboundReadFixture() {
  const calls = []
  const pool = { async query(sql, params) {
    calls.push({ sql, params })
    if (sql.includes('FROM inbound_task_items') && sql.includes('GROUP BY task_id')) return [[
      { task_id: 21, line_count: 3, ordered_qty: 5, received_qty: 3, putaway_qty: 1 },
    ]]
    if (sql.includes('FROM inventory_containers')) return [[]]
    if (sql.startsWith('SELECT id, order_id FROM purchase_order_items') || sql.startsWith('SELECT * FROM purchase_order_items')) return [[{id:31,order_id:41},{id:32,order_id:41}]]
    if (sql.startsWith('SELECT * FROM purchase_orders')) return [[{id:41,supplier_id:1,warehouse_id:8,status:2}]]
    if (sql.includes('FROM purchase_order_items')) return [[{ purchase_item_id: 31, purchase_order_id: 41, product_id: 1, remaining_qty: 3, total_count: 5101 }]]
    throw new Error('未覆盖读取 SQL')
  } }
  const query = load('modules/inbound-tasks/inbound-tasks.query.js', {
    '../../config/db': { pool }, '../../utils/logger': {}, '../../engine/containerEngine': { CONTAINER_STATUS: statuses },
    '../../utils/inboundThresholds': {}, '../../utils/warehouseScope': scope,
    './inbound-tasks.status': { DEFAULT_INBOUND_THRESHOLDS: { printTimeoutMinutes: 5, putawayTimeoutHours: 24 } },
    '../print-jobs/print-jobs.status': load('modules/print-jobs/print-jobs.status.js', {
      '../../utils/inboundThresholds': { DEFAULT_INBOUND_THRESHOLDS: { printTimeoutMinutes: 5 } },
      '../../engine/containerEngine': { CONTAINER_STATUS: statuses },
    }),
    './inbound-tasks.helpers': { fmtPurchasableItem: row => ({ purchaseItemId: row.purchase_item_id, remainingQty: row.remaining_qty }) },
  })
  return { query, pool, calls }
}
test('收货列表移除混合数量展示后保持闭环与全容器编辑守卫四次批量查询不随任务数增加', async () => {
  const f = inboundReadFixture(), summaries = await f.query.loadInboundTaskClosureSummary([21, 22])
  const summary = summaries.get(21)
  assert.equal(summary.lineCount, 3); assert.equal(summary.orderedQty, 5)
  assert.equal(summary.receivedQty, 3); assert.equal(summary.putawayQty, 1)
  assert.equal(f.calls.length, 4); assert.match(f.calls[0].sql, /GROUP BY task_id/)
  assert.doesNotMatch(f.calls[0].sql, /OVER|GROUP BY task_id, product_id/)
})
test('候选有界浏览稳定分页，精确核实范围过滤，建单锁采购头再锁完整明细且聚合不带LIMIT', async () => {
  const f = inboundReadFixture()
  const page = await f.query.findPurchasableItems({ supplierId: 1, bounded: true, page: 2, pageSize: 99999, scopeWarehouseIds: [8] })
  assert.equal(page.pagination.total, 5101); assert.equal(page.pagination.pageSize, 200)
  assert.match(f.calls[0].sql, /COUNT\(\*\) OVER\(\)/); assert.match(f.calls[0].sql, /ORDER BY candidate.purchase_created_at ASC, candidate.purchase_item_id ASC LIMIT \? OFFSET \?/)
  assert.deepEqual(Array.from(f.calls[0].params).slice(-2), [200, 200])
  await f.query.findPurchasableItems({ supplierId: 1, purchaseItemIds: '31,32', scopeWarehouseIds: [8] })
  assert.match(f.calls[1].sql, /poi.id IN \(\?,\?\)/); assert.match(f.calls[1].sql, /po.warehouse_id IN/); assert.doesNotMatch(f.calls[1].sql, /LIMIT|FOR UPDATE/)
  await f.query.loadPurchasableCandidates(f.pool, { supplierId: 1, purchaseItemIds: [31, 32], forUpdate: true, readPage: { pageSize: 1, offset: 0 } })
  assert.match(f.calls[2].sql, /SELECT id, order_id FROM purchase_order_items/); assert.doesNotMatch(f.calls[2].sql, /FOR UPDATE/)
  assert.match(f.calls[3].sql, /FROM purchase_orders.*ORDER BY id FOR UPDATE/); assert.match(f.calls[4].sql, /FROM purchase_order_items.*ORDER BY id FOR UPDATE/)
  assert.match(f.calls[5].sql, /SUM/); assert.doesNotMatch(f.calls[5].sql, /LIMIT|FOR UPDATE|COUNT\(\*\) OVER/)
  await assert.rejects(f.query.findPurchasableItems({ supplierId: 1, purchaseItemIds: '31 OR 1=1' }))
  await assert.rejects(f.query.findPurchasableItems({ supplierId: 1, purchaseItemIds: Array(201).fill('31').join(',') }))
})

test('采购上架在预读和容器锁内都复核调拨归属', async () => {
  const normal = { product_id: 3, warehouse_id: 8, inbound_task_id: 21, status: 4, transfer_order_id: null }
  for (const [changes, visible, code] of [
    [{ transfer_order_id: 51 }, [8], 'INBOUND_TASK_CONTAINER_IN_TRANSIT'],
    [{ warehouse_id: 9 }, [8, 9], 'INBOUND_TASK_CONTAINER_MOVED_AWAY'],
    [{ warehouse_id: 9 }, [8], 'WAREHOUSE_SCOPE_DENIED'],
  ]) {
    for (const changedUnderLock of [false, true]) {
      const touched = []
      const conn = {
        async beginTransaction() {}, async rollback() {}, release() {},
        async query(sql) {
          if (sql.includes('FROM inventory_containers WHERE id')) return [[changedUnderLock ? normal : { ...normal, ...changes }]]
          if (sql.includes('FROM product_items')) { touched.push('product'); return [[{ id: 3 }]] }
          if (sql.includes('FROM inventory_containers c') && sql.includes('FOR UPDATE')) return [[{ ...normal, ...changes }]]
          throw new Error('操作超过归属检查边界')
        },
      }
      const service = load('modules/inbound-tasks/inbound-tasks.putaway.js', {
        '../../config/db': { pool: { async getConnection() { return conn } } },
        '../../utils/warehouseScope': scope,
        '../../utils/statusTransition': { async lockStatusRow() { return { warehouse_id: 8, status: 2 } } },
        '../../engine/containerEngine': { CONTAINER_STATUS: statuses, async lockStockDimension() { touched.push('stock') } },
        './inbound-tasks.helpers': { async assertPurchaseOrdersOpen() {} },
        '../fulfillment/fulfillment.refresh': {},
        '../../engine/inventoryEngine': { MOVE_TYPE: {} },
        './inbound-tasks.status': load('modules/inbound-tasks/inbound-tasks.status.js', {
          '../print-jobs/print-jobs.status': {}, '../../utils/inboundThresholds': {},
        }),
        '../../utils/operationRequest': { async beginResourceOperationRequest() { return { replay: false } } },
        './inbound-tasks.settle': {},
      })
      await assert.rejects(service.putaway(21, { containerId: 11, locationId: 6 }, null, { scopeWarehouseIds: visible }), { code })
      assert.deepEqual(touched, changedUnderLock ? ['product', 'stock'] : [])
    }
  }
})
