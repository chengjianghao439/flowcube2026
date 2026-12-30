'use strict'

const assert = require('node:assert/strict')
const { seedOpening } = require('./stockInitBatchPosting')

module.exports = function registerLiveInitEvidence(test, { conn, unique, operator, warehouse, ce }) {
  const init = require('../../backend/src/modules/import/import.stock-init')
  async function prepare(f, status) {
    const wh = warehouse(), ref = unique('ORIG'), productId = f.productId
    const { id, boxes } = await seedOpening(conn, { productId, wh, ref, active: 1, pending: 0 })
    await conn.query('UPDATE stock_init_batches SET status=? WHERE id=?', [status, id])
    assert.equal(await ce.syncStockFromContainers(conn, productId, wh), 0.01)
    const box = boxes[0]
    const item = async () => (await init.getInitBatchById(id, [wh])).items[0]
    const old = await item()
    const options = { requestKey: ref, scopeWarehouseIds: [wh], pdaWarehouseId: wh }
    const verify = (version, reverified) => init.verifyInitItem(id, old.id, {
      expectedFormalVersion: version,
      existingScans: [{ containerId: box.id, qty: 0, reverified }],
    }, operator, options)
    const request = () => init.requestInitBatchApproval(id, operator, options)
    const approve = () => init.approveInitBatch(id, operator, options)
    const complete = () => init.completeInitBatch(id, operator, { ...options, requestKey: ref + '-post' })
    const unchanged = async () => {
      const [[state]] = await conn.query(
        `SELECT b.status, c.remaining_qty, s.quantity, i.verified_qty,
                (SELECT COUNT(*) FROM inventory_logs WHERE product_id=?) moves,
                (SELECT COUNT(*) FROM operation_requests WHERE request_key IN (?)) receipts
           FROM stock_init_batches b JOIN stock_init_items i ON b.id=i.batch_id
           JOIN inventory_stock s ON s.product_id=i.product_id AND s.warehouse_id=b.warehouse_id
           JOIN inventory_containers c ON c.id=? WHERE b.id=?`, [productId, [ref, ref + '-post'], box.id, id])
      assert.deepEqual([+state.status, +state.remaining_qty, +state.quantity, +state.verified_qty, +state.moves, +state.receipts],
        [status, 0.01, 0.01, 0, 0, 0])
    }
    return { id, wh, box, old, item, options, verify, request, approve, complete, unchanged }
  }

  for (const [action, status] of [['detail', 2], ['verify', 2], ['request', 2], ['approve', 5], ['complete', 6]]) {
    test('期初原箱同余量换码必须重核 ' + action, async f => {
      const c = await prepare(f, status)
      const replacement = unique('REPLACED')
      await conn.query('UPDATE inventory_containers SET barcode=? WHERE id=?', [replacement, c.box.id])
      const latest = await c.item()
      assert.notEqual(latest.formalVersion, c.old.formalVersion)
      if (action === 'detail') {
        for (const batch of [await init.getInitBatchById(c.id, [c.wh]),
          ...[(await init.listPendingInitBatches([c.wh])), (await init.listErpInitBatches([c.wh]))].map(rows => rows.find(b => b.id === c.id))]) {
          const drift = batch.items[0].driftedBoxes
          assert.equal(drift.length, 1)
          assert.equal(drift[0].barcode, c.box.barcode)
          assert.equal(drift[0].currentQty, 0.01)
          assert.match(drift[0].reason, /条码/)
          assert.ok(drift[0].reason.includes(replacement))
        }
      } else if (action === 'verify') {
        await assert.rejects(c.verify(c.old.formalVersion, true), { code: 'FORMAL_SCANS_CHANGED' })
        await assert.rejects(c.verify(latest.formalVersion, false), { code: 'STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED' })
      } else {
        await assert.rejects(c[action](), {
          statusCode: 409, code: action === 'complete' ? 'STOCK_INIT_SNAPSHOT_CHANGED' : 'STOCK_INIT_REVERIFY_REQUIRED',
        })
      }
      await c.unchanged()
      if (action === 'approve' || action === 'complete') {
        const reset = action === 'approve' ? init.rejectInitBatch : init.revokeInitBatchApproval
        const result = await reset(c.id, { reason: '原箱更换条码' }, operator, c.options)
        assert.equal(result.status, 2)
        const fresh = await c.item()
        assert.equal(fresh.status, 1)
        assert.equal(fresh.scans[0].barcode, c.box.barcode)
        assert.equal(fresh.driftedBoxes.length, 1)
      }
      if (action === 'verify') {
        await c.verify(latest.formalVersion, true)
        const updated = await c.item()
        assert.deepEqual(updated.driftedBoxes, [])
        assert.equal(updated.verifiedSnapshot[0].barcode, replacement)
        assert.equal(updated.scans[0].barcode, replacement)
        await c.request()
        await c.approve()
        await c.complete()
        assert.equal((await f.stock()).quantity, 0)
      }
    })
  }
}
