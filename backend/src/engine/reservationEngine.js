const { assertQtyPrecision } = require('../utils/qtyPrecision')
/**
 * Reservation Engine — 库存预占引擎
 *
 * 规则：
 *  1. 销售单确认时调用 reserve()，检查可用库存并增加 reserved
 *  2. 出库时由 inventoryEngine.moveStock() 自动调用 markFulfilled()
 *  3. 取消已确认的销售单时调用 releaseByRef() 释放预占
 *  4. 所有操作在调用方提供的已开启事务的连接中执行
 *
 *  可用量按来源判定：销售可计已批准采购，采购退货只能占未分配的实物。
 */

const AppError = require('../utils/AppError')
const logger = require('../utils/logger')
const { getAvailableStockForDecision, lockStockDimension, lockStockDimensions } = require('./containerEngine')
const { reduceExpectedBindings, retainExpectedBindings } = require('../utils/expectedStock')
const { planReservationConsumption, checkReservationWrite, updateReservationBatches } = require('../utils/reservationConsumption')
const { roundQty } = require('../utils/unitConversion')
const { lockedReservationCoverage, reservationMismatch } = require('./reservationCoverage')
const { physicalStockForOrder } = require('../utils/physicalStock')

// 超出本单预占的出库要留痕。缓存与明细不符时由预占核对直接阻断，不截断差额。
function logReservedClamp(context, detail) {
  logger.error(`[GUARD] reserved 收敛截断：${context}`, null, detail, 'StockClampGuard')
}

/**
 * 预占库存
 * 校验可用库存 >= qty，然后增加 reserved 并写入 stock_reservations 记录
 *
 * @param {object} conn
 * @param {object} params
 * @param {number} params.productId
 * @param {string} params.productName   - 用于错误提示
 * @param {number} params.warehouseId
 * @param {number} params.qty           - 预占数量（正数）
 * @param {string} params.refType       - sale_order 或 purchase_return
 * @param {number} params.refId         - 销售单 ID
 * @param {number} [params.refItemId]   - 销售单明细行 id（在途绑定时记录）
 * @param {string} params.refNo         - 销售单编号
 * @param {boolean} [params.includeExpected=false] - 是否把采购单预计到货量算进可用（仅销售占库用）
 */
async function reserve(conn, { productId, productName = '该商品', warehouseId, qty,
  refType, refId, refItemId = null, refNo, includeExpected = false }) {
  await assertQtyPrecision(conn, [{ productId, qty, label: '预占数量' }])
  if (!(Number(qty) > 0)) throw new AppError('预占数量必须大于零', 400, 'INVALID_RESERVATION_QTY')
  const { quantity: onHand, reserved, available, supply } = await getAvailableStockForDecision(conn, {
    productId, warehouseId, lock: true, includeExpected, forReservation: true,
  })
  const { bound } = await lockedReservationCoverage(conn, { productId, warehouseId, reserved })
  const key = `${Number(productId)}:${Number(warehouseId)}`
  if (includeExpected && (supply.boundByPair.get(key) || 0) !== bound) {
    throw reservationMismatch(productId, warehouseId, 'missing-supply')
  }

  // 采购退货仅占现货。仓内销售增量仍按原规则扣除全部预占，不额外使用在途供给。
  const physical = physicalStockForOrder({ quantity: onHand, reserved, bound })
  const effectiveAvailable = refType === 'purchase_return' ? physical : available
  if (effectiveAvailable < qty) {
    throw new AppError(
      `商品「${productName}」可用库存不足，` +
      `实际库存 ${onHand}，已预占 ${reserved}，可用 ${effectiveAvailable}，需要 ${qty}`,
      400, 'RESERVATION_STOCK_SHORTAGE'
    )
  }

  const bindings = []
  let remaining = includeExpected ? Math.max(0, roundQty(Number(qty) - physical)) : 0
  if (remaining > 0) {
    if (refType !== 'sale_order' || refItemId == null) throw new AppError('预计量占库必须指定销售明细', 400)
    // 已按预计到货日期、采购行号排序，分配完毕后再统一写入。
    for (const it of supply.items) {
      const take = Math.min(it.burnable, remaining)
      bindings.push([refId, refItemId, it.purchase_order_id, it.purchase_item_id, productId, warehouseId, take])
      remaining = roundQty(remaining - take)
      if (!remaining) break
    }
    if (remaining > 0) throw new AppError('采购预计可绑定量不足，请刷新后重试', 409)
  }

  // 库存维度已锁定，不写容器数量缓存。任一条丢写必须回滚整个业务事务。
  const [stock] = await conn.query(
    `UPDATE inventory_stock SET reserved = reserved + ?
      WHERE product_id=? AND warehouse_id=? AND reserved=?`,
    [qty, productId, warehouseId, reserved],
  )
  checkReservationWrite(stock)
  const [ledger] = await conn.query(
    `INSERT INTO stock_reservations (product_id, warehouse_id, qty, ref_type, ref_id, ref_no, status) VALUES (?,?,?,?,?,?,1)`,
    [productId, warehouseId, qty, refType, refId, refNo],
  )
  checkReservationWrite(ledger)
  await updateReservationBatches(bindings, rows => conn.query(
    `INSERT INTO sale_order_expected_bindings
       (sale_order_id, sale_order_item_id, purchase_order_id, purchase_item_id, product_id, warehouse_id, qty)
     VALUES ?`, [rows],
  ))
}

// 调用方已持有商品策略和库存维度锁。用锁下原值校验同一维度的全部有效预占，
// 不能用本单释放量小于缓存的事实推断剩余足以覆盖他单。
async function releaseCoverage(conn, refType, refId, productId, warehouseId) {
  const [[row]] = await conn.query(
    'SELECT reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=? FOR UPDATE',
    [productId, warehouseId],
  )
  if (!row) throw reservationMismatch(productId, warehouseId, 'missing-stock')
  const reserved = Number(row.reserved)
  const coverage = await lockedReservationCoverage(conn, { productId, warehouseId, reserved, refType, refId })
  return { reserved, ...coverage }
}

// 只在锁内校验并核销/释放明细后调用。reserved 是变更前的已核对原值。
async function deductReserved(conn, { productId, warehouseId, reserved, qty }) {
  if (!(qty > 0 && reserved >= qty)) throw reservationMismatch(productId, warehouseId, 'insufficient-reservation')
  const [result] = await conn.query(
    'UPDATE inventory_stock SET reserved=reserved-? WHERE product_id=? AND warehouse_id=? AND reserved=? AND reserved>=?',
    [qty, productId, warehouseId, reserved, qty],
  )
  if (result.affectedRows !== 1) throw reservationMismatch(productId, warehouseId, 'deduction')
}

async function closeReleasedRows(conn, ids) {
  await updateReservationBatches(ids, batch => conn.query(
    'UPDATE stock_reservations SET status=3 WHERE id IN (?) AND status=1', [batch],
  ))
}

/**
 * 释放预占（取消销售单时调用）
 * 将该单据的所有 active 预占标记为 released，并减少 inventory_stock.reserved
 *
 * @param {object} conn
 * @param {string} refType   - 'sale_order'
 * @param {number} refId     - 销售单 ID
 */
async function releaseByRef(conn, refType, refId) {
  // 先锁所有库存维度，才能锁预占/预计绑定。否则首行释放提前锁住其它商品绑定，
  // 与后者的上架（库存→绑定）或出库（库存→预占）形成 ABBA。
  const isSale = refType === 'sale_order'
  const [dimensions] = await conn.query(
    `SELECT DISTINCT product_id,warehouse_id FROM stock_reservations
     WHERE ref_type=? AND ref_id=? AND status=1
     ${isSale ? 'UNION SELECT product_id,warehouse_id FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL' : ''}`,
    isSale ? [refType, refId, refId] : [refType, refId],
  )
  await lockStockDimensions(conn, dimensions)
  const [rows] = await conn.query(
    'SELECT id,product_id,warehouse_id,qty FROM stock_reservations WHERE ref_type=? AND ref_id=? AND status=1 ORDER BY id FOR UPDATE',
    [refType, refId],
  )
  const [bindings] = isSale ? await conn.query(
    'SELECT id,product_id,warehouse_id FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL ORDER BY id FOR UPDATE',
    [refId],
  ) : [[]]

  const lockedDimensions = new Set(dimensions.map(d => `${Number(d.product_id)}:${Number(d.warehouse_id)}`))
  if ([...rows, ...bindings].some(r => !lockedDimensions.has(`${Number(r.product_id)}:${Number(r.warehouse_id)}`))) {
    throw new AppError('预占维度已变化，请刷新后重试释放库存', 409)
  }
  await assertQtyPrecision(conn, rows.map(row => ({ productId: row.product_id, qty: row.qty, label: '释放预占数量' })))

  const groups = new Map()
  for (const r of rows) {
    const key = `${Number(r.product_id)}:${Number(r.warehouse_id)}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const deductions = []
  for (const group of groups.values()) {
    const { product_id: productId, warehouse_id: warehouseId } = group[0]
    const { reserved, ownReserved } = await releaseCoverage(conn, refType, refId, productId, warehouseId)
    const { consumed } = planReservationConsumption(group, {})
    if (consumed !== ownReserved) throw reservationMismatch(productId, warehouseId, 'release-amount')
    deductions.push({ productId, warehouseId, reserved, qty: consumed })
  }

  await closeReleasedRows(conn, rows.map(row => row.id))
  for (const item of deductions) await deductReserved(conn, item)
  // 无有效预占的维度也允许关闭旧版本履约后遗留的本单绑定，不触碰其预占缓存。
  await updateReservationBatches(bindings.map(row => row.id), ids => conn.query(
    'UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE id IN (?) AND released_at IS NULL', [ids],
  ))
}

/**
 * 按量核销预占（出库时由 inventoryEngine 调用）
 * 仅更新 stock_reservations 状态，reserved 字段由 inventoryEngine 在同一操作中同步减少
 *
 * 必须按本次实际出库量 first-fit 核销，不能把该 (单据,商品,仓库) 下所有 status=1 记录
 * 一次性标记为已履行：分批发货（迁移 123/125）下同一组合会经历多次部分出库，整组标记会让
 * 后续 releaseByRef 找不到 status=1 记录而静默跳过，剩余预占永久泄漏——货在货架上却永远
 * 不可用，且没有任何自愈路径（GREATEST/LEAST 收敛都不会触发），只能人工改库。
 *
 * 部分履行时把已履行的量拆成一条独立的 status=2 记录，剩余量留在原记录继续预占，
 * 保证「预占记录合计 = reserved」这个不变量在任何出库进度下都成立。
 *
 * @param {object} conn
 * @param {string} refType    - 'sale_order'
 * @param {number} refId      - 销售单 ID
 * @param {number} productId
 * @param {number} warehouseId
 * @param {number} [qty]      - 本次实际出库量；不传则整组核销
 * @returns {Promise<number>} 本单本维度实际核销量
 */
async function markFulfilled(conn, refType, refId, productId, warehouseId, qty = null) {
  if (qty != null) await assertQtyPrecision(conn, [{ productId, qty, label: '履约核销数量' }])
  if (qty != null && !(Number(qty) > 0)) return 0

  const [rows] = await conn.query(
    `SELECT id, qty FROM stock_reservations FORCE INDEX (idx_sr_wh_active_ref)
     WHERE ref_type=? AND ref_id=? AND product_id=? AND warehouse_id=? AND status=1
     ORDER BY id ASC FOR UPDATE`,
    [refType, refId, productId, warehouseId],
  )

  const plan = planReservationConsumption(rows, { amount: qty })
  await updateReservationBatches(plan.ids, ids => conn.query(
    'UPDATE stock_reservations SET status=2 WHERE id IN (?) AND status=1', [ids],
  ))
  if (plan.partial) {
    const { row, taken } = plan.partial
    const [updated] = await conn.query(
      'UPDATE stock_reservations SET qty=qty-? WHERE id=? AND status=1 AND qty=?',
      [taken, row.id, row.qty],
    )
    checkReservationWrite(updated)
    const [inserted] = await conn.query(
      `INSERT INTO stock_reservations (product_id, warehouse_id, qty, ref_type, ref_id, ref_no, status)
       SELECT product_id, warehouse_id, ?, ref_type, ref_id, ref_no, 2
       FROM stock_reservations WHERE id=? AND status=1`,
      [taken, row.id],
    )
    checkReservationWrite(inserted)
  }

  if (refType === 'sale_order') {
    // 先履行现货；只有超出剩余有效预占的绑定才解除。
    await retainExpectedBindings(conn, { saleOrderId: refId, productId, warehouseId }, plan.balance)
  }

  const remaining = plan.unmatched
  // 出库量超过在册预占（预占计数已漂移，或出库走了未预占的路径）——不阻断出库，
  // 但必须留痕，否则漂移根因无从追查（与 logReservedClamp 同口径）。
  if (remaining > 0) {
    logReservedClamp('核销预占时在册预占不足，超出部分未能核销', {
      refType, refId, productId, warehouseId, fulfillQty: Number(qty), unmatched: remaining,
    })
  }
  return plan.consumed
}

/**
 * 按商品部分释放预占（改单减量专用）
 * 与 releaseByRef 的区别：releaseByRef 是整单一次性全释放；本函数只按
 * (refType,refId,productId,warehouseId) 释放指定数量，first-fit 消耗该组合下
 * status=1 的预占记录，不影响该单下其它商品的预占。
 *
 * @param {object} conn
 * @param {object} params
 * @param {string} params.refType
 * @param {number} params.refId
 * @param {number} params.productId
 * @param {number} params.warehouseId
 * @param {number} params.qty - 要释放的数量（正数）
 */
async function partialReleaseByProduct(conn, { refType, refId, saleOrderItemId = null, productId, warehouseId, qty }) {
  await assertQtyPrecision(conn, [{ productId, qty, label: '释放预占数量' }])
  if (!(Number(qty) > 0)) return

  await lockStockDimension(conn, productId, warehouseId)
  const { reserved, ownReserved, ownBound } = await releaseCoverage(conn, refType, refId, productId, warehouseId)
  const [rows] = await conn.query(
    `SELECT id, qty FROM stock_reservations FORCE INDEX (idx_sr_wh_active_ref)
     WHERE ref_type=? AND ref_id=? AND product_id=? AND warehouse_id=? AND status=1
     ORDER BY id ASC FOR UPDATE`,
    [refType, refId, productId, warehouseId],
  )

  const plan = planReservationConsumption(rows, { amount: qty })
  if (plan.unmatched > 0 || roundQty(plan.balance + plan.consumed) !== ownReserved) {
    throw reservationMismatch(productId, warehouseId, 'partial-amount')
  }
  await closeReleasedRows(conn, plan.ids)
  if (plan.partial) {
    const { row, taken } = plan.partial
    const [result] = await conn.query(
      'UPDATE stock_reservations SET qty=qty-? WHERE id=? AND status=1 AND qty=?',
      [taken, row.id, row.qty],
    )
    checkReservationWrite(result)
  }
  await deductReserved(conn, { productId, warehouseId, reserved, qty: plan.consumed })
  if (refType === 'sale_order' && ownBound > 0) {
    const reduced = await reduceExpectedBindings(conn, { saleOrderId: refId, saleOrderItemId, productId, warehouseId }, plan.consumed)
    const removed = reduced.reduce((sum, row) => sum + Math.round(row.qty * 100), 0)
    if (Math.round(ownBound * 100) - removed > Math.round(plan.balance * 100)) {
      throw reservationMismatch(productId, warehouseId, 'remaining-bindings')
    }
  }
}

/**
 * 按预占账重建 inventory_stock.reserved（2026-09-17 验收修复）。
 *
 * reserved 是缓存，事实源是 stock_reservations 里 status=1 的有效预占；
 * 引擎的正常路径（reserve 增量加、releaseByRef/partialReleaseByProduct 增量减）能维持两者一致，
 * 但任何绕过引擎的写入（数据修复脚本、人工 SQL）都会让缓存与账本脱节，而且**没有入口能修**——
 * 实测：账本 0 条有效预占、缓存仍留 873，可用量被算成 0，占库按钮直接禁用且提示"库存不足"。
 * 与 syncStockFromContainers（重算 quantity）配对，供库存重算入口调用。
 */
async function syncReservedFromLedger(conn, productId, warehouseId) {
  const [[{ total, smallest, fractional }]] = await conn.query(
    `SELECT COALESCE(SUM(qty), 0) AS total, MIN(qty) AS smallest,
            MAX(CASE WHEN qty <> TRUNCATE(qty, 0) THEN qty END) AS fractional
       FROM stock_reservations FORCE INDEX (idx_sr_wh_active_ref)
      WHERE product_id=? AND warehouse_id=? AND status=1
      FOR UPDATE`,
    [productId, warehouseId]
  )
  const qty = Number(total)
  // Caller already holds the current product-policy and stock-dimension locks.
  // 空账本 MIN 为 NULL，允许归零。任何有效行必须为正；DECIMAL(12,2)
  // 保证了尺度，再取一条带小数的明细，防止多笔凑整绕过商品策略。
  if (smallest != null && !(Number(smallest) > 0)) {
    throw reservationMismatch(productId, warehouseId, 'non_positive_active_reservation')
  }
  const checks = [{ productId, qty, label: '同步预占数量' }]
  if (fractional != null) checks.push({ productId, qty: fractional, label: '预占明细数量' })
  await assertQtyPrecision(conn, checks)
  await conn.query(
    `INSERT INTO inventory_stock (product_id, warehouse_id, quantity, reserved)
     VALUES (?,?,0,?)
     ON DUPLICATE KEY UPDATE reserved=?`,
    [productId, warehouseId, qty, qty]
  )
  return qty
}

module.exports = { reserve, releaseByRef, markFulfilled, deductReserved, partialReleaseByProduct, syncReservedFromLedger }
