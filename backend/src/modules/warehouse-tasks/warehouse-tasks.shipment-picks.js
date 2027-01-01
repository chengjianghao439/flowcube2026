'use strict'

const AppError = require('../../utils/AppError')
const { qtyScaleProblem } = require('../../utils/qtyPrecision')

function mismatch() {
  return new AppError('拣货条码、商品或逐箱数量与出库明细不符，请核对后再出库', 409, 'SHIP_PICK_EVIDENCE_MISMATCH')
}

function positiveId(value) {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw mismatch()
  return id
}

function units(qty) {
  if (qtyScaleProblem(qty)) throw mismatch()
  const n = Math.round(Number(qty) * 100)
  if (!Number.isSafeInteger(n) || n <= 0) throw mismatch()
  return n
}

// 原单行确定价格，PICK 确定实际取走哪一箱。每个商品只做一次实扣，不能再把同品各行按 FIFO 分摊给箱子。
function planTaskDeductions(items, scans) {
  if (!items.length || !Array.isArray(scans) || !scans.length) throw mismatch()
  const byItem = new Map(), byProduct = new Map(), seenContainerIds = new Set()
  for (const item of items) {
    const id = positiveId(item.taskItemId), productId = positiveId(item.productId)
    if (byItem.has(id)) throw mismatch()
    let group = byProduct.get(productId)
    if (!group) {
      group = { productId, productName: item.productName, unitPrice: item.unitPrice, total: 0, pickedContainers: new Map() }
      byProduct.set(productId, group)
    }
    const required = units(item.quantity)
    group.total += required
    if (!Number.isSafeInteger(group.total)) throw mismatch()
    byItem.set(id, { group, remaining: required, unitPrice: item.unitPrice ?? null })
  }
  for (const scan of scans) {
    const id = positiveId(scan.item_id), cid = positiveId(scan.cid), productId = positiveId(scan.product_id)
    const source = byItem.get(id), picked = units(scan.qty)
    if (!source || source.group.productId !== productId || source.remaining < picked ||
        typeof scan.barcode !== 'string' || !scan.barcode.trim()) throw mismatch()
    source.remaining -= picked
    const boxes = source.group.pickedContainers
    let box = boxes.get(cid)
    if (!box) {
      if (seenContainerIds.has(cid)) throw mismatch()
      seenContainerIds.add(cid)
      box = { barcode: scan.barcode, units: 0, lines: new Map() }
      boxes.set(cid, box)
    }
    if (box.barcode !== scan.barcode) throw mismatch()
    box.units += picked
    const line = box.lines.get(id) || { units: 0, unitPrice: source.unitPrice }
    line.units += picked
    box.lines.set(id, line)
  }
  for (const source of byItem.values()) if (source.remaining) throw mismatch()
  return [...byProduct.values()].sort((a,b) => a.productId - b.productId)
    .map(({ total, ...group }) => ({ ...group, quantity: total / 100 }))
}

module.exports = { planTaskDeductions }
