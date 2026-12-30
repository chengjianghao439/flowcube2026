'use strict'

const assert = require('node:assert/strict')

async function seedCount(conn, { productId, wh, ref, pending, active = 1 }) {
  const { readCountBooks } = require('../../backend/src/modules/stockcheck/stockcheck.scope')
  const { syncStockFromContainers } = require('../../backend/src/engine/containerEngine')
  const [head] = await conn.query(
    `INSERT INTO inventory_checks(check_no,warehouse_id,warehouse_name,check_type,status,operator_id,operator_name)
     VALUES (?,?,'测试仓',1,5,2,'测试')`, [ref, wh],
  )
  const id = head.insertId
  const [location] = await conn.query("INSERT INTO warehouse_locations(warehouse_id,code,name,status) VALUES (?,?,'核对位',1)", [wh, ref])
  const loc = location.insertId
  const rows = Array.from({ length: pending + active }, (_, i) => {
    const qty = i < active ? 0.01 : 2.1
    return [ref + '-' + i, productId, wh, loc, '个', qty, qty, i < active ? 1 : 4,
      i < active ? 'import' : 'stockcheck', i < active ? 'stock_init' : 'stockcheck_surplus', id]
  })
  for (let i = 0; i < rows.length; i += 500) {
    await conn.query(
      `INSERT INTO inventory_containers
        (barcode,product_id,warehouse_id,location_id,unit,initial_qty,remaining_qty,status,source_type,source_ref_type,source_ref_id)
       VALUES ?`, [rows.slice(i, i + 500)],
    )
  }
  const qty = await syncStockFromContainers(conn, productId, wh)
  assert.equal(qty, active / 100)
  const books = await readCountBooks(conn, { warehouse_id: wh }, [{ product_id: productId, book_qty: qty }], [], 'create')
  const total = pending * 210 / 100
  const scope = JSON.stringify({ digest: books.get(productId).digest, locations: [loc] })
  const [item] = await conn.query(
    `INSERT INTO inventory_check_items (check_id,product_id,product_code,product_name,unit,book_qty,actual_qty,diff_qty,count_scope_json)
     VALUES (?,?,?,'盘点测试','个',?,?,?,?)`,
    [id, productId, ref, qty, total, (pending * 210 - active) / 100, scope])
  const [added] = await conn.query(
    `INSERT INTO inventory_check_surplus_entries
       (check_id,check_item_id,product_id,location_id,location_code,qty,container_id,barcode,label_confirmed_at)
     SELECT ?,?,product_id,location_id,?,remaining_qty,id,barcode,NOW() FROM inventory_containers
      WHERE warehouse_id=? AND product_id=? AND location_id=? AND status=4 ORDER BY id`,
    [id, item.insertId, ref, wh, productId, loc],
  )
  assert.equal(added.affectedRows, pending)
  return { id, total }
}

async function batchPosting({ conn, serviceConn, productId, wh, ref, operator }) {
  const stockcheck = require('../../backend/src/modules/stockcheck/stockcheck.service')
  const { id, total } = await seedCount(conn, { productId, wh, ref, pending: 501, active: 501 })
  const submit = () => stockcheck.submit(id, operator, [wh], ref, wh)
  const stats = { updates: [], activations: [], sync: 0, totals: 0 }
  const query = serviceConn.query
  const readBoxes = () => conn.query(
    `SELECT status,COUNT(*) n,SUM(remaining_qty) qty FROM inventory_containers
      WHERE warehouse_id=? AND product_id=? GROUP BY status ORDER BY status`, [wh, productId],
  )
  // 两种写入的最后一批各少报一行，即使数据库实际已更新，也不能留下半张盘点结果。
  for (const phase of ['existing', 'new']) {
    let intercepted = 0
    serviceConn.query = async (sql, ...args) => {
      const result = await query(sql, ...args)
      const match = phase === 'existing' ? /UPDATE inventory_containers\s+SET remaining_qty/i
        : /UPDATE inventory_containers\s+SET status[^]*putaway_deadline_at/i
      if (match.test(sql) && result[0].affectedRows !== 500 && !intercepted) {
        intercepted++
        result[0].affectedRows--
      }
      return result
    }
    try {
      await assert.rejects(submit(), { code: 'COUNTED_CONTAINER_CHANGED' })
    } finally {
      serviceConn.query = query
    }
    assert.equal(intercepted, 1)
    const [original] = await readBoxes()
    assert.deepEqual(original.map(r => [+r.status, +r.n, +r.qty]), [[1, 501, 5.01], [4, 501, total]])
    const [[state]] = await conn.query(
      `SELECT status,(SELECT COUNT(*) FROM operation_requests WHERE request_key=?) receipts,
              (SELECT COUNT(*) FROM inventory_logs WHERE product_id=?) moves,
              (SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?) cached
         FROM inventory_checks WHERE id=?`,
      [ref, productId, productId, wh, id],
    )
    assert.deepEqual([+state.status, +state.receipts, +state.moves, +state.cached], [5, 0, 0, 5.01])
  }
  serviceConn.query = async (sql, ...args) => {
    const result = await query(sql, ...args)
    if (/UPDATE inventory_containers\s+SET remaining_qty/i.test(sql)) stats.updates.push(result[0].affectedRows)
    if (/UPDATE inventory_containers\s+SET status[^]*putaway_deadline_at/i.test(sql)) stats.activations.push(result[0].affectedRows)
    if (/UPDATE inventory_stock SET quantity/i.test(sql)) stats.sync++
    if (/SUM\(remaining_qty\)/i.test(sql)) stats.totals++
    return result
  }
  try {
    await submit()
    assert.equal((await submit()).id, id)
  } finally {
    serviceConn.query = query
  }
  const [boxes] = await readBoxes()
  assert.deepEqual(boxes.map(r => [+r.status, +r.n, +r.qty]), [[1, 501, total], [2, 501, 0]])
  const [[stock]] = await conn.query('SELECT quantity FROM inventory_stock WHERE warehouse_id=? AND product_id=?', [wh, productId])
  assert.equal(+stock.quantity, total)
  const [logs] = await conn.query(
    "SELECT container_id,type,quantity,before_qty,after_qty FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=? ORDER BY id", [id],
  )
  assert.equal(logs.length, 1002)
  assert.equal(new Set(logs.map(r => r.container_id)).size, 1002)
  let balance = 501
  for (const [i, log] of logs.entries()) {
    const delta = i < 501 ? -1 : 210
    assert.deepEqual([+log.type, +log.quantity, +log.before_qty, +log.after_qty],
      [delta < 0 ? 2 : 1, Math.abs(delta) / 100, balance / 100, (balance + delta) / 100])
    balance += delta
  }
  assert.equal(balance / 100, total)
  console.log('盘点 501 个原箱核减、501 个新箱激活和同键重试写入次数', stats)
  assert.deepEqual(stats, { updates: [500, 1], activations: [500, 1], sync: 1, totals: 1 })
}

module.exports = { seedCount, batchPosting }
