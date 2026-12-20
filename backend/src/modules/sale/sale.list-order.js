'use strict'

const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')

// 列表、状态统计及全量导出共用待办定义。同秒单据按编号稳定排序。
function saleListOrder(focus, alias) {
  const so = assertSqlIdentifier(alias, 'sale order')
  if (focus !== 'pending') return { pendingWhere: '', orderSql: `${so}.created_at DESC,${so}.id DESC` }
  const pendingTask = `EXISTS (SELECT 1 FROM warehouse_tasks focus_task WHERE focus_task.sale_order_id=${so}.id AND focus_task.deleted_at IS NULL AND focus_task.status<>8 AND (focus_task.cancel_requested_at IS NOT NULL OR focus_task.adjustment_requested_at IS NOT NULL))`
  const pendingCredit = `EXISTS (SELECT 1 FROM sale_credit_overrides focus_credit LEFT JOIN sale_credit_approval_proofs focus_proof ON focus_proof.override_id=focus_credit.id AND focus_proof.sale_order_id=focus_credit.sale_order_id WHERE focus_credit.sale_order_id=${so}.id AND focus_credit.deleted_at IS NULL AND focus_credit.status=2 AND (focus_proof.expires_at IS NULL OR focus_proof.expires_at > NOW()) AND NOT EXISTS (SELECT 1 FROM sale_credit_overrides focus_newer WHERE focus_newer.sale_order_id=focus_credit.sale_order_id AND focus_newer.id>focus_credit.id))`
  return {
    pendingWhere: ` AND (${so}.status IN (1,2,3,6) OR ${pendingTask})`,
    orderSql: `CASE WHEN ${pendingTask} THEN 0 WHEN ${pendingCredit} THEN 1 ELSE 2 END, ${so}.created_at ASC,${so}.id ASC`,
  }
}

module.exports = { saleListOrder }
