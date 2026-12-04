const { lockContainerReprintSource, identity } = require('./print-jobs.reprint-source')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { pool } = require('../../config/db')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { readLabelVariables, containerLabelVariables } = require('./labelVariables')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { resolvePrinterForJob } = require('./print-dispatch')
const { getLabelZplFromDefaultTemplate } = require('./labelZplTemplate')
const { renderLabelAsync } = require('./labelRasterService')
const { defaultLabelLayout } = require('./labelRasterDefaults')
const { create, createWithinTransaction } = require('./print-jobs.command')
const { findByIdWithExecutor } = require('./print-jobs.query')
const { beginReprintIntent, completeReprintIntent } = require('./print-jobs.reprint-intent')
const { getDispatchHintForJob } = require('./print-jobs.dispatch')

async function resolveLabelPrinterId(warehouseId, scopeWarehouseIds = null, db = pool) {
  const wh = Number(warehouseId)
  const scoped = Number.isFinite(wh) && wh > 0
  let scopeSql = scoped ? ' AND (warehouse_id IS NULL OR warehouse_id = ?)' : ''
  let scopeParams = scoped ? [wh] : []
  if (Array.isArray(scopeWarehouseIds)) {
    if (!scopeWarehouseIds.length) return null
    scopeSql += ' AND warehouse_id IN (?)'
    scopeParams = [...scopeParams, scopeWarehouseIds]
  }
  const code = (process.env.INBOUND_LABEL_PRINTER_CODE || process.env.PDA_LABEL_PRINTER_CODE || '').trim()
  if (code) {
    const [[byCode]] = await db.query(
      `SELECT id, code FROM printers WHERE code = ? AND status = 1 AND type = 1${scopeSql}`,
      [code, ...scopeParams],
    )
    if (byCode) return byCode.id
    logger.warn(`[print] 环境变量指定的标签机 code=${code} 不可用于当前仓库，将尝试使用同仓或全局标签机`, {}, 'PrintJobs')
  }
  const [[first]] = await db.query(
    `SELECT id, code FROM printers WHERE status = 1 AND type = 1${scopeSql}
     ORDER BY id ASC LIMIT 1`,
    scopeParams,
  )
  return first?.id ?? null
}

/**
 * 发起打印的那台桌面客户端名下的可用标签机。
 *
 * 用于「没有仓库归属」的打印（典型是商品标签：product_items 不属于任何仓库）。
 * 这类打印若只按绑定/负载解析，多仓库部署下会被派到别的仓库的机器上 —— 操作员在 A 仓点，
 * 纸从 B 仓出来。以发起请求的客户端为准最符合直觉，且不需要操作员做任何选择。
 * 同一客户端接多台标签机时，优先取配置了该用途绑定的那台。
 */
async function resolveClientPreferredPrinterId(clientId, printType, scopeWarehouseIds = null, db = pool) {
  const cid = String(clientId || '').trim()
  if (!cid) return null
  let whSql = ''
  const whParams = []
  if (Array.isArray(scopeWarehouseIds)) {
    if (!scopeWarehouseIds.length) return null
    whSql = ' AND p.warehouse_id IN (?)'
    whParams.push(scopeWarehouseIds)
  }
  const [[bound]] = await db.query(
    `SELECT p.id
     FROM printers p
     INNER JOIN printer_bindings b ON b.printer_id = p.id AND b.print_type = ?
     WHERE p.client_id = ? AND p.status = 1 AND p.type = 1${whSql}
     ORDER BY p.id ASC LIMIT 1`,
    [printType, cid, ...whParams],
  )
  if (bound?.id) return Number(bound.id)
  const [[any]] = await db.query(
    `SELECT p.id FROM printers p
     WHERE p.client_id = ? AND p.status = 1 AND p.type = 1${whSql}
     ORDER BY p.id ASC LIMIT 1`,
    [cid, ...whParams],
  )
  return any?.id != null ? Number(any.id) : null
}

async function resolveLabelPrinter({
  warehouseId,
  jobType,
  requireBinding = false,
  allowBindingFallback = true,
  preferClientId = null,
  scopeWarehouseIds = null,
  conn = null,
}) {
  const db = conn || pool
  if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.length) {
    return { printerId: null, dispatchReason: null }
  }
  if (preferClientId) {
    const byClient = await resolveClientPreferredPrinterId(preferClientId, jobType, scopeWarehouseIds, db)
    if (byClient) return { printerId: byClient, dispatchReason: 'client_local' }
  }
  const wh = warehouseId != null ? Number(warehouseId) : null
  const resolved = await resolvePrinterForJob({
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : undefined,
    jobType,
    contentType: 'zpl',
    requireBinding,
    allowBindingFallback,
    conn: db,
  })
  let printerId = resolved.printerId
  let dispatchReason = resolved.dispatchReason || 'fallback'
  if (printerId && Array.isArray(scopeWarehouseIds)) {
    const [[printerRow]] = await db.query('SELECT warehouse_id FROM printers WHERE id = ?', [printerId])
    if (!printerRow || printerRow.warehouse_id == null || !scopeWarehouseIds.map(Number).includes(Number(printerRow.warehouse_id))) {
      printerId = null
      dispatchReason = null
    }
  }
  if (!printerId && !requireBinding) {
    printerId = await resolveLabelPrinterId(wh, scopeWarehouseIds, db)
    dispatchReason = 'fallback'
  }
  return { printerId, dispatchReason }
}

async function buildLabelBody({ templateType, vars, conn = null }) {
  const content = (await getLabelZplFromDefaultTemplate(templateType, vars, conn || pool)) ?? (await renderLabelAsync({ layout: defaultLabelLayout(templateType), data: vars, preview: false })).zpl
  // 在已有渲染降级边界内检查，超预算也只留失败打印记录，不回滚收货/装箱。
  require('./print-budget').assertPrintBudget(content)
  return { contentType: 'zpl', content }
}

/** 幂等兜底时间窗（秒）：同一对象在窗口内重复入队会合并为同一个打印任务 */
function labelJobKeyBucketSeconds() {
  const n = Number(process.env.PRINT_LABEL_DEDUP_WINDOW_SECONDS)
  return Number.isFinite(n) && n > 0 ? n : 10
}

/**
 * 幂等键兜底：调用方未显式指定 jobUniqueKey 时，按「引用对象 + 时间窗」自动分桶去重。
 * 这样新增打印入口默认就能挡住连点 / 网络重试造成的重复出纸，而不必依赖各调用方自觉传 key。
 * 需要每次都新建任务的场景（人工补打）由调用方显式传入带唯一标识的 key 覆盖本默认值。
 */
function defaultLabelJobKey(kind, refId) {
  const id = Number(refId)
  if (!kind || !Number.isFinite(id) || id <= 0) return null
  return `${kind}:${id}:${Math.floor(Date.now() / (labelJobKeyBucketSeconds() * 1000))}`
}

/** 无可用打印机时的失败原因；与历史 TTL 超时文案一致，便于「超时待确认」筛选命中 */
const NO_PRINTER_REASON = 'no printer available'

/**
 * 无可用打印机时的打印记录（2026-09-14 用户规则：「只要发出打印任务都要记录」）。
 *
 * 不产生可打印任务、不占客户端队列：落一条失败记录，对象因此出现在打印记录页；
 * 打印机就绪后从那里补打即可。返回值带 `unprintable: true`，调用方据此区分
 * 「已排到打印机」与「只留了记录」，避免把没打出来的标签当成已提交打印。
 */
/** 渲染失败降级原因：与「无可用打印机」区分开，便于在打印记录页与日志里排查 */
function renderFailureReason(e) {
  const code = e?.code ? String(e.code) : 'LABEL_RENDER_FAILED'
  return `label render failed: ${code}`
}

async function recordUnprintableJob(createJob, fields) {
  // 支持传入非「无打印机」的降级原因（2026-09-18 审计 P1）：标签渲染/模板读取失败时
  // 必须降级为可补打的失败记录，而不是抛错把整笔业务事务一起回滚。
  const reason = fields.unprintableReason || NO_PRINTER_REASON
  const job = await createJob({
    printerId: null,
    warehouseId: fields.warehouseId,
    jobType: fields.jobType,
    title: fields.title,
    contentType: 'zpl',
    content: '',
    copies: 1,
    createdBy: fields.createdBy ?? null,
    requestPurpose: fields.requestPurpose ?? null,
    jobUniqueKey: fields.jobUniqueKey,
    refType: fields.refType ?? null,
    refId: fields.refId ?? null,
    refCode: fields.refCode ?? null,
    unprintableReason: reason,
  })
  if (!job) return null
  // createJob 命中幂等键时会返回**已存在的**任务（例如同一对象此前真的打过），
  // 那种情况必须原样返回——只有确实是这次落的「降级记录」才算 unprintable，
  // 否则会把一次真实打印误报成「没打印机、只留了记录」。
  const isDegradedRecord =
    job.printerId == null && Number(job.status) === 3 && String(job.errorMessage || '') === reason
  return isDegradedRecord ? { ...job, unprintable: true } : job
}

async function enqueueContainerLabelJob(payload) {
  const data = payload?.data
  if (!data?.container_code) return null
  const conn = payload?.conn || null
  const containerId =
    payload?.containerId != null && Number.isFinite(Number(payload.containerId)) ? Number(payload.containerId) : null
  const wh = payload.warehouseId != null ? Number(payload.warehouseId) : null
  const isPlasticBox = String(data.container_code || '').toUpperCase().startsWith('B')
  const createJob = conn ? createWithinTransaction.bind(null, conn) : create
  const { printerId, dispatchReason } = await resolveLabelPrinter({
    warehouseId: wh,
    jobType: 'container_label',
    conn,
  })
  if (!printerId) {
    return recordUnprintableJob(createJob, {
      warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
      jobType: 'container_label',
      title: `${isPlasticBox ? '塑料盒标' : '容器标'} ${data.container_code}`,
      refType: containerId ? 'inventory_container' : null,
      refId: containerId,
      refCode: data.container_code,
      createdBy: payload.createdBy ?? null,
      requestPurpose: payload.requestPurpose ?? null,
      jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('container_label', containerId),
    })
  }
  const source = containerId > 0 ? await readLabelVariables(isPlasticBox ? 9 : 6, { id: containerId, conn: conn || pool }) : null
  const vars = {
    ...(source?.vars || containerLabelVariables()),
    container_code: data.container_code,
    qty: data.qty,
  }
  // 只有调用方**显式带了商品名**才覆盖模板变量：否则会把 source.vars 里的真实商品名
  // 清成 null，打出没有品名的标签（还原整件路径此前就是这样传 null 的）。
  if (data.product_name != null) vars.product_name = data.product_name
  const jobFields = {
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
    jobType: 'container_label',
    title: `${isPlasticBox ? '塑料盒标' : '容器标'} ${data.container_code}`,
    refType: containerId ? 'inventory_container' : null,
    refId: containerId,
    refCode: data.container_code,
    createdBy: payload.createdBy ?? null,
    requestPurpose: payload.requestPurpose ?? null,
    jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('container_label', containerId),
  }
  let label
  try {
    label = await buildLabelBody({
      printerId,
      templateType: isPlasticBox ? 9 : 6,
      vars,
      conn,
    })
  } catch (e) {
    // 标签渲染/模板读取失败**不得回滚业务事务**（2026-09-18 审计 P1）：本函数的调用方是收货、
    // 容器拆分、退货上架——那些是「货已经动了」的事实记录，渲染只是打印系统可用性问题。
    // 原先渲染抛错（LABEL_RENDER_TIMEOUT/BUSY/FAILED、模板读取异常）会把整笔收货/拆分滚掉，
    // 实物已收、系统无记录，操作员必须重扫。现降级为可补打的失败记录（打印记录页可见可重打）。
    logger.warn('标签渲染失败，降级为无内容打印任务', {
      jobType: 'container_label',
      containerId,
      code: e?.code || null,
      message: e?.message || String(e),
    }, 'LabelRenderDegraded')
    return recordUnprintableJob(createJob, { ...jobFields, unprintableReason: renderFailureReason(e) })
  }
  return createJob({
    ...jobFields,
    printerId,
    dispatchReason,
    contentType: label.contentType,
    content: label.content,
    copies: 1,
  })
}

/**
 * 取货标签入队（批 B2）：为「扫盒取货」生成的独立取货码打一张标签。
 *
 * 与容器标签同构但有四处关键差别：
 *  1. `jobType='pick_label'` / `templateType=11`——**不得用库存标签（type 6）假充**；
 *  2. 变量取自**真实 PICK 扫码行**（`readLabelVariables(11, { id: scanLogId })`），
 *     而非容器 `remaining_qty`：发货/减量后容器余量会归 0，按余量取会把标签补打成「0 个」；
 *  3. `jobUniqueKey = pick_label:<scanLogId>`——同一次取货重放**不重复入队**；
 *  4. 无可用打印机与渲染失败都降级为**可补打失败记录**，**不回滚业务事务**（与容器标签同口径）。
 */
async function enqueuePickLabelJob(payload) {
  const data = payload?.data
  const scanLogId = payload?.scanLogId != null ? Number(payload.scanLogId) : null
  const containerId =
    payload?.containerId != null && Number.isFinite(Number(payload.containerId)) ? Number(payload.containerId) : null
  if (!Number.isFinite(scanLogId) || scanLogId <= 0) return null
  const conn = payload?.conn || null
  const wh = payload.warehouseId != null ? Number(payload.warehouseId) : null
  const createJob = conn ? createWithinTransaction.bind(null, conn) : create

  const { printerId, dispatchReason } = await resolveLabelPrinter({ warehouseId: wh, jobType: 'pick_label', conn })
  const jobFields = {
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
    jobType: 'pick_label',
    title: `取货标签 ${data?.container_code ?? ''}`.trim(),
    refType: containerId ? 'inventory_container' : null,
    refId: containerId,
    refCode: data?.container_code ?? null,
    createdBy: payload.createdBy ?? null,
    requestPurpose: payload.requestPurpose ?? null,
    // 同一次取货（同一 PICK 行）重放不重复出纸
    jobUniqueKey: payload.jobUniqueKey ?? `pick_label:${scanLogId}`,
  }
  if (!printerId) {
    return recordUnprintableJob(createJob, { ...jobFields })
  }

  // 变量读取**单独定界**：
  //  · **真实缺来源**（PICK 行查不到 ⇒ 返回 null）**算失败**：落一条可补打的失败记录（见下方分支）；
  //  · **读取异常**（查询/DB 错误）与渲染失败同口径 —— 降级为可补打失败记录，**不回滚业务事务**。
  let vars
  try {
    const source = await readLabelVariables(11, { id: scanLogId, conn: conn || pool })
    if (!source) {
      // 正常的新 PICK 行在**同一事务**内一定可读到；读不到属异常态（来源缺失）。
      // **不得**拿调用方兜底值打一张「缺数量、缺单号」的简化标签冒充成功——
      // 明确落一条可补打的失败记录，把问题暴露在打印记录页。
      return recordUnprintableJob(createJob, {
        ...jobFields,
        unprintableReason: 'pick_label source missing: PICK row not readable',
      })
    }
    vars = { ...source.vars }
  } catch (e) {
    logger.warn('取货标签变量读取失败，降级为无内容打印任务', {
      jobType: 'pick_label',
      scanLogId,
      code: e?.code || null,
      message: e?.message || String(e),
    }, 'LabelRenderDegraded')
    return recordUnprintableJob(createJob, { ...jobFields, unprintableReason: renderFailureReason(e) })
  }
  if (data?.container_code) vars.container_code = data.container_code

  let label
  try {
    label = await buildLabelBody({ printerId, templateType: 11, vars, conn })
  } catch (e) {
    logger.warn('取货标签渲染失败，降级为无内容打印任务', {
      jobType: 'pick_label',
      scanLogId,
      code: e?.code || null,
      message: e?.message || String(e),
    }, 'LabelRenderDegraded')
    return recordUnprintableJob(createJob, { ...jobFields, unprintableReason: renderFailureReason(e) })
  }
  return createJob({
    ...jobFields,
    printerId,
    dispatchReason,
    contentType: label.contentType,
    content: label.content,
    copies: 1,
  })
}

async function enqueueRackLabelJob(payload) {
  const rackId = payload?.rackId
  if (!rackId) return null
  let row
  let vars
  try {
    const source = await readLabelVariables(5, { id: rackId })
    row = source?.row
    vars = source?.vars
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR' || /Unknown column ['`]?barcode/i.test(String(e.message))) {
      throw new AppError('数据库缺少 warehouse_racks.barcode，请执行迁移 051_warehouse_racks_barcode.sql', 503, 'DB_CONFIG_MISSING')
    }
    throw e
  }
  if (!row || !row.barcode) return null
  const wh = row.warehouse_id != null ? Number(row.warehouse_id) : null
  const { printerId, dispatchReason } = await resolveLabelPrinter({
    warehouseId: wh,
    jobType: 'rack_label',
  })
  if (!printerId) return null
  const label = await buildLabelBody({
    printerId,
    templateType: 5,
    vars,
  })
  try {
    const job = await create({
      printerId,
      dispatchReason,
      warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
      jobType: 'rack_label',
      title: `货架标 ${row.barcode}`,
      contentType: label.contentType,
      content: label.content,
      copies: 1,
      createdBy: payload.createdBy ?? null,
      requestPurpose: payload.requestPurpose ?? null,
      jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('rack_label', rackId),
    })
    const dispatchHint = await getDispatchHintForJob(job.printerCode, job.id)
    return {
      id: job.id,
      printerCode: job.printerCode,
      printerName: job.printerName,
      dispatchHint,
      contentType: job.contentType,
      content: job.content,
    }
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR' || /Unknown column/i.test(String(e.message))) {
      throw new AppError('打印入库失败：数据库字段异常，请先执行迁移或联系管理员', 503, 'DB_CONFIG_MISSING')
    }
    throw e
  }
}

/**
 * 库位标签入队（warehouse_locations，条码 R+数字）。
 * 对照 enqueueRackLabelJob：同款 resolveLabelPrinter（按库位所属仓库解析）、
 * 默认分桶幂等键（location_label:<id>:<时间窗>）、模板 type 10（库位标签）。
 */
async function enqueueLocationLabelJob(payload) {
  const locationId = payload?.locationId
  if (!locationId) return null
  const source = await readLabelVariables(10, { id: locationId })
  const row = source?.row
  if (!row || !row.barcode) return null
  const wh = row.warehouse_id != null ? Number(row.warehouse_id) : null
  const { printerId, dispatchReason } = await resolveLabelPrinter({
    warehouseId: wh,
    jobType: 'location_label',
  })
  if (!printerId) return null
  const vars = source.vars
  const label = await buildLabelBody({
    printerId,
    templateType: 10,
    vars,
  })
  try {
    const job = await create({
      printerId,
      dispatchReason,
      warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
      jobType: 'location_label',
      title: `库位标 ${row.barcode}`,
      contentType: label.contentType,
      content: label.content,
      copies: 1,
      createdBy: payload.createdBy ?? null,
      requestPurpose: payload.requestPurpose ?? null,
      jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('location_label', locationId),
      refType: 'warehouse_location',
      refId: Number(locationId),
      refCode: row.barcode,
    })
    const dispatchHint = await getDispatchHintForJob(job.printerCode, job.id)
    return {
      id: job.id,
      printerCode: job.printerCode,
      printerName: job.printerName,
      dispatchHint,
      contentType: job.contentType,
      content: job.content,
    }
  } catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR' || /Unknown column/i.test(String(e.message))) {
      throw new AppError('打印入库失败：数据库字段异常，请先执行迁移或联系管理员', 503, 'DB_CONFIG_MISSING')
    }
    throw e
  }
}

async function enqueuePackageLabelJob(payload) {
  const packageId = payload?.packageId
  if (!packageId) return null
  const conn = payload?.conn || null
  const source = await readLabelVariables(7, { id: packageId, conn: conn || pool })
  const row = source?.row
  if (!row) return null

  const wh = row.warehouse_id != null ? Number(row.warehouse_id) : null
  const createJob = conn ? createWithinTransaction.bind(null, conn) : create
  const { printerId, dispatchReason } = await resolveLabelPrinter({
    warehouseId: wh,
    jobType: 'package_label',
    requireBinding: true,
    allowBindingFallback: false,
    conn,
  })
  if (!printerId) {
    return recordUnprintableJob(createJob, {
      warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
      jobType: 'package_label',
      title: `箱贴 ${row.barcode}`,
      refType: 'package',
      refId: Number(packageId),
      refCode: row.barcode,
      createdBy: payload.createdBy ?? null,
      requestPurpose: payload.requestPurpose ?? null,
      jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('package_label', packageId),
    })
  }
  const vars = source.vars
  const jobFields = {
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
    jobType: 'package_label',
    title: `箱贴 ${row.barcode}`,
    refType: 'package',
    refId: Number(packageId),
    refCode: row.barcode,
    createdBy: payload.createdBy ?? null,
    requestPurpose: payload.requestPurpose ?? null,
    jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('package_label', packageId),
  }
  let label
  try {
    label = await buildLabelBody({
      printerId,
      templateType: 7,
      vars,
      conn,
    })
  } catch (e) {
    // 同 enqueueContainerLabelJob：完成装箱是「箱已经装好了」的事实记录，渲染失败不得回滚它
    // （2026-09-18 审计 P1）。降级为可补打的失败记录，箱贴仍需在打印记录页可见。
    logger.warn('箱贴渲染失败，降级为无内容打印任务', {
      jobType: 'package_label',
      packageId: Number(packageId),
      code: e?.code || null,
      message: e?.message || String(e),
    }, 'LabelRenderDegraded')
    return recordUnprintableJob(createJob, { ...jobFields, unprintableReason: renderFailureReason(e) })
  }
  return createJob({
    ...jobFields,
    printerId,
    dispatchReason,
    contentType: label.contentType,
    content: label.content,
    copies: 1,
  })
}

/**
 * 电子面单入队（文档 06 · 5.3）——补上"正向入队"缺口。
 *
 * 平台取号成功后由**异步 worker（事务外）**调用，把平台返回的面单 ZPL 原样入队走现有 print_jobs 链。
 * 面单版式由快递平台决定，**不经本地模板**（不 buildLabelBody）。
 * 无面单机绑定时返回 null（跳过入队，取号仍算成功，之后可用 reprintLogisticsBarcode 补打），
 * 只使用明确配置的 waybill 用途绑定，不自动回退到普通标签机。
 * jobUniqueKey 默认 `waybill:<id>`，同运单重复入队幂等（活跃期唯一索引挡重复出纸）。
 */
async function enqueueWaybillLabelJob(payload) {
  const waybillId = Number(payload?.waybillId)
  const content = payload?.content
  if (!Number.isFinite(waybillId) || waybillId <= 0 || !content) return null
  const wh = payload.warehouseId != null ? Number(payload.warehouseId) : null
  const resolved = await resolvePrinterForJob({
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : undefined,
    jobType: 'waybill',
    contentType: 'zpl',
    requireBinding: true,
    allowBindingFallback: false,
  })
  const printerId = resolved?.printerId
  if (!printerId) {
    return recordUnprintableJob(create, {
      warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
      jobType: 'waybill',
      title: payload.title || `面单 ${waybillId}`,
      refType: 'waybill',
      refId: waybillId,
      refCode: payload.refCode ?? null,
      createdBy: payload.createdBy ?? null,
      requestPurpose: payload.requestPurpose ?? null,
      jobUniqueKey: payload.jobUniqueKey ?? `waybill:${waybillId}`,
    })
  }
  return create({
    printerId,
    dispatchReason: resolved.dispatchReason || 'fallback',
    warehouseId: Number.isFinite(wh) && wh > 0 ? wh : null,
    jobType: 'waybill',
    title: payload.title || `面单 ${waybillId}`,
    contentType: 'zpl',
    content,
    copies: 1,
    createdBy: payload.createdBy ?? null,
    requestPurpose: payload.requestPurpose ?? null,
    jobUniqueKey: payload.jobUniqueKey ?? `waybill:${waybillId}`,
    refType: 'waybill',
    refId: waybillId,
    refCode: payload.refCode ?? null,
  })
}

async function enqueueProductLabelJob(payload) {
  const productId = payload?.productId
  if (!productId) return null
  const source = await readLabelVariables(8, { id: productId })
  const row = source?.row
  if (!row) return null

  const scopeWarehouseIds = payload?.scopeWarehouseIds ?? null
  const scopedSingleWh = Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 1
    ? Number(scopeWarehouseIds[0])
    : null
  // 商品无仓库归属：优先派给发起请求的那台桌面客户端的打印机，避免跨仓库出纸；
  // 限仓账号额外限制在自身仓库范围内解析，防止跨仓出纸或落入不可见的全局队列。
  const { printerId, dispatchReason } = await resolveLabelPrinter({
    warehouseId: scopedSingleWh,
    jobType: 'product_label',
    preferClientId: payload?.preferClientId ?? null,
    scopeWarehouseIds,
  })
  if (!printerId) return null

  let resolvedWarehouseId = null
  if (Array.isArray(scopeWarehouseIds)) {
    const [[printerRow]] = await pool.query('SELECT warehouse_id FROM printers WHERE id = ?', [printerId])
    assertBoundWarehouseInScope(scopeWarehouseIds, printerRow?.warehouse_id ?? null, '打印机')
    resolvedWarehouseId = printerRow?.warehouse_id != null ? Number(printerRow.warehouse_id) : null
  }

  const vars = source.vars
  const label = await buildLabelBody({
    printerId,
    templateType: 8,
    vars,
  })

  const job = await create({
    printerId,
    dispatchReason,
    warehouseId: resolvedWarehouseId,
    scopeWarehouseIds,
    jobType: 'product_label',
    title: `商品标签 ${row.code}`,
    contentType: label.contentType,
    content: label.content,
    copies: 1,
    createdBy: payload.createdBy ?? null,
    requestPurpose: payload.requestPurpose ?? null,
    jobUniqueKey: payload.jobUniqueKey ?? defaultLabelJobKey('product_label', productId),
    refType: 'product',
    refId: Number(productId),
    refCode: row.code,
  })
  const dispatchHint = await getDispatchHintForJob(job.printerCode, job.id)
  return {
    id: job.id,
    printerCode: job.printerCode,
    printerName: job.printerName,
    dispatchHint,
    contentType: job.contentType,
    content: job.content,
  }
}

async function reprintInboundBarcode(recordId, { createdBy = null, scopeWarehouseIds = null, conn, requestId, recovery = false } = {}) {
  const id = Number(recordId)
  if (!Number.isFinite(id) || id <= 0) throw new AppError('入库条码不存在', 404, 'PRINT_BARCODE_RECORD_NOT_FOUND')
    // 状态校验与入队必须原子：否则会出现「读到时 ACTIVE → 撤回收货提交 → 这里才入队」，
    // 为已作废容器建出打印任务，而任务一旦入队就会被客户端照常领取、打出 qty=0 的作废标签。
    // 收货来源已由外层按任务→容器锁定；本函数复读已持有的容器锁，不取库存维度锁。
    // 刻意**不加库存维度锁**：单资源锁比多资源锁安全，加了反而开始与 putaway/void 争锁序。
    const [[row]] = await conn.query(
      `SELECT c.id, c.barcode, c.remaining_qty, c.warehouse_id, c.product_id,
              c.status AS container_status, c.container_type, c.source_ref_type, c.locked_by_task_id,
              EXISTS(SELECT 1 FROM print_jobs j WHERE j.ref_type = 'inventory_container' AND j.ref_id = c.id) AS has_print_job
       FROM inventory_containers c
       WHERE c.id = ? AND c.deleted_at IS NULL
       FOR UPDATE`,
      [id],
    )
    if (!row) throw new AppError('入库条码不存在', 404, 'PRINT_BARCODE_RECORD_NOT_FOUND')
    assertBoundWarehouseInScope(scopeWarehouseIds, row.warehouse_id, '入库条码')
    // 非唯一码不进打印记录：塑料盒自身的码是可复用的固定码（同一个盒子反复装不同货），
    // 它不该在打印历史里，也不该从这里补打——请在「塑料盒」页面重复打印。
    if (String(row.source_ref_type || '') === 'plastic_box_create') {
      throw new AppError('塑料盒条码不是唯一码，不在打印记录中；请在「塑料盒」页面重复打印', 400, 'PRINT_BARCODE_NOT_UNIQUE')
    }
    // 与补打中心列表同一口径：补打=重打，只对**有打印记录**的对象成立。从未打印过的容器
    // 不会被列表列出（2026-09-14 用户决定），也不能靠直接调接口凭空造任务；有效收货来源的历史恢复须显式使用 recovery 模式。
    if (!Number(row.has_print_job) && !recovery) {
      throw new AppError('该条码没有打印记录，无法普通补打；有效收货条码可在本页选择恢复收货标签', 400, 'PRINT_BARCODE_NO_PRINT_RECORD')
    }
    // 容器已作废（撤回收货等）不得补打：打出来的是 qty=0、指向已作废容器的无效标签，
    // 而该收货单通常会重新收货并生成新条码，两张码并存会互相混淆。
    // 业务边界（2026-09-27）：**只收紧 VOID**；EMPTY/待上架/待质检/拒收仍有实物，补打是正当需求。
    if (Number(row.container_status) === CONTAINER_STATUS.VOID) {
      throw new AppError('该库存条码已作废，不能再补打（货已撤回，重新收货会生成新条码）', 400, 'PRINT_BARCODE_CONTAINER_VOID')
    }
    // 按**来源用途**分派：扫盒取货生成的取货码必须补打**取货标签（pick_label / type 11）**，
    // 不能落回容器标签 `container_label`/type 6——那会把取货码打成库存标签，语义与版面都不对。
    if (String(row.source_ref_type || '') === 'plastic_box_pick') {
      // by-id 契约与入队**保持一致**：都按 **PICK 行 id** 取变量（数量取自真实 PICK 行，
      // **不是**容器余量——出库/减量后余量归 0，按余量取会把标签打成「0 个」）。
      //
      // 归属判定分两条路，都必须落在**确定的盒取货归属**上，绝不从同一容器的其它任务猜：
      //  ① **当前锁定于某任务**（`locked_by_task_id` 与上面同一条 `FOR UPDATE` 读出）：
      //     只在**那个任务**下找盒取货 PICK —— 进行中任务的正常补打。
      //  ② **未锁定**：必须同时满足「容器**已被扣空**（`EMPTY` 且余量 0）」+「该容器**唯一一条**
      //     盒取货 PICK、且其任务为**已出库终态**」才放行。这是取货标签的设计场景：货随任务出库、
      //     容器被扣空转 EMPTY 并解锁，但 PICK 行仍在，标签仍应按原取货量补打
      //     （B4 补充项：新 guard 曾把这条既有能力一并挡掉）。容器不是 EMPTY / 余量不为 0，
      //     说明它并非「已出库的取货码」，超出本分支的明确场景 ⇒ 拒绝，不靠它去覆盖其它状态。
      //
      // **不**只看容器历史的 `source_ref_type`——取消/归还后它仍是历史取货来源，但任务已取消，
      // 此时打出「取货标签」没有意义 ⇒ 明确拒绝（批 B4）。取消 / 进行中 / 多条候选 / 任务缺失
      // 一律拒绝：归属不确定时宁可不打。
      //
      // 与上方那条「**只收紧 VOID**、EMPTY 仍可补打」的既有边界的关系：那条说的是**通用库存标**
      // （EMPTY/待上架仍有实物，补打正当）；本分支是**取货标签**专用，额外要求「确定的任务归属」，
      // 是对取货标签的收紧，不扩大 VOID 边界。
      const pickSql = `SELECT sl.id, sl.task_id, wt.status AS task_status, wt.cancel_requested_at
           FROM scan_logs sl
           LEFT JOIN warehouse_tasks wt ON wt.id = sl.task_id
          WHERE sl.container_id = ?
            AND COALESCE(sl.scan_purpose, 1) = 1
            AND sl.source_container_id IS NOT NULL`
      let pickRow = null
      if (row.locked_by_task_id != null) {
        const [rows] = await conn.query(
          `${pickSql} AND sl.task_id = ? ORDER BY sl.id DESC`,
          [id, Number(row.locked_by_task_id)],
        )
        if (!rows.length) {
          throw new AppError(
            '该取货码的取货记录已不存在，无法补打这张标签。请核对实物取货码与所属任务；如确需标签，请重新取货后再补打。',
            409,
            'PICK_LABEL_SOURCE_MISSING',
          )
        }
        pickRow = rows[0]
      } else {
        // 未锁定：先要求「容器已被扣空」——`EMPTY(2)` 且余量 0。不满足说明这不是「已出库的取货码」，
        // 直接拒绝，不拿它去覆盖别的状态。
        const emptied = Number(row.container_status) === CONTAINER_STATUS.EMPTY && Number(row.remaining_qty) === 0
        let only = null
        if (emptied) {
          const [rows] = await conn.query(`${pickSql} ORDER BY sl.id ASC`, [id])
          // 多条候选 = 该容器跨越了多个任务，归属不确定 ⇒ 不猜
          only = rows.length === 1 ? rows[0] : null
        }
        if (only && Number(only.task_status) === WT_STATUS.SHIPPED && !only.cancel_requested_at) {
          pickRow = only
        } else {
          throw new AppError(
            '该取货码当前不属于任何进行中的任务，也没有唯一一条已出库的取货记录可以对应，无法补打取货标签。请核对实物与任务归属。',
            409,
            'PICK_LABEL_NOT_IN_TASK',
          )
        }
      }
      const pickJob = await enqueuePickLabelJob({
        conn,
        scanLogId: pickRow.id,
        containerId: id,
        warehouseId: row.warehouse_id != null ? Number(row.warehouse_id) : null,
        createdBy,
        requestPurpose: 'reprint',
        data: { container_code: row.barcode },
        jobUniqueKey: `manual_reprint:${requestId}:${id}`,
      })
      return pickJob
    }

    const [[product]] = await conn.query('SELECT name FROM product_items WHERE id = ?', [row.product_id])
    const job = await enqueueContainerLabelJob({
      conn,
      containerId: id,
      warehouseId: row.warehouse_id != null ? Number(row.warehouse_id) : null,
      data: {
        container_code: row.barcode,
        product_name: product?.name ?? null,
        qty: row.remaining_qty,
      },
      createdBy,
      requestPurpose: 'reprint',
      jobUniqueKey: `manual_reprint:${requestId}:${id}`,
    })
    return job
}

async function reprintOutboundBarcode(recordId, { createdBy, conn, requestId }) {
  const [[existing]] = await conn.query("SELECT id FROM print_jobs WHERE ref_type = 'package' AND ref_id = ? LIMIT 1", [recordId])
  if (!existing) throw new AppError('该箱贴没有打印记录，无法补打', 400, 'PRINT_BARCODE_NO_PRINT_RECORD')
  return enqueuePackageLabelJob({ conn, packageId: recordId, createdBy, requestPurpose: 'reprint', jobUniqueKey: `manual_reprint:${requestId}:${recordId}` })
}
async function reprintLogisticsBarcode(recordId, { createdBy, scopeWarehouseIds = null, conn, requestId }) {
  const job = await findByIdWithExecutor(conn, recordId)
  if (job.jobType !== 'waybill' && job.refType !== 'waybill') throw new AppError('该记录不是物流条码打印任务', 400, 'PRINT_BARCODE_CATEGORY_INVALID')
  if (!job.content || !String(job.content).trim()) {
    throw new AppError('该面单记录未保存可打印内容，请先配置面单打印机并在运单详情重新打印', 409, 'PRINT_WAYBILL_CONTENT_EMPTY')
  }
  let printerId = null
  let dispatchReason = 'manual_reprint'
  if (job.printerId) {
    const [[existingPrinter]] = await conn.query(
      'SELECT id, warehouse_id, status FROM printers WHERE id = ? AND deleted_at IS NULL',
      [job.printerId],
    )
    const inScope = existingPrinter && (!Array.isArray(scopeWarehouseIds) || (existingPrinter.warehouse_id != null && scopeWarehouseIds.includes(Number(existingPrinter.warehouse_id))))
    if (existingPrinter && Number(existingPrinter.status) === 1 && inScope) {
      printerId = Number(existingPrinter.id)
    }
  }
  if (!printerId) {
    const resolved = await resolvePrinterForJob({
      conn,
      jobType: 'waybill',
      contentType: job.contentType || 'zpl',
      warehouseId: job.warehouseId,
      requireBinding: true,
      allowBindingFallback: false,
    }).catch(() => null)
    if (resolved?.printerId) {
      const [[resolvedPrinter]] = await conn.query(
        'SELECT id, warehouse_id, status FROM printers WHERE id = ? AND deleted_at IS NULL',
        [resolved.printerId],
      )
      if (resolvedPrinter && Number(resolvedPrinter.status) === 1) {
        if (Array.isArray(scopeWarehouseIds)) {
          assertBoundWarehouseInScope(scopeWarehouseIds, resolvedPrinter.warehouse_id, '补打面单打印机')
        }
        printerId = Number(resolvedPrinter.id)
        dispatchReason = resolved.dispatchReason || 'manual_reprint'
      }
    }
  }
  if (!printerId) {
    throw new AppError('未找到可用的面单打印机，请先在打印配置中绑定当前仓库的面单打印机', 409, 'WAYBILL_PRINTER_UNAVAILABLE')
  }
  return createWithinTransaction(conn, {
    printerId, warehouseId: job.warehouseId, jobType: 'waybill', title: job.title,
    contentType: job.contentType, content: job.content, copies: job.copies || 1, createdBy,
    scopeWarehouseIds,
    requestPurpose: 'reprint', sourcePrintJobId: job.id,
    dispatchReason, refType: 'waybill', refId: job.refId, refCode: job.refCode,
    jobUniqueKey: `manual_reprint:${requestId}:${recordId}`,
  })
}
async function reprintBarcodeRecord({ category, recordId, createdBy = null, scopeWarehouseIds = null, requestKey, recovery = false } = {}) {
  const type = String(category || '').trim().toLowerCase(), id = Number(recordId)
  if (!['inbound', 'outbound', 'logistics'].includes(type)) throw new AppError('条码分类无效', 400, 'PRINT_BARCODE_CATEGORY_INVALID')
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('条码记录不存在', 404, 'PRINT_BARCODE_RECORD_NOT_FOUND')
  const conn = await pool.getConnection()
  try {
    // 渲染及回执读取应看到来源锁取得后的状态。
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    let source
    // 每次请求先锁定并核当前来源范围。箱贴保持任务→箱的既有锁序；不引入库存维度锁。
    if (type === 'inbound') {
      source = await lockContainerReprintSource(conn, id, scopeWarehouseIds, { recovery })
    } else if (type === 'outbound') {
      const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [id])
      if (peek) {
        const [[head]] = await conn.query('SELECT id, warehouse_id FROM warehouse_tasks WHERE id=? FOR UPDATE', [peek.warehouse_task_id])
        const [[pack]] = await conn.query('SELECT id,warehouse_task_id FROM packages WHERE id=? FOR UPDATE', [id])
        if (head && pack && Number(pack.warehouse_task_id) === Number(head.id)) source = head
      }
    } else {
      ;[[source]] = await conn.query('SELECT id, warehouse_id FROM print_jobs WHERE id=? FOR UPDATE', [id])
    }
    if (!source) throw new AppError('条码来源不存在', 404, 'PRINT_BARCODE_RECORD_NOT_FOUND')
    assertBoundWarehouseInScope(scopeWarehouseIds, source.warehouse_id, '补打来源')
    const intent = await beginReprintIntent(conn, { requestKey, userId: createdBy, action: 'print.barcodeReprint', resourceId: id, payload: { category: type, recordId: id, ...(recovery ? { recovery: true } : {}) }, scopeWarehouseIds, sourceIdentities: type === 'inbound' ? [identity(source)] : [] })
    if (intent.replay) { await conn.commit(); return intent.result }
    const execute = { inbound: reprintInboundBarcode, outbound: reprintOutboundBarcode, logistics: reprintLogisticsBarcode }[type]
    const job = await execute(id, { createdBy, scopeWarehouseIds, conn, requestId: intent.id, recovery })
    const dispatchHint = job && !job.unprintable ? await getDispatchHintForJob(job.printerCode, job.id, conn) : null
    const result = job && !job.unprintable ? { queued: true, ...job, dispatchHint, category: type, recordId: id, requestId: intent.id }
      : { queued: false, jobId: job ? Number(job.id) : null, printerCode: null, printerName: null, dispatchHint: null, category: type, recordId: id, requestId: intent.id }
    await completeReprintIntent(conn, intent, { resourceId: id, warehouseIds: [source.warehouse_id, ...(source.source_warehouse_id == null ? [] : [source.source_warehouse_id])], result })
    await conn.commit()
    return result
  } catch (error) { await conn.rollback(); throw error }
  finally { conn.release() }
}

module.exports = {
  enqueueContainerLabelJob,
  enqueuePickLabelJob,
  enqueueRackLabelJob,
  enqueueLocationLabelJob,
  enqueuePackageLabelJob,
  enqueueWaybillLabelJob,
  enqueueProductLabelJob,
  reprintBarcodeRecord,
}
