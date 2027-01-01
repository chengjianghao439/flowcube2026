'use strict'

// 已获授权的缓存校正只取本仓有效账本，不推测订单或实物。所有输入均为独立合成数据。
module.exports = async function reservationProjection({ inspect, insert, mark, other, own, pda, pool, remember, verify }) {
  const run = () => pda('/resync-stock', 'POST', {})
  const create = (suffix, decimal = 0) => insert('product_items', {
    code: mark + suffix, name: mark + suffix, unit: '件', allow_decimal_qty: decimal,
  })
  const live = await create('SR', 1), past = await create('History'), invalid = await create('Broken')
  const ids = [live, past, invalid]
  const reserve = (productId, warehouseId, qty, status = 1) => insert('stock_reservations', {
    product_id: productId, warehouse_id: warehouseId, qty, status, ref_type: 'sale_order', ref_id: productId, ref_no: mark,
  })
  const cache = async () => {
    const [rows] = await pool.query(
      'SELECT id,product_id,warehouse_id,quantity,reserved FROM inventory_stock WHERE product_id IN (?) ORDER BY product_id,warehouse_id',
      [ids],
    )
    return rows.map(r => [r.product_id, r.warehouse_id, Number(r.quantity), Number(r.reserved)])
  }
  try {
    await reserve(live, own, 0.1)
    await reserve(live, own, 0.2)
    await reserve(live, own, 1, 3)
    await reserve(live, other, 7)
    await reserve(past, own, 2, 2)
    await reserve(past, own, 3, 3)
    const drift = await inspect()
    verify('实物相符但在途预占没有缓存时仍可发现差异', [drift?.ok, drift?.allConsistent, drift?.allDriftedCount,
      drift?.reservedDriftedCount, drift?.reservedTruncated, drift?.affectedDimensions], [true, false, 0, 1, false, 1])
    verify('预占核对只合计本仓有效记录，明确差额方向', drift?.reservedList?.map(row => [
      row.rowKey, row.warehouseId, row.productCode, row.unit, row.cacheReserved, row.ledgerReserved, row.diffReserved,
    ]), [[live + '-' + own, own, mark + 'SR', '件', 0, 0.3, -0.3]])
    verify('只读核对不提前修复', await cache(), [])
    const initial = await pda('/resync-stock', 'POST', { reviewVersion: drift?.reviewVersion })
    verify('仅校正预占时成功提示不误报无需修复', [initial.message, initial.data?.affectedDimensions],
      ['已校正库存数量 0 项，预占数量 1 项', 1])
    const clean = await inspect()
    verify('再次核对两项均已相符', [clean?.allConsistent, clean?.affectedDimensions, clean?.reservedList], [true, 0, []])
    verify('仅预占有账时补齐本仓维度并按两位数量回执',
      [initial.status, initial.data?.fixed, initial.data?.reservedFixed, initial.data?.reservedRows],
      [200, 0, 1, [{ productId: live, warehouseId: own, before: 0, after: 0.3 }]])
    verify('零实物可以有预占，已释放、已核销和外仓不建缓存', await cache(), [[live, own, 0, 0.3]])
    const repeat = await run()
    verify('再校正不重复补缓存', [repeat.status, repeat.data?.reservedFixed], [200, 0])

    await insert('inventory_stock', { product_id: invalid, warehouse_id: own, quantity: 2, reserved: 1 })
    const first = await reserve(invalid, own, -1)
    const second = await reserve(invalid, own, 4)
    for (const [a, b, status, code, reason] of [
      [-1, 4, 409, 'STOCK_RESERVATION_MISMATCH', '负数和正数相加后仍为正'],
      [0, 3, 409, 'STOCK_RESERVATION_MISMATCH', '零数量的有效预占'],
      [0.25, 2.75, 400, 'QTY_INTEGER_REQUIRED', '两条小数恰好凑整'],
    ]) {
      await pool.query('UPDATE stock_reservations SET qty=IF(id=?, ?, ?) WHERE id IN (?,?)', [first, a, b, first, second])
      await pool.query('UPDATE inventory_stock SET quantity=2,reserved=1 WHERE product_id=? AND warehouse_id=?', [invalid, own])
      const denied = await run()
      verify('预占重算拒绝' + reason, [denied.status, denied.code], [status, code])
      verify('两项缓存同时回滚 ' + reason, (await cache()).filter(row => row[0] === invalid), [[invalid, own, 2, 1]])
    }
    await pool.query('UPDATE stock_reservations SET status=3 WHERE id IN (?,?)', [first, second])
    const empty = await run()
    verify('有效账本清空后可以归零', [empty.status, (await cache()).at(-1)], [200, [invalid, own, 0, 0]])
    const box = (suffix, qty, status = 1) => insert('inventory_containers', {
      product_id: invalid, warehouse_id: own, barcode: 'I' + mark + suffix, initial_qty: 4, remaining_qty: qty, status,
    })
    const left = await box('L', -1), right = await box('R', 4)
    await box('P', 0.25, 4)
    await box('E', 0, 2)
    for (const [a, b, status, code, reason] of [
      [-1, 4, 409, 'INVALID_CONTAINER_BALANCE', '单箱负量被其他箱抵消'],
      [0.25, 2.75, 400, 'QTY_INTEGER_REQUIRED', '两只整箱商品的小数余量相加为整数'],
    ]) {
      await pool.query('UPDATE inventory_containers SET remaining_qty=IF(id=?, ?, ?) WHERE id IN (?,?)', [left, a, b, left, right])
      await pool.query('UPDATE inventory_stock SET quantity=2,reserved=1 WHERE product_id=? AND warehouse_id=?', [invalid, own])
      const denied = await run()
      verify('库存同步拒绝' + reason, [denied.status, denied.code], [status, code])
      verify('异常在库明细不覆盖数量和预占 ' + reason, (await cache()).at(-1), [invalid, own, 2, 1])
    }
    await pool.query('UPDATE inventory_containers SET remaining_qty=IF(id=?, 1, 2) WHERE id IN (?,?)', [left, left, right])
    const corrected = await run()
    verify('同步只按当前在库箱核对，排除待上架和历史空箱', [corrected.status, (await cache()).at(-1)], [200, [invalid, own, 3, 0]])
  } finally {
    const [added] = await pool.query('SELECT id FROM inventory_stock WHERE product_id IN (?)', [ids])
    for (const row of added) remember('inventory_stock', row.id)
  }
}
