'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const { getStockProjections, CONTAINER_STATUS } = require('../../engine/containerEngine')
const { getExpectedStock } = require('../../utils/expectedStock')
const { pool } = require('../../config/db')

function positive(raw) {
  if (!['number','string'].includes(typeof raw) || !/^[1-9]\d*$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) {
    throw new AppError('请核对商品和仓库编号', 400)
  }
  return Number(raw)
}

const qty = n => Math.round(n * 100) / 100

// 一次一致性读，先枚举授权仓而不是按现有容器推断仓库。全程不锁库存、不改缓存。
async function readStockFacts(query, actor) {
  const productId = positive(query.productId)
  const warehouseId = query.warehouseId == null ? null : positive(query.warehouseId)
  const scope = actor.warehouseIds
  if (scope !== null && !Array.isArray(scope)) throw new AppError('仓库授权无法核实', 403)
  if (warehouseId) assertInScope(scope, warehouseId, '库存')
  const filter = scopeFilter(warehouseId ? [warehouseId] : scope, 'w.id')
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await conn.beginTransaction()
    const [[product]] = await conn.query('SELECT name,unit,code,allow_decimal_qty FROM product_items WHERE id=? AND is_active=1 AND deleted_at IS NULL', [productId])
    if (!product) throw new AppError('商品不存在或已停用', 404)
    const [rows] = await conn.query(
      `SELECT w.id, w.name, COALESCE(SUM(c.remaining_qty),0) pickable
       FROM inventory_warehouses w LEFT JOIN inventory_containers c
       ON c.warehouse_id=w.id AND c.product_id=? AND c.status=? AND c.deleted_at IS NULL
       AND c.remaining_qty>0 AND c.locked_by_task_id IS NULL
       WHERE w.deleted_at IS NULL AND w.is_active=1${filter.sql} GROUP BY w.id,w.name ORDER BY w.id`, [productId, CONTAINER_STATUS.ACTIVE, ...filter.params])
    if (!rows.length) throw new AppError('当前没有可查询的仓库', 403, 'WAREHOUSE_SCOPE_DENIED')
    const pairs = rows.map(w => ({productId,warehouseId:Number(w.id)}))
    const stocks = await getStockProjections(conn,pairs)
    const expected = await getExpectedStock(conn,pairs,{lock:false})
    const warehouses = rows.map(w => {
      const key = productId + ':' + w.id
      const { quantity, reserved, available } = stocks.get(key)
      const expectedQty = qty(Number(expected.byPair.get(key) || 0))
      return { warehouseId:Number(w.id), warehouseName:w.name, onHand:qty(quantity), reservedQty:qty(reserved),
        available:qty(available), expectedQty, atp:Math.max(0,qty(quantity + expectedQty - reserved)), pickableQty:qty(Number(w.pickable)) }
    })
    const total = Object.fromEntries(['onHand','reservedQty','available','expectedQty','atp','pickableQty']
      .map(field => [field,qty(warehouses.reduce((sum,w)=>sum+w[field],0))]))
    await conn.commit()
    return {productId,productName:product.name,productCode:product.code,unit:product.unit,warehouseId,
      allowDecimalQty:Number(product.allow_decimal_qty) === 1,
      warehouseIds:warehouses.map(w=>w.warehouseId), ...total, warehouses, asOf:new Date().toISOString(),
      basis:'分仓汇总。现货可用为实存扣除预占，可承诺含合规预计到货。未锁定实物不等于可立即发货。'}
  } catch (e) {
    await conn.rollback()
    throw e
  } finally { conn.release() }
}

module.exports = { readStockFacts }
