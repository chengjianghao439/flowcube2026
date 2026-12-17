'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const work = require('../backend/src/modules/warehouse-tasks/warehouse-work-receipt')
const shortage = require('../backend/src/modules/warehouse-tasks/warehouse-shortage-receipt')
const transfer = require('../backend/src/modules/transfer/transfer.work-receipt')

// 资源编号 41，原作业仓 2。扫描记录、包裹和报缺记录的编号都可以和任务不同。
const actions = [
  [work, 'stock_init.verify', 'stock_init_item', 'stock_init_items', { itemId: 41, batchId: 12 }],
  [work, 'stock_init.complete', 'stock_init_batch', 'stock_init_batches', { id: 41 }],
  [work, 'inbound.receive', 'inbound_task', 'inbound_tasks', { containerId: 18, warehouseId: 2 }],
  [work, 'inbound.putaway', 'inbound_task', 'inbound_tasks', { locationCode: 'A1' }],
  ...['receive', 'check', 'putaway'].map(name => [work, 'return.' + name, 'return_task', 'return_tasks', { taskId: 41 }]),
  ...['pick', 'check', 'cancel-return', 'cancel-return-box'].map(name =>
    [work, 'scan-log.' + name, 'warehouse_task', 'warehouse_tasks', { id: 91 }]),
  ...['check-done', 'pack-done', 'ready-to-ship', 'ship', 'assignSortingBin'].map(name =>
    [work, 'warehouse.' + name, 'warehouse_task', 'warehouse_tasks', { taskId: 41 }]),
  [work, 'warehouse.sort', 'warehouse_task', 'warehouse_tasks', { allSorted: false }],
  [work, 'warehouse.autoAssignSortingBins', 'warehouse', 'inventory_warehouses', { assignedCount: 0 }],
  [work, 'stock_outbound.create', 'stock_outbound_order', 'stock_outbound_orders', { id: 41, warehouseId: 2 }, true],
  [work, 'stock_outbound.execute', 'stock_outbound_order', 'stock_outbound_orders', { id: 41 }],
  [shortage, 'warehouse.shortage-report', 'warehouse_task', 'warehouse_tasks', { id: 91, taskId: 41, warehouseId: 2 }],
  [shortage, 'warehouse.shortage-dismiss', 'warehouse_task_shortage', 'warehouse_task_shortages', { id: 41, taskId: 91, warehouseId: 2 }],
  [shortage, 'shortage.to-stockcheck-draft', 'stockcheck', 'inventory_checks', { stockcheckId: 41, warehouseId: 2 }, true],
  ...['scanOut', 'scanIn', 'discrepancy.report', 'discrepancy.execute'].map(name =>
    [transfer, 'transfer.' + name, 'transfer_order', 'transfer_orders', { transferId: 41 }]),
]
const fingerprint = '3421cdef3421cdef'
const domains = [work, shortage, transfer]
const denied = { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' }
const wrongDevice = { statusCode: 403, code: 'PDA_WAREHOUSE_MISMATCH' }
const inconsistent = { statusCode: 409 }
const noRead = { async query() { assert.fail('不应查询原业务资源') } }

for (const [guard, action, resourceType, table, data, create] of actions) {
  const warehouseId = resourceType === 'warehouse' ? 41 : 2
  const full = action + '.' + (create ? fingerprint : '41')
  const success = { status: 'success', resourceType, resourceId: 41, data }
  const row = guard === transfer
    ? action === 'transfer.scanOut' ? { from_warehouse_id: 2, to_warehouse_id: 3 } : { from_warehouse_id: 3, to_warehouse_id: 2 }
    : { warehouse_id: warehouseId, task_id: 91, batch_id: 12, shortage_warehouse_id: 2 }
  const context = { requestedAction: action.split('.')[0], matchedAction: full, isPda: true, pdaWarehouseId: warehouseId }
  const query = (result = row) => ({
    count: 0,
    async query(sql, params) {
      this.count++
      assert.match(sql, /^SELECT\s/i)
      assert.doesNotMatch(sql, /\b(FOR UPDATE|FOR SHARE|LOCK|UPDATE|DELETE|INSERT)\b/i)
      assert.match(sql, new RegExp('FROM ' + table + '\\b'))
      assert.match(sql, /\bWHERE (?:\w+\.)?id\s*=\s*\?/)
      if (table !== 'warehouse_task_shortages') assert.match(sql, /deleted_at IS NULL/)
      if (resourceType === 'stock_init_item') assert.match(sql, /JOIN stock_init_batches\b.*batch_id/s)
      if (action === 'warehouse.shortage-report' && params.length === 2) {
        assert.match(sql, /JOIN warehouse_task_shortages\b.*task_id/s)
        assert.deepEqual(params, [41, 91])
      } else {
        assert.deepEqual(params, [41])
      }
      return [result ? [result] : []]
    },
  })

  test(action + ' 只接受原作业仓，固定旧动作与宽查询均按实际命中资源复查', async () => {
    for (const matchedAction of [full, action, ...(create ? [] : [action + ':41'])]) {
      assert.deepEqual(domains.filter(d => d.isWorkAction(matchedAction)), [guard])
      const ctx = { ...context, matchedAction }
      const db = query()
      await guard.assertWorkReceipt(db, success, [warehouseId], ctx)
      assert.equal(db.count, 1)
      await assert.rejects(guard.assertWorkReceipt(query(), success, [3], ctx), denied)
      await assert.rejects(guard.assertWorkReceipt(query(), success, null, { ...ctx, pdaWarehouseId: 3 }), wrongDevice)
    }
    // 非 PDA 可按本人当前账号范围核对。无额外数据的旧成功回执也必须核资源。
    const legacy = { ...success, data: null }
    const old = { matchedAction: action, requestedAction: full }
    await guard.assertWorkReceipt(query(), legacy, [warehouseId], old)
    await assert.rejects(guard.assertWorkReceipt(query(), legacy, [], old), denied)
    await assert.rejects(guard.assertWorkReceipt(query(), success, null, { ...context, pdaWarehouseId: null }), wrongDevice)
  })

  test(action + ' 拒绝错资源、错动作尾号、错仓快照或失去关联的结果', async () => {
    for (const bad of [{ resourceType: 'other' }, { resourceId: null }, { resourceId: Number.MAX_SAFE_INTEGER + 1 }]) {
      await assert.rejects(guard.assertWorkReceipt(noRead, { ...success, ...bad }, null, context), inconsistent)
    }
    if (!create) {
      await assert.rejects(guard.assertWorkReceipt(noRead, success, null, { matchedAction: action + '.42' }), inconsistent)
      await assert.rejects(guard.assertWorkReceipt(noRead, success, null, { matchedAction: action, requestedAction: action + ':42' }), inconsistent)
    }
    await assert.rejects(guard.assertWorkReceipt(query(null), success, null, context), inconsistent)
    await assert.rejects(guard.assertWorkReceipt(query({}), success, null, context), inconsistent)
    await assert.rejects(guard.assertWorkReceipt(query(), { ...success, data: { ...data, warehouseId: 3 } }, null, context), inconsistent)
    for (const field of ['taskId', 'itemId', 'batchId', 'stockcheckId', 'transferId', 'id']) {
      if (data[field] == null || (field === 'id' && resourceType === 'warehouse_task')) continue
      const bad = { ...success, data: { ...data, [field]: 42 } }
      await assert.rejects(guard.assertWorkReceipt(query(), bad, null, context), inconsistent)
    }
    if (action === 'warehouse.shortage-report') {
      await assert.rejects(guard.assertWorkReceipt(query({ ...row, shortage_warehouse_id: 3 }), success, null, context), inconsistent)
    }
  })
}

test('不接管其它业务与无成功结果的查回请求', async () => {
  for (const guard of domains) {
    for (const matchedAction of ['transfer.create', 'warehouse.adjustment-return.41', 'inbound.closeReceiving.41', 'return.sale.create', 'stockcheck.scan.41', 'warehouse']) {
      assert.equal(guard.isWorkAction(matchedAction), false)
      await guard.assertWorkReceipt(noRead, { status: 'success' }, [], { matchedAction })
    }
    const matchedAction = actions.find(([owner]) => owner === guard)[1]
    for (const status of ['not_found', 'failed', 'pending']) {
      await guard.assertWorkReceipt(noRead, { status }, [], { matchedAction })
      await assert.rejects(guard.assertWorkReceipt(noRead, { status, data: { qty: 1 } }, [], { matchedAction }), inconsistent)
    }
  }
})

test('十六位纯数字指纹属于创建动作，旧键仍可确认，显式错单不能当兼容请求返回', async () => {
  const receipt = { status: 'success', resourceType: 'stock_outbound_order', resourceId: 41, data: { id: 41 } }
  const db = { async query() { return [[{ warehouse_id: 2 }]] } }
  const action = 'stock_outbound.create.1234567890123045'
  await work.assertWorkReceipt(db, receipt, [2], { matchedAction: action, requestedAction: action })
  await work.assertWorkReceipt(db, receipt, [2], { matchedAction: 'stock_outbound.create', requestedAction: action })
  await assert.rejects(work.assertWorkReceipt(noRead, receipt, [2], {
    matchedAction: action, requestedAction: 'stock_outbound.create.42',
  }), inconsistent)
  await assert.rejects(work.assertWorkReceipt(noRead, receipt, [2], {
    matchedAction: 'stock_outbound.create.41',
  }), inconsistent)
})

test('设备仓非法值不视为 ERP，宽前缀只采用实际命中的动作', async () => {
  const receipt = { status: 'success', resourceType: 'warehouse_task', resourceId: 41 }
  const db = { async query() { return [[{ warehouse_id: 1 }]] } }
  for (const pdaWarehouseId of [true, [1], '1.0', 0]) {
    await assert.rejects(work.assertWorkReceipt(db, receipt, null, {
      requestedAction: 'warehouse', matchedAction: 'warehouse.ship.41', pdaWarehouseId,
    }), wrongDevice)
  }
})
