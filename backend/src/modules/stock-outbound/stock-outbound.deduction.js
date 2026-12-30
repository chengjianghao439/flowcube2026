'use strict'

const { deductFromSpecificContainers, lockStockDimension } = require('../../engine/containerEngine')
const { movementMismatch } = require('../../engine/inventoryEngine')

const units = value => Math.round(Number(value) * 100)

// 一次实扣得到各箱最终余量。仍按原明细顺序记录每步箱余量和整仓结余，逐箱校验分摊守恒。
function allocateLines(group, result, byItem) {
  const boxes = new Map(result.deducted.map(box => [box.containerId, {
    box, remaining: units(box.remainingAfter) + units(box.taken),
  }]))
  let balance = units(result.before)
  for (const { item, allocations } of group.lines) {
    const before = balance
    const deducted = []
    for (const { containerId, qty } of allocations) {
      const current = boxes.get(containerId)
      if (!current || current.remaining < units(qty)) throw movementMismatch()
      current.remaining -= units(qty)
      balance -= units(qty)
      deducted.push({ ...current.box, taken: qty, remainingAfter: current.remaining / 100 })
    }
    if (!deducted.length || balance < 0 || before - balance !== units(item.required_qty)) throw movementMismatch()
    byItem.set(Number(item.id), {
      before: before / 100, after: balance / 100, primaryDeductContainerId: deducted[0].containerId, deducted,
    })
  }
  for (const { box, remaining } of boxes.values()) {
    if (remaining !== units(box.remainingAfter)) throw movementMismatch()
  }
  if (balance !== units(result.after)) throw movementMismatch()
}

// 调用前已核对每条原始扫码的商品数量策略和逐行申请量。同一商品只锁一次维度、实扣一次、同步一次库存。
async function deductOrderLines(conn, warehouseId, items, scansByItem) {
  const groups = new Map()
  for (const item of items) {
    const productId = Number(item.product_id)
    if (!groups.has(productId)) groups.set(productId, { productName: item.product_name, lines: [] })
    const totals = new Map()
    for (const { containerId, qty } of scansByItem.get(Number(item.id)) || []) {
      totals.set(containerId, (totals.get(containerId) || 0) + units(qty))
    }
    const allocations = [...totals].sort(([a], [b]) => a - b).map(([containerId, amount]) => ({ containerId, qty: amount / 100 }))
    groups.get(productId).lines.push({ item, allocations })
  }
  const productIds = [...groups.keys()].sort((a, b) => a - b)
  for (const productId of productIds) {
    groups.get(productId).held = await lockStockDimension(conn, productId, warehouseId)
  }
  const byItem = new Map()
  for (const productId of productIds) {
    const group = groups.get(productId)
    const result = await deductFromSpecificContainers(conn, {
      productId, productName: group.productName, warehouseId, held: group.held,
      allocations: group.lines.flatMap(line => line.allocations), respectReserved: true,
    })
    allocateLines(group, result, byItem)
  }
  return { byItem, productIds }
}

module.exports = { deductOrderLines }
