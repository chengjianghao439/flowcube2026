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
    const review = async () => ({ ...options, expectedReviewVersion: (await init.getInitBatchById(id, [wh])).reviewVersion })
    const request = async () => init.requestInitBatchApproval(id, operator, await review())
    const approve = async () => init.approveInitBatch(id, operator, await review())
    const complete = async () => init.completeInitBatch(id, operator, { ...await review(), requestKey: ref + '-post' })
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
    return { id, wh, box, old, item, options, verify, review, request, approve, complete, unchanged }
  }

  test('期初多仓清单只读取有效组合，不混入另两组同款箱也不重复返回原箱', async f => {
    const [wh2] = await conn.query('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [unique('SECOND'), '回归二仓'])
    const [prod] = await conn.query("INSERT INTO product_items(code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,'期初回归','个',10,5,1)", [unique('TWO')])
    const create = (productId, wh, active = 1) => seedOpening(conn, { productId, wh, ref: unique('PAIR'), active, pending: 0 })
    const a = await create(f.productId, warehouse())
    const b = await create(prod.insertId, wh2.insertId)
    const same = await create(f.productId, warehouse())
    const other = [await create(f.productId, wh2.insertId, 27), await create(prod.insertId, warehouse(), 31)]
    await conn.query('UPDATE stock_init_batches SET status=3 WHERE id IN (?)', [other.map(row => row.id)])
    const readIds = []
    const original = conn.query
    conn.query = async function (sql, ...args) {
      const response = await original.call(this, sql, ...args)
      if (/FROM inventory_containers c\b/i.test(sql)) readIds.push(response[0].map(r => r.id))
      return response
    }
    try {
      const list = await init.listPendingInitBatches([warehouse(), wh2.insertId])
      const live = id => list.find(row => row.id === id).items[0].bookContainers.map(row => row.containerId)
      assert.deepEqual(live(a.id), [a.boxes[0].id, same.boxes[0].id])
      assert.deepEqual(live(b.id), [b.boxes[0].id])
      assert.deepEqual(live(same.id), live(a.id))
      assert.equal(readIds.length, 1)
      assert.equal(readIds[0].length, 3, '两组应核维度只应取回三只有效箱')
      assert.deepEqual(readIds[0], [a.boxes[0].id, b.boxes[0].id, same.boxes[0].id])
    } finally {
      conn.query = original
    }
  })

  for (const reason of ['异仓', '已删除', '同仓']) {
    test('期初清单与保存使用同仓在用库位关联，关联' + reason, async f => {
      const c = await prepare(f, 2)
      const [[{ location_id: loc }]] = await conn.query('SELECT location_id FROM inventory_containers WHERE id=?', [c.box.id])
      if (reason === '异仓') {
        const [wh] = await conn.query('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [unique('OTHER'), '其他仓'])
        await conn.query('UPDATE warehouse_locations SET warehouse_id=? WHERE id=?', [wh.insertId, loc])
      } else if (reason === '已删除') {
        await conn.query('UPDATE warehouse_locations SET deleted_at=NOW() WHERE id=?', [loc])
      }
      const code = reason === '同仓' ? c.old.bookContainers[0].locationCode : null
      assert.ok(c.old.bookContainers[0].locationCode)
      const row = await c.item()
      assert.equal(row.bookContainers[0].locationCode, code)
      if (reason !== '同仓') assert.notEqual(row.formalVersion, c.old.formalVersion)
      await c.verify(row.formalVersion, true)
      const fresh = await c.item()
      assert.equal(fresh.verifiedSnapshot[0].locationCode, code)
      assert.equal(fresh.scans[0].locationId, reason === '同仓' ? loc : null)
      assert.equal(fresh.scans[0].locationCode, code)
      assert.equal(fresh.evidenceInvalid, false)
    })
  }

  test('同秒内两轮送审和驳回也能区分新旧页面，旧核实不可覆盖新轮次', async f => {
    const c = await prepare(f, 2)
    const detail = () => init.getInitBatchById(c.id, [c.wh])
    const round = async () => {
      await c.request()
      await conn.query("UPDATE stock_init_batches SET approval_requested_at='2026-01-01 10:00:00' WHERE id=?", [c.id])
      const sent = await detail()
      const reject = await init.rejectInitBatch(c.id, { reason: '需要现场重核' }, operator, await c.review())
      assert.equal(reject.status, 2)
      return { sent, rejected: await detail() }
    }
    const first = await round()
    const second = await round()
    assert.deepEqual(first.sent.approvalRequestedAt, second.sent.approvalRequestedAt)
    await assert.rejects(c.verify(first.rejected.items[0].formalVersion, true), { code: 'FORMAL_SCANS_CHANGED' })
    await c.unchanged()
    assert.notEqual(first.sent.reviewVersion, second.sent.reviewVersion)
    assert.notEqual(first.rejected.reviewVersion, second.rejected.reviewVersion)
    assert.notEqual(second.sent.reviewVersion, second.rejected.reviewVersion)
    assert.match(second.rejected.reviewVersion, /^[a-f0-9]{64}$/)
    const [[row]] = await conn.query('SELECT approval_round FROM stock_init_batches WHERE id=?', [c.id])
    assert.equal(row.approval_round, 2)
    await c.verify(second.rejected.items[0].formalVersion, true)
  })

  test('审批依据版本由本批明细与逐箱核实决定，列表与详情一致，后续独立上架不影响审批', async f => {
    const c = await prepare(f, 5)
    const get = async () => {
      const detail = await init.getInitBatchById(c.id, [c.wh])
      assert.match(detail.reviewVersion, /^[a-f0-9]{64}$/)
      for (const list of [init.listErpInitBatches, init.listPendingInitBatches]) {
        const same = (await list([c.wh])).find(b => b.id === c.id)
        assert.equal(detail.reviewVersion, same.reviewVersion)
      }
      return detail
    }
    const before = await get()
    await seedOpening(conn, { productId: f.productId, wh: c.wh, ref: unique('SIDE'), active: 1, pending: 0 })
    const current = await get()
    assert.notEqual(before.items[0].formalVersion, current.items[0].formalVersion)
    assert.equal(before.reviewVersion, current.reviewVersion)
    for (const statement of [
      'UPDATE stock_init_items SET target_qty=target_qty+0.01 WHERE batch_id=?',
      'UPDATE stock_init_items SET verified_qty=verified_qty+0.01 WHERE batch_id=?',
      'UPDATE stock_init_scans SET qty=qty+0.01 WHERE batch_id=?',
      'UPDATE stock_init_scans SET location_code=NULL WHERE batch_id=?',
      'UPDATE stock_init_scans SET label_confirmed_at=NULL WHERE batch_id=?',
      'UPDATE stock_init_items SET verified_snapshot_json=NULL WHERE batch_id=?',
    ]) {
      const old = await get()
      await conn.query(statement, [c.id])
      assert.notEqual(old.reviewVersion, (await get()).reviewVersion, statement)
    }
  })

  require('./stockInitReview').registerInitReviewChecks(test, { init, conn, operator, prepare })

  test('期初清单和单批详情合查仓库，未删停用仓可收尾，异仓不展开明细', async f => {
    const wh = warehouse()
    const [deleted] = await conn.query('INSERT INTO inventory_warehouses(code,name,deleted_at) VALUES (?,?,NOW())', [unique('OLD'), '已删除'])
    const current = await seedOpening(conn, { productId: f.productId, wh, ref: unique('CUR'), active: 1, pending: 0 })
    const previous = await seedOpening(conn, { productId: f.productId, wh: deleted.insertId, ref: unique('END'), active: 1, pending: 0 })
    await conn.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [wh])
    await conn.query("UPDATE stock_init_batches SET warehouse_name='原始名' WHERE id IN (?)", [[current.id, previous.id]])
    const scope = [wh, deleted.insertId]
    const original = conn.query
    const costs = []
    let reads = 0
    conn.query = async function (sql, ...args) {
      if (/^\s*SELECT/i.test(sql)) reads++
      return original.call(this, sql, ...args)
    }
    const record = () => { costs.push(reads); reads = 0 }
    try {
      for (const list of [init.listPendingInitBatches, init.listErpInitBatches]) {
        const rows = await list(scope)
        record()
        assert.equal(rows.find(b => b.id === current.id).warehouseDeleted, false)
        assert.equal(rows.find(b => b.id === previous.id).warehouseDeleted, true)
        assert.deepEqual((await list([wh])).map(b => b.id), [current.id])
        record()
        assert.deepEqual(await list([]), [])
        record()
      }
      const detail = await init.getInitBatchById(previous.id, scope)
      record()
      assert.equal(detail.warehouseDeleted, true)
      assert.equal(detail.warehouseName, '原始名')
      assert.equal(detail.items[0].scans.length, 1)
      await assert.rejects(init.getInitBatchById(previous.id, [wh]), { code: 'WAREHOUSE_SCOPE_DENIED' })
      record()
      assert.deepEqual(costs, [4, 4, 0, 4, 4, 0, 4, 1])
    } finally { conn.query = original }
  })

  test('期初不能接受应核清单以外的实盘箱，拒绝后状态与回执不变', async f => {
    const c = await prepare(f, 2)
    const [wh] = await conn.query('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [unique('OTHER'), '其他仓'])
    const other = await seedOpening(conn, { productId: f.productId, wh: wh.insertId, ref: unique('OUT'), active: 1, pending: 0 })
    await assert.rejects(init.verifyInitItem(c.id, c.old.id, {
      expectedFormalVersion: c.old.formalVersion,
      existingScans: [c.box, other.boxes[0]].map(box => ({ containerId: box.id, qty: 0, reverified: true })),
    }, operator, c.options), error => error.statusCode === 400 && !error.message.includes(other.boxes[0].barcode))
    await c.unchanged()
  })

  for (const [title, status, kind] of [
    ['空原箱记录', 5, 'row'], ['历史快照缺失', 6, 'none'], ['逐箱与实盘量不符', 5, 'total'],
    ['快照漏箱', 6, 'lost'], ['原箱数量格式不合法', 2, 'qty'],
  ]) {
    test('期初' + title + '仍可查看和退回，仅重新采集后可落账', async f => {
      const c = await prepare(f, status)
      if (kind === 'total') {
        await conn.query('UPDATE stock_init_scans SET qty=0.01 WHERE item_id=?', [c.old.id])
      } else {
        const raw = kind === 'none' ? null : kind === 'lost' ? '[]' : kind === 'row' ? '[null]'
          : JSON.stringify([{ ...c.old.verifiedSnapshot[0], remainingQty: '0.011' }])
        await conn.query('UPDATE stock_init_items SET verified_snapshot_json=? WHERE id=?', [raw, c.old.id])
      }
      const action = status === 5 ? c.approve : status === 6 ? c.complete : c.request
      await assert.rejects(action(), {
        code: kind === 'none' ? 'STOCK_INIT_REVERIFY_REQUIRED' : kind === 'lost' ? 'STOCK_INIT_SNAPSHOT_CHANGED' : 'STOCK_INIT_EVIDENCE_MISMATCH',
      })
      await c.unchanged()
      for (const batch of [await init.getInitBatchById(c.id, [c.wh]),
        (await init.listPendingInitBatches([c.wh])).find(b => b.id === c.id),
        (await init.listErpInitBatches([c.wh])).find(b => b.id === c.id)]) {
        const line = batch.items[0]
        assert.equal(line.evidenceInvalid, true)
        assert.equal(line.bookContainers.length, 1)
        assert.equal(line.scans[0].barcode, c.box.barcode)
        assert.deepEqual(line.verifiedSnapshot, [])
        assert.deepEqual(line.changedBoxes, [])
        assert.deepEqual(line.driftedBoxes, [])
        assert.notEqual(line.formalVersion, c.old.formalVersion)
      }
      await c.unchanged()
      if (status !== 2) {
        const reset = status === 5 ? init.rejectInitBatch : init.revokeInitBatchApproval
        assert.equal((await reset(c.id, { reason: '需要现场重核' }, operator, await c.review())).status, 2)
        assert.equal((await c.item()).status, 1)
      }
      const reopened = await c.item()
      assert.equal(reopened.evidenceInvalid, true)
      assert.equal(reopened.scans[0].barcode, c.box.barcode)
      await assert.rejects(c.verify(reopened.formalVersion, false), { code: 'STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED' })
      assert.equal((await f.stock()).quantity, 0.01)
      await c.verify(reopened.formalVersion, true)
      const fresh = await c.item()
      assert.equal(fresh.evidenceInvalid, false)
      assert.equal(fresh.verifiedSnapshot[0].barcode, c.box.barcode)
      await c.request()
      await c.approve()
      await c.complete()
      assert.equal((await f.stock()).quantity, 0)
      const history = await c.item()
      assert.deepEqual(history.bookContainers, [])
      assert.deepEqual(history.driftedBoxes, [])
      assert.equal(history.changedBoxes.length, 1)
    })
  }

  for (const status of [3, 4]) {
    test('期初终态不对照当前箱或误报已拆箱，状态 ' + status, async f => {
      const c = await prepare(f, status)
      assert.deepEqual(c.old.driftedBoxes, [])
      assert.deepEqual(c.old.bookContainers, [])
      assert.equal(c.old.changedBoxes[0].beforeQty, 0.01)
      const actual = (await init.listErpInitBatches([c.wh], { status })).find(b => b.id === c.id)
      assert.deepEqual(actual.items[0].driftedBoxes, [])
      assert.deepEqual(actual.items[0].bookContainers, [])
    })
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
        const result = await reset(c.id, { reason: '原箱更换条码' }, operator, await c.review())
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
