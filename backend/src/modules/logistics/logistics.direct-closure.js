'use strict'

const AppError = require('../../utils/AppError')
const { isDirect, WB_STATUS, WB_STATUS_META, json } = require('./logistics.direct')

function normalizeTrackingNos(row) {
  const list = []
  const seen = new Set()
  const push = (val) => {
    const s = String(val || '').trim()
    if (!s || seen.has(s)) return
    seen.add(s)
    list.push(s)
  }
  push(row.tracking_no)
  const parsed = json(row.tracking_numbers, [])
  if (Array.isArray(parsed)) {
    for (const no of parsed) push(no)
  }
  return list
}

function buildDirectWaybillSummary(taskCarrier, waybillRows) {
  const platformCode = taskCarrier?.platform_code || null
  const isDirectCarrier = isDirect(platformCode)
  const waybillEnabled = Boolean(taskCarrier && Number(taskCarrier.waybill_enabled) === 1)
  const requiresClosure = isDirectCarrier && waybillEnabled

  const activeRows = (waybillRows || []).filter((r) => Number(r.status) !== WB_STATUS.VOID)
  const waybills = activeRows.map((r) => {
    const st = Number(r.status)
    const meta = WB_STATUS_META[st] || { label: `状态 ${st}`, tone: 'info' }
    const trackingNumbers = normalizeTrackingNos(r)
    return {
      id: Number(r.id),
      waybillNo: r.waybill_no,
      status: st,
      statusLabel: meta.label,
      statusTone: meta.tone,
      trackingNo: r.tracking_no ? String(r.tracking_no).trim() : null,
      trackingNumbers,
      errorMessage: r.error_message || null,
    }
  })

  const trackingNos = []
  const seenTracking = new Set()
  for (const w of waybills) {
    for (const no of w.trackingNumbers) {
      if (!seenTracking.has(no)) {
        seenTracking.add(no)
        trackingNos.push(no)
      }
    }
  }

  let fetchedCount = 0
  let pendingCount = 0
  let failedCount = 0
  const errors = []

  for (const w of waybills) {
    if (w.status === WB_STATUS.FETCHED && w.trackingNo) {
      fetchedCount += 1
    } else if (w.status === WB_STATUS.FAILED) {
      failedCount += 1
      if (w.errorMessage) errors.push(`${w.waybillNo}: ${w.errorMessage}`)
    } else {
      pendingCount += 1
      if (w.status === WB_STATUS.UNKNOWN && w.errorMessage) {
        errors.push(`${w.waybillNo}: ${w.errorMessage}`)
      }
    }
  }

  const totalCount = waybills.length
  let status = 'not_applicable'
  let ready = true
  if (requiresClosure) {
    if (totalCount === 0) {
      status = 'missing'
      ready = false
    } else if (failedCount > 0) {
      status = 'failed'
      ready = false
    } else if (fetchedCount < totalCount) {
      status = 'pending'
      ready = false
    } else {
      status = 'ready'
      ready = true
    }
  } else if (isDirectCarrier && totalCount > 0) {
    if (failedCount > 0) status = 'failed'
    else if (fetchedCount < totalCount) status = 'pending'
    else status = 'ready'
  }

  return {
    isDirectCarrier,
    waybillEnabled,
    requiresClosure,
    carrierName: taskCarrier?.carrier_name || null,
    platformCode,
    ready,
    status,
    totalCount,
    fetchedCount,
    pendingCount,
    failedCount,
    trackingNos,
    errorMessage: errors.length ? errors.join('；') : null,
    waybills,
  }
}

async function queryTaskDirectWaybillSummary(executor, taskId, { lockShare = false } = {}) {
  const lockSql = lockShare ? ' FOR SHARE' : ''
  const [[taskCarrier]] = await executor.query(
    `SELECT wt.id, wt.task_type, wt.sale_order_id,
            so.carrier_id, c.name AS carrier_name, c.platform_code, c.waybill_enabled
       FROM warehouse_tasks wt
       LEFT JOIN sale_orders so ON so.id = wt.sale_order_id
       LEFT JOIN carriers c ON c.id = so.carrier_id
      WHERE wt.id = ? AND wt.deleted_at IS NULL`,
    [taskId],
  )
  if (!taskCarrier || taskCarrier.task_type === 'purchase_return' || taskCarrier.task_type === 'sale_return_out') {
    return buildDirectWaybillSummary(null, [])
  }
  const [waybillRows] = await executor.query(
    `SELECT id, waybill_no, status, tracking_no, tracking_numbers, error_message, direct_batch_key
       FROM logistics_waybills
      WHERE warehouse_task_id = ? AND status <> ?
      ORDER BY id ASC${lockSql}`,
    [taskId, WB_STATUS.VOID],
  )
  return buildDirectWaybillSummary(taskCarrier, waybillRows)
}

/**
 * 直连快递出库强闭合校验（仓库任务已持有排他锁后调用）：
 * 仅对启用了直连电子面单（platform_code IN ('sf','deppon') 且 waybill_enabled = 1）的销售出库生效。
 */
async function assertTaskDirectWaybillClosure(conn, taskId) {
  const summary = await queryTaskDirectWaybillSummary(conn, taskId, { lockShare: true })
  if (!summary.requiresClosure || summary.ready) return summary

  if (summary.status === 'missing') {
    throw new AppError(
      `直连快递（${summary.carrierName || summary.platformCode}）缺少有效电子面单，无法出库；请先在物流管理页核查或重新生成运单`,
      409,
      'DIRECT_WAYBILL_MISSING',
      { directWaybillSummary: summary },
    )
  }
  if (summary.status === 'failed') {
    throw new AppError(
      `直连快递取号失败，无法出库${summary.errorMessage ? `（${summary.errorMessage}）` : ''}；请先在物流管理页修正资料并重试取号`,
      409,
      'DIRECT_WAYBILL_FAILED',
      { directWaybillSummary: summary },
    )
  }
  throw new AppError(
    `直连快递电子面单仍在取号中（已完成 ${summary.fetchedCount}/${summary.totalCount} 批），请稍候刷新确认已取号后再出库`,
    409,
    'DIRECT_WAYBILL_PENDING',
    { directWaybillSummary: summary },
  )
}

module.exports = {
  buildDirectWaybillSummary,
  queryTaskDirectWaybillSummary,
  assertTaskDirectWaybillClosure,
}
