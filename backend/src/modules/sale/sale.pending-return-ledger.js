'use strict'

// 普通销售整行移除后，不再有销售行承载“已拣、待归还”的预占。
// 只在原行确实不存在时补入，保留行的 reserved_qty 已包含该部分。
// 整项办完之前，已归还和未归还的箱都属于本次归还，不可按剩余箱数提前释放。
const pendingRemovedReturns = `SELECT h.sale_order_id, h.warehouse_task_id, a.id AS item_id,
       a.product_id, w.warehouse_id, a.pending_return_qty,
       IF(s.status=3 AND w.sale_order_id=s.id AND w.task_type='sale_out'
          AND w.deleted_at IS NULL AND w.status BETWEEN 1 AND 6
          AND w.adjustment_requested_at IS NOT NULL AND w.cancel_requested_at IS NULL
          AND a.new_required_qty=0 AND a.pending_return_qty>0 AND a.old_required_qty>=a.pending_return_qty
          AND (SELECT COUNT(*)=1 AND MAX(t.required_qty)=0 AND MAX(t.picked_qty)=a.pending_return_qty
                 FROM warehouse_task_items t WHERE t.task_id=w.id AND t.product_id=a.product_id)
          AND NOT EXISTS (SELECT 1 FROM warehouse_tasks other
                           JOIN warehouse_task_items t ON t.task_id=other.id
                          WHERE other.sale_order_id=s.id AND other.warehouse_id=w.warehouse_id
                            AND other.task_type='sale_out' AND other.deleted_at IS NULL
                            AND other.status BETWEEN 1 AND 7 AND t.product_id=a.product_id
                            AND t.required_qty<>0)
          AND (SELECT COUNT(*)=1 FROM sale_order_adjustments ah
                 JOIN sale_order_adjustment_items ai ON ai.adjustment_id=ah.id
                WHERE ah.warehouse_task_id=w.id AND ah.status=1 AND ai.status=1 AND ai.product_id=a.product_id)
          AND (SELECT MIN(r.qty)>0 AND MIN(r.status IN (1,2))=1
                   AND COUNT(DISTINCT r.source_container_id)=COUNT(*) AND SUM(r.qty)=a.pending_return_qty
                 FROM sale_order_adjustment_container_returns r WHERE r.adjustment_item_id=a.id),
          1,0) AS valid
  FROM sale_order_adjustments h
  JOIN sale_order_adjustment_items a ON a.adjustment_id=h.id AND a.status=1
  JOIN sale_orders s ON s.id=h.sale_order_id AND s.deleted_at IS NULL
  LEFT JOIN warehouse_tasks w ON w.id=h.warehouse_task_id
 WHERE h.status=1 AND NOT (s.commercial_model <=> 'kit-v1')
   AND NOT EXISTS (SELECT 1 FROM sale_order_items i
                    WHERE i.order_id=s.id AND i.product_id=a.product_id
                      AND COALESCE(i.warehouse_id,s.warehouse_id)=w.warehouse_id)`

// 调用者已锁销售单头。仅读取本单，避免持有库存维度锁时反向锁其他任务。
async function readPendingRemovedReturns(conn, saleId) {
  const [rows] = await conn.query(`${pendingRemovedReturns} AND h.sale_order_id=?`, [saleId])
  return rows
}

module.exports = { pendingRemovedReturns, readPendingRemovedReturns }
