const { printJobType } = require('../packages/package-label')
const { pool } = require('../../config/db')

function num(v) {
  if (v == null) return null
  if (typeof v === 'bigint') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function fmt(row, { includeAckToken = false, includeContent = true, statusKey, printStateLabel } = {}) {
  const st = Number(row.status)
  const pr = Number(row.priority ?? 0)
  const o = {
    id: num(row.id),
    printerId: num(row.printer_id),
    printerCode: row.printer_code,
    printerName:
      row.printer_name != null && String(row.printer_name).trim()
        ? String(row.printer_name).trim()
        : null,
    ...(row.printer_print_mode != null ? { printMode: row.printer_print_mode } : {}),
    templateId: num(row.template_id),
    title: row.title,
    contentType: row.content_type,
    copies: row.copies != null ? Number(row.copies) : 0,
    priority: pr,
    priorityKey: pr === 1 ? 'high' : 'normal',
    jobType: printJobType(row) ?? null,
    warehouseId: row.warehouse_id != null ? Number(row.warehouse_id) : null,
    status: st,
    statusKey,
    printStateLabel,
    retryCount: row.retry_count != null ? Number(row.retry_count) : 0,
    errorMessage: row.error_message,
    expiresAt: row.expires_at ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
    ...(row.ref_type === 'package' ? { packageLabelInvalidatedAt: row.package_label_invalidated_at ?? null } : {}),
    jobUniqueKey: row.job_unique_key ?? null,
    dispatchReason: row.dispatch_reason ?? null,
    refType: row.ref_type ?? null,
    refId: row.ref_id != null ? Number(row.ref_id) : null,
    refCode: row.ref_code ?? null,
    dispatchedAt: row.dispatched_at ?? null,
    createdBy: num(row.created_by),
    createdById: num(row.created_by),
    createdByName: row.created_by_name ?? null,
    reprintReason: row.reprint_reason ?? null,
    requestPurpose: ['initial', 'reprint'].includes(row.request_purpose) ? row.request_purpose : null,
    sourcePrintJobId: num(row.source_print_job_id),
    requestedCopies: num(row.copies),
    createdAt: row.created_at,
  }
  if (includeContent) o.content = row.content
  if (includeAckToken && row.ack_token) o.ackToken = row.ack_token
  return o
}

async function appendInboundPrintEventByJob(job, eventType, title, description = null, payload = null) {
  if (!job || job.refType !== 'inventory_container' || !job.refId) return
  const [[container]] = await pool.query(
    `SELECT inbound_task_id, barcode
     FROM inventory_containers
     WHERE id = ? AND deleted_at IS NULL`,
    [job.refId],
  )
  if (!container?.inbound_task_id) return
  await pool.query(
    `INSERT INTO inbound_task_events (task_id, event_type, title, description, payload_json, created_by, created_by_name)
     VALUES (?,?,?,?,?,?,?)`,
    [
      Number(container.inbound_task_id),
      eventType,
      title,
      description,
      payload ? JSON.stringify(payload) : null,
      null,
      '打印中心',
    ],
  )
  try {
    require('../fulfillment/fulfillment.refresh').notifyFulfillment('inbound', Number(container.inbound_task_id))
  } catch { /* 履约刷新不阻断打印事件 */ }
}

module.exports = {
  num,
  fmt,
  appendInboundPrintEventByJob,
}
