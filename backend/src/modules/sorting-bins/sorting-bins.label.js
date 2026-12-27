'use strict'

const { randomUUID } = require('node:crypto')
const { withTransaction } = require('../../utils/tx')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertSortingBinCode } = require('./sorting-bins.code')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { renderLabelAsync } = require('../print-jobs/labelRasterService')
const { createDefaultLabelRenderer } = require('../print-jobs/labelZplTemplate')
const { defaultLabelLayout } = require('../print-jobs/labelRasterDefaults')
const { resolvePrinterForJob } = require('../print-jobs/print-dispatch')
const printJobsCommand = require('../print-jobs/print-jobs.command')
const { getDispatchHintForJob } = require('../print-jobs/print-jobs.dispatch')

const SORTING_BIN_TEMPLATE_TYPE = 12
const FALLBACK_JOB_TYPES = Object.freeze([
  'location_label',
  'rack_label',
  'container_label',
  'inventory_label',
])

function buildSortingBinLabelLayout() {
  return defaultLabelLayout(SORTING_BIN_TEMPLATE_TYPE)
}

function sortingBinLabelVariables(bin) {
  const code = String(bin.code || '')
  return {
    labelTitle: '分拣格',
    bin_barcode: code,
    bin_code: code,
    warehouse_name: bin.warehouseName || '',
    warehouse_code: bin.warehouseCode || '',
    capacity: bin.capacity != null ? String(bin.capacity) : '',
    capacity_line: bin.capacity != null ? `容量 ${bin.capacity} 件` : '容量不限',
    remark: bin.remark || '',
  }
}

async function resolvePrinterForSortingBin(warehouseId, scopeWarehouseIds = null, conn = pool) {
  for (const jobType of FALLBACK_JOB_TYPES) {
    const resolved = await resolvePrinterForJob({
      warehouseId,
      jobType,
      contentType: 'zpl',
      scopeWarehouseIds, conn,
    })
    if (resolved?.printerId) {
      return { printerId: resolved.printerId, dispatchReason: resolved.dispatchReason, jobType }
    }
  }
  return { printerId: null, dispatchReason: null, jobType: 'location_label' }
}

async function renderSortingBinLabel(bin, conn = pool, renderDefault = createDefaultLabelRenderer(SORTING_BIN_TEMPLATE_TYPE, conn)) {
  assertSortingBinCode(bin.code)
  const vars = sortingBinLabelVariables(bin)
  const fromTemplate = await renderDefault(vars)
  if (fromTemplate) return fromTemplate
  const rendered = await renderLabelAsync({
    layout: buildSortingBinLabelLayout(),
    paperSize: 'thermal75',
    preview: false,
    data: vars,
  })
  return rendered.zpl
}

async function loadBinsByIds(ids, conn) {
  const [rows] = await conn.query(
    `SELECT b.id, b.code, b.warehouse_id, b.capacity, b.remark, w.name AS warehouse_name, w.code AS warehouse_code
     FROM sorting_bins b
     LEFT JOIN inventory_warehouses w ON w.id = b.warehouse_id
     WHERE b.id IN (?)
     ORDER BY b.warehouse_id ASC, b.code ASC, b.id ASC FOR SHARE OF b`,
    [ids],
  )
  return rows.map((r) => ({
    id: Number(r.id),
    code: r.code,
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name || '',
    warehouseCode: r.warehouse_code || '',
    capacity: r.capacity != null ? Number(r.capacity) : null,
    remark: r.remark || '',
  }))
}

async function enqueuePrintLabel(id, context = {}) {
  const binId = Number(id)
  if (!Number.isSafeInteger(binId) || binId <= 0) throw new AppError('分拣格编号无效', 400, 'INVALID_ID')
  return issueLabels([binId], false, context)
}

async function enqueueBatchPrintLabels(rawIds, context = {}) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
  if (!ids.length || ids.length > 100) throw new AppError('请提供 1–100 个有效的分拣格编号', 400, 'SORTING_BIN_PRINT_IDS_INVALID')
  return issueLabels(ids, true, context)
}

async function issueLabels(ids, batch, context) {
  const { userId = null, scopeWarehouseIds = null } = context
  const { beginIssue, ONE, BATCH } = require('../print-jobs/print-jobs.issue')
  return withTransaction(async conn => {
    const intent = await beginIssue(conn, batch ? BATCH : ONE, ids, context)
    if (intent.replay) {
      if (batch) return { ...intent.replay, replayed: true, dispatchHint: null, printerName: null }
      return intent.replay.queued
        ? { id: intent.replay.jobId, replayed: true }
        : { queued: false, jobId: null, replayed: true }
    }

    const bins = await loadBinsByIds(ids, conn)
    if (bins.length !== ids.length) {
      throw new AppError(batch ? '部分分拣格不存在或已被删除，请刷新列表后重试' : '分拣格不存在', 404, 'SORTING_BIN_NOT_FOUND')
    }
    for (const bin of bins) assertBoundWarehouseInScope(scopeWarehouseIds, bin.warehouseId, '分拣格')

    // 同一仓本次选一次。离线可排队，无机只计未绑定。渲染、写入或回执异常均不留部分新任务。
    const routes = new Map()
    const prepared = []
    const renderDefault = createDefaultLabelRenderer(SORTING_BIN_TEMPLATE_TYPE, conn)
    for (const bin of bins) {
      if (!routes.has(bin.warehouseId)) {
        const route = await resolvePrinterForSortingBin(bin.warehouseId, scopeWarehouseIds, conn)
        routes.set(bin.warehouseId, { ...route, dispatchBatch: batch && route.printerId ? randomUUID() : null })
      }
      const route = routes.get(bin.warehouseId)
      const content = route.printerId ? await renderSortingBinLabel(bin, conn, renderDefault) : null
      prepared.push({ bin, route, content })
    }

    let last = null
    const members = []
    for (const { bin, route, content } of prepared) {
      const job = route.printerId ? await printJobsCommand.createWithinTransaction(conn, {
        printerId: route.printerId, warehouseId: bin.warehouseId, jobType: route.jobType,
        title: '分拣格条码 · ' + bin.code, contentType: 'zpl', content, copies: 1, priority: 0,
        dispatchReason: route.dispatchReason || 'sorting_bin_label', dispatchBatch: route.dispatchBatch,
        refType: 'sorting_bin', refId: bin.id, refCode: bin.code, createdBy: userId, scopeWarehouseIds,
      }) : null
      if (job) last = job
      members.push({ id: bin.id, warehouseId: bin.warehouseId, jobId: job ? Number(job.id) : null })
    }
    const dispatchHint = last ? await getDispatchHintForJob(last.printerCode, last.id, conn) : null
    await intent.finish(members)
    if (!batch) return last ? {
      id: Number(last.id), printerCode: last.printerCode ?? null, printerName: last.printerName ?? null,
      dispatchHint, contentType: last.contentType ?? null, content: last.content ?? null,
    } : null
    const jobIds = members.map(m => m.jobId).filter(id => id != null)
    return {
      total: members.length, queuedCount: jobIds.length, unprintableCount: members.length - jobIds.length,
      jobIds, printerName: last?.printerName ?? null, dispatchHint,
    }
  }, { pool })
}

module.exports = {
  SORTING_BIN_TEMPLATE_TYPE,
  FALLBACK_JOB_TYPES,
  buildSortingBinLabelLayout,
  sortingBinLabelVariables,
  resolvePrinterForSortingBin,
  renderSortingBinLabel,
  enqueuePrintLabel,
  enqueueBatchPrintLabels,
}
