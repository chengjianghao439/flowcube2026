'use strict'

const { pool } = require('../../backend/src/config/db')
const engine = require('../../backend/src/engine/containerEngine')

async function seed(warehouseId, prefix) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const ids = [], boxes = []
    for (const [i, quantities] of [[5.05, 4.95], [2.5]].entries()) {
      const [{ insertId: productId }] = await conn.query(
        "INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,?,'件',1)",
        [prefix + 'LINES' + i, '同货多行' + i],
      )
      ids.push(productId)
      const lock = await engine.lockStockDimension(conn, productId, warehouseId)
      const cases = quantities.map((qty, j) => [prefix + 'Y' + i + j, productId, warehouseId, '件', qty, qty, 1])
      await conn.query('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES ?', [cases])
      await engine.syncStockFromContainers(conn, productId, warehouseId, lock)
      const [rows] = await conn.query('SELECT id FROM inventory_containers WHERE product_id=? AND warehouse_id=? ORDER BY id', [productId, warehouseId])
      boxes.push(...rows.map(row => Number(row.id)))
    }
    await conn.commit()
    return { ids, boxes }
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
}

// 使用真实写入及真实事务，只在指定语句返回后模拟驱动报告少写一行。
async function observe(tracked, run, fail) {
  const acquire = pool.getConnection
  const calls = Object.fromEntries(Object.keys(tracked).map(key => [key, 0]))
  pool.getConnection = async function (...args) {
    const conn = await acquire.apply(this, args)
    return new Proxy(conn, { get(target, key) {
      if (key !== 'query') return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
      return async (sql, ...params) => {
        const result = await target.query(sql, ...params)
        for (const [name, pattern] of Object.entries(tracked)) {
          if (!pattern.test(sql.replace(/\s+/g, ' ').trim())) continue
          calls[name]++
          if (name === fail && Array.isArray(result[0])) return [result[0].slice(1)]
          if (name === fail) return [{ ...result[0], affectedRows: result[0].affectedRows - 1 }]
        }
        return result
      }
    } })
  }
  try { return { result: await run(), calls } } finally { pool.getConnection = acquire }
}

module.exports = { seed, observe }
