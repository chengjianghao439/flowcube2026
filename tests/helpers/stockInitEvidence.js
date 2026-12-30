'use strict'

const assert = require('node:assert/strict')
const { reviewBody } = require('./stockInitReview')

// 只改隔离库的一条合成明细，随后用原始实盘值继续送审、批准、落账与原键重试。
function stockInitEvidence(ctx, token, batchId, itemId, scanId, requestKey) {
  const { pool, http, pdaHeaders } = ctx
  const review = () => reviewBody(http, token, batchId)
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
  async function staleActions(status) {
    const actions = status === 2 ? ['request-approval', 'cancel'] : status === 5 ? ['approve', 'reject'] : ['complete', 'revoke-approval']
    for (const action of actions) {
      const headers = action === 'complete' || action === 'request-approval' ? { ...pdaHeaders() } : {}
      if (action === 'complete') headers['X-Request-Key'] = requestKey
      for (const expectedReviewVersion of [undefined, 'f'.repeat(64)]) {
        const json = { expectedReviewVersion, reason: '有新依据须复查' }
        const r = await http.post(`/api/import/stock-batches/${batchId}/${action}`, { token, headers, json })
        assert.equal(r.status, 409, action)
        assert.equal(r.data.code, expectedReviewVersion ? 'STOCK_INIT_REVIEW_CHANGED' : 'STOCK_INIT_REVIEW_REQUIRED')
        await unchanged(status)
      }
    }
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
      const r = await http.post(`/api/import/stock-batches/${batchId}/${action}`, { token, headers, json: await review() })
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
      const r = await http.post(`/api/import/stock-batches/${batchId}/${path}`, { token, headers, json: confirm ? { barcode: s.barcode } : await review() })
      assert.equal(r.status, 409, `${action} 必须拒绝期初待上架容器变化（${change}）`)
      assert.equal(r.data?.code, 'STOCK_INIT_PENDING_CHANGED')
      const [[fresh]] = await pool.query('SELECT label_confirmed_at FROM stock_init_scans WHERE id=?', [scanId])
      assert.deepEqual(fresh.label_confirmed_at, s.label_confirmed_at, '保留原复扫状态')
    } finally {
      await pool.query('UPDATE inventory_containers SET ? WHERE id=?', [restore, s.container_id])
    }
    await unchanged(status)
  }
  async function labelJobs(containerId) {
    const [[box]] = await pool.query('SELECT warehouse_id,barcode FROM inventory_containers WHERE id=?', [containerId])
    const [added] = await pool.query(`INSERT INTO print_jobs
      (title,content,status,warehouse_id,ref_type,ref_id,ref_code,job_type) VALUES ?`,
    [[0, 1, 2, 3, 4, 5].map(status => [
      '期初测试任务', '^XA^XZ', status, box.warehouse_id, 'inventory_container', containerId, box.barcode, 'container_label',
    ])])
    const read = async () => (await pool.query(
      "SELECT status, error_message FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=? AND id>=? ORDER BY id",
      [containerId, added.insertId],
    ))[0].map(r => [+r.status, r.error_message])
    const before = await read()
    assert.deepEqual(before.map(r => r[0]), [0, 1, 2, 3, 4, 5])
    return async (name, voided) => {
      const after = await read()
      const expected = before.map(r => voided && [0, 4].includes(r[0]) ? [3, 'container voided'] : r)
      assert.deepEqual(after, expected, name + ' 只应终止作废箱的排队中、待手动打印任务')
    }
  }
  async function editAndCancel(expectedFormalVersion) {
    const path = `/api/import/stock-batches/${batchId}`
    const edit = (suffix, body) => http.post(path + '/items/' + itemId + '/verify', {
      token, json: { expectedFormalVersion, ...body },
      headers: { ...pdaHeaders(), 'X-Request-Key': requestKey + '-' + suffix },
    })
    const previous = await review()
    const cancel = async () => http.post(path + '/cancel', { token, json: await review() })
    const [[s]] = await pool.query('SELECT * FROM stock_init_scans WHERE batch_id=? AND id=?', [batchId, scanId])
    const jobs = await labelJobs(s.container_id)
    const add = { locationId: s.location_id, qty: 1 }
    const retain = { keepScanIds: [scanId] }
    const clear = { keepScanIds: [], confirmZero: true }
    const [foreign] = await pool.query(
      "UPDATE inventory_containers SET source_ref_id=? WHERE id=? AND source_ref_id=? AND source_ref_type='stock_init'",
      [Number(batchId) + 50000, s.container_id, batchId],
    )
    assert.equal(foreign.affectedRows, 1)
    try {
      for (const action of ['cancel', 'clear', 'keep']) {
        const r = action === 'cancel' ? await cancel() : await edit(action, action === 'clear' ? clear : retain)
        assert.equal(r.status, 409, action + ' 不能保留或作废归属其他批次的标签')
        assert.equal(r.data.code, 'STOCK_INIT_PENDING_CHANGED')
        await unchanged(2)
      }
    } finally {
      await pool.query('UPDATE inventory_containers SET source_ref_id=? WHERE id=?', [batchId, s.container_id])
    }
    const stale = await edit('stale', { keepScanIds: [scanId + 50000], newContainers: [add] })
    assert.equal(stale.status, 409, '失效的保留编号不得静默作废已复扫的标签')
    assert.equal(stale.data.code, 'STOCK_INIT_LABEL_SET_CHANGED')
    await unchanged(2)

    // 本批原标签仍有效，保留时不能重复建标，明确替换时仅原标签作废。
    const kept = await edit('keep', retain)
    assert.equal(kept.status, 200)
    await unchanged(2)
    const detail = await http.get(path, { token, headers: pdaHeaders() })
    const saved = detail.data.data.items.find(item => Number(item.id) === Number(itemId))
    assert.equal(saved.scans.length, 1)
    assert.equal(Number(saved.scans[0].id), scanId)
    assert.ok(saved.scans[0].labelConfirmedAt)
    await jobs('保留原标', false)
    const replaceLabel = () => edit('change', { expectedFormalVersion: saved.formalVersion, keepScanIds: [], newContainers: [add] })
    const { interleave } = require('./interleaved-read')
    const failed = await interleave(/UPDATE print_jobs\s+SET status[^]*ref_type = 'inventory_container'/i, replaceLabel, async () => {
      throw new Error('模拟作废期初标签并终止队列后事务失败')
    })
    assert.equal(failed.status, 500)
    await jobs('换标失败回滚', false)
    await unchanged(2)
    const replace = await replaceLabel()
    assert.equal(replace.status, 200)
    const [[old]] = await pool.query('SELECT status FROM inventory_containers WHERE id=?', [s.container_id])
    assert.equal(old.status, 3)
    await jobs('换标', true)
    const [pending] = await pool.query('SELECT container_id FROM stock_init_scans WHERE batch_id=?', [batchId])
    assert.equal(pending.length, 1)
    assert.notEqual(+pending[0].container_id, +s.container_id)
    const newJobs = await labelJobs(pending[0].container_id)
    const staleCancel = await http.post(path + '/cancel', { token, json: previous })
    assert.equal(staleCancel.status, 409)
    assert.equal(staleCancel.data.code, 'STOCK_INIT_REVIEW_CHANGED')
    await newJobs('旧页面取消', false)
    assert.equal((await cancel()).status, 200)
    await newJobs('取消', true)
    const [[after]] = await pool.query(
      'SELECT c.status box, b.status batch FROM inventory_containers c JOIN stock_init_batches b ON b.id=c.source_ref_id WHERE b.id=? AND c.id=?',
      [batchId, pending[0].container_id],
    )
    assert.deepEqual([after.box, after.batch], [3, 4])
  }
  // 只在本次合成期初箱激活之后、同一事务同步缓存之前制造少一件的故障。
  async function balanceRace(complete) {
    const [[s]] = await pool.query('SELECT container_id FROM stock_init_scans WHERE batch_id=? AND id=?', [batchId, scanId])
    const { pool: appPool } = require('../../backend/src/config/db')
    const acquire = appPool.getConnection
    let changed = 0
    appPool.getConnection = async function (...args) {
      const conn = await acquire.apply(this, args)
      return new Proxy(conn, {
        get(target, name) {
          if (name !== 'query') {
            const value = target[name]
            return typeof value === 'function' ? value.bind(target) : value
          }
          return async (sql, ...values) => {
            const result = await target.query(sql, ...values)
            if (!changed && /UPDATE inventory_containers\s+SET status[^]*putaway_deadline_at/i.test(sql)) {
              const [write] = await target.query(
                "UPDATE inventory_containers SET remaining_qty=11 WHERE id=? AND status=1 AND source_ref_type='stock_init' AND source_ref_id=?",
                [s.container_id, batchId],
              )
              changed += write.affectedRows
            }
            return result
          }
        },
      })
    }
    try {
      const r = await complete()
      assert.equal(changed, 1, '必须在落账事务内改变一只箱')
      assert.equal(r.status, 409, '必须回滚不等于现场实盘净增的库存变化')
      assert.equal(r.data.code, 'STOCK_INIT_BALANCE_MISMATCH')
      await unchanged(6)
    } finally {
      appPool.getConnection = acquire
    }
  }
  return { staleActions, discrepancy, labelDrift, editAndCancel, balanceRace }
}

module.exports = { stockInitEvidence }
