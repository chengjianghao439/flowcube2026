'use strict'

const assert = require('node:assert/strict')

// 只改隔离库的一条合成明细，随后用原始实盘值继续送审、批准、落账与原键重试。
function stockInitEvidence(ctx, token, batchId, itemId, scanId, requestKey) {
  const { pool, http, pdaHeaders } = ctx
  async function unchanged(status) {
    const [[row]] = await pool.query(
      `SELECT b.status, c.status AS box_status, c.remaining_qty,
              (SELECT COUNT(*) FROM inventory_logs WHERE ref_type='import' AND ref_id=b.id) AS logs,
              (SELECT COUNT(*) FROM operation_requests WHERE request_key=?) AS receipts
       FROM stock_init_batches b JOIN stock_init_scans s ON s.batch_id=b.id
       JOIN inventory_containers c ON c.id=s.container_id WHERE b.id=? AND s.id=?`,
      [requestKey, batchId, scanId],
    )
    assert.deepEqual([+row.status, +row.box_status, +row.remaining_qty, +row.logs, +row.receipts],
      [status, 4, 12, 0, 0], '拒绝后保留原批次、待上架条码，无流水、无成功回执')
  }
  async function discrepancy(action, status) {
    const [changed] = await pool.query(
      'UPDATE stock_init_items SET verified_qty=11.99 WHERE batch_id=? AND id=? AND verified_qty=12',
      [batchId, itemId],
    )
    assert.equal(changed.affectedRows, 1)
    try {
      const headers = action === 'approve' ? {} : { ...pdaHeaders() }
      if (action === 'complete') headers['X-Request-Key'] = requestKey
      const r = await http.post(`/api/import/stock-batches/${batchId}/${action}`, { token, headers, json: {} })
      assert.equal(r.status, 409, `${action} 必须拒绝核实总量 11.99、逐箱 12 的批次`)
      assert.equal(r.data?.code, 'STOCK_INIT_EVIDENCE_MISMATCH')
      await unchanged(status)
    } finally {
      await pool.query('UPDATE stock_init_items SET verified_qty=12 WHERE batch_id=? AND id=?', [batchId, itemId])
    }
  }
  async function labelDrift(action, status, change = 'quantity') {
    const [[s]] = await pool.query('SELECT container_id, barcode, label_confirmed_at FROM stock_init_scans WHERE batch_id=? AND id=?', [batchId, scanId])
    const [[c]] = await pool.query('SELECT * FROM inventory_containers WHERE id=?', [s.container_id])
    const changes = {
      quantity: { remaining_qty: 13 },
      initial: { initial_qty: 11 },
      owner: { source_ref_id: Number(batchId) + 50000 },
      kind: { source_ref_type: 'other' },
      source: { source_type: 'manual' },
      barcode: { barcode: s.barcode + '-ALT' },
      location: { location_id: null },
      locked: { locked_by_task_id: 123 },
      transfer: { transfer_order_id: 456 },
      deleted: { deleted_at: new Date() },
    }
    const patch = changes[change]
    const restore = Object.fromEntries(Object.keys(patch).map(k => [k, c[k]]))
    await pool.query('UPDATE inventory_containers SET ? WHERE id=?', [patch, s.container_id])
    try {
      const headers = action === 'approve' ? {} : { ...pdaHeaders() }
      if (action === 'complete') headers['X-Request-Key'] = requestKey
      const confirm = action === 'confirm'
      const path = confirm ? `scans/${scanId}/confirm-barcode` : action
      const r = await http.post(`/api/import/stock-batches/${batchId}/${path}`, { token, headers, json: confirm ? { barcode: s.barcode } : {} })
      assert.equal(r.status, 409, `${action} 必须拒绝期初待上架容器变化（${change}）`)
      assert.equal(r.data?.code, 'STOCK_INIT_PENDING_CHANGED')
      const [[fresh]] = await pool.query('SELECT label_confirmed_at FROM stock_init_scans WHERE id=?', [scanId])
      assert.deepEqual(fresh.label_confirmed_at, s.label_confirmed_at, '保留原复扫状态')
    } finally {
      await pool.query('UPDATE inventory_containers SET ? WHERE id=?', [restore, s.container_id])
    }
    await unchanged(status)
  }
  return { discrepancy, labelDrift }
}

module.exports = { stockInitEvidence }
