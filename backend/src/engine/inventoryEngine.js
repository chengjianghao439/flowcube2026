/**
 * Inventory Movement Engine — 库存变动引擎（最终收敛版）
 *
 * ─── Phase 5 架构规则 ───────────────────────────────────────────────────────
 *
 * 所有库存变动类型均已迁移至容器路径，inventory_stock 仅作缓存：
 *
 *   PURCHASE_IN   → 入库任务，本仓 PDA 收货并上架
 *   SALE_OUT      → moveStock()（本函数，路径B）       deductFromContainers + sync
 *   TASK_OUT      → moveStock()（本函数，路径B）       deductFromContainers + sync
 *   TRANSFER_OUT  → transfer.service.scanOut()       源仓 PDA 扫出
 *   TRANSFER_IN   → transfer.service.scanIn()        目标仓 PDA 扫入
 *   STOCKCHECK    → stockcheck.service.submit()       adjustContainersForStockcheck
 *   PURCHASE_RET  → warehouse-tasks.service.ship()（PDA出库，isPurchaseReturn）moveStock
 *   SALE_RET      → return-tasks.service（PDA收货建容器+质检+上架）        createContainer/syncStockFromContainers
 *   MANUAL_IN     → 手动入库已关闭，按入库任务收货上架
 *   MANUAL_OUT    → ERP 其他出库申请，本仓 PDA 扫描来源箱码
 *   DISPOSAL      → disposal.service.dispose()        adjustContainerStock
 *
 * moveStock() 只负责 SALE_OUT + TASK_OUT 两条容器出库路径。
 * 所有其他类型调用 moveStock() 时将抛出 500 错误（防止误调用）。
 *
 * ─── 不变量 ─────────────────────────────────────────────────────────────────
 *  1. inventory_stock.quantity = SUM(container.remaining_qty WHERE status=1)
 *  2. 禁止任何代码直接 UPDATE inventory_stock SET quantity=...
 *  3. 所有操作必须在调用方已开启的事务连接中运行
 */

const AppError = require('../utils/AppError')
const logger = require('../utils/logger')
const { assertQtyScale } = require('../utils/qtyPrecision')
const { roundQty } = require('../utils/unitConversion')
const { markFulfilled } = require('./reservationEngine')
const { deductFromContainers, deductFromTaskLockedContainers, syncStockFromContainers, getStockProjection } = require('./containerEngine')

/**
 * 变动类型常量（对应 inventory_logs.move_type）
 */
const MOVE_TYPE = {
  PURCHASE_IN:  1,   // → inbound-tasks.service
  SALE_OUT:     2,   // → moveStock 路径B
  STOCKCHECK:   3,   // → stockcheck.service（容器引擎）
  TRANSFER_OUT: 4,   // → transfer.service（容器引擎）
  TRANSFER_IN:  5,   // → transfer.service（容器引擎）
  PURCHASE_RET: 6,   // → warehouse-tasks.service.ship
  SALE_RET:     7,   // → return-tasks.service
  TASK_OUT:     8,   // → moveStock 路径B
  MANUAL_IN:    9,   // 手动入库已关闭
  MANUAL_OUT:   10,  // → stock-outbound.service.executeByPda
  RECEIPT_VOID: 11,  // → inbound-tasks.void.js（撤回收货，容器引擎）
  // 容器拆分/并货：库存总量不变，只是货在容器之间转移，所以写 type=3（调整）而非 1/2。
  // 全站按 type 统计的地方（dashboard:49、reports.query:124/806、inventory.aging:73）都只看
  // type=1/2，不会被这类记录污染；而按 container_id 查流水的地方（散件盒详情、库存流水页）
  // 正需要它们——在此之前拆分与并货完全没有留痕，追溯到容器这一层就断了。
  CONTAINER_SPLIT: 12, // → containerEngine.splitContainer
  DISPOSAL:        13, // → disposal.service.dispose()（呆滞处置出库，adjustContainerStock）
}

const MOVE_TYPE_LABEL = {
  1:  '采购入库',     2:  '销售出库',     3:  '盘点调整',
  4:  '调拨出',       5:  '调拨入',       6:  '采购退货出库',
  7:  '销售退货入库', 8:  '仓库任务出库',
  9:  '手动入库',     10: '手动出库',     11: '入库撤回',
  12: '容器拆分',  13: '呆滞处置出库',
}

/**
 * 已完全迁移到容器引擎的类型集合——调用 moveStock() 时直接抛错
 */
const MIGRATED_TYPES = new Set([
  MOVE_TYPE.PURCHASE_IN,
  MOVE_TYPE.TRANSFER_OUT,
  MOVE_TYPE.TRANSFER_IN,
  MOVE_TYPE.STOCKCHECK,
  MOVE_TYPE.PURCHASE_RET,
  MOVE_TYPE.SALE_RET,
  MOVE_TYPE.MANUAL_IN,
  MOVE_TYPE.MANUAL_OUT,
])

const MIGRATED_GUIDE = {
  [MOVE_TYPE.PURCHASE_IN]:  '请在本仓 PDA 按入库任务收货并上架（inbound-tasks.service.receive()、inbound-tasks.service.putaway()）',
  [MOVE_TYPE.TRANSFER_OUT]: '请在源仓 PDA 按调拨单扫出（transfer.service.scanOut()）',
  [MOVE_TYPE.TRANSFER_IN]:  '请在目标仓 PDA 按调拨单扫入（transfer.service.scanIn()）',
  [MOVE_TYPE.STOCKCHECK]:   '请在本仓 PDA 按盘点流程落账（stockcheck.service.submit()）',
  [MOVE_TYPE.PURCHASE_RET]: '请在本仓 PDA 按采购退货任务出库（warehouse-tasks.service.ship()）',
  [MOVE_TYPE.SALE_RET]:     '请在本仓 PDA 按销退任务收货、质检和上架（return-tasks.service.receive()、check()、putaway()）',
  [MOVE_TYPE.MANUAL_IN]:    '手动入库已关闭，请在本仓 PDA 按入库任务收货并上架（inbound-tasks.service.receive()、inbound-tasks.service.putaway()）',
  [MOVE_TYPE.MANUAL_OUT]:   '请在 ERP 创建其他出库申请，再由本仓 PDA 扫描来源箱码出库（stock-outbound.service.executeByPda()）',
}

async function assertOutboundPhysicalAvailable(conn, { productId,productName,warehouseId,qty,reservationRefType,reservationRefId }) {
  // 预计预占不能借用其它销售的现货份额；未绑定部分才是本单已承诺的现货。
  const projection = await getStockProjection(conn, { productId, warehouseId, lock: true })
  const before = projection.quantity
  const reservedBefore = projection.reserved
  const [bindings] = await conn.query(
    `SELECT sale_order_id,qty FROM sale_order_expected_bindings
     WHERE product_id=? AND warehouse_id=? AND released_at IS NULL FOR UPDATE`,
    [productId, warehouseId],
  )
  const boundTotal = bindings.reduce((sum, row) => sum + Number(row.qty), 0)
  const ownBound = reservationRefType === 'sale_order'
    ? bindings.filter(row => Number(row.sale_order_id) === Number(reservationRefId)).reduce((sum, row) => sum + Number(row.qty), 0)
    : 0
  let ownReserved = 0
  if (reservationRefType && reservationRefId) {
    const [[own]] = await conn.query(
      `SELECT COALESCE(SUM(qty),0) AS qty FROM stock_reservations
       WHERE ref_type=? AND ref_id=? AND product_id=? AND warehouse_id=? AND status=1 FOR UPDATE`,
      [reservationRefType, reservationRefId, productId, warehouseId],
    )
    ownReserved = Number(own.qty)
  }
  const physicalReserved = Math.max(0, reservedBefore - boundTotal)
  const ownPhysicalReserved = Math.max(0, ownReserved - ownBound)
  const physicalAvailable = Math.max(0, before - physicalReserved) + ownPhysicalReserved
  if (Number(qty) > physicalAvailable + 1e-6) {
    const msg = reservationRefType === 'purchase_return'
      ? `商品「${productName}」可用现货不足，无法完成采购退货出库`
      : `商品「${productName}」现货不足以履行本单预占，请等待采购上架后再出库`
    throw new AppError(msg, 409, reservationRefType === 'sale_order' ? 'SALE_OUTBOUND_PHYSICAL_STOCK_INSUFFICIENT' : null)
  }

  return { projection, physicalAvailable }
}

/**
 * 执行容器出库库存变动（仅处理 SALE_OUT + TASK_OUT）
 *
 * 流程：
 *   1. 读 before（用于日志）
 *   2. FIFO 扣减容器 remaining_qty
 *   3. syncStockFromContainers → 刷新 inventory_stock 缓存
 *   4. 减少 reserved + 标记预占履行
 *   5. 保留未履约的现货及预计预占
 *   6. 写 inventory_logs
 *
 * @param {object} conn          - 已开启事务的 mysql2 连接
 * @param {object} params
 * @param {number} params.moveType           - SALE_OUT(2) 或 TASK_OUT(8)
 * @param {number} params.productId
 * @param {string} [params.productName]
 * @param {number} params.warehouseId
 * @param {number} params.qty                - 出库数量（正数）
 * @param {number} [params.unitPrice]
 * @param {number} [params.supplierId]
 * @param {string} params.refType
 * @param {number} params.refId
 * @param {string} params.refNo
 * @param {string} [params.remark]
 * @param {number} params.operatorId
 * @param {string} params.operatorName
 * @param {string} [params.reservationRefType]
 * @param {number} [params.reservationRefId]
 * @param {number} [params.lockedByTaskId] - 若传入则仅从 locked_by_task_id 匹配的容器扣减（销售任务出库）
 *
 * @returns {{ before: number, after: number }}
 * @throws {AppError} 库存不足 / 类型已迁移
 */
async function moveStock(conn, {
  moveType, productId, productName = '该商品', warehouseId,
  qty, unitPrice = null, supplierId = null,
  refType, refId, refNo,
  remark = null, operatorId, operatorName,
  reservationRefType = null, reservationRefId = null,
  lockedByTaskId = null, pickedContainers = null,
}) {
  // ── 拦截所有已迁移类型，防止误调用 ─────────────────────────────────────────
  if (MIGRATED_TYPES.has(moveType)) {
    const guide = MIGRATED_GUIDE[moveType] ?? '请核对对应的仓库作业流程'
    throw new AppError(
      `moveType=${moveType}（${MOVE_TYPE_LABEL[moveType]}）已迁移至库存条码路径。` +
      `${guide}。禁止直接调用 moveStock()`,
      500
    )
  }

  // ── 容器出库路径（SALE_OUT + TASK_OUT）──────────────────────────────────────
  if (moveType === MOVE_TYPE.SALE_OUT || moveType === MOVE_TYPE.TASK_OUT) {
    assertQtyScale(qty, '出库数量')
    if (!(Number(qty) > 0)) throw new AppError('出库数量必须大于零', 400, 'INVALID_DEDUCTION_QTY')
    const shipQty = roundQty(Number(qty))
    const { projection } = await assertOutboundPhysicalAvailable(conn, {
      productId, productName, warehouseId, qty: shipQty, reservationRefType, reservationRefId,
    })
    const before = projection.quantity
    const reservedBefore = projection.reserved

    // 2. 仍只扣本任务锁定的实物容器，不允许靠预计量实际出库。
    const deducted = lockedByTaskId
      ? await deductFromTaskLockedContainers(conn, {
        productId, productName, warehouseId, qty: shipQty, taskId: lockedByTaskId, pickedContainers,
      })
      : await deductFromContainers(conn, { productId, productName, warehouseId, qty: shipQty })

    // 规则：非散件盒出库扣减后若仍有余量，自动重打最新数量标签（整箱出库 remainingAfter=0 不触发）。
    if (Array.isArray(deducted) && deducted.some((d) => Number(d.remainingAfter) > 0)) {
      const { enqueueQtyChangedContainerLabels } = require('../modules/print-jobs/print-jobs.service')
      await enqueueQtyChangedContainerLabels({
        conn,
        warehouseId,
        createdBy: operatorId ?? null,
        containers: deducted
          .filter((d) => Number(d.remainingAfter) > 0)
          .map((d) => ({
            containerId: d.containerId,
            barcode: d.barcode,
            containerType: d.containerType,
            qty: d.remainingAfter,
            productName,
            requestPurpose: 'reprint',
            jobUniqueKey: `move_out_${refType || 'op'}_${refId || 0}_${d.containerId}_${d.remainingAfter}`,
          })),
      })
    }

    // 3. 汇总容器 → 刷新 inventory_stock 缓存
    const after = await syncStockFromContainers(conn, productId, warehouseId)

    // 无预占的出库或超出本单在册预占的部分只扣实物。缓存跟随本单实际履约量。
    if (reservationRefType && reservationRefId) {
      const fulfilled = await markFulfilled(conn, reservationRefType, reservationRefId, productId, warehouseId, shipQty)
      if (reservedBefore < fulfilled) {
        logger.error(
          '[GUARD] reserved 收敛截断：缓存小于本次核销量',
          null, { moveType, productId, warehouseId, refNo, shipQty, fulfilled, reserved: reservedBefore },
          'StockClampGuard',
        )
      }
      if (fulfilled > 0) {
        await conn.query(
          'UPDATE inventory_stock SET reserved=GREATEST(0, reserved-?) WHERE product_id=? AND warehouse_id=?',
          [fulfilled, productId, warehouseId],
        )
      }
    }

    // ATP 允许 reserved 大于当前现货。这里只核销本单实际履约量，不能把其它销售的
    // 预计预占压到 quantity；现货不足仍由上面的容器扣减闸门拦截。

    // 6. 写日志（按实际扣减容器分行记录，便于追溯 container_id）
    const logRemark = remark || `${MOVE_TYPE_LABEL[moveType]} ${refNo}`
    const logSourceType = lockedByTaskId ? 'sale_task' : refType
    const logSourceRefId = lockedByTaskId ? lockedByTaskId : refId

    const changes = []
    if (lockedByTaskId) {
      for (const { containerId, taken } of deducted) {
        if (!pickedContainers) {
          changes.push({ type: 2, containerId, quantity: taken })
          continue
        }
        // 同一箱若有多条来源明细，逐行记价。流水顺序仍以锁定容器的先后为准。
        let left = movementUnits(taken)
        for (const line of pickedContainers.get(Number(containerId)).lines.values()) {
          left -= line.units
          changes.push({ type: 2, containerId, quantity: line.units / 100, unitPrice: line.unitPrice })
        }
        if (left !== 0) throw movementMismatch()
      }
    } else {
      changes.push({ type: 2, containerId: deducted[0]?.containerId ?? null, quantity: shipQty })
    }
    if (movementUnits(before) - movementUnits(after) !== movementUnits(shipQty)) throw movementMismatch()
    await writeStockMovementLogs(conn, {
      moveType, productId, warehouseId, supplierId, unitPrice, beforeQty: before, afterQty: after,
      refType, refId, refNo, sourceType: logSourceType, sourceRefId: logSourceRefId,
      remark: logRemark, operatorId, operatorName,
    }, changes)

    return { before, after }
  }

  // ── 未知类型兜底 ─────────────────────────────────────────────────────────
  throw new AppError(
    `未知的 moveType: ${moveType}，请检查调用方是否传入了正确的 MOVE_TYPE 常量`,
    500
  )
}

/**
 * 统一写库存流水（2026-08-22 DRY 收敛）：此前 8 处模块各自手写 16 列 INSERT，
 * 列序/取值漂移风险高。所有写流水的调用方改走本函数。
 *
 * @param {object} conn 事务连接
 * @param {object} log {
 *   moveType,        // MOVE_TYPE 常量（inventory_logs.move_type）
 *   type,            // 1=入库方向 2=出库方向（inventory_logs.type）
 *   productId, warehouseId,
 *   quantity, beforeQty, afterQty,
 *   supplierId,       // 可空（inventory_logs.supplier_id，手动出库用）
 *   unitPrice,        // 可空（inventory_logs.unit_price，处置/手动出库用）
 *   refType, refId, refNo,
 *   containerId,      // 可空
 *   sourceType, sourceRefId,   // log_source_type/log_source_ref_id
 *   remark, operatorId, operatorName
 * }
 */
async function writeInventoryLog(conn, entry) {
  await conn.query(`INSERT INTO inventory_logs ${LOG_COLUMNS} VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, inventoryLogValues(entry))
}

const LOG_COLUMNS = `(move_type, type, product_id, warehouse_id, supplier_id,
        quantity, before_qty, after_qty, unit_price,
        ref_type, ref_id, ref_no,
        container_id, log_source_type, log_source_ref_id,
        remark, operator_id, operator_name)`

function inventoryLogValues({
  moveType, type,
  productId, warehouseId,
  quantity, beforeQty, afterQty,
  supplierId = null, unitPrice = null,
  refType, refId, refNo,
  containerId = null,
  sourceType, sourceRefId,
  remark, operatorId, operatorName,
}) {
  return [
    moveType, type,
    Number(productId), Number(warehouseId),
    supplierId != null ? Number(supplierId) : null,
    Number(quantity), beforeQty != null ? Number(beforeQty) : null, afterQty != null ? Number(afterQty) : null,
    unitPrice != null ? Number(unitPrice) : null,
    refType || null, refId != null ? Number(refId) : null, refNo || null,
    containerId != null ? Number(containerId) : null,
    sourceType || null, sourceRefId != null ? Number(sourceRefId) : null,
    remark || null, operatorId != null ? Number(operatorId) : null, operatorName || null,
  ]
}

function movementMismatch() {
  return new AppError('逐箱变动数量与整仓库存不一致，请核对原单和库存流水', 409, 'INVENTORY_MOVEMENT_MISMATCH')
}

function movementUnits(qty) {
  assertQtyScale(qty, '库存变动数量')
  const units = Math.round(Number(qty) * 100)
  if (!Number.isSafeInteger(units) || units < 0) throw movementMismatch()
  return units
}

/**
 * 同一商品、同一仓库的一组实际出入库。调用方已锁库存维度并同步 ACTIVE 合计。
 * 按传入的箱序写全仓结余，完整核对后才分批落库。拆分或移库等不改变整仓数量的记录仍走单行入口。
 */
async function writeStockMovementLogs(conn, head, changes) {
  let balance = movementUnits(head.beforeQty)
  const expected = movementUnits(head.afterQty)
  const receiptVoid = head.moveType === MOVE_TYPE.RECEIPT_VOID
  if (receiptVoid && head.refType !== 'inbound_task') throw movementMismatch()
  const rows = changes.map(({ type, containerId, quantity, remark, unitPrice = head.unitPrice }) => {
    const units = movementUnits(quantity)
    // 旧账将撤回收货记为类型 3，只有这类冲销可按出库计算。拆分、移位等同类型流水不可混入。
    if (!units || (receiptVoid ? type !== 3 : type !== 1 && type !== 2)) throw movementMismatch()
    const before = balance
    balance += type === 1 ? units : -units
    if (!Number.isSafeInteger(balance) || balance < 0) throw movementMismatch()
    return inventoryLogValues({
      ...head, type, containerId, unitPrice, quantity: units / 100, beforeQty: before / 100, afterQty: balance / 100,
      remark: remark ?? head.remark,
    })
  })
  if (balance !== expected) throw movementMismatch()
  for (let offset = 0; offset < rows.length; offset += 500) {
    const batch = rows.slice(offset, offset + 500)
    const [result] = await conn.query(`INSERT INTO inventory_logs ${LOG_COLUMNS} VALUES ?`, [batch])
    if (result.affectedRows !== batch.length) throw movementMismatch()
  }
}

module.exports = { assertOutboundPhysicalAvailable, moveStock, writeInventoryLog, writeStockMovementLogs, MOVE_TYPE, MOVE_TYPE_LABEL }
