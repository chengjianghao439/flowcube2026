'use strict'

/**
 * 统一不含税存货成本与移动加权均价计算工具（2026-12 采销闭环治理）。
 *
 * 业务财务口径（已确认）：
 * 1. 全站存货均价（product_items.avg_cost）、销售成本快照（cost_snapshot）、
 *    盘点/报废快照与总账 1405 统一按「不含税成本」核算；
 * 2. 含税采购报价（purchase_orders.tax_included=1 且 tax_rate>0）上架时自动按
 *    unitPrice / (1 + taxRate) 折算为不含税单价进入 avg_cost；
 * 3. 采购收货运费（inbound_tasks.freight_amount）严禁摊入商品成本 avg_cost 与 1405。
 */

/** SQL 有效单位成本表达式（不含税）：优先 avg_cost，为 0/NULL 时回落 cost_price，永不回落售价 */
function effectiveCostSql(alias = 'p') {
  return `COALESCE(NULLIF(${alias}.avg_cost, 0), NULLIF(${alias}.cost_price, 0), 0)`
}

/** 与 effectiveCostSql 同序。零兜底表示未找到非零成本，不代表已经核定零成本。 */
function effectiveCostSourceSql(alias = 'p') {
  return `CASE WHEN NULLIF(${alias}.avg_cost, 0) IS NOT NULL THEN 'avg_cost'
               WHEN NULLIF(${alias}.cost_price, 0) IS NOT NULL THEN 'cost_price'
               ELSE 'zero_fallback' END`
}

/** 含税/不含税采购单价折算为不含税单位成本（保留 4 位小数） */
function calcNetPurchaseUnitCost(unitPrice, taxIncluded = 0, taxRate = 0) {
  const price = Number(unitPrice)
  if (!Number.isFinite(price) || price < 0) return 0
  const included = taxIncluded === true || Number(taxIncluded) === 1
  const rate = Number(taxRate) || 0
  const net = included && rate > 0 ? price / (1 + rate) : price
  return Math.round(net * 10000) / 10000
}

/** 正向入库（如销售退货合格上架）更新移动加权均价（保留 4 位小数） */
function recalcAvgCostOnInbound({ prevQty, oldAvgCost, addQty, addUnitCost }) {
  const add = Number(addQty) || 0
  const unitCost = addUnitCost == null ? null : Number(addUnitCost)
  const oldAvg = Number(oldAvgCost) || 0
  if (!(add > 0) || unitCost == null || !Number.isFinite(unitCost) || unitCost < 0) {
    return Math.round(Math.max(0, oldAvg) * 10000) / 10000
  }
  const prev = Math.max(0, Number(prevQty) || 0)
  const denom = prev + add
  if (!(denom > 0)) return Math.round(unitCost * 10000) / 10000
  const next = (prev * Math.max(0, oldAvg) + add * unitCost) / denom
  return Math.round(Math.max(0, next) * 10000) / 10000
}

/**
 * 反向扣减（采购退货出库 / 撤回收货作废）重校移动加权均价：
 * - totalQtyAfter <= 0：库存归零，保留原有效均价供后续参考（不置负、不产生 NaN）；
 * - totalQtyAfter > 0：按 (原总价值 - 移出价值) / 剩余量 重算，下限钳制为 0。
 */
function recalcAvgCostOnRemoval({ totalQtyAfter, removedQty, currentAvgCost, removedUnitCost }) {
  const curAvg = Math.max(0, Number(currentAvgCost) || 0)
  const rem = Number(removedQty) || 0
  const after = Number(totalQtyAfter) || 0
  const unitCost = removedUnitCost == null ? null : Number(removedUnitCost)
  if (!(rem > 0) || unitCost == null || !Number.isFinite(unitCost) || unitCost < 0) {
    return Math.round(curAvg * 10000) / 10000
  }
  if (!(after > 1e-6)) {
    return Math.round(curAvg * 10000) / 10000
  }
  const beforeQty = after + rem
  const remainingValue = beforeQty * curAvg - rem * unitCost
  if (remainingValue <= 0) return 0
  return Math.round((remainingValue / after) * 10000) / 10000
}

module.exports = {
  effectiveCostSql,
  effectiveCostSourceSql,
  calcNetPurchaseUnitCost,
  recalcAvgCostOnInbound,
  recalcAvgCostOnRemoval,
}
