'use strict'

const AppError = require('../../utils/AppError')

// 新增仓库引用时与删除事务互斥。这里只判断存在性，停用策略由各业务入口决定。
async function lockWarehouseReferences(conn, warehouseIds) {
  const ids = [...new Set(warehouseIds.map(Number))].sort((a, b) => a - b)
  if (!ids.length) return
  const [rows] = await conn.query(
    'SELECT id FROM inventory_warehouses WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE', [ids],
  )
  if (rows.length !== ids.length) throw new AppError('仓库不存在', 404)
}

module.exports = { lockWarehouseReferences }
