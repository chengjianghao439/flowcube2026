'use strict'

const { pendingRemovedReturns } = require('../src/modules/sale/sale.pending-return-ledger')

// 在同一只读快照中按单据类型、单据主键、商品和仓库合并两边事实。
// 使用 UNION ALL 后再汇总，保留任意一侧缺行的维度，也避免多次预占和多行退货相乘。
// 普通销售累计已占包含已发数量。套单另有组件与归还规则，不能按普通行推断。
const reservationDocumentDelta = `
WITH quantities AS (
  SELECT 'sale_order' ref_type, s.id, i.product_id, COALESCE(i.warehouse_id,s.warehouse_id) warehouse_id,
         i.reserved_qty - i.shipped_qty required_qty, 0 reserved_qty,
         (i.reserved_qty<i.shipped_qty OR i.shipped_qty<0) invalid_line, 0 invalid_source
    FROM sale_orders s
    JOIN sale_order_items i ON i.order_id=s.id
   WHERE s.deleted_at IS NULL AND s.status IN (2,3,6) AND NOT (s.commercial_model <=> 'kit-v1')
  UNION ALL
  SELECT 'sale_order', p.sale_order_id, p.product_id, p.warehouse_id,
         IF(p.valid=1,p.pending_return_qty,0),0,0,p.valid<>1
    FROM (${pendingRemovedReturns}) p
  UNION ALL
  SELECT 'sale_order', r.ref_id, r.product_id, r.warehouse_id, 0, r.qty, r.qty<=0, 0
    FROM stock_reservations r
    JOIN sale_orders s ON s.id=r.ref_id
   WHERE r.ref_type='sale_order' AND r.status=1
     AND s.deleted_at IS NULL AND s.status IN (2,3,6) AND NOT (s.commercial_model <=> 'kit-v1')
  UNION ALL
  SELECT 'purchase_return', p.id, i.product_id, p.warehouse_id, i.quantity, 0, i.quantity<=0, 0
    FROM purchase_returns p
    JOIN purchase_return_items i ON i.return_id=p.id
   WHERE p.deleted_at IS NULL AND p.status=2
  UNION ALL
  SELECT 'purchase_return', r.ref_id, r.product_id, r.warehouse_id, 0, r.qty, r.qty<=0,
         (p.id IS NULL OR p.deleted_at IS NOT NULL OR p.status<>2 OR NOT (p.return_no <=> r.ref_no))
    FROM stock_reservations r
    LEFT JOIN purchase_returns p ON p.id=r.ref_id
   WHERE r.ref_type='purchase_return' AND r.status=1
), totals AS (
  SELECT ref_type,id,product_id,warehouse_id,
         SUM(required_qty) required_qty,SUM(reserved_qty) reserved_qty,
         MAX(invalid_source) bad_source,MAX(invalid_line) bad_line
    FROM quantities GROUP BY ref_type,id,product_id,warehouse_id
)
SELECT ref_type,id,product_id,warehouse_id,required_qty,reserved_qty,
       CASE WHEN bad_source THEN 'source' WHEN bad_line THEN 'line' ELSE 'amount' END reason
  FROM totals
 WHERE bad_source OR bad_line OR required_qty<>reserved_qty`

module.exports = { reservationDocumentDelta }
