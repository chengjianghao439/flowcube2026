const { assertQtyPrecision, assertQtyScale } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { commitFulfillment } = require('../fulfillment/fulfillment.refresh')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')
const { lockContainer, lockStockDimension, extractContainerToTask, CONTAINER_STATUS } = require('../../engine/containerEngine')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { checkDoneWithinTransaction, checkCancelReturnClearedAndFinalize } = require('../warehouse-tasks/warehouse-tasks.service')
const { WT_EVENT, record: recordEvent } = require('../warehouse-tasks/warehouse-task-events.service')
const { logSideEffectFailure: logWtSideEffectFailure, assertTaskScope } = require('../warehouse-tasks/warehouse-tasks.helpers')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const logger = require('../../utils/logger')

const fmt = r => ({
  id:           r.id,
  taskId:       r.task_id,
  itemId:       r.item_id,
  containerId:  r.container_id,
  barcode:      r.barcode,
  productId:    r.product_id,
  productName:  r.product_name  || null,
  qty:          Number(r.qty),
  scanMode:     r.scan_mode,
  scanPurpose:  r.scan_purpose != null ? Number(r.scan_purpose) : 1,
  operatorId:   r.operator_id,
  operatorName: r.operator_name || null,
  locationCode: r.location_code || null,
  scannedAt:    r.scanned_at,
})

const SCAN_PURPOSE = { PICK: 1, CHECK: 2, CANCEL_RETURN: 3 }

function logPdaAuditDegradation(message, error, meta = {}) {
  logger.warn(
    message,
    {
      degradation: 'pda_audit_log_failed',
      error: error?.message || String(error),
      ...meta,
    },
    'ScanLogs',
  )
}

async function pdaOptionalQuery(metricName, promise, fallback) {
  try {
    return await promise
  } catch (e) {
    logger.warn(
      'PDA 统计/异常分析可选查询失败，已返回明确降级值',
      {
        metricName,
        degradation: 'pda_report_fallback',
        error: e?.message || String(e),
      },
      'ScanLogs',
    )
    return fallback
  }
}

/**
 * 拣货扫码：锁定容器 + 写 scan_logs(用途=拣货) + 递增 picked_qty（同一事务）
 */
async function createScanLog({
  taskId, itemId, containerId, barcode, productId,
  qty, scanMode, operatorId, operatorName, locationCode,
  requestKey, scopeWarehouseIds = null, pdaWarehouseId = null,
}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[taskRow]] = await conn.query(
      'SELECT id, warehouse_id, task_type, return_id, status, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [taskId],
    )
    if (!taskRow) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'scan-log.pick',
      userId: operatorId || null,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (taskRow.cancel_requested_at) {
      throw new AppError('该任务已因订单取消停止拣货，请勿继续', 409)
    }
    // 改单挂起期间必须拦下拣货扫码（2026-09-18 审计 P1）：改单侧会立即把 required_qty 改成新目标、
    // 并把 picked_qty 收敛到新目标，此时继续拣货会把 picked_qty 又推高，收尾校验（三重闭合）必然失败，
    // 任务永久卡在拣货中且无自愈路径。与 pick.js/check.js/sort.js/pack.js/ship.js 同口径。
    if (taskRow.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }
    if (Number(taskRow.status) !== WT_STATUS.PICKING) {
      throw new AppError('仅「拣货中」任务允许拣货扫码', 400)
    }

    const [[itemRow]] = await conn.query(
      'SELECT id, product_id, required_qty, picked_qty, allow_decimal_qty_snapshot FROM warehouse_task_items WHERE id = ? AND task_id = ? FOR UPDATE',
      [itemId, taskId],
    )
    if (!itemRow) throw new AppError('任务明细不存在', 404)
    if (Number(itemRow.product_id) !== Number(productId)) {
      throw new AppError('商品与任务明细不一致', 400)
    }

    await assertQtyPrecision(conn, [{ productId: itemRow.product_id,
      qty, label: '拣货数量' }])
    // 原值通过精度校验后再归一化，避免合法的 0.3 - 0.1 / 0.1 + 0.2 被浮点尾差误拒。
    qty = roundQty(qty)
    const needRemain = roundQty(Number(itemRow.required_qty) - Number(itemRow.picked_qty))
    if (qty > needRemain) {
      throw new AppError(`扫码数量超过待拣数量（剩余 ${needRemain}）`, 400)
    }

    const isSaleReturnReverse = taskRow.task_type === 'sale_return_out'
    // 扫盒取货**只作用于普通销售出库任务**（`sale_out`，兼容历史记录里 task_type 为 NULL 的旧任务）；
    // `sale_return_out` / `purchase_return` 等一律**保持原白名单与预锁路径**，不受本分支影响。
    const isNormalSaleOut = taskRow.task_type === 'sale_out' || taskRow.task_type == null

    // 锁序：**第一把容器锁之前**先按需取「商品+仓库」维度锁（任务 → 维度 → 容器）。
    // 无锁探测用于决定是否预取维度锁：塑料盒（type=2）全走拆取；普通整件大箱（type=1）在
    // 散件取货（qty < remaining_qty）时走即时扣原箱拆出新 I 码。锁到容器行后以真实值复查。
    let didLockDimension = false
    if (isNormalSaleOut) {
      const [[peek]] = await conn.query(
        'SELECT container_type, remaining_qty FROM inventory_containers WHERE id = ? AND deleted_at IS NULL',
        [containerId],
      )
      if (peek) {
        const peekType = Number(peek.container_type)
        const peekRemain = Number(peek.remaining_qty)
        if (peekType === 2 || (peekType === 1 && qty < peekRemain)) {
          await lockStockDimension(conn, itemRow.product_id, taskRow.warehouse_id)
          didLockDimension = true
        }
      }
    }
    if (isSaleReturnReverse && !didLockDimension) {
      await lockStockDimension(conn, itemRow.product_id, taskRow.warehouse_id)
      didLockDimension = true
    }

    const [[containerRow]] = await conn.query(
      `SELECT id, barcode, product_id, warehouse_id, status, remaining_qty, locked_by_task_id, container_type
       FROM inventory_containers
       WHERE id = ? AND deleted_at IS NULL
       FOR UPDATE`,
      [containerId],
    )
    if (!containerRow) throw new AppError('库存条码不存在', 404)
    if (String(containerRow.barcode) !== String(barcode)) {
      throw new AppError('库存条码不匹配', 400)
    }
    if (Number(containerRow.product_id) !== Number(itemRow.product_id)) {
      throw new AppError('库存条码上的商品不属于当前任务明细', 400)
    }
    if (Number(containerRow.warehouse_id) !== Number(taskRow.warehouse_id)) {
      throw new AppError('库存条码所在仓库与任务仓库不一致', 400)
    }
    if (Number(containerRow.status) !== CONTAINER_STATUS.ACTIVE) {
      throw new AppError('该库存条码当前状态不可拣货', 400)
    }
    // 返货出库任务的容器白名单（2026-09-26 一致性审查 · 任务 1 第二期）：
    // 只允许扫「这张退货单已入库的那批容器」，且必须已被建单时预锁给本任务。
    //
    // 少了这一层，同商品另一批（别的退货单的、或采购入库的）容器也能扫进来——lockContainer
    // 只校验商品/仓库/状态，扫进来就把别批锁给本任务，出库时按 locked_by_task_id 扣走的正是
    // 那别批实物：库存总数对得上，退回给客户的却是另一批货，原批次还留在库里。
    // 归属只认 source_ref（建容器时写死，扫码改不了）；锁定字段只能证明"已被预定"，不能证明
    // "来自这张退货单"，所以两个条件都要。
    if (isSaleReturnReverse) {
      const [[owned]] = await conn.query(
        `SELECT 1 AS ok FROM inventory_containers c
           JOIN return_tasks rt ON rt.id = c.source_ref_id AND rt.return_type = 'sale'
          WHERE c.id = ? AND c.source_ref_type = 'sale_return'
            AND rt.return_id = ? AND rt.deleted_at IS NULL
          LIMIT 1`,
        [containerId, taskRow.return_id],
      )
      if (!owned) {
        throw new AppError(
          '该库存条码不是这张退货单退回来的货，不能用于返货出库；返货只能退回原退货单已入库的那批货',
          409,
          'SALE_RETURN_REVERSE_CONTAINER_NOT_OWNED',
        )
      }
      if (containerRow.locked_by_task_id == null || Number(containerRow.locked_by_task_id) !== Number(taskId)) {
        throw new AppError(
          '该库存条码不在本返货出库单预定的返货范围内（未随返货任务一起锁定），无法扫码；若确信有误请联系管理员核查',
          409,
          'SALE_RETURN_REVERSE_CONTAINER_NOT_RESERVED',
        )
      }
    }
    // ── 拆零取货（塑料盒全路径 + 普通大箱散件取货 qty < remaining_qty）──────────────
    // 原容器即时扣减余量且**不加任务锁**，同事务拆出锁定给本任务的新 I 取货码并入队取货标签，
    // 彻底解决热点 SKU 大箱散拣锁整箱导致其他订单并发堵车的问题；整箱拿走（qty === remaining_qty）
    // 仍沿用下方直接锁原容器路径，不多打冗余标签。
    const containerType = Number(containerRow.container_type)
    const isPlasticBoxPick = isNormalSaleOut && containerType === 2
    const isPartialContainerPick = isNormalSaleOut && containerType === 1 && qty < Number(containerRow.remaining_qty)
    if (isPlasticBoxPick || isPartialContainerPick) {
      if (!didLockDimension) {
        throw new AppError('库存条码余量或类型刚发生变化，请重新扫描', 409, 'CONTAINER_EXTRACT_LOCK_RETRY')
      }
      const ex = await extractContainerToTask(conn, {
        taskId,
        sourceContainerId: containerId,
        productId: itemRow.product_id,
        warehouseId: taskRow.warehouse_id,
        qty,
        allowedContainerTypes: [containerType],
        sourceRefType: isPlasticBoxPick ? 'plastic_box_pick' : 'container_partial_pick',
        operatorId,
        operatorName,
      })

      const [ins] = await conn.query(
        `INSERT INTO scan_logs
           (task_id, item_id, container_id, barcode, product_id,
            qty, scan_mode, scan_purpose, operator_id, operator_name, location_code, source_container_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [taskId, itemId, ex.containerId, ex.barcode, itemRow.product_id,
          qty, scanMode, SCAN_PURPOSE.PICK, operatorId || null, operatorName || null, locationCode || null, ex.sourceId],
      )
      const [updB] = await conn.query(
        `UPDATE warehouse_task_items
            SET picked_qty = picked_qty + ?
          WHERE id = ? AND task_id = ? AND picked_qty + ? <= required_qty`,
        [qty, itemId, taskId, qty],
      )
      if (updB.affectedRows !== 1) {
        throw new AppError('更新已拣数量失败（可能超出需求或并发冲突）', 409)
      }

      // 取货标签：**不做 broad catch 兜底**。
      // 预期内的问题（无可用打印机 / 取值缺失 / 渲染失败）由 `enqueuePickLabelJob` 内部落
      // 真实 FAILED 记录，调用方照常提交；打印记录存储本身失败则冒泡回滚整笔事务。
      const { enqueuePickLabelJob } = require('../print-jobs/print-jobs.service')
      const labelJob = await enqueuePickLabelJob({
        conn,
        scanLogId: ins.insertId,
        requestPurpose: 'initial',
        containerId: ex.containerId,
        warehouseId: taskRow.warehouse_id,
        createdBy: operatorId || null,
        data: { container_code: ex.barcode },
      })
      const printInfo = labelJob
        ? (labelJob.unprintable
          ? { queued: false, unprintable: true, jobId: Number(labelJob.id) || null, reason: labelJob.errorMessage || null }
          : { queued: true, unprintable: false, jobId: Number(labelJob.id) || null, reason: null })
        : { queued: false, unprintable: false, jobId: null, reason: null }

      const payload = {
        id: ins.insertId,
        picked: {
          source_container_id: ex.sourceId,
          source_barcode: ex.sourceBarcode,
          source_remaining_after: ex.sourceRemainingAfter,
          source_ref_type: ex.sourceRefType,
          container_id: ex.containerId,
          barcode: ex.barcode,
          qty,
          mixed_batch: ex.mixedBatch,
          print: printInfo,
        },
      }
      await completeOperationRequest(conn, requestState, {
        data: payload,
        message: '扫描记录已保存',
        resourceType: 'warehouse_task',
        resourceId: taskId,
      })
      await conn.commit()
      return payload
    }

    const remainingQty = Number(containerRow.remaining_qty)
    if (remainingQty <= 0) {
      throw new AppError('库存不足', 400)
    }
    if (qty > remainingQty) {
      throw new AppError(`扫码数量超过库存条码可用数量（剩余 ${remainingQty}）`, 400)
    }
    // 累计校验：散件模式允许对同一容器分次扫码，单次校验挡不住「多次累加超过容器实存」。
    // lockContainer 只锁定不递减 remaining_qty，真实扣减要到出库；若 picked_qty 虚高于容器
    // 实存，出库时 deductFromTaskLockedContainers 会因本任务锁定容器不足而永久卡在待出库。
    const [[{ scanned }]] = await conn.query(
      `SELECT COALESCE(SUM(qty), 0) AS scanned FROM scan_logs
       WHERE task_id = ? AND container_id = ? AND COALESCE(scan_purpose, ${SCAN_PURPOSE.PICK}) = ${SCAN_PURPOSE.PICK}`,
      [taskId, containerId],
    )
    if (roundQty(Number(scanned) + qty) > remainingQty) {
      throw new AppError(
        `该库存条码累计拣货 ${scanned} + 本次 ${qty} 将超过库存条码实存 ${remainingQty}`,
        400,
      )
    }
    if (
      containerRow.locked_by_task_id != null
      && Number(containerRow.locked_by_task_id) !== Number(taskId)
    ) {
      throw new AppError('库存条码已被其它任务锁定', 409)
    }

    if (scanMode === '整件') {
      const [[dup]] = await conn.query(
        `SELECT id FROM scan_logs
         WHERE task_id = ? AND container_id = ? AND scan_mode = '整件'
           AND COALESCE(scan_purpose, ${SCAN_PURPOSE.PICK}) = ${SCAN_PURPOSE.PICK}`,
        [taskId, containerId],
      )
      if (dup) throw new AppError('该库存条码已整件扫描过，不可重复扫描', 409)
    }

    const [[recent]] = await conn.query(
      `SELECT id FROM scan_logs
       WHERE task_id = ? AND barcode = ? AND scanned_at > NOW() - INTERVAL 5 SECOND`,
      [taskId, barcode],
    )
    if (recent) throw new AppError('请勿重复扫描（5秒内已记录相同条码）', 409)

    await lockContainer(conn, containerId, taskId, {
      expectedProductId: itemRow.product_id,
      expectedWarehouseId: taskRow.warehouse_id,
      expectedBarcode: barcode,
      minRemainingQty: qty,
      expectedStatus: CONTAINER_STATUS.ACTIVE,
    })

    const [r] = await conn.query(
      `INSERT INTO scan_logs
         (task_id, item_id, container_id, barcode, product_id,
          qty, scan_mode, scan_purpose, operator_id, operator_name, location_code)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [taskId, itemId, containerId, containerRow.barcode, itemRow.product_id,
        qty, scanMode, SCAN_PURPOSE.PICK, operatorId || null, operatorName || null, locationCode || null],
    )

    const [upd] = await conn.query(
      `UPDATE warehouse_task_items
       SET picked_qty = picked_qty + ?
       WHERE id = ? AND task_id = ? AND picked_qty + ? <= required_qty`,
      [qty, itemId, taskId, qty],
    )
    if (upd.affectedRows !== 1) {
      throw new AppError('更新已拣数量失败（可能超出需求或并发冲突）', 409)
    }

    const payload = { id: r.insertId }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '扫描记录已保存',
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 复核扫码：须为「待复核」任务；容器须本任务锁定且已有拣货扫码；按容器确认剩余拣货量并累加 checked_qty
 */
async function createCheckScanLog({
  taskId, barcode, operatorId, operatorName,
  requestKey, scopeWarehouseIds = null, pdaWarehouseId = null,
}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[taskRow]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [taskId],
    )
    if (!taskRow) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'scan-log.check',
      userId: operatorId || null,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (Number(taskRow.status) !== WT_STATUS.CHECKING) {
      throw new AppError('仅「待复核」任务允许复核扫码', 400)
    }
    if (taskRow.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，不可继续复核', 409)
    }
    // 改单挂起期间必须拦下复核扫码（2026-09-18 审计 P1）：改单侧已把 required_qty 改成新目标并把
    // checked_qty 归零，但**不动 picked_qty**；此时继续复核会把 checked_qty 写到高于收尾后的 picked_qty，
    // 收尾时三者无法闭合，任务永久卡在待复核且无自愈路径。
    // 口径与 check.js:33 / pack.js:30 / ship.js:89 / sort.js:27 / pick.js:80 一致。
    if (taskRow.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }

    const [[c]] = await conn.query(
      `SELECT id, product_id, locked_by_task_id, warehouse_id
       FROM inventory_containers
       WHERE barcode = ? AND warehouse_id = ? AND deleted_at IS NULL
       FOR UPDATE`,
      [barcode, taskRow.warehouse_id],
    )
    if (!c) throw new AppError('库存条码不存在或不属于本仓', 404)
    if (Number(c.locked_by_task_id) !== Number(taskId)) {
      throw new AppError('该库存条码未锁定于当前任务，无法复核', 400)
    }

    const [pickGroups] = await conn.query(
      `SELECT item_id, COALESCE(SUM(qty), 0) AS pick_sum
       FROM scan_logs
       WHERE task_id = ? AND container_id = ? AND COALESCE(scan_purpose, 1) = ?
       GROUP BY item_id`,
      [taskId, c.id, SCAN_PURPOSE.PICK],
    )
    if (!pickGroups.length) {
      throw new AppError('该库存条码没有拣货扫码记录，请先完成拣货', 400)
    }

    let targetItemId = null
    let addQty = 0
    for (const g of pickGroups) {
      const [[chk]] = await conn.query(
        `SELECT COALESCE(SUM(qty), 0) AS s FROM scan_logs
         WHERE task_id = ? AND container_id = ? AND item_id = ? AND scan_purpose = ?`,
        [taskId, c.id, g.item_id, SCAN_PURPOSE.CHECK],
      )
      const remain = roundQty(Number(g.pick_sum) - Number(chk.s))
      if (remain > 0) {
        targetItemId = g.item_id
        addQty = remain
        break
      }
    }
    if (!targetItemId || addQty <= 0) {
      throw new AppError('该库存条码已完成复核扫码', 409)
    }

    const [[itemRow]] = await conn.query(
      'SELECT id, product_id, picked_qty, checked_qty FROM warehouse_task_items WHERE id = ? AND task_id = ? FOR UPDATE',
      [targetItemId, taskId],
    )
    if (!itemRow) throw new AppError('任务明细不存在', 404)
    if (Number(itemRow.product_id) !== Number(c.product_id)) {
      throw new AppError('库存条码上的商品与任务明细不一致', 400)
    }
    await assertQtyPrecision(conn,[{productId:itemRow.product_id,qty:addQty,label:'本次复核数量'}])
    const nextChecked = roundQty(Number(itemRow.checked_qty) + addQty)
    if (nextChecked > Number(itemRow.picked_qty)) {
      throw new AppError('复核累计将超过拣货数量', 400)
    }

    const [[recent]] = await conn.query(
      `SELECT id FROM scan_logs
       WHERE task_id = ? AND barcode = ? AND scan_purpose = ?
         AND scanned_at > NOW() - INTERVAL 5 SECOND`,
      [taskId, barcode, SCAN_PURPOSE.CHECK],
    )
    if (recent) throw new AppError('请勿重复扫描（5秒内已记录相同条码）', 409)

    const [ins] = await conn.query(
      `INSERT INTO scan_logs
         (task_id, item_id, container_id, barcode, product_id,
          qty, scan_mode, scan_purpose, operator_id, operator_name, location_code)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [taskId, targetItemId, c.id, barcode, c.product_id,
        addQty, '整件', SCAN_PURPOSE.CHECK, operatorId || null, operatorName || null, null],
    )

    const [upd] = await conn.query(
      `UPDATE warehouse_task_items
       SET checked_qty = checked_qty + ?
       WHERE id = ? AND task_id = ? AND checked_qty + ? <= picked_qty`,
      [addQty, targetItemId, taskId, addQty],
    )
    if (upd.affectedRows !== 1) {
      throw new AppError('更新复核数量失败', 409)
    }

    const [allItems] = await conn.query(
      'SELECT picked_qty, checked_qty FROM warehouse_task_items WHERE task_id = ?',
      [taskId],
    )
    const allChecked = allItems.length > 0 && allItems.every(
      row => Number(row.checked_qty) === Number(row.picked_qty),
    )
    if (allChecked) {
      await checkDoneWithinTransaction(conn, taskId)
    }

    const payload = { id: ins.insertId, allChecked, itemId: targetItemId, qty: addQty }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: allChecked ? '复核完成，已进入待打包' : '复核扫码已记录',
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 取消逆向归还扫码：逐容器确认放回原库位，解锁容器。
 * 仓库/PDA 一侧只负责执行扫码核对，不做"放哪儿"的决策——容器的 location_id
 * 在整个拣货过程中从未被移动过（lockContainer 只锁定，不改库位），系统本来就
 * 知道这个容器该回哪儿，所以强制要求扫入的库位必须等于容器当前 location_id，
 * 不接受操作员自行选择的其它库位。
 * 归还完该任务名下最后一个容器时，在同一事务内触发 finalizeCancelWithinTransaction
 * 真正把任务推进为已取消(8)、释放分拣格。
 */
async function createCancelReturnScanLog({
  taskId, containerId, barcode, locationId,
  operatorId, operatorName, requestKey, scopeWarehouseIds = null, pdaWarehouseId = null,
}) {
  const conn = await pool.getConnection()
  try {
    // 套单归还须先锁销售单，随后锁任务；等待任一行锁后按最新事实检查。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const kitOrderId = await require('../sale/sale.commercial-cancellation').lockReturnOrder(conn, taskId)
    const [[taskRow]] = await conn.query(
      'SELECT id, task_no, status, warehouse_id, sale_order_id, cancel_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [taskId],
    )
    if (!taskRow) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'scan-log.cancel-return',
      userId: operatorId || null,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (!taskRow.cancel_requested_at) {
      throw new AppError('该任务未处于拣货退回状态，无需归还扫码', 400)
    }

    if(kitOrderId){
      const [[dimension]]=await conn.query('SELECT product_id,warehouse_id FROM inventory_containers WHERE id=?',[containerId])
      if(!dimension)throw new AppError('库存条码不存在',404)
      await lockStockDimension(conn,Number(dimension.product_id),Number(dimension.warehouse_id))
    }
    const [[c]] = await conn.query(
      `SELECT id, barcode, product_id, remaining_qty, locked_by_task_id, warehouse_id, location_id, status
       FROM inventory_containers WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
      [containerId],
    )
    if (!c) throw new AppError('库存条码不存在', 404)
    if (Number(c.locked_by_task_id) !== Number(taskId)) {
      throw new AppError('该库存条码不在当前任务的待归还清单里（可能已被归还或不属于本任务）', 400)
    }
    if (String(c.barcode) !== String(barcode)) {
      throw new AppError('库存条码不匹配', 400)
    }

    const [[loc]] = await conn.query(
      `SELECT id, code, warehouse_id, status FROM warehouse_locations
       WHERE id = ? AND deleted_at IS NULL AND status = 1 FOR UPDATE`,
      [locationId],
    )
    if (!loc) throw new AppError('库位不存在或已停用', 404)
    if (Number(loc.warehouse_id) !== Number(taskRow.warehouse_id)) {
      throw new AppError('库位与任务所属仓库不一致', 400)
    }
    // 有原库位：必须放回原库位（防止随手丢到别的货位）。
    // 没有原库位（Excel 导入/历史容器 location_id 为空）：允许放回**本仓任意启用库位**——
    // 此前一律拒绝，这类容器一旦被拣货就只能找管理员改库，订单取消也收不了尾
    //（2026-09-17 续测：拣货退回扫 R396842 被拒，任务与容器锁卡死）。放回时会把扫描到的
    // 库位写回容器（下方 UPDATE），下次再拣就有原库位了。
    if (c.location_id != null && Number(loc.id) !== Number(c.location_id)) {
      const [[originalLoc]] = await conn.query('SELECT code FROM warehouse_locations WHERE id = ?', [c.location_id])
      throw new AppError(`必须放回原库位 ${originalLoc?.code ?? c.location_id}，不能放到其它库位`, 400)
    }

    const [[itemRow]] = await conn.query(
      'SELECT id FROM warehouse_task_items WHERE task_id = ? AND product_id = ? LIMIT 1',
      [taskId, c.product_id],
    )
    if (!itemRow) throw new AppError('库存条码上的商品不属于当前任务，数据异常', 409)

    const returnedQty=kitOrderId
      ? await require('../sale/sale.commercial-cancellation').releaseReturned(conn,kitOrderId,taskRow,c,itemRow.id)
      : Number(c.remaining_qty)
    await conn.query(
      `UPDATE inventory_containers
       SET locked_by_task_id = NULL, locked_at = NULL, location_id = ?
       WHERE id = ?`,
      [locationId, c.id],
    )

    const [ins] = await conn.query(
      `INSERT INTO scan_logs
         (task_id, item_id, container_id, barcode, product_id,
          qty, scan_mode, scan_purpose, operator_id, operator_name, location_code)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [taskId, itemRow.id, c.id, barcode, c.product_id,
        returnedQty, '归还', SCAN_PURPOSE.CANCEL_RETURN, operatorId || null, operatorName || null, loc.code],
    )

    try {
      await recordEvent(conn, {
        taskId: Number(taskId), taskNo: taskRow.task_no,
        eventType: WT_EVENT.CANCEL_RETURN_SCAN,
        operatorId: operatorId || null,
        operatorName: operatorName || null,
        detail: { containerId: c.id, barcode: c.barcode, locationCode: loc.code },
      })
    } catch (eventErr) {
      logWtSideEffectFailure('仓库任务事件写入失败：拣货退回扫码事件', eventErr, {
        taskId: Number(taskId),
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.CANCEL_RETURN_SCAN,
      })
    }

    const { containersRemaining, packagesRemaining, finalized } =
      await checkCancelReturnClearedAndFinalize(conn, taskId)

    const payload = {
      id: ins.insertId,
      remaining: containersRemaining,
      packagesRemaining,
      finalized,
    }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: finalized
        ? '归还完成，任务已取消'
        : `已归还，剩余 ${containersRemaining} 个容器 / ${packagesRemaining} 个箱子待处理`,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    await commitFulfillment(conn, 'warehouse', taskId)
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 取消逆向归还 — 已完成箱子拆箱确认扫码：仓库侧只负责扫码核对"这个箱子已经处理"，
 * 不需要第二步扫库位——箱子拆散后里面的商品对应的容器仍然完整未动（装箱本身不影响
 * 容器库存数字，见 warehouse-tasks.cancel-return.js 顶部说明），走的是同一批容器
 * 各自的原库位归还流程，箱子本身没有一个"应该被扫回哪里"的答案。
 */
async function createCancelReturnBoxScanLog({
  taskId, packageId, barcode, operatorId, operatorName, requestKey, scopeWarehouseIds = null, pdaWarehouseId = null,
}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[taskRow]] = await conn.query(
      'SELECT id, task_no, warehouse_id, cancel_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [taskId],
    )
    if (!taskRow) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'scan-log.cancel-return-box',
      userId: operatorId || null,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (!taskRow.cancel_requested_at) {
      throw new AppError('该任务未处于拣货退回状态，无需拆箱确认', 400)
    }

    const [[pkg]] = await conn.query(
      'SELECT id, barcode, status FROM packages WHERE id = ? AND warehouse_task_id = ? FOR UPDATE',
      [packageId, taskId],
    )
    if (!pkg) throw new AppError('该箱子不属于当前任务的待拆箱清单', 400)
    if (String(pkg.barcode) !== String(barcode)) throw new AppError('箱子条码不匹配', 400)
    if (Number(pkg.status) !== 2) throw new AppError('该箱不在待拆箱确认状态（可能已处理）', 409)

    await conn.query('UPDATE packages SET status = 3 WHERE id = ?', [pkg.id])
    await conn.query(
      `UPDATE print_jobs SET status = 3, error_message = '仓库任务拣货退回：箱子已拆箱作废'
       WHERE ref_type = 'package' AND ref_id = ? AND status IN (0, 1)`,
      [pkg.id],
    )

    try {
      await recordEvent(conn, {
        taskId: Number(taskId), taskNo: taskRow.task_no,
        eventType: WT_EVENT.CANCEL_RETURN_BOX_SCAN,
        operatorId: operatorId || null,
        operatorName: operatorName || null,
        detail: { packageId: pkg.id, barcode: pkg.barcode },
      })
    } catch (eventErr) {
      logWtSideEffectFailure('仓库任务事件写入失败：拣货退回拆箱确认事件', eventErr, {
        taskId: Number(taskId),
        taskNo: taskRow.task_no,
        eventType: WT_EVENT.CANCEL_RETURN_BOX_SCAN,
      })
    }

    const { containersRemaining, packagesRemaining, finalized } =
      await checkCancelReturnClearedAndFinalize(conn, taskId)

    const payload = { id: pkg.id, containersRemaining, packagesRemaining, finalized }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: finalized
        ? '拆箱确认完成，任务已取消'
        : `已确认拆箱，剩余 ${containersRemaining} 个容器 / ${packagesRemaining} 个箱子待处理`,
      resourceType: 'warehouse_task',
      resourceId: taskId,
    })
    await commitFulfillment(conn, 'warehouse', taskId)
    return payload
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 查询某任务的扫描记录
 */
async function findByTask(taskId, scopeWarehouseIds = null) {
  const [[task]] = await pool.query('SELECT warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL', [taskId])
  if (!task) throw new AppError('仓库任务不存在', 404)
  assertInScope(scopeWarehouseIds, task.warehouse_id, '扫码记录')
  const [rows] = await pool.query(
    `SELECT sl.*, p.name AS product_name
     FROM scan_logs sl
     LEFT JOIN product_items p ON p.id = sl.product_id
     WHERE sl.task_id = ?
     ORDER BY sl.scanned_at DESC`,
    [taskId],
  )
  return rows.map(fmt)
}

async function assertAuditTaskScope(taskId, scopeWarehouseIds, pdaWarehouseId) {
  if (!taskId) return
  if (!Array.isArray(scopeWarehouseIds) && pdaWarehouseId == null) return
  const [[taskRow]] = await pool.query(
    'SELECT id, warehouse_id FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL',
    [taskId],
  )
  if (!taskRow) throw new AppError('仓库任务不存在', 404)
  assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
}

/**
 * 记录错误扫码事件（不写 scan_logs，写单独的 pda_error_logs）
 * 表结构由迁移 293_pda_audit_logs_formal_schema.sql 管理；请求路径不得执行任何 DDL。
 * 默认写入失败只降级记日志；仅显式日志 API 启用 strict，避免未保存却返回成功。
 */
async function logScanError({ taskId, barcode, reason, operatorId, operatorName, scopeWarehouseIds = null, pdaWarehouseId = null }, { strict = false } = {}) {
  await assertAuditTaskScope(taskId, scopeWarehouseIds, pdaWarehouseId)
  try {
    await pool.query(
      `INSERT INTO pda_error_logs (task_id, barcode, reason, operator_id, operator_name)
       VALUES (?,?,?,?,?)`,
      [taskId || null, barcode || null, reason || null, operatorId || null, operatorName || null],
    )
  } catch (e) {
    logPdaAuditDegradation('PDA 错误扫码日志写入失败', e, {
      taskId: taskId || null,
      barcode: barcode || null,
      reason: reason || null,
      operatorId: operatorId || null,
    })
    if (strict) throw e
  }
}

/**
 * 记录撤销操作
 */
async function logUndo({ taskId, itemId, barcode, prevQty, newQty, operatorId, operatorName, scopeWarehouseIds = null, pdaWarehouseId = null }, { strict = false } = {}) {
  // 用户输入错误与跨仓越权应立即返回 400/403/404，不能被下方可选审计日志的失败降级吞掉。
  assertQtyScale(prevQty, '撤销前数量')
  assertQtyScale(newQty, '撤销后数量')
  await assertAuditTaskScope(taskId, scopeWarehouseIds, pdaWarehouseId)
  try {
    await pool.query(
      `INSERT INTO pda_undo_logs (task_id, item_id, barcode, prev_qty, new_qty, operator_id, operator_name)
       VALUES (?,?,?,?,?,?,?)`,
      [taskId, itemId, barcode, prevQty, newQty, operatorId || null, operatorName || null],
    )
  } catch (e) {
    logPdaAuditDegradation('PDA 撤销日志写入失败', e, {
      taskId,
      itemId,
      barcode,
      operatorId: operatorId || null,
    })
    if (strict) throw e
  }
}

// 日期以北京时间整日为界；仓库日志只能经真实任务解析归属。
function buildLogReadFilter({ startDate, endDate, scopeWarehouseIds }, alias, dateColumn) {
  // 调用方传的是一致的字面量（'sl' / 'scanned_at'）；校验防的是后续被改成由调用数据决定。
  assertSqlIdentifier(alias, 'alias')
  assertSqlIdentifier(dateColumn, 'dateColumn')
  const parts = [], params = []
  if (startDate) {
    parts.push(`AND ${alias}.${dateColumn} >= ?`)
    params.push(startDate)
  }
  if (endDate) {
    parts.push(`AND ${alias}.${dateColumn} < DATE_ADD(?, INTERVAL 1 DAY)`)
    params.push(endDate)
  }
  if (Array.isArray(scopeWarehouseIds)) {
    const wh = scopeFilter(scopeWarehouseIds, 'wt.warehouse_id')
    parts.push(`AND EXISTS (SELECT 1 FROM warehouse_tasks wt WHERE wt.id = ${alias}.task_id${wh.sql})`)
    params.push(...wh.params)
  }
  return { sql: parts.join(' '), params }
}

/**
 * 操作统计：每人扫码量、错误率（按日期范围和用户仓库范围）
 */
async function getStats({ startDate, endDate, scopeWarehouseIds = null } = {}) {
  const { sql: dateFilter, params } = buildLogReadFilter({ startDate, endDate, scopeWarehouseIds }, 'sl', 'scanned_at')

  const [scanRows] = await pool.query(
    `SELECT
       operator_id   AS operatorId,
       operator_name AS operatorName,
       COUNT(*)      AS scanCount,
       SUM(qty)      AS totalQty
     FROM scan_logs sl
     WHERE operator_id IS NOT NULL ${dateFilter}
     GROUP BY operator_id, operator_name
     ORDER BY scanCount DESC`,
    params,
  )

  const [errRows] = await pdaOptionalQuery('stats.errorRows', pool.query(
    `SELECT
       operator_id   AS operatorId,
       COUNT(*)      AS errorCount
     FROM pda_error_logs sl
     WHERE operator_id IS NOT NULL ${dateFilter.replaceAll('sl.scanned_at', 'sl.created_at')}
     GROUP BY operator_id`,
    params,
  ), [[]])

  const errMap = Object.fromEntries(errRows.map(r => [r.operatorId, Number(r.errorCount)]))

  return scanRows.map(r => ({
    operatorId:   r.operatorId,
    operatorName: r.operatorName,
    scanCount:    Number(r.scanCount),
    totalQty:     Number(r.totalQty),
    errorCount:   errMap[r.operatorId] ?? 0,
    errorRate:    Number(r.scanCount) > 0
      ? ((errMap[r.operatorId] ?? 0) / Number(r.scanCount) * 100).toFixed(1) + '%'
      : '0%',
  }))
}

/**
 * 详细异常分析：按操作员 / 条码 / 错误原因 / 日期趋势
 */
async function getAnomalyReport({ startDate, endDate, scopeWarehouseIds = null } = {}) {
  const { sql: dateFilter, params: dateParams } = buildLogReadFilter({ startDate, endDate, scopeWarehouseIds }, 'sl', 'created_at')

  // 表由迁移 293 创建；缺表时下方各查询经 pdaOptionalQuery 返回明确降级值。

  // 1. 按操作员统计错误
  const [byOperator] = await pdaOptionalQuery('anomaly.byOperator', pool.query(
    `SELECT operator_id AS operatorId, operator_name AS operatorName,
       COUNT(*) AS errorCount
     FROM pda_error_logs sl WHERE 1=1 ${dateFilter}
     GROUP BY operator_id, operator_name ORDER BY errorCount DESC LIMIT 20`,
    dateParams,
  ), [[]])

  // 2. 按错误原因分类
  const [byReason] = await pdaOptionalQuery('anomaly.byReason', pool.query(
    `SELECT reason, COUNT(*) AS cnt
     FROM pda_error_logs sl WHERE 1=1 ${dateFilter}
     GROUP BY reason ORDER BY cnt DESC LIMIT 10`,
    dateParams,
  ), [[]])

  // 3. 按条码统计（哪类商品最容易出错）
  const [byBarcode] = await pdaOptionalQuery('anomaly.byBarcode', pool.query(
    `SELECT barcode, COUNT(*) AS cnt
     FROM pda_error_logs sl WHERE 1=1 ${dateFilter}
     GROUP BY barcode ORDER BY cnt DESC LIMIT 10`,
    dateParams,
  ), [[]])

  // 4. 撤销统计按操作员
  const [undoByOperator] = await pdaOptionalQuery('anomaly.undoByOperator', pool.query(
    `SELECT operator_id AS operatorId, operator_name AS operatorName,
       COUNT(*) AS undoCount
     FROM pda_undo_logs sl WHERE 1=1 ${dateFilter}
     GROUP BY operator_id, operator_name ORDER BY undoCount DESC LIMIT 20`,
    dateParams,
  ), [[]])

  // 5. 每日趋势
  const [dailyTrend] = await pdaOptionalQuery('anomaly.dailyTrend', pool.query(
    `SELECT DATE(created_at) AS date, COUNT(*) AS errorCount
     FROM pda_error_logs sl WHERE 1=1 ${dateFilter}
     GROUP BY DATE(created_at) ORDER BY date ASC`,
    dateParams,
  ), [[]])

  // 6. 总体汇总
  const [[summary]] = await pdaOptionalQuery('anomaly.summary', pool.query(
    `SELECT
       (SELECT COUNT(*) FROM pda_error_logs sl WHERE 1=1 ${dateFilter}) AS totalErrors,
       (SELECT COUNT(*) FROM pda_undo_logs sl WHERE 1=1 ${dateFilter}) AS totalUndos,
       (SELECT COUNT(*) FROM scan_logs sl WHERE 1=1 ${dateFilter.replaceAll('sl.created_at', 'sl.scanned_at')}) AS totalScans`,
    [...dateParams, ...dateParams, ...dateParams],
  ), [[{ totalErrors: 0, totalUndos: 0, totalScans: 0 }]])

  return {
    summary: {
      totalScans:  Number(summary?.totalScans  ?? 0),
      totalErrors: Number(summary?.totalErrors ?? 0),
      totalUndos:  Number(summary?.totalUndos  ?? 0),
      errorRate:   summary?.totalScans > 0
        ? ((summary.totalErrors / summary.totalScans) * 100).toFixed(1) + '%'
        : '0%',
    },
    byOperator:    byOperator.map(r => ({ ...r, errorCount: Number(r.errorCount) })),
    byReason:      byReason.map(r => ({ reason: r.reason, count: Number(r.cnt) })),
    byBarcode:     byBarcode.map(r => ({ barcode: r.barcode, count: Number(r.cnt) })),
    undoByOperator: undoByOperator.map(r => ({ ...r, undoCount: Number(r.undoCount) })),
    dailyTrend:    dailyTrend.map(r => ({ date: r.date, errorCount: Number(r.errorCount) })),
  }
}

module.exports = {
  createScanLog,
  createCheckScanLog,
  createCancelReturnScanLog,
  createCancelReturnBoxScanLog,
  findByTask,
  logScanError,
  logUndo,
  getStats,
  getAnomalyReport,
}
