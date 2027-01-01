'use strict'

const assert = require('node:assert/strict')

module.exports = async function outboundParams({ http, token, local, warehouse, productId }) {
  const get = (path, headers = local) => http.get('/api/' + path, { token, headers })
  const cases = []
  const check = async (path, query) => {
    const result = await get(path + '?' + query)
    // 仅记录本例名称和响应码，不记录业务数据。
    if (result.status !== 400) cases.push([path, query.split('=')[0], result.status])
  }
  const orders = 'stock-outbound-orders'
  const disposal = 'disposals'
  const suggestions = disposal + '/suggestions'
  for (const path of [orders, disposal, suggestions]) {
    for (const query of ['warehouseId=x', 'warehouseId=0', 'warehouseId=1&warehouseId=2',
      'warehouseId%5B%5D=1', 'keyword=one&keyword=two', 'keyword%5B0%5D=a', 'page%5B%5D=2']) {
      await check(path, query)
    }
    const current = await get(path + '?warehouseId=' + warehouse.id + '&page=1&pageSize=7')
    assert.equal(current.status, 200)
    assert.ok(current.data.data.list.every(row => row.warehouseId === warehouse.id))
  }
  for (const path of [orders, disposal]) {
    for (const query of ['status=foo', 'status=1&status=2', 'status%5B0%5D=1', 'status=7', 'status=1.1']) await check(path, query)
  }
  for (const query of ['staleDays=-1', 'staleDays=0', 'staleDays=2.5', 'staleDays%5B%5D=90', 'staleDays=1&staleDays=90']) {
    await check(suggestions, query)
  }
  for (const query of ['startDate=2026-02-29', 'endDate=2026-10-99', 'startDate=2026-09-02&endDate=2026-09-01',
    'startDate%5B0%5D=2026-09-01', 'endDate=2026-10-01&endDate=2026-11-01']) await check(disposal, query)
  for (const path of [orders + '/pending', disposal + '/pending-pda']) {
    for (const query of ['page=x', 'pageSize=10&pageSize=50', 'page%5B0%5D=9', 'pageSize%5B%5D=2']) await check(path, query)
    const result = await get(path + '?page=1&pageSize=201')
    assert.equal(result.status, 200)
    assert.equal(result.data.data.pageSize, 200)
  }
  for (const name of ['warehouseId', 'productId', 'handlingType', 'pageSize', 'page']) {
    await check(disposal + '/handling-sources', name + '%5B%5D=1')
  }
  const body = { warehouseId: warehouse.id, warehouseName: warehouse.name, items: [{ productId, quantity: 1, disposeType: 3 }] }
  const created = await http.post('/api/disposals', { token, json: body })
  assert.equal(created.status, 200)
  const id = created.data.data.id
  for (const alias of [id + '.0', id + 'e0', '0' + id, '9007199254740992']) {
    const result = await get(disposal + '/' + alias)
    if (result.status !== 400) cases.push([disposal, 'id', result.status])
  }
  const cancelled = await http.post('/api/disposals/' + id + '.0/cancel', { token, json: {} })
  const draft = await get(disposal + '/' + id)
  if (cancelled.status !== 400 || draft.data.data.status !== 1) {
    cases.push([disposal, 'cancel', cancelled.status, draft.data.data.status])
  }
  assert.deepEqual(cases, [], '不接受含糊的筛选或单据编号')
  assert.equal((await http.post('/api/disposals/' + id + '/cancel', { token, json: {} })).status, 200)
}
