'use strict'

const { hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')

// 原键不能靠舍入超精度输入命中旧结果。只去除合法两位数计算产生的浮点尾差。
const amount = value => hasTooManyDecimals(value) ? Number(value) : roundQty(Number(value))

async function matchesOriginalBoxes(conn, row, productId, expected) {
  const boxes = row.responseData?.containers
  if (Number(row.responseData?.taskId) !== Number(row.resource_id)
    || !Array.isArray(boxes) || !boxes.length || boxes.length !== expected.length) return false
  if (!boxes.every((box, i) => box?.barcode && box.containerId && Number(box.status) === expected[i].status
    && amount(box.qty) === expected[i].qty)) return false
  const ids = boxes.map(box => Number(box.containerId))
  if (new Set(ids).size !== ids.length) return false
  // 质检与上架会改变原箱状态和剩余量，分箱顺序、数量和处置结果取自原回执。
  const [rows] = await conn.query(
    `SELECT id, barcode FROM inventory_containers
      WHERE id IN (?) AND source_ref_type='sale_return' AND source_ref_id=? AND product_id=?`,
    [ids, row.resource_id, productId],
  )
  const codes = new Map(rows.map(box => [Number(box.id), box.barcode]))
  return boxes.every(box => codes.get(Number(box.containerId)) === box.barcode)
}

function receiveIntent(productId, packages) {
  const quantities = packages.map(box => amount(box.qty))
  return {
    body: { productId, quantities },
    matchesLegacy(conn, row) {
      const { CONTAINER_STATUS } = require('../../engine/containerEngine')
      return matchesOriginalBoxes(conn, row, productId, quantities.map(qty => ({ qty, status: CONTAINER_STATUS.PENDING_QA })))
    },
  }
}

function checkIntent({ productId, passedPackages, passedQty, rejectedQty }) {
  const quantities = passedPackages?.length
    ? passedPackages.map(box => amount(box.qty))
    : (passedQty > 0 ? [amount(passedQty)] : [])
  const sum = quantities.reduce((total, qty) => roundQty(total + qty), 0)
  const passed = passedQty == null ? sum : amount(passedQty)
  const rejected = amount(rejectedQty)
  return {
    body: { productId, quantities, passed, rejected },
    matchesLegacy(conn, row) {
      if (passed !== sum) return false
      const { CONTAINER_STATUS } = require('../../engine/containerEngine')
      const boxes = quantities.map(qty => ({ qty, status: CONTAINER_STATUS.PENDING_PUTAWAY }))
      if (rejected > 0) boxes.push({ qty: rejected, status: CONTAINER_STATUS.REJECTED })
      return matchesOriginalBoxes(conn, row, productId, boxes)
    },
  }
}

function putawayIntent({ containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }) {
  const deviation = deviatedFromSuggestion && suggestedLocationCode ? suggestedLocationCode : null
  return {
    body: { containerId, locationId, deviation },
    async matchesLegacy(conn, row) {
      const result = row.responseData
      if (Number(result?.taskId) !== Number(row.resource_id) || Number(result.containerId) !== containerId
        || Number(result.locationId) !== locationId) return false
      // 旧上架回执只留目标库位，偏离信息在原库存流水里。证据缺失或无法唯一对应时仅可查询。
      const [logs] = await conn.query(
        `SELECT l.remark, l.ref_no, c.barcode, w.code FROM inventory_logs l
           JOIN inventory_containers c ON c.id=l.container_id
           JOIN warehouse_locations w ON w.id=? AND w.warehouse_id=l.warehouse_id
          WHERE l.ref_type='return_task' AND l.ref_id=? AND l.container_id=? AND l.operator_id <=> ?
            AND l.product_id=? AND l.warehouse_id=? AND l.type=1 LIMIT 2`,
        [locationId, row.resource_id, containerId, row.user_id, result.productId, result.warehouseId],
      )
      if (logs.length !== 1) return false
      const log = logs[0]
      const suffix = deviation ? `（偏离推荐库位 ${deviation} → ${log.code}）` : ''
      return log.remark === `退货上架 ${log.ref_no} 条码#${log.barcode}${suffix}`
    },
  }
}

module.exports = { receiveIntent, checkIntent, putawayIntent }
