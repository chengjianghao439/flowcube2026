'use strict'

// 缺货测试需要真实的有效预占。仅改缓存模拟的是账实不符，会在缺货判断前被拦下。
module.exports = async function reserveForCount(t, ctx, operator, pid, qty) {
  const { pool } = ctx
  const { randomRef } = require('./smokeTestKit')
  const sale = require('../../backend/src/modules/sale/sale.service')
  const reservations = require('../../backend/src/engine/reservationEngine')
  const warehouseId = ctx.warehouse.id
  const order = await sale.create({
    customerId: ctx.customer.id, warehouseId, operator, items: [{ productId: pid, quantity: qty, unitPrice: 1 }],
    requestKey: randomRef('count-reserve'),
  })
  const transact = async work => {
    const c = await pool.getConnection()
    try {
      await c.beginTransaction()
      await work(c)
      await c.commit()
    } catch (e) { await c.rollback(); throw e } finally { c.release() }
  }
  await transact(async c => {
    const [[row]] = await c.query('SELECT order_no FROM sale_orders WHERE id=? FOR UPDATE', [order.id])
    await c.query('UPDATE sale_orders SET status=2 WHERE id=?', [order.id])
    await reservations.reserve(c, { productId: pid, warehouseId, qty, refType: 'sale_order', refId: order.id, refNo: row.order_no })
  })
  t.after(() => transact(async c => {
    await reservations.releaseByRef(c, 'sale_order', order.id)
    await c.query('UPDATE sale_orders SET deleted_at=NOW() WHERE id=?', [order.id])
  }))
}
