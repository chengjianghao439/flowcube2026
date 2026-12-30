'use strict'

const { hasTooManyDecimals } = require('../../utils/qtyPrecision')

// 一张单据一次整单执行，每条明细至少分配一条来源箱扫码记录。
const MAX_OUTBOUND_SCANS = 200

const positiveId = n => Number.isSafeInteger(n) && n > 0

// 与实际扣减一致，同一明细可多次扫同箱。按最小数量单位求和，不能先舍入无效输入再借用原回执。
function scanTotals(scans) {
  if (!scans.length) return null
  const totals = new Map()
  for (const row of scans) {
    const itemId = Number(row.itemId)
    const containerId = Number(row.containerId)
    const qty = Number(row.qty)
    if (!positiveId(itemId) || !positiveId(containerId) || !(qty > 0) || hasTooManyDecimals(qty)) return null
    const key = `${itemId}:${containerId}`
    const units = (totals.get(key)?.units || 0) + Math.round(qty * 100)
    if (!Number.isSafeInteger(units)) return null
    totals.set(key, { itemId, containerId, units })
  }
  return [...totals.values()].sort((a, b) => a.itemId - b.itemId || a.containerId - b.containerId)
}

function outboundScanIntent(scans) {
  const body = scanTotals(scans)
  return {
    body,
    async matchesLegacy(conn, row) {
      // 两种单据均为一次整单执行。锁单后比对完整实扣记录，不用剩余库存或当前箱状态推断。
      const id = Number(row.resource_id)
      if (!body || !positiveId(id) || row.responseData?.id !== id || !positiveId(Number(row.user_id))) return false
      let saved
      if (row.resource_type === 'stock_outbound_order') {
        ;[saved] = await conn.query(
          `SELECT item_id AS itemId, container_id AS containerId, deducted_qty AS qty, scanned_by
             FROM stock_outbound_order_scans WHERE order_id = ? FOR SHARE`, [id])
      } else if (row.resource_type === 'inventory_disposal') {
        ;[saved] = await conn.query(
          `SELECT disposal_item_id AS itemId, container_id AS containerId, qty, scanned_by
             FROM inventory_disposal_scans WHERE disposal_id = ? FOR SHARE`, [id])
      } else return false
      return saved.every(s => Number(s.scanned_by) === Number(row.user_id))
        && JSON.stringify(scanTotals(saved)) === JSON.stringify(body)
    },
  }
}

module.exports = { outboundScanIntent, MAX_OUTBOUND_SCANS }
