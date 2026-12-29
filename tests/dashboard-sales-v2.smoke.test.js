'use strict'

// 仅在公共 helper 校验通过的独立测试库运行；不读取开发库配置。
const assert = require('node:assert/strict')
const {
  prepareSmokeContext,
  login,
  randomRef,
} = require('./helpers/smokeTestKit')

async function main() {
  const ctx = await prepareSmokeContext()
  const { pool, http, customer, warehouse, product, supplier } = ctx
  const ids = []
  const purchaseIds = []
  try {
    const { token } = await login(http, 'smoke_admin', 'SmokeAdmin123!')
    assert.ok(token, '隔离测试账号登录成功')
    const marker = randomRef('v2')
    const dashboard = require('../backend/src/modules/dashboard/dashboard.service')
    const before = await dashboard.getSummary()
    for (const status of [1, 6, 2]) {
      const response = await http.post('/api/sale', {
        token,
        json: {
          customerId: customer.id,
          customerName: customer.name,
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          remark: marker,
          items: [
            {
              productId: product.id,
              productCode: product.code,
              productName: product.name,
              unit: product.unit,
              quantity: 2,
              unitPrice: 10,
            },
          ],
        },
      })
      assert.ok(response.ok, JSON.stringify(response.data))
      ids.push(response.data.data.id)
      // 只读投影 fixture：不模拟/宣称库存业务动作已完成。
      await pool.query('UPDATE sale_orders SET status=? WHERE id=?', [
        status,
        ids.at(-1),
      ])
    }
    const sale = require('../backend/src/modules/sale/sale.service')
    const list = await sale.findAll({ remark: marker, status: 1, pageSize: 1 })
    assert.equal(list.list.length, 1)
    assert.equal(list.pagination.total, 1)
    assert.deepEqual(
      list.statusCounts,
      { 1: 1, 2: 1, 6: 1 },
      '计数不受分页和当前状态限制',
    )
    assert.equal(list.list[0].quantitySummary[0].ordered, 2)
    const none = await sale.findAll({ remark: marker, scopeWarehouseIds: [] })
    assert.equal(none.pagination.total, 0)
    assert.deepEqual(none.statusCounts, {}, '空仓库范围不泄露计数')
    const summary =
      await require('../backend/src/modules/dashboard/dashboard.service').getSummary()
    assert.equal(
      summary.pendingSaleOrders - before.pendingSaleOrders,
      3,
      '待处理包含部分占库，不包含执行中',
    )
    const noScope =
      await require('../backend/src/modules/dashboard/dashboard.service').getSummary(
        [],
      )
    assert.equal(noScope.pendingSaleOrders, 0)
    assert.equal(noScope.totalSkus, 0, '空仓库范围不计其他仓有库存商品')
    const { beijingYmdAddDays } = require('../backend/src/utils/backendTime')
    for (const [bucket, days] of [['overdue', -1], ['dueToday', 0], ['dueThisWeek', 7]]) {
      const expectedDate = beijingYmdAddDays(days)
      const response = await http.post('/api/purchase/', {
        token,
        json: {
          supplierId: supplier.id, supplierName: supplier.name,
          warehouseId: warehouse.id, warehouseName: warehouse.name, expectedDate,
          items: [{ productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, quantity: 1, unitPrice: 10 }],
        },
      })
      assert.ok(response.ok, JSON.stringify(response.data))
      const { id, orderNo } = response.data.data
      purchaseIds.push(id)
      const incoming = await dashboard.getIncomingPurchases([warehouse.id])
      assert.equal(incoming[bucket].find(order => order.orderNo === orderNo)?.expectedDate, expectedDate)
    }
    const {
      loadSalePresentation,
    } = require('../backend/src/modules/sale/sale.presentation')
    await pool.query(
      'UPDATE sale_order_items SET unit=?, quantity=0.3,reserved_qty=0.2,dispatched_qty=0.1,shipped_qty=0.1 WHERE order_id=?',
      ['米', ids[0]],
    )
    await pool.query(
      `INSERT INTO sale_order_items (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES (?,?,?,?,?,2,10,20)`,
      [ids[0], product.id, product.code, product.name, '件'],
    )
    const projection = (await loadSalePresentation(pool, [ids[0]])).get(
      Number(ids[0]),
    )
    assert.equal(projection.quantitySummary.length, 2, '不同单位不能相加')
    assert.equal(
      projection.quantitySummary.find((q) => q.unit === '米').reserved,
      0.2,
    )
    assert.deepEqual(await loadSalePresentation(pool, []), new Map())

    const {
      aging,
    } = require('../backend/src/modules/payments/payment-aging.service')
    const previousAging = await aging()
    // 优先待办采用真实待归还/授信标记；普通订单按创建时间稳定排序。
    await pool.query(
      'UPDATE sale_orders SET created_at=DATE_SUB(NOW(),INTERVAL 30 DAY) WHERE id=?',
      [ids[0]],
    )
    await pool.query('UPDATE sale_orders SET status=4 WHERE id=?', [ids[2]])
    const pending = await sale.findAll({ remark: marker, focus: 'pending' })
    assert.equal(pending.pagination.total, 2)
    assert.equal(pending.list[0].id, ids[0])
    assert.ok(pending.list.every((row) => row.status !== 4))
    await pool.query(
      `INSERT INTO sale_credit_overrides (override_no,sale_order_id,sale_order_no,customer_id,customer_name,credit_limit,this_amount,over_amount,applicant_id,applicant_name,status) VALUES (?,?,?,?,?,1,20,19,2,'测试',2)`,
      [marker, ids[1], String(ids[1]), customer.id, customer.name],
    )
    const approvalFirst = await sale.findAll({
      remark: marker,
      focus: 'pending',
    })
    assert.equal(
      approvalFirst.list[0].id,
      ids[1],
      '较新的待授信审批优先于普通旧订单',
    )
    assert.equal(approvalFirst.list[0].pendingCredit, true)

    await pool.query('UPDATE sale_customers SET credit_limit=1 WHERE id=?', [
      customer.id,
    ])
    const creditPage = await dashboard.getCreditWarning({
      page: 1,
      pageSize: 1,
    })
    assert.ok(creditPage.pagination.total >= 1)
    assert.equal(creditPage.list.length, 1)
    assert.ok(creditPage.list.every((row) => row.over))
    const emptyStock = await dashboard.getLowStock(10, [], {
      page: 1,
      pageSize: 10,
    })
    assert.equal(emptyStock.pagination.total, 0)
    assert.deepEqual(emptyStock.list, [])
    const {
      createContainer,
      syncStockFromContainers,
      SOURCE_TYPE,
      CONTAINER_STATUS,
    } = require('../backend/src/engine/containerEngine')
    for (let n = 0; n < 25; n++) {
      const unit = n === 23 ? 'QA-m' : n === 24 ? 'QA-M' : '件'
      const [productRow] = await pool.query(
        'INSERT INTO product_items (code,name,unit,allow_decimal_qty) VALUES (?,?,?,?)',
        [`${marker}-${n}`, '风险分页商品', unit, Number(n >= 23)],
      )
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        await createContainer(conn, {
          productId: productRow.insertId,
          warehouseId: warehouse.id,
          initialQty: n === 23 ? 0.1 : n === 24 ? 0.2 : 1,
          unit,
          sourceType: SOURCE_TYPE.TRANSFER,
          sourceRefId: productRow.insertId,
          sourceRefType: 'test_seed',
          sourceRefNo: marker,
          containerStatus: CONTAINER_STATUS.ACTIVE,
          locationId: ctx.location.id,
        })
        await syncStockFromContainers(conn, productRow.insertId, warehouse.id)
        await conn.commit()
      } catch (error) {
        await conn.rollback()
        throw error
      } finally {
        conn.release()
      }
    }
    await require('./helpers/inventory-snapshot').checkInventorySnapshot(ctx)
    const queries = []
    const { pool: servicePool } = require('../backend/src/config/db')
    const originalQuery = servicePool.query
    let visibleSummary
    try {
      servicePool.query = (sql, ...args) => {
        queries.push(sql)
        return originalQuery.call(servicePool, sql, ...args)
      }
      visibleSummary = await dashboard.getSummary([warehouse.id])
    } finally {
      servicePool.query = originalQuery
    }
    assert.equal(queries.length, 1, '库存、金额、采购与销售状态同一次查询，避免不同时间的结果拼接')
    assert.deepEqual(noScope.unitTotals, [])
    assert.equal(noScope.totalQty, 0)
    assert.equal(noScope.totalValue, 0)
    const unitQty = unit => visibleSummary.unitTotals.find(item => item.unit === unit)?.qty
    assert.equal(unitQty('QA-m'), 0.1)
    assert.equal(unitQty('QA-M'), 0.2)
    assert.ok(unitQty('件') >= 23)
    assert.ok(unitQty('米') >= 0.3)
    assert.equal(visibleSummary.unitTotals.length, new Set(visibleSummary.unitTotals.map(item => item.unit)).size)
    const [[reference]] = await pool.query(
      `SELECT COUNT(DISTINCT IF(i.quantity>0,i.product_id,NULL)) skus, SUM(i.quantity) qty,
       SUM(i.quantity * COALESCE(NULLIF(p.avg_cost,0),p.cost_price,0)) valuation
       FROM inventory_stock i LEFT JOIN product_items p ON i.product_id=p.id AND p.deleted_at IS NULL
       WHERE i.warehouse_id=?`, [warehouse.id])
    assert.equal(visibleSummary.totalSkus, Number(reference.skus))
    assert.equal(visibleSummary.totalQty, Number(reference.qty), '旧客户端字段不变')
    assert.equal(visibleSummary.totalValue, Number(reference.valuation), '先按不含税成本累加，不在单位分组处截分')
    const beforeRisk = await dashboard.getLowStock(10, [warehouse.id], { page: 1, pageSize: 20 })
    const { interleave } = require('./helpers/interleaved-read')
    // 查询先取完当前页，随后另一连接把一个商品从预警范围移走。
    const [[hiddenRisk]] = await pool.query('SELECT id FROM product_items WHERE code=?', [`${marker}-23`])
    assert.ok(hiddenRisk?.id && beforeRisk.list.some(item => item.id === hiddenRisk.id))
    try {
      const duringRisk = await interleave(/HAVING SUM\(ip.quantity\)<=\?/,
        () => dashboard.getLowStock(10, [warehouse.id], { page: 1, pageSize: 20 }),
        () => pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [hiddenRisk.id]))
      assert.deepEqual(duringRisk.list, beforeRisk.list)
      assert.equal(duringRisk.pagination.total, beforeRisk.pagination.total, '同页总数不能把途中移除的风险漏掉')
      const next = await dashboard.getLowStock(10, [warehouse.id], { page: 1, pageSize: 20 })
      assert.equal(next.pagination.total, beforeRisk.pagination.total - 1)
      assert.ok(!next.list.some(item => item.id === hiddenRisk.id))
    } finally {
      await pool.query('UPDATE product_items SET deleted_at=NULL WHERE id=?', [hiddenRisk.id])
    }
    const beyondRisk = await dashboard.getLowStock(10, [warehouse.id], { page: beforeRisk.pagination.total + 1, pageSize: 20 })
    assert.deepEqual(beyondRisk.list, [])
    assert.equal(beyondRisk.pagination.total, beforeRisk.pagination.total)
    const risk1 = await dashboard.getLowStock(10, [warehouse.id], {
      page: 1,
      pageSize: 10,
    })
    const risk2 = await dashboard.getLowStock(10, [warehouse.id], {
      page: 2,
      pageSize: 10,
    })
    assert.ok(risk1.pagination.total >= 23)
    assert.equal(risk2.list.length, 10)
    assert.ok(
      risk1.list.every(
        (a) =>
          !risk2.list.some(
            (b) => a.id === b.id && a.warehouseId === b.warehouseId,
          ),
      ),
    )
    assert.equal(
      (await dashboard.getLowStock(10, [warehouse.id])).length,
      20,
      '兼容旧接口上限',
    )
    // 所有日期均在 MySQL 北京时区计算，覆盖昨天、今天、第 1/7/8 天和未知日期。
    for (const [index, offset] of [-1, 0, 1, 7, 8, null].entries()) {
      await pool.query(
        `INSERT INTO payment_records (type,order_no,party_name,total_amount,balance,status,due_date)
        VALUES (2,?,?,100,100,1,${offset === null ? 'NULL' : 'DATE_ADD(CURDATE(), INTERVAL ? DAY)'})`,
        [marker + index, marker, ...(offset === null ? [] : [offset])],
      )
    }
    await pool.query(
      'INSERT INTO payment_records (type,order_no,party_name,total_amount,balance,status,due_date) VALUES (2,?,?,100,0,3,CURDATE()),(1,?,?,100,100,1,CURDATE())',
      [marker + 'paid', marker, marker + 'ap', marker],
    )
    const report = await aging()
    assert.deepEqual(
      report.receivable.dueDistribution.map(
        (b, i) => b.count - previousAging.receivable.dueDistribution[i].count,
      ),
      [1, 1, 2, 1, 1],
    )
    assert.equal(
      report.receivable.dueDistribution.reduce((sum, b) => sum + b.amount, 0),
      report.receivable.total,
    )
    assert.equal(report.receivable.total - previousAging.receivable.total, 600)
    console.log(
      'PASS: 销售状态计数、仓库范围、混合单位、小数、待办优先级、风险分页、应收到期边界与总额守恒',
    )
  } finally {
    if (purchaseIds.length) {
      await pool.query('DELETE FROM purchase_order_items WHERE order_id IN (?)', [purchaseIds])
      await pool.query('DELETE FROM purchase_orders WHERE id IN (?)', [purchaseIds])
    }
    // 本测试直接构造展示投影，不能把无出库事实的 shipped_qty 留给后续会计回归。
    if (ids.length) {
      await pool.query('DELETE FROM sale_credit_overrides WHERE sale_order_id IN (?)', [ids])
      await pool.query('DELETE FROM sale_order_events WHERE sale_order_id IN (?)', [ids])
      await pool.query('DELETE FROM sale_order_items WHERE order_id IN (?)', [ids])
      await pool.query('DELETE FROM sale_orders WHERE id IN (?)', [ids])
    }
    await ctx.close()
  }
}
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
