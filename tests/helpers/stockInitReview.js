'use strict'

const assert = require('node:assert/strict')

// 模拟先读再提交。新请求不能在写入前悄悄换成另外一轮的版本。
async function reviewBody(http, token, id, headers = {}) {
  const r = await http.get('/api/import/stock-batches/' + id, { token, headers })
  assert.equal(r.status, 200)
  assert.match(r.data.data.reviewVersion, /^[a-f0-9]{64}$/)
  return { expectedReviewVersion: r.data.data.reviewVersion }
}

function registerInitReviewChecks(test, { init, conn, operator, prepare }) {
  const read = c => init.getInitBatchById(c.id, [c.wh])
  const send = (c, fn, version) => fn(c, { ...c.options, expectedReviewVersion: version })
  for (const [action, status, fn] of [
    ['送审', 2, (c, opt) => init.requestInitBatchApproval(c.id, operator, opt)],
    ['批准', 5, (c, opt) => init.approveInitBatch(c.id, operator, opt)],
    ['驳回', 5, (c, opt) => init.rejectInitBatch(c.id, { reason: '重新称重' }, operator, opt)],
    ['撤回', 6, (c, opt) => init.revokeInitBatchApproval(c.id, {}, operator, opt)],
    ['取消', 2, (c, opt) => init.cancelInitBatch(c.id, [c.wh], opt)],
    ['落账', 6, (c, opt) => init.completeInitBatch(c.id, operator, opt)],
  ]) {
    test('期初' + action + '按锁内原件核对，禁止沿用旧页面或漏传版本', async f => {
      const c = await prepare(f, status)
      const prior = await read(c)
      await conn.query('UPDATE stock_init_items SET target_qty=target_qty+0.01 WHERE batch_id=?', [c.id])
      // 不改变逐箱合计，旧记录和新记录都能通过完整性校验，唯独审批依据已变。
      const latest = await read(c)
      assert.notEqual(prior.reviewVersion, latest.reviewVersion)
      await assert.rejects(send(c, fn, prior.reviewVersion), { code: 'STOCK_INIT_REVIEW_CHANGED', statusCode: 409 })
      for (const invalid of [undefined, '', null, [latest.reviewVersion], ' ' + latest.reviewVersion]) {
        await assert.rejects(send(c, fn, invalid), { code: 'STOCK_INIT_REVIEW_REQUIRED', statusCode: 409 })
      }
      await c.unchanged()
      assert.equal((await read(c)).reviewVersion, latest.reviewVersion)
      await send(c, fn, latest.reviewVersion)
      assert.notEqual((await read(c)).status, status)
    })
  }

  test('期初重新送审和批准后，上一轮不能批准、撤回或落账，同键重放只认原版本', async f => {
    const c = await prepare(f, 2)
    const opts = v => ({ ...c.options, expectedReviewVersion: v })
    const current = async () => opts((await read(c)).reviewVersion)
    const cycle = async () => {
      await init.requestInitBatchApproval(c.id, operator, await current())
      await conn.query("UPDATE stock_init_batches SET approval_requested_at='2026-01-01 10:03:00' WHERE id=?", [c.id])
      return current()
    }
    const sent1 = await cycle()
    await init.approveInitBatch(c.id, operator, sent1)
    const approved1 = await current()
    await init.revokeInitBatchApproval(c.id, {}, operator, approved1)
    await c.unchanged()
    const sent2 = await cycle()
    const changed = { code: 'STOCK_INIT_REVIEW_CHANGED' }
    await assert.rejects(init.approveInitBatch(c.id, operator, sent1), changed)
    await init.approveInitBatch(c.id, operator, sent2)
    await assert.rejects(init.revokeInitBatchApproval(c.id, {}, operator, approved1), changed)
    await assert.rejects(init.completeInitBatch(c.id, operator, approved1), changed)
    assert.equal((await f.stock()).quantity, 0.01)
    const approved2 = await current()
    const complete = opt => init.completeInitBatch(c.id, operator, opt)
    const done = await complete(approved2)
    assert.deepEqual(await complete(approved2), done)
    for (const changed of [approved1, c.options]) {
      await assert.rejects(complete(changed), { code: 'REQUEST_BODY_CONFLICT' })
    }
    assert.equal((await f.stock()).quantity, 0)
    const [logs] = await conn.query("SELECT type,quantity,before_qty,after_qty FROM inventory_logs WHERE ref_type='import' AND ref_id=? AND product_id=?", [c.id, f.productId])
    assert.deepEqual(logs.map(r => [+r.type, +r.quantity, +r.before_qty, +r.after_qty]), [[2, 0.01, 0.01, 0]])
    const [legacy] = await conn.query('UPDATE operation_requests SET request_fingerprint=NULL WHERE request_key=?', [c.options.requestKey])
    assert.equal(legacy.affectedRows, 1)
    assert.deepEqual(await complete(c.options), done)
    await assert.rejects(complete(approved2), { code: 'REQUEST_BODY_CONFLICT' })
    assert.equal((await f.stock()).quantity, 0)
  })
}

module.exports = { registerInitReviewChecks, reviewBody }
