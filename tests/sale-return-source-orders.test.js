'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const dbPath = path.resolve(__dirname, '../backend/src/config/db.js')
const servicePath = path.resolve(__dirname, '../backend/src/modules/returns/returns-sale.service.js')
const routesPath = path.resolve(__dirname, '../backend/src/modules/returns/returns.routes.js')

test('returns.routes registers GET /sale/source-orders before /sale/:id with RETURN_ORDER_CREATE', () => {
  const src = fs.readFileSync(routesPath, 'utf8')
  const listIdx = src.indexOf("router.get('/sale/source-orders'")
  const detailIdx = src.indexOf("router.get('/sale/:id'")
  assert.ok(listIdx > 0, 'sale source-orders route should exist')
  assert.ok(detailIdx > listIdx, 'sale source-orders route must be declared before /sale/:id')
  const line = src.slice(listIdx, src.indexOf('\n', listIdx))
  assert.match(line, /PERMISSIONS\.RETURN_ORDER_CREATE/)
  assert.doesNotMatch(line, /PERMISSIONS\.SALE_ORDER_VIEW/)
})

test('listSaleSourceOrders enforces whole-order warehouse scope, ordinary+kit returnable SQL, filters, and pageSize clamp', async () => {
  const queries = []
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params })
      if (sql.includes('SELECT COUNT(*) AS total')) {
        return [[{ total: 1 }]]
      }
      return [[{
        id: 21,
        order_no: 'SO202612220001',
        customer_id: 9,
        customer_name: '星河商贸',
        warehouse_id: 2,
        warehouse_name: '二号华东仓',
        status: 4,
        commercial_model: null,
        total_amount: '2400.00',
        created_at: '2026-12-22 10:00:00',
        returnable_line_count: 3,
      }]]
    },
  }

  delete require.cache[servicePath]
  const origDb = require.cache[dbPath]
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool } }
  try {
    const svc = require(servicePath)
    const res = await svc.listSaleSourceOrders({
      page: 1,
      pageSize: 999,
      keyword: '星河',
      customerId: 9,
      warehouseId: 2,
      scopeWarehouseIds: [2],
    })

    assert.equal(res.pagination.page, 1)
    assert.equal(res.pagination.pageSize, 200)
    assert.equal(res.pagination.total, 1)
    assert.equal(res.list.length, 1)
    assert.deepEqual(res.list[0], {
      id: 21,
      orderNo: 'SO202612220001',
      customerId: 9,
      customerName: '星河商贸',
      warehouseId: 2,
      warehouseName: '二号华东仓',
      status: 4,
      statusName: '已出库',
      commercialModel: null,
      totalAmount: 2400,
      returnableLineCount: 3,
      createdAt: '2026-12-22 10:00:00',
    })

    assert.equal(queries.length, 2)
    for (const q of queries) {
      assert.match(q.sql, /ROUND\(ship\.shipped_qty - COALESCE\(ret\.returned_qty, 0\), 2\) > 0/)
      assert.match(q.sql, /ROUND\(m\.source_qty - COALESCE\(kret\.returned_qty, 0\), 2\) > 0/)
      assert.match(q.sql, /so\.deleted_at IS NULL/)
      assert.match(q.sql, /so\.status <> 5/)
      assert.match(q.sql, /so\.warehouse_id IN \(\?\)/)
      assert.match(q.sql, /NOT EXISTS \(SELECT 1 FROM sale_order_items soi_scope/)
      assert.match(q.sql, /soi2\.article_number LIKE \?/)
    }
    assert.deepEqual(queries[0].params, [[2], [2], 9, 2, 2, '%星河%', '%星河%', '%星河%', '%星河%', '%星河%'])
    assert.deepEqual(queries[1].params, [[2], [2], 9, 2, 2, '%星河%', '%星河%', '%星河%', '%星河%', '%星河%', 200, 0])

    // Negative: empty warehouse scope must force 1=0 (never leak other warehouses)
    queries.length = 0
    await svc.listSaleSourceOrders({ scopeWarehouseIds: [] })
    assert.match(queries[0].sql, /\b1=0\b/)
  } finally {
    delete require.cache[servicePath]
    if (origDb) require.cache[dbPath] = origDb
    else delete require.cache[dbPath]
  }
})
