'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')

module.exports = async function stockcheckCreateReplay(t, ctx, q) {
  const { http, suffix, wh, uid, receipt } = ctx
  const { stableStringify } = require('../../backend/src/utils/operationRequest')
  const submit = (key, body) => http('check-' + key, 'POST', '/api/stockcheck', body, undefined, key)
  const base = { warehouseId: wh[0], warehouseName: suffix + '仓0' }
  const digest = remark => createHash('sha256').update(stableStringify({
    warehouseId: wh[0], checkType: 1, scopeType: null, scopeValue: null, productIds: null, locationIds: null,
    status: 1, sourceType: 'manual', remark,
  })).digest('hex')
  const count = async (remarks) => Number((await q('SELECT COUNT(*) AS n FROM inventory_checks WHERE warehouse_id=? AND remark IN (?)', [wh[0], remarks]))[0][0].n)

  await t.test('只有新版服务核对可见仓与完整内容后，才可把无记录识别为可重试', async () => {
    const probe = (id, hash = digest(null)) => receipt('check-empty', 'stockcheck.create&warehouseId=' + id + '&requestFingerprint=' + hash)
    const missing = await probe(wh[0])
    assert.equal(missing.status, 200)
    assert.equal(missing.response.data.status, 'not_found')
    assert.equal(missing.response.data.stockcheckCreateVersion, 2)
    assert.equal((await receipt('check-empty', 'stockcheck.create')).response.data.stockcheckCreateVersion, undefined)
    assert.equal((await probe(wh[2])).status, 403)
    assert.equal((await probe(wh[0], 'malformed')).status, 400)
    assert.equal((await probe(wh[0] + 'a')).status, 400)
  })

  await t.test('历史动作命中两笔时不能把歧义当作没有记录', async () => {
    const key = 'check-ambiguous'
    const variants = ['1111111111111111', '2222222222222222']
    for (const part of variants) await q('INSERT INTO operation_requests (request_key,action,user_id,status) VALUES (?,?,?,0)',
      [suffix + key, 'stockcheck.create.' + part, uid])
    const ambiguous = await receipt(key, 'stockcheck.create&warehouseId=' + wh[0] + '&requestFingerprint=' + digest(null))
    assert.equal(ambiguous.status, 409)
    assert.equal(ambiguous.response.code, 'STOCKCHECK_CREATE_RECEIPT_INVALID')
    assert.equal(ambiguous.response.data?.stockcheckCreateVersion, undefined)
  })

  await t.test('并发不同内容只允许一单落库，拒绝方拿不到另一张单，原请求仍能核对', async () => {
    const key = 'check-conflict'
    const remarks = [suffix + '-first', suffix + '-second']
    const pair = await Promise.all(remarks.map(remark => submit(key, { ...base, remark })))
    assert.equal(await count(remarks), 1)
    assert.deepEqual(pair.map(r => r.status).sort(), [201, 409])
    const winner = pair.findIndex(r => r.status === 201)
    const rejected = pair[1 - winner].response
    assert.equal(rejected.code, 'REQUEST_BODY_CONFLICT')
    assert.equal(rejected.data?.id, undefined)
    const original = pair[winner].response.data
    const fingerprint = digest(remarks[winner])
    assert.equal(original.requestFingerprint, fingerprint)
    assert.equal(original.warehouseId, wh[0])
    const verify = (warehouseId, hash) => receipt(key, 'stockcheck.create&warehouseId=' + warehouseId + '&requestFingerprint=' + hash)
    const checked = await verify(wh[0], fingerprint)
    assert.equal(checked.status, 200)
    assert.deepEqual(checked.response.data.data, original)
    assert.equal(checked.response.data.stockcheckCreateVersion, 2)
    assert.equal((await verify(wh[0], digest(remarks[1 - winner]))).status, 409)
    assert.equal((await verify(wh[1], fingerprint)).status, 409)
    const retry = await submit(key, { ...base, remark: remarks[winner] })
    assert.equal(retry.status, 201)
    assert.deepEqual(retry.response.data, original)
    assert.equal(await count(remarks), 1)
  })

  await t.test('旧版载荷指纹原样回放，异内容不得追加，旧版裸动作也不能重复建单', async () => {
    const key = 'check-history'
    const remark = suffix + '-history'
    const first = await submit(key, { ...base, remark })
    assert.equal(first.status, 201)
    const { id, checkNo, status } = first.response.data
    const legacy = { id, checkNo, status }
    const actions = ['stockcheck.create.' + digest(remark).slice(0, 16), 'stockcheck.create']
    for (const action of actions) {
      await q('UPDATE operation_requests SET action=?, response_json=? WHERE request_key=? AND user_id=?',
        [action, JSON.stringify(legacy), suffix + key, uid])
      const retry = await submit(key, { ...base, remark })
      assert.equal(retry.status, 201)
      assert.deepEqual(retry.response.data, legacy)
      assert.equal((await receipt(key, 'stockcheck.create')).response.data.resourceId, id)
      assert.equal((await submit(key, { ...base, remark: remark + '-changed' })).status, 409)
    }
    assert.equal(await count([remark, remark + '-changed']), 1)
  })

  await t.test('无指纹的历史库位盘点也须核对原库位，不能把同仓任意库位当作原单', async () => {
    const key = 'check-location-history'
    const input = { ...base, checkType: 2, scopeType: 'location', locationIds: [ctx.loc[0]], remark: suffix + '-location' }
    const first = await submit(key, input)
    assert.equal(first.status, 201)
    const { id, checkNo, status } = first.response.data
    await q("UPDATE operation_requests SET action='stockcheck.create', response_json=? WHERE request_key=? AND user_id=?",
      [JSON.stringify({ id, checkNo, status }), suffix + key, uid])
    const retry = await submit(key, input)
    assert.equal(retry.status, 201)
    assert.equal(retry.response.data.id, id)
    const changed = await submit(key, { ...input, locationIds: [ctx.loc[0], ctx.loc[1]] })
    assert.equal(changed.status, 409)
    assert.equal(changed.response.code, 'REQUEST_BODY_CONFLICT')
  })

  await t.test('回执的原始经办人必须与实际建单人相同', async () => {
    const key = 'check-operator'
    const body = { ...base, remark: suffix + '-operator' }
    const first = await submit(key, body)
    assert.equal(first.status, 201)
    const { id } = first.response.data
    try {
      await q('UPDATE inventory_checks SET operator_id=operator_id+1 WHERE id=?', [id])
      for (const op of [await submit(key, body), await receipt(key, 'stockcheck.create')]) {
        assert.equal(op.status, 409)
        assert.equal(op.response.code, 'STOCKCHECK_CREATE_RECEIPT_INVALID')
      }
    } finally { await q('UPDATE inventory_checks SET operator_id=? WHERE id=?', [uid, id]) }
  })

  await t.test('已保存回执与原单单号不一致时，重试和查询均保留现场', async () => {
    const key = 'check-receipt'
    const remark = suffix + '-corrupt'
    const input = { ...base, remark }
    const first = await submit(key, input)
    assert.equal(first.status, 201)
    const saved = first.response.data
    const replace = data => q('UPDATE operation_requests SET response_json=? WHERE request_key=? AND user_id=?', [JSON.stringify(data), suffix + key, uid])
    try {
      await replace({ ...saved, checkNo: saved.checkNo + '-wrong' })
      for (const result of [await submit(key, input), await receipt(key, 'stockcheck.create')]) {
        assert.equal(result.status, 409)
        assert.equal(result.response.code, 'STOCKCHECK_CREATE_RECEIPT_INVALID')
        assert.equal(result.response.data?.id, undefined)
      }
      assert.equal(await count([remark]), 1)
    } finally {
      await replace(saved)
    }
  })
}
