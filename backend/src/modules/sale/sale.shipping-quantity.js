'use strict'

const AppError = require('../../utils/AppError')
const { assertQtyScale, assertQtyPrecision, assertQtyPrecisionWith } = require('../../utils/qtyPrecision')
const {cashNumber,productCents}=require('../../utils/cashMoney')
const { round8, roundQty } = require('../../utils/unitConversion')

// 只追踪分仓前不具备直接报价依据的原行。单位回显、数量换算和金额仍由原流程处理。
// JSON 由服务端从原单生成；驱动可能按对象或字符串返回。连续拆仓保留首次依据。
function storedSplitPriceOrigin(row) {
  const value = row?.split_price_origin
  return value == null ? null : (typeof value === 'string' ? value : JSON.stringify(value))
}

function splitPriceOrigin(row) {
  const stored = storedSplitPriceOrigin(row)
  if (stored != null) return stored
  const base = String(row.unit ?? '').trim()
  if (base && String(row.entry_unit ?? row.unit).trim() === base && Number(row.conversion_rate ?? 1) === 1
      && Number(row.entry_qty ?? row.quantity) === Number(row.quantity)) return null
  return JSON.stringify({
    sourceItemId: Number(row.id), unit: row.unit ?? null, entryUnit: row.entry_unit ?? null,
    quantity: row.quantity, entryQty: row.entry_qty ?? null, conversionRate: row.conversion_rate ?? null,
  })
}

function sameSplitPrice(row, price) {
  return Math.round(Number(row.unit_price ?? row.unitPrice) * 10000) === Math.round(Number(price) * 10000)
}

function indexSavedItems(items, saved) {
  const originals = new Map()
  const moved = new Map()
  const retained = saved.some(row => row.split_price_origin != null)
    ? new Set(items.map(item => salePair(item.productId, item.warehouseId))) : null
  for (const row of saved) {
    const pair = salePair(row.product_id, row.warehouse_id)
    if (!originals.has(pair)) originals.set(pair, row)
    // 旧端换仓重建时没有行号。原仓仍在，其他仓新建的独立同价行不继承标记。
    if (row.split_price_origin == null || retained.has(pair)) continue
    const key = quoteKey(row.product_id, row.unit_price)
    if (!moved.has(key)) moved.set(key, row)
  }
  return { originals, moved }
}

function salePair(productId, warehouseId) {
  return Number(productId) + ':' + Number(warehouseId)
}

function quoteKey(productId, price) {
  return Number(productId) + ':' + Math.round(Number(price) * 10000)
}

function editedSplitPriceOrigin(index, item, original) {
  // 既有行只核对自己的历史来源，不能继承另一仓同商品的标记。
  if (original) return sameSplitPrice(original, item.unitPrice) ? storedSplitPriceOrigin(original) : null
  if (!index?.moved.size) return null
  return storedSplitPriceOrigin(index.moved.get(quoteKey(item.productId, item.unitPrice)))
}

// New sales have no unit conversion path. Legacy facts are recognized only
// from locked original rows supplied by the service, never a client flag/rate.
function normalizeFixedSaleItems(items, saved = []) {
  const prior = saved.length ? indexSavedItems(items, saved) : null
  return items.map((item, index) => {
    const original = prior?.originals.get(salePair(item.productId, item.warehouseId))
    const legacyEntry = original && (original.entry_unit || original.unit)
    const oldPrice = original && Math.round(Number(original.unit_price) * Number(original.conversion_rate || 1) * 10000) / 10000
    const unchanged = original && (item.entryUnit || item.unit) === legacyEntry
      && Number(item.quantity) === Number(original.entry_qty ?? original.quantity)
      && Number(item.unitPrice) === oldPrice
    if (unchanged) {
      assertQtyPrecisionWith({ name: item.productName, allowDecimal: Number(item.allowDecimalQtySnapshot) === 1 }, original.quantity, '原行基础数量')
      return { ...item, unit: original.unit, quantity: Number(original.quantity), unitPrice: Number(original.unit_price), amount: Number(original.amount),
        entryUnit: legacyEntry, entryQty: Number(original.entry_qty ?? original.quantity), conversionRate: Number(original.conversion_rate || 1),
        entryUnitPrice: oldPrice, splitPriceOrigin: storedSplitPriceOrigin(original), allowDecimalQtySnapshot: original.allow_decimal_qty_snapshot ?? null }
    }
    if (item.entryUnit && item.entryUnit !== item.unit) {
      throw new AppError(`商品「${item.productName || '该商品'}」须按固定单位「${item.unit}」出货；历史单位只供原单查看`, 400, 'SALE_FIXED_UNIT_REQUIRED')
    }
    assertQtyScale(item.quantity, `第 ${index + 1} 行数量`)
    const quantity = Number(item.quantity)
    if (!(quantity > 0) || quantity > 9999999999.99) throw new AppError('出货数量须大于零且不超出允许范围', 400, 'QTY_INVALID')
    const allowDecimal = Number(item.allowDecimalQtySnapshot) === 1
    assertQtyPrecisionWith({ name: item.productName, allowDecimal }, quantity)
    const unitPrice = round8(Number(item.unitPrice))
    return { ...item, quantity, unitPrice, amount:cashNumber(productCents(quantity,unitPrice)), entryUnit: item.unit, entryQty: quantity,
      conversionRate: 1, entryUnitPrice: unitPrice, splitPriceOrigin: editedSplitPriceOrigin(prior, item, original),
      allowDecimalQtySnapshot: allowDecimal ? 1 : 0 }
  })
}

async function originalSaleItems(conn, orderId) {
  return (await conn.query('SELECT * FROM sale_order_items WHERE order_id=? ORDER BY id FOR UPDATE', [orderId]))[0]
}

// Read-only previews of legacy ordinary edits can preserve an unchanged row.
// These groups are never persisted or used to introduce a new conversion.
function legacyPreviewGroups(saved, inputs, order) {
  return saved.flatMap(original => {
    const input = inputs.find(row => row.lineKey === `ordinary:${original.id}` && row.kind === 'ordinary'
      && Number(row.productId) === Number(original.product_id)
      && Number(row.warehouseId || order.warehouse_id) === Number(original.warehouse_id || order.warehouse_id))
    const price = Math.round(Number(original.unit_price) * Number(original.conversion_rate || 1) * 10000) / 10000
    if (!input || input.priceSource !== 'manual' || Number(input.unitPrice) !== price
      || Number(input.quantity) !== Number(original.entry_qty ?? original.quantity)
      || (input.entryUnit || original.unit) !== (original.entry_unit || original.unit)) return []
    return [{ id: Number(original.id), lineKey: input.lineKey, kind: 'ordinary', warehouseId: Number(original.warehouse_id || order.warehouse_id),
      originalQty: Number(original.quantity), targetQty: Number(original.quantity), unitPrice: Number(original.unit_price), grossAmount: Number(original.amount), priceSource: 'manual',
      metadata: { input: { ...input, warehouseId: Number(original.warehouse_id || order.warehouse_id) }, priceCustomerId: Number(order.customer_id),
        quantityPolicies: { [original.product_id]: original.allow_decimal_qty_snapshot },
        entry: { entryUnit: original.entry_unit || original.unit, entryQty: Number(original.entry_qty ?? original.quantity), conversionRate: Number(original.conversion_rate || 1), entryUnitPrice: price } },
      components: [{ productId: Number(original.product_id), productCode: original.product_code, productName: original.product_name,
        unit: original.unit, baseQty: 1, sortNo: 0, amountWeight: '1.000000', allocatedAmount: Number(original.amount) }] }]
  })
}

// 普通行和套装都已展开为物理行。只锁本批需要的商品仓，旧任务尚未出库的份额须一并保留。
function dispatchPhysicalNeeds(allRows, groups, defaultWarehouseId) {
  const checks = new Map()
  for (const group of groups) {
    const warehouseId = Number(group.warehouseId)
    for (const item of group.items) {
      const productId = Number(item.productId)
      const key = salePair(productId, warehouseId)
      const need = checks.get(key) || { productId, productName: item.productName, warehouseId, qty: 0 }
      need.qty = roundQty(need.qty + Number(item.quantity))
      checks.set(key, need)
    }
  }
  for (const row of allRows) {
    const need = checks.get(salePair(row.product_id, row.warehouse_id ?? defaultWarehouseId))
    if (!need) continue
    const pending = Math.max(0, roundQty(Number(row.dispatched_qty) - Number(row.shipped_qty)))
    need.qty = roundQty(need.qty + pending)
  }
  return [...checks.values()].sort((a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId)
}

async function assertTaskShipmentQuantity(conn, taskId, productId, qty, label = '数量') {
  const [rows] = await conn.query('SELECT id FROM warehouse_task_items WHERE task_id=? AND product_id=?', [taskId, productId])
  if (!rows.length) throw new AppError('商品不属于原出货任务', 400, 'SHIPMENT_ITEM_NOT_FOUND')
  await assertQtyPrecision(conn, [{ productId, qty, label }])
}

module.exports = { splitPriceOrigin, sameSplitPrice, normalizeFixedSaleItems, originalSaleItems, legacyPreviewGroups, dispatchPhysicalNeeds, assertTaskShipmentQuantity }
