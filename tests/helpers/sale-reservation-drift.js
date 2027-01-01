'use strict'

const { reserve, partialReleaseByProduct } = require('../../backend/src/engine/reservationEngine')

// 隔离回归库中仅减少本单预占。维度缓存与明细仍相符，销售行累计量比实际多一件。
// 核对后通过同一预占引擎补回，验证原键仍可重试。
function reservationGap(pool, { saleId, orderNo, itemId, productId, warehouseId }) {
  if (process.env.NODE_ENV !== 'test') throw new Error('预占差异样例仅供测试')
  const args = { refType: 'sale_order', refId: saleId, productId, warehouseId, qty: 1 }
  async function change(restore) {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      if (restore) await reserve(conn, { ...args, refItemId: itemId, refNo: orderNo })
      else await partialReleaseByProduct(conn, args)
      await conn.commit()
    } catch (error) {
      await conn.rollback()
      throw error
    } finally { conn.release() }
  }
  return { introduce: () => change(false), restore: () => change(true) }
}

module.exports = { reservationGap }
