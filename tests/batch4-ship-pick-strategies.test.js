'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  SHIP_STRATEGY,
  resolveShipStrategy,
  assertShipSourceIdentity,
} = require('../backend/src/modules/warehouse-tasks/strategies/ship-strategies')
const {
  PICK_STRATEGY,
  peekRequiresDimensionLock,
  resolvePickStrategy,
} = require('../backend/src/modules/warehouse-tasks/strategies/pick-strategies')

test('出库策略分发：4 类任务类型与商业模型各自映射到精确策略，返货挂销售单显式 500 拦截', () => {
  const ord = resolveShipStrategy({ task_type: 'sale_out', sale_order_id: 10 }, { id: 10, commercial_model: null })
  assert.equal(ord.kind, SHIP_STRATEGY.ORDINARY_SALE_OUT)
  assert.equal(ord.requiresCheckPackPrintWaybillClosure, true)
  assert.equal(ord.reservationRefType, 'sale_order')
  assert.equal(ord.reservationRefId, 10)

  const kit = resolveShipStrategy({ task_type: 'sale_out', sale_order_id: 11 }, { id: 11, commercial_model: 'kit-v1' })
  assert.equal(kit.kind, SHIP_STRATEGY.KIT_SALE_OUT)
  assert.equal(kit.isCommercialKit, true)
  assert.equal(kit.requiresCheckPackPrintWaybillClosure, true)

  const pr = resolveShipStrategy({ task_type: 'purchase_return', return_id: 22, sale_order_id: null }, null)
  assert.equal(pr.kind, SHIP_STRATEGY.PURCHASE_RETURN)
  assert.equal(pr.needsProductXLockBeforePrecision, true)
  assert.equal(pr.requiresCheckPackPrintWaybillClosure, false)
  assert.equal(pr.reservationRefType, 'purchase_return')
  assert.equal(pr.reservationRefId, 22)

  const rev = resolveShipStrategy({ task_type: 'sale_return_out', return_id: 33, sale_order_id: null }, null)
  assert.equal(rev.kind, SHIP_STRATEGY.SALE_RETURN_OUT)
  assert.equal(rev.requiresSaleReturnReverseClosure, true)
  assert.equal(rev.reservationRefType, null)
  assert.equal(rev.reservationRefId, null)

  assert.throws(
    () => resolveShipStrategy({ task_type: 'sale_return_out', return_id: 33, sale_order_id: 99 }, null),
    (e) => e.statusCode === 500 && e.code === 'SALE_RETURN_REVERSE_SALE_ORDER_FORBIDDEN',
  )
})

test('出库来源身份核对：来源变化或归属不一致均返回 409', () => {
  assert.throws(
    () => assertShipSourceIdentity({
      taskRow: { task_type: 'sale_out', sale_order_id: 10, return_id: null, warehouse_id: 1 },
      taskIdentity: { task_type: 'sale_out', sale_order_id: 10, return_id: null, warehouse_id: 2 },
      saleRow: { id: 10 },
      lockedPurchaseReturn: null,
    }),
    (e) => e.statusCode === 409 && e.code === 'PURCHASE_RETURN_SOURCE_CHANGED',
  )
  assert.throws(
    () => assertShipSourceIdentity({
      taskRow: { task_type: 'sale_out', sale_order_id: 10, return_id: null, warehouse_id: 1 },
      taskIdentity: null,
      saleRow: { id: 99 },
      lockedPurchaseReturn: null,
    }),
    (e) => e.statusCode === 409 && e.code === 'SALE_SHIP_SOURCE_CHANGED',
  )
})

test('拣货策略分发：精准区分塑料盒拆取、普通大箱禁散拣拦截、整箱锁定与返货白名单', () => {
  const saleTask = { task_type: 'sale_out' }
  assert.equal(peekRequiresDimensionLock({ taskRow: saleTask, peekRow: { container_type: 2 } }), true)
  assert.equal(peekRequiresDimensionLock({ taskRow: saleTask, peekRow: { container_type: 1 } }), false)
  assert.equal(peekRequiresDimensionLock({ taskRow: { task_type: 'sale_return_out' }, peekRow: { container_type: 1 } }), true)

  assert.deepEqual(
    resolvePickStrategy({ taskRow: saleTask, containerRow: { container_type: 2, remaining_qty: 10 }, qty: 10 }),
    { kind: PICK_STRATEGY.EXTRACT_PLASTIC_BOX, isExtract: true, isForbidden: false, sourceRefType: 'plastic_box_pick' },
  )
  assert.deepEqual(
    resolvePickStrategy({ taskRow: saleTask, containerRow: { container_type: 1, remaining_qty: 10 }, qty: 3 }),
    { kind: PICK_STRATEGY.FORBID_WHOLE_CASE_PARTIAL, isExtract: false, isForbidden: true, sourceRefType: null },
  )
  assert.deepEqual(
    resolvePickStrategy({ taskRow: saleTask, containerRow: { container_type: 1, remaining_qty: 10 }, qty: 10 }),
    { kind: PICK_STRATEGY.LOCK_WHOLE_CONTAINER, isExtract: false, isForbidden: false, sourceRefType: null },
  )
  assert.deepEqual(
    resolvePickStrategy({ taskRow: { task_type: 'sale_return_out' }, containerRow: { container_type: 1, remaining_qty: 10 }, qty: 3 }),
    { kind: PICK_STRATEGY.SALE_RETURN_REVERSE, isExtract: false, isForbidden: false, sourceRefType: null },
  )
})
