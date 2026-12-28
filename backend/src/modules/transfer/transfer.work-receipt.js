'use strict'

const { actionBase, receiptAction, assertResource, assertWarehouse } = require('../warehouse-tasks/warehouse-work-receipt')

// 和四个作业写入口一致，只有扫码出库按源仓，入库与到货差异均由目标仓执行。
const sides = {
  'transfer.scanOut': 'from_warehouse_id',
  'transfer.scanIn': 'to_warehouse_id',
  'transfer.discrepancy.report': 'to_warehouse_id',
  'transfer.discrepancy.execute': 'to_warehouse_id',
}

const isWorkAction = action => actionBase(action, sides) != null
async function assertWorkReceipt(db, receipt, scopeIds, context = {}) {
  const action = receiptAction(receipt, context, sides)
  if (!action) return
  const id = assertResource(receipt, context, action, 'transfer_order', 'transferId')
  const [[row]] = await db.query(
    'SELECT from_warehouse_id, to_warehouse_id FROM transfer_orders WHERE id = ? AND deleted_at IS NULL', [id],
  )
  assertWarehouse(row?.[sides[action]], receipt.data, scopeIds, context)
}

module.exports = { isWorkAction, assertWorkReceipt }
