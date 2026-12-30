// H3: real original wrappers + statusTransition/domain. No DB/env/app imports.
// SQL fixtures project only declared columns; unknown requires/SQL are setup errors.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const base = path.resolve(__dirname, '../backend/src')
const AppError = require('../backend/src/utils/AppError')
const saleEditBaseline = require('../backend/src/modules/sale/sale.edit-baseline')
const saleReleaseBatches = require('../backend/src/modules/sale/sale.release-batches')
const ordinaryMoney = require('../backend/src/modules/sale/sale.ordinary-return-money')
const sqlIdentifier = require('../backend/src/utils/sqlIdentifier')
const { z } = require('../backend/node_modules/zod')
function load(file, deps) {
  const module = { exports: {} }, filename = path.join(base, file)
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => {
    if (!Object.hasOwn(deps, name)) throw Error(`Unstubbed require ${file}: ${name}`)
    return deps[name]?.lazy ? deps[name]() : deps[name]
  } }, { filename })
  return module.exports
}
const lazy = fn => Object.assign(fn, { lazy: true })
const qty = load('utils/qtyPrecision.js', { './AppError': AppError })
const scope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
// 真实审计实现使用下方同事务 SQL 夹具，不绕过新增指纹或记录写入。
const auditRequests = load('utils/operationRequest.js', { './runtimeLifecycle': { lifecycle: require('../backend/src/utils/runtimeLifecycle').createRuntimeLifecycle() }, 'node:crypto': require('node:crypto'), '../config/db': {}, './AppError': AppError })
const changeAudit = load('modules/document-activity/document-change-audit.js', { 'node:crypto': require('node:crypto'), '../../utils/AppError': AppError, '../../utils/operationRequest': auditRequests })
const units = load('utils/unitConversion.js', { './AppError': AppError, './qtyPrecision': qty })
const transition = load('utils/statusTransition.js', { './AppError': AppError, './sqlIdentifier': sqlIdentifier })
const docRules = load('constants/documentStatusRules.js', { '../utils/AppError': AppError })
const wtRules = load('constants/warehouseTaskStatus.js', { '../utils/AppError': AppError })
const rules = load('modules/disposal/disposal.handling.rules.js', { 'node:crypto': require('node:crypto'), '../../utils/AppError': AppError, '../../utils/qtyPrecision': qty })
const guards = lazy(() => load('modules/disposal/disposal.handling.target-guards.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, '../../utils/qtyPrecision': qty, './disposal.handling.rules': rules }))
const handlingContracts = lazy(() => load('modules/disposal/disposal.handling.contracts.js', { zod: { z }, '../../utils/AppError': AppError, './disposal.handling.rules': rules }))
const saleContracts = load('modules/sale/sale.contracts.js', { '../../utils/creditAmounts': require('../backend/src/utils/creditAmounts'), '../../utils/cashMoney': require('../backend/src/utils/cashMoney'), zod: { z }, '../../utils/AppError': AppError, '../../utils/qtyPrecision': qty, '../disposal/disposal.handling.contracts': handlingContracts })
const actor = { userId: 9, realName: 'offline' }
function project(sql, row) {
  const columns = sql.match(/^SELECT (.*?) FROM /)?.[1]
  assert.ok(columns, `Projection: ${sql}`)
  if (columns === '*') return structuredClone(row)
  return Object.fromEntries(columns.split(',').map(col => {
    const name = col.trim().replace(/^[a-z]+\./, '')
    assert.match(name, /^[a-z_]+$/i, `Not a plain projection: ${name}`)
    return [name, row[name]]
  }))
}
function fixture(options = {}) {
  const sqls = [], calls = [], moves = [], events = [], tasksCreated = []
  let state = {
    head: { id: 81, order_no: 'S81', customer_id: 4, customer_name: '客4', warehouse_id: 8, warehouse_name: '仓8', status: options.status || 1, commercial_model: null, commercial_revision: null, total_amount: 20, discount_amount: 0, disposal_handling_link_id: options.unlinked ? null : 31, task_id: options.taskId || null, task_no: 'WT21', deleted_at: null },
    item: { id: 501, order_id: 81, product_id: 3, product_code: 'P3', product_name: '商品3', warehouse_id: 8, warehouse_name: '仓8', unit: '个', quantity: 10, reserved_qty: options.reserved || 0, dispatched_qty: options.dispatched || 0, shipped_qty: options.shipped || 0, unit_price: 2, amount: 20 },
    link: { id: 31, source_id: 7, target_type: options.scrap ? 'inventory_disposal' : 'sale_order', target_id: 81, target_line_id: 501, product_id: 3, warehouse_id: 8, unit: '个', allocated_quantity: 10, released_quantity: 0, final_executed_quantity: null, state: 'ACTIVE' },
    task: { id: 21, task_no: 'WT21', task_type: 'sale_out', sale_order_id: 81, return_id: null, warehouse_id: 8, status: 6, cancel_requested_at: null, adjustment_requested_at: null, deleted_at: null },
    taskItem: { id: 601, task_id: 21, product_id: 3, product_name: '商品3', unit: '个', required_qty: 2, picked_qty: 2 },
    extraItems: options.hiddenExtra ? [{ id: 502, order_id: 81, product_id: 4, product_name: '额外商品', warehouse_id: 8, unit: '个', quantity: 1, reserved_qty: options.hiddenExtra === 'unreserved' ? 0 : 1, dispatched_qty: options.hiddenExtra === 'unreserved' ? 0 : 1 }] : [],
    durableEvents: [], changeEvents: [], requestFingerprint: options.saved ?? null, genericDone: false,
    receivable: { id: 91, total_amount: (options.shipped || 0) * 2, paid_amount: 0, balance: (options.shipped || 0) * 2 },
  }
  let backup
  // This synthetic order has an immutable, exact cents basis frozen before its
  // first shipment. Exercise the real money guard rather than stubbing it out.
  state.head.cash_policy = ordinaryMoney.CASH_POLICY
  const basis = ordinaryMoney.deriveBasis(state.head, [state.item], 'first_real_ship')
  state.moneyBasis = { order_id: 81, gross_basis: basis.gross_basis, discount_basis: basis.discount_basis,
    net_basis: basis.net_basis, source_snapshot: JSON.stringify(basis.snapshot), basis_origin: 'first_real_ship' }
  const conn = {
    beginTransaction: async () => { calls.push('begin'); backup = structuredClone(state); if (options.onBegin) options.onBegin(state) },
    commit: async () => { calls.push('commit'); backup = null },
    rollback: async () => { calls.push('rollback'); if (backup) state = backup; backup = null },
    release: () => calls.push('release'),
    query: async (raw, args = []) => {
      const sql = raw.replace(/\s+/g, ' ').trim(); sqls.push(sql)
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') { calls.push('cancel-read-committed'); return [[]] }
      if (sql.endsWith('AS has_open_work')) {
        assert.deepEqual(Array.from(args), [81, 81, 81, Number(state.head.status === 1), 81])
        assert.ok(sql.includes('FROM stock_reservations') && sql.includes('FROM sale_order_expected_bindings') && sql.includes('FROM warehouse_tasks'))
        return [[{ has_open_work: 0 }]]
      }
      if (sql.includes('disposal_handling_sources')) throw Error('H3 must not query/lock source')
      if (sql.startsWith('SELECT id,request_fingerprint FROM operation_requests WHERE request_key=')) return [[]]
      if (sql === 'SELECT id,request_fingerprint FROM operation_requests WHERE id=? FOR SHARE') { assert.equal(Number(args[0]), 1); return [[{ id: 1, request_fingerprint: state.requestFingerprint }]] }
      if (sql === 'UPDATE operation_requests SET request_fingerprint=? WHERE id=?') { assert.equal(Number(args[1]), 1); assert.match(args[0], /^[a-f0-9]{16}$/); state.requestFingerprint = args[0]; return [{ affectedRows: 1 }] }
      if (sql === 'SELECT payload_json FROM document_operation_events WHERE business_event_key=?') { assert.equal(args[0], 'request.1'); return [[]] }
      if (sql.startsWith('INSERT INTO document_operation_events')) { assert.equal(args[0], 'sale'); assert.equal(Number(args[1]), 81); state.changeEvents.push(JSON.parse(args[7])); return [{ insertId: state.changeEvents.length }] }
      if (/^SELECT \* FROM sale_ordinary_return_bases WHERE order_id=\?(?: FOR SHARE| FOR UPDATE)?$/.test(sql)) { assert.equal(Number(args[0]), 81); return [[structuredClone(state.moneyBasis)]] }
      if (sql.startsWith('SELECT sr.id,sr.sale_order_id,sr.ordinary_net_basis_order_id,sri.id AS return_item_id,r.id AS receipt_id FROM sale_returns sr ')) { assert.equal(Number(args[0]), 81); assert.ok(sql.endsWith('FOR SHARE')); return [[]] }
      if (sql === 'SELECT id,order_id,return_item_id,return_task_item_id,qualified_qty,gross_amount,financial_amount,cash_execution_basis FROM sale_ordinary_return_receipts WHERE order_id=? ORDER BY id FOR SHARE') { assert.equal(Number(args[0]), 81); return [[]] }
      if (sql === 'SELECT * FROM disposal_handling_links WHERE id=? FOR SHARE') { assert.deepEqual(Array.from(args), [31]); calls.push('link'); return [state.link ? [project(sql, state.link)] : []] }
      if (/^SELECT .* FROM sale_orders WHERE id\s*=\s*\?.*(FOR UPDATE)?$/.test(sql) || /^SELECT .* FROM inventory_disposal_orders WHERE id\s*=\s*\?/.test(sql)) {
        assert.ok([80, 81].includes(Number(args[0]))); if (sql.endsWith('FOR UPDATE')) calls.push('head-X'); return [[project(sql, Number(args[0]) === 81 ? state.head : { ...state.head, id: 80, disposal_handling_link_id: null })]]
      }
      if (sql.includes('FROM sale_orders so')) { assert.equal(Number(args[0]), 81); if (sql.includes('AS orderTotal')) return [[{ orderTotal: state.head.total_amount, discount: 0 }]]; if (sql.includes('LEFT JOIN sale_customers')) return [[{ commercial_model: null, order_no: 'S81', customer_name: '客4', created_at: '2026-10-05', settlement_type: 2, terms: 30 }]] }
      if (/^SELECT .* FROM warehouse_tasks WHERE id\s*=\s*\?/.test(sql)) { assert.equal(Number(args[0]), 21); if (sql.endsWith('FOR UPDATE')) calls.push('task-X'); return [[project(sql, state.task)]] }
      if (sql.startsWith('SELECT wt.id FROM warehouse_tasks wt WHERE wt.sale_order_id=? AND (')) {
        assert.equal(Number(args[0]), 81); assert.ok(sql.includes('c.locked_by_task_id=wt.id')); assert.ok(sql.includes('p.warehouse_task_id=wt.id AND p.status=2'));
        assert.ok(!/FOR SHARE|FOR UPDATE|deleted_at/.test(sql));
        return [options.pendingReturn || options.unclosed || options.lockedContainer || options.returnedBox ? [{ id: 21 }] : []]
      }
      if (/^SELECT .* FROM warehouse_tasks WHERE sale_order_id\s*=\s*\?/.test(sql)) {
        assert.equal(Number(args[0]), 81)
        if (sql.includes('cancel_requested_at')) return [options.pendingReturn ? [{ id: 21 }] : []]
        if (sql.includes('ORDER BY id FOR UPDATE')) return [[{ id: 21 }]]
        return [[{ id: 21, status: options.shippedTask ? 7 : 8, warehouse_id: 8 }]]
      }
      if (/^SELECT .* FROM warehouse_task_items WHERE task_id\s*=\s*\?/.test(sql)) { assert.equal(Number(args[0]), 21); return [state.taskItem ? (options.duplicateTaskItem ? [state.taskItem, { ...state.taskItem, id: 602 }] : [state.taskItem]).map(row => project(sql, row)) : []] }
      if (sql.includes('FROM stock_reservations') && sql.includes('AS active_qty')) {
        assert.equal(Number(args[0]), 81)
        assert.match(sql, /ref_type='sale_order' AND ref_id=\? AND status=1/)
        return [[state.item, ...state.extraItems].filter(Boolean).map(r => {
          const held = Number(r.reserved_qty) - Number(r.shipped_qty ?? 0)
          return { product_id: r.product_id, warehouse_id: r.warehouse_id, active_qty: held, minimum_qty: held }
        }).filter(r => r.active_qty > 0)]
      }
      if (sql.startsWith('SELECT ') && sql.includes('FROM sale_order_items')) {
        if (sql.includes('WHERE id IN (?)')) assert.deepEqual(Array.from(args[0]), [501])
        else assert.equal(Number(args[0]), 81)
        if (sql.includes('AS whCount')) return [[{ whCount: 1, shippedAny: 0 }]]
        if (sql.includes('AS incomplete')) return [[{ incomplete: 0 }]]
        if (sql.includes('AS unfilled')) return [[{ unfilled: state.item && state.item.reserved_qty < state.item.quantity ? 1 : 0 }]]
        if (sql.includes('AS remaining')) return [[{ remaining: sql.includes('COUNT') ? 0 : state.item?.reserved_qty || 0 }]]
        if (sql.includes('AS total')) return [[{ total: state.item?.amount || 0 }]]
        if (sql.includes('AS amount')) return [[{ amount: (state.item?.shipped_qty || 0) * (state.item?.unit_price || 0) }]]
        if (sql.includes('AS cost_snapshot')) return [[{ cost_snapshot: state.item?.cost_snapshot ?? null }]]
        let rows = [...(state.item ? (options.duplicateItem ? [state.item, { ...state.item, id: 502 }] : [state.item]) : []), ...state.extraItems]
        if (sql.includes('dispatched_qty < LEAST(reserved_qty, quantity)')) rows = rows.filter(row => Number(row.dispatched_qty) < Math.min(Number(row.quantity), Number(row.reserved_qty)))
        return [rows.map(row => project(sql, row))]
      }
      if (sql.includes('FROM inventory_disposal_items')) { assert.equal(Number(args[0]), 81); return [[{ id: 501, dispose_type: 3, product_id: 3, unit: '个', quantity: 10 }]] }
      if (sql.includes('FROM sale_customers')) { assert.equal(Number(args[0]), 4); if (sql.endsWith('FOR UPDATE')) calls.push('customer-X'); return [[{ id: 4, name: '客4', is_active: 1, credit_limit: null }]] }
      if (sql.includes('FROM inventory_warehouses')) return [Array.from(args[0]).map(id => ({ id, name: `仓${id}`, is_active: 1 }))]
      if (sql.includes('FROM product_items')) return [[{ id: 3, name: '商品3', code: 'P3', unit: '个', unit_value: 2, cost_price: 0, is_active: 1, allow_decimal_qty: 1 }]]
      if (sql.includes('FROM product_units')) return [[]]
      if (sql.includes('FROM sale_returns sr')) return [[{ returnedAmount: 0 }]]
      if (sql.includes('FROM payment_adjustments')) {
        assert.ok(calls.includes('AR-membership'))
        assert.deepEqual(Array.from(args), [state.receivable.id])
        assert.match(sql, /payment_record_id=\? ORDER BY id FOR SHARE/)
        return [options.adjustments || []]
      }
      if (sql === 'SELECT id,party_id,total_amount,paid_amount,balance FROM payment_records WHERE type=2 AND order_id=? FOR UPDATE') { assert.equal(Number(args[0]), 81); return [[structuredClone(state.receivable)]] }
      if (sql.startsWith('INSERT INTO payment_records')) { assert.equal(Number(args[0]), 81); calls.push('AR'); state.receivable.total_amount = Number(args[3]); state.receivable.balance = Number(args[4]); return [{}] }
      if (sql.startsWith('INSERT INTO sale_order_events')) { state.durableEvents.push({ kind: args[1] }); return [{}] }
      if (sql === 'DELETE FROM sale_order_items WHERE order_id=?') { assert.equal(Number(args[0]), 81); calls.push('rebuild'); state.item = null; return [{}] }
      if (sql.startsWith('INSERT INTO sale_order_items')) { calls.push('rebuild'); state.item = { id: 502, order_id: 81, product_id: 3, warehouse_id: 8, unit: '个', quantity: 10, unit_price: 2, amount: 20, reserved_qty: 0 }; return [{}] }
      if (sql.startsWith('DELETE FROM inventory_disposal_items')) { calls.push('rebuild'); return [{}] }
      if (sql.startsWith('INSERT INTO inventory_disposal_items')) { calls.push('rebuild'); return [{}] }
      if (sql.startsWith('UPDATE inventory_disposal_orders SET remark')) return [{ affectedRows: 1 }]
      if (/^UPDATE (sale_orders|warehouse_tasks) SET status = \?/.test(sql)) { const head = sql.startsWith('UPDATE sale_orders') ? state.head : state.task; const fromCount = (sql.match(/IN \((.*?)\)/)?.[1].match(/\?/g) || []).length; const idPos = args.length - fromCount - 1; assert.equal(Number(args[idPos]), head.id); if (!Array.from(args.slice(idPos + 1)).map(Number).includes(Number(head.status))) return [{ affectedRows: 0 }]; head.status = Number(args[0]); return [{ affectedRows: 1 }] }
      if (sql === 'UPDATE sale_orders SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL') { assert.equal(Number(args[0]), 81); if (options.missedDelete) return [{ affectedRows: 0 }]; state.head.deleted_at = 'offline'; return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items SET warehouse_id')) { assert.equal(Number(args[3]), 81); assert.equal(Number(args[2]), 501); state.item.warehouse_id = args[0]; return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items SET reserved_qty = reserved_qty +')) { state.item.reserved_qty += Number(args[0]); return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items SET reserved_qty = reserved_qty -')) { state.item.reserved_qty -= Number(args[0]); return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items SET quantity =')) { assert.equal(Number(args.at(-1)), 501); state.item.quantity = Number(args[0]); state.item.amount = Number(args[args.length >= 6 ? 2 : 1]); return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_orders SET total_amount =')) { state.head.total_amount = Number(args[0]); return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items SET reserved_qty = 0')) { state.item.reserved_qty = 0; return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items soi JOIN product_items')) return [{ affectedRows: 1 }]
      if (sql.startsWith('UPDATE sale_order_items soi JOIN sale_orders')) return [{ affectedRows: 1 }]
      if (sql.startsWith('UPDATE warehouse_task_items wti JOIN product_items')) return [{ affectedRows: 1 }]
      if (sql.startsWith('SELECT COALESCE(SUM(') && sql.includes('FROM warehouse_task_items wti')) return [[{ qty: 0, val: 0 }]]
      if (sql.startsWith('SELECT id FROM sale_credit_overrides')) return [[]]
      if (sql.includes('FROM reconciliation_statement_items')) {
        if (sql.includes('FOR SHARE')) {
          assert.match(sql, /record_id = \? ORDER BY statement_id, id FOR SHARE$/)
          assert.deepEqual(Array.from(args), [state.receivable.id])
          calls.push('AR-membership')
          return options.membershipChanged ? [[{ statement_id: 76 }]] : [[]]
        }
        return [[]]
      }
      if (sql.startsWith('SELECT wti.product_id, wt.warehouse_id')) return [[]]
      if (sql.startsWith('UPDATE sale_order_items soi SET soi.cost_snapshot')) return [{ affectedRows: 1 }]
      if (sql.startsWith('UPDATE sale_order_items SET dispatched_qty = dispatched_qty +')) { state.item.dispatched_qty += Number(args[0]); return [{ affectedRows: 1 }] }
      if (sql.startsWith('UPDATE sale_order_items soi SET reserved_qty =')) return [{ affectedRows: 1 }]
      if (sql.startsWith('UPDATE sale_orders SET customer_id=') || sql.startsWith('UPDATE sale_orders SET total_amount=?')) return [{ affectedRows: 1 }]
      throw Error(`Unstubbed SQL: ${sql}`)
    },
  }
  const operation = {
    beginOperationRequest: async c => {
      assert.equal(c, conn)
      calls.push('request')
      if (options.boundReplay) return { enabled: true, id: 1, replay: true, responseData: options.original }
      return options.replay ? { replay: true, responseData: { taskId: 21, status: 7, original: true } } : { enabled: true, id: 1 }
    },
    completeOperationRequest: async c => {
      assert.equal(c, conn)
      if (options.receiptFail) throw new AppError('receipt failed', 409, 'FIXTURE_RECEIPT_FAIL')
      state.genericDone = true
    },
  }
  operation.creationFingerprint = auditRequests.creationFingerprint
  operation.beginCreationOperationRequest = operation.beginOperationRequest; operation.beginResourceOperationRequest = operation.beginOperationRequest
  const common = { '../../utils/cashMoney': require('../backend/src/utils/cashMoney'), '../../utils/lockOrder': require('../backend/src/utils/lockOrder'), './sale.shipping-quantity': require('../backend/src/modules/sale/sale.shipping-quantity'), '../../config/db': { pool: { getConnection: async () => conn, query: (...args) => conn.query(...args) } }, '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, '../../utils/qtyPrecision': qty, '../../utils/statusTransition': transition, '../../constants/documentStatusRules': docRules, '../../constants/warehouseTaskStatus': wtRules, '../../utils/unitConversion': units, '../../utils/operationRequest': operation, '../../utils/pagination': {}, '../../utils/codeGenerator': {}, '../disposal/disposal.handling.target-guards': guards, './disposal.handling.target-guards': guards }
  common['./sale.ordinary-return-money'] = ordinaryMoney
  common['./sale.frozen-amounts'] = require('../backend/src/modules/sale/sale.frozen-amounts')
  common['../sale/sale.ordinary-return-money'] = ordinaryMoney
  const fulfillment = { captureDimensions: async () => { calls.push('dimensions'); return [] }, commitFulfillment: async c => { assert.equal(c, conn); calls.push('fulfillment'); await c.commit() } }
  const taskSvc = { createForSaleOrder: async data => { assert.equal(data.conn, conn); tasksCreated.push(data); return { taskId: 21, taskNo: 'WT21' } }, cancel: async (_id, data) => { assert.equal(data.conn, conn) } }
  const saleDeps = { ...common, '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'), '../../utils/creditAmounts': require('../backend/src/utils/creditAmounts'), '../../engine/inventoryEngine': { assertOutboundPhysicalAvailable: async () => {} }, './sale.commercial-dispatch': {}, './sale.edit-baseline': saleEditBaseline, './sale.release-batches': saleReleaseBatches, './sale.commercial-store': { assertModel() {}, assertRequestKey() {}, assertRevision() {} }, './sale.commercial-resolver': {}, './sale.commercial-money': {}, './sale.commercial-financial': require('../backend/src/modules/sale/sale.commercial-financial'), '../fulfillment/fulfillment.refresh': fulfillment, '../logistics/shipping-products': {}, '../fulfillment/fulfillment.sale-items': { snapshotItemCommitments: async () => [], restoreItemCommitments: async () => {} }, './sale.presentation': {}, './sale.items': load('modules/sale/sale.items.js', {}), '../../engine/reservationEngine': { reserve: async (c, data) => { assert.equal(c, conn); calls.push('reserve'); assert.equal(data.warehouseId, state.item.warehouse_id) }, releaseByRef: async c => { assert.equal(c, conn); calls.push('release-stock') }, partialReleaseByProduct: async c => { assert.equal(c, conn); calls.push('release-stock') } }, '../../engine/containerEngine': { getStockProjection: async () => ({ available: 99 }) }, '../../utils/expectedStock': { lockExpectedPurchaseOrders: async () => {} }, '../inventory/inventory.service': {}, '../../utils/creditExposure': {}, '../credit-overrides/credit-overrides.service': {}, '../../constants/saleOrderStatus': { SALE_STATUS: { DRAFT: 1, RESERVED: 2, PICKING: 3, PARTIAL_RESERVED: 6 } }, '../../constants/settlementType': { SETTLEMENT_TYPE: {}, normalizeSettlementType: value => value, buildDueDateSql: () => ({ expr: 'NULL', params: [] }) }, '../../utils/backendTime': require('../backend/src/utils/backendTime'), '../warehouse-tasks/warehouse-tasks.adjust': {}, '../warehouse-tasks/warehouse-task-events.service': {}, './sale.contracts': saleContracts, '../warehouse-tasks/warehouse-tasks.service': taskSvc }
  saleDeps['../warehouse-tasks/warehouse-tasks.sorting-bin'] = {
    autoAssignAfterCommit(warehouses, reason) {
      assert.deepEqual(calls.slice(-2), ['commit', 'release'])
      assert.deepEqual(Array.from(warehouses), [8])
      assert.ok(['auto_after_sale_dispatch', 'auto_after_sale_cancel'].includes(reason))
      calls.push(reason)
    },
  }
  saleDeps['./sale.reservation-ledger'] = require('../backend/src/modules/sale/sale.reservation-ledger')
  saleDeps['./sale.adjustment-bindings'] = require('../backend/src/modules/sale/sale.adjustment-bindings')
  saleDeps['./sale.events'] = load('modules/sale/sale.events.js', {})
  saleDeps['./sale.format'] = require('../backend/src/modules/sale/sale.format')
  saleDeps['./sale.picking-sync'] = require('../backend/src/modules/sale/sale.picking-sync')
  saleDeps['../payments/reconciliation-statements.service'] = load('modules/payments/reconciliation-statements.service.js', {
    './payment-query': require('../backend/src/modules/payments/payment-query'),
    ...common,
    '../../utils/decimalMoney': require('../backend/src/utils/decimalMoney'),
    '../../utils/codeGenerator': {},
    '../../utils/pagination': {},
    '../../utils/exportRows': {},
    '../../constants/settlementType': require('../backend/src/constants/settlementType'),
  })
  saleDeps['../payments/record-adjustments'] = require('../backend/src/modules/payments/record-adjustments')
  const saleShipment = load('modules/sale/sale.shipment-command.js', saleDeps)
  saleDeps['./sale.shipment-command'] = saleShipment
  saleDeps['../warehouse-tasks/warehouse-tasks.sale-dispatch-command'] = taskSvc
  saleDeps['../document-activity/document-change-audit'] = changeAudit
  saleDeps['./sale.credit'] = { assertCreditWithinLimit: async () => null }
  saleDeps['./sale.adjust-command'] = load('modules/sale/sale.adjust-command.js', saleDeps)
  const sale = load('modules/sale/sale.service.js', saleDeps)
  const disposal = load('modules/disposal/disposal.service.js', { '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'), '../warehouse-tasks/outbound-deduction': {}, './disposal.valuation': require('../backend/src/modules/disposal/disposal.valuation'), '../warehouse-tasks/outbound-scan-intent': require('../backend/src/modules/warehouse-tasks/outbound-scan-intent'), ...common, '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {}, '../../utils/selfApprove': {}, '../../utils/costBasis': require('../backend/src/utils/costBasis'), '../fulfillment/fulfillment.refresh': { notifyFulfillment: () => {} }, './disposal.receipt': {} })
  const taskHelpers = { assertTaskScope: (task, data) => { scope.assertInScope(data.scopeWarehouseIds, task.warehouse_id); if (data.pdaWarehouseId != null && Number(data.pdaWarehouseId) !== Number(task.warehouse_id)) throw new AppError('device scope', 403) }, logSideEffectFailure: () => {}, ...Object.fromEntries(['assertTaskPickScanClosure','assertSaleReturnReverseClosure','assertTaskCheckScanClosure','assertTaskPackagingClosure','assertTaskPackagePrintClosure'].map(name => [name, async c => {
    assert.equal(c, conn)
    calls.push(name)
    if (name === 'assertTaskPickScanClosure') return [{ cid: 91, item_id: state.taskItem.id,
      product_id: state.taskItem.product_id, qty: state.taskItem.picked_qty, barcode: 'I91' }]
  }])) }
  const wt = load('modules/warehouse-tasks/warehouse-tasks.ship.js', { ...common,
    './warehouse-tasks.shipment-picks': require('../backend/src/modules/warehouse-tasks/warehouse-tasks.shipment-picks'), '../sale/sale.credit': { assertCreditWithinLimit: async () => null }, '../logistics/logistics.direct-closure': { assertTaskDirectWaybillClosure: async () => ({ ready: true }) }, './strategies/ship-strategies': require('../backend/src/modules/warehouse-tasks/strategies/ship-strategies'), '../fulfillment/fulfillment.refresh': fulfillment, '../../engine/inventoryEngine': { MOVE_TYPE: { TASK_OUT: 8 }, moveStock: async (c, data) => { assert.equal(c, conn); moves.push(structuredClone(data)); return { unitCost: 1 } } }, '../../engine/containerEngine': { unlockContainersByTask: async c => assert.equal(c, conn) }, '../../utils/creditExposure': {}, '../credit-overrides/credit-overrides.service': { hasApprovedOverride: async () => { throw Error('unlimited synthetic customer must not request credit approval') } }, './warehouse-task-events.service': { WT_EVENT: { SHIPPED: 'shipped' }, record: async (c, event) => { assert.equal(c, conn); events.push(event); state.durableEvents.push(event) } }, '../sale/sale.contracts': saleContracts, './warehouse-tasks.helpers': taskHelpers, './warehouse-tasks.query': {}, '../returns/returns.purchase-lock': {}, '../sale/sale.shipment-command': { ...saleShipment, recordShippedWarehouseTask: async c => { assert.equal(c, conn); calls.push('sync-AR') } } })
  const data = { customerId: 4, warehouseId: 8, scopeWarehouseIds: [8, 9], operator: actor, requestKey: 'original', items: [{ productId: 3, unit: '个', quantity: 10, unitPrice: 2 }] }
  const context = { saleOrderId: 81, warehouseId: 8, totalAmount: 20, items: [{ productId: 3, productName: '商品3', quantity: 9, unitPrice: 99 }] }
  return { sale, disposal, wt, data, context, conn, sqls, calls, moves, events, tasksCreated, get state() { return state } }
}
const guarded = error => error instanceof AppError && error.statusCode === 409 && /^DISPOSAL_HANDLING_/.test(error.code)
for (const action of ['update', 'reserved-adjust', 'execution-adjust', 'scrap-update']) {
  test(`linked ${action} refuses line replacement even with unchanged quantity`, async () => {
    const f = fixture({ status: action === 'update' || action === 'scrap-update' ? 1 : 2, scrap: action === 'scrap-update', taskId: action === 'execution-adjust' ? 21 : null })
    const run = action === 'update' ? () => f.sale.update(81, f.data) : action === 'scrap-update' ? () => f.disposal.update(81, { ...f.data, items: [{ ...f.data.items[0], disposeType: 3 }] }, [8]) : () => f.sale.requestAdjustment(81, f.data)
    await assert.rejects(run(), error => error.code === 'DISPOSAL_HANDLING_TARGET_EDIT_FORBIDDEN' && error.statusCode === 409); assert.equal(f.calls.includes('rebuild'), false); assert.equal(f.calls.includes('commit'), false)
  })
}
test('original successful edit ACK precedes linked new-edit rejection', async () => {
  for (const action of ['update', 'requestAdjustment']) { const f = fixture({ status: 2, replay: true }); const ack = await f.sale[action](81, f.data); assert.equal(ack.original, true); assert.equal(f.calls.includes('rebuild'), false) }
})
test('original unlinked draft edit succeeds and performs zero domain queries', async () => {
  const f = fixture({ unlinked: true }); await f.sale.update(81, f.data)
  assert.ok(f.calls.includes('rebuild')); assert.equal(f.calls.filter(c => c === 'commit').length, 1); assert.ok(f.sqls.every(sql => !/FROM disposal_handling_/.test(sql)))
  assert.equal(f.state.changeEvents.length, 1); assert.equal(f.state.changeEvents[0].context.phase, 'draft_edit')
  assert.equal(f.state.changeEvents[0].context.requestFingerprint, f.state.requestFingerprint)
})
test('linked reserve rejects changed warehouse with zero prior reserve', async () => {
  const f = fixture(); await assert.rejects(f.sale.reserveStock(81, actor, [{ id: 501, qty: 2, warehouseId: 9 }], { scopeWarehouseIds: [8, 9], requestKey: 'key' }), guarded)
  assert.equal(f.calls.includes('reserve'), false); assert.equal(f.calls.includes('commit'), false)
})
test('same warehouse reserve/release/partial dispatch still commit once without source reads', async () => {
  const f = fixture(); await f.sale.reserveStock(81, actor, [{ id: 501, qty: 2, warehouseId: 8 }], { scopeWarehouseIds: [8], requestKey: 'key' })
  assert.ok(f.calls.includes('link')); assert.ok(f.calls.indexOf('link') < f.calls.indexOf('customer-X')); assert.ok(f.sqls.filter(sql => sql.includes('disposal_handling_')).every(sql => sql.endsWith('FOR SHARE')))
  const r = fixture({ status: 6, reserved: 2 }); await r.sale.releaseStock(81, actor, [{ id: 501, qty: 1 }], [8], 'key')
  assert.ok(r.calls.includes('release-stock'))
  const d = fixture({ status: 2, reserved: 10 }); await d.sale.ship(81, actor, { items: [{ id: 501, qty: 2 }], scopeWarehouseIds: [8], requestKey: 'key' })
  assert.equal(d.tasksCreated[0].items[0].quantity, 2)
  assert.equal(d.calls.at(-1), 'auto_after_sale_dispatch')
  for (const x of [f, r, d]) assert.equal(x.calls.filter(c => c === 'commit').length, 1)
})
test('linked partially shipped cancel keeps historical A/line while trimming current quantity', async () => {
  const f = fixture({ status: 3, shipped: 2, shippedTask: true }); await f.sale.cancel(81, actor, [8], 'key')
  assert.deepEqual(f.calls.slice(0, 2), ['cancel-read-committed', 'begin'])
  assert.equal(f.state.head.status, 4); assert.equal(f.state.item.quantity, 2); assert.equal(f.state.link.allocated_quantity, 10); assert.equal(f.state.link.target_line_id, 501)
  assert.ok(f.calls.includes('AR-membership') && f.calls.indexOf('AR-membership') < f.calls.indexOf('AR'))
  assert.equal(f.state.receivable.total_amount, 4); assert.equal(f.state.receivable.balance, 4)
  assert.equal(JSON.parse(f.state.moneyBasis.source_snapshot).items[0].quantity, '10')
})
test('部分实发后取消未发余量，重算不加回折让，不再读取旧乘价和退货估算', async () => {
  const f = fixture({ status: 3, shipped: 2, shippedTask: true,
    adjustments: [{ amount: '0.01', party_type: 2, status: 1 }] })
  f.state.receivable.total_amount = 3.99
  f.state.receivable.balance = 3.99
  await f.sale.cancel(81, actor, [8], 'key')
  assert.equal(f.state.receivable.total_amount, 3.99)
  assert.equal(f.state.receivable.balance, 3.99)
  assert.equal(f.sqls.filter(sql => sql.includes('so.commercial_model') && sql.includes('LEFT JOIN sale_customers')).length, 1)
  assert.equal(f.sqls.filter(sql => sql.includes('AS returnedAmount') || sql.includes(' AS orderTotal,')
    || sql.includes('SUM(shipped_qty * unit_price)')).length, 0)
})
test('linked partially shipped cancel rolls back if finance added the receivable to a new statement', async () => {
  const f = fixture({ status: 3, shipped: 2, shippedTask: true, membershipChanged: true })
  const before = structuredClone(f.state)
  await assert.rejects(f.sale.cancel(81, actor, [8], 'key'), { code: 'PAYMENT_STATEMENT_CHANGED', statusCode: 409 })
  assert.equal(f.calls.includes('AR'), false)
  assert.deepEqual(f.state, before)
})
test('linked delete refuses pending physical return with no WT shared/exclusive lock', async () => {
  const f = fixture({ status: 5, pendingReturn: true }); await assert.rejects(f.sale.deleteOrder(81, actor, [8], 'key'), guarded)
  assert.equal(f.state.head.deleted_at, null); assert.ok(f.sqls.filter(sql => sql.includes('FROM warehouse_tasks')).every(sql => !/FOR SHARE|FOR UPDATE/.test(sql)))
})
test('linked delete conservatively blocks unclosed tasks, locked containers and returned boxes', async () => {
  for (const flag of ['unclosed', 'lockedContainer', 'returnedBox']) { const f = fixture({ status: 5, [flag]: true }); await assert.rejects(f.sale.deleteOrder(81, actor, [8], 'key'), guarded); assert.equal(f.calls.includes('commit'), false) }
})
test('销售单软删除漏写时不提交成功回执', async () => {
  const f = fixture({ status: 5, missedDelete: true })
  f.state.item = null
  await assert.rejects(f.sale.deleteOrder(81, actor, [8], 'key'), { statusCode: 409, code: 'SALE_DELETE_CONFLICT' })
  assert.equal(f.state.head.deleted_at, null)
  assert.equal(f.state.genericDone, false)
  assert.equal(f.calls.includes('commit'), false)
  assert.ok(f.calls.includes('rollback'))
})
test('linked closed delete retains original replay and ordinary soft-delete contract', async () => {
  const f = fixture({ status: 5 }); f.state.item = null; await f.sale.deleteOrder(81, actor, [8], 'key'); assert.equal(f.state.head.deleted_at, 'offline')
  const r = fixture({ status: 5, replay: true, pendingReturn: true }); r.state.item = null; const ack = await r.sale.deleteOrder(81, actor, [8], 'key'); assert.equal(ack.original, true)
})
test('marker, link type/head/product/warehouse/unit and scope fail closed before generic ACK', async () => {
  const cases = [f => { f.state.head.disposal_handling_link_id = 0 }, f => { f.state.link = null }, f => { f.state.link.target_type = 'purchase_return' }, f => { f.state.link.target_id = 82 }, f => { f.state.link.product_id = null }, f => { f.state.link.warehouse_id = 9 }, f => { f.state.link.unit = '' }, f => { f.state.link.state = 'TERMINATED' }, f => { f.state.link.allocated_quantity = 1.001 }]
  for (const change of cases) { const f = fixture({ replay: true }); change(f); await assert.rejects(f.sale.releaseStock(81, actor, null, [8], 'key'), guarded); assert.equal(f.calls.includes('request'), false) }
})
test('scope and device gates precede successful ship ACK', async () => {
  for (const options of [{ scopeWarehouseIds: [] }, { scopeWarehouseIds: [8], pdaWarehouseId: 9 }]) { const f = fixture({ status: 3, replay: true }); await assert.rejects(f.wt.ship(21, actor, f.context, options), error => error.statusCode === 403); assert.equal(f.calls.includes('request'), false) }
})
test('new actual ship replaces stale pool context with current sole SOI/WTI but full SO event total', async () => {
  const f = fixture({ status: 3 }); await f.wt.ship(21, actor, f.context, { requestKey: 'key', scopeWarehouseIds: [8], pdaWarehouseId: 8 })
  assert.equal(f.moves.length, 1); assert.equal(f.moves[0].qty, 2); assert.equal(f.moves[0].productId, 3); assert.equal(f.moves[0].warehouseId, 8); assert.equal(f.moves[0].unitPrice, 2)
  assert.equal(f.events[0].detail.totalAmount, 20); assert.equal(f.events[0].detail.itemCount, 1); assert.equal(f.calls.filter(c => c === 'commit').length, 1)
  assert.ok(f.calls.indexOf('head-X') < f.calls.indexOf('task-X')); assert.ok(f.calls.indexOf('request') < f.calls.indexOf('assertTaskPickScanClosure'))
})
test('ship preBEGIN supplied SO mismatch refuses without locking or following another SO', async () => {
  const f = fixture({ status: 3 }); f.context.saleOrderId = 80
  await assert.rejects(f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8] }), e => e.statusCode === 409)
  assert.equal(f.calls.includes('begin'), false); assert.equal(f.moves.length, 0)
})
test('ship WT identity drift after BEGIN rolls back without chasing its new SO', async () => {
  const f = fixture({ status: 3, onBegin: state => { state.task.sale_order_id = 82 } })
  await assert.rejects(f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8] }), e => e.statusCode === 409); assert.equal(f.moves.length, 0)
})
test('new linked ship rejects wrong historical line/product/unit/warehouse, fanout or amount beyond A', async () => {
  const cases = [f => { f.state.item.id = 502 }, f => { f.state.item.product_id = 4 }, f => { f.state.item.unit = '箱' }, f => { f.state.item.warehouse_id = 9 }, f => { f.state.item.quantity = 11 }, f => { f.state.item.quantity = 9 }, f => { f.state.taskItem.product_id = 4 }, f => { f.state.taskItem.unit = '箱' }, f => { f.state.taskItem.picked_qty = 11 }]
  for (const change of cases) { const f = fixture({ status: 3 }); change(f); await assert.rejects(f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8, 9] }), guarded); assert.equal(f.moves.length, 0) }
})
test('new linked ship rejects real duplicate SOI or WTI rows', async () => {
  for (const flag of ['duplicateItem', 'duplicateTaskItem']) { const f = fixture({ status: 3, [flag]: true }); await assert.rejects(f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8] }), guarded); assert.equal(f.moves.length, 0) }
})
test('successful ship ACK survives later partial close and missing current rows', async () => {
  const f = fixture({ status: 4, replay: true }); f.state.item = null; f.state.taskItem = null; f.state.task.status = 7
  const result = await f.wt.ship(21, actor, f.context, { requestKey: 'key', scopeWarehouseIds: [8] })
  assert.equal(result.original, true); assert.equal(f.moves.length, 0); assert.ok(f.sqls.every(sql => !sql.includes('FROM sale_order_items') && !sql.includes('FROM warehouse_task_items')))
})
test('unlinked ship uses current picked quantity and sale price without disposal reads; linked receipt failure rolls state back', async () => {
  const f = fixture({ unlinked: true, status: 3 })
  await f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8] })
  assert.equal(f.moves[0].qty, f.state.taskItem.picked_qty)
  assert.equal(f.moves[0].unitPrice, f.state.item.unit_price)
  assert.ok(f.sqls.every(sql => !/FROM disposal_handling_/.test(sql)))
  const r = fixture({ status: 3, receiptFail: true }); await assert.rejects(r.wt.ship(21, actor, r.context, { scopeWarehouseIds: [8] }), e => e.code === 'FIXTURE_RECEIPT_FAIL'); assert.equal(r.state.task.status, 6); assert.equal(r.state.durableEvents.length, 0); assert.equal(r.calls.includes('commit'), false)
})

test('new linked reserve/release/dispatch/ship require quantity exactly frozen A', async () => {
  const actions = [f => f.sale.reserveStock(81, actor, [{ id: 501, qty: 2, warehouseId: 8 }], { scopeWarehouseIds: [8] }), f => f.sale.releaseStock(81, actor, [{ id: 501, qty: 1 }], [8]), f => f.sale.ship(81, actor, { items: [{ id: 501, qty: 2 }], scopeWarehouseIds: [8] }), f => f.wt.ship(21, actor, f.context, { scopeWarehouseIds: [8] })]
  for (const [i, run] of actions.entries()) { const f = fixture({ status: i === 0 ? 1 : i === 3 ? 3 : 2, reserved: i === 0 ? 0 : 10 }); f.state.item.quantity = 9; await assert.rejects(run(f), guarded); assert.equal(f.calls.includes('commit'), false) }
})

for (const hiddenExtra of ['unreserved', 'dispatched']) {
  test(`linked dispatch rejects extra same-warehouse ${hiddenExtra} row hidden by eligibility filter`, async () => {
    const f = fixture({ status: 2, reserved: 10, hiddenExtra })
    await assert.rejects(f.sale.ship(81, actor, { items: [{ id: 501, qty: 2 }], scopeWarehouseIds: [8], requestKey: 'key' }), error => error.code === 'DISPOSAL_HANDLING_TARGET_INVALID' && error.statusCode === 409)
    assert.equal(f.tasksCreated.length, 0); assert.equal(f.state.item.dispatched_qty, 0); assert.ok(f.sqls.every(sql => !sql.startsWith('UPDATE sale_order_items SET dispatched_qty'))); assert.equal(f.calls.includes('commit'), false)
  })
}
test('linked sole fully dispatched line retains original no-eligible 400 and replay skips current lines', async () => {
  const f = fixture({ status: 3, reserved: 10, dispatched: 10 })
  await assert.rejects(f.sale.ship(81, actor, { scopeWarehouseIds: [8], requestKey: 'key' }), error => error.statusCode === 400 && error.message === '该销售单已无可发货明细，请先占库')
  assert.equal(f.tasksCreated.length, 0); assert.equal(f.calls.includes('commit'), false)
  const r = fixture({ status: 4, replay: true }); r.state.item = null
  const ack = await r.sale.ship(81, actor, { scopeWarehouseIds: [8], requestKey: 'key' }); assert.equal(ack.original, true)
  assert.ok(r.sqls.filter(sql => sql.includes('FROM sale_order_items')).every(sql => sql.startsWith('SELECT warehouse_id FROM'))); assert.equal(r.tasksCreated.length, 0)
})

// 普通销售按行、旧按编号及整单的内容必须分开核对，重放时明细可能已全部履行。
const sendBoundSale = (f, action, body, warehouses = [8]) => action === 'release'
  ? f.sale.releaseStock(81, actor, body.items, warehouses, 'key', body)
  : f.sale.ship(81, actor, { ...body, scopeWarehouseIds: warehouses, requestKey: 'key' })

for (const [action, shape, body, equivalent, conflicts] of [
  ['release', '按量', { items: [{ id: 501, qty: 2 }] }, { items: [{ id: 501, qty: 2, warehouseName: '仓8' }] },
    [{ items: [{ id: 501, qty: 3 }] }, { items: [{ id: 502, qty: 2 }] }, {}]],
  ['release', '整单', {}, { items: [] }, [{ items: [{ id: 501, qty: 2 }] }]],
  ['ship', '按量', { items: [{ id: 501, qty: 2 }] }, { items: [{ id: 501, qty: 2 }], itemIds: [] },
    [{ items: [{ id: 501, qty: 3 }] }, { items: [{ id: 502, qty: 2 }] }, { itemIds: [501] }, {}]],
  ['ship', '旧编号', { itemIds: [501] }, { itemIds: [501, 501], items: [] },
    [{ itemIds: [502] }, { items: [{ id: 501, qty: 10 }] }, {}]],
  ['ship', '整单', {}, { items: [], itemIds: [] }, [{ itemIds: [501] }, { items: [{ id: 501, qty: 2 }] }]],
]) test('普通销售 ' + action + ' ' + shape + ' 同键核对原内容、兼容等价输入和原回执', async () => {
  const first = fixture({ status: 2, reserved: 10, unlinked: true })
  await sendBoundSale(first, action, body)
  assert.equal(first.calls.filter(value => value === 'commit').length, 1)
  const saved = first.state.requestFingerprint
  const original = action === 'ship'
    ? { tasks: [{ taskId: 21, taskNo: 'WT21', warehouseName: '仓8' }], partial: shape === '按量', remaining: shape === '按量' ? 1 : 0 }
    : null
  const seen = { status: 4, unlinked: true, boundReplay: true, saved, original }
  const untouched = f => {
    assert.equal(f.calls.filter(v => v === 'commit' || v === 'release-stock').length, 0)
    assert.equal(f.tasksCreated.length, 0)
    assert.ok(!f.sqls.some(sql => /^(INSERT|UPDATE|DELETE) /.test(sql)))
    assert.ok(f.sqls.filter(sql => sql.includes('FROM sale_order_items')).every(sql => sql.startsWith('SELECT warehouse_id FROM')))
  }
  for (const replayBody of [body, equivalent]) {
    const f = fixture(seen)
    assert.deepEqual(await sendBoundSale(f, action, replayBody), original)
    untouched(f)
  }
  for (const conflict of conflicts) {
    const f = fixture(seen)
    await assert.rejects(sendBoundSale(f, action, conflict), e => e.statusCode === 409 && e.code === 'CHANGE_REQUEST_CONFLICT')
    untouched(f)
  }
  assert.match(saved, /^[a-f0-9]{16}$/)
  for (const input of [body, conflicts[0]]) {
    const f = fixture(seen)
    await assert.rejects(sendBoundSale(f, action, input, [9]), e => e.statusCode === 403)
    assert.ok(!f.calls.includes('request'))
    untouched(f)
  }
  const old = fixture({ ...seen, saved: null })
  assert.deepEqual(await sendBoundSale(old, action, body), original)
  assert.equal(old.state.requestFingerprint, null)
  untouched(old)
  const kit = fixture({ ...seen, saved: null })
  kit.state.head.commercial_model = 'kit-v1'
  kit.state.head.commercial_revision = 2
  assert.deepEqual(await sendBoundSale(kit, action, { commercialModel: 'kit-v1', expectedRevision: 1,
    ...(action === 'ship' ? { groups: [{ groupId: 21, qty: 1 }] } : {}) }), original)
  assert.ok(!kit.sqls.some(sql => sql.includes('request_fingerprint')))
  untouched(kit)
})

for (const action of ['release', 'ship']) test('普通销售 ' + action + ' 回执写入失败时摘要随业务回滚', async () => {
  const f = fixture({ status: 2, reserved: 10, unlinked: true, receiptFail: true })
  await assert.rejects(sendBoundSale(f, action, { items: [{ id: 501, qty: 2 }] }), e => e.code === 'FIXTURE_RECEIPT_FAIL')
  assert.equal(f.state.requestFingerprint, null)
  assert.ok(f.calls.includes('rollback'))
  assert.ok(!f.calls.includes('commit'))
})
