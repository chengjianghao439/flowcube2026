/**
 * 销售 ATP：expected 默认只计「已提交/已批准(2)」采购的「尚未上架总量」，不把待审批(5)纳入可对外绑定承诺
 * （避免未批单据被销售占库反向锁死审批驳回）。采购需求预测显式传 includePendingApproval=true 以纳入待审批在途覆盖。
 * available = ACTIVE 现货 + expected - 全部有效预占，绑定不能再扣第二次。
 * 绑定只记录未兑现的采购依赖：上架转为现货预占，出库/释放按量解除，均不额外扣 reserved。
 */
const qty = value => Math.round(Number(value) * 100) / 100
const poStatusClause = includePendingApproval => (includePendingApproval ? 'po.status IN (2,5)' : 'po.status = 2')

function pairParams(pairs) {
  return [...new Map(pairs.map(p => [`${Number(p.productId)}:${Number(p.warehouseId)}`,
    [Number(p.productId), Number(p.warehouseId)]])).values()]
}

/** 销售占库先锁全部候选采购主单，再按商品/仓库锁库存，与入库的采购→库存顺序一致。 */
async function lockExpectedPurchaseOrders(conn, pairs, { includePendingApproval = false } = {}) {
  const list = pairParams(pairs)
  if (!list.length) return
  await conn.query(
    `SELECT po.id FROM purchase_orders po JOIN purchase_order_items poi ON poi.order_id=po.id
     WHERE po.deleted_at IS NULL AND ${poStatusClause(includePendingApproval)}
       AND (poi.product_id,po.warehouse_id) IN (${list.map(() => '(?,?)').join(',')})
     ORDER BY po.id,poi.id FOR UPDATE`, list.flat(),
  )
}

/** lock=true 使用当前读，避免事务早先快照漏看刚提交的上架/销售绑定。 */
async function getExpectedStock(conn, pairs, { lock = false, includePendingApproval = false, validateBindings = false } = {}) {
  const list = pairParams(pairs)
  const out = { byPair: new Map(), boundByPair: new Map(), items: [], supplyItems: [] }
  if (!list.length) return out
  const [rows] = await conn.query(
    `SELECT poi.product_id,po.warehouse_id,po.id AS purchase_order_id,poi.id AS purchase_item_id,
            poi.quantity AS ordered_qty,po.expected_date
     FROM purchase_orders po JOIN purchase_order_items poi ON poi.order_id=po.id
     WHERE po.deleted_at IS NULL AND ${poStatusClause(includePendingApproval)}
       AND (poi.product_id,po.warehouse_id) IN (${list.map(() => '(?,?)').join(',')})
     ORDER BY po.expected_date IS NULL,po.expected_date,poi.id${lock ? ' FOR UPDATE' : ''}`, list.flat(),
  )
  const ids = rows.map(r => Number(r.purchase_item_id))
  const received = new Map(), bound = new Map()
  if (ids.length) {
    // 只锁明细，不锁 inbound_tasks：上架先持任务锁再等采购锁，反向锁任务会成环。
    const [receivedRows] = await conn.query(
      `SELECT iti.purchase_item_id,iti.putaway_qty FROM inbound_task_items iti
       JOIN inbound_tasks it ON it.id=iti.task_id
       WHERE iti.purchase_item_id IN (?) AND it.deleted_at IS NULL AND it.status<>5
       ${lock ? 'FOR UPDATE OF iti' : ''}`, [ids],
    )
    for (const row of receivedRows) received.set(Number(row.purchase_item_id), qty((received.get(Number(row.purchase_item_id)) || 0) + Number(row.putaway_qty)))
    const [bindings] = await conn.query(
      `SELECT purchase_item_id,qty${validateBindings ? ',purchase_order_id,product_id,warehouse_id' : ''} FROM sale_order_expected_bindings
       WHERE purchase_item_id IN (?) AND released_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [ids],
    )
    const sources = validateBindings ? new Map(rows.map(r => [Number(r.purchase_item_id), r])) : null
    for (const row of bindings) {
      const id = Number(row.purchase_item_id)
      if (sources) {
        const source = sources.get(id)
        if (!(Number(row.qty) > 0) || Number(source.purchase_order_id) !== Number(row.purchase_order_id) ||
            Number(source.product_id) !== Number(row.product_id) || Number(source.warehouse_id) !== Number(row.warehouse_id)) {
          throw require('../engine/reservationCoverage').reservationMismatch(source.product_id, source.warehouse_id, 'purchase-source')
        }
      }
      bound.set(id, qty((bound.get(id) || 0) + Number(row.qty)))
    }
  }
  for (const r of rows) {
    const key = `${Number(r.product_id)}:${Number(r.warehouse_id)}`
    const open = Math.max(0, qty(Number(r.ordered_qty) - (received.get(Number(r.purchase_item_id)) || 0)))
    const boundQty = bound.get(Number(r.purchase_item_id)) || 0
    if (validateBindings && boundQty > open) {
      throw require('../engine/reservationCoverage').reservationMismatch(r.product_id, r.warehouse_id, 'purchase-quantity')
    }
    out.byPair.set(key, qty((out.byPair.get(key) || 0) + open))
    out.boundByPair.set(key, qty((out.boundByPair.get(key) || 0) + boundQty))
    if (open > 0) out.supplyItems.push({ productId: Number(r.product_id), warehouseId: Number(r.warehouse_id), quantity: open, expectedDate: r.expected_date || null })
    const burnable = Math.max(0, qty(open - boundQty))
    if (burnable > 0) out.items.push({
      product_id: Number(r.product_id), warehouse_id: Number(r.warehouse_id),
      purchase_order_id: Number(r.purchase_order_id), purchase_item_id: Number(r.purchase_item_id),
      open_qty: open, bound_qty: boundQty, burnable, expected_date: r.expected_date,
    })
  }
  for (const [productId, warehouseId] of list) {
    const key = `${productId}:${warehouseId}`
    if (!out.byPair.has(key)) out.byPair.set(key, 0)
  }
  return out
}

async function getExpectedForPair(conn, productId, warehouseId, options) {
  const result = await getExpectedStock(conn, [{ productId, warehouseId }], options)
  return result.byPair.get(`${Number(productId)}:${Number(warehouseId)}`) || 0
}

/** 在持有库存维度锁的事务内，将已兑现/释放的依赖按 FIFO 关闭；部分保留未兑现量，并返回本次扣减明细。 */
async function reduceExpectedBindings(conn, filters, amount) {
  const decrease = qty(amount)
  if (!(decrease > 0)) return []
  return consumeExpectedBindings(conn, filters, { amount: decrease })
}

async function retainExpectedBindings(conn, filters, remainingReserve) {
  return consumeExpectedBindings(conn, filters, { retain: remainingReserve })
}

async function consumeExpectedBindings(conn, { purchaseItemId, saleOrderId, saleOrderItemId = null, productId, warehouseId }, rule) {
  const conditions = ['released_at IS NULL'], params = []
  if (purchaseItemId != null) { conditions.push('purchase_item_id=?'); params.push(purchaseItemId) }
  else {
    conditions.push('sale_order_id=? AND product_id=? AND warehouse_id=?')
    params.push(saleOrderId, productId, warehouseId)
    if (saleOrderItemId != null) {
      conditions.push('sale_order_item_id=?')
      params.push(Number(saleOrderItemId))
    }
  }
  const [bindings] = await conn.query(
    `SELECT id, sale_order_id, sale_order_item_id, purchase_order_id, purchase_item_id, product_id, warehouse_id, qty
       FROM sale_order_expected_bindings WHERE ${conditions.join(' AND ')} ORDER BY id FOR UPDATE`, params,
  )
  const { planReservationConsumption, checkReservationWrite, updateReservationBatches } = require('./reservationConsumption')
  const plan = planReservationConsumption(bindings, rule)
  await updateReservationBatches(plan.ids, ids => conn.query(
    'UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE id IN (?) AND released_at IS NULL', [ids],
  ))
  if (plan.partial) {
    const { row, taken } = plan.partial
    const [result] = await conn.query(
      'UPDATE sale_order_expected_bindings SET qty=qty-? WHERE id=? AND released_at IS NULL AND qty=?',
      [taken, row.id, row.qty],
    )
    checkReservationWrite(result)
  }
  return plan.entries.map(({ row, taken }) => ({
    bindingId: Number(row.id),
    saleOrderId: Number(row.sale_order_id),
    saleOrderItemId: Number(row.sale_order_item_id),
    purchaseOrderId: Number(row.purchase_order_id),
    purchaseItemId: Number(row.purchase_item_id),
    productId: Number(row.product_id),
    warehouseId: Number(row.warehouse_id),
    qty: taken,
  }))
}

/**
 * 在已锁销售单的事务内，将在途绑定从原采购单原子改绑至目标已批准采购单。
 * 严格遵循全局锁序：SO（调用方）→ PO + 目标 PO 明细（按 id 升序）→ product_items / inventory_stock → sale_order_expected_bindings。
 * 注意：禁止在持有 inventory_stock 锁后调用锁定全部 PO 的 getExpectedStock，以免与并发上架/占库形成 ABBA 死锁。
 */
async function rebindExpectedBindingWithinTx(conn, {
  saleOrderId, fromPurchaseOrderId, toPurchaseOrderId, productId, warehouseId, qty: requestedQty = null, scopeWarehouseIds = null,
}) {
  const AppError = require('./AppError')
  const { assertInScope } = require('./warehouseScope')
  const { assertQtyPrecision } = require('./qtyPrecision')
  const { lockStockDimension } = require('../engine/containerEngine')
  const fromId = Number(fromPurchaseOrderId)
  const toId = Number(toPurchaseOrderId)
  const pid = Number(productId)
  const whId = Number(warehouseId)
  if (fromId === toId) throw new AppError('目标采购单不能与原采购单相同', 400, 'REBIND_SAME_PURCHASE_ORDER')

  // 全局锁序 1：先按 id 升序锁原/目标采购单并复核仓库范围（防跨仓探测），再锁目标 PO 明细行
  const sortedPoIds = [fromId, toId].sort((a, b) => a - b)
  const [poRows] = await conn.query(
    'SELECT id, order_no, status, warehouse_id FROM purchase_orders WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR UPDATE',
    [sortedPoIds],
  )
  const poById = new Map(poRows.map(r => [Number(r.id), r]))
  const fromPo = poById.get(fromId)
  const toPo = poById.get(toId)
  if (!fromPo) throw new AppError('原采购单不存在', 404)
  if (!toPo) throw new AppError('目标采购单不存在', 404)
  assertInScope(scopeWarehouseIds, fromPo.warehouse_id, '原采购单')
  assertInScope(scopeWarehouseIds, toPo.warehouse_id, '目标采购单')
  if (Number(toPo.status) !== 2) throw new AppError('目标采购单必须为已提交状态才可改绑', 409, 'TARGET_PO_NOT_CONFIRMED')
  if (Number(toPo.warehouse_id) !== whId) throw new AppError('目标采购单仓库与销售明细发货仓库不一致', 409, 'TARGET_PO_WAREHOUSE_MISMATCH')

  const [toPoItems] = await conn.query(
    `SELECT id AS purchase_item_id, quantity AS ordered_qty
       FROM purchase_order_items
      WHERE order_id = ? AND product_id = ?
      ORDER BY id FOR UPDATE`,
    [toId, pid],
  )

  // 全局锁序 2：在锁定 PO 之后校验数量策略（product_items FOR SHARE）并锁 inventory_stock 维度
  if (requestedQty != null) {
    await assertQtyPrecision(conn, [{ productId: pid, qty: requestedQty, label: '改绑在途数量' }])
  }
  await lockStockDimension(conn, pid, whId)

  const [fromBindings] = await conn.query(
    `SELECT id, sale_order_item_id, purchase_item_id, qty
       FROM sale_order_expected_bindings
      WHERE sale_order_id=? AND purchase_order_id=? AND product_id=? AND warehouse_id=? AND released_at IS NULL
      ORDER BY id FOR UPDATE`,
    [Number(saleOrderId), fromId, pid, whId],
  )
  const totalBound = qty(fromBindings.reduce((sum, b) => sum + Number(b.qty), 0))
  if (!(totalBound > 0)) {
    throw new AppError('未找到可改绑的在途采购绑定记录，请刷新后核对', 409, 'EXPECTED_BINDING_NOT_FOUND')
  }
  const moveQty = requestedQty != null ? qty(requestedQty) : totalBound
  if (!(moveQty > 0) || moveQty > totalBound + 1e-6) {
    throw new AppError(`改绑数量无效，当前该采购单绑定量为 ${totalBound}`, 400, 'INVALID_REBIND_QTY')
  }

  // 仅锁定目标 PO 明细对应的入库明细与绑定，不扫描其他无关采购单
  const toItemIds = toPoItems.map(r => Number(r.purchase_item_id))
  const receivedMap = new Map()
  const boundMap = new Map()
  if (toItemIds.length) {
    const [recRows] = await conn.query(
      `SELECT iti.purchase_item_id, iti.putaway_qty
         FROM inbound_task_items iti
         JOIN inbound_tasks it ON it.id = iti.task_id
        WHERE iti.purchase_item_id IN (?) AND it.deleted_at IS NULL AND it.status <> 5
        FOR UPDATE OF iti`,
      [toItemIds],
    )
    for (const r of recRows) {
      const k = Number(r.purchase_item_id)
      receivedMap.set(k, qty((receivedMap.get(k) || 0) + Number(r.putaway_qty || 0)))
    }
    const [toBindRows] = await conn.query(
      `SELECT purchase_item_id, qty
         FROM sale_order_expected_bindings
        WHERE purchase_item_id IN (?) AND released_at IS NULL
        ORDER BY id FOR UPDATE`,
      [toItemIds],
    )
    for (const r of toBindRows) {
      const k = Number(r.purchase_item_id)
      boundMap.set(k, qty((boundMap.get(k) || 0) + Number(r.qty || 0)))
    }
  }
  const targetItems = toPoItems.map(it => {
    const itemId = Number(it.purchase_item_id)
    const open = Math.max(0, qty(Number(it.ordered_qty) - (receivedMap.get(itemId) || 0)))
    const bound = boundMap.get(itemId) || 0
    return { purchase_item_id: itemId, burnable: Math.max(0, qty(open - bound)) }
  }).filter(it => it.burnable > 1e-6)

  const totalBurnable = qty(targetItems.reduce((sum, it) => sum + Number(it.burnable), 0))
  if (totalBurnable + 1e-6 < moveQty) {
    throw new AppError(
      `目标采购单 ${toPo.order_no} 可用未绑定在途量不足，当前可改绑 ${totalBurnable}，需要 ${moveQty}`,
      409,
      'TARGET_PO_BURNABLE_INSUFFICIENT',
    )
  }

  // 先按 FIFO 扣减原绑定，收集来源 sale_order_item_id 份额
  let toTake = moveQty
  const takenSlices = []
  for (const b of fromBindings) {
    if (toTake <= 1e-6) break
    const take = qty(Math.min(Number(b.qty), toTake))
    if (take >= Number(b.qty) - 1e-6) {
      await conn.query('UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE id=?', [b.id])
    } else {
      await conn.query('UPDATE sale_order_expected_bindings SET qty=qty-? WHERE id=?', [take, b.id])
    }
    takenSlices.push({ saleOrderItemId: Number(b.sale_order_item_id), qty: take })
    toTake = qty(toTake - take)
  }

  // 再按 FIFO 写入目标采购单绑定
  const targetCursor = targetItems.map(it => ({ purchaseItemId: Number(it.purchase_item_id), remaining: qty(it.burnable) }))
  const inserts = []
  for (const slice of takenSlices) {
    let sliceRem = slice.qty
    for (const tgt of targetCursor) {
      if (sliceRem <= 1e-6) break
      if (tgt.remaining <= 1e-6) continue
      const alloc = qty(Math.min(tgt.remaining, sliceRem))
      inserts.push([Number(saleOrderId), slice.saleOrderItemId, toId, tgt.purchaseItemId, pid, whId, alloc])
      tgt.remaining = qty(tgt.remaining - alloc)
      sliceRem = qty(sliceRem - alloc)
    }
    if (sliceRem > 1e-6) throw new AppError('目标采购单在途余额变化，请刷新后重试', 409, 'TARGET_PO_BURNABLE_INSUFFICIENT')
  }
  if (inserts.length) {
    await conn.query(
      `INSERT INTO sale_order_expected_bindings
         (sale_order_id, sale_order_item_id, purchase_order_id, purchase_item_id, product_id, warehouse_id, qty)
       VALUES ?`,
      [inserts],
    )
  }
  return {
    movedQty: moveQty,
    fromPurchaseOrderId: fromId,
    fromOrderNo: fromPo.order_no,
    toPurchaseOrderId: toId,
    toOrderNo: toPo.order_no,
    productId: pid,
    warehouseId: whId,
  }
}

module.exports = { getExpectedStock, getExpectedForPair, lockExpectedPurchaseOrders, reduceExpectedBindings, retainExpectedBindings, rebindExpectedBindingWithinTx }
