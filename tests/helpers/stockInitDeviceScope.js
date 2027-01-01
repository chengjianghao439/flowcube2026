'use strict'

const assert = require('node:assert/strict')
const ExcelJS = require('../../backend/node_modules/exceljs')

// 两台合成设备登录同一有多仓权限的测试账号。原导入已成功，尚未开始现场核实。
async function stockInitDeviceScope(ctx, { token, runKey, batchId, file, other, otherWarehouseId }) {
  const { http, pool, adminPdaHeaders, warehouse } = ctx
  const list = '/api/import/stock-batches'
  const statusUrl = '/api/import/stock/status'
  const template = '/api/import/stock/template'
  const key = { 'X-Request-Key': runKey }
  const post = headers => {
    const formData = new FormData()
    formData.append('file', new Blob([file], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'init.xlsx')
    return http.post('/api/import/stock', { token, headers, formData })
  }
  const get = (url, headers, expectBinary = false) => http.get(url, { token, headers, expectBinary })
  const before = async () => {
    const [[counts]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM stock_init_batches) AS batches, (SELECT COUNT(*) FROM stock_init_items) AS items,
              (SELECT COUNT(*) FROM stock_init_scans) AS scans, (SELECT COUNT(*) FROM inventory_containers) AS boxes,
              (SELECT COUNT(*) FROM inventory_logs) AS moves`)
    return counts
  }
  const state = await before()
  const visible = async headers => {
    const r = await get(list + '?status=1', headers)
    assert.equal(r.status, 200)
    assert.ok(r.data.data.some(row => row.id === batchId))
  }
  await visible({})
  await visible(adminPdaHeaders())
  const hidden = await get(list, other())
  const secondDetail = await get(list + '/' + batchId, other())
  const progress = await get(statusUrl, adminPdaHeaders(key))
  assert.equal(progress.status, 200)
  assert.equal(progress.data.data.success, 1)
  const blocked = await get(statusUrl, other(key))
  const wrongReplay = await post(other(key))
  const sameReplay = await post(adminPdaHeaders(key))
  assert.equal(sameReplay.status, 200)
  assert.equal(sameReplay.data.data.success, 1)
  assert.equal(sameReplay.data.data.batchId, progress.data.data.batchId)
  const sheet = await get(template, other(), true)
  assert.equal(sheet.status, 200)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(sheet.data)
  const templateIds = name => workbook.getWorksheet(name).getColumn(name === '仓库参考' ? 1 : 2).values.slice(2).map(Number)
  const form = templateIds('库存初始化')
  const [[{ products }]] = await pool.query('SELECT LEAST(COUNT(*),100) AS products FROM product_items WHERE deleted_at IS NULL')
  assert.ok(Number(products) > 0)
  for (const status of [2, 3, 4, 5, 6]) {
    const response = await get(list + '?status=' + status, adminPdaHeaders())
    assert.equal(response.status, 200)
    assert.ok(response.data.data.every(row => row.status === status))
  }
  const invalid = []
  for (const filter of ['status=1&status=2', 'status[]=1', 'status=bad', 'status=7', 'status=0', 'status=1.0', 'status=']) {
    const response = await get(list + '?' + filter, {})
    invalid.push(response.status)
  }
  const missing = { ...key, 'X-Client': 'pda' }
  const noSession = await Promise.all([get(list, missing), get(template, missing), get(statusUrl, missing), post(missing)])
  assert.deepEqual({
    list: hidden.status, otherVisible: hidden.data.data?.some(row => row.id === batchId), detail: secondDetail.status,
    progress: blocked.status, retry: wrongReplay.status, invalid, noSession: noSession.map(r => r.status),
    reference: templateIds('仓库参考'), form,
  }, {
    list: 200, otherVisible: false, detail: 403, progress: 403, retry: 403,
    invalid: Array(7).fill(400), noSession: Array(4).fill(403), reference: [otherWarehouseId], form: Array(Number(products)).fill(otherWarehouseId),
  })

  const wrongNew = await post(other({ 'X-Request-Key': runKey + '-fresh' }))
  assert.equal(wrongNew.status, 200)
  assert.equal(wrongNew.data.data.success, 0)
  assert.match(wrongNew.data.data.errors[0], /无权限操作仓库/)
  const params = [progress.data.data.batchId]
  try {
    for (const invalidScope of [{}, [null], [], [otherWarehouseId]]) {
      await pool.query('UPDATE inventory_stock_import_runs SET warehouse_ids=? WHERE batch_id=?', [JSON.stringify(invalidScope), ...params])
      const inconsistent = await get(statusUrl, other(key))
      assert.equal(inconsistent.status, 409)
      assert.equal(inconsistent.data.code, 'STOCK_IMPORT_SCOPE_INVALID')
      assert.equal((await post(other(key))).status, 409)
    }
  } finally {
    await pool.query('UPDATE inventory_stock_import_runs SET warehouse_ids=? WHERE batch_id=?', [JSON.stringify([warehouse.id]), ...params])
  }
  // 迁移 300 前已成功的旧行缺少 warehouse_id，仍需严格按批次范围验证。
  const [cleared] = await pool.query('UPDATE inventory_stock_import_rows SET warehouse_id=NULL WHERE batch_id=? AND applied=1', params)
  assert.equal(cleared.affectedRows, 1)
  try {
    assert.equal((await get(statusUrl, adminPdaHeaders(key))).data.data.success, 1)
    assert.equal((await get(statusUrl, other(key))).status, 403)
  } finally {
    await pool.query('UPDATE inventory_stock_import_rows SET warehouse_id=? WHERE batch_id=? AND applied=1', [warehouse.id, ...params])
  }
  assert.equal((await get(statusUrl, key)).data.data.success, 1)
  assert.deepEqual(await before(), state)
}

module.exports = { stockInitDeviceScope }
