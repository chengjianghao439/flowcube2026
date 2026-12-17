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
    './inbound-tasks.query': { async findById(id, warehouseIds) { return { id, warehouseIds } } },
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
  const requested = await normal.service.requestVoidReceipt(21, { reason: '测试撤回' }, operator, [8])
  assert.deepEqual(requested.warehouseIds, [8])
  await assert.rejects(execute(), { statusCode: 409, code: 'INBOUND_VOID_BOXES_UNVERIFIED' })
  assert.ok(!normal.events.some(e => ['payable', 'log', 'sync', 'status', 'print'].includes(e)))
  const scan = await normal.service.verifyVoidContainer(21, { barcode: 'I11' }, operator, { scopeWarehouseIds: [8], pdaWarehouseId: 8 })
  assert.equal(scan.allVerified, true)
  normal.events.length = 0
  const result = await execute()
  assert.equal(result.id, 21)
  assert.deepEqual(Array.from(result.warehouseIds), [8])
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

test('撤销撤回申请后回读收货详情沿用原仓授权', async () => {
  const f = inboundFixture()
  const result = await f.service.cancelVoidReceiptRequest(21, { userId: 7 }, [8])
  assert.deepEqual(result.warehouseIds, [8])
})

test('多仓账号在单仓 PDA 完成撤回后，只按设备绑定仓返回打印历史', async () => {
  const f = inboundFixture()
  const operator = { userId: 7 }
  await f.service.verifyVoidContainer(21, { barcode: 'I11' }, operator, { scopeWarehouseIds: [8,9], pdaWarehouseId: 8 })
  const result = await f.service.voidReceipt(21, operator, [8,9], { pdaWarehouseId: 8 })
  assert.deepEqual(Array.from(result.warehouseIds), [8])
})

test('收货草稿提交后回读详情使用同一账号范围', async () => {
  const task = { id: 21, warehouse_id: 8, status: 1 }
  const conn = { async beginTransaction() {}, release() {}, async rollback() {} }
  const service = load('modules/inbound-tasks/inbound-tasks.command.js', {
    '../../config/db': { pool: { async getConnection() { return conn } } }, '../../utils/warehouseScope': scope,
    '../../utils/qtyPrecision': {}, '../../engine/containerEngine': {}, '../print-jobs/print-jobs.service': {},
    '../print-jobs/print-jobs.reprint-source': {}, '../print-jobs/print-jobs.reprint-intent': {},
    '../fulfillment/fulfillment.refresh': { async commitFulfillment() {} },
    './inbound-tasks.helpers': { async appendInboundEvent() {} }, './inbound-tasks.status': { assertTaskCanSubmit() {} },
    './inbound-tasks.putaway': {}, './inbound-tasks.query': { async findById(id, warehouseIds) { return { id, warehouseIds } } },
    '../../utils/statusTransition': { async lockStatusRow() { return task }, async compareAndSetStatus() {} },
    '../../utils/operationRequest': {}, './inbound-tasks.create-receipt': {}, './inbound-tasks.edit-rules': {},
  })
  const submitted = await service.submit(21, { userId: 7 }, [8])
  assert.deepEqual(submitted.warehouseIds, [8])
  assert.equal((await service.submit(21, { userId: 7 }, null)).warehouseIds, null)
  await assert.rejects(service.submit(21, { userId: 7 }, [9]), { statusCode: 403 })
})

function inboundPrintReader(pool, helpers) {
  const thresholds = { printTimeoutMinutes: 5, putawayTimeoutHours: 24 }
  const deps = {
    '../../utils/inboundThresholds': { DEFAULT_INBOUND_THRESHOLDS: thresholds, getInboundClosureThresholds: async () => thresholds },
    '../../engine/containerEngine': { CONTAINER_STATUS: statuses },
  }
  deps['../print-jobs/print-jobs.status'] = load('modules/print-jobs/print-jobs.status.js', deps)
  deps['./inbound-tasks.status'] = load('modules/inbound-tasks/inbound-tasks.status.js', deps)
  return load('modules/inbound-tasks/inbound-tasks.query.js', {
    ...deps, '../../config/db': { pool }, '../../utils/logger': {}, '../../utils/warehouseScope': scope,
    './inbound-tasks.helpers': helpers || { fmtTask: row => ({ id: row.id, status: row.status }), fmtItem: row => row,
      fmtPurchasableItem: row => row, parseJson: value => value || null },
  })
}

// 仅在内存中构造历史快照。真实读取 SQL 一律只允许 SELECT，打印守卫由上一组覆盖。
function inboundPurchaseReader(t) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.function('regexp', (pattern, value) => Number(new RegExp(pattern).test(value)))
  db.exec(`
    CREATE TABLE inbound_tasks(id,task_no,warehouse_id,status,purchase_order_id,purchase_order_no,supplier_name,created_at,deleted_at);
    INSERT INTO inbound_tasks VALUES
      (11,'IT11',8,1,41,'PO-A','现场供应商',1,NULL),(12,'IT12',8,1,NULL,'2 单混合','同一供应商',2,NULL),
      (13,'IT13',8,1,42,'PO-B','本仓供应商',3,NULL),(14,'IT14',8,1,42,'PO-A','冲突快照',4,NULL),
      (15,'IT15',8,1,NULL,NULL,'手工供应商',5,NULL),(16,'IT16',8,5,NULL,'PO-OLD','历史供应商',6,NULL);
    CREATE TABLE purchase_orders(id,order_no,warehouse_id,supplier_id,deleted_at);
    INSERT INTO purchase_orders VALUES(41,'PO-A',9,1,NULL),(42,'PO-B',8,2,NULL),(43,'PO-OLD',8,2,1);
    CREATE TABLE purchase_order_items(id,order_id,product_id,unit_price,remark);
    INSERT INTO purchase_order_items VALUES(31,41,7,91.25,'外仓备注'),(32,42,7,8,'本仓备注'),(33,42,5,52,'其他商品');
    CREATE TABLE product_items(id,barcode);
    CREATE TABLE product_units(id,product_id,unit_name,conversion_rate,is_base,is_active,sort_order);
    INSERT INTO product_units VALUES(1,7,'箱',3,0,1,1);
    CREATE TABLE inbound_task_items(id,task_id,purchase_order_id,purchase_order_no,purchase_item_id,product_id,product_name,ordered_qty,received_qty,putaway_qty);
    INSERT INTO inbound_task_items VALUES
      (21,11,41,'PO-A',31,7,'本仓商品',6,1,0),
      (22,12,41,'PO-A',31,7,'本仓商品',3,0,0),(23,12,42,'PO-B',32,7,'本仓商品',6,4,2),
      (24,13,42,'PO-B',31,7,'本仓商品',1,0,0),(25,13,42,'PO-B',33,7,'本仓商品',1,0,0),
      (26,13,42,'PO-B',NULL,7,'历史商品',1,0,0),(27,15,NULL,NULL,NULL,7,'手工商品',1,0,0);
    CREATE TABLE inbound_task_events(id,task_id,event_type,title,description,payload_json,created_at);
    INSERT INTO inbound_task_events VALUES
      (1,13,'created','创建','创建收货单','{"purchaseOrderNo":"PO-A","warehouseName":"外仓"}',1),
      (2,13,'items_removed_by_purchase_cancel','移出','因采购单 PO-A 已取消，已从收货订单 IT13 中移出其未收货明细','{"purchaseOrderId":41,"purchaseOrderNo":"PO-A"}',2),
      (3,13,'cancelled_by_purchase','取消','因采购单 PO-A 已取消，收货订单 IT13 自动取消',NULL,3),
      (4,13,'received','收货','实收一箱','{"receivedQty":3}',4),
      (5,13,'created','创建','创建收货单','{"purchaseOrderNo":"PO-OLD","warehouseName":"本仓"}',5);
  `)
  const calls = []
  const pool = { async query(sql, params = []) {
    assert.match(sql, /^\s*SELECT\s/i)
    if (/FROM (inventory_containers|print_jobs)\b/.test(sql)) return [[]]
    calls.push(sql)
    let index = 0
    const stmt = sql.replace(/\?/g, () => [params[index++]].flat().map(() => '?').join(','))
    assert.equal(index, params.length)
    return [db.prepare(stmt).all(...params.flat())]
  } }
  const helpers = load('modules/inbound-tasks/inbound-tasks.helpers.js', {
    '../../utils/codeGenerator': {}, '../../engine/containerEngine': { CONTAINER_STATUS: statuses }, './inbound-purchase-source': {},
  })
  const reader = inboundPrintReader(pool, helpers)
  const ctrl = load('modules/inbound-tasks/inbound-tasks.controller.js', {
    './inbound-tasks.service': reader, '../../utils/response': { successResponse: (_res, data) => data },
    '../../utils/requestKey': {}, '../../utils/operator': {}, '../../middleware/auth': { hasPermission: req => req.user.canPrice },
  })
  const detail = (id, warehouseIds, pda, canPrice = true) => ctrl.detail({ params: { id }, user: { warehouseIds, canPrice }, pda }, null, e => { throw e })
  return { reader, detail, calls }
}

test('收货详情保留本仓业务快照，采购来源逐行核仓，PDA 取设备交集且无权不带价', async t => {
  const { detail } = inboundPurchaseReader(t)
  const source = i => [i.purchaseOrderId, i.purchaseOrderNo, i.purchaseItemId, i.unitPrice, i.remark]
  const hidden = [null,null,null,null,null]
  const task = await detail(11, [8])
  assert.deepEqual([task.taskNo,task.supplierName,task.purchaseOrderId,task.purchaseOrderNo], ['IT11','现场供应商',null,null])
  const [line] = task.items
  assert.deepEqual([line.id,line.productName,line.orderedQty,line.receivedQty,line.boxUnit,line.boxRate], [21,'本仓商品',6,1,'箱',3])
  assert.deepEqual(source(line), hidden)
  await assert.rejects(detail(11, [9]), e => e.statusCode === 403)
  const mixed = await detail(12, [8,9], { warehouseId: 8 })
  assert.deepEqual([mixed.purchaseOrderNo,mixed.orderedQty,mixed.receivedQty,mixed.putawayQty], ['2 单混合',9,4,2])
  assert.deepEqual(source(mixed.items.find(i => i.id === 22)), hidden)
  assert.deepEqual(source(mixed.items.find(i => i.id === 23)), [42,'PO-B',32,null,'本仓备注'])
  assert.equal((await detail(12,[8],null,false)).items.find(i => i.id === 23).unitPrice, null)
  for (const ids of [[8,9], null]) {
    assert.deepEqual(source((await detail(11,ids)).items[0]), [41,'PO-A',31,91.25,'外仓备注'])
    const dirty = await detail(13,ids)
    for (const id of [24,25]) assert.deepEqual(source(dirty.items.find(i => i.id === id)), hidden)
    assert.deepEqual(source(dirty.items.find(i => i.id === 26)), [42,'PO-B',null,null,null])
  }
  assert.equal((await detail(14,[8,9])).purchaseOrderNo, null)
  assert.equal((await detail(15,[8])).supplierName, '手工供应商')
  assert.equal((await detail(16,[8])).purchaseOrderNo, 'PO-OLD')
})

test('采购来源按整页批量核对，列表、关键词、供应商与计数使用相同范围，保留混单本仓行', async t => {
  const { reader, calls } = inboundPurchaseReader(t)
  async function list(options, ids = [8]) {
    calls.length = 0
    const result = await reader.findAll({ scopeWarehouseIds: ids, ...options })
    assert.ok(calls.filter(sql => /FROM purchase_orders/.test(sql) && !sql.includes('FROM inbound_tasks t')).length <= 1)
    return [result.pagination.total, Array.from(result.list, row => [row.id,row.purchaseOrderNo])]
  }
  assert.deepEqual(await list({}), [6,[[16,'PO-OLD'],[15,null],[14,null],[13,'PO-B'],[12,'2 单混合'],[11,null]]])
  assert.deepEqual(await list({ keyword: 'PO-A' }), [0,[]])
  assert.deepEqual(await list({ keyword: 'PO-A' }, [8,9]), [1,[[11,'PO-A']]])
  assert.deepEqual(await list({ keyword: '混合' }), [1,[[12,'2 单混合']]])
  assert.deepEqual(await list({ supplierId: 1 }), [0,[]])
  assert.deepEqual(await list({ supplierId: 2, pageSize: 1 }), [2,[[13,'PO-B']]])
  assert.deepEqual(await list({ keyword: 'IT11' }), [1,[[11,null]]])
  assert.deepEqual(await list({ keyword: 'PO-OLD' }), [1,[[16,'PO-OLD']]])
  assert.deepEqual(await list({ keyword: 'IT' }, []), [0,[]])
})

test('已移出的采购来源按事件历史核对，不借当前收货头透出原单和仓名', async t => {
  const { detail, calls } = inboundPurchaseReader(t)
  const { timeline } = await detail(13, [8])
  assert.equal(timeline.length, 5)
  assert.doesNotMatch(JSON.stringify(timeline), /PO-A|外仓/)
  assert.equal(timeline.find(e => e.id === 4).payload.receivedQty, 3)
  assert.equal(timeline.find(e => e.id === 5).payload.purchaseOrderNo, 'PO-OLD')
  assert.ok(calls.filter(sql => sql.includes('FROM purchase_orders')).length <= 1)
  const both = (await detail(13, [8,9])).timeline
  assert.equal(both.find(e => e.id === 1).payload.warehouseName, '外仓')
  assert.equal(both.find(e => e.id === 2).payload.purchaseOrderId, 41)
  assert.match(both.find(e => e.id === 2).description, /PO-A/)
})

test('待上架保留条码、收货号和数量，来源采购号按相同范围批量核实', async () => {
  let reads = 0
  const reader = inboundPrintReader({ async query(sql, args) {
    // 仅检查清单投影，不执行超时刷新，也不连接任何业务库。
    if (sql.startsWith('UPDATE inventory_containers c')) return [{ affectedRows: 0 }]
    assert.match(sql, /^SELECT /)
    if (sql.includes('FROM inventory_containers c')) {
      assert.match(sql, /c\.transfer_order_id IS NULL AND c\.warehouse_id = t\.warehouse_id/)
      return [[41,42].map((id, index) => ({
        id, barcode: 'BOX'+id, warehouse_id: 8, task_no: 'IT'+id, remaining_qty: 2,
        purchase_order_id: id, purchase_order_no: index ? 'PO-B' : 'PO-A',
      }))]
    }
    assert.match(sql, /FROM purchase_orders po/)
    reads++
    return [[{ id: 42, order_no: 'PO-B' }, ...(args.flat().includes(9) ? [{ id: 41, order_no: 'PO-A' }] : [])]]
  } })
  const own = await reader.listAllPendingPutawayContainers([8])
  assert.deepEqual(Array.from(own, r => [r.barcode,r.taskNo,r.qty,r.purchaseOrderNo]), [['BOX41','IT41',2,null],['BOX42','IT42',2,'PO-B']])
  assert.equal((await reader.listAllPendingPutawayContainers([8,9]))[0].purchaseOrderNo, 'PO-A')
  assert.equal(reads, 2)
})

test('收货时间线一次核对所有关联任务，整批含异仓、错箱、无效或已清理的任务不返回', async t => {
  const { pool, db } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
  const rows = [
    ['created'], ['received'], ['print_prepare_failed'],
    ['print_queued', { printJobIds: [40, 42] }],
    ['print_requeued', { jobIds: [40, 41], failedJobIds: [41] }],
    ['print_completed', { printJobId: 40 }],
    ['print_failed', { printJobId: 44 }],
    ['print_queued', { printJobIds: [40, 999] }],
    ['print_failed', { printJobId: 45 }],
    ['print_failed', { printJobId: '40x' }],
    ['print_requeued', { jobIds: [42], failedJobIds: [44] }],
    ['print_failed', { printJobId: 47 }],
    ['print_requeued', { jobIds: [40, null] }],
    ['print_queued', { printJobIds: '40' }],
    ['print_failed', null],
  ].map(([event_type, payload_json], i) => ({ id: i+1, event_type, payload_json }))
  let reads = 0
  const reader = inboundPrintReader({ async query(sql, args) {
    if (sql.includes('FROM inbound_task_events')) return [rows]
    if (/FROM print_jobs j/.test(sql) && /j\.id IN/.test(sql)) reads++
    return pool.query(sql, args)
  } })
  const events = async scope => {
    const before = reads
    const task = await reader.findById(11, scope)
    assert.equal(reads - before, scope === null ? 0 : 1)
    return Array.from(task.timeline, e => e.id)
  }
  assert.deepEqual(await events([8]), [1,2,3,4,6])
  assert.deepEqual(await events([8,9]), [1,2,3,4,5,6,7,11])
  assert.deepEqual(await events(null), rows.map(r => r.id))
  db.exec('UPDATE print_jobs SET printer_id=NULL WHERE id=41')
  assert.deepEqual(await events([8]), [1,2,3,4,5,6])
})

test('原收货仓按可见打印任务取最近状态和批次，改仓机器的名称编码和异常不回流', async t => {
  const { pool, db } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
  const reader = inboundPrintReader(pool)
  const detail = await reader.findById(11, [8])
  const { list } = await reader.findAll({ scopeWarehouseIds: [8] })
  for (const task of [detail, list[0]]) {
    assert.equal(task.printSummary.success, 1)
    assert.equal(task.printSummary.failed, 0)
    assert.equal(task.exceptionFlags.hasException, false)
  }
  assert.deepEqual(Array.from(detail.recentPrintJobs, r => r.id), [42,41,40])
  assert.equal(detail.recentPrintJobs[0].qty, null)
  assert.equal(detail.recentPrintJobs[0].printerName, '机-A')
  assert.doesNotMatch(JSON.stringify(detail), /机-B|CODE-B|ERR-/)
  assert.equal(detail.awaitingPrintJobIds.length, 0)
  for (const all of [null, [8,9]]) {
    const visible = await reader.findById(11, all)
    assert.equal(visible.printSummary.failed, 1)
    assert.equal(visible.exceptionFlags.hasException, true)
    assert.equal(visible.recentPrintJobs[0].qty, 7)
    assert.equal(visible.recentPrintJobs[0].errorMessage, 'ERR-OTHER')
    assert.ok(visible.printBatches.some(batch => batch.printerNames.includes('机-B')))
    assert.equal(visible.awaitingPrintJobIds.length, 0)
  }
  db.exec('UPDATE inventory_containers SET warehouse_id=8, transfer_order_id=7; UPDATE print_jobs SET status=4 WHERE id=42')
  assert.equal((await reader.findById(11, [8])).awaitingPrintJobIds.length, 0)
  db.exec('UPDATE inventory_containers SET transfer_order_id=NULL, remaining_qty=0')
  const returned = await reader.findById(11, [8])
  assert.deepEqual(Array.from(returned.awaitingPrintJobIds), [42])
  assert.equal(returned.recentPrintJobs[0].qty, 0)
  assert.doesNotMatch(JSON.stringify(returned), /机-B|CODE-B|ERR-/)
  db.exec('UPDATE inventory_containers SET deleted_at=1')
  const deleted = await reader.findById(11, [8])
  assert.equal(deleted.recentPrintJobs[0].qty, null)
  assert.equal(deleted.awaitingPrintJobIds.length, 0)
})

test('销退详情保留原质检数，隔离箱和返货出库清单分别核验当前仓及软删标记', async t => {
  const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
  db.exec(`
    CREATE TABLE sale_returns(id, warehouse_id, deleted_at, status, sale_order_id, ordinary_net_basis_order_id);
    INSERT INTO sale_returns VALUES(13,8,NULL,2,NULL,NULL);
    CREATE TABLE sale_ordinary_return_bases(order_id);
    CREATE TABLE sale_return_items(return_id);
    INSERT INTO return_tasks VALUES (15,13,'sale',9,NULL,'RT-B',5),(16,13,'sale',8,1,'REMOVED',5);
    CREATE TABLE return_task_items(task_id,rejected_qty);
    INSERT INTO return_task_items VALUES (12,10),(15,20);
    INSERT INTO warehouse_tasks(id,task_no,warehouse_id,task_type,return_id,status) VALUES
      (17,'W-A',8,'sale_return_out',13,2),(18,'W-B',9,'sale_return_out',13,2);
    ALTER TABLE inventory_containers ADD COLUMN locked_by_task_id;
    UPDATE inventory_containers SET status=6 WHERE id=2;
    INSERT INTO inventory_containers(id,warehouse_id,source_ref_type,source_ref_id,remaining_qty,status,deleted_at) VALUES
      (3,8,'sale_return',12,1,6,NULL),(4,8,'sale_return',12,2,6,1);
    INSERT INTO inventory_containers(id,warehouse_id,locked_by_task_id,remaining_qty,status,deleted_at) VALUES
      (5,8,17,2,1,NULL),(6,9,17,4,1,NULL),(7,8,17,9,1,1);
  `)
  const reader = load('modules/returns/returns-sale.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope, '../../engine/containerEngine': { CONTAINER_STATUS: { ...statuses, REJECTED: 6 } },
    '../sale/sale.commercial-returns': {}, '../sale/sale.commercial-store': {}, '../sale/sale.ordinary-return-money': {},
    '../../utils/statusTransition': {}, '../../utils/operationRequest': {}, './return-events.service': {}, './returns.helpers': {},
    '../../utils/unitConversion': {}, '../return-tasks/return-tasks.service': { RT_STATUS_NAME: {} },
    '../../constants/warehouseTaskStatus': { WT_STATUS_NAME: {} },
  })
  const a = await reader.findByIdSR(13, [8])
  assert.equal(a.task.taskNo, 'RT-A')
  assert.equal(a.task.rejectedQty, 10)
  assert.deepEqual(Array.from(a.task.rejectedContainers, c => c.id), [3])
  assert.equal(a.reverseTask.taskNo, 'W-A')
  assert.deepEqual(Array.from(a.reverseTask.containers, c => c.id), [5])
  const both = await reader.findByIdSR(13, [8,9])
  assert.equal(both.task.taskNo, 'RT-B')
  assert.equal(both.reverseTask.taskNo, 'W-B')
  db.exec('UPDATE return_tasks SET deleted_at=1 WHERE id=15; UPDATE warehouse_tasks SET deleted_at=1 WHERE id=18')
  const all = await reader.findByIdSR(13)
  assert.deepEqual(Array.from(all.task.rejectedContainers, c => c.id), [2,3])
  assert.deepEqual(Array.from(all.reverseTask.containers, c => c.id), [5,6])
})

test('采购退货详情先核仓再取最近任务，软删及错单关联不遮挡原仓历史', async t => {
  const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  db.exec(`
    CREATE TABLE purchase_return_items(return_id);
    INSERT INTO warehouse_tasks(id,task_no,warehouse_id,task_type,return_id,status,deleted_at) VALUES
      (51,'P-A',8,'purchase_return',36,2,NULL),(52,'P-B',9,'purchase_return',36,2,NULL),
      (53,'GONE',8,'purchase_return',36,2,1),(54,'WRONG',8,'sale_return_out',36,2,NULL);
  `)
  const reader = load('modules/returns/returns-purchase.service.js', {
    '../../config/db': { pool: { query: (sql, args) => sql.includes('FROM supplier_refund_orders') ? [[]] : pool.query(sql, args) } },
    '../../utils/warehouseScope': scope, '../../utils/unitConversion': {}, '../../utils/statusTransition': {},
    './return-events.service': {}, '../../utils/operationRequest': {}, './returns.helpers': {},
    '../refunds/supplier-refunds.pr-gate': {}, './returns.purchase-lock': {}, '../purchase/purchase.cash-money': {},
  })
  assert.equal((await reader.findByIdPR(36, [8])).task.taskNo, 'P-A')
  assert.equal((await reader.findByIdPR(36, null)).task.taskNo, 'P-B')
  db.exec('UPDATE warehouse_tasks SET deleted_at=1 WHERE id=51')
  assert.equal((await reader.findByIdPR(36, [8])).task, null)
})

function purchaseReader(pool, summaries = [], dependencies = {}) {
  const inbound = inboundPrintReader(pool)
  return load('modules/purchase/purchase.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope, '../../utils/statusTransition': {},
    '../../utils/inboundThresholds': { getInboundClosureThresholds: async () => ({}) },
    '../inbound-tasks/inbound-tasks.helpers': { fmtTask: row => ({ id: row.id, status: row.status }) },
    '../inbound-tasks/inbound-tasks.query': { ...inbound, async loadInboundTaskClosureSummary(...args) {
      summaries.push(args[3])
      return inbound.loadInboundTaskClosureSummary(...args)
    } },
    '../fulfillment/fulfillment.refresh': {}, '../../utils/codeGenerator': {}, '../../utils/operationRequest': {},
    '../inbound-tasks/inbound-tasks.settle': {}, '../../utils/unitConversion': { roundQty: n => Math.round(n * 100) / 100 },
    '../../utils/selfApprove': {}, '../../utils/priceReference': {}, './purchase.cash-money': {}, './purchase.close-receipt': {},
    ...dependencies,
  })
}

test('采购列表和详情按仓库汇总关联任务，有隐藏任务时不误开短装或新增收货入口', async t => {
  const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  const summaries = []
  const purchase = purchaseReader(pool, summaries)
  const detail = await purchase.findById(31, [8])
  const { list } = await purchase.findAll({ scopeWarehouseIds: [8] })
  for (const a of [detail, list[0]]) {
    assert.equal(a.totalReceivedQty, 4)
    assert.equal(a.totalAssignedQty, 4)
    assert.equal(a.totalPutawayQty, 4)
    assert.equal(a.canCloseRemaining, false)
    assert.equal(a.availableToCreateQty, 0)
  }
  assert.deepEqual(Array.from(detail.inboundTasks, task => task.id).sort(), [11,35])
  assert.deepEqual(Array.from(detail.purchaseReturns, r => r.id), [36])
  assert.equal(detail.items[0].receivedQty, 4)
  assert.deepEqual(summaries[0], [8])
  for (const all of [null, [8,9]]) {
    const visible = await purchase.findById(31, all)
    assert.equal(visible.totalReceivedQty, 7)
    assert.equal(visible.totalPutawayQty, 5)
    assert.equal(visible.availableToCreateQty, 8)
    assert.equal(visible.canCloseRemaining, false)
    assert.deepEqual(Array.from(visible.inboundTasks, task => task.id).sort(), [11,33,35])
    assert.deepEqual(Array.from(visible.purchaseReturns, r => r.id), [37,36])
  }
  db.exec('UPDATE inbound_tasks SET status=4,audit_status=1 WHERE id=33')
  for (const all of [null, [8,9]]) {
    const mismatched = await purchase.findById(31, all)
    const page = await purchase.findAll({ scopeWarehouseIds: all })
    for (const task of [mismatched, page.list[0]]) {
      assert.equal(task.totalReceivedQty, 7)
      assert.equal(task.canCloseRemaining, false, '即使有两仓权限也不能按错仓实收结案')
    }
  }
  db.exec('UPDATE inbound_tasks SET deleted_at=1 WHERE id=33')
  const same = await purchase.findById(31, [8])
  const sameList = await purchase.findAll({ scopeWarehouseIds: [8] })
  for (const task of [same, sameList.list[0]]) {
    assert.equal(task.totalReceivedQty, 4)
    assert.equal(task.availableToCreateQty, 11)
    assert.equal(task.canCloseRemaining, true)
  }
})

test('采购候选不暴露隐藏收货的占量，也不把隐藏占量重新分给本仓', async t => {
  const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  db.exec(`
    UPDATE purchase_orders SET supplier_id=2,order_no='PO-A';
    UPDATE inbound_tasks SET status=4,audit_status=1 WHERE id=33;
    ALTER TABLE purchase_order_items ADD COLUMN product_id;
    ALTER TABLE purchase_order_items ADD COLUMN product_code;
    ALTER TABLE purchase_order_items ADD COLUMN product_name;
    ALTER TABLE purchase_order_items ADD COLUMN article_number;
    ALTER TABLE purchase_order_items ADD COLUMN spec;
    ALTER TABLE purchase_order_items ADD COLUMN color;
    ALTER TABLE purchase_order_items ADD COLUMN unit;
    ALTER TABLE purchase_order_items ADD COLUMN unit_price;
    INSERT INTO purchase_order_items(id,order_id,quantity) VALUES(42,31,6);
    UPDATE purchase_order_items SET product_id=15,product_name='合成商品';
  `)
  const read = inboundPrintReader(pool)
  const exact = (scopeWarehouseIds, excludeTaskId) => read.loadPurchasableCandidates(pool,
    { supplierId: 2, scopeWarehouseIds, purchaseItemIds: [32,42], excludeTaskId, warehouseId: 8 })
  const keys = rows => Array.from(rows, x => [x.purchase_item_id, x.assigned_qty, x.received_qty, x.remaining_qty])
  for (const bounded of [false, true]) {
    const res = await read.findPurchasableItems({ supplierId: 2, scopeWarehouseIds: [8], bounded })
    if (bounded) assert.equal(res.pagination.total, 1)
    assert.deepEqual(keys(bounded ? res.list : res), [[42,0,0,6]])
  }
  assert.deepEqual(keys(await exact([8])), [[42,0,0,6]])
  assert.deepEqual(keys(await exact([8], 11)), [[42,0,0,6]])
  assert.deepEqual(keys(await exact([])), [])
  for (const both of [null,[8,9]]) {
    assert.deepEqual(keys(await exact(both)), [[32,7,7,8],[42,0,0,6]])
    assert.deepEqual(keys(await exact(both, 11)), [[32,3,3,12],[42,0,0,6]])
  }
  db.exec('UPDATE inbound_tasks SET status=5 WHERE id=33')
  assert.deepEqual(keys(await exact([8])), [[32,4,4,11],[42,0,0,6]])
  db.exec('UPDATE inbound_tasks SET status=4,deleted_at=1 WHERE id=33')
  assert.deepEqual(keys(await exact([8], 11)), [[32,0,0,15],[42,0,0,6]])
})

function purchaseBindingFixture(t) {
  const { db, pool } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  db.exec(`
    CREATE TABLE sale_orders(id, warehouse_id, status, order_no, deleted_at);
    CREATE TABLE sale_order_items(id, order_id, warehouse_id);
    CREATE TABLE sale_order_expected_bindings(id, purchase_order_id, sale_order_id, qty, warehouse_id, released_at);
    INSERT INTO sale_orders VALUES (51,8,1,'SO-OWN',NULL),(52,8,1,'SO-MIX',NULL),(53,9,1,'SO-OTHER',NULL);
    INSERT INTO sale_order_items VALUES (61,51,8),(62,52,8),(63,52,9),(64,53,8);
    INSERT INTO sale_order_expected_bindings VALUES
      (1,31,51,0.75,8,NULL),(2,31,51,1.25,8,NULL),(3,31,52,3,8,NULL),(4,31,53,5,8,NULL),(5,31,51,11,8,1);
  `)
  const locks = [], writes = []
  const head = { id: 31, warehouse_id: 8, status: 2, order_no: 'PO-OWN' }
  async function query(sql, params = []) {
    if (sql.startsWith('SET TRANSACTION')) return [[]]
    if (sql.includes('SELECT DISTINCT i.task_id')) return [[]]
    if (sql.includes('FROM inventory_warehouses') || sql.includes('FROM supply_suppliers')) return [[{ is_active: 1 }]]
    if (!sql.includes('sale_order_expected_bindings')) return pool.query(sql, params)
    let i = 0
    const select = sql.replace(/ FOR UPDATE OF b/, '').replace(/\?/g, () => {
      const p = params[i++]
      return Array.isArray(p) ? p.map(() => '?').join(',') : '?'
    })
    assert.equal(i, params.length)
    const rows = db.prepare(select).all(...params.flat())
    if (sql.includes('FOR UPDATE OF b')) locks.push(rows.map(r => r.sale_order_id))
    return [rows]
  }
  const conn = { query, async beginTransaction() {}, async rollback() {}, release() {} }
  const service = purchaseReader({ query, getConnection: async () => conn }, [], {
    '../../utils/statusTransition': { lockStatusRow: async () => head, compareAndSetStatus: async () => writes.push('status') },
    '../fulfillment/fulfillment.refresh': { captureDimensions: async () => [], commitFulfillment: async () => writes.push('commit') },
    '../../utils/operationRequest': { beginResourceOperationRequest: async () => ({ replay: false }) },
  })
  const { PERMISSIONS } = require('../backend/src/constants/permissions')
  const controller = load('modules/purchase/purchase.controller.js', {
    './purchase.service': service, './purchase.price-history': {}, '../../utils/response': { successResponse: (_res, data) => data },
    '../../middleware/auth': { hasPermission: (req, permission) => req.user.roleId === 1 || req.user.permissions.includes(permission) },
  })
  async function call(action, warehouseIds, salesView = false, roleId = 4) {
    head.status = ({ update: 1, reject: 5 })[action] || 2
    const user = { roleId, userId: 7, warehouseIds, permissions: salesView ? [PERMISSIONS.SALE_ORDER_VIEW] : [] }
    const req = { params: { id: 31 }, body: { warehouseId: 8, reason: '测试', canSale: !salesView, scopeWarehouseIds: null },
      user, query: { canSale: !salesView }, get() {} }
    return controller[action](req, null, e => { throw e })
  }
  return { call, db, locks, writes }
}

test('采购等待销售统计与看板同口径，按真实权限及销售头、行仓共同限制', async t => {
  const { call } = purchaseBindingFixture(t)
  for (const [ids, canSale, counts, role] of [
    [[8], false, [0,0]], [[8], true, [1,2]], [[8,9], true, [3,10]], [null, false, [0,0]], [null, false, [3,10], 1],
  ]) {
    const row = (await call('list', ids, canSale, role)).list[0]
    assert.deepEqual([row.waitingSaleCount, row.waitingSaleQty], counts)
  }
})

test('五条采购变更始终核全量绑定，拒绝消息及数据只携带允许查看的销售单', async t => {
  const { call, db, locks, writes } = purchaseBindingFixture(t)
  for (const action of ['cancel','withdrawConfirm','close','reject','update']) {
    for (const [ids, canSale, visible] of [[[8], false, []], [[8], true, [51]], [[8,9], true, [51,52,53]]]) {
      await assert.rejects(call(action, ids, canSale), error => {
        assert.equal(error.code, 'BINDING_SALE_DEPENDENCY')
        assert.equal(error.statusCode, 409)
        assert.deepEqual(Array.from(error.data.saleOrders, row => row.saleOrderId), visible)
        if (visible.length) assert.equal(error.data.saleOrders[0].boundQty, 2)
        for (const [id, label] of [[51,'SO-OWN'],[52,'SO-MIX'],[53,'SO-OTHER']]) {
          assert.equal(error.message.includes(label), visible.includes(id))
        }
        return true
      })
      assert.deepEqual(locks.pop(), [51,51,52,53])
    }
  }
  db.exec('UPDATE sale_order_expected_bindings SET released_at=1 WHERE sale_order_id=51')
  await assert.rejects(call('cancel', [8], true), error => error.code === 'BINDING_SALE_DEPENDENCY'
    && error.data.saleOrders.length === 0 && !error.message.includes('SO-'))
  assert.deepEqual(locks.pop(), [52,53])
  assert.deepEqual(writes, [])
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
