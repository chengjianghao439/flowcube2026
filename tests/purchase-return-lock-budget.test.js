// E1 real services with explicit SQL/engine/config boundaries. No database/app/env imports.
// The SQL fixture models a commit while waiting for PO/POI; this is not a MySQL experiment.
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const AppError = require('../backend/src/utils/AppError')
const base = path.resolve(__dirname, '../backend/src')
const unknown = []
afterEach(() => { assert.deepEqual(unknown.splice(0), []) })
function load(file, deps) {
  const filename = path.join(base, file), module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    if(name==='../purchase/purchase.cash-money'||name==='./purchase.cash-money')return require('../backend/src/modules/purchase/purchase.cash-money')
    if(name==='../../utils/cashMoney')return require('../backend/src/utils/cashMoney')
    if(name==='./purchase.edit-baseline')return require('../backend/src/modules/purchase/purchase.edit-baseline')
    if (name === './purchase.unit-guard') return require('../backend/src/modules/purchase/purchase.unit-guard')
    unknown.push(`require ${file}: ${name}`); throw Error(`Unstubbed require ${file}: ${name}`)
  } }, { filename })
  return module.exports
}
const transition = load('utils/statusTransition.js', { './AppError': AppError, './sqlIdentifier': require('../backend/src/utils/sqlIdentifier') })
const status = load('constants/documentStatusRules.js', { '../utils/AppError': AppError })
const warehouseStatus = load('constants/warehouseTaskStatus.js', { '../utils/AppError': AppError })
const scope = load('utils/warehouseScope.js', { '../config/db': {}, './AppError': AppError })
const shortReceipt = load('modules/inbound-tasks/inbound-tasks.short-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, './inbound-tasks.cost': require('../backend/src/modules/inbound-tasks/inbound-tasks.cost') })
const closeReceipt = load('modules/purchase/purchase.close-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
const qtyPrecision = require('../backend/src/utils/qtyPrecision')
const operator = { userId: 9, realName: 'fixture' }

function draftProductFixture(products, previous = []) {
  const order = { id: 81, warehouse_id: 8, supplier_id: 3, status: 1 }
  const stages = [], writes = [], checks = []
  let lines = previous
  let writesAtStart = 0
  let nextLine = 100
  const conn = {
    async beginTransaction() { writesAtStart = writes.length; stages.push('begin') },
    async rollback() { stages.push('rollback') },
    release() { stages.push('release') },
    async query(sql, args = []) {
      if (sql.includes('FROM purchase_orders WHERE')) {
        assert.match(sql, /FOR UPDATE/)
        stages.push('lock-order')
        return [[order]]
      }
      if (sql.includes('FROM inventory_warehouses')) return [[{ id: 8, is_active: 1 }]]
      if (sql.includes('FROM supply_suppliers')) return [[{ id: 3, is_active: 1 }]]
      if (/FROM (sale_order_expected_bindings|payment_records|purchase_returns)/.test(sql)) return [[]]
      if (sql.startsWith('SELECT') && sql.includes('FROM purchase_order_items')) {
        assert.equal(Number(args[0]), order.id)
        if (writes.length === writesAtStart) {
          assert.match(sql, /WHERE order_id=\? ORDER BY id FOR UPDATE/)
          stages.push('lock-lines')
        }
        return [lines]
      }
      if (sql.includes('FROM product_items')) {
        assert.match(sql, /ORDER BY id FOR SHARE/)
        if (sql.includes('is_active')) {
          assert.match(sql, /deleted_at IS NULL/)
          stages.push('lock-products')
          checks.push(Array.from(args[0]))
        } else stages.push('quantity-policy')
        return [products.filter(p => args[0].includes(p.id) && (!p.deleted_at || !sql.includes('deleted_at IS NULL')))]
      }
      if (sql.includes('FROM product_units')) return [[{ unit_name: '箱', conversion_rate: 4 }]]
      if (/^(UPDATE purchase_orders|DELETE FROM purchase_order_items|INSERT INTO purchase_order_items)/.test(sql)) {
        writes.push(sql.split(' ')[0])
        if (sql.startsWith('INSERT')) {
          lines = Array.from(args[0], row => ({
            id: nextLine++, product_id: row[1], unit: row[4], entry_unit: row[5],
            quantity: row[9], entry_qty: row[10], conversion_rate: row[11], unit_price: row[12], amount: row[13],
          }))
        }
        return [{ affectedRows: 1 }]
      }
      throw Error('未模拟采购编辑语句 ' + sql)
    },
  }
  const pool = { async getConnection() { return conn }, async query(sql) {
    assert.equal(stages.at(-1), 'release')
    if (sql.startsWith('SELECT * FROM purchase_orders')) return [[order]]
    if (sql.startsWith('SELECT * FROM purchase_order_items')) return [lines]
    assert.match(sql, /FROM (inbound_tasks|inbound_task_items|payment_records|purchase_returns)/)
    return [[]]
  } }
  const service = load('modules/purchase/purchase.service.js', {
    '../inbound-tasks/inbound-tasks.short-receipt': shortReceipt, './purchase.close-receipt': closeReceipt,
    '../../constants/purchaseOrderStatus': require('../backend/src/constants/purchaseOrderStatus'),
    '../fulfillment/fulfillment.refresh': { async captureDimensions() {}, async commitFulfillment() { stages.push('commit') } },
    '../../config/db': { pool }, '../../utils/AppError': AppError, '../../utils/codeGenerator': {},
    '../inbound-tasks/inbound-tasks.helpers': {}, '../inbound-tasks/inbound-tasks.query': { async loadInboundTaskClosureSummary() { return new Map() } },
    '../../utils/inboundThresholds': { async getInboundClosureThresholds() { return {} } },
    '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status, '../../utils/operationRequest': {},
    '../inbound-tasks/inbound-tasks.settle': {}, '../../utils/unitConversion': require('../backend/src/utils/unitConversion'),
    '../../utils/warehouseScope': scope, '../../utils/selfApprove': {}, '../../utils/pagination': {},
    '../../utils/priceReference': { async getPriceReferenceWarnings() { return [] } },
  })
  const edit = (items, options = {}) => service.update(order.id, { supplierId: 3, warehouseId: 8, items, ...options }, operator, [8])
  return { edit, order, lines: () => lines, read: () => service.findById(order.id, [8]), stages, writes, checks }
}

const originalItem = { product_id: 5, unit: '个', quantity: '8.00', entry_unit: '箱', entry_qty: '2.00', conversion_rate: '4.000000', unit_price: '1.23450000' }
const draftLine = { productId: 5, productCode: 'P5', productName: '合成商品', unit: '个', entryUnit: '箱', quantity: 2, unitPrice: 4.938 }

test('采购草稿按详情原版本保存，旧客户端兼容，同秒重建原行后旧页面不能覆盖', async () => {
  const f = draftProductFixture([{ id: 5, is_active: 1 }])
  const start = await f.edit([draftLine])
  assert.match(start.editFingerprint, /^[0-9a-f]{64}$/)
  const baseline = { expectedEditFingerprint: start.editFingerprint }
  assert.equal((await f.read()).editFingerprint, start.editFingerprint)
  const saved = await f.edit([draftLine], baseline)
  assert.notEqual(saved.editFingerprint, start.editFingerprint)
  assert.equal(saved.items[0].amount, 9.88)
  const oldWrites = f.writes.slice()
  await assert.rejects(f.edit([{ ...draftLine, quantity: 3 }], baseline), e =>
    e.statusCode === 409 && e.code === 'PURCHASE_EDIT_BASELINE_CONFLICT')
  assert.deepEqual(f.stages.slice(-5), ['begin', 'lock-order', 'lock-lines', 'rollback', 'release'])
  assert.deepEqual(f.writes, oldWrites)
  const refreshed = await f.edit([{ ...draftLine, quantity: 3 }], { expectedEditFingerprint: saved.editFingerprint })
  assert.equal(refreshed.items[0].quantity, 12)
  assert.equal(refreshed.items[0].amount, 14.81)
  f.order.status = 2
  assert.equal((await f.read()).editFingerprint, undefined)
})

test('采购草稿修改版本前复核原仓和目标仓。锁内检查税率、交期、备注和原价，使用原行号排序', async () => {
  const f = draftProductFixture([{ id: 5, is_active: 1 }])
  const { editFingerprint } = await f.edit([draftLine, { ...draftLine, quantity: 3 }])
  const oldWrites = f.writes.slice()
  const expectConflict = opts => assert.rejects(f.edit([draftLine], { expectedEditFingerprint: editFingerprint, ...opts }),
    e => e.statusCode === 409 && e.code === 'PURCHASE_EDIT_BASELINE_CONFLICT')
  f.lines().reverse()
  assert.equal((await f.read()).editFingerprint, editFingerprint)
  for (const [target, field, changed] of [
    [f.order, 'expected_date', '2040-02-29'], [f.order, 'tax_rate', '0.13'], [f.order, 'tax_included', 1],
    [f.order, 'remark', '另改'], [f.order, 'supplier_id', 7], [f.lines()[0], 'remark', '补注'],
    [f.lines()[0], 'unit_price', '1.23450001'], [f.lines()[0], 'entry_unit', '包'], [f.lines()[1], 'entry_qty', '1.00'],
  ]) {
    const before = target[field]
    target[field] = changed
    await expectConflict()
    target[field] = before
  }
  for (const [scopeWarehouseIds, warehouseId] of [[[9], 9], [[8], 9]]) {
    await assert.rejects(f.edit([draftLine], { scopeWarehouseIds, warehouseId, expectedEditFingerprint: 'f'.repeat(64) }),
      e => e.statusCode === 403 && e.code === 'WAREHOUSE_SCOPE_DENIED')
  }
  assert.deepEqual(f.writes, oldWrites)
})

test('编辑采购先锁单与原行，再批量锁商品。停用、软删或不存在的替换行不得删除旧明细', async () => {
  for (const [bad, statusCode] of [[{ id: 6, is_active: 0 }, 400], [{ id: 6, is_active: 1, deleted_at: 1 }, 404], [null, 404]]) {
    const f = draftProductFixture(bad ? [bad] : [], [originalItem])
    await assert.rejects(f.edit([{ ...draftLine, productId: 6 }]), e => e.statusCode === statusCode)
    assert.deepEqual(f.checks, [[6]])
    assert.deepEqual(f.writes, [])
    assert.deepEqual(f.stages.slice(-2), ['rollback', 'release'])
  }
})
test('停用旧商品只保留原样行，不能重复借用、改量、改价或换单位', async () => {
  for (const items of [[draftLine, draftLine], [{ ...draftLine, quantity: 3 }], [{ ...draftLine, unitPrice: 5 }],
    [{ ...draftLine, entryUnit: '个', quantity: 8, unitPrice: 1.2345 }]]) {
    const f = draftProductFixture([{ id: 5, is_active: 0 }], [originalItem])
    await assert.rejects(f.edit(items), e => e.statusCode === 400)
    assert.deepEqual(f.writes, [])
  }
})
test('保留停用原行可同时选启用商品，重复商品只做一次批量状态核验，折算和金额沿用原规则', async () => {
  const f = draftProductFixture([{ id: 5, is_active: 0 }, { id: 8, is_active: 1 }], [originalItem])
  const other = { ...draftLine, productId: 8, entryUnit: '个', quantity: 3, unitPrice: 1.5 }
  const saved = await f.edit([other, draftLine, other])
  assert.deepEqual(f.checks, [[5, 8]])
  assert.deepEqual(f.stages.slice(0, 5), ['begin', 'lock-order', 'lock-lines', 'lock-products', 'quantity-policy'])
  assert.deepEqual(f.stages.slice(-2), ['commit', 'release'])
  assert.deepEqual(f.writes, ['UPDATE', 'DELETE', 'INSERT', 'UPDATE'])
  assert.deepEqual(Array.from(saved.items, i => [i.productId, i.quantity, i.unitPrice, i.amount]), [[8, 3, 1.5, 4.5], [5, 8, 1.2345, 9.88], [8, 3, 1.5, 4.5]])
})
test('停用商品的多条旧明细可重排，缺历史录入单位和录入量时沿用基本单位，不合并重复行', async () => {
  const legacy = { product_id: 5, unit: '个', quantity: '2.00', entry_unit: null, entry_qty: null, unit_price: '3.00000000' }
  const f = draftProductFixture([{ id: 5, is_active: 0 }], [originalItem, legacy, legacy])
  const oldLine = { ...draftLine, entryUnit: null, quantity: 2, unitPrice: 3 }
  const saved = await f.edit([oldLine, draftLine, oldLine])
  assert.deepEqual(f.checks, [[5]])
  assert.deepEqual(Array.from(saved.items, i => [i.entryUnit, i.entryQty, i.amount]), [['个', 2, 6], ['箱', 2, 9.88], ['个', 2, 6]])
})

function linkedInboundFixture(t, warehouseId, audited = false) {
  const { db } = require('./helpers/changeRecordsActivityScope').activityPurchaseFixture(t)
  db.exec(`
    ALTER TABLE inbound_tasks ADD COLUMN task_no;
    ALTER TABLE inbound_tasks ADD COLUMN submitted_at;
    UPDATE inbound_tasks SET deleted_at=1 WHERE id<>11;
    UPDATE inbound_tasks SET task_no='IT-LINKED' WHERE id=11;
  `)
  db.prepare('UPDATE inbound_tasks SET warehouse_id=?, status=?, audit_status=? WHERE id=11').run(warehouseId, audited ? 4 : 1, Number(audited))
  if (!audited) db.exec('UPDATE inbound_task_items SET received_qty=0,putaway_qty=0 WHERE task_id=11')
  const stages = []
  const conn = {
    async beginTransaction() { stages.push('begin') }, async rollback() { stages.push('rollback') }, release() {},
    async query(sql, args = []) {
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') { stages.push('rc'); return [[]] }
      if (sql.includes('sale_order_expected_bindings')) return [[]]
      if (sql.includes('DELETE FROM inbound_task_items')) { stages.push('remove-item'); return [{ affectedRows: 1 }] }
      if (sql.includes('FROM inbound_tasks FORCE INDEX')) {
        assert.match(sql, /ORDER BY id FOR UPDATE/)
        assert.deepEqual(Array.from(args[0]), [11])
        stages.push('lock-task')
      }
      if (sql.includes('AS pending')) assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
      assert.match(sql, /^\s*SELECT/)
      const read = sql.replace(' FORCE INDEX (PRIMARY)', '').replace(' FOR UPDATE', '').replace('<=>', 'IS')
      return [db.prepare(read).all(...args.flat())]
    },
  }
  const purchase = load('modules/purchase/purchase.service.js', {
    '../inbound-tasks/inbound-tasks.short-receipt': shortReceipt, './purchase.close-receipt': closeReceipt,
    '../../constants/purchaseOrderStatus': require('../backend/src/constants/purchaseOrderStatus'),
    '../fulfillment/fulfillment.refresh': { async commitFulfillment() { stages.push('commit') } },
    '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/AppError': AppError,
    '../../utils/codeGenerator': {}, '../inbound-tasks/inbound-tasks.helpers': { async appendInboundEvent() { stages.push('event') } },
    '../inbound-tasks/inbound-tasks.query': {}, '../../utils/inboundThresholds': {},
    '../../utils/statusTransition': {
      async lockStatusRow() { stages.push('lock-po'); return { id:31, warehouse_id:8, status:2 } },
      async compareAndSetStatus(_db, { table }) { stages.push(table) },
    },
    '../../constants/documentStatusRules': status, '../../utils/operationRequest': {
      async beginResourceOperationRequest() { return { enabled: false, replay: false } }, async completeOperationRequest() {},
    },
    '../inbound-tasks/inbound-tasks.settle': { async recomputePurchasePayable() { stages.push('payable') } },
    '../../utils/unitConversion': {}, '../../utils/warehouseScope': scope, '../../utils/selfApprove': {}, '../../utils/pagination': {}, '../../utils/priceReference': {},
  })
  return { purchase, stages }
}

test('采购错挂异仓收货草稿不得撤回或级联取消，原锁序和同仓取消保留', async t => {
  for (const method of ['cancel','withdrawConfirm']) {
    for (const ids of [[8],[8,9],null]) {
      const f = linkedInboundFixture(t, 9)
      await assert.rejects(f.purchase[method](31, operator, ids), error => {
        assert.equal(error.code, ids?.length === 1 ? 'WAREHOUSE_SCOPE_DENIED' : 'PURCHASE_INBOUND_WAREHOUSE_MISMATCH')
        assert.doesNotMatch(error.message, /IT-LINKED/)
        return true
      })
      assert.deepEqual(f.stages, ['rc','begin','lock-task','lock-po','rollback'])
    }
  }
  const own = linkedInboundFixture(t, 8)
  await own.purchase.cancel(31, operator, [8])
  assert.deepEqual(own.stages, ['rc','begin','lock-task','lock-po','remove-item','inbound_tasks','event','purchase_orders','commit'])
  const withdrawn = linkedInboundFixture(t, 8)
  await assert.rejects(withdrawn.purchase.withdrawConfirm(31, operator, [8]), /IT-LINKED/)
})

test('错挂已审核收货不得触发采购短装关单或重算应付，同仓通过且不反锁任务', async t => {
  for (const ids of [[8],[8,9],null]) {
    const f = linkedInboundFixture(t, 9, true)
    await assert.rejects(f.purchase.closeRemaining(31, operator, ids), { code: 'PURCHASE_INBOUND_WAREHOUSE_MISMATCH' })
    assert.deepEqual(f.stages, ['rc','begin','lock-po','rollback'])
  }
  const own = linkedInboundFixture(t, 8, true)
  await own.purchase.closeRemaining(31, operator, [8])
  assert.deepEqual(own.stages, ['rc','begin','lock-po','payable','purchase_orders','commit'])
})
const input = { supplierId: 4, supplierName: 'fixture', warehouseId: 8, warehouseName: 'fixture', purchaseOrderId: 10, purchaseOrderNo: 'PO10', operator, scopeWarehouseIds: [8], items: [{ sourceItemId: 101, productId: 3, productName: 'fixture', quantity: 3, unitPrice: 99, unit: '个' }] }
function fixture({ verified = true, photographed = true, waitBudget = false, legacy = false, orphan = false, driftPR = false, driftWT = false, pendingCancel = false, tasks, wrongPOWarehouse = false, replayData, sourceRead, shipReplay, reserveFailure } = {}) {
  const events = [], sqls = [], moves = [], inserts = [], cancelOptions = [], poLockIds = [], headroomInputs = []
  let isolation = 'RR', pendingRC = false, returned = 0
  const po = { id: 10, order_no: 'PO10', supplier_id: 4, supplier_name: 'fixture', warehouse_id: wrongPOWarehouse ? 9 : 8, status: 2, total_amount:120 }
  const pr = { id: 11, return_no: 'PR11', purchase_order_id: legacy ? null : 10, purchase_order_no: legacy ? '历史文本' : 'PO10', supplier_id: 4, warehouse_id: 8, status: 2, total_amount: 8 }
  const pri = [{ id: 21, return_id: 11, purchase_item_id: legacy && !orphan ? null : 101, product_id: 3, product_name: 'fixture', quantity: 2, unit_price: 4, unit:'个',amount:8 }]
  const createdRows=[],createdItems=[]
  const wt = tasks || [{ id: 31, task_no: 'WT31', task_type: 'purchase_return', return_id: 11, sale_order_id: null, status: 6, warehouse_id: 8 }]
  const conn = {
    beginTransaction: async () => { isolation = pendingRC ? 'RC' : 'RR'; pendingRC = false; events.push(`begin:${isolation}`) },
    commit: async () => events.push('commit'), rollback: async () => events.push('rollback'), release: () => events.push('release'),
    query: async (sql, args = []) => {
      sqls.push(sql)
      if (sql.includes('FROM product_items')) {
        if (sql.includes('allow_decimal_qty')) {
          assert.match(sql, /ORDER BY id FOR SHARE/)
          assert.deepEqual(Array.from(args[0]), [3])
          return [[{ id: 3, code: 'P3', name: 'fixture', allow_decimal_qty: 0 }]]
        }
        return [[{ id: 3, avg_cost: 4, cost_price: 4 }]]
      }
      if (sql.includes('sale_order_expected_bindings')) return [[]]
      if (sql.startsWith('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')) { pendingRC = true; events.push('nextRC'); return [{}] }
      if (sourceRead && sql.includes('AS received_qty') && sql.includes('AS returned_qty') && sql.includes('FROM purchase_order_items poi')) {
        assert.match(sql, /FROM inbound_task_items iti/)
        assert.match(sql, /FROM purchase_return_items pri/)
        assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
        events.push('source')
        return sourceRead(sql, args)
      }
      if (sql.includes('FROM purchase_orders')) {
        if (/FOR UPDATE|FOR SHARE/.test(sql)) { events.push(sql.includes('FOR UPDATE') ? 'PO:X' : 'PO:S'); poLockIds.push(Number(args[0])); if (waitBudget) returned = 8 }
        return [[{ ...po, id: typeof args[0] === 'number' ? args[0] : 10 }]]
      }
      if (sql.includes('FROM purchase_order_items')) {
        if (sql.includes('FOR UPDATE')) { events.push('POI'); if (waitBudget) returned = 8 }
        return [[101, 102].map(id => ({ id, product_id: 3, order_id: 10, unit_price: id === 101 ? 4 : 8, unit:'个',amount:id===101?40:80, quantity: 10, received_qty: 10, returned_qty: isolation === 'RC' && pr.status !== 4 ? returned : 0 }))]
      }
      if (sql.includes('FROM purchase_returns')) {
        if (sql.includes('SUM(')) return [[{ totalAmount: 8, returnedAmount: 0 }]]
        if (sql.includes('FOR UPDATE')) events.push('PR')
        if(/WHERE (?:pr\.)?purchase_order_id/.test(sql))return [[pr,...createdRows].filter(r=>sql.includes('status<>4')?r.status!==4:sql.includes('status=3')?r.status===3:true).map(r=>({...r}))]
        return [[{ ...pr, purchase_order_id: driftPR && sql.includes('FOR UPDATE') ? 20 : pr.purchase_order_id }]]
      }
      if (sql.includes('FROM purchase_return_items')) {
        if (sql.includes('SUM(')) return [[{ totalAmount: 8 }]]
        const rows=sql.includes('JOIN purchase_returns')?[...pri,...createdItems].filter(i=>[pr,...createdRows].find(r=>r.id===i.return_id)?.status!==4):[...pri,...createdItems].filter(i=>i.return_id===Number(args[0]))
        return [rows.map(item => ({ ...item, source_item_id: item.purchase_item_id, source_order_id: 10, source_product_id: 3 }))]
      }
      if (sql.includes('FROM inventory_containers') && sql.includes('locked_by_task_id = ?')) {
        assert.match(sql, /FOR SHARE/)
        assert.deepEqual(Array.from(args), [31])
        return [[{ id: 61, barcode: 'I61' }, { id: 62, barcode: 'I62' }]]
      }
      if (sql.includes('FROM warehouse_task_return_verifications')) {
        assert.match(sql, /FOR SHARE/)
        assert.deepEqual(Array.from(args), [31])
        events.push('verify-boxes')
        return [(verified ? [61, 62] : [61]).map(container_id => ({ container_id }))]
      }
      if (sql.includes('FROM warehouse_task_ship_photos')) {
        assert.match(sql, /FOR SHARE/)
        assert.deepEqual(Array.from(args), [31])
        events.push('verify-photo')
        return [[{ cnt: photographed ? 1 : 0 }]]
      }
      if (sql.includes('FROM inventory_containers')) return [[{ globalQty: 0 }]]
      if (sql.includes('FROM warehouse_tasks')) {
        if (sql.includes('FOR UPDATE')) events.push('WT')
        if (sql.includes('WHERE id')) return [[{ ...wt.find(t => t.id === Number(args[0])), return_id: driftWT ? 12 : 11 }]]
        return [sql.includes('LIMIT 1') ? [wt.at(-1)] : wt.map(t => ({ ...t }))]
      }
      if (sql.includes('FROM warehouse_task_items')) return [[{ id: 41, task_id: 31, purchase_return_item_id: 21, product_id: 3, product_name: 'fixture', picked_qty: 2, required_qty: 2, unit_price: 4, return_item_id: 21, return_id: 11, return_product_id: 3, return_quantity: 2 }]]
      if(sql.startsWith('SELECT iti.purchase_item_id AS id'))return [[{id:101,quantity:10},{id:102,quantity:10}]]
      if (sql.includes('FROM inbound_task_items')) {
        if (sql.includes('receivedTotal')) return [[{ receivedTotal: 2 }]]
        if (sql.includes('AS pending')) return [[{ pending: 0 }]]
        if (sql.includes('AS received')) return [[{ received: 2 }]]
        return [[20, 10].map(id => ({ id, purchase_order_id: id, purchase_item_id: id * 10, product_id: 3, source_item_id: id * 10, source_order_id: id, source_product_id: 3 }))]
      }
      if (sql.includes('FROM inbound_tasks')) return [[{ id: 7, task_no: 'IT7', status: 2, warehouse_id: 8 }]]
      if (sql.includes('FROM sale_purchase_bindings')) return [[{ count: 0 }]]
      if (sql.includes('FROM payment_records')) return [[{ id:51,type:1,order_id:10,order_no:'PO10',total_amount:120,paid_amount:0,balance:120 }]]
      if(sql.includes('UPDATE purchase_returns SET cash_execution_basis')){createdRows.find(r=>r.id===args[1]).cash_execution_basis=JSON.parse(args[0]);return [{affectedRows:1}]}
      if (sql.includes('UPDATE purchase_returns')) { pr.status = args[0]; events.push('PR:status'); return [{ affectedRows: 1 }] }
      if (sql.includes('UPDATE inbound_tasks')) { events.push('IT:status'); return [{ affectedRows: 1 }] }
      if (sql.includes('INSERT INTO purchase_returns')) { const id=12+createdRows.length;createdRows.push({id,return_no:args[0],supplier_id:args[1],warehouse_id:args[3],purchase_order_id:args[5],purchase_order_no:args[6],total_amount:args[7],status:1});inserts.push(args);return [{insertId:id}] }
      if (sql.includes('INSERT INTO purchase_return_items')) { const id=22+createdItems.length;createdItems.push({id,return_id:args[0],purchase_item_id:args[1],product_id:args[2],unit:args[8],quantity:args[10],unit_price:args[13],amount:args[14]});inserts.push(args);return [{insertId:id}] }
      if (/INSERT|UPDATE|DELETE/.test(sql)) return [{ affectedRows: 1 }]
      unknown.push(`SQL ${sql}`); throw Error(`Unexpected SQL ${sql}`)
    },
  }
  const commitFulfillment = async actual => { assert.equal(actual, conn); await conn.commit() }
  const request = { beginCreationOperationRequest: async actual => { assert.equal(actual, conn); return { replay: false } }, beginResourceOperationRequest: async actual => { assert.equal(actual, conn); return { replay: false } }, completeOperationRequest: async actual => assert.equal(actual, conn) }
  const locksPath = 'modules/returns/returns.purchase-lock.js'
  if (shipReplay) request.beginResourceOperationRequest = async actual => {
    assert.equal(actual, conn)
    return { replay: true, responseData: shipReplay }
  }
  if (replayData) request.beginCreationOperationRequest = async actual => {
    assert.equal(actual, conn)
    return { id: 41, replay: true, responseData: replayData }
  }
  const locks = fs.existsSync(path.join(base, locksPath)) ? load(locksPath, { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope, '../../utils/statusTransition': transition }) : {}
  const taskSvc = { createForPurchaseReturn: async data => { assert.equal(data.conn, conn); events.push('createWT'); return { taskId: 31, taskNo: 'WT31' } }, cancel: async (id, opts) => { cancelOptions.push(opts); assert.equal(opts.conn, conn); const task = wt.find(t => t.id === id); if (pendingCancel) task.cancel_requested_at = 'pending'; else task.status = 8 } }
  const returnEvents = { RETURN_EVENT: {}, record: async actual => assert.equal(actual, conn) }
  const returnHelpers = {
    genNo: async () => 'PR11',
    assertReturnPaymentHeadroom: async (actual, data) => { assert.equal(actual, conn); headroomInputs.push(data) },
    adjustPaymentRecordForReturn: async () => events.push('AP'),
  }
  const shipment = load('modules/returns/returns.shipment-command.js', {
    '../../utils/AppError': AppError, '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status,
    '../../constants/returnTaskStatus': require('../backend/src/constants/returnTaskStatus'), '../../engine/containerEngine': {},
    '../../utils/requestContext': { getRequestId: () => null }, './return-events.service': returnEvents, './returns.helpers': returnHelpers,
    '../../utils/costBasis': require('../backend/src/utils/costBasis'),
  })
  const returns = load('modules/returns/returns-purchase.service.js', {
    './returns.create-receipt': load('modules/returns/returns.create-receipt.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope }),
    '../refunds/supplier-refunds.pr-gate': { assertNoPendingRefund: async () => { events.push('refund'); return { received: false } } },
    '../../config/db': { pool: { getConnection: async () => conn, query: sourceRead } }, '../../utils/AppError': AppError,
    '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status,
    '../../constants/purchaseOrderStatus': require('../backend/src/constants/purchaseOrderStatus'),
    './return-events.service': returnEvents, './returns.shipment-command': shipment,
    '../../constants/warehouseTaskStatus': warehouseStatus, '../../utils/requestContext': { getRequestId: () => null }, '../../utils/operationRequest': request,
    './returns.helpers': returnHelpers,
    '../../utils/warehouseScope': scope, '../../utils/unitConversion': { foldEntryItems: async (_conn, items) => items.map(i => ({ ...i, entryQty: i.quantity, conversionRate: 1 })) }, '../../utils/pagination': {},
    './returns.purchase-lock': locks, '../warehouse-tasks/warehouse-tasks.service': taskSvc, '../../utils/qtyPrecision': qtyPrecision,
    '../../engine/reservationEngine': { reserve: async actual => { assert.equal(actual, conn); events.push('reserve'); if (reserveFailure) throw reserveFailure }, releaseByRef: async actual => { assert.equal(actual, conn); events.push('release') } },
  })
  const ship = load('modules/warehouse-tasks/warehouse-tasks.ship.js', {
    './warehouse-tasks.shipment-picks': require('../backend/src/modules/warehouse-tasks/warehouse-tasks.shipment-picks'),
    '../disposal/disposal.handling.target-guards': {}, // purchase_return has no SO/link; H3 exercised separately
    '../sale/sale.credit': { assertCreditWithinLimit: async () => null },
    '../logistics/logistics.direct-closure': { assertTaskDirectWaybillClosure: async () => ({ ready: true }) },
    './strategies/ship-strategies': require('../backend/src/modules/warehouse-tasks/strategies/ship-strategies'),
    '../../utils/qtyPrecision': qtyPrecision,

    '../fulfillment/fulfillment.refresh': { commitFulfillment }, '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/AppError': AppError,
    '../../engine/inventoryEngine': { MOVE_TYPE: {}, moveStock: async (actual, item) => { assert.equal(actual, conn); events.push('inventory'); moves.push(item) } },
    '../../engine/containerEngine': { unlockContainersByTask: async () => {} }, '../../utils/statusTransition': transition, '../../utils/creditExposure': {}, '../credit-overrides/credit-overrides.service': { hasApprovedOverride: async () => { throw Error('purchase return must not request sale credit approval') } }, '../../constants/warehouseTaskStatus': warehouseStatus,
    './warehouse-task-events.service': { WT_EVENT: {}, record: async () => {} }, '../../utils/operationRequest': request, '../sale/sale.contracts': {},
    './warehouse-tasks.helpers': { ...require('./helpers/offlineWarehouseChecks'), assertTaskPickScanClosure: async () => [61,62].map(cid => ({ cid, item_id:41, product_id:3, barcode:'I'+cid, qty:1 })), logSideEffectFailure: () => {} }, './warehouse-tasks.query': {},
    '../returns/returns.purchase-lock': locks, '../returns/returns.shipment-command': shipment,
  })
  const sources = load('modules/inbound-tasks/inbound-purchase-source.js', { '../../utils/AppError': AppError, '../../utils/warehouseScope': scope })
  // These source additions are explicit boundaries; unknown imports/SQL still fail closed.
  const editRules = require('../backend/src/modules/inbound-tasks/inbound-tasks.edit-rules')
  const reprintSource = load('modules/print-jobs/print-jobs.reprint-source.js', { '../../utils/AppError': AppError })
  const unexpectedReprint = () => { throw Error('Reprint is outside the purchase-return lock fixture') }
  const createReceipt = load('modules/inbound-tasks/inbound-tasks.create-receipt.js', {
    '../../utils/AppError': AppError, './inbound-tasks.edit-rules': editRules,
  })
  const inbound = load('modules/inbound-tasks/inbound-tasks.command.js', {
    '../warehouse-tasks/warehouse-scan-intent': require('../backend/src/modules/warehouse-tasks/warehouse-scan-intent'),
    '../fulfillment/fulfillment.refresh': { commitFulfillment }, '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/qtyPrecision': {}, '../../utils/AppError': AppError,
    '../../engine/containerEngine': {}, '../print-jobs/print-jobs.service': {}, './inbound-tasks.helpers': { ...sources, appendInboundEvent: async () => {} }, '../../config/env': {},
    '../../utils/warehouseScope': scope, './inbound-tasks.status': {}, './inbound-tasks.putaway': { tryFinishTask: async () => events.push('finish') }, './inbound-tasks.query': {},
    '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status, '../../utils/operationRequest': request,
    '../print-jobs/print-jobs.reprint-source': reprintSource,
    '../print-jobs/print-jobs.reprint-intent': { beginReprintIntent: unexpectedReprint, completeReprintIntent: unexpectedReprint },
    './inbound-tasks.create-receipt': createReceipt, './inbound-tasks.edit-rules': editRules,
  })
  const purchase = load('modules/purchase/purchase.service.js', {
    '../inbound-tasks/inbound-tasks.short-receipt': shortReceipt, './purchase.close-receipt': closeReceipt,
    '../../constants/purchaseOrderStatus': require('../backend/src/constants/purchaseOrderStatus'),
    '../fulfillment/fulfillment.refresh': { commitFulfillment }, '../../config/db': { pool: {
      getConnection: async () => conn,
      query: async () => { throw Error('POOL_REENTRY: 采购事务不得重复借连接') },
    } }, '../../utils/AppError': AppError,
    '../../utils/codeGenerator': {}, '../inbound-tasks/inbound-tasks.helpers': {}, '../inbound-tasks/inbound-tasks.query': {}, '../../utils/inboundThresholds': {},
    '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status, '../../utils/operationRequest': request,
    '../inbound-tasks/inbound-tasks.settle': { recomputePurchasePayable: async (actual, _id, opts) => { assert.equal(actual, conn); events.push(`settle:${opts?.sourceReadMode}`) } },
    '../../utils/unitConversion': {}, '../../utils/warehouseScope': scope, '../../utils/selfApprove': {}, '../../utils/pagination': {}, '../../utils/priceReference': {},
  })
  return { returns, ship, inbound, purchase, conn, events, sqls, moves, inserts, cancelOptions, pr, pri, po, poLockIds, headroomInputs }
}
test('采退旧键按原回执、原退单与关联采购单验仓，无来源仍允许合法重放', async () => {
  for (const [change, expected] of [
    [{}, null], [{ source_id: null, order_id: null, order_warehouse_id: null }, null],
    [{ warehouse_id: 9 }, 'WAREHOUSE_SCOPE_DENIED'], [{ order_warehouse_id: 9 }, 'WAREHOUSE_SCOPE_DENIED'],
    [{ order_id: null }, 'RETURN_CREATE_RECEIPT_INVALID'], [{ return_no: 'PR99' }, 'RETURN_CREATE_RECEIPT_INVALID'],
  ]) {
    const responseData = { id: 11, returnNo: 'PR11' }
    const f = fixture({ replayData: responseData })
    const query = f.conn.query
    f.conn.query = async (sql, args) => {
      if (sql.includes('FROM operation_requests')) {
        assert.match(sql, /WHERE id=\? FOR SHARE$/)
        assert.equal(args[0], 41)
        return [[{ resource_type: 'purchase_return', resource_id: 11 }]]
      }
      if (sql.includes('FROM purchase_returns r')) {
        assert.match(sql, /WHERE r.id=\? FOR SHARE NOWAIT$/)
        assert.equal(args[0], 11)
        return [[{ id: 11, return_no: 'PR11', warehouse_id: 8, source_id: 10, order_id: 10, order_warehouse_id: 8, ...change }]]
      }
      return query(sql, args)
    }
    const action = f.returns.createPR({ ...input, requestKey: 'same-key' })
    if (expected) await assert.rejects(action, e => e.code === expected)
    else assert.equal(await action, responseData)
    assert.deepEqual(f.events, ['nextRC', 'begin:RC', 'rollback', 'release'])
    assert.equal(f.inserts.length, 0)
  }
})
function approvalFixture({ amount = 150, threshold = '100', fail = false, price = 1 } = {}) {
  const f = fixture()
  Object.assign(f.po, { status: 1, total_amount: amount })
  const query = f.conn.query, changes = []
  f.conn.query = async (sql, args) => {
    if (sql.includes('FROM purchase_order_items')) return [[{ unit_price: price }]]
    if (sql.includes('FROM sys_settings')) {
      assert.match(sql, /WHERE key_name='purchase_approval_threshold' LIMIT 1 FOR SHARE$/)
      f.events.push('threshold')
      if (fail) throw Error('SETTING_UNAVAILABLE')
      return [[{ value: threshold }]]
    }
    if (sql.startsWith('UPDATE purchase_orders')) changes.push(args[0])
    return query(sql, args)
  }
  return { ...f, changes }
}
test('采购提交锁单后在同一连接当前读审批阈值，严格大于才送审，零仍关闭审批', async () => {
  for (const [amount, threshold, expected] of [[150, '100', 5], [100, '100', 2], [150, '0', 2]]) {
    const f = approvalFixture({ amount, threshold })
    const result = await f.purchase.confirm(10, operator, [8])
    assert.deepEqual({ ...result }, { needApproval: expected === 5, status: expected, approved: expected === 2 })
    assert.deepEqual(f.changes, [Number(expected === 5), expected])
    assert.deepEqual(f.events, ['begin:RR', 'PO:X', 'threshold', 'commit', 'release'])
  }
})
test('采购提交保留验仓和零单价前置拒绝，阈值读取失败则回滚，不得按免审放行', async () => {
  for (const [opts, allowed, expected] of [[{}, [], 'WAREHOUSE_SCOPE_DENIED'], [{ price: 0 }, [8], 'PURCHASE_ZERO_PRICE_NOT_ALLOWED'], [{ fail: true }, [8], 'SETTING_UNAVAILABLE']]) {
    const f = approvalFixture(opts)
    await assert.rejects(f.purchase.confirm(10, operator, allowed), e => (e.code || e.message) === expected)
    assert.deepEqual(f.changes, [])
    assert.deepEqual(f.events, ['begin:RR', 'PO:X', ...(opts.fail ? ['threshold'] : []), 'rollback', 'release'])
  }
})
test('create waits accurate PO then reads committed return budget using next-transaction RC, never SESSION', async () => {
  const f = fixture({ waitBudget: true })
  await assert.rejects(f.returns.createPR(input), e => e.statusCode === 409)
  assert.ok(f.events.indexOf('nextRC') < f.events.indexOf('begin:RC'))
  assert.ok(f.events.indexOf('PO:X') < f.events.indexOf('POI'))
  assert.equal(f.inserts.length, 0); assert.ok(!f.sqls.some(s => /SESSION|GLOBAL/.test(s)))
})
test('historical exact PO ID with missing optional order number keeps valid original confirmation', async () => {
  for (const orderNo of [null, '']) {
    const f = fixture()
    f.pr.status = 1
    f.pr.purchase_order_no = orderNo
    await f.returns.confirmPR(11, operator, [8])
    assert.ok(f.events.indexOf('PO:S') < f.events.indexOf('PR'))
    assert.ok(f.events.includes('createWT')); assert.ok(f.events.includes('commit'))
  }
  const mismatch = fixture()
  mismatch.pr.status = 1
  mismatch.pr.purchase_order_no = 'OTHER'
  await assert.rejects(mismatch.returns.confirmPR(11, operator, [8]), e => e.code === 'PURCHASE_RETURN_SOURCE_INVALID')
  assert.ok(!mismatch.events.includes('createWT'))
})
test('same SKU different source lines retain exact original prices and folded base quantities', async () => {
  const f = fixture()
  await f.returns.createPR({ ...input, items: [101, 102].map(sourceItemId => ({ ...input.items[0], sourceItemId, quantity: 1 })) })
  assert.equal(f.inserts[0][7], 12)
  assert.deepEqual(f.inserts.slice(1).map(args => args[13]), [4, 8])
  assert.ok(f.events.includes('PO:X'))
  await f.conn.beginTransaction(); assert.equal(f.events.at(-1), 'begin:RR')
})
test('confirm rejects PR source drift after PO wait before task or status writes', async () => {
  const f = fixture({ driftPR: true }); f.pr.status = 1
  await assert.rejects(f.returns.confirmPR(11, operator, [8]), e => e.code === 'PURCHASE_RETURN_SOURCE_CHANGED')
  assert.ok(!f.events.includes('createWT')); assert.ok(!f.events.includes('PR:status'))
})
test('legacy text-only original reference remains, but linked item without accurate PO fails closed', async () => {
  const old = fixture({ legacy: true }); old.pr.status = 1
  await old.returns.confirmPR(11, operator, [8]); assert.ok(old.events.includes('createWT')); assert.ok(!old.events.includes('PO:S'))
  const dirty = fixture({ legacy: true, orphan: true }); dirty.pr.status = 1
  await assert.rejects(dirty.returns.confirmPR(11, operator, [8]), e => e.code === 'PURCHASE_RETURN_SOURCE_INVALID')
})
test('source PO scope and supplier/POI identity remain enforced after locks', async () => {
  const f = fixture({ wrongPOWarehouse: true }); f.pr.status = 1
  await assert.rejects(f.returns.confirmPR(11, operator, [8]), e => e.statusCode === 403 || e.code === 'PURCHASE_RETURN_SOURCE_INVALID')
  const dirty = fixture(); dirty.pr.status = 1; dirty.pri[0].product_id = 4
  await assert.rejects(dirty.returns.confirmPR(11, operator, [8]), e => e.code === 'PURCHASE_RETURN_SOURCE_INVALID')
})
test('cancel checks ALL current WT including older shipped anomaly before PR cancellation', async () => {
  const f = fixture({ tasks: [{ id: 30, return_id: 11, task_type: 'purchase_return', status: 7, warehouse_id: 8 }, { id: 31, return_id: 11, task_type: 'purchase_return', status: 2, warehouse_id: 8 }] })
  await assert.rejects(f.returns.cancelPR(11, operator, [8]), e => e.code === 'PURCHASE_RETURN_TASK_INVALID')
  assert.ok(!f.events.includes('PR:status')); assert.equal(f.cancelOptions.length, 0)
})
test('pending physical return keeps confirmed PR budget; same connection/scope/operator reach original WT cancel', async () => {
  const f = fixture({ pendingCancel: true })
  const result = await f.returns.cancelPR(11, operator, [8])
  assert.equal(result?.pendingCancel, true); assert.ok(!f.events.includes('PR:status'))
  assert.equal(f.cancelOptions[0].operator, operator); assert.deepEqual(f.cancelOptions[0].scopeWarehouseIds, [8])
  assert.equal(f.cancelOptions[0].purchaseReturnId, 11)
  assert.deepEqual(f.events.filter(e => ['PO:S', 'PR', 'WT'].includes(e)).slice(0, 3), ['PO:S', 'PR', 'WT'])
})
test('ship uses original PO S -> PR -> WT and authoritative current WTI/PRI instead of controller amount', async () => {
  const f = fixture()
  await f.ship.ship(31, operator, { saleOrderId: null, warehouseId: 9, totalAmount: 999, items: [{ productId: 3, quantity: 9, unitPrice: 999 }] }, { scopeWarehouseIds: [8] })
  assert.deepEqual(f.events.filter(e => ['PO:S', 'PR', 'WT', 'verify-boxes', 'verify-photo', 'inventory'].includes(e)), ['PO:S', 'PR', 'WT', 'verify-boxes', 'verify-photo', 'inventory'])
  assert.equal(f.moves[0].warehouseId, 8); assert.equal(f.moves[0].quantity ?? f.moves[0].qty, 2); assert.equal(f.moves[0].unitPrice, 4)
  const begin = f.sqls.findIndex(sql => sql.includes('FOR UPDATE') && sql.includes('warehouse_tasks'))
  assert.ok(f.sqls.slice(0, begin).filter(sql => !sql.includes('warehouse_tasks')).every(sql => /FOR SHARE|FOR UPDATE/.test(sql) || sql.includes('purchase_returns') && !sql.includes('FOR UPDATE')))
})
test('采购退货出库漏核任一箱或缺少拍照时回滚，禁止扣库存和冲应付', async () => {
  for (const [options, code] of [[{ verified: false }, 'RETURN_BOXES_UNVERIFIED'], [{ photographed: false }, 'SHIP_PHOTO_REQUIRED']]) {
    const f = fixture(options)
    await assert.rejects(f.ship.ship(31, operator, { saleOrderId: null }, { scopeWarehouseIds: [8], pdaWarehouseId: 8 }),
      e => e.statusCode === 409 && e.code === code)
    assert.deepEqual(f.moves, [])
    assert.equal(f.events.includes('AP'), false)
    assert.equal(f.events.includes('commit'), false)
    assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
  }
})
test('ship WT/PR drift is rejected before stock movement', async () => {
  const f = fixture({ driftWT: true })
  await assert.rejects(f.ship.ship(31, operator, { saleOrderId: null, warehouseId: 8, totalAmount: 8, items: [{ productId: 3, quantity: 2, unitPrice: 4 }] }, { scopeWarehouseIds: [8] }), e => e.code === 'PURCHASE_RETURN_SOURCE_CHANGED')
  assert.equal(f.moves.length, 0)
})
test('closeReceiving locks accurate source POs sorted after IT and before status/settlement', async () => {
  const f = fixture()
  await f.inbound.closeReceiving(7, operator, [8])
  const locks = f.events.filter(e => e === 'PO:X')
  assert.equal(locks.length, 2)
  assert.deepEqual(f.poLockIds, [10, 20])
  assert.ok(f.events.lastIndexOf('PO:X') < f.events.indexOf('IT:status'))
})
test('closeRemaining only selects RC for next transaction and passes narrow current source mode', async () => {
  const f = fixture()
  await f.purchase.closeRemaining(10, operator, [8])
  assert.equal(f.events[0], 'nextRC'); assert.ok(f.events.includes('settle:current'))
  await f.conn.beginTransaction(); assert.equal(f.events.at(-1), 'begin:RR')
})
test('audit savepoint adapter preserves closeRemaining domain refusal, retry and outer fixture rollback under RC', async () => {
  const { createAuditInventoryTransaction } = require('./helpers/auditInventoryTransaction')
  const queries = [], state = { value: 1, binding: true }, savepoints = new Map()
  let outer = false, pendingIsolation = 'REPEATABLE READ', isolation
  const raw = {
    async beginTransaction() { outer = true; isolation = pendingIsolation; pendingIsolation = 'REPEATABLE READ'; queries.push('BEGIN') },
    async rollback() { outer = false; state.value = 0; queries.push('ROLLBACK') },
    async query(sql) {
      queries.push(sql)
      if (sql.startsWith('SET TRANSACTION')) {
        if (outer) throw Object.assign(Error('Transaction characteristics cannot be changed while a transaction is in progress'), { code: 'ER_CANT_CHANGE_TX_CHARACTERISTICS' })
        pendingIsolation = sql.endsWith('READ COMMITTED') ? 'READ COMMITTED' : 'REPEATABLE READ'; return [{}]
      }
      if (sql === 'SAVEPOINT service_transaction') { assert.ok(outer); savepoints.set('service_transaction', state.value); return [{}] }
      if (sql === 'RELEASE SAVEPOINT service_transaction' || sql === 'ROLLBACK TO SAVEPOINT service_transaction') {
        if (!savepoints.has('service_transaction')) throw Object.assign(Error('SAVEPOINT service_transaction does not exist'), { code: 'ER_SP_DOES_NOT_EXIST' })
        if (sql.startsWith('ROLLBACK')) state.value = savepoints.get('service_transaction')
        else savepoints.delete('service_transaction')
        return [{}]
      }
      if (sql.includes('FROM purchase_orders')) return [[{ id: 10, order_no: 'PO10', status: 2, warehouse_id: 8 }]]
      if (sql.includes('sale_order_expected_bindings')) return [state.binding ? [{ sale_order_id: 11, order_no: 'SO11', bound_qty: 2 }] : []]
      if (sql.includes('AS pending')) return [[{ pending: 0 }]]
      if (sql.includes('AS received')) return [[{ received: 5 }]]
      if (sql.includes('UPDATE purchase_orders')) { state.value = 3; return [{ affectedRows: 1 }] }
      unknown.push(`audit SQL ${sql}`); throw Error(`Unexpected audit SQL ${sql}`)
    },
  }
  const adapter = createAuditInventoryTransaction(raw), conn = adapter.serviceConn
  const purchase = load('modules/purchase/purchase.service.js', {
    '../inbound-tasks/inbound-tasks.short-receipt': shortReceipt, './purchase.close-receipt': closeReceipt,
    '../../constants/purchaseOrderStatus': require('../backend/src/constants/purchaseOrderStatus'),
    '../fulfillment/fulfillment.refresh': { commitFulfillment: actual => actual.commit() }, '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/AppError': AppError,
    '../../utils/codeGenerator': {}, '../inbound-tasks/inbound-tasks.helpers': {}, '../inbound-tasks/inbound-tasks.query': {}, '../../utils/inboundThresholds': {},
    '../../utils/statusTransition': transition, '../../constants/documentStatusRules': status, '../../utils/operationRequest': { async beginResourceOperationRequest() { return { enabled: false, replay: false } }, async completeOperationRequest() {} },
    '../inbound-tasks/inbound-tasks.settle': { recomputePurchasePayable: async (actual, _id, opts) => { assert.equal(actual, conn); assert.equal(opts.sourceReadMode, 'current'); assert.equal(isolation, 'READ COMMITTED') } },
    '../../utils/unitConversion': {}, '../../utils/warehouseScope': scope, '../../utils/selfApprove': {}, '../../utils/pagination': {}, '../../utils/priceReference': {},
  })
  await adapter.beginFixture('READ COMMITTED')
  await assert.rejects(purchase.closeRemaining(10, operator, [8]), error => error.code === 'BINDING_SALE_DEPENDENCY')
  assert.equal(state.value, 1); assert.ok(outer, 'service refusal must retain outer fixture transaction')
  state.binding = false
  await purchase.closeRemaining(10, operator, [8])
  assert.equal(state.value, 3); assert.ok(outer, 'service commit must not commit the fixture')
  assert.deepEqual(queries.slice(0, 2), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'BEGIN'])
  assert.equal(queries.filter(sql => sql.startsWith('SET TRANSACTION')).length, 1, 'only select isolation before outer BEGIN')
  assert.ok(queries.includes('ROLLBACK TO SAVEPOINT service_transaction'))
  assert.equal(savepoints.size, 0)
  await raw.rollback(); assert.equal(state.value, 0)
  await adapter.beginFixture(); assert.equal(isolation, 'REPEATABLE READ', 'other inventory/concurrency fixtures retain RR')
  const before = queries.length
  await assert.rejects(purchase.closeRemaining(10, operator, [8]), /RC service requires an explicitly RC outer fixture/)
  assert.equal(queries.length, before, 'pre-BEGIN errors must neither access a missing savepoint nor roll back the fixture')
})
test('completed cancellation releases budget; physical pending cancellation does not', async () => {
  const completed = fixture({ waitBudget: true })
  assert.equal((await completed.returns.cancelPR(11, operator, [8])).pendingCancel, false)
  await completed.returns.createPR(input); assert.ok(completed.inserts.length > 0)
  const pending = fixture({ waitBudget: true, pendingCancel: true })
  await pending.returns.cancelPR(11, operator, [8])
  await assert.rejects(pending.returns.createPR(input), e => e.statusCode === 409)
  assert.equal(pending.inserts.length, 0)
})
test('手工采退在旧回执和来源校验后锁未删除仓库、供应商，任一缺失不落单', async () => {
  const manual = { ...input, purchaseOrderId: null, purchaseOrderNo: null, items: [{ ...input.items[0], sourceItemId: undefined }] }
  for (const missing of ['inventory_warehouses', 'supply_suppliers', null]) {
    const f = fixture()
    const query = f.conn.query
    const locks = []
    f.conn.query = async (sql, args) => {
      const table = /^SELECT id FROM (inventory_warehouses|supply_suppliers) WHERE id=\? AND deleted_at IS NULL FOR SHARE$/.exec(sql)?.[1]
      if (!table) return query(sql, args)
      assert.equal(f.inserts.length, 0)
      assert.equal(args[0], table === 'inventory_warehouses' ? 8 : 4)
      locks.push(table)
      return [table === missing ? [] : [{ id: args[0], is_active: 0 }]]
    }
    const save = f.returns.createPR(manual)
    if (missing) {
      await assert.rejects(save, { statusCode: 404, message: missing === 'inventory_warehouses' ? '仓库不存在' : '供应商不存在' })
      assert.equal(f.inserts.length, 0)
      assert.deepEqual(f.events.slice(-2), ['rollback', 'release'])
    } else {
      await save
      assert.deepEqual(Array.from(f.inserts[0]).slice(5, 8), [null, null, 297])
      assert.deepEqual(f.events.slice(-2), ['commit', 'release'])
    }
    assert.deepEqual(locks, missing === 'inventory_warehouses' ? ['inventory_warehouses'] : ['inventory_warehouses', 'supply_suppliers'])
  }
})
test('new create resolves order number on same connection and persists actual order number; no source guessing', async () => {
  const f = fixture()
  await f.returns.createPR({ ...input, purchaseOrderId: null, items: [{ ...input.items[0], quantity: 1 }] })
  assert.ok(f.events.includes('PO:X')); assert.equal(f.inserts[0][5], 10); assert.equal(f.inserts[0][6], 'PO10')
  await assert.rejects(f.returns.createPR({ ...input, purchaseOrderNo: 'wrong' }), e => e.code === 'PURCHASE_RETURN_SOURCE_INVALID')
})
test('closeReceiving rejects canceled or outside-scope original PO before IT status/settle', async () => {
  for (const f of [fixture(), fixture({ wrongPOWarehouse: true })]) {
    if (f.po.warehouse_id === 8) f.po.status = 4
    await assert.rejects(f.inbound.closeReceiving(7, operator, [8]), e => e.statusCode === 409 || e.statusCode === 403)
    assert.ok(!f.events.includes('IT:status')); assert.ok(!f.events.includes('finish'))
  }
})
test('real settle opt-in keeps source assertions and strict first insert but avoids reverse IT/PR locks; default still locks sources', async () => {
  for (const sourceReadMode of ['current', 'locked']) {
    const sqls = [], args = [], order = []
    const conn = { query: async (sql, params) => {
      sqls.push(sql)
      if (sql.includes('FROM purchase_orders')) return [[{ id: 10, order_no: 'PO10', supplier_name: 'fixture', settlement_type: 2, payment_terms_days: 30, created_at: '2026-10-04' }]]
      if(sql.includes('FROM payment_records'))return [[]]
      if (sql.includes('AS amount')) { order.push('gross'); return [[{ amount: 100 }]] }
      if (sql.includes('AS returnedAmount')) { order.push('returned'); return [[{ returnedAmount: 8 }]] }
      if (sql.includes('INSERT INTO payment_records')) { args.push(params); return [{ affectedRows: 1 }] }
      unknown.push(`SQL ${sql}`); throw Error(`Unexpected SQL ${sql}`)
    } }
    const settle = load('modules/inbound-tasks/inbound-tasks.settle.js', {
      '../payments/payment-balances': require('../backend/src/modules/payments/payment-balances'),
      '../../utils/AppError': AppError,
      '../../constants/documentStatusRules': status, '../../constants/settlementType': { normalizeSettlementType: value => value, buildDueDateSql: () => ({ expr: 'NOW()', params: [] }) },
      '../../utils/statusTransition': transition, '../payments/reconciliation-statements.service':{refreshSettlement:async()=>{throw Error('unexpected statement in empty-members settle fixture')}}, './inbound-purchase-source': { assertPurchaseSettlementSources: async (actual, id) => { assert.equal(actual, conn); assert.equal(id, 10); order.push('source') } },
    })
    await settle.recomputePurchasePayable(conn, 10, sourceReadMode === 'current' ? { sourceReadMode } : undefined)
    assert.deepEqual(order, ['source', 'gross', 'returned']); assert.equal(args[0][3], 92)
    assert.equal(sqls.filter(sql => /FROM inbound_tasks|FROM purchase_returns/.test(sql) && sql.includes('FOR UPDATE')).length, sourceReadMode === 'current' ? 0 : 2)
    assert.ok(sqls.at(-1).includes('confirm_status')); assert.ok(sqls.at(-1).includes('settlement_type'))
    assert.doesNotMatch(sqls.at(-1), /ON DUPLICATE KEY|INSERT IGNORE/i)
    assert.equal(sqls.filter(sql => /FROM payment_records/.test(sql) && sql.includes('FOR UPDATE')).length, 0)
  }
})
test('pending cancel controller returns 202 and truthful data, while completed cancel keeps original null/200', async () => {
  let data = { pendingCancel: true, tasks: [{ id: 31 }] }
  const controller = load('modules/returns/returns.controller.js', {
    './returns-purchase.service': { cancelPR: async () => data }, './returns-sale.service': {},
    '../../utils/response': { successResponse: (_res, data, message, status = 200) => ({ data, message, status }) }, '../../utils/requestKey': {}, '../../utils/operator': { getOperatorFromRequest: () => operator },
  })
  const response = await controller.cancelPR({ params: { id: 11 }, user: { warehouseIds: [8] } }, {}, e => { throw e })
  assert.equal(response.status, 202); assert.equal(response.data.pendingCancel, true); assert.ok(!response.message.includes('已取消'))
  data = { pendingCancel: false, tasks: [] }
  const completed = await controller.cancelPR({ params: { id: 11 }, user: { warehouseIds: [8] } }, {}, e => { throw e })
  assert.equal(completed.status, 200); assert.equal(completed.data, null); assert.equal(completed.message, '已取消')
})
test('default source assertion remains a pure module and keeps original canceled PO rejection', async () => {
  const sources = load('modules/inbound-tasks/inbound-purchase-source.js', { '../../utils/AppError': AppError })
  assert.deepEqual(Array.from(sources.validateSourceItems([{ purchase_order_id: 10, purchase_item_id: 101, product_id: 3, source_item_id: 101, source_order_id: 10, source_product_id: 3 }])), [10])
  await assert.rejects(sources.assertPurchaseOrderOpen({ query: async () => [[{ id: 10, order_no: 'PO10', status: 4 }]] }, 10), /已取消/)
})

test('采购退货库存不足按稳定错误码提示，预占核对异常和其他失败不改写，均回滚且不建任务', async () => {
  for (const [reserveFailure, statusCode, code] of [
    [new AppError('仓内剩余数量不够', 400, 'RESERVATION_STOCK_SHORTAGE'), 409, 'PURCHASE_RETURN_STOCK_INSUFFICIENT'],
    [new AppError('预占明细冲突', 409, 'STOCK_RESERVATION_MISMATCH'), 409, 'STOCK_RESERVATION_MISMATCH'],
    [new AppError('可用库存不足以通过其他校验', 400), 400, null],
  ]) {
    const f = fixture({ reserveFailure })
    f.pr.status = 1
    await assert.rejects(f.returns.confirmPR(11, operator, [8]), { statusCode, code, message: reserveFailure.message })
    assert.deepEqual(f.events.filter(e => ['reserve', 'createWT', 'rollback', 'commit'].includes(e)), ['reserve', 'rollback'])
  }
})

test('actual confirmPR passes exact locked PR identity to headroom only with linked PO, legacy text does not opt in', async () => {
 const f = fixture(); f.pr.status = 1
 await f.returns.confirmPR(11, operator, [8])
 assert.equal(f.headroomInputs.length,1)
 assert.equal(f.headroomInputs[0].purchaseReturnId,11); assert.equal(f.headroomInputs[0].orderId,10)
 const old = fixture({legacy:true}); old.pr.status=1
 await old.returns.confirmPR(11,operator,[8]); assert.equal(old.headroomInputs.length,0)
})

// 接入真实读来源与创建/确认/出库服务的 SELECT。故障只注入内存数据，写入只记录原事务夹具的调用。
function purchaseReturnSources(t, change = '') {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE purchase_orders(id INTEGER PRIMARY KEY, order_no, supplier_id, warehouse_id, deleted_at);
    CREATE TABLE purchase_order_items(id INTEGER PRIMARY KEY, order_id, product_id, unit_price, unit, quantity, amount);
    CREATE TABLE inbound_tasks(id INTEGER PRIMARY KEY, purchase_order_id, warehouse_id, status, audit_status, deleted_at);
    CREATE TABLE inbound_task_items(id INTEGER PRIMARY KEY, task_id, purchase_order_id, purchase_item_id, product_id, received_qty);
    CREATE TABLE purchase_returns(id INTEGER PRIMARY KEY, purchase_order_id, purchase_order_no, supplier_id, warehouse_id, status, deleted_at);
    CREATE TABLE purchase_return_items(id INTEGER PRIMARY KEY, return_id, purchase_item_id, product_id, quantity);
    INSERT INTO purchase_orders VALUES (10,'PO10',4,8,NULL),(20,'PO20',4,8,NULL);
    INSERT INTO purchase_order_items VALUES (101,10,3,4,'个',10,40),(102,10,3,8,'个',10,80),(201,20,3,4,'个',10,40);
    INSERT INTO inbound_tasks VALUES (1,NULL,8,3,0,NULL),(2,10,8,4,1,NULL),(3,10,9,5,0,NULL),(4,10,9,4,1,1);
    INSERT INTO inbound_task_items VALUES (1,1,10,101,3,4),(2,1,20,201,3,3),(3,2,10,101,3,2),
      (4,3,10,101,3,8),(5,4,10,101,3,9);
    INSERT INTO purchase_returns VALUES (11,10,'PO10',4,8,2,NULL),(12,10,'PO10',4,9,4,NULL),
      (13,10,'PO10',4,9,3,1),(14,20,'PO20',4,8,1,NULL);
    INSERT INTO purchase_return_items VALUES (21,11,101,3,2),(22,12,101,3,3),(23,13,101,3,4),(24,14,201,3,2);
    ${change};
    PRAGMA query_only=ON;
  `)
  return async (sql, args) => {
    assert.match(sql, /^\s*SELECT/)
    assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE/)
    return [db.prepare(sql).all(...args)]
  }
}
const sourceError = { code: 'PURCHASE_RETURN_SOURCE_INVALID', statusCode: 409 }
const wrongTask = 'UPDATE inbound_tasks SET warehouse_id=9 WHERE id=1'

test('可退量保留本仓已收未审与混单，按行减有效采退，错仓作废和软删不占额度', async t => {
  const f = fixture({ sourceRead: purchaseReturnSources(t, 'UPDATE purchase_returns SET purchase_order_no=NULL WHERE id=11') })
  const source = await f.returns.loadPurchaseSourceOrderByNo('PO10', [8])
  assert.deepEqual(Array.from(source.items, r => [r.sourceItemId, r.receivedQty, r.returnedQty, r.remainingQty]),
    [[101, 6, 2, 4], [102, 0, 0, 0]])
  await assert.rejects(f.returns.loadPurchaseSourceOrderByNo('PO10', [9]), e => e.statusCode === 403)
  await assert.rejects(f.returns.createPR({ ...input, items: [{ ...input.items[0], quantity: 5 }] }), /超出实际收货数量/)
  await f.returns.createPR(input)
  assert.ok(f.inserts.length > 0)
})

for (const [label, change] of [
  ['收货跨仓', wrongTask],
  ['收货同明细错单', 'UPDATE inbound_task_items SET purchase_order_id=20 WHERE id=1'],
  ['收货混单缺行采购', 'UPDATE inbound_task_items SET purchase_order_id=NULL WHERE id=1'],
  ['收货同明细错品', 'UPDATE inbound_task_items SET product_id=5 WHERE id=3'],
  ['退货跨仓', 'UPDATE purchase_returns SET warehouse_id=9 WHERE id=11'],
  ['退货同明细错单', 'UPDATE purchase_returns SET purchase_order_id=20 WHERE id=11'],
  ['退货同明细错品', 'UPDATE purchase_return_items SET product_id=5 WHERE id=21'],
  ['退货供应商不符', 'UPDATE purchase_returns SET supplier_id=5 WHERE id=11'],
  ['退货单号不符', "UPDATE purchase_returns SET purchase_order_no='PO20' WHERE id=11"],
  ['收货另单行错挂本采购', 'UPDATE inbound_task_items SET purchase_order_id=10 WHERE id=2'],
  ['退货另单行错挂本采购', "UPDATE purchase_returns SET purchase_order_id=10,purchase_order_no='PO10' WHERE id=14"],
]) {
  test(label + '，读取和创建整单拒绝，不按访问者仓库过滤后重算', async t => {
    const f = fixture({ sourceRead: purchaseReturnSources(t, change) })
    for (const scopeIds of [[8], [8, 9], null]) {
      await assert.rejects(f.returns.loadPurchaseSourceOrderByNo('PO10', scopeIds), sourceError)
      await assert.rejects(f.returns.createPR({ ...input, scopeWarehouseIds: scopeIds }), sourceError)
    }
    assert.deepEqual(f.inserts, [])
    assert.deepEqual(f.events.filter(e => ['PO:X', 'POI', 'source', 'rollback'].includes(e)),
      Array(3).fill(['PO:X', 'POI', 'source', 'rollback']).flat())
  })
}

test('既有采退草稿确认在退款检查之后复核，异常不创任务、不占库、仍可撤销', async t => {
  const f = fixture({ sourceRead: purchaseReturnSources(t, wrongTask) })
  f.pr.status = 1
  await assert.rejects(f.returns.confirmPR(11, operator, [8]), sourceError)
  assert.deepEqual(f.events.filter(e => ['PO:S', 'PR', 'refund', 'source', 'createWT', 'reserve', 'PR:status', 'rollback'].includes(e)),
    ['PO:S', 'PR', 'refund', 'source', 'rollback'])
  assert.equal(f.headroomInputs.length, 0)
  await f.returns.cancelPR(11, operator, [8])
  assert.equal(f.pr.status, 4)
  assert.equal(f.events.filter(e => e === 'source').length, 1)
})

test('确认后错仓在任务锁与重放之后、实物与应付之前复核；成功重放不重做', async t => {
  const sourceRead = purchaseReturnSources(t, wrongTask)
  const f = fixture({ sourceRead })
  const ship = x => x.ship.ship(31, operator, { saleOrderId: null }, { scopeWarehouseIds: [8], pdaWarehouseId: 8 })
  await assert.rejects(ship(f), sourceError)
  assert.deepEqual(f.events.filter(e => ['PO:S', 'PR', 'WT', 'source', 'inventory', 'AP', 'rollback'].includes(e)),
    ['PO:S', 'PR', 'WT', 'source', 'rollback'])
  assert.deepEqual(f.moves, [])
  const shipReplay = { taskId: 31 }
  const replay = fixture({ sourceRead, shipReplay })
  assert.deepEqual(await ship(replay), shipReplay)
  assert.ok(!replay.events.includes('source'))
  assert.deepEqual(replay.moves, [])
})

test('内部出库入口不能绕过来源与任务身份，错仓已确认单仍能走原撤销', async t => {
  const sourceRead = purchaseReturnSources(t, wrongTask)
  const direct = fixture({ sourceRead })
  const submit = purchaseReturnIdentity => direct.ship.shipWithinTransaction(direct.conn, 31, operator, null, {
    scopeWarehouseIds: [8], pdaWarehouseId: 8, purchaseReturnIdentity,
  })
  await assert.rejects(submit(null), { code: 'PURCHASE_RETURN_SOURCE_CHANGED' })
  await assert.rejects(submit(direct.pr), sourceError)
  assert.deepEqual(direct.moves, [])
  assert.equal(direct.events.includes('AP'), false)
  const cancel = fixture({ sourceRead })
  await cancel.returns.cancelPR(11, operator, [8])
  assert.equal(cancel.pr.status, 4)
  assert.equal(cancel.cancelOptions[0].purchaseReturnId, 11)
  assert.equal(cancel.events.includes('source'), false)
})

test('同仓已确认单保留原价与数量，锁前不读来源，直接出库只扣一次', async t => {
  const f = fixture({ sourceRead: purchaseReturnSources(t) })
  await f.ship.ship(31, operator, null, { scopeWarehouseIds: [8], pdaWarehouseId: 8 })
  assert.deepEqual(f.events.filter(e => ['PO:S', 'PR', 'WT', 'source', 'inventory', 'AP'].includes(e)),
    ['PO:S', 'PR', 'WT', 'source', 'inventory', 'AP'])
  assert.equal(f.moves.length, 1)
  assert.equal(f.moves[0].unitPrice, 4)
  assert.equal(f.moves[0].quantity ?? f.moves[0].qty, 2)
})

for (const frozen of [false, true]) {
  test(`跳过来源查询直接开单也不能借用异仓数量，合法混单仍可开单（冻结金额=${frozen}）`, async t => {
    const prepare = change => {
      const sourceRead = purchaseReturnSources(t, 'UPDATE purchase_returns SET status=4 WHERE id=11;' + change)
      const f = fixture({ sourceRead })
      f.pr.status = 4
      if (frozen) {
        const money = require('../backend/src/modules/purchase/purchase.cash-money')
        const lines = [101, 102].map((id, i) => ({
          id, product_id: 3, order_id: 10, quantity: 10, unit: '个', unit_price: 4 * (i + 1), amount: 40 * (i + 1),
        }))
        f.po.cash_basis = money.freezeBasis(f.po, lines)
      }
      return f
    }
    const wrong = prepare(wrongTask)
    await assert.rejects(wrong.returns.createPR(input), sourceError)
    assert.deepEqual(wrong.inserts, [])
    const correct = prepare('')
    await correct.returns.createPR(input)
    assert.ok(correct.inserts.length > 0)
    assert.deepEqual(correct.events.filter(e => ['PO:X', 'POI', 'source', 'commit'].includes(e)),
      ['PO:X', 'POI', 'source', 'commit'])
  })
}

test('隔离库的只读查询使用外层同级快照和独立保存点，保留原准备数据及回滚', async () => {
  const { createAuditInventoryTransaction } = require('./helpers/auditInventoryTransaction')
  const { withReadSnapshot } = require('../backend/src/utils/readSnapshot')
  const calls = []
  const raw = {
    async beginTransaction() { calls.push('outer begin') },
    async query(sql) { calls.push(sql); return [[{ id: 71 }]] },
  }
  const { serviceConn, beginFixture } = createAuditInventoryTransaction(raw)
  const pool = { getConnection: async () => serviceConn }
  await beginFixture('REPEATABLE READ')
  const sql = 'SELECT id FROM sale_orders WHERE id=?'
  const [[row]] = await withReadSnapshot(pool, db => db.query(sql, [71]))
  assert.equal(row.id, 71)
  await assert.rejects(withReadSnapshot(pool, db => db.query('UPDATE sale_orders SET status=1')), /read-only/)
  assert.deepEqual(calls, [
    'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'outer begin',
    'SAVEPOINT service_transaction', sql, 'RELEASE SAVEPOINT service_transaction',
    'SAVEPOINT service_transaction', 'ROLLBACK TO SAVEPOINT service_transaction', 'RELEASE SAVEPOINT service_transaction',
  ])
  await assert.rejects(async () => serviceConn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'), /requires.*isolation/)
  for (const suffix of [' FOR UPDATE', ' FOR SHARE', ' LOCK IN SHARE MODE', '; UPDATE sale_orders SET status=1']) {
    await assert.rejects(withReadSnapshot(pool, db => db.query(sql + suffix, [71])), /read-only/)
  }
  const beforeRC = calls.length
  await beginFixture('READ COMMITTED')
  await assert.rejects(withReadSnapshot(pool, db => db.query(sql, [71])), /REPEATABLE READ/)
  assert.deepEqual(calls.slice(beforeRC), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'outer begin'])
})

test('原基本单位已变，旧草稿只保留逐笔可核实的原行。换算快照不被现行换算覆盖', async () => {
  const before = { ...originalItem, product_code: 'P5', product_name: '合成商品', conversion_rate: 8, quantity: 16, unit_price: 0.61725, amount: 9.88 }
  const products = [{ id: 5, name: '合成商品', is_active: 1, unit: '包' }]
  const f = draftProductFixture(products, [before])
  const saved = await f.edit([draftLine], { remark: '只改整单备注' })
  assert.deepEqual(Array.from(saved.items, i => [i.unit, i.entryUnit, i.quantity, i.conversionRate, i.unitPrice, i.amount]),
    [['个', '箱', 16, 8, 0.61725, 9.88]])
  for (const change of [{ quantity: 3 }, { unitPrice: 4.9381 }, { unit: '件' }, { remark: '改原行' },
    { spec: '改规格' }, { productCode: 'P6' }, { productName: '改名' }, { entryUnit: '个' }, null]) {
    const dup = draftProductFixture(products, [before])
    await assert.rejects(dup.edit(change ? [{ ...draftLine, ...change }] : [draftLine, draftLine]),
      { statusCode: 409, code: 'PURCHASE_BASE_UNIT_CHANGED' })
    assert.deepEqual(dup.writes, [])
  }
  const selected = draftProductFixture(products, [before])
  const current = await selected.edit([{ ...draftLine, unit: '包', entryUnit: '包' }])
  assert.equal(current.items[0].unit, '包')
  assert.equal(current.items[0].quantity, 2)
})

test('基本单位变化后，箱价相差 0.0001 元也可能折成相同八位基本价，不得误报改价成功', async () => {
  const row = { ...originalItem, product_code: 'P5', product_name: '合成商品', quantity: 100000, entry_qty: 1,
    conversion_rate: 100000, unit_price: '0.00009500', amount: 9.50 }
  const products = [{ id: 5, name: '合成商品', is_active: 1, unit: '包' }]
  const f = draftProductFixture(products, [row])
  await assert.rejects(f.edit([{ ...draftLine, quantity: 1, unitPrice: 9.5001 }]),
    { code: 'PURCHASE_BASE_UNIT_CHANGED', statusCode: 409 })
  assert.deepEqual(f.writes, [])
  const original = await f.edit([{ ...draftLine, quantity: 1, unitPrice: 9.50 }], { remark: '仅整单备注' })
  assert.equal(original.items[0].amount, 9.50)
})

test('采购提交锁单验仓后核当前基本单位，不能用旧快照送审或免审', async () => {
  for (const threshold of ['0', '100']) {
    const f = approvalFixture({ threshold })
    const query = f.conn.query
    let checked = false
    f.conn.query = async (sql, args) => {
      if (sql.includes('FROM purchase_order_items')) {
        assert.match(sql, /JOIN product_items .*FOR SHARE/s)
        checked = true
        return [[{ unit_price: 1, unit: '件', current_unit: '包' }]]
      }
      return query(sql, args)
    }
    await assert.rejects(f.purchase.confirm(10, operator, [8]), { code: 'PURCHASE_BASE_UNIT_CHANGED', statusCode: 409 })
    assert.equal(checked, true)
    assert.deepEqual(f.changes, [])
    assert.deepEqual(f.events, ['begin:RR', 'PO:X', 'rollback', 'release'])
  }
})
