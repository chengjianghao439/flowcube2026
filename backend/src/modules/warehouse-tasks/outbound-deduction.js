'use strict'

const { deductFromSpecificContainers, lockStockDimension } = require('../../engine/containerEngine')
const { movementMismatch } = require('../../engine/inventoryEngine')

const AppError = require('../../utils/AppError')
const { assertQtyPrecision, assertQtyScale } = require('../../utils/qtyPrecision')
const { MAX_OUTBOUND_SCANS } = require('./outbound-scan-intent')

const units = value => Math.round(Number(value) * 100)

// 一次实扣得到各箱最终余量。仍按原明细顺序记录每步箱余量和整仓结余，逐箱校验分摊守恒。
function allocateLines(group, result, byItem) {
  const boxes = new Map(result.deducted.map(box => [box.containerId, {
    box, remaining: units(box.remainingAfter) + units(box.taken),
  }]))
  let balance = units(result.before)
  for (const { item, required, allocations } of group.lines) {
    const before = balance
    const deducted = []
    for (const { containerId, qty } of allocations) {
      const current = boxes.get(containerId)
      if (!current || current.remaining < units(qty)) throw movementMismatch()
      current.remaining -= units(qty)
      balance -= units(qty)
      deducted.push({ ...current.box, taken: qty, remainingAfter: current.remaining / 100 })
    }
    if (!deducted.length || balance < 0 || before - balance !== units(required)) throw movementMismatch()
    byItem.set(Number(item.id), {
      before: before / 100, after: balance / 100, primaryDeductContainerId: deducted[0].containerId, deducted,
    })
  }
  for (const { box, remaining } of boxes.values()) {
    if (remaining !== units(box.remainingAfter)) throw movementMismatch()
  }
  if (balance !== units(result.after)) throw movementMismatch()
}

// 先逐条核对原始数量，再合并同一明细同一箱的多次扫描，不能用整数合计掩盖小数扫码。
async function prepareLines(conn, items, scans, disposal) {
  if (scans.length > MAX_OUTBOUND_SCANS) {
    throw new AppError(`单次最多提交 ${MAX_OUTBOUND_SCANS} 条扫码记录`, 400, 'OUTBOUND_SCAN_LIMIT')
  }
  const label = disposal ? '报废' : '出库'
  const byId = new Map()
  const checks = []
  for (const item of items) {
    const required = disposal ? item.quantity : item.required_qty
    checks.push({ productId: item.product_id, qty: required, label: label + '数量' })
    byId.set(Number(item.id), { item, required, totals: new Map() })
  }
  for (const scan of scans) {
    const itemId = Number(scan.itemId)
    const line = byId.get(itemId)
    if (!line) throw new AppError(`${label}明细 #${itemId} 不属于本单`, 400)
    const containerId = Number(scan.containerId)
    if (!Number.isSafeInteger(containerId) || containerId <= 0) throw new AppError('来源库存条码 ID 无效', 400)
    const qty = Number(scan.qty)
    const scanLabel = '扫码' + label + '数量'
    assertQtyScale(qty, scanLabel)
    if (!(qty > 0)) throw new AppError(scanLabel + '必须大于 0', 400)
    checks.push({ productId: line.item.product_id, qty, label: scanLabel })
    const next = (line.totals.get(containerId) || 0) + units(qty)
    if (!Number.isSafeInteger(next) || next <= 0) throw movementMismatch()
    line.totals.set(containerId, next)
  }
  await assertQtyPrecision(conn, checks)
  const groups = new Map()
  for (const { item, totals, required } of byId.values()) {
    const total = [...totals.values()].reduce((sum, amount) => sum + amount, 0)
    if (!Number.isSafeInteger(total) || total !== units(required) || total <= 0) {
      const reason = disposal ? '审批数量' : '申请量'
      throw new AppError(`商品「${item.product_name}」扫码${label}数量 ${total / 100} 与${reason} ${Number(required)} 不一致，请核对后再确认`,
        400, disposal ? 'DISPOSAL_SCAN_QTY_MISMATCH' : 'SCAN_QTY_MISMATCH')
    }
    const productId = Number(item.product_id)
    if (!groups.has(productId)) groups.set(productId, { productName: item.product_name, lines: [] })
    const allocations = [...totals].sort(([a], [b]) => a - b).map(([containerId, amount]) => ({ containerId, qty: amount / 100 }))
    groups.get(productId).lines.push({ item, required, allocations })
  }
  return groups
}

// 同一商品只锁一次维度、实扣一次、同步一次库存，始终先按商品升序取齐维度锁。
async function deductOrderLines(conn, { warehouseId, items, scans, disposal = false }) {
  const groups = await prepareLines(conn, items, scans, disposal)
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

// 明细按原顺序留存每次扣减后的箱余量。即使最终扣空，也须撤销旧数量标签。
function scanEvidence({ id, items, byItem, operator, deviceId, labelKey }) {
  const scanInsertRows = []
  const labels = new Map()
  for (const item of items) {
    for (const d of byItem.get(Number(item.id)).deducted) {
      scanInsertRows.push([
        id, Number(item.id), d.containerId, d.barcode, d.taken, d.remainingAfter,
        deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
      ])
      labels.set(d.containerId, {
        containerId: d.containerId, barcode: d.barcode, containerType: d.containerType,
        qty: d.remainingAfter, productName: item.product_name, requestPurpose: 'reprint', jobUniqueKey: labelKey(item, d),
      })
    }
  }
  if (!scanInsertRows.length) throw movementMismatch()
  return { scanInsertRows, labels: [...labels.values()] }
}

async function enqueueFinalLabels(conn, warehouseId, operator, labels) {
  const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
  const result = await enqueueQtyChangedContainerLabels({
    conn, warehouseId, createdBy: operator?.userId ?? null, containers: labels, retirePriorQuantities: true,
  })
  if (Array.isArray(result?.printJobIds)) return result.printJobIds
  return Array.isArray(result?.jobIds) ? result.jobIds : []
}

module.exports = { deductOrderLines, scanEvidence, enqueueFinalLabels }
