'use strict'

const assert = require('node:assert/strict')

module.exports = async function verifyFinalLabels({ pool, http, token, randomRef, pdaHeaders, productId, warehouseId, containerId, previousJob, lastDisposalJob, otherWarehouseId }) {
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
  let partialJob
  const release = async id => {
    const response = await http.post('/api/print-jobs/release', {
      token, headers: pdaHeaders(), json: { jobIds: [id] },
    })
    assert.equal(response.status, 200)
    return response.data.data
  }
  const state = async id => {
    const [[row]] = await pool.query('SELECT status, dispatch_reason, error_message FROM print_jobs WHERE id=?', [id])
    return row
  }
  // 报废部分扣减要终止上一步余量标签。当前 4 件的任务先实际放行，然后模拟尚未领取时又扣减。
  assert.equal((await state(previousJob)).status, 5)
  assert.deepEqual((await release(lastDisposalJob)).releasedIds, [lastDisposalJob])
  assert.equal((await state(lastDisposalJob)).status, 0)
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
    if (final) {
      partialJob = Number(jobs[0].id)
      assert.equal((await state(lastDisposalJob)).status, 5)
    }
    report.push({
      final, registered: jobs.map(row => Number(row.job_unique_key.split('_').at(-1))),
      pending: jobs.filter(row => Number(row.status) === 4).length,
    })
  }
  assert.deepEqual(report, [{ final: 2.5, registered: [2.5], pending: 1 }, { final: 0, registered: [], pending: 0 }])
  const stale = await release(partialJob)
  assert.deepEqual(stale.releasedIds, [])
  assert.deepEqual(stale.alreadyQueuedIds, [])
  assert.deepEqual(stale.failedIds, [partialJob])
  for (const id of [previousJob, lastDisposalJob, partialJob]) {
    const row = await state(id)
    assert.equal(row.status, 5)
    assert.equal(row.dispatch_reason, 'superseded')
    assert.match(row.error_message, /数量/)
    const retry = await http.post(`/api/print-jobs/${id}/retry`, {
      token, headers: { 'X-Request-Key': randomRef('old-retry') }, json: {},
    })
    assert.equal(retry.status, 409)
  }
  await verifyRetirementScope(pool, warehouseId, otherWarehouseId, containerId)
}

// 同事务校验标签类别、仓库、领取痕迹和回滚，不接入真实打印工作站。
async function verifyRetirementScope(pool, warehouseId, otherWarehouseId, containerId) {
  const conn = await pool.getConnection()
  const { enqueueQtyChangedContainerLabels } = require('../../backend/src/modules/print-jobs/print-jobs.service')
  try {
    await conn.beginTransaction()
    const [[box]] = await conn.query('SELECT barcode FROM inventory_containers WHERE id=? FOR UPDATE', [containerId])
    const ids = []
    for (const [status, type = 'container_label', wh = warehouseId, sent = false] of [
      [0], [4], [3], [1], [2], [5], [3, 'container_label', warehouseId, true],
      [0, 'pick_label'], [4, 'container_label', otherWarehouseId], [0, 'container_label', warehouseId, true],
    ]) {
      const [job] = await conn.query(
        `INSERT INTO print_jobs(title, content, status, warehouse_id, ref_type, ref_id, ref_code, job_type,
          error_message, dispatched_at) VALUES (?, ?, ?, ?, 'inventory_container', ?, ?, ?, ?, ?)`,
        ['数量回归', '^XA^XZ', status, wh, containerId, box.barcode, type, status === 3 ? '原失败原因' : null, sent ? new Date() : null])
      ids.push(job.insertId)
    }
    const get = async () => (await conn.query(
      'SELECT id,status,dispatch_reason,error_message,dispatched_at,content FROM print_jobs WHERE id IN (?) ORDER BY id', [ids]))[0]
    const before = await get()
    const changed = async (barcode, containerType) => enqueueQtyChangedContainerLabels({
      conn, warehouseId, retirePriorQuantities: true, containers: [{ containerId, barcode, containerType, qty: 0 }],
    })
    await changed('B-01', 1)
    await changed(box.barcode, 2)
    assert.deepEqual(await get(), before)
    await conn.query('SAVEPOINT before_change')
    await changed(box.barcode, 1)
    const after = await get()
    assert.deepEqual(after.slice(0, 3).map(row => row.status), [5, 5, 3])
    assert.ok(after.slice(0, 3).every(row => row.dispatch_reason === 'superseded'))
    assert.equal(after[2].error_message, '原失败原因')
    assert.deepEqual(after.slice(3), before.slice(3))
    await conn.query('ROLLBACK TO SAVEPOINT before_change')
    assert.deepEqual(await get(), before)
  } finally {
    try { await conn.rollback() } finally { conn.release() }
  }
}
