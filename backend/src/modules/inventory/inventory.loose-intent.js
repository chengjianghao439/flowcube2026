'use strict'

const { hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { assertPlasticBoxReceipt } = require('../plastic-boxes/plastic-boxes.receipt')
const { matchSplitOutputs } = require('./inventory.case-intent')

// 与首执相同，只消除浮点运算噪声，不能将超精度的重试舍入成已成功的数量。
const amount = value => hasTooManyDecimals(value) ? null : roundQty(value)

// 指定目标盒的 targetQtyAfter 是合并后总量。不能按请求里的数量筛选，
// 同来源同目标多次拆入时，没有请求关联就不能认领其中任意一笔。
async function uniqueTransfer(conn, data, qty) {
  if (![data.newContainerId, data.sourceContainerId, data.productId, data.warehouseId]
    .every(id => Number.isSafeInteger(id) && id > 0)) return false
  const [rows] = await conn.query(
    `SELECT quantity FROM inventory_logs FORCE INDEX (idx_inv_logs_container)
      WHERE container_id=? AND ref_type='container_split' AND ref_id=?
        AND log_source_type='container_split' AND log_source_ref_id=?
        AND product_id=? AND warehouse_id=? LIMIT 2 FOR SHARE`,
    [data.newContainerId, data.sourceContainerId, data.sourceContainerId, data.productId, data.warehouseId],
  )
  return rows.length === 1 && Number(rows[0].quantity) === qty
}

function splitIntent({ source, qty, targetContainerId, printLabel, remark }) {
  const target = Number(targetContainerId)
  const quantity = amount(qty)
  const destination = targetContainerId == null ? null : Number.isSafeInteger(target) ? target : 0
  const effective = (barcode, hasRemainder) => ({
    qty: quantity,
    targetContainerId: destination,
    ...(destination == null ? { printLabel, boxRemark: remark || `自 ${barcode} 拆分` } : {}),
    ...(hasRemainder ? { remainderRemark: remark || `自 ${barcode} 拆分余量` } : {}),
  })
  const remainder = Number(source.container_type) === 1 && roundQty(Number(source.remaining_qty) - quantity) > 0
  const replayBody = data => effective(data.sourceBarcode, data.remainderContainerId != null)
  return {
    body: effective(source.barcode, remainder),
    replayBody,
    previousBody: { qty: quantity, targetContainerId: destination },
    matchesPrevious: (conn, { responseData: data }) => (data.targetContainerId ?? null) === destination
      && matchSplitOutputs(conn, data, replayBody(data)),
    async matchesLegacy(conn, { responseData: data }) {
      const body = replayBody(data)
      if (!(body.qty > 0) || (data.targetContainerId ?? null) !== body.targetContainerId) return false
      if (body.targetContainerId == null && data.pendingConfirmContainers != null) {
        if (!Array.isArray(data.pendingConfirmContainers)) return false
        const boxes = data.pendingConfirmContainers.filter(c => c?.containerId === data.newContainerId)
        if (boxes.length !== 1 || boxes[0].barcode !== data.newBarcode || boxes[0].containerKind !== 'plastic_box'
          || boxes[0].isRemainder !== false || boxes[0].qty !== body.qty) return false
      } else if (!await uniqueTransfer(conn, data, body.qty)) return false
      return matchSplitOutputs(conn, data, body)
    },
  }
}

// 新请求绑定目标盒的操作仓。旧回执按原流水仓与本人当前范围、设备仓核对，
// 不能凭散件盒当前所在仓推断原操作仓。返回前服务层仍会锁后复核当前盒。
function boxIntent({ warehouseId, scopeWarehouseIds, isPda, pdaWarehouseId }, content) {
  const body = { warehouseId: Number(warehouseId), ...content }
  return {
    body,
    async matchesLegacy(conn, row) {
      const data = row.responseData
      await assertPlasticBoxReceipt(conn, {
        status: 'success', resourceType: row.resource_type, resourceId: Number(row.resource_id), data,
      }, scopeWarehouseIds, {
        matchedAction: row.action, requestedAction: body.qtys ? 'plastic_box.repack' : 'plastic_box.fill', isPda, pdaWarehouseId,
      })
      if (body.qtys) {
        return data.created.length === body.qtys.length && data.created.every((c, i) => c.qty === body.qtys[i])
      }
      return data.sourceContainerId === body.sourceContainerId &&
        (body.expectedSourceQty == null || await uniqueTransfer(conn, data, body.expectedSourceQty))
    },
  }
}

function fillIntent(scope, sourceContainerId, expectedSourceQty) {
  return boxIntent(scope, { sourceContainerId, expectedSourceQty: expectedSourceQty == null ? null : Number(expectedSourceQty) })
}

function repackIntent(scope, qtys) {
  return boxIntent(scope, { qtys: qtys.map(amount) })
}

module.exports = { splitIntent, fillIntent, repackIntent }
