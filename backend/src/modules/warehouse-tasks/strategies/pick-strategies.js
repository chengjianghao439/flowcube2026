'use strict'

const AppError = require('../../../utils/AppError')
const { roundQty } = require('../../../utils/unitConversion')

/**
 * PDA 拣货扫码策略标识：
 * - sale_return_reverse：销售退货返货出库（仅允许预锁的同退货单容器）
 * - extract_plastic_box：扫散件盒（container_type=2，即时扣盒拆新 I 码）
 * - forbid_whole_case_partial：扫普通库存箱但数量小于箱内余量（彻底禁止大箱散拣，只允许整箱拿走）
 * - lock_whole_container：普通库存箱整箱拿走（qty === remaining_qty）
 */
const PICK_STRATEGY = Object.freeze({
  SALE_RETURN_REVERSE: 'sale_return_reverse',
  EXTRACT_PLASTIC_BOX: 'extract_plastic_box',
  FORBID_WHOLE_CASE_PARTIAL: 'forbid_whole_case_partial',
  LOCK_WHOLE_CONTAINER: 'lock_whole_container',
})

function isNormalSaleOutTask(taskRow) {
  return taskRow?.task_type === 'sale_out' || taskRow?.task_type == null
}

function peekRequiresDimensionLock({ taskRow, peekRow }) {
  if (taskRow?.task_type === 'sale_return_out') return true
  if (!peekRow) return false
  return Number(peekRow.container_type) === 2
}

function resolvePickStrategy({ taskRow, containerRow, qty }) {
  if (taskRow?.task_type === 'sale_return_out') {
    return { kind: PICK_STRATEGY.SALE_RETURN_REVERSE, isExtract: false, isForbidden: false, sourceRefType: null }
  }
  const containerType = Number(containerRow.container_type)
  if (containerType === 2) {
    return { kind: PICK_STRATEGY.EXTRACT_PLASTIC_BOX, isExtract: true, isForbidden: false, sourceRefType: 'plastic_box_pick' }
  }
  const remainingQty = roundQty(Number(containerRow.remaining_qty))
  const pickQty = roundQty(Number(qty))
  if (containerType === 1 && remainingQty > 0 && pickQty < remainingQty) {
    return { kind: PICK_STRATEGY.FORBID_WHOLE_CASE_PARTIAL, isExtract: false, isForbidden: true, sourceRefType: null }
  }
  return { kind: PICK_STRATEGY.LOCK_WHOLE_CONTAINER, isExtract: false, isForbidden: false, sourceRefType: null }
}

/**
 * 仓库规则：彻底禁止大箱散拣。普通箱只允许整箱拿走；需要零散或中小箱时，必须先拆成小箱或放入散件盒。
 */
function assertWholeCaseNotPartialPick(containerRow, qty) {
  const remainingQty = roundQty(Number(containerRow.remaining_qty))
  const pickQty = roundQty(Number(qty))
  throw new AppError(
    `普通大箱不可直接散拣（箱内余量 ${remainingQty}，本次需拣 ${pickQty}），请先拆成小箱或补货入散件盒后再扫码拣货`,
    400,
    'WHOLE_CASE_PARTIAL_PICK_FORBIDDEN',
  )
}

/**
 * 销售退货返货出库的容器白名单校验：只允许扫原退货单入库且已预锁给本任务的容器。
 */
async function assertSaleReturnReverseContainerOwned(conn, { taskId, taskRow, containerId, containerRow }) {
  const [[owned]] = await conn.query(
    `SELECT 1 AS ok FROM inventory_containers c
       JOIN return_tasks rt ON rt.id = c.source_ref_id AND rt.return_type = 'sale'
      WHERE c.id = ? AND c.source_ref_type = 'sale_return'
        AND rt.return_id = ? AND rt.deleted_at IS NULL
      LIMIT 1`,
    [containerId, taskRow.return_id],
  )
  if (!owned) {
    throw new AppError(
      '该库存条码不是这张退货单退回来的货，不能用于返货出库；返货只能退回原退货单已入库的那批货',
      409,
      'SALE_RETURN_REVERSE_CONTAINER_NOT_OWNED',
    )
  }
  if (containerRow.locked_by_task_id == null || Number(containerRow.locked_by_task_id) !== Number(taskId)) {
    throw new AppError(
      '该库存条码不在本返货出库单预定的返货范围内（未随返货任务一起锁定），无法扫码；若确信有误请联系管理员核查',
      409,
      'SALE_RETURN_REVERSE_CONTAINER_NOT_RESERVED',
    )
  }
}

module.exports = {
  PICK_STRATEGY,
  isNormalSaleOutTask,
  peekRequiresDimensionLock,
  resolvePickStrategy,
  assertWholeCaseNotPartialPick,
  assertSaleReturnReverseContainerOwned,
}
