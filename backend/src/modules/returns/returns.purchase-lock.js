const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { lockStatusRow } = require('../../utils/statusTransition')
const purchaseCash = require('../purchase/purchase.cash-money')

const invalidSource = () => new AppError('采购退货来源缺失或不一致，请核对原采购单和明细', 409, 'PURCHASE_RETURN_SOURCE_INVALID')
const changedSource = () => new AppError('采购退货来源已变化，请刷新后核对', 409, 'PURCHASE_RETURN_SOURCE_CHANGED')
const validId = id => Number.isSafeInteger(Number(id)) && Number(id) > 0

// 只定位，调用方在begin之前读取；不能把这份数据当锁后的授权或执行事实。
async function peekPurchaseReturn(conn, id) {
  const [[row]] = await conn.query('SELECT id, purchase_order_id, purchase_order_no, supplier_id, warehouse_id FROM purchase_returns WHERE id=? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('采购退货单不存在', 404)
  return row
}

async function lockPurchaseReturn(conn, identity, scopeWarehouseIds = null, { cashProof = false } = {}) {
  let po = null
  if (identity.purchase_order_id != null) {
    if (!validId(identity.purchase_order_id)) throw invalidSource()
    const [[row]] = await conn.query('SELECT id, order_no, supplier_id, warehouse_id, total_amount, cash_basis, tax_included, tax_rate, cash_basis IS NOT NULL AS has_cash_basis FROM purchase_orders WHERE id=? AND deleted_at IS NULL FOR SHARE', [identity.purchase_order_id])
    if (!row) throw invalidSource()
    po = row
    assertInScope(scopeWarehouseIds, po.warehouse_id, '原采购单')
  }
  const row = await lockStatusRow(conn, {
    table: 'purchase_returns', id: identity.id,
    columns: 'id, return_no, purchase_order_id, purchase_order_no, supplier_id, supplier_name, warehouse_id, warehouse_name, total_amount, cash_execution_basis, status',
    entityName: '采购退货单',
  })
  if (Number(row.purchase_order_id || 0) !== Number(identity.purchase_order_id || 0)
    || row.purchase_order_no !== identity.purchase_order_no
    || Number(row.supplier_id) !== Number(identity.supplier_id)
    || Number(row.warehouse_id) !== Number(identity.warehouse_id)) throw changedSource()
  assertInScope(scopeWarehouseIds, row.warehouse_id, '采购退货单')
  if (po && (Number(po.supplier_id) !== Number(row.supplier_id)
    || Number(po.warehouse_id) !== Number(row.warehouse_id)
    || (row.purchase_order_no && po.order_no !== row.purchase_order_no))) throw invalidSource()
  const [items] = await conn.query(
    `SELECT pri.*, poi.id AS source_item_id, poi.order_id AS source_order_id, poi.product_id AS source_product_id
     FROM purchase_return_items pri LEFT JOIN purchase_order_items poi ON poi.id=pri.purchase_item_id
     WHERE pri.return_id=? ORDER BY pri.id FOR SHARE`, [row.id],
  )
  for (const item of items) {
    if (po) {
      if (!validId(item.purchase_item_id) || Number(item.source_item_id) !== Number(item.purchase_item_id)
        || Number(item.source_order_id) !== Number(po.id) || Number(item.source_product_id) !== Number(item.product_id)) throw invalidSource()
    } else if (item.purchase_item_id != null) throw invalidSource()
  }
  // 无准确PO且全部明细无来源的旧单（包括仅文本单号）保持原入口，不据文本猜原单或AP。
  const context={row,items,po,cashFact:null}
  if(cashProof)await provePurchaseReturnCash(conn,context)
  return context
}

async function provePurchaseReturnCash(conn,context){
  const {row,items,po}=context
  if (po) {
    const [original] = await conn.query('SELECT * FROM purchase_order_items WHERE order_id=? ORDER BY id FOR SHARE', [po.id])
    const snapshot = purchaseCash.basisForExecution(po, original, row)
    context.cashFact = row.cash_execution_basis ? purchaseCash.validateReturn(snapshot,row,items,original) : po.cash_basis ? purchaseCash.review('新采购退货缺少冻结证明') : purchaseCash.legacyReturn(snapshot,row,items)
  }
  return context
}

// 查源、开单、确认和出库共用同一快照的收退量与来源校验。只读，不反锁收货任务。
// COUNT 对不上时返回 NULL 表示错链，空集仍为 0。不可按操作者仓库过滤后再相减，
// 否则既可能虚增实收，也可能少扣已退。另从单头反查错挂到别单明细的活动记录。
async function readPurchaseReturnSources(conn, purchaseOrderId) {
  const [rows] = await conn.query(
    `SELECT poi.*,
       (SELECT CASE WHEN COUNT(*)=COUNT(CASE WHEN iti.purchase_order_id=poi.order_id
                         AND iti.product_id=poi.product_id AND it.warehouse_id=po.warehouse_id THEN 1 END)
                    THEN COALESCE(SUM(iti.received_qty),0) END
          FROM inbound_task_items iti JOIN inbound_tasks it ON it.id=iti.task_id
         WHERE iti.purchase_item_id=poi.id AND it.deleted_at IS NULL AND it.status IN (3,4)
       ) AS received_qty,
       (SELECT CASE WHEN COUNT(*)=COUNT(CASE WHEN pr.purchase_order_id=poi.order_id
                         AND pri.product_id=poi.product_id AND pr.warehouse_id=po.warehouse_id
                         AND pr.supplier_id=po.supplier_id
                         AND (pr.purchase_order_no IS NULL OR pr.purchase_order_no='' OR pr.purchase_order_no=po.order_no)
                         THEN 1 END)
                    THEN COALESCE(SUM(pri.quantity),0) END
          FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id=pri.return_id
         WHERE pri.purchase_item_id=poi.id AND pr.deleted_at IS NULL AND pr.status<>4
       ) AS returned_qty,
       EXISTS(SELECT 1 FROM inbound_task_items i JOIN inbound_tasks t ON t.id=i.task_id
          LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id AND p.order_id=i.purchase_order_id
         WHERE i.purchase_order_id=? AND t.deleted_at IS NULL AND t.status IN (3,4) AND p.id IS NULL
       ) AS invalid_inbound_item,
       EXISTS(SELECT 1 FROM purchase_returns r JOIN purchase_return_items i ON i.return_id=r.id
          LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id AND p.order_id=r.purchase_order_id
         WHERE r.purchase_order_id=? AND r.deleted_at IS NULL AND r.status<>4 AND p.id IS NULL
       ) AS invalid_return_item
       FROM purchase_order_items poi JOIN purchase_orders po ON po.id=poi.order_id AND po.deleted_at IS NULL
      WHERE poi.order_id=? ORDER BY poi.id`,
    [purchaseOrderId, purchaseOrderId, purchaseOrderId],
  )
  if (rows.some(row => row.received_qty == null || row.returned_qty == null
    || Number(row.invalid_inbound_item) || Number(row.invalid_return_item))) throw invalidSource()
  return rows
}

module.exports = { peekPurchaseReturn, lockPurchaseReturn, provePurchaseReturnCash, readPurchaseReturnSources }
