'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const dbPath = path.resolve(__dirname, '../backend/src/config/db.js')
const servicePath = path.resolve(__dirname, '../backend/src/modules/returns/returns-purchase.service.js')
const routesPath = path.resolve(__dirname, '../backend/src/modules/returns/returns.routes.js')

test('returns.routes registers GET /purchase/source-orders before /purchase/:id with RETURN_ORDER_CREATE', () => {
  const src = fs.readFileSync(routesPath, 'utf8')
  const listIdx = src.indexOf("router.get('/purchase/source-orders'")
  const detailIdx = src.indexOf("router.get('/purchase/:id'")
  assert.ok(listIdx > 0, 'source-orders route should exist')
  assert.ok(detailIdx > listIdx, 'source-orders route must be declared before /purchase/:id')
  const line = src.slice(listIdx, src.indexOf('\n', listIdx))
  assert.match(line, /PERMISSIONS\.RETURN_ORDER_CREATE/)
  assert.doesNotMatch(line, /PERMISSIONS\.PURCHASE_ORDER_VIEW/)
})

test('listPurchaseSourceOrders enforces returnable-only SQL, warehouse scope, filters, and pageSize clamp', async () => {
  const queries = []
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params })
      if (sql.includes('SELECT COUNT(*) AS total')) {
        return [[{ total: 1 }]]
      }
      return [[{
        id: 12,
        order_no: 'PC202612220001',
        supplier_id: 5,
        supplier_name: '极速电子',
        warehouse_id: 2,
        warehouse_name: '二号华东仓',
        status: 3,
        total_amount: '1280.50',
        created_at: '2026-12-22 09:00:00',
        returnable_line_count: 2,
      }]]
    },
  }

  delete require.cache[servicePath]
  const origDb = require.cache[dbPath]
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool } }
  try {
    const svc = require(servicePath)
    const res = await svc.listPurchaseSourceOrders({
      page: 1,
      pageSize: 999,
      keyword: '极速',
      supplierId: 5,
      warehouseId: 2,
      productId: 8,
      unit: '个',
      scopeWarehouseIds: [2],
    })

    assert.equal(res.pagination.page, 1)
    assert.equal(res.pagination.pageSize, 200)
    assert.equal(res.pagination.total, 1)
    assert.equal(res.list.length, 1)
    assert.deepEqual(res.list[0], {
      id: 12,
      orderNo: 'PC202612220001',
      supplierId: 5,
      supplierName: '极速电子',
      warehouseId: 2,
      warehouseName: '二号华东仓',
      status: 3,
      statusName: '已完成',
      totalAmount: 1280.5,
      returnableLineCount: 2,
      createdAt: '2026-12-22 09:00:00',
    })

    assert.equal(queries.length, 2)
    for (const q of queries) {
      assert.match(q.sql, /ROUND\(recv\.received_qty - COALESCE\(ret\.returned_qty, 0\), 2\) > 0/)
      assert.match(q.sql, /po\.deleted_at IS NULL/)
      assert.match(q.sql, /po\.status <> 4/)
      assert.match(q.sql, /it\.status IN \(3, 4\)/)
      assert.match(q.sql, /pr\.status <> 4/)
      assert.match(q.sql, /po\.warehouse_id IN \(\?\)/)
      assert.match(q.sql, /poi\.product_id = \?/)
      assert.match(q.sql, /poi\.unit = \?/)
      assert.match(q.sql, /poi2\.article_number LIKE \?/)
    }
    assert.deepEqual(queries[0].params, [8, '个', [2], 5, 2, '%极速%', '%极速%', '%极速%', '%极速%', '%极速%'])
    assert.deepEqual(queries[1].params, [8, '个', [2], 5, 2, '%极速%', '%极速%', '%极速%', '%极速%', '%极速%', 200, 0])

    // Negative: empty warehouse scope must force 1=0 (never leak other warehouses)
    queries.length = 0
    await svc.listPurchaseSourceOrders({ scopeWarehouseIds: [] })
    assert.match(queries[0].sql, /\b1=0\b/)
  } finally {
    delete require.cache[servicePath]
    if (origDb) require.cache[dbPath] = origDb
    else delete require.cache[dbPath]
  }
})
