'use strict'

const assert = require('node:assert/strict')

module.exports = async function outboundWarehouseScope({
  pool, http, token, randomRef, local, remote, warehouseId, productId,
}) {
  const path = '/api/stock-outbound-orders'
  const key = { 'X-Request-Key': randomRef('outbound-draft') }
  const body = { warehouseId, submit: false, items: [{ productId, quantity: 1, unitPrice: 3.1401, remark: '创建回执' }] }
  const create = (headers, request = key) => http.post(path, { token, headers: { ...headers, ...request }, json: body })
  const draft = await create({})
  assert.equal(draft.status, 201)
  const id = Number(draft.data.data.id)
  const current = async () => {
    const [[row]] = await pool.query('SELECT status,submitted_at FROM stock_outbound_orders WHERE id=?', [id])
    return row
  }
  const deny = (result, reason = 'WAREHOUSE_SCOPE_DENIED') => {
    assert.equal(result.status, 403)
    assert.equal(result.data.code, reason)
  }
  const missing = { 'X-Client': 'pda' }
  const post = (action, headers) => http.post(`${path}/${id}/${action}`, { token, headers, json: {} })
  const get = headers => http.get(`${path}/${id}`, { token, headers })
  assert.equal((await get(local)).status, 200)
  deny(await get(remote))
  const initial = await current()
  assert.equal(Number(initial.status), 1)
  deny(await create(remote))
  deny(await create(remote, { 'X-Request-Key': randomRef('outbound-other') }))
  deny(await create(missing), 'PDA_SESSION_REQUIRED')
  const replay = await create(local)
  assert.equal(replay.status, 201)
  assert.equal(Number(replay.data.data.id), id)
  assert.ok(draft.data.data.items[0].id > 0)
  assert.equal(draft.data.data.items[0].unitPrice, 3.1401)
  assert.deepEqual(replay.data.data, draft.data.data, '原键须带回原明细编号和完整创建结果')
  for (const action of ['cancel', 'submit']) {
    deny(await post(action, remote))
    deny(await post(action, missing), 'PDA_SESSION_REQUIRED')
    assert.deepEqual(await current(), initial)
  }
  assert.equal((await post('submit', local)).status, 200)
  const submitted = await current()
  assert.equal(Number(submitted.status), 2)
  deny(await post('cancel', remote))
  assert.deepEqual(await current(), submitted)
  assert.equal((await post('cancel', local)).status, 200)
  assert.equal(Number((await current()).status), 4)
  const original = await create(local)
  assert.equal(original.status, 201)
  assert.deepEqual(original.data.data, draft.data.data, '取消后重试仍返回首次草稿')
}
