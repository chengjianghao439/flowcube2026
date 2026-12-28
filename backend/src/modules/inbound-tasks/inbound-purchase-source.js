const AppError = require('../../utils/AppError')

const validId = id => Number.isSafeInteger(Number(id)) && Number(id) > 0
const invalidSource = () => new AppError('收货明细的采购来源缺失或不一致，请先修复来源关联', 409, 'INBOUND_PURCHASE_SOURCE_INVALID')

function validateSourceItems(rows) {
  if (!rows.length) throw invalidSource()
  for (const r of rows) {
    if (!validId(r.purchase_order_id) || !validId(r.purchase_item_id)
      || Number(r.source_item_id) !== Number(r.purchase_item_id)
      || Number(r.source_order_id) !== Number(r.purchase_order_id)
      || Number(r.source_product_id) !== Number(r.product_id)) throw invalidSource()
  }
  return [...new Set(rows.map(r => Number(r.purchase_order_id)))].sort((a, b) => a - b)
}

async function assertPurchaseOrderOpen(conn, purchaseOrderId, actionLabel = '收货', { scopeWarehouseIds = null, warehouseId = null } = {}) {
  if (!validId(purchaseOrderId)) throw invalidSource()
  const [[purchaseRow]] = await conn.query(
    'SELECT id, order_no, status, warehouse_id FROM purchase_orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
    [purchaseOrderId],
  )
  if (!purchaseRow) throw new AppError('关联采购单不存在', 404)
  // 原来源断言可作为纯模块离线加载；仅新限仓调用加载含DB读取能力的范围工具。
  if (Array.isArray(scopeWarehouseIds)) require('../../utils/warehouseScope').assertInScope(scopeWarehouseIds, purchaseRow.warehouse_id, '原采购单')
  if (warehouseId != null && Number(warehouseId) !== Number(purchaseRow.warehouse_id)) throw invalidSource()
  if (Number(purchaseRow.status) === 4) throw new AppError(`采购单 ${purchaseRow.order_no} 已取消，不能继续${actionLabel}`, 409)
}

const SOURCE_COLUMNS = `i.id,i.purchase_order_id,i.purchase_item_id,i.product_id,
  p.id AS source_item_id,p.order_id AS source_order_id,p.product_id AS source_product_id`

// 调用方先锁收货任务。不能只取 DISTINCT purchase_order_id 后跳过 NULL：
// 历史单没有行来源时会漏掉取消校验，且上架后结算 JOIN 无法找到采购价格。
async function assertPurchaseOrdersOpen(conn, taskId, actionLabel = '收货', { currentRead = false, scopeWarehouseIds = null, warehouseId = null } = {}) {
  if (currentRead) {
    // 先只锁本IT的来源身份，不先锁POI；准确PO排序X门之后再当前重核完整来源。
    const [identities] = await conn.query('SELECT purchase_order_id FROM inbound_task_items WHERE task_id=? ORDER BY purchase_order_id,id FOR SHARE', [taskId])
    if (!identities.length || identities.some(row => !validId(row.purchase_order_id))) throw invalidSource()
    const ids = [...new Set(identities.map(row => Number(row.purchase_order_id)))].sort((a, b) => a - b)
    for (const id of ids) await assertPurchaseOrderOpen(conn, id, actionLabel, { scopeWarehouseIds, warehouseId })
    const [current] = await conn.query(`SELECT ${SOURCE_COLUMNS} FROM inbound_task_items i
      LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
      WHERE i.task_id=? ORDER BY i.purchase_order_id,i.id FOR SHARE`, [taskId])
    const currentIds = validateSourceItems(current)
    if (currentIds.length !== ids.length || currentIds.some((id, index) => id !== ids[index])) throw invalidSource()
    return
  }
  const [rows] = await conn.query(`SELECT ${SOURCE_COLUMNS},t.warehouse_id AS task_warehouse_id
    FROM inbound_task_items i JOIN inbound_tasks t ON t.id=i.task_id
    LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
    WHERE i.task_id=? ORDER BY i.purchase_order_id,i.id`, [taskId])
  const ids = validateSourceItems(rows)
  const taskWarehouseId = rows[0].task_warehouse_id
  if (!validId(taskWarehouseId) || (warehouseId != null && Number(warehouseId) !== Number(taskWarehouseId))) throw invalidSource()
  for (const id of ids) await assertPurchaseOrderOpen(conn, id, actionLabel, { scopeWarehouseIds, warehouseId: taskWarehouseId })
}

// 重算必须先证明来源完整，不能用空 JOIN 汇总的 0 冲掉历史应付。
// 仓库/采购业务仍负责原有锁顺序和事务，本校验不新增容器写入或库存维度锁。
async function assertPurchaseSettlementSources(conn, purchaseOrderId) {
  // 按行声明的采购单和实际 POI 双向追溯。分开走采购单与采购明细索引，
  // 不把跨表 OR 放在整张收货明细上。混单不以任务头代替行来源。
  const [rows] = await conn.query(`SELECT ${SOURCE_COLUMNS},
      t.warehouse_id AS task_warehouse_id,po.warehouse_id AS source_warehouse_id
    FROM (
      SELECT i.id FROM inbound_task_items i
        WHERE i.purchase_order_id=?
      UNION ALL
      SELECT i.id FROM inbound_task_items i JOIN inbound_tasks t ON t.id=i.task_id
        WHERE i.purchase_order_id IS NULL AND t.purchase_order_id=?
      UNION ALL
      SELECT i.id FROM purchase_order_items p JOIN inbound_task_items i ON i.purchase_item_id=p.id
        WHERE p.order_id=? AND (i.purchase_order_id IS NULL OR i.purchase_order_id<>p.order_id)
    ) linked
    JOIN inbound_task_items i ON i.id=linked.id
    JOIN inbound_tasks t ON t.id=i.task_id
    LEFT JOIN purchase_order_items p ON p.id=i.purchase_item_id
    LEFT JOIN purchase_orders po ON po.id=p.order_id AND po.deleted_at IS NULL
    WHERE t.deleted_at IS NULL AND t.status<>5`, [purchaseOrderId, purchaseOrderId, purchaseOrderId])
  if (rows.length) validateSourceItems(rows)
  if (rows.some(row => !validId(row.source_warehouse_id)
    || Number(row.source_warehouse_id) !== Number(row.task_warehouse_id))) throw invalidSource()
  const [[legacy]] = await conn.query(`SELECT id FROM inventory_containers
    WHERE source_ref_type='purchase_order' AND source_ref_id=? AND deleted_at IS NULL
      AND status<>3 AND inbound_task_item_id IS NULL LIMIT 1`, [purchaseOrderId])
  if (legacy) throw new AppError('采购单存在尚未归入收货明细的历史入库，请先核对后再结算', 409, 'PURCHASE_LEGACY_RECEIPT_UNRECONCILED')
}

module.exports = { validateSourceItems, assertPurchaseOrderOpen, assertPurchaseOrdersOpen, assertPurchaseSettlementSources }
