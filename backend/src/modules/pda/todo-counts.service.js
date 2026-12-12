/**
 * pda/todo-counts — PDA 工作台「作业待办通知」聚合计数
 *
 * 按当前 PDA 设备绑定的仓库（req.pda.warehouseId）统计各作业的待办数量，
 * 供工作台顶部汇总条 + 图标角标展示。设备未绑仓库时仍受登录用户仓库范围与作业权限限制。
 *
 * 口径说明（与各作业列表页保持一致）：
 * - inbound      收货订单：status IN (1待收货, 2收货中)，且已提交到 PDA（submitted_at 非空）
 *                 —— 收完货进入 3(待上架) 后立即转入 putaway 计数，不在收货列表停留。
 * - putaway      扫码上架：status = 3(待上架) 或「status = 2(收货中) 且有待上架容器」，且已提交到 PDA
 * - picking      拣货：warehouse_tasks status IN (1待拣货, 2拣货中) 且未在拣货退回
 * - checking     复核：warehouse_tasks status = 4 待复核
 * - packing      打包：warehouse_tasks status = 5 待打包
 * - shipping     待出库：warehouse_tasks status = 6
 * - saleReturn   销售退货：return_tasks status IN (1,2,3,4) 且已提交
 * - transfer     调拨：transfer_orders status IN (2待出库, 3在途)，设备仓库在 from/to 任一
 * - stockcheck   盘点：inventory_checks status = 1 进行中且仍有未扫明细（或历史无明细空单）
 * - cancelReturn 拣货退回：warehouse_tasks cancel_requested_at 非空（逆向归还中）
 * - adjustments  改单确认：warehouse_tasks adjustment_requested_at 非空
 */
const { scopeFilter } = require('../../utils/warehouseScope')
const { PERMISSIONS } = require('../../constants/permissions')
const { pool } = require('../../config/db')
const { WT_STATUS_PICK_POOL } = require('../../constants/warehouseTaskStatus')

async function getTodoCounts(warehouseId, scopeWarehouseIds = null, user = null) {
  const wh = warehouseId ? Number(warehouseId) : null
  // 设备仓库与用户范围取交集；空范围由 scopeFilter 编译为恒假条件。
  const effectiveScope = wh ? (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.map(Number).includes(wh) ? [] : [wh]) : scopeWarehouseIds
  const scope = scopeFilter(effectiveScope, 'warehouse_id')
  const whCond = scope.sql
  const whParams = scope.params
  const itScope = scopeFilter(effectiveScope, 'it.warehouse_id')
  const icScope = scopeFilter(effectiveScope, 'ic.warehouse_id')
  const fromScope = scopeFilter(effectiveScope, 'from_warehouse_id')
  const toScope = scopeFilter(effectiveScope, 'to_warehouse_id')

  const [inboundRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inbound_tasks
     WHERE status IN (1,2) AND deleted_at IS NULL AND submitted_at IS NOT NULL ${whCond}`,
    whParams,
  )

  const [putawayRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inbound_tasks it
     WHERE it.deleted_at IS NULL AND it.submitted_at IS NOT NULL
       AND (
         it.status = 3
         OR (
           it.status = 2
           AND EXISTS (
             SELECT 1 FROM inventory_containers c
             WHERE c.inbound_task_id = it.id
               AND c.status = 4
               AND c.deleted_at IS NULL
           )
         )
       ) ${itScope.sql}`,
    itScope.params,
  )

  const [taskRows] = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN status IN (${WT_STATUS_PICK_POOL.join(',')}) AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS picking,
       COALESCE(SUM(CASE WHEN status = 3 AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS sorting,
       COALESCE(SUM(CASE WHEN status = 4 AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS checking,
       COALESCE(SUM(CASE WHEN status = 5 AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS packing,
       COALESCE(SUM(CASE WHEN status = 6 AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS shipping,
       COALESCE(SUM(CASE WHEN task_type = 'purchase_return' AND status IN (${[...WT_STATUS_PICK_POOL, 6].join(',')}) AND cancel_requested_at IS NULL AND adjustment_requested_at IS NULL THEN 1 ELSE 0 END),0) AS purchase_return,
       COALESCE(SUM(CASE WHEN cancel_requested_at IS NOT NULL THEN 1 ELSE 0 END),0) AS cancel_return,
       COALESCE(SUM(CASE WHEN adjustment_requested_at IS NOT NULL THEN 1 ELSE 0 END),0) AS adjustments
     FROM warehouse_tasks
     WHERE deleted_at IS NULL ${whCond}`,
    whParams,
  )

  const [returnRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM return_tasks
     WHERE status IN (1,2,3,4) AND deleted_at IS NULL AND submitted_at IS NOT NULL ${whCond}`,
    whParams,
  )

  // 调拨按方向匹配：待出库(2)计调出仓；在途(3)计调入仓，且若仍有未出完明细也计调出仓
  const transferCond = effectiveScope === null
    ? 'status IN (2,3)'
    : effectiveScope.length === 0
      ? '1 = 0'
      : `((status = 2 ${fromScope.sql}) OR (status = 3 ${toScope.sql}) OR (status = 3 ${fromScope.sql} AND EXISTS (SELECT 1 FROM transfer_order_items toi WHERE toi.order_id = transfer_orders.id AND toi.deducted_qty < toi.quantity)))`
  const transferParams = effectiveScope && effectiveScope.length > 0
    ? [...fromScope.params, ...toScope.params, ...fromScope.params]
    : []
  const [transferRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM transfer_orders
     WHERE deleted_at IS NULL AND ${transferCond}`,
    transferParams,
  )

  const [pendingConfirmRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inventory_containers
     WHERE status = 4 AND source_type = 'container_split'
       AND transfer_order_id IS NULL AND deleted_at IS NULL ${whCond}`,
    whParams,
  )

  const [stockOutboundRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM stock_outbound_orders
     WHERE status = 2 AND deleted_at IS NULL ${whCond}`,
    whParams,
  )

  const [disposalPdaRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inventory_disposal_orders o
     WHERE o.status = 3 AND o.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM inventory_disposal_conversions c WHERE c.original_disposal_id = o.id)
       AND EXISTS (SELECT 1 FROM inventory_disposal_items i WHERE i.disposal_id = o.id)
       AND NOT EXISTS (SELECT 1 FROM inventory_disposal_items i WHERE i.disposal_id = o.id AND i.dispose_type <> 3)
       ${scopeFilter(effectiveScope, 'o.warehouse_id').sql}`,
    scopeFilter(effectiveScope, 'o.warehouse_id').params,
  )

  const [inboundVoidRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inbound_tasks
     WHERE void_requested_at IS NOT NULL AND status IN (2, 3, 4) AND deleted_at IS NULL ${whCond}`,
    whParams,
  )

  const [stockInitRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM stock_init_batches
     WHERE status IN (1, 2, 6) AND deleted_at IS NULL ${whCond}`,
    whParams,
  )

  const [checkRows] = await pool.query(
    `SELECT COUNT(*) AS n FROM inventory_checks ic
     WHERE ic.deleted_at IS NULL
       AND (
         ic.status = 5
         OR (
           ic.status = 1
           AND (
             EXISTS (
               SELECT 1 FROM inventory_check_items ici
               WHERE ici.check_id = ic.id AND ici.actual_qty IS NULL
             )
             OR NOT EXISTS (
               SELECT 1 FROM inventory_check_items ici
               WHERE ici.check_id = ic.id
             )
           )
         )
       ) ${icScope.sql}`,
    icScope.params,
  )

  const counts = {
    inbound: Number(inboundRows[0].n),
    putaway: Number(putawayRows[0].n),
    picking: Number(taskRows[0].picking),
    sorting: Number(taskRows[0].sorting),
    checking: Number(taskRows[0].checking),
    packing: Number(taskRows[0].packing),
    shipping: Number(taskRows[0].shipping),
    purchaseReturn: Number(taskRows[0].purchase_return),
    saleReturn: Number(returnRows[0].n),
    transfer: Number(transferRows[0].n),
    stockcheck: Number(checkRows[0].n),
    cancelReturn: Number(taskRows[0].cancel_return),
    adjustments: Number(taskRows[0].adjustments),
    pendingConfirm: Number(pendingConfirmRows[0].n),
    miscOutbound: Number(stockOutboundRows[0].n) + Number(disposalPdaRows[0].n),
    inboundVoid: Number(inboundVoidRows[0].n),
    stockInit: Number(stockInitRows[0].n),
  }
  if (user && Number(user.roleId) !== 1) {
    const permissions = new Set(user.permissions || [])
    const required = {
      inbound: PERMISSIONS.INBOUND_ORDER_VIEW, putaway: PERMISSIONS.INBOUND_PUTAWAY_EXECUTE,
      picking: PERMISSIONS.WAREHOUSE_TASK_PICK,
      sorting: PERMISSIONS.WAREHOUSE_TASK_SORT,
      checking: PERMISSIONS.WAREHOUSE_TASK_CHECK, packing: PERMISSIONS.WAREHOUSE_TASK_PACK,
      shipping: PERMISSIONS.WAREHOUSE_TASK_SHIP, purchaseReturn: PERMISSIONS.WAREHOUSE_TASK_VIEW, saleReturn: PERMISSIONS.RETURN_ORDER_VIEW,
      transfer: PERMISSIONS.TRANSFER_ORDER_VIEW, stockcheck: PERMISSIONS.STOCKCHECK_VIEW,
      cancelReturn: PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW, adjustments: PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW,
      pendingConfirm: PERMISSIONS.INVENTORY_CONTAINER_SPLIT,
      inboundVoid: PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE,
    }
    for (const [key, permission] of Object.entries(required)) if (!permissions.has(permission)) counts[key] = 0
    if (!permissions.has(PERMISSIONS.STOCK_OUTBOUND_EXECUTE) && !permissions.has(PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE)) {
      counts.miscOutbound = 0
    }
    if (!permissions.has(PERMISSIONS.STOCK_INIT_EXECUTE)) {
      counts.stockInit = 0
    }
  }
  return counts
}

module.exports = { getTodoCounts }
