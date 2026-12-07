'use strict'

const AppError = require('../../../utils/AppError')

/**
 * 仓库任务出库策略标识：
 * - ordinary_sale_out：普通销售出库（含处置关联销售单）
 * - kit_sale_out：成套配件销售出库（commercial_model === 'kit-v1'）
 * - purchase_return：采购退货出库（冲减应付、重校移动加权成本）
 * - sale_return_out：销售退货返货出库（整批退回客户、零应收改动）
 */
const SHIP_STRATEGY = Object.freeze({
  ORDINARY_SALE_OUT: 'ordinary_sale_out',
  KIT_SALE_OUT: 'kit_sale_out',
  PURCHASE_RETURN: 'purchase_return',
  SALE_RETURN_OUT: 'sale_return_out',
})

/**
 * 根据已锁定的任务行与销售单行解析唯一出库策略，取代散落在主链中的多重否定分支。
 */
function resolveShipStrategy(taskRow, saleRow = null) {
  const taskType = taskRow?.task_type || 'sale_out'
  if (taskType === 'purchase_return') {
    return {
      kind: SHIP_STRATEGY.PURCHASE_RETURN,
      isReturnOut: true,
      isPurchaseReturn: true,
      isSaleReturnReverse: false,
      isCommercialKit: false,
      needsProductXLockBeforePrecision: true,
      requiresCheckPackPrintWaybillClosure: false,
      requiresSaleReturnReverseClosure: false,
      reservationRefType: 'purchase_return',
      reservationRefId: Number(taskRow.return_id),
      shouldUpdateSaleCostSnapshot: false,
    }
  }
  if (taskType === 'sale_return_out') {
    if (taskRow.sale_order_id != null) {
      throw new AppError(
        '返货出库任务不应关联销售单（销售退货返货不涉及销售单与应收账款），请联系管理员核查',
        500,
        'SALE_RETURN_REVERSE_SALE_ORDER_FORBIDDEN',
      )
    }
    return {
      kind: SHIP_STRATEGY.SALE_RETURN_OUT,
      isReturnOut: true,
      isPurchaseReturn: false,
      isSaleReturnReverse: true,
      isCommercialKit: false,
      needsProductXLockBeforePrecision: false,
      requiresCheckPackPrintWaybillClosure: false,
      requiresSaleReturnReverseClosure: true,
      reservationRefType: null,
      reservationRefId: null,
      shouldUpdateSaleCostSnapshot: false,
    }
  }
  const isKit = saleRow?.commercial_model === 'kit-v1'
  return {
    kind: isKit ? SHIP_STRATEGY.KIT_SALE_OUT : SHIP_STRATEGY.ORDINARY_SALE_OUT,
    isReturnOut: false,
    isPurchaseReturn: false,
    isSaleReturnReverse: false,
    isCommercialKit: isKit,
    needsProductXLockBeforePrecision: false,
    requiresCheckPackPrintWaybillClosure: true,
    requiresSaleReturnReverseClosure: false,
    reservationRefType: 'sale_order',
    reservationRefId: saleRow ? Number(saleRow.id) : (taskRow.sale_order_id != null ? Number(taskRow.sale_order_id) : null),
    shouldUpdateSaleCostSnapshot: Boolean(saleRow || taskRow.sale_order_id),
  }
}

/**
 * 校验出库任务与来源单据的身份一致性（已持锁后调用）。
 */
function assertShipSourceIdentity({ taskRow, taskIdentity, saleRow, lockedPurchaseReturn }) {
  if (taskIdentity && (taskRow.task_type !== taskIdentity.task_type
    || Number(taskRow.return_id || 0) !== Number(taskIdentity.return_id || 0)
    || Number(taskRow.sale_order_id || 0) !== Number(taskIdentity.sale_order_id || 0)
    || Number(taskRow.warehouse_id) !== Number(taskIdentity.warehouse_id))) {
    throw new AppError('出库任务来源已变化，请刷新后核对', 409, 'PURCHASE_RETURN_SOURCE_CHANGED')
  }
  if (taskRow.task_type === 'purchase_return' && (!lockedPurchaseReturn
    || Number(taskRow.return_id) !== Number(lockedPurchaseReturn.row.id)
    || Number(taskRow.warehouse_id) !== Number(lockedPurchaseReturn.row.warehouse_id)
    || taskRow.sale_order_id != null)) {
    throw new AppError('采购退货出库来源不一致，请核对', 409, 'PURCHASE_RETURN_SOURCE_CHANGED')
  }
  if (taskRow.task_type === 'sale_out' && (!saleRow || Number(taskRow.sale_order_id) !== Number(saleRow.id))) {
    throw new AppError('销售出库任务归属已变化，请刷新后核对', 409, 'SALE_SHIP_SOURCE_CHANGED')
  }
}

module.exports = {
  SHIP_STRATEGY,
  resolveShipStrategy,
  assertShipSourceIdentity,
}
