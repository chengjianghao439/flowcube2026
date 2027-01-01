'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')

module.exports = async function disposalWarehouseScope({
  pool, http, token, warehouse, productId, local, remote,
}) {
  const path = '/api/disposals'
  const warehouseId = Number(warehouse.id)
  const body = {
    warehouseId, warehouseName: warehouse.name, items: [{ productId, quantity: 1, disposeType: 3 }],
  }
  const missing = { 'X-Client': 'pda' }
  const get = (suffix, headers) => http.get(path + suffix, { token, headers })
  const post = (suffix, headers, json = {}) => http.post(path + suffix, { token, headers, json })
  const deny = (res, code = 'WAREHOUSE_SCOPE_DENIED') => {
    assert.equal(res.status, 403)
    assert.equal(res.data.code, code)
  }
  const ok = res => {
    assert.equal(res.status, 200, res.data.code)
    assert.equal(res.data.success, true)
    return res.data.data
  }
  const { id, disposalNo } = ok(await post('', {}, body))
  const detail = () => get('/' + id, local).then(ok)
  const draft = await detail()
  assert.equal(Number(draft.status), 1)
  deny(await get('/' + id, remote))
  const list = '?keyword=' + encodeURIComponent(disposalNo) + '&warehouseId=' + warehouseId
  assert.deepEqual(ok(await get(list, local)).list.map(row => row.id), [id])
  for (const suffix of [list, '/suggestions?warehouseId=' + warehouseId]) {
    const data = ok(await get(suffix, remote))
    assert.deepEqual(data.list, [])
    assert.equal(Number(data.pagination.total), 0)
    deny(await get(suffix, missing), 'PDA_SESSION_REQUIRED')
  }
  deny(await post('', remote, body))
  deny(await http.put(path + '/' + id, { token, headers: remote, json: { ...body, remark: '跨仓改动' } }))
  deny(await post('/' + id + '/submit', remote))
  deny(await post('/' + id + '/cancel', remote))
  assert.deepEqual(await detail(), draft)
  ok(await post('/' + id + '/submit', local))
  const submitted = await detail()
  assert.equal(Number(submitted.status), 2)
  deny(await post('/' + id + '/approve', remote))
  deny(await post('/' + id + '/reject', remote, { reason: '跨仓驳回' }))
  assert.deepEqual(await detail(), submitted)
  ok(await post('/' + id + '/approve', local))
  assert.equal(Number((await detail()).status), 3)
  const pending = rows => rows.some(row => Number(row.id) === Number(id))
  assert.ok(pending(ok(await get('/pending-pda', local)).list))
  assert.ok(!pending(ok(await get('/pending-pda', remote)).list))

  const [[product]] = await pool.query('SELECT unit FROM product_items WHERE id=?', [productId])
  const source = {
    intentUuid: randomUUID(), operationUuid: randomUUID(), productId, warehouseId, unit: product.unit,
    handlingType: 3, quantity: 1,
  }
  const requestKey = randomUUID()
  const withKey = headers => ({ ...headers, 'X-Request-Key': requestKey })
  const result = ok(await post('/handling-sources', withKey(local), source))
  deny(await post('/handling-sources', withKey(remote), source))
  deny(await get('/handling-sources/' + result.id, remote))
  deny(await get('/handling-sources?warehouseId=' + warehouseId, remote))
  const query = new URLSearchParams({ intentUuid: source.intentUuid, requestKey, action: 'disposal.handling.source.create' })
  const receipt = '/handling-operations/' + source.operationUuid + '?' + query
  ok(await get(receipt, local))
  deny(await get(receipt, remote))
  deny(await get(receipt, missing), 'PDA_SESSION_REQUIRED')
}
