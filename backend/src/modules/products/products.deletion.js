'use strict'

const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const AppError = require('../../utils/AppError')

// 商品行锁与单据取商品共享锁、PDA 绑定取商品排他锁互斥。先锁再做首次一致性读，
// 引用检查本身不反向锁单据头、明细或容器。固定 SQL 只传一个主键，避免逐表请求。
async function softDelete(id) {
  await withTransaction(async conn => {
    const [[product]] = await conn.query(
      'SELECT id FROM product_items WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id],
    )
    if (!product) throw new AppError('商品不存在', 404)
    const [[inUse]] = await conn.query(
      `SELECT 1 AS linked FROM (SELECT CAST(? AS UNSIGNED) AS id) target
        WHERE EXISTS (SELECT 1 FROM inventory_stock WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM inventory_containers WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM inventory_logs WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM stock_reservations WHERE product_id=target.id AND status=1)
           OR EXISTS (SELECT 1 FROM sale_order_expected_bindings WHERE product_id=target.id AND released_at IS NULL)
           OR EXISTS (SELECT 1 FROM sale_order_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM purchase_order_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM warehouse_task_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM inbound_task_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM inventory_check_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM purchase_return_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM sale_return_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM package_items WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM scan_logs WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM price_change_requests WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM demand_forecasts WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM product_price_history WHERE product_id=target.id)
           OR EXISTS (SELECT 1 FROM product_rack_bindings WHERE product_id=target.id AND deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM kit_definition_components i JOIN kit_definitions k ON k.current_version_id=i.version_id
                       WHERE i.product_id=target.id AND k.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM price_list_items i JOIN price_lists l ON l.id=i.list_id
                       WHERE i.product_id=target.id AND l.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM stock_outbound_order_items i JOIN stock_outbound_orders o ON o.id=i.order_id
                       WHERE i.product_id=target.id AND o.deleted_at IS NULL AND o.status IN (1,2))
           OR EXISTS (SELECT 1 FROM transfer_order_items i JOIN transfer_orders o ON o.id=i.order_id
                       WHERE i.product_id=target.id AND o.deleted_at IS NULL AND o.status IN (1,2,3))
           OR EXISTS (SELECT 1 FROM inventory_disposal_items i JOIN inventory_disposal_orders o ON o.id=i.disposal_id
                       WHERE i.product_id=target.id AND o.deleted_at IS NULL AND o.status IN (1,2,3))
           OR EXISTS (SELECT 1 FROM stock_init_items i JOIN stock_init_batches b ON b.id=i.batch_id
                       WHERE i.product_id=target.id AND b.deleted_at IS NULL AND b.status IN (1,2,5,6))
           OR EXISTS (SELECT 1 FROM procurement_plan_items i JOIN procurement_plans p ON p.id=i.plan_id
                       WHERE i.product_id=target.id AND p.deleted_at IS NULL AND p.status IN (1,2) AND i.status=1)`,
      [product.id],
    )
    if (inUse) throw new AppError('商品仍有关联单据、库存、任务或配置，不能删除。请解除引用或改为停用', 409, 'PRODUCT_REFERENCED')
    await conn.query('UPDATE product_items SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [product.id])
  }, { pool })
}

module.exports = { softDelete }
