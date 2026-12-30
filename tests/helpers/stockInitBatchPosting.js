'use strict'

const assert = require('node:assert/strict')

async function seedOpening(conn, { productId, wh, ref, pending, active = 0 }) {
  const [batch] = await conn.query('INSERT INTO stock_init_batches(batch_no,warehouse_id,status) VALUES (?,?,6)', [ref, wh])
  const id = batch.insertId
  const [location] = await conn.query('INSERT INTO warehouse_locations(warehouse_id,code,name,status) VALUES (?,?,?,1)', [wh, ref, '测试位'])
  const loc = location.insertId
  const cases = Array.from({ length: pending + active }, (_, i) => {
    const qty = i < active ? 0.01 : 2.1
    return [ref + '-' + i, productId, wh, loc, '个', qty, qty, i < active ? 1 : 4, 'import', 'stock_init', i < active ? id + 1 : id]
  })
  for (let i = 0; i < cases.length; i += 500) {
    await conn.query(`INSERT INTO inventory_containers
      (barcode,product_id,warehouse_id,location_id,unit,initial_qty,remaining_qty,status,source_type,source_ref_type,source_ref_id)
      VALUES ?`, [cases.slice(i, i + 500)])
  }
  const [boxes] = await conn.query(
    'SELECT id,barcode,status FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND location_id=? ORDER BY id', [productId, wh, loc],
  )
  assert.equal(boxes.length, cases.length)
  const book = boxes.filter(box => box.status === 1).map(box => ({ containerId: box.id, barcode: box.barcode, remainingQty: 0.01 }))
  const total = pending * 210 / 100
  const [item] = await conn.query(`INSERT INTO stock_init_items
    (batch_id,row_index,product_id,book_qty_snapshot,target_qty,verified_qty,status,verified_snapshot_json)
    VALUES (?,?,?,?,?,?,2,?)`, [id, 1, productId, active / 100, total, total, JSON.stringify(book)])
  const scans = boxes.map((b, i) => [
    id, item.insertId, i >= active ? 'new_container' : i % 2 ? 'missing' : 'existing',
    b.id, b.barcode, loc, ref, i >= active ? 2.1 : 0, i < active && i % 2 ? '逐箱核实缺失' : null, new Date(),
  ])
  for (let i = 0; i < scans.length; i += 500) {
    await conn.query(`INSERT INTO stock_init_scans
      (batch_id,item_id,entry_type,container_id,barcode,location_id,location_code,qty,missing_reason,label_confirmed_at)
      VALUES ?`, [scans.slice(i, i + 500)])
  }
  return { id, boxes, total }
}

async function batchPosting({ conn, serviceConn, productId, wh, ref, operator }) {
  const engine = require('../../backend/src/engine/containerEngine')
  const init = require('../../backend/src/modules/import/import.stock-init')
  const { id, total } = await seedOpening(conn, { productId, wh, ref, active: 501, pending: 200 })
  assert.equal(await engine.syncStockFromContainers(conn, productId, wh), 5.01)
  const { reviewVersion } = await init.getInitBatchById(id, [wh])
  const complete = () => init.completeInitBatch(id, operator, { expectedReviewVersion: reviewVersion, requestKey: ref, pdaWarehouseId: wh, scopeWarehouseIds: [wh] })
  // 在两种批量写的最后一批分别模拟影响行数不足。数据库已做了真实更新，
  // 必须由业务事务回滚到原来 501 只在库、200 只待上架，无流水、无成功回执。
  for (const phase of ['existing', 'new']) {
    const query = serviceConn.query
    let intercepted = 0
    serviceConn.query = async (sql, ...args) => {
      const result = await query(sql, ...args)
      if ((phase === 'existing' && /UPDATE inventory_containers\s+SET remaining_qty/i.test(sql) && result[0].affectedRows === 1)
        || (phase === 'new' && /UPDATE inventory_containers\s+SET status[^]*putaway_deadline_at/i.test(sql))) {
        intercepted++
        result[0].affectedRows--
      }
      return result
    }
    try {
      await assert.rejects(complete(), { code: 'COUNTED_CONTAINER_CHANGED' })
    } finally {
      serviceConn.query = query
    }
    assert.equal(intercepted, 1)
    const [original] = await conn.query(
      'SELECT status,COUNT(*) n,SUM(remaining_qty) qty FROM inventory_containers WHERE product_id=? GROUP BY status ORDER BY status',
      [productId],
    )
    assert.deepEqual(original.map(r => [+r.status, +r.n, +r.qty]), [[1, 501, 5.01], [4, 200, 420]])
    const [[state]] = await conn.query(
      `SELECT status,(SELECT COUNT(*) FROM operation_requests WHERE request_key=?) receipts,
               (SELECT COUNT(*) FROM inventory_logs WHERE product_id=?) moves
         FROM stock_init_batches WHERE id=?`, [ref, productId, id],
    )
    assert.deepEqual([+state.status, +state.receipts, +state.moves], [6, 0, 0])
  }
  const stats = { adjustments: 0, activation: 0, sync: 0 }
  const raw = serviceConn.query
  serviceConn.query = (sql, ...args) => {
    if (/UPDATE inventory_containers\s+SET remaining_qty/i.test(sql)) stats.adjustments++
    if (/UPDATE inventory_containers\s+SET status[^]*putaway_deadline_at/i.test(sql)) stats.activation++
    if (/UPDATE inventory_stock SET quantity/i.test(sql)) stats.sync++
    return raw(sql, ...args)
  }
  try {
    assert.equal((await complete()).status, 3)
    assert.equal((await complete()).status, 3)
  } finally {
    serviceConn.query = raw
  }
  const [rows] = await conn.query(`SELECT status,COUNT(*) n,SUM(remaining_qty) qty FROM inventory_containers
    WHERE product_id=? AND warehouse_id=? GROUP BY status ORDER BY status`, [productId, wh])
  assert.deepEqual(rows.map(r => [+r.status, +r.n, +r.qty]), [[1, 200, total], [2, 501, 0]])
  const [moves] = await conn.query(
    "SELECT before_qty,quantity,after_qty FROM inventory_logs WHERE product_id=? AND ref_type='import' AND ref_id=?", [productId, id],
  )
  assert.deepEqual(moves.map(m => [+m.before_qty, +m.quantity, +m.after_qty]), [[5.01, 414.99, 420]])
  const [[stock]] = await conn.query('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, wh])
  assert.equal(+stock.quantity, total)
  console.log('501 个原箱核减、200 个新箱激活和原键重试写入次数', stats)
  assert.deepEqual(stats, { adjustments: 2, activation: 1, sync: 1 })
}

module.exports = { seedOpening, batchPosting }
