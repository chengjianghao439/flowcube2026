'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { renderLabelAsync } = require('../print-jobs/labelRasterService')
const { getLabelZplFromDefaultTemplate } = require('../print-jobs/labelZplTemplate')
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
  const code = String(bin.code || '').trim()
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

async function resolvePrinterForSortingBin(warehouseId, scopeWarehouseIds = null) {
  for (const jobType of FALLBACK_JOB_TYPES) {
    const resolved = await resolvePrinterForJob({
      warehouseId,
      jobType,
      contentType: 'zpl',
      scopeWarehouseIds,
    })
    if (resolved?.printerId) {
      return { printerId: resolved.printerId, dispatchReason: resolved.dispatchReason, jobType }
    }
  }
  return { printerId: null, dispatchReason: null, jobType: 'location_label' }
}

async function renderSortingBinLabel(bin) {
  const code = String(bin.code || '').trim()
  if (!code) throw new AppError('分拣格编号为空，无法生成条码', 400, 'SORTING_BIN_CODE_EMPTY')
  const vars = sortingBinLabelVariables(bin)
  const fromTemplate = await getLabelZplFromDefaultTemplate(SORTING_BIN_TEMPLATE_TYPE, vars)
  if (fromTemplate) return fromTemplate
  const rendered = await renderLabelAsync({
    layout: buildSortingBinLabelLayout(),
    paperSize: 'thermal75',
    preview: false,
    data: vars,
  })
  return rendered.zpl
}

async function loadBinsByIds(ids) {
  const [rows] = await pool.query(
    `SELECT b.id, b.code, b.warehouse_id, b.capacity, b.remark, w.name AS warehouse_name, w.code AS warehouse_code
     FROM sorting_bins b
     LEFT JOIN inventory_warehouses w ON w.id = b.warehouse_id
     WHERE b.id IN (?)
     ORDER BY b.warehouse_id ASC, b.code ASC, b.id ASC`,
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

async function enqueuePrintLabel(id, { userId = null, scopeWarehouseIds = null } = {}) {
  const binId = Number(id)
  if (!Number.isSafeInteger(binId) || binId <= 0) {
    throw new AppError('分拣格编号无效', 400, 'INVALID_ID')
  }
  const bins = await loadBinsByIds([binId])
  const bin = bins[0]
  if (!bin) throw new AppError('分拣格不存在', 404, 'SORTING_BIN_NOT_FOUND')
  assertBoundWarehouseInScope(scopeWarehouseIds, bin.warehouseId, '分拣格')

  const resolved = await resolvePrinterForSortingBin(bin.warehouseId, scopeWarehouseIds)
  if (!resolved.printerId) return null

  const content = await renderSortingBinLabel(bin)
  const job = await printJobsCommand.create({
    printerId: resolved.printerId,
    warehouseId: bin.warehouseId,
    jobType: resolved.jobType,
    title: `分拣格条码 · ${bin.code}`,
    contentType: 'zpl',
    content,
    copies: 1,
    priority: 0,
    dispatchReason: resolved.dispatchReason || 'sorting_bin_label',
    refType: 'sorting_bin',
    refId: bin.id,
    refCode: bin.code,
    createdBy: userId,
    scopeWarehouseIds,
  })
  const dispatchHint = await getDispatchHintForJob(job.printerCode, job.id)
  return {
    id: job.id != null ? Number(job.id) : null,
    printerCode: job.printerCode ?? null,
    printerName: job.printerName ?? null,
    dispatchHint: dispatchHint ?? null,
    contentType: job.contentType ?? null,
    content: job.content ?? null,
  }
}

async function enqueueBatchPrintLabels(rawIds, { userId = null, scopeWarehouseIds = null } = {}) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
  if (!ids.length || ids.length > 100) {
    throw new AppError('请提供 1–100 个有效的分拣格编号', 400, 'SORTING_BIN_PRINT_IDS_INVALID')
  }
  const bins = await loadBinsByIds(ids)
  if (bins.length !== ids.length) {
    throw new AppError('部分分拣格不存在或已被删除，请刷新列表后重试', 404, 'SORTING_BIN_NOT_FOUND')
  }
  for (const bin of bins) {
    assertBoundWarehouseInScope(scopeWarehouseIds, bin.warehouseId, '分拣格')
  }

  const printerByWarehouse = new Map()
  const jobIds = []
  let unprintableCount = 0
  let lastJob = null

  for (const bin of bins) {
    if (!printerByWarehouse.has(bin.warehouseId)) {
      printerByWarehouse.set(bin.warehouseId, await resolvePrinterForSortingBin(bin.warehouseId, scopeWarehouseIds))
    }
    const resolved = printerByWarehouse.get(bin.warehouseId)
    if (!resolved?.printerId) {
      unprintableCount += 1
      continue
    }
    const content = await renderSortingBinLabel(bin)
    const job = await printJobsCommand.create({
      printerId: resolved.printerId,
      warehouseId: bin.warehouseId,
      jobType: resolved.jobType,
      title: `分拣格条码 · ${bin.code}`,
      contentType: 'zpl',
      content,
      copies: 1,
      priority: 0,
      dispatchReason: resolved.dispatchReason || 'sorting_bin_label',
      refType: 'sorting_bin',
      refId: bin.id,
      refCode: bin.code,
      createdBy: userId,
      scopeWarehouseIds,
    })
    jobIds.push(Number(job.id))
    lastJob = job
  }

  const dispatchHint = lastJob ? await getDispatchHintForJob(lastJob.printerCode, lastJob.id) : null
  return {
    total: bins.length,
    queuedCount: jobIds.length,
    unprintableCount,
    jobIds,
    printerName: lastJob?.printerName ?? null,
    dispatchHint,
  }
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
