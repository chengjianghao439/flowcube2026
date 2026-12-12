const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const sortingBinSvc = require('../sorting-bins/sorting-bins.service')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { logSideEffectFailure, assertTaskScope } = require('./warehouse-tasks.helpers')
const { scopeFilter } = require('../../utils/warehouseScope')
const { readCancelHandoff } = require('./warehouse-tasks.handoff')

/**
 * PDA「拣货退回」任务池：列出所有正在拣货退回中（cancel_requested_at 非空）的任务，
 * 每条附带该任务名下仍锁定的容器数，供操作员挑选处理。
 */
async function listPendingCancelReturns(warehouseId, scopeWarehouseIds = null) {
  // 与主列表 findAll 同口径接入用户仓库数据范围：受限用户只看授权仓库的待归还任务
  const scope = scopeFilter(scopeWarehouseIds, 'wt.warehouse_id')
  const [rows] = await pool.query(
    `SELECT wt.id, wt.task_no, wt.sale_order_no, wt.customer_name, wt.warehouse_id, wt.warehouse_name,
            wt.status, wt.cancel_requested_at,
            COALESCE(NULLIF(wt.remark, ''), so.remark) AS remark,
            (SELECT COUNT(*) FROM warehouse_task_items wti WHERE wti.task_id = wt.id) AS itemCount,
            (SELECT COUNT(*) FROM inventory_containers c WHERE c.locked_by_task_id = wt.id) AS containersRemaining,
            (SELECT COUNT(*) FROM scan_logs sl WHERE sl.task_id = wt.id AND sl.scan_purpose = 3) AS containersReturned,
            (SELECT COUNT(*) FROM packages p WHERE p.warehouse_task_id = wt.id AND p.status = 2) AS packagesRemaining
       FROM warehouse_tasks wt
       LEFT JOIN sale_orders so ON so.id = wt.sale_order_id
      WHERE wt.cancel_requested_at IS NOT NULL
        AND wt.deleted_at IS NULL
        ${warehouseId ? 'AND wt.warehouse_id = ?' : ''}${scope.sql}
      ORDER BY wt.cancel_requested_at ASC`,
    [...(warehouseId ? [warehouseId] : []), ...scope.params],
  )
  return rows.map(r => ({
    id: Number(r.id),
    taskNo: r.task_no,
    saleOrderNo: r.sale_order_no || null,
    customerName: r.customer_name,
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name,
    status: Number(r.status),
    remark: r.remark || null,
    cancelRequestedAt: r.cancel_requested_at,
    itemCount: Number(r.itemCount || 0),
    containersRemaining: Number(r.containersRemaining),
    containersReturned: Number(r.containersReturned || 0),
    packagesRemaining: Number(r.packagesRemaining),
  }))
}

/**
 * 逆向归还详情：该任务名下所有仍 locked_by_task_id=taskId 的容器，附原库位信息作为归还提示。
 * 与 warehouse-tasks.command.js 的 cancel() 里查询归还指引的逻辑保持一致口径。
 */
async function getCancelReturnDetail(taskId, scopeWarehouseIds = null) {
  const [[taskRow]] = await pool.query(
    `SELECT wt.id, wt.task_no, wt.status, wt.sale_order_id, wt.cancel_requested_at, wt.warehouse_id, wt.warehouse_name, wt.customer_name,
            so.commercial_model
       FROM warehouse_tasks wt LEFT JOIN sale_orders so ON so.id=wt.sale_order_id
       WHERE wt.id = ? AND wt.deleted_at IS NULL`,
    [taskId],
  )
  if (!taskRow) throw new AppError('仓库任务不存在', 404)
  assertTaskScope(taskRow, { scopeWarehouseIds })
  const handoff = await readCancelHandoff(pool, taskRow, scopeWarehouseIds)
  const [containers] = await pool.query(
    `SELECT c.id, c.barcode, c.product_id, c.remaining_qty, c.container_type,
            c.warehouse_id, c.locked_by_task_id, c.status, c.deleted_at,
            pi.code AS product_code, pi.name AS product_name, c.unit,
            loc.code AS location_code, loc.zone, loc.aisle, loc.rack, loc.level, loc.position
       FROM inventory_containers c
       LEFT JOIN warehouse_locations loc ON loc.id = c.location_id
       LEFT JOIN product_items pi ON pi.id = c.product_id
      WHERE c.locked_by_task_id = ?`,
    [taskId],
  )
  const taskReturnQuantities = taskRow.commercial_model === 'kit-v1'
    ? await require('./warehouse-tasks.kit-return-read').load(pool,taskRow,containers) : null
  // 只有已完成（已打印箱贴、有物理实体）的箱子需要人工扫码确认拆箱；
  // 打包中的箱子在 cancel() 发起拣货退回时已经被自动作废，不会出现在这里。
  const [packages] = await pool.query(
    `SELECT id, barcode, created_at FROM packages
      WHERE warehouse_task_id = ? AND status = 2
      ORDER BY created_at ASC`,
    [taskId],
  )
  let itemsByPackage = {}
  if (packages.length) {
    const [items] = await pool.query(
      `SELECT package_id, product_name, unit, qty FROM package_items WHERE package_id IN (?)`,
      [packages.map(p => p.id)],
    )
    itemsByPackage = items.reduce((acc, i) => {
      const key = Number(i.package_id)
      ;(acc[key] ??= []).push({ productName: i.product_name || null, unit: i.unit, qty: Number(i.qty) })
      return acc
    }, {})
  }
  return {
    id: Number(taskRow.id),
    taskNo: taskRow.task_no,
    status: Number(taskRow.status),
    cancelRequestedAt: taskRow.cancel_requested_at,
    warehouseId: Number(taskRow.warehouse_id),
    warehouseName: taskRow.warehouse_name,
    customerName: taskRow.customer_name,
    ...handoff,
    containers: containers.map(c => ({
      containerId: Number(c.id),
      barcode: c.barcode,
      productId: Number(c.product_id),
      productCode: c.product_code || null,
      productName: c.product_name || null,
      unit: c.unit || null,
      qty: Number(c.remaining_qty),
      ...(taskReturnQuantities ? { taskReturnQty:taskReturnQuantities.get(Number(c.id)), remainingQty:Number(c.remaining_qty), quantitySource:'active_pick' } : {}),
      containerKind: Number(c.container_type) === 2 || /^B/i.test(String(c.barcode || ''))
        ? 'plastic_box' : 'inventory',
      suggestedLocationCode: c.location_code || null,
      zone: c.zone || null,
      aisle: c.aisle || null,
      rack: c.rack || null,
      level: c.level || null,
      position: c.position || null,
    })),
    packages: packages.map(p => ({
      packageId: Number(p.id),
      barcode: p.barcode,
      items: itemsByPackage[Number(p.id)] || [],
    })),
  }
}

/**
 * 在归还最后一个容器的同一事务内调用：释放分拣格（若曾分配过）、sorted_qty 清零、
 * 任务真正推进为已取消(8)、清空 cancel_requested_at。调用方须已持有 warehouse_tasks
 * 该行的事务锁（同一 conn 内先 lockStatusRow 过），避免重复触发。
 */
async function finalizeCancelWithinTransaction(conn, taskId) {
  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks',
    id: taskId,
    columns: 'id, task_no, task_type, status, sorting_bin_id, sorting_bin_code',
    entityName: '仓库任务',
  })
  // 返货出库单不该走到这里：它的取消已在 warehouse-tasks.command.cancel() 源头禁止
  // （货从未离架，也没有独立的取消语义），到这一步说明上游被改动过或数据被手改。
  // 静默终态会把退货单留在「既完成不了也取消不了」的死结上，所以显式暴露。
  if (taskRow.task_type === 'sale_return_out') {
    throw new AppError(
      '返货出库单不能通过拣货退回取消，请联系管理员核查',
      409,
      'SALE_RETURN_REVERSE_CANCEL_FORBIDDEN',
    )
  }

  if (taskRow.sorting_bin_id) {
    await sortingBinSvc.releaseByTask(conn, taskId)
  }
  // 复核/打包都没有真正完成，任务终态是已取消，这些进度量不该再留着，
  // 避免之后翻看任务历史时被当成"已复核/已打包过"误读。
  await conn.query(
    `UPDATE warehouse_task_items SET sorted_qty = 0, checked_qty = 0 WHERE task_id = ?`,
    [taskId],
  )
  await compareAndSetStatus(conn, {
    table: 'warehouse_tasks',
    id: taskId,
    fromStatus: taskRow.status,
    toStatus: 8, // CANCELLED
    entityName: '仓库任务',
    extraSet: {
      sorting_bin_id: null,
      sorting_bin_code: null,
      cancel_requested_at: null,
    },
  })

  try {
    await recordEvent(conn, {
      taskId: Number(taskId), taskNo: taskRow.task_no,
      eventType: WT_EVENT.CANCEL_FINALIZED,
      fromStatus: taskRow.status,
      toStatus: 8,
      detail: { sortingBinReleased: !!taskRow.sorting_bin_id },
    })
  } catch (eventErr) {
    logSideEffectFailure('仓库任务事件写入失败：拣货退回完成事件', eventErr, {
      taskId: Number(taskId),
      taskNo: taskRow.task_no,
      eventType: WT_EVENT.CANCEL_FINALIZED,
    })
  }
}

/**
 * 逆向归还是否已全部清零：容器归还 + 已完成箱子拆箱确认，两个集合都清零才真正
 * 完成取消。必须在同一事务内、在容器/箱子扫码写入之后调用；调用方须已持有
 * warehouse_tasks 该行的事务锁。容器扫码（scan-logs.service.js 的
 * createCancelReturnScanLog）与箱子扫码（createCancelReturnBoxScanLog）两条
 * 路径共用本函数，避免各写一份 finalize 触发条件。
 */
async function checkCancelReturnClearedAndFinalize(conn, taskId) {
  const [[{ containersRemaining }]] = await conn.query(
    'SELECT COUNT(*) AS containersRemaining FROM inventory_containers WHERE locked_by_task_id = ? FOR UPDATE',
    [taskId],
  )
  const [[{ packagesRemaining }]] = await conn.query(
    'SELECT COUNT(*) AS packagesRemaining FROM packages WHERE warehouse_task_id = ? AND status = 2 FOR UPDATE',
    [taskId],
  )
  let finalized = false
  if (Number(containersRemaining) === 0 && Number(packagesRemaining) === 0) {
    await finalizeCancelWithinTransaction(conn, taskId)
    finalized = true
  }
  return {
    containersRemaining: Number(containersRemaining),
    packagesRemaining: Number(packagesRemaining),
    finalized,
  }
}

module.exports = {
  listPendingCancelReturns,
  getCancelReturnDetail,
  finalizeCancelWithinTransaction,
  checkCancelReturnClearedAndFinalize,
}
