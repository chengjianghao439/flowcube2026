'use strict'

const AppError = require('../../utils/AppError')
const { assertQtyPrecisionWith, productQtyPolicy } = require('../../utils/qtyPrecision')
const { moneyUnits } = require('../../utils/decimalMoney')
const { getStockProjections } = require('../../engine/containerEngine')
const { MAX_OUTBOUND_SCANS } = require('../warehouse-tasks/outbound-scan-intent')

function validatePrice(price) {
  if (price == null) return
  const units = moneyUnits(price)
  if (units < 0n || units >= 100000000000000n) {
    throw new AppError('出库单价须在 0 至 9999999999.9999 之间', 400, 'OUTBOUND_PRICE_RANGE')
  }
}

// 创建和草稿下发共用。调用方已核对仓库权限和原请求，草稿下发还持有单头锁。
async function prepareApplication(conn, { warehouseId, items, submit }) {
  if (!items.length) throw new AppError('申请单无商品明细', 400)
  if (items.length > MAX_OUTBOUND_SCANS) {
    throw new AppError(`每单最多 ${MAX_OUTBOUND_SCANS} 行，请拆分出库申请`, 400, 'OUTBOUND_ITEM_LIMIT')
  }
  const [[warehouse]] = await conn.query(
    'SELECT id, name FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL AND is_active = 1 FOR SHARE',
    [warehouseId],
  )
  if (!warehouse) throw new AppError('出库仓库不存在或已停用', 404)

  const ids = [...new Set(items.map(i => Number(i.productId)))].sort((a, b) => a - b)
  const [rows] = await conn.query(
    'SELECT id, code, name, unit, allow_decimal_qty FROM product_items WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE',
    [ids],
  )
  const products = new Map(rows.map(p => [Number(p.id), p]))
  const totals = new Map()
  const normalizedItems = items.map(item => {
    const productId = Number(item.productId)
    const product = products.get(productId)
    if (!product) throw new AppError(`商品 #${productId} 不存在`, 404)
    assertQtyPrecisionWith(productQtyPolicy(product), item.quantity, '申请出库数量')
    const units = Math.round(Number(item.quantity) * 100)
    if (!(units > 0 && units < 1e12)) {
      throw new AppError('出库数量须在 0.01 至 9999999999.99 之间', 400, 'OUTBOUND_QTY_RANGE')
    }
    validatePrice(item.unitPrice)
    totals.set(productId, (totals.get(productId) || 0) + units)
    return {
      productId, productCode: product.code || '', productName: product.name || '', unit: product.unit || '',
      requiredQty: units / 100, supplierId: item.supplierId ?? null, unitPrice: item.unitPrice ?? null,
      remark: item.remark || null,
    }
  })

  // 只读 ACTIVE 现货减全部预占。下发不锁箱、不做销售预占，实扣时仍须锁后重验。
  if (submit) {
    const stock = await getStockProjections(conn, ids.map(productId => ({ productId, warehouseId })))
    for (const [id, required] of totals) {
      const { available } = stock.get(`${id}:${warehouseId}`)
      if (Math.round(available * 100) < required) {
        throw new AppError(`商品「${products.get(id).name || id}」当前可用库存 ${available} 不足申请量 ${required / 100}`, 400)
      }
    }
  }
  return { warehouse, normalizedItems }
}

module.exports = { prepareApplication }
