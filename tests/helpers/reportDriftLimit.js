'use strict'

const assert = require('node:assert/strict')
const { randomRef } = require('./smokeTestKit')

// 以未裁剪的运维读取为参照，同时核对 SQL 实际交给应用的行数。
async function measureRead(pool, read) {
  const borrow = pool.getConnection
  const rows = []
  try {
    pool.getConnection = async (...args) => {
      const conn = await borrow.apply(pool, args)
      return new Proxy(conn, {
        get(target, key) {
          if (key === 'query') return async (sql, ...params) => {
            const result = await target.query(sql, ...params)
            if (/AS containerQty|AS cacheQty/.test(sql)) rows.push(result[0].length)
            return result
          }
          const value = target[key]
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    return { data: await read(), rows }
  } finally {
    pool.getConnection = borrow
  }
}

module.exports = async function reportDriftLimit() {
  const { pool } = require('../../backend/src/config/db')
  const { findStockDrift } = require('../../backend/src/modules/inventory/inventory.service')
  const { avgCostReconciliation } = require('../../backend/src/modules/reports/reports.metrics')
  const prefix = randomRef('DR')
  const warehouses = []
  const codes = Array.from({ length: 226 }, (_, i) => prefix + '-' + i)
  const names = ['柜', '柜', 'Á', 'A', 'a', 'A ', '库', '𠀀', '\ue001', '木', '云']
  const input = codes.map((code, i) => [code, i < 190 ? '001' : names[i % names.length], '米', 1, 1.005])
  let ids = []
  try {
    for (const suffix of ['A', 'B']) {
      const [w] = await pool.query('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [prefix + suffix, '对账' + suffix])
      warehouses.push(w.insertId)
    }
    const [own, other] = warehouses
    await pool.query('INSERT INTO product_items(code,name,unit,allow_decimal_qty,avg_cost) VALUES ?', [input])
    const [items] = await pool.query('SELECT id FROM product_items WHERE code IN (?) ORDER BY id', [codes])
    ids = items.map(p => Number(p.id))
    assert.equal(ids.length, input.length)
    const pairs = [...ids.map(id => [id, own]), [ids[0], other]]
    const boxes = pairs.slice(1).map(([id, wh], i) => [prefix + 'C' + i, id, wh, '米', 0.35, 0.35, 1])
    await pool.query('INSERT INTO inventory_containers(barcode,product_id,warehouse_id,unit,initial_qty,remaining_qty,status) VALUES ?', [boxes])
    const cache = pairs.filter(([id]) => id !== ids[1]).map(([id, wh]) =>
      [id, wh, wh === other ? 0.35 : id === ids[0] ? -0.35 : 0.35, [ids[4], ids[208]].includes(id) ? 0.1 : 0])
    await pool.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES ?', [cache])
    await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [ids.at(-1)])
    const compare = async (scopeWarehouseIds, expectedCount) => {
      const opts = { scopeWarehouseIds, includeReserved: true, reviewer: [18, 7, null] }
      const full = await findStockDrift(opts)
      const { data, rows } = await measureRead(pool, () => avgCostReconciliation(opts))
      const diffs = full.list.filter(row => row.drifted)
      const count = new Set([...diffs, ...full.reserved].map(r => r.rowKey)).size
      const cents = list => list.reduce((sum, r) => sum + Math.round(r.diffValue * 100), 0) / 100
      assert.equal(full.list.length, expectedCount)
      assert.equal(data.matchedRows, expectedCount)
      assert.equal(data.truncated, expectedCount > 200)
      assert.deepEqual(data.list, full.list.slice(0, 200))
      assert.equal(data.totalDiffValue, cents(data.list))
      assert.equal(data.allDiffValue, cents(full.list))
      assert.equal(data.allDriftedCount, diffs.length)
      assert.equal(data.affectedDimensions, count)
      assert.deepEqual(data.reservedList, full.reserved)
      assert.deepEqual(rows, [Math.min(expectedCount, Math.max(200, diffs.length))])
      return data
    }
    const few = await compare(warehouses, 227)
    await compare([], 0)
    await compare([other], 1)
    assert.equal(few.allDriftedCount, 2)
    assert.equal(few.affectedDimensions, 4)
    await pool.query('UPDATE inventory_stock SET quantity=1.35 WHERE warehouse_id=? AND product_id IN (?)', [own, ids.slice(2, 205)])
    const many = await compare([own], 226)
    assert.deepEqual([many.driftedCount, many.allDriftedCount, many.affectedDimensions], [200, 205, 206])
    assert.equal(many.allDiffValue, 204.33)
    // 只改第 205 个差异的缓存，预览内容完全相同也应要求重新确认。
    await pool.query('UPDATE inventory_stock SET quantity=-0.30 WHERE warehouse_id=? AND product_id=?', [own, ids[0]])
    const changed = await compare([own], 226)
    assert.deepEqual(changed.list, many.list)
    assert.notEqual(changed.reviewVersion, many.reviewVersion)
    console.log('对账预览匹配全量参照，覆盖两仓、同名、空范围、缺缓存、孤立负数及 205 项差异')
  } finally {
    if (warehouses.length && ids.length) {
      await pool.query('DELETE FROM inventory_containers WHERE warehouse_id IN (?) AND product_id IN (?)', [warehouses, ids])
      await pool.query('DELETE FROM inventory_stock WHERE warehouse_id IN (?) AND product_id IN (?)', [warehouses, ids])
    }
    if (ids.length) await pool.query('DELETE FROM product_items WHERE id IN (?) AND code IN (?)', [ids, codes])
    if (warehouses.length) await pool.query('DELETE FROM inventory_warehouses WHERE id IN (?)', [warehouses])
  }
}
