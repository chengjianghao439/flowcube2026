'use strict'

const AppError = require('../../utils/AppError')
const { hasTooManyDecimals } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')

const positiveId = value => Number.isSafeInteger(value) && value > 0

// 已持有原回执，不能反向等待正在移库、确认条码或处理标签的事务。
async function readOriginal(conn, sql, params) {
  try {
    const [rows] = await conn.query(sql + ' FOR SHARE NOWAIT', params)
    return rows
  } catch (error) {
    if (error.code === 'ER_LOCK_NOWAIT') throw new AppError('原箱或标签正在处理，请稍后使用原请求重试', 409, 'REQUEST_IN_PROGRESS')
    throw error
  }
}

// 仅用于无内容摘要的旧回执。只核原建箱身份和写入的文字，不看现仓、状态、库位或剩余量。
async function matchCreated(conn, productId, parentId, entries) {
  if (!positiveId(productId) || !positiveId(parentId) || entries.length > 101) return false
  if (!entries.length) return true
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const ids = [...byId.keys()]
  if (ids.length !== entries.length || !ids.every(positiveId) || byId.has(parentId)) return false
  const rows = await readOriginal(conn,
    `SELECT id,barcode,product_id,parent_id,source_type,source_ref_type,source_ref_id,remark
       FROM inventory_containers WHERE id IN (?) ORDER BY id`, [ids])
  return rows.length === entries.length && rows.every(row => {
    const entry = byId.get(Number(row.id))
    return entry && row.barcode === entry.barcode && Number(row.product_id) === productId
      && Number(row.parent_id) === parentId && row.source_type === 'container_split'
      && row.source_ref_type === entry.ref && Number(row.source_ref_id) === parentId
      && row.remark === entry.remark
  })
}

async function matchSplitOutputs(conn, data, body) {
  const entries = []
  if (body.targetContainerId == null) {
    entries.push({ id: data.newContainerId, barcode: data.newBarcode, ref: 'container_split', remark: body.boxRemark })
  }
  if (data.remainderContainerId != null) {
    entries.push({ id: data.remainderContainerId, barcode: data.remainderBarcode, ref: 'container_split_remainder', remark: body.remainderRemark })
  }
  if (!await matchCreated(conn, data.productId, data.sourceContainerId, entries)) return false
  if (body.targetContainerId != null) return true
  // printJobIds 还可能包含余量 I 码。新 B 码初打失败时 printJobId 为空，但仍有专属初打记录。
  if (data.printJobId != null) return positiveId(data.printJobId) && body.printLabel
  if (!positiveId(data.warehouseId)) return false
  const jobs = await readOriginal(conn,
    `SELECT id FROM print_jobs WHERE job_unique_key=? AND request_purpose='initial'
      AND job_type='container_label' AND ref_type='inventory_container'
      AND ref_id=? AND ref_code=? AND warehouse_id=? LIMIT 1`,
    ['split_cnt_' + data.newContainerId, data.newContainerId, data.newBarcode, data.warehouseId])
  if (jobs.length) return body.printLabel
  // 终态任务可能已清理。只有余量标签能解释全部任务和失败数时，才能认定未要求打印 B 码。
  if (body.printLabel || data.printJobId !== null || !Array.isArray(data.printJobIds)) return false
  if (![data.noPrinterCount, data.renderFailedCount].every(n => Number.isSafeInteger(n) && n >= 0)) return false
  const hasOtherLabel = data.remainderContainerId != null || data.sourcePrintJobId != null
    || (!/^B/i.test(String(data.sourceBarcode).trim()) && Number(data.sourceRemainingAfter) > 0)
  return data.printJobIds.length + data.noPrinterCount + data.renderFailedCount === Number(hasOtherLabel)
}

function splitCasesIntent(source, qtys, remark) {
  const body = {
    qtys: qtys.map(qty => hasTooManyDecimals(qty) ? null : roundQty(qty)),
    remark: remark || `自 ${source.barcode} 拆箱`,
  }
  return {
    body,
    matchesLegacy(conn, { responseData: data }) {
      if (!Array.isArray(data.created) || !data.created.length || data.created.length > 101) return false
      return matchCreated(conn, data.productId, data.sourceContainerId, data.created.map(item => ({
        id: item?.containerId, barcode: item?.barcode, ref: 'container_split_cases', remark: body.remark,
      })))
    },
  }
}

function mergeCasesIntent(orderedIds, locked, locationId, remark) {
  const codes = new Map(locked.map(row => [Number(row.id), row.barcode]))
  const body = {
    sourceIds: [...orderedIds].sort((a, b) => a - b),
    locationId: locationId == null ? null : Number(locationId),
    firstSourceId: locationId == null ? orderedIds[0] : null,
    remark: remark || `由 ${orderedIds.map(id => codes.get(id)).join('、')} 合并`,
  }
  return {
    body,
    matchesLegacy(conn, { responseData: data }) {
      const parentId = data.sources?.[0]?.containerId
      // 旧回执只保留实际库位。显式位置必须相同，缺省位置只能沿用原首箱。
      if (body.locationId == null ? parentId !== body.firstSourceId : data.locationId !== body.locationId) return false
      return matchCreated(conn, data.productId, parentId, [
        { id: data.newContainerId, barcode: data.newBarcode, ref: 'container_merge_cases', remark: body.remark },
      ])
    },
  }
}

module.exports = { matchSplitOutputs, splitCasesIntent, mergeCasesIntent }
