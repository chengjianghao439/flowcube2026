'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
const { createRequire } = require('node:module')
const AppError = require('../backend/src/utils/AppError')
const { assertInScope } = require('../backend/src/utils/warehouseScope')

const denied = { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' }
const invalid = { statusCode: 409 }
const receipt = (resourceType, data, resourceId = 31) => ({ status: 'success', resourceType, resourceId, data })
const plan = { id: 31, code: 'PLAN-31', itemCount: 2 }
const rebind = {
  movedQty: 1, warehouseId: 2, productId: 11,
  fromPurchaseOrderId: 91, toPurchaseOrderId: 92, fromOrderNo: 'P91', toOrderNo: 'P92',
}

// 只替换锁与非范围依赖。真实函数执行到重放返回为止，禁止发生新业务写入。
function replayService(name, { lines = [2], planWarehouses = [2], data = null, purchaseWarehouse = 2 } = {}) {
  const path = name === 'generatePlan' ? 'procurement/procurement.service' : 'sale/sale.service'
  const filename = require.resolve('../backend/src/modules/' + path)
  const file = readFileSync(filename, 'utf8')
  const body = file.slice(file.indexOf('async function ' + name + '(')).split(/\n}\r?\n/)[0] + '\n}'
  const calls = []
  const action = 'procurement.plan.generate.' + 'a'.repeat(16)
  const conn = {
    async beginTransaction() {}, async rollback() {}, async commit() {}, release() {},
    async query(sql, params) {
      assert.match(sql, /^\s*SELECT /)
      if (sql.includes('FROM operation_requests')) return [[{
        action, resource_type: 'procurement_plan', resource_id: 31, response_json: JSON.stringify(data), status: 1,
      }]]
      if (sql.includes('FROM procurement_plans')) return [[{ id: 31, code: plan.code, item_count: 2 }]]
      if (sql.includes('FROM procurement_plan_items')) {
        calls.push('plan-lines')
        return [planWarehouses.map(warehouse_id => ({ warehouse_id }))]
      }
      if (sql.includes('FROM sale_orders')) return [[{ id: 31, warehouse_id: 1 }]]
      if (sql.includes('FROM sale_order_items')) {
        calls.push('sale-lines')
        return [lines.map(warehouse_id => ({ warehouse_id }))]
      }
      if (sql.includes('FROM purchase_orders')) {
        return [[{ id: 91, order_no: 'P91', warehouse_id: purchaseWarehouse }, { id: 92, order_no: 'P92', warehouse_id: 2 }]]
      }
      assert.fail('非预期查询 ' + sql.slice(0, 60))
    },
  }
  async function start(_conn, args) {
    calls.push('receipt')
    return { id: 6, userId: args.userId, replay: true, responseData: data, action: name === 'generatePlan' ? action : args.action }
  }
  const fn = runInNewContext('(' + body + ')', {
    require: createRequire(filename), AppError, assertInScope, pool: { getConnection: async () => conn },
    lockPlanning: async () => {}, lockStatusRow: async () => ({ id: 31, warehouse_id: 1 }),
    assertChangeRequest: async () => {}, bindChangeRequest: async () => {},
    commercialStore: { assertModel() {}, assertRequestKey() {} }, handlingGuards: { readLink: async () => null },
    operationAction: (verb, id) => 'sale.' + verb + ':' + id, saleOperationAction: (verb, id) => 'sale.' + verb + ':' + id,
    normalizeReason() {}, beginOperationRequest: start, beginCreationOperationRequest: start,
  }, { filename })
  return { calls, async retry(scopeWarehouseIds) {
    const args = { operator: { userId: 7 }, requestKey: 'example', scopeWarehouseIds }
    if (name === 'generatePlan') return fn(args)
    return fn(31, { ...args, warehouseId: 1, customerId: 6, items: [{ productId: 11, warehouseId: 2, qty: 1 }] })
  } }
}

test('普通销售单重试必须在命中旧请求前核所有保存行的仓库', async () => {
  const f = replayService('update')
  await assert.rejects(f.retry([1]), denied)
  assert.deepEqual(f.calls, ['sale-lines'])
  assert.equal(await f.retry([1, 2]), null)
  assert.deepEqual(f.calls, ['sale-lines', 'sale-lines', 'receipt'])
})

test('在途改绑重试按原结果仓和原采购单重新核对，不能仅检查本次入参', async () => {
  const f = replayService('rebindExpectedPurchase', { data: rebind, lines: [1], purchaseWarehouse: 3 })
  await assert.rejects(f.retry([1]), denied)
  await assert.rejects(f.retry([1, 2]), denied)
  assert.deepEqual(await f.retry([1, 2, 3]), rebind)
})

test('无指定仓生成采购计划的旧结果必须仍有可见行，允许仅有一个可见仓', async () => {
  const f = replayService('generatePlan', { data: plan, planWarehouses: [2, 3] })
  await assert.rejects(f.retry([1]), denied)
  assert.deepEqual(await f.retry([2]), plan)
  assert.deepEqual(await f.retry([3]), plan)
  assert.equal(f.calls.filter(name => name === 'plan-lines').length, 3)
})

const sale = require('../backend/src/modules/sale/sale.ordinary-receipt')
const credit = require('../backend/src/modules/credit-overrides/credit-overrides.receipt')
const procurement = require('../backend/src/modules/procurement/procurement.generate-receipt')
const fulfillment = require('../backend/src/modules/fulfillment/fulfillment.receipt')
const orderChange = require('../backend/src/modules/document-activity/order-change-receipt')
const guards = [sale, credit, procurement, fulfillment, orderChange]
const noRead = { async query() { assert.fail('不得读取不属于本业务的请求') } }
const delivery = {
  id: 31, receiverName: '样例收件人', receiverPhone: 'TEST-ONLY', receiverAddress: '样例地址',
  carrierId: 5, carrier: '样例承运商', shippingProduct: '测试', freightType: '寄付', syncedWaybillCount: 1, voidedWaybillCount: 0,
}

function source({ head = 1, items = [2], deleted = false, taskWarehouse = 2, missing = null, issueMismatch = false } = {}) {
  return { async query(sql, args) {
    assert.match(sql, /^\s*SELECT /)
    assert.doesNotMatch(sql, /FOR SHARE|FOR UPDATE|receiver_(?:name|phone|address)/)
    const table = sql.match(/FROM ([a-z_]+)/)?.[1]
    if (table === missing || (deleted && /deleted_at IS NULL/.test(sql))) return [[]]
    if (table === 'sale_orders') return [[{ id: 31, warehouse_id: head }]]
    if (table === 'sale_order_items') return [items.map(warehouse_id => ({ warehouse_id }))]
    if (table === 'sale_order_adjustments' || table === 'warehouse_tasks') {
      return [[{ id: 81, warehouse_id: taskWarehouse, sale_order_id: 31, warehouse_task_id: 81, adjustment_no: 'A71' }]]
    }
    if (table === 'sale_credit_overrides') return [[{ sale_order_id: 31 }]]
    if (table === 'procurement_plans') return [[{ id: 31, code: plan.code, item_count: 2 }]]
    if (table === 'procurement_plan_items') return [items.map(warehouse_id => ({ warehouse_id }))]
    if (table === 'order_fulfillment_issues') return [issueMismatch ? [] : [{ id: 91 }]]
    if (table === 'transfer_orders') return [[{ id: 31, from_warehouse_id: 2, to_warehouse_id: 3 }]]
    if (table === 'purchase_orders' && Array.isArray(args[0])) {
      return [[{ id: 91, order_no: 'P91', warehouse_id: 2 }, { id: 92, order_no: 'P92', warehouse_id: 2 }]]
    }
    if (['inbound_tasks', 'purchase_orders'].includes(table)) return [[{ id: 31, warehouse_id: 2 }]]
    assert.fail('未声明的来源表 ' + table)
  } }
}

test('加急和改期回执不能错配单号、结果内容或操作', async () => {
  const contexts = [
    ['sale.urgent', 'sale_order', { id: 31, isUrgent: true, syncedTaskCount: 2 }, { isUrgent: 'true' }],
    ['purchase.expectedDate', 'purchase_order', { id: 31, expectedDate: '2040-02-29' }, { expectedDate: '未确定' }],
  ]
  for (const [action, type, result, bad] of contexts) {
    const context = { requestedAction: action, matchedAction: action + ':31' }
    const ok = receipt(type, result)
    const check = (r, ctx = context) => orderChange.assertDocumentReceipt(source(), r, [1, 2], ctx)
    await check(ok)
    await assert.rejects(check(ok, { ...context, requestedAction: action + ':44' }), invalid)
    await assert.rejects(check(ok, { ...context, matchedAction: action + ':44' }), invalid)
    await assert.rejects(check({ ...ok, resourceType: 'other' }), invalid)
    await assert.rejects(check(receipt(type, { ...result, id: 44 })), invalid)
    await assert.rejects(check(receipt(type, { ...result, ...bad })), invalid)
  }
})

const documentCases = [
  ...['sale.adjust', 'sale.reserve', 'sale.ship', 'sale.release', 'sale.cancel:31', 'sale.delete:31',
    'sale.update:31', 'sale.update:31.abcdef0123456789'].map(action => [sale, action, receipt('sale_order', null)]),
  [sale, 'sale.adjust:31', receipt('sale_order', { adjustmentId: 71, adjustmentNo: 'A71', pending: true, targetTaskId: 81 })],
  [sale, 'sale.delivery-info:31', receipt('sale_order', delivery)],
  [orderChange, 'sale.urgent:31', receipt('sale_order', { id: 31, isUrgent: false, syncedTaskCount: 0 })],
  [orderChange, 'purchase.expectedDate:31', receipt('purchase_order', { id: 31, expectedDate: null })],
  [sale, 'sale.rebind_expected:31', receipt('sale_order', rebind)],
  ...['approve', 'reject'].map(verb => [credit, 'credit.' + verb + '.31', receipt('credit_override', { id: 31, status: 3, processedTaskId: 81 })]),
  ...['procurement.plan.generate', 'procurement.plan.generate.abcdef0123456789'].map(action =>
    [procurement, action, receipt('procurement_plan', plan)]),
  ...['sale', 'purchase', 'inbound', 'transfer'].flatMap(type =>
    ['create', 'issue.91', ...(['sale', 'purchase'].includes(type) ? ['dates'] : [])].map(kind =>
      [fulfillment, 'fulfillment.' + type + '.31.' + kind, receipt(type, { id: kind === 'dates' ? 31 : 91 })])),
]

for (const [guard, action, result] of documentCases) {
  test(action + ' 核对实际命中的原单，包括宽查询与权限撤回', async () => {
    assert.deepEqual(guards.filter(domain => domain.isDocumentAction(action)), [guard])
    const context = { requestedAction: action.split('.')[0], matchedAction: action }
    const original = JSON.stringify(result)
    await guard.assertDocumentReceipt(source(), result, [1, 2], context)
    assert.equal(JSON.stringify(result), original)
    await assert.rejects(guard.assertDocumentReceipt(source(), result, [1], context), denied)
    await assert.rejects(guard.assertDocumentReceipt(source({ head: 2 }), result, [1], context), denied)
    await assert.rejects(guard.assertDocumentReceipt(source(), result, [], context), denied)
    await assert.rejects(guard.assertDocumentReceipt(noRead, { ...result, resourceType: 'other' }, null, context), invalid)
    await assert.rejects(guard.assertDocumentReceipt(noRead, { ...result, resourceId: -1 }, null, context), invalid)
    for (const status of ['failed', 'pending', 'not_found']) {
      await guard.assertDocumentReceipt(noRead, { status, data: null }, [], context)
      await assert.rejects(guard.assertDocumentReceipt(noRead, { status, data: { id: 31 } }, [], context), invalid)
    }
    if (result.resourceType === 'transfer') await guard.assertDocumentReceipt(source(), result, [3], context)
  })
}

test('配送回执保持本人原收货信息，软删除后仍能核原结果，错单不取回姓名电话地址', async () => {
  const ctx = { matchedAction: 'sale.delivery-info:31' }
  const r = receipt('sale_order', delivery)
  await sale.assertDocumentReceipt(source({ deleted: true }), r, [1, 2], ctx)
  assert.deepEqual(r.data, delivery)
  await assert.rejects(sale.assertDocumentReceipt(source({ deleted: true }), r, [1], ctx), denied)
  await assert.rejects(sale.assertDocumentReceipt(source(), r, [1, 2], { ...ctx, requestedAction: 'sale.delivery-info:32' }), invalid)
  await assert.rejects(sale.assertDocumentReceipt(source(), receipt('sale_order', { ...delivery, id: 32 }), null, ctx), invalid)
  await sale.assertDocumentReceipt(source({ deleted: true }), receipt('sale_order', null), [1, 2], { matchedAction: 'sale.delete:31' })
  await assert.rejects(sale.assertDocumentReceipt(source(), receipt('sale_order', null), [1, 2], { matchedAction: 'sale.update:32.abcdef0123456789' }), invalid)
})

test('授信、履约事项、改单任务和采购计划各自核原资源，不接受错号或失去关联', async () => {
  await assert.rejects(credit.assertDocumentReceipt(source(), receipt('credit_override', { id: 32 }), null, { matchedAction: 'credit.approve.31' }), invalid)
  await assert.rejects(credit.assertDocumentReceipt(source({ missing: 'sale_credit_overrides' }), receipt('credit_override', { id: 31 }), [1, 2], { matchedAction: 'credit.reject.31' }), invalid)
  await assert.rejects(fulfillment.assertDocumentReceipt(source({ issueMismatch: true }), receipt('inbound', { id: 91 }), [2], { matchedAction: 'fulfillment.inbound.31.create' }), invalid)
  await assert.rejects(fulfillment.assertDocumentReceipt(source(), receipt('transfer', { id: 92 }), [3], { matchedAction: 'fulfillment.transfer.31.issue.91' }), invalid)
  await assert.rejects(sale.assertDocumentReceipt(source({ taskWarehouse: 3 }), receipt('sale_order', { targetTaskId: 81 }), [1, 2], { matchedAction: 'sale.adjust:31' }), denied)
  await assert.rejects(procurement.assertDocumentReceipt(source(), receipt('procurement_plan', { ...plan, code: 'OTHER' }), [2], { matchedAction: 'procurement.plan.generate' }), invalid)
  await procurement.assertDocumentReceipt(source({ items: [1, 2] }), receipt('procurement_plan', plan), [1], { matchedAction: 'procurement.plan.generate' })
  await assert.rejects(procurement.assertDocumentReceipt(source({ deleted: true }), receipt('procurement_plan', plan), [2],
    { matchedAction: 'procurement.plan.generate' }), invalid)
})

test('原占库与发货、套单和转采购继续走各自现有守卫', async () => {
  for (const action of ['sale.ship:31', 'sale.release:31', 'sale.reserve:31', 'sale.adjust.31', 'sale.delete.31', 'procurement.plan.convert.31']) {
    for (const guard of guards) {
      assert.equal(guard.isDocumentAction(action), false)
      await guard.assertDocumentReceipt(noRead, { status: 'success' }, [], { matchedAction: action })
    }
  }
})
