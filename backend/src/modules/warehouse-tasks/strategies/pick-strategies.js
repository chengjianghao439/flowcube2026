'use strict'

const AppError = require('../../../utils/AppError')

/**
 * PDA 拣货扫码策略标识：
 * - sale_return_reverse：销售退货返货出库（仅允许预锁的同退货单容器）
 * - extract_plastic_box：普通销售出库扫塑料盒（container_type=2，即时扣盒拆新 I 码）
 * - extract_partial_container：普通销售出库扫普通大箱部分取货（container_type=1 且 qty < remaining_qty）
 * - lock_whole_container：普通销售整箱拿走（qty === remaining_qty）或采购退货整容器锁定
 */
const PICK_STRATEGY = Object.freeze({
  SALE_RETURN_REVERSE: 'sale_return_reverse',
  EXTRACT_PLASTIC_BOX: 'extract_plastic_box',
  EXTRACT_PARTIAL_CONTAINER: 'extract_partial_container',
  LOCK_WHOLE_CONTAINER: 'lock_whole_container',
})

function isNormalSaleOutTask(taskRow) {
  return taskRow?.task_type === 'sale_out' || taskRow?.task_type == null
}

function peekRequiresDimensionLock({ taskRow, peekRow, qty }) {
  if (taskRow?.task_type === 'sale_return_out') return true
  if (!isNormalSaleOutTask(taskRow) || !peekRow) return false
  const peekType = Number(peekRow.container_type)
  const peekRemain = Number(peekRow.remaining_qty)
  return peekType === 2 || (peekType === 1 && Number(qty) < peekRemain)
}

function resolvePickStrategy({ taskRow, containerRow, qty }) {
  if (taskRow?.task_type === 'sale_return_out') {
    return { kind: PICK_STRATEGY.SALE_RETURN_REVERSE, isExtract: false, sourceRefType: null }
  }
  const normalSale = isNormalSaleOutTask(taskRow)
  const containerType = Number(containerRow.container_type)
  if (normalSale && containerType === 2) {
    return { kind: PICK_STRATEGY.EXTRACT_PLASTIC_BOX, isExtract: true, sourceRefType: 'plastic_box_pick' }
  }
  if (normalSale && containerType === 1 && Number(qty) < Number(containerRow.remaining_qty)) {
    return { kind: PICK_STRATEGY.EXTRACT_PARTIAL_CONTAINER, isExtract: true, sourceRefType: 'container_partial_pick' }
  }
  return { kind: PICK_STRATEGY.LOCK_WHOLE_CONTAINER, isExtract: false, sourceRefType: null }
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
  assertSaleReturnReverseContainerOwned,
}
