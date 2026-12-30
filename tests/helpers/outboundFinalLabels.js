'use strict'

const assert = require('node:assert/strict')

module.exports = async function verifyFinalLabels({ pool, http, token, randomRef, pdaHeaders, productId, warehouseId, containerId }) {
  const stock = async () => {
    const [[row]] = await pool.query(
      `SELECT s.quantity, c.remaining_qty, c.status, s.reserved,
              (SELECT COALESCE(SUM(x.remaining_qty), 0) FROM inventory_containers x
               WHERE x.warehouse_id=s.warehouse_id AND x.product_id=s.product_id AND x.status=1 AND x.deleted_at IS NULL) AS physical
         FROM inventory_stock s JOIN inventory_containers c ON c.product_id=s.product_id AND c.warehouse_id=s.warehouse_id
        WHERE s.product_id=? AND s.warehouse_id=? AND c.id=?`, [productId, warehouseId, containerId])
    assert.equal(Number(row.quantity), Number(row.physical))
    return { total: Number(row.quantity), box: Number(row.remaining_qty), status: Number(row.status), reserved: Number(row.reserved) }
  }
  const report = []
  for (const qty of [0.75, 1.25]) {
    const before = await stock()
    assert.equal(before.box, qty === 0.75 ? 4 : 2.5)
    const created = await http.post('/api/stock-outbound-orders', {
      token, headers: { 'X-Request-Key': randomRef('shared-box') },
      json: { warehouseId, reasonType: 'other', items: ['甲', '乙'].map(remark => ({ productId, quantity: qty, remark })) },
    })
    assert.equal(created.status, 201)
    const { id, items } = created.data.data
    assert.equal(items.length, 2)
    const headers = { ...pdaHeaders(), 'X-Request-Key': randomRef('shared-deduct') }
    const execute = scans => http.post(`/api/stock-outbound-orders/${id}/execute`, { token, headers, json: { scans } })
    const first = { itemId: items[0].id, containerId, qty }
    const last = { itemId: items[1].id, containerId, qty }
    const done = await execute([last, { ...first, qty: 0.25 }, { ...first, qty: qty - 0.25 }])
    assert.equal(done.status, 200)
    const replay = await execute([first, last])
    assert.equal(replay.status, 200)
    assert.deepEqual(replay.data.data, done.data.data)
    const final = before.box - qty * 2
    assert.deepEqual(await stock(), { total: before.total - qty * 2, box: final, status: final ? 1 : 2, reserved: before.reserved })
    const [rows] = await pool.query(
      'SELECT item_id, deducted_qty, remaining_after FROM stock_outbound_order_scans WHERE order_id=? ORDER BY id', [id])
    assert.deepEqual(rows.map(row => [Number(row.item_id), Number(row.deducted_qty), Number(row.remaining_after)]),
      [[first.itemId, qty, before.box - qty], [last.itemId, qty, final]])
    const [logs] = await pool.query(
      "SELECT quantity,before_qty,after_qty FROM inventory_logs WHERE ref_type='stock_outbound' AND ref_id=? ORDER BY id", [id])
    assert.deepEqual(logs.map(row => [Number(row.quantity), Number(row.before_qty), Number(row.after_qty)]),
      [[qty, before.total, before.total - qty], [qty, before.total - qty, before.total - qty * 2]])
    const jobPrefix = `stock_outbound_${id}_`
    const [jobs] = await pool.query(
      'SELECT id, status, job_unique_key FROM print_jobs WHERE ref_type=? AND ref_id=? AND LEFT(job_unique_key, CHAR_LENGTH(?))=? ORDER BY id',
      ['inventory_container', containerId, jobPrefix, jobPrefix])
    assert.deepEqual(done.data.data.printJobIds, jobs.map(row => Number(row.id)))
    report.push({
      final, registered: jobs.map(row => Number(row.job_unique_key.split('_').at(-1))),
      pending: jobs.filter(row => Number(row.status) === 4).length,
    })
  }
  assert.deepEqual(report, [{ final: 2.5, registered: [2.5], pending: 1 }, { final: 0, registered: [], pending: 0 }])
}
