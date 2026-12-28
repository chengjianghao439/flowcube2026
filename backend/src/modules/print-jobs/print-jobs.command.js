const { pool } = require('../../config/db')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { resolvePrinterForJob, normalizeJobType } = require('./print-dispatch')
const { recordPrintSuccess, recordPrintFailure } = require('./printer-health')
const { appendInboundPrintEventByJob } = require('./print-jobs.helpers')
const { findById, findByIdWithExecutor } = require('./print-jobs.query')
const { SUPERSEDED, isLive, lockCurrentJobs, lockPrintJobs, retireReplacedJobs } = require('./print-jobs.recovery')
const { isPackageLabel, packageLabelBlockReason } = require('../packages/package-label')
const { assertPrintBudget } = require('./print-budget')
const { requireClientIdentity } = require('../printers/print-client-auth')
const {
  STATUS,
  MAX_RETRY,
  CONTAINER_VOID_MESSAGE,
  ttlMinutes,
  parsePriority,
} = require('./print-jobs.status')

async function findExistingActiveJob(exec, { jobUniqueKey, warehouseId, jobType }) {
  if (!jobUniqueKey) return null
  const [[dup]] = await exec.query(
    `SELECT id FROM print_jobs
     WHERE job_unique_key=? AND status IN (?,?,?,?)
       AND (warehouse_id <=> ?) AND (job_type <=> ?)
     ORDER BY id DESC LIMIT 1`,
    [jobUniqueKey, STATUS.PENDING, STATUS.PRINTING, STATUS.DONE, STATUS.AWAITING_PRINT, warehouseId, jobType],
  )
  if (!dup?.id) return null
  const job = await findByIdWithExecutor(exec, Number(dup.id))
  if (job.packageLabelInvalidatedAt) {
    throw new AppError('原箱贴已失效，请核对最新打印记录', 409, 'PRINT_JOB_STATE_CONFLICT')
  }
  return job
}

async function printOptionalSideEffect(sideEffectName, promise, meta = {}) {
  try {
    return await promise
  } catch (e) {
    logger.warn(
      '打印任务非阻断副作用失败，主打印状态已按主链推进',
      {
        sideEffectName,
        degradation: 'print_side_effect_failed',
        error: e?.message || String(e),
        ...meta,
      },
      'PrintJobs',
    )
    return null
  }
}

async function createRecord(exec, {
  printerId,
  warehouseId: warehouseIdIn,
  jobType: jobTypeIn,
  priority: priorityIn,
  jobUniqueKey: jobUniqueKeyRaw,
  dispatchReason: dispatchReasonIn,
  dispatchBatch = null,
  requestPurpose = null,
  sourcePrintJobId = null,
  refType: refTypeIn,
  refId: refIdIn,
  refCode: refCodeIn,
  templateId,
  title,
  contentType = 'html',
  content,
  copies = 1,
  createdBy,
  reloadAfterCreate = false,
  scopeWarehouseIds = null,
  pdaWarehouseId = null,
  // 2026-09-14：没有可用打印机时也要留一条打印记录（用户规则：「只要发出打印任务都要记录」）。
  // 这类记录不绑定打印机、直接置为失败并标注原因，对象因此出现在打印记录页，打印机就绪后补打。
  unprintableReason = null,
  // 2026-12-09：手动打印模式（status=4 AWAITING_PRINT）。业务动作只留待手动打印记录，
  // 桌面打印端不会自动领取，需用户点击打印按钮释放（或忘记点击时在补打中心补打）。
  manualHold = false,
}) {
  if (!content && !unprintableReason && !manualHold) throw new AppError('打印内容不能为空', 400, 'PRINT_CONTENT_REQUIRED')
  if (!title) throw new AppError('任务标题不能为空', 400, 'PRINT_TITLE_REQUIRED')
  // 桌面客户端物理打印目前只认 ZPL RAW（含 content_type 默认值 html 在内），
  // 其它格式一律在入队前直接拒绝，避免任务静默排队到 TTL 超时才发现根本打不通。
  if (!unprintableReason && !manualHold && String(contentType || '').trim().toLowerCase() !== 'zpl') {
    throw new AppError(
      '打印任务队列当前仅支持 ZPL（热敏标签直连打印），不支持 html/pdf 队列打印；如需打印单据请使用页面内浏览器打印或导出功能',
      400,
      'PRINT_CONTENT_TYPE_UNSUPPORTED',
    )
  }

  if (requestPurpose !== null && !['initial', 'reprint'].includes(requestPurpose)) {
    throw new AppError('打印请求目的无效', 400, 'PRINT_REQUEST_METADATA_INVALID')
  }
  if (sourcePrintJobId !== null && (!Number.isSafeInteger(sourcePrintJobId) || sourcePrintJobId <= 0)) {
    throw new AppError('来源打印记录无效', 400, 'PRINT_REQUEST_METADATA_INVALID')
  }

  if (typeof copies !== 'number' || !Number.isInteger(copies) || copies < 1 || copies > 100) {
    throw new AppError('打印份数必须为 1–100 的整数', 400, 'PRINT_COPIES_INVALID')
  }
  if (!unprintableReason && content) assertPrintBudget(content, copies)

  const jobUniqueKey = jobUniqueKeyRaw != null ? String(jobUniqueKeyRaw).trim() || null : null
  if (jobUniqueKey && jobUniqueKey.length > 160) {
    throw new AppError('jobUniqueKey 长度不能超过 160', 400, 'PRINT_JOB_UNIQUE_KEY_TOO_LONG')
  }

  const priority = parsePriority(priorityIn)
  const jobTypeNorm = normalizeJobType(jobTypeIn, contentType)
  const refType = refTypeIn != null ? String(refTypeIn).trim() || null : null
  const refId = refIdIn != null && refIdIn !== '' && Number.isFinite(Number(refIdIn)) ? Number(refIdIn) : null
  const refCode = refCodeIn != null ? String(refCodeIn).trim() || null : null
  const warehouseId =
    warehouseIdIn != null && warehouseIdIn !== '' && Number.isFinite(Number(warehouseIdIn))
      ? Number(warehouseIdIn)
      : (pdaWarehouseId != null ? Number(pdaWarehouseId) : null)

  if (pdaWarehouseId != null && warehouseId != null && warehouseId !== Number(pdaWarehouseId)) {
    throw new AppError('设备绑定仓库与打印任务仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
  }
  assertBoundWarehouseInScope(scopeWarehouseIds, warehouseId, '打印任务')

  if (jobUniqueKey) {
    const existing = await findExistingActiveJob(exec, {
      jobUniqueKey,
      warehouseId,
      jobType: jobTypeNorm,
    })
    if (existing) return existing
  }

  const explicitPrinter =
    printerId != null &&
    printerId !== '' &&
    Number.isFinite(Number(printerId)) &&
    Number(printerId) > 0

  let resolvedId = explicitPrinter ? Number(printerId) : null
  let dispatchReason = 'explicit'

  if (unprintableReason) {
    resolvedId = null
    dispatchReason = 'no_printer'
  } else if (manualHold && !explicitPrinter) {
    resolvedId = null
    dispatchReason = 'manual_hold'
  } else if (!explicitPrinter) {
    const r = await resolvePrinterForJob({
      warehouseId: warehouseId ?? undefined,
      jobType: jobTypeNorm,
      conn: exec, scopeWarehouseIds,
      contentType,
    })
    resolvedId = r.printerId
    dispatchReason = r.dispatchReason || 'fallback'
  }
  if (dispatchReasonIn) dispatchReason = String(dispatchReasonIn)

  if (!unprintableReason && !manualHold && !resolvedId) {
    throw new AppError('无法分配打印机：请指定 printerId，或传入 warehouseId 并配置打印机用途绑定', 400, 'PRINT_PRINTER_ASSIGNMENT_REQUIRED')
  }

  if (resolvedId) {
    const [[printer]] = await exec.query('SELECT id, code, status, warehouse_id FROM printers WHERE id=?', [resolvedId])
    if (!printer) throw new AppError('打印机不存在', 404, 'PRINT_PRINTER_NOT_FOUND')
    assertBoundWarehouseInScope(scopeWarehouseIds, printer.warehouse_id, '打印机')
    if (pdaWarehouseId != null && printer.warehouse_id != null && Number(printer.warehouse_id) !== Number(pdaWarehouseId)) {
      throw new AppError('设备绑定仓库与打印机所在仓库不一致', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (warehouseId && printer.warehouse_id && Number(printer.warehouse_id) !== warehouseId) {
      throw new AppError('所选打印机不属于任务仓库', 403, 'PRINT_WAREHOUSE_MISMATCH')
    }
  }
  const jobStatus = manualHold ? STATUS.AWAITING_PRINT : (unprintableReason ? STATUS.FAILED : STATUS.PENDING)
  const jobError = manualHold ? null : (unprintableReason ? String(unprintableReason).slice(0, 500) : null)

  const ttl = ttlMinutes()
  let reason = null, prior
  // 手动打印入口共用业务对象锁。不同账号给同一标签提交不同请求键时，不能再建第二条在途任务。
  if (exec !== pool && refId && refType && requestPurpose === 'reprint' && !manualHold
      && (jobUniqueKey?.startsWith('manual_reprint:') || jobUniqueKey?.startsWith('package_label:'))) {
    const ref = { ref_type: refType, ref_id: refId, job_type: jobTypeNorm, warehouse_id: warehouseId }
    const current = await lockCurrentJobs(exec, [ref])
    prior = current(ref)
    reason = !prior ? '恢复标签' : prior.status === STATUS.FAILED ? '打印失败后补打' : '人工追加标签'
    if (isLive(prior)) {
      await retireReplacedJobs(exec, [prior])
      return findByIdWithExecutor(exec, prior.id)
    }
    if (prior?.status === STATUS.AWAITING_PRINT && !unprintableReason) {
      await exec.query(
        `UPDATE print_jobs SET printer_id=?,dispatch_reason=?,dispatch_batch=?,content_type=?,content=?,status=?,
          job_type=COALESCE(job_type, ?),error_message=NULL,expires_at=DATE_ADD(NOW(),INTERVAL ? MINUTE)
         WHERE id=? AND status=?`,
        [resolvedId, dispatchReason, dispatchBatch, contentType, content, STATUS.PENDING, jobTypeNorm, ttl, prior.id, STATUS.AWAITING_PRINT])
      await retireReplacedJobs(exec, [prior])
      return findByIdWithExecutor(exec, prior.id)
    }
  }
  let r
  try {
    ;[r] = await exec.query(
      `INSERT INTO print_jobs (printer_id, template_id, title, content_type, content, copies, priority, job_type, warehouse_id, job_unique_key, dispatch_reason, ref_type, ref_id, ref_code, created_by, request_purpose, created_by_name, source_print_job_id, status, error_message, reprint_reason, dispatch_batch, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT u.real_name FROM sys_users u WHERE u.id=?),?,?,?,?,?,${manualHold ? 'NULL' : 'DATE_ADD(NOW(), INTERVAL ? MINUTE)'})`,
      [
        resolvedId,
        templateId || null,
        title,
        contentType,
        content || '',
        copies,
        priority,
        jobTypeNorm,
        warehouseId,
        jobUniqueKey,
        dispatchReason,
        refType,
        refId,
        refCode,
        createdBy || null,
        requestPurpose,
        createdBy || null,
        sourcePrintJobId,
        jobStatus,
        jobError,
        reason,
        dispatchBatch,
        ...(manualHold ? [] : [ttl]),
      ],
    )
  } catch (err) {
    if (err?.code === 'ER_DUP_ENTRY' && jobUniqueKey) {
      const existing = await findExistingActiveJob(exec, {
        jobUniqueKey,
        warehouseId,
        jobType: jobTypeNorm,
      })
      if (existing) return existing
      throw new AppError('打印任务幂等冲突，请刷新后重试', 409, 'IDEMPOTENCY_CONFLICT')
    }
    throw err
  }
  const insertId = r.insertId != null ? Number(r.insertId) : NaN
  if (!Number.isFinite(insertId) || insertId <= 0) {
    throw new AppError('创建打印任务失败（无法解析任务 ID）', 500, 'PRINT_JOB_CREATE_FAILED')
  }
  if (prior && jobStatus === STATUS.PENDING) await retireReplacedJobs(exec, [{ ...prior, id: insertId }])
  const job = await findByIdWithExecutor(exec, insertId)

  return reloadAfterCreate ? findById(insertId) : job
}

async function create(args) {
  if (args.rawRequest) return require('./print-jobs.raw').createRawRecord(args)
  return createRecord(pool, {
    ...args,
    reloadAfterCreate: true,
  })
}

async function createWithinTransaction(conn, args) {
  return createRecord(conn, {
    ...args,
    reloadAfterCreate: false,
  })
}

async function assertQueueReady({
  warehouseId,
  jobType,
  contentType = 'zpl',
  requireClientOnline = true,
}) {
  const resolved = await resolvePrinterForJob({
    warehouseId,
    jobType,
    contentType,
  })
  if (!resolved?.printerId) {
    throw new AppError('未找到可用打印机，请先在打印机管理中绑定对应用途', 409, 'PRINT_BINDING_MISSING')
  }

  const [[printer]] = await pool.query(
    `SELECT
        p.id,
        p.name,
        p.code,
        p.status,
        p.client_id,
        pc.status AS client_status,
        pc.last_seen,
        TIMESTAMPDIFF(SECOND, pc.last_seen, NOW()) AS seconds_since_seen
     FROM printers p
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     WHERE p.id = ?`,
    [resolved.printerId],
  )
  if (!printer || Number(printer.status) !== 1) {
    throw new AppError('打印机未启用，请先检查打印机状态', 409, 'PRINT_PRINTER_DISABLED')
  }
  if (requireClientOnline && !printer.client_id) {
    throw new AppError('请在连接打印机的电脑上打开「打印机管理」绑定打印机和用途', 409, 'PRINT_CLIENT_NOT_BOUND')
  }

  const secondsSinceSeen = Number(printer.seconds_since_seen)
  const clientOnline =
    Number(printer.client_status) === 1
    && Number.isFinite(secondsSinceSeen)
    && secondsSinceSeen >= 0
    && secondsSinceSeen <= 30

  if (requireClientOnline && !clientOnline) {
    throw new AppError('打印客户端离线，请在连接打印机的 极序 Flow 桌面端重新上线后再继续', 409, 'PRINT_CLIENT_OFFLINE')
  }

  return {
    printerId: Number(printer.id),
    printerCode: printer.code,
    printerName: printer.name,
    clientId: printer.client_id,
    clientOnline,
    clientLastSeen: printer.last_seen,
  }
}

async function complete(id, { ackToken } = {}, scopeWarehouseIds = null, identity) {
  const { clientId, credentialHash } = requireClientIdentity(identity)
  const job = await findById(id, scopeWarehouseIds)
  const token = String(ackToken || '').trim()
  if (!token) {
    throw new AppError('打印确认令牌无效或缺失', 400, 'PRINT_ACK_TOKEN_INVALID')
  }

  const [[latRow]] = await pool.query(
    `SELECT printer_id,
            TIMESTAMPDIFF(MICROSECOND, dispatched_at, NOW()) / 1000 AS latency_ms
     FROM print_jobs WHERE id=? AND dispatched_at IS NOT NULL`,
    [id],
  )
  const latencyMs =
    latRow && latRow.latency_ms != null && Number(latRow.latency_ms) > 0
      ? Number(latRow.latency_ms)
      : null

  const [ur] = await pool.query(
    `UPDATE print_jobs
     SET status=?, error_message=NULL, ack_token=NULL, acknowledged_at=NOW()
     WHERE id=? AND status=? AND ack_token=? AND claimed_client_id=? AND claimed_credential_hash=?
       AND EXISTS (SELECT 1 FROM print_clients pc WHERE pc.client_id=? AND pc.credential_hash=? AND pc.revoked_at IS NULL)`,
    [STATUS.DONE, id, STATUS.PRINTING, token, clientId, credentialHash, clientId, credentialHash],
  )
  if (!ur.affectedRows) {
    throw new AppError('打印任务状态或确认令牌已变化，请刷新后重试', 409, 'PRINT_JOB_STATE_CONFLICT')
  }
  await printOptionalSideEffect('appendInboundPrintEvent:complete', appendInboundPrintEventByJob(
    job,
    'print_completed',
    '库存条码打印成功',
    job.refCode ? `库存条码 ${job.refCode} 已打印` : '库存条码已打印',
    { printJobId: job.id, barcode: job.refCode || null },
  ), { printJobId: job.id, refCode: job.refCode || null })
  if (latRow?.printer_id && latencyMs != null) {
    await printOptionalSideEffect(
      'recordPrintSuccess',
      recordPrintSuccess(latRow.printer_id, latencyMs),
      { printJobId: job.id, printerId: latRow.printer_id, latencyMs },
    )
  }
  return findById(id, scopeWarehouseIds)
}

async function completeLocalDesktop(id, scopeWarehouseIds = null, body = {}, identity) {
  return complete(id, body, scopeWarehouseIds, identity)
}

async function fail(id, { ackToken, errorMessage } = {}, scopeWarehouseIds = null, identity) {
  const { clientId, credentialHash } = requireClientIdentity(identity)
  // 设备改仓后仍将故障计入实际承印设备，返回工作站的详情另外按当前权限过滤。
  const job = await findByIdWithExecutor(pool, id)
  assertBoundWarehouseInScope(scopeWarehouseIds, job.warehouseId, '打印任务')
  if (typeof ackToken !== 'string' || !ackToken.trim()) {
    throw new AppError('缺少本次领取令牌，无法标记打印失败', 400, 'PRINT_ACK_TOKEN_REQUIRED')
  }
  const retryCount = Math.min(Number(job.retryCount || 0) + 1, MAX_RETRY)

  const msg = errorMessage || '未知错误'
  const [ur] = await pool.query(
    `UPDATE print_jobs
     SET status=?, retry_count=?, error_message=?, ack_token=NULL, dispatched_at=NULL
     WHERE id=? AND status=? AND ack_token=? AND claimed_client_id=? AND claimed_credential_hash=?
       AND EXISTS (SELECT 1 FROM print_clients pc WHERE pc.client_id=? AND pc.credential_hash=? AND pc.revoked_at IS NULL)`,
    [STATUS.FAILED, retryCount, msg, id, STATUS.PRINTING, ackToken, clientId, credentialHash, clientId, credentialHash],
  )
  if (!ur.affectedRows) {
    throw new AppError('打印任务状态已变化，无法标记失败', 409, 'PRINT_JOB_STATE_CONFLICT')
  }
  await printOptionalSideEffect(
    'recordPrintFailure',
    recordPrintFailure(job.printerId),
    { printJobId: job.id, printerId: job.printerId },
  )
  await printOptionalSideEffect('appendInboundPrintEvent:fail', appendInboundPrintEventByJob(
    job,
    'print_failed',
    '库存条码打印失败',
    msg,
    { printJobId: job.id, barcode: job.refCode || null, retryCount },
  ), { printJobId: job.id, nextStatus: STATUS.FAILED, retryCount })
  return findById(id, scopeWarehouseIds)
}

async function retry(id, scopeWarehouseIds = null, context = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    let intent
    if (context.requestKey) {
      const { beginIssue, RETRY } = require('./print-jobs.issue')
      intent = await beginIssue(conn, RETRY, [id], { ...context, scopeWarehouseIds })
    }
    const [job] = await lockPrintJobs(conn, [id], scopeWarehouseIds, null, { readSortingBin: !intent?.replay })
    if (!job) throw new AppError('打印任务不存在', 404, 'PRINT_JOB_NOT_FOUND')
    if (intent?.replay) {
      await conn.commit()
      return { ...intent.replay, replayed: true }
    }
    if (job.status !== STATUS.FAILED || job.dispatch_reason === SUPERSEDED || (job.current && job.current.id !== job.id)) {
      throw new AppError('打印任务状态或来源已变化，无法重试', 409, 'PRINT_JOB_STATE_CONFLICT')
    }
    if (job.ref_type === 'sorting_bin' && job.sortingBinCode != null) {
      // 旧任务的 ref_code 已经去过空白，不能依赖它证明原格号可扫码。
      require('../sorting-bins/sorting-bins.code').assertSortingBinCode(job.sortingBinCode)
    }
    const { source } = job
    if (job.error_message === CONTAINER_VOID_MESSAGE || (job.ref_type === 'inventory_container' &&
        (!source || Number(source.status) === CONTAINER_STATUS.VOID))) {
      throw new AppError('原库存条码已作废或删除，无法重试', 409, 'PRINT_BARCODE_CONTAINER_VOID')
    }
    if (job.ref_type === 'package') {
      const reason = isPackageLabel(job)
        ? packageLabelBlockReason(source?.status, job.package_label_invalidated_at)
        : !source || Number(source.status) === 3 ? '箱子已作废或删除，无法重试' : null
      if (reason) throw new AppError(reason, 409, 'PRINT_JOB_STATE_CONFLICT')
    }
    if (!job.printer_id || !String(job.content || '').trim()) {
      throw new AppError('缺少打印机或打印内容，请从原单据重新补打', 409, 'PRINT_JOB_UNPRINTABLE')
    }
    // 已持有来源和任务锁。复核本次重试的实际目标，不反向等待正在改绑的打印机。
    const [[printer]] = await conn.query('SELECT warehouse_id FROM printers WHERE id=? FOR SHARE NOWAIT', [job.printer_id])
    if (!printer) throw new AppError('原打印机已不存在，请从原单据重新补打', 409, 'PRINT_JOB_UNPRINTABLE')
    assertBoundWarehouseInScope(scopeWarehouseIds, printer.warehouse_id, '打印机')
    if (printer.warehouse_id != null && job.warehouse_id != null && Number(printer.warehouse_id) !== Number(job.warehouse_id)) {
      throw new AppError('原打印机不属于任务仓库，请从原单据重新补打', 403, 'PRINT_WAREHOUSE_MISMATCH')
    }
    if (isPackageLabel(job)) {
      const target = await resolvePrinterForJob({
        conn, warehouseId: job.warehouse_id, jobType: job.job_type, scopeWarehouseIds, pinnedId: job.printer_id, sources: [job],
      })
      if (!target.printerId) throw new AppError('原打印机已无法打印该箱贴，请从原单据重新补打', 409, 'PRINT_JOB_UNPRINTABLE')
    }
    await conn.query(
      `UPDATE print_jobs SET status=?, retry_count=0, error_message=NULL, ack_token=NULL, dispatched_at=NULL,
       job_type=COALESCE(job_type, ?),
       expires_at=DATE_ADD(NOW(), INTERVAL ? MINUTE) WHERE id=? AND status=?`,
      [STATUS.PENDING, job.job_type, ttlMinutes(), id, STATUS.FAILED],
    )
    await retireReplacedJobs(conn, [job.current])
    const result = await findById(id, scopeWarehouseIds, conn)
    if (intent) await intent.finish([{ id, warehouseId: result.warehouseId, jobId: id }])
    await conn.commit()
    if (job.ref_type === 'inventory_container' && source?.inbound_task_id) {
      try { require('../fulfillment/fulfillment.refresh').notifyFulfillment('inbound', Number(source.inbound_task_id)) } catch {}
    }
    return result
  } catch (error) {
    await conn.rollback()
    if (error.code === 'ER_LOCK_NOWAIT') throw new AppError('打印机配置正在变更，请稍后重试', 409, 'PRINT_JOB_STATE_CONFLICT')
    if (error.code === 'ER_DUP_ENTRY') throw new AppError('已有相同来源的有效打印任务，请核对打印记录', 409, 'PRINT_JOB_STATE_CONFLICT')
    throw error
  } finally { conn.release() }
}

module.exports = {
  create,
  assertQueueReady,
  complete,
  completeLocalDesktop,
  fail,
  retry,
  createWithinTransaction,
  STATUS,
  MAX_RETRY,
}
