// R10: execute the real service/controller/routes/receipt guard with SQL and engine boundaries only.
// No app/config/db module is required; undeclared require edges fail instead of loading credentials.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const base = path.resolve(__dirname, '../backend/src')
function load(file, deps = {}) {
  const filename = path.join(base, file), module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    if (name.startsWith('node:')) return require(name)
    throw Error(`Unstubbed require ${file}: ${name}`)
  } }, { filename })
  return module.exports
}
const pure = file => load(file, { './AppError': AppError, './sqlIdentifier': require('../backend/src/utils/sqlIdentifier') })
const status = load('constants/documentStatusRules.js', { '../utils/AppError': AppError })
const scope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
const precision = pure('utils/qtyPrecision.js')
const scanIntent = load('modules/warehouse-tasks/outbound-scan-intent.js', { '../../utils/qtyPrecision': precision })
const handlingGuards = load('modules/disposal/disposal.handling.target-guards.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, '../../utils/qtyPrecision': precision })
const transition = pure('utils/statusTransition.js')
const normalizePagination = pure('utils/pagination.js').normalizePagination
const clean = value => JSON.parse(JSON.stringify(value))
const item = (type = 3, productId = 3) => ({ id: productId, disposal_id: 11, product_id: productId, product_code: `P${productId}`, product_name: 'fixture', unit: '个', quantity: 2, unit_value: 5, dispose_type: type })
const original = { id: 11, disposalNo: 'DP11', disposedValue: 10 }
const units = require('../backend/src/utils/unitConversion')
const coverage = load('engine/reservationCoverage.js', {
  '../utils/AppError': AppError, '../utils/logger': { error() {} }, '../utils/physicalStock': require('../backend/src/utils/physicalStock'),
})
const engine = load('engine/containerEngine.js', {
  './reservationCoverage': coverage,
  './specificContainerPlan': load('engine/specificContainerPlan.js', { '../utils/AppError': AppError, '../utils/qtyPrecision': precision }),
  '../utils/AppError': AppError, '../utils/logger': {}, '../utils/codeGenerator': {}, '../utils/expectedStock': {},
  '../utils/qtyPrecision': precision, '../utils/unitConversion': units,
})
const scan = (id = 3, qty = 2) => ({ itemId: id, containerId: 50 + id, qty })
const execution = { scans: [scan()], pdaWarehouseId: 8, deviceId: 32 }
function fixture({ items = [item()], foreignBox = false, state = 3, replay = false, failStock = false, failRollback = false, beforeLockItems = null, receiptType = "inventory_disposal", receiptId = 11, receiptAction = "disposal.dispose.11", oldSnapshotReceipt = false, converted = false } = {}) {
  const events = [], sqls = [], row = { id: 11, warehouse_id: 8, warehouse_name: 'fixture', disposal_no: 'DP11', status: state, operator_id: 7, disposal_handling_link_id: null }
  const containers = items.map(i => ({ id: i.id + 50, barcode: 'I' + (i.id + 50), product_id: i.product_id, warehouse_id: 8, status: 1, remaining_qty: 10 }))
  if (foreignBox) containers.push({ id: 62, barcode: 'OTHER-BOX', product_id: 3, warehouse_id: 9, status: 1, remaining_qty: 10 })
  const expectedResult = { ...original, printJobIds: items.map(i => i.id + 100), disposedValue: items.reduce((sum, row) => sum + Number(row.quantity) * Number(row.unit_value), 0) }
  row.total_value = expectedResult.disposedValue
  let locked = false
  const conn = {
    async beginTransaction() { events.push('begin') }, async commit() { events.push('commit') },
    async rollback() { events.push('rollback'); if (failRollback) throw Error('rollback uncertain') }, release() { events.push('release') },
    async query(sql, params = []) {
      sqls.push({ sql, params: clean(params) })
      if (sql.includes('FROM inventory_disposal_orders')) { if (/FOR UPDATE/.test(sql)) { locked = true; events.push('head') }; return [[row]] }
      if (sql === 'SELECT id FROM inventory_disposal_conversions WHERE original_disposal_id=? FOR SHARE') { assert.deepEqual(clean(params), [11]); events.push('conversion'); return [converted ? [{ id:81 }] : []] }
      if (sql.includes('FROM inventory_disposal_items')) { events.push('items'); return [beforeLockItems && !/FOR SHARE|FOR UPDATE/.test(sql) ? beforeLockItems : items] }
      if (sql.includes('FROM operation_requests')) return [[{ id: 31, action: receiptAction, resource_type: oldSnapshotReceipt && !/FOR SHARE|FOR UPDATE/.test(sql) ? 'wrong' : receiptType, resource_id: receiptId, status: 1, user_id: 9, response_json: JSON.stringify(original) }]]
      if (sql.includes('FROM product_items')) return [items.map(i => ({ id: i.product_id, code: i.product_code, name: 'fixture', unit: '个', unit_value: 5, pure_unit_cost: 4, allow_decimal_qty: 0 }))]
      if (sql.startsWith('INSERT INTO inventory_stock') && sql.includes('VALUES ?')) {
        assert.match(sql, /ON DUPLICATE KEY UPDATE product_id = product_id/)
        assert.deepEqual(clean(params), [[[3, 8, 0, 0], [9, 8, 0, 0]]])
        return [{ affectedRows: 2 }]
      }
      if (sql.startsWith('SELECT product_id,quantity,COALESCE(reserved')) {
        assert.deepEqual(clean(params), [[3, 9], 8])
        assert.match(sql, /ORDER BY product_id FOR UPDATE/)
        for (const id of params[0]) events.push('dimension:' + id)
        return [params[0].map(product_id => ({ product_id, quantity: 10, reserved: 0 }))]
      }
      if (sql.startsWith('INSERT INTO inventory_stock')) {
        assert.equal(params[1], 8)
        if (sql.includes('UPDATE quantity=?')) {
          assert.deepEqual(clean(params.slice(2)), [8, 8])
          events.push('sync')
        } else assert.match(sql, /UPDATE product_id = product_id/)
        return [{ affectedRows: 1 }]
      }
      if (sql.startsWith('SELECT quantity FROM inventory_stock')) {
        assert.match(sql, /FOR UPDATE/)
        assert.equal(params[1], 8)
        events.push('dimension:' + params[0])
        return [[{ quantity: 10 }]]
      }
      if (sql.includes('FROM inventory_stock') && sql.includes('AS reserved')) {
        assert.match(sql, /FOR UPDATE/)
        return [[{ quantity: 10, reserved: failStock ? 9 : 0 }]]
      }
      if (sql.includes('FROM sale_order_expected_bindings') || sql.includes('FROM stock_reservations')) {
        assert.match(sql, /FOR UPDATE/)
        assert.equal(params[1], 8)
        return [failStock && sql.includes('FROM stock_reservations')
          ? [{ ref_type: 'sale_order', ref_id: 13, qty: 9, smallest: 9 }] : []]
      }
      if (sql.includes('FROM inventory_containers')) {
        assert.match(sql, /FOR UPDATE/)
        if (sql.includes('WHERE id IN (?)')) {
          assert.match(sql, /ORDER BY id ASC/)
          return [containers.filter(c => params[0].includes(c.id))]
        }
        if (Array.isArray(params[0]) && sql.includes('SUM(remaining_qty)')) {
          assert.deepEqual(clean(params), [[3, 9], 8])
          assert.match(sql, /status=1 AND deleted_at IS NULL/)
          assert.match(sql, /GROUP BY product_id ORDER BY product_id FOR UPDATE/)
          return [params[0].map(product_id => {
            const rows = containers.filter(c => c.product_id === product_id && c.warehouse_id === params[1] && c.status === 1)
            return { product_id, total: rows.reduce((sum, c) => sum + c.remaining_qty, 0), smallest: Math.min(...rows.map(c => c.remaining_qty)) }
          })]
        }
        const rows = containers.filter(c => c.product_id === params[0] && c.warehouse_id === params[1] && c.status === 1)
        if (sql.includes('SUM(remaining_qty)')) return [[{ total: rows.reduce((sum, c) => sum + c.remaining_qty, 0) }]]
        assert.match(sql, /SELECT remaining_qty/)
        return [rows]
      }
      if (sql.startsWith('UPDATE inventory_containers SET remaining_qty=CASE id ') && sql.includes('(id, product_id, remaining_qty,')) {
        assert.match(sql, /AND warehouse_id=\? AND status=1 AND deleted_at IS NULL/)
        assert.match(sql, /locked_by_task_id IS NULL AND transfer_order_id IS NULL/)
        assert.match(sql, /remaining_qty, CAST\(barcode AS BINARY\)/)
        assert.deepEqual(clean(params), [53, 8, 59, 8, 53, 1, 59, 1, [53, 59], 8, [[53, 3, 10, 'I53'], [59, 9, 10, 'I59']]])
        for (const box of containers) {
          assert.equal(box.warehouse_id, 8)
          assert.equal(box.remaining_qty, 10)
          box.remaining_qty = 8
        }
        events.push('stock')
        return [{ affectedRows: 2 }]
      }
      if (sql.startsWith('UPDATE inventory_stock SET quantity=CASE product_id')) {
        assert.deepEqual(clean(params), [3, 8, 9, 8, [3, 9], 8])
        assert.ok(containers.every(c => c.remaining_qty === 8))
        events.push('sync')
        return [{ affectedRows: 2 }]
      }
      if (sql.startsWith('UPDATE inventory_containers SET remaining_qty=CASE id ')) {
        assert.match(sql, /AND product_id=\? AND warehouse_id=\? AND status=1 AND deleted_at IS NULL/)
        assert.match(sql, /locked_by_task_id IS NULL AND transfer_order_id IS NULL/)
        assert.match(sql, /remaining_qty, CAST\(barcode AS BINARY\)/)
        const [cid, quantity, statusId, status, ids, productId, warehouseId, originals] = params
        const box = containers.find(c => c.id === cid)
        assert.ok(box)
        assert.equal(statusId, cid)
        assert.deepEqual(clean(ids), [cid])
        assert.equal(productId, box.product_id)
        assert.equal(warehouseId, box.warehouse_id)
        assert.deepEqual(clean(originals), [[cid, box.remaining_qty, box.barcode]])
        box.remaining_qty = quantity
        box.status = status
        events.push('stock')
        return [{ affectedRows: 1 }]
      }
      if (sql.startsWith('UPDATE inventory_stock SET quantity=?')) {
        const box = containers.find(c => c.product_id === params[1])
        assert.deepEqual(clean(params), [8, box.product_id, 8])
        assert.equal(box.remaining_qty, params[0])
        events.push('sync')
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('FROM inventory_warehouses')) return [[{ id: 8, name: 'fixture' }]]
      if (sql.includes('INSERT INTO inventory_disposal_orders')) return [{ insertId: 11 }]
      if (sql.includes('INSERT INTO disposal_scrapped')) events.push('ledger')
      else if (sql.includes('INSERT INTO inventory_disposal_scans')) events.push('scans')
      else if (sql.startsWith('UPDATE inventory_disposal_orders')) {
        if (sql.includes('SET status = ?') && state === 3) {
          assert.deepEqual(clean(params), [4, 11, 3])
          events.push('cas')
        } else events.push('write')
      } else throw Error('Unexpected SQL: ' + sql)
      return [{ affectedRows: /INSERT INTO (?:disposal_scrapped|inventory_disposal_scans)/.test(sql) ? params[0].length : 1 }]
    },
  }
  const requests = load('utils/operationRequest.js', { './runtimeLifecycle': { lifecycle: require('../backend/src/utils/runtimeLifecycle').createRuntimeLifecycle() }, '../config/db': {}, './AppError': AppError })
  const deps = {
    '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'), './disposal.valuation': require('../backend/src/modules/disposal/disposal.valuation'), '../warehouse-tasks/outbound-scan-intent': scanIntent, './disposal.handling.target-guards': handlingGuards,
    '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/AppError': AppError,
    '../../utils/qtyPrecision': precision, '../../utils/unitConversion': units, '../../utils/warehouseScope': scope, '../../utils/statusTransition': transition,
    '../../constants/documentStatusRules': status, '../../utils/pagination': { normalizePagination },
    '../../utils/selfApprove': { assertNotSelfApproval: async (creator, actor) => { events.push('self'); if (creator === actor) throw new AppError('self', 403, 'SELF_APPROVAL_DENIED') } },
    '../../utils/codeGenerator': { generateDailyCode: async () => 'DP11' },
    '../../engine/inventoryEngine': {
      MOVE_TYPE: { DISPOSAL: 'disposal' },
      movementMismatch: () => new AppError('变动不一致', 409, 'INVENTORY_MOVEMENT_MISMATCH'),
      writeOutboundItemLogs: async (actual, entries) => {
        assert.equal(actual, conn)
        assert.deepEqual(clean(entries.map(entry => entry.productId)), items.map(i => i.product_id))
        for (const entry of entries) {
          assert.deepEqual([entry.beforeQty, entry.quantity, entry.afterQty, entry.unitPrice, entry.containerId], [10, 2, 8, 4, entry.productId + 50])
          assert.deepEqual([entry.refId, entry.refType, entry.type, entry.moveType], [row.id, 'disposal', 2, 'disposal'])
        }
        events.push('log')
      },
    },
    '../../engine/containerEngine': engine,
    '../print-jobs/print-jobs.service': { enqueueQtyChangedContainerLabels({ conn: actual, warehouseId, createdBy, containers: labels, retirePriorQuantities }) {
      assert.equal(actual, conn)
      assert.deepEqual([warehouseId, createdBy, labels.length, retirePriorQuantities], [8, 9, items.length, true])
      assert.deepEqual(clean(labels.map(label => label.containerId)), items.map(i => i.id + 50))
      for (const label of labels) {
        assert.equal(label.qty, 8)
        assert.equal(label.jobUniqueKey, `disposal_deduct_${row.id}_${label.containerId}`)
      }
      events.push('label')
      return { printJobIds: labels.map(label => label.containerId + 50) }
    } },
    '../fulfillment/fulfillment.refresh': { notifyFulfillment: (type, key) => events.push(type + ':' + key) },
    '../../utils/operationRequest': { ...requests, beginResourceOperationRequest: async (actual, input) => { assert.equal(actual, conn); assert.equal(locked, true); assert.equal(input.action, 'disposal.dispose'); assert.equal(input.resourceId, 11); assert.equal(input.requestKey, 'original'); events.push('request'); return { enabled: true, id: 31, action: 'disposal.dispose.11', userId: 9, replay, responseData: original } }, completeOperationRequest: async (actual, _state, data) => { assert.equal(actual, conn); assert.equal(data.resourceType, 'inventory_disposal'); assert.equal(data.resourceId, 11); assert.deepEqual(clean(data.data), expectedResult); events.push('receipt') } },
  }
  if (fs.existsSync(path.join(base, 'modules/disposal/disposal.receipt.js'))) deps['./disposal.receipt'] = load('modules/disposal/disposal.receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
  deps['../warehouse-tasks/outbound-deduction'] = load('modules/warehouse-tasks/outbound-deduction.js', {
    ...deps, './outbound-scan-intent': scanIntent,
  })
  return { service: load('modules/disposal/disposal.service.js', deps), events, sqls, conn }
}
const operator = { userId: 9, realName: 'fixture' }
const input = { warehouseId: 8, items: [{ productId: 3, quantity: 2, disposeType: 3 }], operator, scopeWarehouseIds: [8] }
test('new independent create rejects 1/2 before any inventory or document write', async () => {
  for (const disposeType of [1, 2]) { const f = fixture(); await assert.rejects(f.service.create({ ...input, items: [{ ...input.items[0], disposeType }] }), e => e.code === 'DISPOSAL_SCRAP_ONLY'); assert.ok(!f.events.includes('write')); assert.ok(!f.events.includes('stock')) }
})
test('update/submit/approve reject legacy and mixed complete original items after head lock', async () => {
  for (const items of [[item(1)], [item(2)], [item(), item(1, 4)], [], [item(99)]]) {
    for (const action of ['update', 'submit', 'approve']) {
      const f = fixture({ items, state: action === 'approve' ? 2 : 1, beforeLockItems: [item()] })
      await assert.rejects(action === 'update' ? f.service.update(11, input, [8]) : action === 'submit' ? f.service.submit(11, [8]) : f.service.approve(11, operator, [8]), e => e.code === 'DISPOSAL_SCRAP_ONLY')
      assert.ok(f.events.indexOf('head') < f.events.indexOf('items')); assert.ok(!f.events.includes('write')); assert.ok(!f.events.includes('stock'))
    }
  }
})
test('历史超行草稿及待审单不能继续提交或批准，保留取消和驳回通道', async () => {
  const items = Array.from({ length: 201 }, (_, index) => item(3, index + 1))
  for (const state of [1, 2]) {
    const f = fixture({ state, items })
    await assert.rejects(state === 1 ? f.service.submit(11, [8]) : f.service.approve(11, operator, [8]), { code: 'DISPOSAL_ITEM_LIMIT' })
    assert.ok(!f.events.includes('commit'))
    const close = fixture({ state, items })
    if (state === 1) await close.service.cancel(11, [8])
    else await close.service.reject(11, { operator, reason: '需拆分' }, [8])
    assert.ok(close.events.includes('commit'))
  }
})
test('old 1/2 pending reject/cancel remain legal, self and scope rules remain', async () => {
  for (const action of ['reject', 'cancel']) { const f = fixture({ items: [item(1)], state: 2 }); await (action === 'reject' ? f.service.reject(11, { operator, reason: 'fixture' }, [8]) : f.service.cancel(11, [8])); assert.ok(f.events.includes('commit')) }
  await assert.rejects(fixture({ state: 2 }).service.reject(11, { operator: { userId: 7 } }, [8]), e => e.code === 'SELF_APPROVAL_DENIED')
  await assert.rejects(fixture({ state: 2 }).service.approve(11, operator, []), e => e.code === 'WAREHOUSE_SCOPE_DENIED')
})
test('execute rejects legacy/mixed/empty/unknown before any dimension/container/log/ledger write', async () => {
  for (const items of [[item(1)], [item(2)], [item(), item(2, 4)], [], [item(99)]]) { const f = fixture({ items, beforeLockItems: [item()] }); await assert.rejects(f.service.dispose(11, operator, [8], 'original', execution), e => e.code === 'DISPOSAL_SCRAP_ONLY'); assert.ok(!f.events.some(e => e.startsWith('dimension') || ['stock', 'ledger', 'log'].includes(e))) }
})
test('new execute requires key; scope denied before replay; original successful key before terminal guard', async () => {
  await assert.rejects(fixture().service.dispose(11, operator, [8]), e => e.code === 'REQUEST_KEY_REQUIRED')
  const denied = fixture({ replay: true, state: 4 }); await assert.rejects(denied.service.dispose(11, operator, [], 'original', execution), e => e.code === 'WAREHOUSE_SCOPE_DENIED'); assert.ok(!denied.events.includes('request'))
  const replay = fixture({ replay: true, state: 4 }); assert.deepEqual(clean(await replay.service.dispose(11, operator, [8], 'original', execution)), original); assert.ok(!replay.events.includes('stock')); assert.equal(replay.events.filter(e => e === 'commit').length, 1)
  await assert.rejects(fixture({ state: 4 }).service.dispose(11, operator, [8], 'original', execution), e => e.statusCode === 400 || e.statusCode === 409)
})
test('报废先核设备仓与逐箱数量，拒绝漏扫、错误箱码、超精度和跨仓回放', async () => {
  for (const [options, code] of [
    [{ scans: [] }, 'DISPOSAL_SCANS_REQUIRED'],
    [{ scans: [scan(3, 1)] }, 'DISPOSAL_SCAN_QTY_MISMATCH'],
    [{ scans: [scan(3, 1.999)] }, 'QTY_DECIMALS_EXCEEDED'],
    [{ scans: [scan(3, 1.5), scan(3, 0.5)] }, 'QTY_INTEGER_REQUIRED'],
    [{ scans: [{ ...scan(), containerId: 99 }] }, 'CONTAINER_NOT_FOUND'],
    [{ pdaWarehouseId: 9 }, 'PDA_WAREHOUSE_MISMATCH'],
  ]) {
    const f = fixture({ replay: code === 'PDA_WAREHOUSE_MISMATCH' })
    await assert.rejects(f.service.dispose(11, operator, [8], 'original', { ...execution, ...options }), e => e.code === code)
    if (code === 'PDA_WAREHOUSE_MISMATCH') assert.ok(!f.events.includes('request'))
    assert.ok(!f.events.some(e => ['stock', 'log', 'ledger', 'receipt', 'commit'].includes(e)))
  }
})
test('错误仓库来源箱不能在报错中显示对方条码', async () => {
  const f = fixture({ foreignBox: true })
  await assert.rejects(f.service.dispose(11, operator, [8], 'original', {
    ...execution, scans: [{ ...scan(), containerId: 62 }],
  }), error => error.code === 'CONTAINER_WAREHOUSE_MISMATCH' && !error.message.includes('OTHER-BOX'))
  assert.ok(!f.events.includes('stock'))
})
test('scrap stock/ledger/log/CAS/receipt share one connection and commit, rollback proof only fresh rollback', async () => {
  const f = fixture(); assert.deepEqual(clean(await f.service.dispose(11, operator, [8], 'original', execution)), { ...original, printJobIds: [103] })
  const scans = f.sqls.filter(q => q.sql.includes('INSERT INTO inventory_disposal_scans'))
  assert.equal(scans.length, 1)
  assert.deepEqual(scans[0].params[0], [[11, 3, 53, 'I53', 2, 8, 32, 9, 'fixture']])
  assert.deepEqual(f.events.slice(f.events.indexOf('stock')), ['stock', 'sync', 'label', 'log', 'scans', 'ledger', 'cas', 'write', 'receipt', 'commit', 'stock:3:8', 'release'])
  assert.ok(f.events.indexOf('head') < f.events.indexOf('dimension:3')); assert.ok(f.events.indexOf('dimension:3') < f.events.indexOf('stock')); assert.ok(f.events.indexOf('receipt') < f.events.indexOf('commit')); assert.equal(f.events.filter(e => e === 'commit').length, 1)
  const fail = fixture({ failStock: true }); await assert.rejects(fail.service.dispose(11, operator, [8], 'original', execution), e => e.data?.disposalNotExecuted === true); assert.ok(!fail.events.includes('commit')); assert.ok(fail.events.includes('rollback'))
  await assert.rejects(fixture({ failStock: true, failRollback: true }).service.dispose(11, operator, [8], 'original', execution), e => !e.data?.disposalNotExecuted)
})
test('suggestion basic-unit reference is independent of container qty, stock/reserved/reference quantities distinct', async () => {
  const queries = [], pool = { async query(sql) { queries.push(sql); return [[{ total: 1, product_id: 3, warehouse_id: 8, unit_value: /MAX\(c.remaining_qty \*/.test(sql) ? 150 : 5, total_qty: 18, on_hand_qty: 30, reserved_qty: 12, total_value: 150, valuation_basis: 'avg_cost' }]] } }
  const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
  const service = load('modules/disposal/disposal.service.js', { '../warehouse-tasks/outbound-deduction': {}, '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'), './disposal.valuation': require('../backend/src/modules/disposal/disposal.valuation'), '../warehouse-tasks/outbound-scan-intent': scanIntent, './disposal.handling.target-guards': handlingGuards, '../../config/db': { pool }, '../../utils/AppError': AppError, '../../utils/qtyPrecision': precision, '../../utils/unitConversion': units, '../../utils/warehouseScope': scope, '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status, '../../utils/pagination': { normalizePagination }, '../../utils/selfApprove': {}, '../../utils/codeGenerator': {}, '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {}, '../../utils/operationRequest': {}, './disposal.receipt': {} })
  const r = await service.getSuggestions({ warehouseId: 8, scopeWarehouseIds: [8] }); assert.equal(r.list[0].unitValue, 5); assert.equal(r.list[0].totalQty, 18); assert.equal(r.list[0].onHandQty, 30); assert.equal(r.list[0].reservedQty, 12); assert.equal(r.list[0].totalValue, 150); assert.equal(r.list[0].valuationBasis, 'avg_cost')
  assert.deepEqual(clean(r.pagination), { page: 1, pageSize: 50, total: 1 })
  snapshot.assertRead()
  assert.equal(queries.length, 1)
  const [sql] = queries
  assert.match(sql, /HAVING \(SUM\(c\.remaining_qty\) - COALESCE\(MAX\(st\.reserved\), 0\)\) > 0/)
  assert.match(sql, /lo\.last_outbound_at IS NULL OR DATEDIFF\(NOW\(\), lo\.last_outbound_at\) > \?/)
  assert.match(sql, /FROM inventory_logs l\s+WHERE l\.product_id = a\.product_id AND l\.warehouse_id = a\.warehouse_id AND l\.type = 2/)
  assert.match(sql, /ORDER BY [^\n]*l\.created_at DESC LIMIT 1/)
  assert.equal(sql.match(/\/\*\+ NO_MERGE\(eligible\) \*\//g)?.length, 2)
  assert.match(sql, /COUNT\(\*\) AS total FROM eligible/)
  assert.match(sql, /FROM eligible ORDER BY total_value DESC, product_id ASC, warehouse_id ASC LIMIT \? OFFSET \?/)
  assert.doesNotMatch(sql, /MAX\(c\.remaining_qty \*/)
})
test('routes accept only scrap DTO; controller passes exact original request key/operator/scope', async () => {
  const registrations = [], router = { use() {}, get() {}, put: (p, ...h) => registrations.push({ method: 'put', p, h }), post: (p, ...h) => registrations.push({ method: 'post', p, h }) }
  const z = require('../backend/node_modules/zod').z
  load('modules/disposal/disposal.routes.js', { express: { Router: () => router }, zod: { z }, './disposal.handling.contracts': load('modules/disposal/disposal.handling.contracts.js', { zod: { z }, '../../utils/AppError': AppError, './disposal.handling.rules': {} }), './disposal.controller': {}, ...require('./helpers/offlineRouteAccess').routeGuards, '../../constants/permissions': { PERMISSIONS: require('../backend/src/constants/permissions').PERMISSIONS }, '../warehouse-tasks/outbound-scan-intent': require('../backend/src/modules/warehouse-tasks/outbound-scan-intent'), '../../utils/route': { ...require('../backend/src/utils/route'), validateBody: schema => ({ schema }) } })
  const schema = registrations.find(r => r.method === 'post' && r.p === '/').h[1].schema
  assert.equal(schema.safeParse({ ...input, warehouseName: 'fixture', items: [{ ...input.items[0], disposeType: 1 }] }).success, false)
  let args
  const controller = load('modules/disposal/disposal.controller.js', { '../warehouse-tasks/outbound-params': require('../backend/src/modules/warehouse-tasks/outbound-params'),  '../../utils/warehouseScope': scope, './disposal.handling': {}, './disposal.service': { dispose: async (...value) => { args = value; return original } }, '../../utils/response': { successResponse() {} }, '../../utils/operator': { getOperatorFromRequest: () => operator }, '../../utils/requestKey': require('../backend/src/utils/requestKey') })
  const dispose = registrations.find(r => r.method === 'post' && r.p === '/:id/dispose').h
  assert.equal(dispose[0].pdaExecution, require('../backend/src/constants/permissions').PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE)
  assert.equal(dispose[1], require('../backend/src/middleware/pdaOnly').pdaOnly)
  assert.equal(dispose[2].session, 'required')
  const body = dispose[3].schema.parse({ scans: execution.scans })
  for (const scans of [[], [scan(3, 0)], Array(201).fill(scan())]) assert.throws(() => dispose[3].schema.parse({ scans }))
  await controller.dispose({ params: { id: '11' }, headers: { 'x-request-key': 'original' }, body, pda: { warehouseId: 8, deviceId: 32 }, user: { warehouseIds: [] } }, {}, e => { throw e })
  assert.deepEqual(clean(args), [11, operator, [], 'original', execution])
})

test('write replay verifies actual stored resource/action via current read after locks', async () => {
  const current = fixture({ replay: true, state: 4, oldSnapshotReceipt: true }); assert.deepEqual(clean(await current.service.dispose(11, operator, [8], 'original', execution)), original)
  assert.ok(current.sqls.some(q => q.sql.includes('operation_requests') && /FOR SHARE|FOR UPDATE/.test(q.sql)))
  for (const options of [{ receiptType: 'sale_order' }, { receiptId: 12 }, { receiptAction: 'disposal.dispose.12' }]) await assert.rejects(fixture({ ...options, replay: true, state: 4 }).service.dispose(11, operator, [8], 'original', execution), e => e.code === 'DISPOSAL_RECEIPT_INVALID')
})
function systemReceipt(receipt, context, warehouses = [8], head = { id: 11, warehouse_id: 8, disposal_no: 'DP11' }, pda = null) {
  let sent, error, reads = 0
  const pool = { query: async () => { reads++; return head ? [[head]] : [[]] } }
  const deps = { '../../utils/AppError': AppError, '../../utils/response': { successResponse: (_r, data) => { sent = data } }, '../../utils/operationRequest': { getScopedOperationRequestStatus: async options => { options.receiptContext.matchedAction = context.matchedAction; return receipt } }, '../packages/packages.receipt-guard': { assertPrintLabelReceiptConsistent() {} }, '../../utils/logger': {}, './system.split-device': { ensureSplitReceiptDevice() {} }, '../inventory/inventory.split-receipt': { assertSplitReceipt() {} }, '../sale/sale.commercial-receipts': { assertReceiptScope() {} }, '../../config/db': { pool } }
  // 异域守卫使用真实 action 分派；本套处置范围/资源校验继续执行真实 disposal.receipt。
  deps['../inbound-tasks/inbound-tasks.create-receipt'] = load('modules/inbound-tasks/inbound-tasks.create-receipt.js', { '../../utils/AppError': AppError, './inbound-tasks.edit-rules': {} })
  deps['../inbound-tasks/inbound-tasks.edit-receipt'] = load('modules/inbound-tasks/inbound-tasks.edit-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
  deps['../print-jobs/print-jobs.reprint-intent'] = load('modules/print-jobs/print-jobs.reprint-intent.js', { crypto: require('node:crypto'), '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, '../../utils/operationRequest': {}, './print-jobs.reprint-source': {} })
  if (fs.existsSync(path.join(base, 'modules/disposal/disposal.receipt.js'))) deps['../disposal/disposal.receipt'] = load('modules/disposal/disposal.receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
  deps['../../utils/warehouseScope'] = scope
  const controller = load('modules/system/system.controller.js', deps)
  return controller.requestStatus({ params: { key: 'original' }, query: { action: context.requestedAction }, user: { userId: 9, warehouseIds: warehouses }, pda }, {}, e => { error = e }).then(() => ({ sent, error, reads }))
}
const receipt = { status: 'success', resourceType: 'inventory_disposal', resourceId: 11, data: original }
const receiptContext = { requestedAction: 'disposal.dispose.11', matchedAction: 'disposal.dispose.11' }
test('双仓与不限仓本人查询报废结果也须与设备作业仓一致，ERP 原仓可查', async () => {
  for (const warehouses of [[8, 9], null]) {
    for (const requestedAction of ['disposal.dispose', 'disposal.dispose.11']) {
      const context = { ...receiptContext, requestedAction }
      for (const pda of [{ warehouseId: 9 }, { warehouseId: null }]) {
        const r = await systemReceipt(receipt, context, warehouses, undefined, pda)
        assert.equal(r.error?.code, 'WAREHOUSE_SCOPE_DENIED')
        assert.equal(r.sent, undefined)
      }
      for (const pda of [null, { warehouseId: 8 }]) {
        const r = await systemReceipt(receipt, context, warehouses, undefined, pda)
        assert.equal(r.error, undefined)
        assert.deepEqual(clean(r.sent), receipt)
      }
    }
  }
})
test('own status matched disposal domain rejects cross resource/wide prefix/missing head/current scope', async () => {
  for (const [value, context, warehouses, head] of [[{ ...receipt, resourceId: 12 }, receiptContext], [{ ...receipt, resourceType: 'sale_order' }, receiptContext], [receipt, { ...receiptContext, requestedAction: 'disposal' }], [receipt, { ...receiptContext, matchedAction: 'disposal.dispose.12' }], [receipt, receiptContext, []], [receipt, receiptContext, [8], null]]) {
    const r = await systemReceipt(value, context, warehouses, head); assert.ok(r.error, 'domain guard must reject instead of sending success'); assert.equal(r.sent, undefined)
    assert.ok(r.error instanceof AppError); assert.ok(['DISPOSAL_RECEIPT_INVALID', 'WAREHOUSE_SCOPE_DENIED'].includes(r.error.code))
  }
  const legal = await systemReceipt(receipt, receiptContext); assert.equal(legal.error, undefined); assert.deepEqual(clean(legal.sent), receipt)
})
test('pending/not_found own query keeps original auth contract and does not read business detail or forge resource', async () => {
  for (const status of ['pending', 'not_found']) { const data = { status, data: null }; const r = await systemReceipt(data, { requestedAction: 'disposal.dispose.11', matchedAction: status === 'pending' ? 'disposal.dispose.11' : undefined }, []); assert.equal(r.error, undefined); assert.deepEqual(clean(r.sent), data); assert.equal(r.reads, 0) }
})
test('multiple scrap items lock all dimensions ascending before containers and batch ledger once', async () => {
  const f = fixture({ items: [item(3, 9), item(3, 3)] })
  const result = await f.service.dispose(11, operator, [8], 'original', { ...execution, scans: [scan(9), scan(3)] }); assert.equal(result.disposedValue, 20)
  const firstStock = f.events.indexOf('stock'); assert.ok(f.events.indexOf('dimension:3') < f.events.indexOf('dimension:9')); assert.ok(f.events.indexOf('dimension:9') < firstStock)
  const ledger = f.sqls.filter(q => q.sql.includes('INSERT INTO disposal_scrapped')); assert.equal(ledger.length, 1); assert.match(ledger[0].sql, /VALUES \?/); assert.equal(ledger[0].params[0].length, 2); assert.equal(ledger[0].params[0][0].length, 14)
})

test('converted old head new dispose refuses before stock, while original successful ACK skips conversion gate', async () => {
  const f=fixture({ converted:true }); await assert.rejects(f.service.dispose(11,operator,[8],'original',execution),e=>e.code==='DISPOSAL_ALREADY_CONVERTED'); assert.ok(!f.events.includes('stock')); assert.ok(!f.events.includes('commit'));
  const replay=fixture({converted:true,replay:true,state:4}); assert.deepEqual(clean(await replay.service.dispose(11,operator,[8],'original',execution)),original); assert.ok(!replay.events.includes('conversion')); assert.ok(!replay.events.includes('stock'));
})

test('来源报废参考价读取已核范围内的一个商品，以保存同一公式估值', async () => {
  const calls = []
  let price = { unit_value: '10.0000', valuation_basis: 'avg_cost' }
  const pool = { async query(sql, args) { calls.push({ sql, args }); return [price ? [price] : []] } }
  const service = load('modules/disposal/disposal.service.js', {
    '../warehouse-tasks/outbound-deduction': {}, '../../utils/readSnapshot': require('../backend/src/utils/readSnapshot'), './disposal.valuation': require('../backend/src/modules/disposal/disposal.valuation'), '../warehouse-tasks/outbound-scan-intent': scanIntent, './disposal.handling.target-guards': handlingGuards, '../../config/db': { pool }, '../../utils/AppError': AppError,
    '../../utils/qtyPrecision': precision, '../../utils/unitConversion': units, '../../utils/warehouseScope': scope, '../../utils/statusTransition': transition,
    '../../constants/documentStatusRules': status, '../../utils/pagination': { normalizePagination }, '../../utils/selfApprove': {},
    '../../utils/codeGenerator': {}, '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {}, '../../utils/operationRequest': {}, './disposal.receipt': {},
  })
  assert.deepEqual(clean(await service.getScrapValuation(3)), { unitValue: 10, basis: 'avg_cost' })
  assert.deepEqual(Array.from(calls[0].args), [3])
  assert.match(calls[0].sql, /COALESCE\(NULLIF\(p.avg_cost,0\), NULLIF\(p.cost_price,0\), p.sale_price, 0\)/)
  price = { unit_value: 0, valuation_basis: 'none' }
  assert.deepEqual(clean(await service.getScrapValuation(3)), { unitValue: 0, basis: 'none' })
  price = null
  assert.equal(await service.getScrapValuation(3), null)
})

test('无指纹的整单扫码须核本人、完整实扣及资源身份，缺少证据不能借用成功结果', async () => {
  const a = { itemId: 2, containerId: 9, qty: 0.3 }
  const b = { itemId: 1, containerId: 9, qty: 2 }
  const intent = scanIntent.outboundScanIntent([b, { ...a, qty: 0.1 }, { ...a, qty: 0.2 }])
  const scans = [a, b].map(s => ({ ...s, scanned_by: 9 }))
  for (const [type, table] of [['inventory_disposal', 'inventory_disposal_scans'], ['stock_outbound_order', 'stock_outbound_order_scans']]) {
    const row = { resource_type: type, resource_id: 11, user_id: 9, responseData: { id: 11 } }
    const replay = (saved, change = {}) => intent.matchesLegacy({ query: async (sql, args) => {
      assert.ok(sql.includes('FROM ' + table + ' WHERE ') && sql.endsWith('FOR SHARE'))
      assert.deepEqual(clean(args), [11])
      return [saved]
    } }, { ...row, ...change })
    assert.equal(await replay(scans), true)
    assert.equal(await replay(scans, { responseData: { id: 12 } }), false)
    assert.equal(await replay([]), false)
    assert.equal(await replay(scans.slice(1)), false)
    for (const delta of [{ scanned_by: 8 }, { containerId: 10 }, { itemId: 3 }, { qty: 0.31 }, { qty: 0.301 }]) {
      assert.equal(await replay([{ ...scans[0], ...delta }, scans[1]]), false)
    }
  }
})
