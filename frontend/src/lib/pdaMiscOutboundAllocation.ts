import { qty } from './format'
import { hasQuantityPrecision, quantityInputError } from './qtyStep'
import type { OutboundBody } from './pdaMiscOutboundRecovery'

// 与后端 outbound-scan-intent 的 MAX_OUTBOUND_SCANS 一致，限制的是明细与箱子的分配条数。
const maxScans = 200

type OrderLine = { id: number; productId: number; requiredQty: number; unit: string }
type OpenLine = { id: number; row: number; left: number }
type Demand = { unit: string; total: number; left: number; lines: OpenLine[]; integerOnly: boolean }

export interface ScannedBoxEntry {
  productId: number
  containerId: number
  barcode: string
  productName: string
  unit: string
  containerRemaining: number
  allowDecimal: boolean
  qtyInput: string
}

const units = (n: number) => Math.round(n * 100)
const positiveId = (n: number) => Number.isSafeInteger(n) && n > 0

export function validOutboundQty(n: number) {
  return n > 0 && hasQuantityPrecision(n) && Number.isSafeInteger(units(n))
}

function scanError(box: ScannedBoxEntry, demand: Demand) {
  if (!box.qtyInput.trim()) return '请填写扣减数量'
  const error = quantityInputError(box.qtyInput, !box.allowDecimal)
  if (error) return error
  const n = Number(box.qtyInput)
  if (n <= 0) return '扣减数量须大于 0'
  if (!validOutboundQty(n) || !validOutboundQty(box.containerRemaining)) return '请核对箱内余量及扣减数量'
  if (n > box.containerRemaining) return `扣减数量不能超过箱内余量 ${qty(box.containerRemaining)} ${box.unit}`
  if (!box.allowDecimal && !demand.integerOnly) return '该商品只允许整数，请核对单据各行数量'
  if (units(n) > demand.left) {
    const label = demand.lines.length === 1 ? '本行应出数量' : '该商品应出总量'
    return `合计扣减量超过${label} ${qty(demand.total / 100)} ${box.unit}`
  }
  return null
}

/** 输入始终是一箱一行。编辑或移除后从原单重算，不改用户的原始数量，也不复用上次的分配。 */
export function planOutboundBoxes(items: OrderLine[], boxes: ScannedBoxEntry[]) {
  const groups = new Map<number, Demand>()
  const repeated = new Set<number>()
  const scannedQtyByItem = new Map<number, number>()
  const errors = new Map<number, string>()
  const byBox = new Map<number, { row: number; qty: number }[]>()
  const { scans, barcodes }: Pick<OutboundBody, 'scans' | 'barcodes'> = { scans: [], barcodes: [] }
  let orderError = ''
  for (const [i, item] of items.entries()) {
    const { id, productId, requiredQty, unit } = item
    const group: Demand = groups.get(productId) ?? { unit, total: 0, left: 0, lines: [], integerOnly: true }
    const count = units(requiredQty)
    if (!positiveId(id) || !positiveId(productId) || scannedQtyByItem.has(id) || group.unit !== unit
      || !validOutboundQty(requiredQty) || !Number.isSafeInteger(group.total + count)) {
      orderError = '单据明细、单位或数量异常，请返回列表刷新核对'
      break
    }
    if (group.lines.length) repeated.add(productId)
    group.lines.push({ id, row: i + 1, left: count })
    group.total += count
    group.left += count
    group.integerOnly &&= count % 100 === 0
    groups.set(productId, group)
    scannedQtyByItem.set(id, 0)
  }

  for (const box of boxes) {
    const { productId, containerId, barcode } = box
    const group = groups.get(productId)
    if (!group || box.unit !== group.unit || !positiveId(containerId) || !barcode.trim() || byBox.has(containerId)) {
      errors.set(containerId, '来源箱重复或与单据不符，请移除后重扫')
      continue
    }
    const error = scanError(box, group)
    if (error) {
      errors.set(containerId, error)
      continue
    }
    let available = units(Number(box.qtyInput))
    // 优先整箱对应一行，避免多次拆分触及 200 条限制。否则按原单行序分配。
    const exact = group.lines.find(line => line.left === available)
    const parts = []
    for (const line of exact ? [exact] : group.lines) {
      if (!line.left) continue
      const count = Math.min(available, line.left)
      line.left -= count
      available -= count
      group.left -= count
      const required = items[line.row - 1].requiredQty
      scannedQtyByItem.set(line.id, (units(required) - line.left) / 100)
      parts.push({ row: line.row, qty: count / 100 })
      scans.push({ itemId: line.id, containerId, qty: count / 100 })
      barcodes.push(barcode)
      if (!available) break
    }
    byBox.set(containerId, parts)
  }
  const needed = new Map(Array.from(groups, ([id, group]) => [id, group.left / 100]))
  const matched = items.length > 0 && [...needed.values()].every(n => n === 0)
  const limitError = scans.length > maxScans || (!matched && boxes.length >= maxScans)
    ? `每单最多 ${maxScans} 条扣减明细，当前 ${scans.length} 条。请调整来源箱或联系开单人拆单` : ''
  return {
    scannedQtyByItem, needed, repeated, errors, byBox, scans, barcodes, orderError, limitError,
    complete: !orderError && !limitError && !errors.size && matched,
    boxLimit: boxes.length >= maxScans,
  }
}

// 只合并展示。重试仍用保存的原始顺序、明细 ID、箱 ID 和数量。
export function originalOutboundBoxes({ scans, barcodes }: OutboundBody) {
  type OriginalBox = { key: string; barcode: string; totalUnits: number; parts: number[] }
  const boxes = new Map<string, OriginalBox>()
  for (const [i, scan] of scans.entries()) {
    const barcode = barcodes[i]
    const key = `${scan.containerId}:${barcode}`
    const box: OriginalBox = boxes.get(key) ?? { key, barcode, totalUnits: 0, parts: [] }
    box.totalUnits += units(scan.qty)
    box.parts.push(scan.qty)
    boxes.set(key, box)
  }
  return Array.from(boxes.values(), ({ key, barcode, totalUnits, parts }) => ({ key, barcode, total: totalUnits / 100, parts }))
}
