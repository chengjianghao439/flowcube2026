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
  return { discrepancy, unchanged }
}

module.exports = { stockInitEvidence }
