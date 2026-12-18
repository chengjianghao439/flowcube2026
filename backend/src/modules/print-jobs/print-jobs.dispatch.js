const { lifecycle } = require('../../utils/runtimeLifecycle')
const { recordReroute } = require('../../utils/runtimeStats')
const { withTransaction } = require('../../utils/tx')
const { createReroutePager, PAGE_SIZE } = require('./reroute-pager')
const { scopeFilter } = require('../../utils/warehouseScope')
const crypto = require('crypto')
const { requireClientIdentity } = require('../printers/print-client-auth')
const { MAX_CONTENT_BYTES, MAX_EXPANDED_BYTES } = require('./print-budget')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { listJobsByIds, findById } = require('./print-jobs.query')
const {
  STATUS,
  EXPIRE_MESSAGE,
  CLIENT_OFFLINE_MESSAGE,
  CONTAINER_VOID_MESSAGE,
  ttlMinutes,
  clientOfflineReclaimSeconds,
} = require('./print-jobs.status')

// 账号能查看多个仓也不能跨仓出纸。无仓记录兼容原流程，任意两个明确的归属都必须一致。
const SAME_WAREHOUSE = `(
  (j.warehouse_id IS NULL OR p.warehouse_id IS NULL OR j.warehouse_id=p.warehouse_id)
  AND (j.warehouse_id IS NULL OR pc.warehouse_id IS NULL OR j.warehouse_id=pc.warehouse_id)
  AND (p.warehouse_id IS NULL OR pc.warehouse_id IS NULL OR p.warehouse_id=pc.warehouse_id)
)`

// 打印调度当前为客户端轮询模式：桌面客户端通过 claimClientJobs() 领取 PENDING 任务。
// 本模块不提供实时推送通道，避免创建/重试路径误以为存在 push dispatch。
async function claimClientJobs({ identity, limit = 3, scopeWarehouseIds = null } = {}) {
  const { clientId: cid, credentialHash } = requireClientIdentity(identity)
  const n = Math.min(10, Math.max(1, Math.trunc(Number(limit) || 3)))

  const scope = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const printerScope = scopeFilter(scopeWarehouseIds, 'p.warehouse_id')
  const clientScope = scopeFilter(scopeWarehouseIds, 'pc.warehouse_id')

  // 无锁轻查：先验凭证有效再确认存在待打任务；无任务直接快返 []，避免每轮空转开事务与写 print_clients。
  const [[clientPrecheck]] = await pool.query(
    'SELECT client_id FROM print_clients WHERE client_id=? AND credential_hash=? AND revoked_at IS NULL',
    [cid, credentialHash],
  )
  if (!clientPrecheck) throw new AppError('打印工作站认证已失效', 401, 'PRINT_CLIENT_CREDENTIAL_INVALID')

  // 预检、锁内领取和提交后复核共用仓库及设备条件。
  const claimable = `FROM print_jobs j
     INNER JOIN printers p ON p.id = j.printer_id
     INNER JOIN print_clients pc ON pc.client_id = p.client_id
     WHERE j.status = ?
       AND j.package_label_invalidated_at IS NULL
       AND (j.expires_at IS NULL OR j.expires_at > NOW())
       AND p.status = 1
       AND p.client_id = ? AND ${SAME_WAREHOUSE}
       ${scope.sql} ${printerScope.sql} ${clientScope.sql}`
  const deviceParams = [cid, ...scope.params, ...printerScope.params, ...clientScope.params]
  const params = [STATUS.PENDING, ...deviceParams]
  const [[pendingHint]] = await pool.query(`SELECT j.id ${claimable} LIMIT 1`, params)
  if (!pendingHint) return []

  const conn = await pool.getConnection()
  let committed = false
  try {
    await conn.beginTransaction()
    const [[client]] = await conn.query(
      'SELECT client_id FROM print_clients WHERE client_id=? AND credential_hash=? AND revoked_at IS NULL FOR UPDATE',
      [cid, credentialHash],
    )
    if (!client) throw new AppError('打印工作站认证已失效', 401, 'PRINT_CLIENT_CREDENTIAL_INVALID')
    await conn.query(
      `UPDATE print_clients
       SET last_seen = NOW(), status = 1
       WHERE client_id = ?`,
      [cid],
    )

    const [rows] = await conn.query(
      `SELECT j.id, OCTET_LENGTH(j.content) AS content_bytes, j.copies
       ${claimable}
       ORDER BY j.priority DESC, j.id ASC
       LIMIT ?
       FOR UPDATE`,
      [...params, n],
    )
    const oversized = rows.filter(r => Number(r.content_bytes) > MAX_CONTENT_BYTES || Number(r.content_bytes) * Number(r.copies) > MAX_EXPANDED_BYTES)
    if (oversized.length) await conn.query("UPDATE print_jobs SET status=?, error_message='label render failed: PRINT_CONTENT_BUDGET_EXCEEDED', ack_token=NULL WHERE id IN (?) AND status=?", [STATUS.FAILED, oversized.map(r => r.id), STATUS.PENDING])
    const ids = rows.filter(r => !oversized.includes(r)).map((r) => Number(r.id)).filter(Boolean)
    if (!ids.length) {
      await conn.commit()
      return []
    }

    const jobsWithToken = ids.map((id) => ({
      id,
      ackToken: crypto.randomBytes(16).toString('hex'),
    }))

    const claimed = []
    for (const job of jobsWithToken) {
      const [result] = await conn.query(
        `UPDATE print_jobs
         SET status = ?, ack_token = ?, claimed_client_id = ?, claimed_credential_hash = ?, dispatched_at = NOW(), error_message = NULL,
             expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE)
         WHERE id = ? AND status = ?
           AND (expires_at IS NULL OR expires_at > NOW())`,
        [STATUS.PRINTING, job.ackToken, cid, credentialHash, ttlMinutes(), job.id, STATUS.PENDING],
      )
      if (result.affectedRows) claimed.push(job)
    }

    // 只占用本次领取连接。内容读取或组装异常时，整批仍可回滚为待领取。
    const claimedIds = claimed.map(job => job.id)
    const jobs = await listJobsByIds(claimedIds, { includeAckToken: true, exec: conn })
    const tokenMap = new Map(claimed.map((job) => [job.id, job.ackToken]))
    if (jobs.length !== claimed.length || new Set(jobs.map(job => job.id)).size !== claimed.length ||
        jobs.some(job => job.status !== STATUS.PRINTING || job.packageLabelInvalidatedAt ||
          !job.ackToken || tokenMap.get(job.id) !== job.ackToken)) {
      throw new AppError('打印任务状态或确认令牌已变化，请刷新后重试', 409, 'PRINT_JOB_STATE_CONFLICT')
    }

    await conn.commit()
    committed = true
    if (!jobs.length) return []
    // 释放行锁后箱贴可能已作废或领取已失效。只复核归属和令牌，不再读取大块打印内容。
    const [current] = await conn.query(
      `SELECT j.id, j.ack_token ${claimable}
       AND j.id IN (?) AND j.claimed_client_id = ? AND j.claimed_credential_hash = ?
       AND pc.credential_hash = ? AND pc.revoked_at IS NULL`,
      [STATUS.PRINTING, ...deviceParams, claimedIds, cid, credentialHash, credentialHash],
    )
    const valid = new Map(current.map(row => [Number(row.id), row.ack_token]))
    // 仅附上本服务的离线回收时长。领取期限仍以本次 dispatchedAt、expiresAt 为准。
    const offlineSeconds = clientOfflineReclaimSeconds()
    return jobs.filter(job => valid.get(job.id) === job.ackToken)
      .map(job => ({ ...job, clientOfflineReclaimSeconds: offlineSeconds }))
  } catch (e) {
    if (!committed) await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// `exec` 可选：默认 pool。事务内调用方**必须传 conn**，否则读不到本事务刚写的 job，
// `findById` 会抛 `PRINT_JOB_NOT_FOUND` 404（下面的 `if (!job)` 兜不住抛错）并把业务回滚。
// 打印机 / 打印客户端虽是参考数据，但**同一 conn 优先**：调用方已持事务连接时不再借 pool 的
// 第二条连接，避免自阻塞与读到旧快照。不传 `exec` 的旧调用仍是 pool，行为不变。
async function getDispatchHintForJob(printerCode, jobId, exec = pool) {
  const withClients = (code, message, onlineClients = 0, extra = {}) => ({
    code,
    message,
    onlineClients,
    sseClients: onlineClients,
    ...extra,
  })
  const jid = Number(jobId)
  if (!Number.isFinite(jid) || jid <= 0) {
    return withClients('unknown', '', 0)
  }
  let code = String(printerCode || '').trim()
  const job = await findById(jid, null, exec)
  if (!job) return withClients('unknown', '任务不存在', 0)
  if (!code) code = String(job.printerCode || '').trim()

  const st = Number(job.status)
  if (st === STATUS.PRINTING) {
    return withClients('dispatched', '任务处于打印中（例如已下发至外部集成），请等待核销', 0)
  }
  if (st === STATUS.DONE) {
    return withClients('done', '已完成', 0)
  }
  if (st === STATUS.FAILED) {
    return withClients(
      'failed',
      job.errorMessage ? String(job.errorMessage).slice(0, 200) : '打印失败',
      0,
    )
  }
  if (st === STATUS.AWAITING_PRINT) {
    return withClients('awaiting_print', '已登记待手动打印，点击打印按钮即可出纸', 0)
  }
  if (st !== STATUS.PENDING) return withClients('unknown', '', 0)

  // 同一 conn：调用方已经持着事务连接时不要再借 pool 的第二条连接，避免自阻塞与读到旧快照。
  const [[printer]] = await exec.query(
    `SELECT
        p.id,
        p.code,
        p.name,
        p.client_id,
        pc.status AS client_status,
        pc.last_seen,
        TIMESTAMPDIFF(SECOND, pc.last_seen, NOW()) AS seconds_since_seen
     FROM printers p
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     WHERE p.id = ?`,
    [job.printerId],
  )
  const secondsSinceSeen = Number(printer?.seconds_since_seen)
  const clientOnline =
    Number(printer?.client_status) === 1
    && Number.isFinite(secondsSinceSeen)
    && secondsSinceSeen >= 0
    && secondsSinceSeen <= 30
  const base = {
    printerId: job.printerId,
    printerCode: printer?.code ?? job.printerCode ?? null,
    printerName: printer?.name ?? job.printerName ?? null,
    clientId: printer?.client_id ?? null,
    clientOnline,
    clientLastSeen: printer?.last_seen ?? null,
  }
  if (!printer?.client_id) {
    return withClients(
      'client_not_bound',
      '任务已入队，请在连接打印机的电脑上打开「打印机管理」绑定打印机。',
      0,
      base,
    )
  }
  if (!clientOnline) {
    return withClients(
      'client_offline',
      '任务已入队，绑定打印机的桌面客户端当前离线。请启动连接该打印机的 极序 Flow 桌面端，客户端上线后会继续领取待派发任务。',
      0,
      base,
    )
  }
  return withClients(
    'waiting_client',
    '任务已入队，正在等待绑定打印机的桌面客户端领取。',
    1,
    base,
  )
}

async function expireStaleJobs() {
  const [r] = await pool.query(
    `UPDATE print_jobs
     SET status=?, error_message=?
     WHERE status IN (?, ?)
       AND expires_at IS NOT NULL
       AND expires_at < NOW()`,
    [STATUS.FAILED, EXPIRE_MESSAGE, STATUS.PENDING, STATUS.PRINTING],
  )
  return r.affectedRows ?? 0
}

/**
 * 容器被作废后（撤回收货等），终结其**尚未被领取**的打印任务。
 *
 * 为什么必须在撤回的同一事务里做：领取端 `claimClientJobs` 只看 print_jobs 自身状态与打印机
 * 归属，**不校验业务对象**。所以已入队的 PENDING 任务在容器作废后仍会被照常领取，打出指向
 * 已作废容器（qty=0）的标签——只堵「补打」入口挡不住这一半。
 *
 * 边界：
 * - **只动 PENDING**。PRINTING 的任务可能已经把标签打出来了，放回可领取只会造成重复出纸；
 *   与 `reclaimJobsFromOfflineClients` 的取舍一致（那里同样统一回收为 FAILED 而非 PENDING）。
 * - 复用 FAILED + `CONTAINER_VOID_MESSAGE`，**不新增终态**。
 * - 必须传调用方的事务连接：作废与终结要么一起生效，要么一起不发生。
 */
async function voidPendingPrintJobsForContainers(conn, containerIds) {
  const ids = [...new Set((containerIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0))]
  if (!ids.length) return 0
  const [result] = await conn.query(
    `UPDATE print_jobs
     SET status = ?, error_message = ?, ack_token = NULL
     WHERE ref_type = 'inventory_container'
       AND ref_id IN (?)
       AND status IN (?, ?)`,
    [STATUS.FAILED, CONTAINER_VOID_MESSAGE, ids, STATUS.PENDING, STATUS.AWAITING_PRINT],
  )
  return result.affectedRows ?? 0
}

/**
 * 回收「已被领取但客户端已失联」的打印中任务。
 *
 * 领取任务的桌面客户端断网 / 崩溃后，任务会一直挂在 PRINTING，原先要等满 TTL（默认 30 分钟）
 * 才被清扫。客户端心跳（print_clients.last_seen）能更早证明它不会再回来上报，据此提前回收。
 *
 * 统一回收为 FAILED 而非 PENDING：客户端失联前可能已经把标签打出来了，只是核销没送达；
 * 自动放回队列会让另一个客户端重复打印。置为失败交由人工确认后重试，与 TTL 清扫的取舍一致。
 */
async function reclaimJobsFromOfflineClients() {
  const seconds = clientOfflineReclaimSeconds()
  const [r] = await pool.query(
    `UPDATE print_jobs j
     INNER JOIN printers p ON p.id = j.printer_id
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     SET j.status = ?, j.error_message = ?, j.ack_token = NULL
     WHERE j.status = ?
       AND j.dispatched_at IS NOT NULL
       AND j.dispatched_at < DATE_SUB(NOW(), INTERVAL ? SECOND)
       AND (pc.last_seen IS NULL OR pc.last_seen < DATE_SUB(NOW(), INTERVAL ? SECOND))`,
    [STATUS.FAILED, CLIENT_OFFLINE_MESSAGE, STATUS.PRINTING, seconds, seconds],
  )
  return r.affectedRows ?? 0
}

async function upperJobId() {
  const [[row]] = await pool.query('SELECT CAST(COALESCE(MAX(id),0) AS CHAR) AS ceiling FROM print_jobs')
  return row.ceiling
}

async function waitingPage(after, ceiling) {
  // 先分批再过滤断点。按数值排序，游标跨 mysql2 边界以字符串传输，避免 BIGINT 截断。
  const [rows] = await pool.query(
    `SELECT j.dispatch_batch, CAST(MIN(j.id) AS CHAR) AS id,
            MIN(j.printer_id) AS printer_id, MIN(p.client_id) AS client_id
     FROM print_jobs j
     LEFT JOIN printers p ON p.id=j.printer_id
     LEFT JOIN print_clients pc ON pc.client_id=p.client_id
     WHERE j.status=0 AND j.claimed_client_id IS NULL AND j.dispatched_at IS NULL
       AND j.dispatch_reason IN ('binding','load_balance')
       AND (j.expires_at IS NULL OR j.expires_at>NOW())
       AND (NOT ${SAME_WAREHOUSE} OR p.status<>1 OR pc.last_seen IS NULL OR pc.revoked_at IS NOT NULL
            OR pc.last_seen<DATE_SUB(NOW(),INTERVAL 30 SECOND))
       AND EXISTS (
         SELECT 1 FROM printer_bindings b JOIN printers alt ON alt.id=b.printer_id AND alt.status=1
         JOIN print_clients other ON other.client_id=alt.client_id AND other.revoked_at IS NULL
         WHERE b.warehouse_id=j.warehouse_id AND b.print_type=j.job_type AND alt.id<>j.printer_id
           AND other.last_seen>=DATE_SUB(NOW(),INTERVAL 30 SECOND)
       )
     GROUP BY j.dispatch_batch,IF(j.dispatch_batch IS NULL,j.id,0)
     HAVING MIN(j.id)>CAST(? AS UNSIGNED) AND MIN(j.id)<=CAST(? AS UNSIGNED)
     ORDER BY MIN(j.id) LIMIT ?`,
    [after, ceiling, PAGE_SIZE + 1],
  )
  return rows
}

async function rerouteOne(item, outcome) {
  const { resolvePrinterForJob } = require('./print-dispatch')
  return withTransaction(async conn => {
    // 与 claim 一致，先锁原电脑再锁任务。否则领取持有打印机索引、改派持有主键时会互等。
    if (item.client_id != null) {
      await conn.query('SELECT client_id FROM print_clients WHERE client_id=? FOR UPDATE', [item.client_id])
    }
    const [rows] = await conn.query(
      `SELECT CAST(j.id AS CHAR) AS id,printer_id,warehouse_id,job_type,ref_type,ref_id,status,
              dispatch_reason,dispatched_at,claimed_client_id,expires_at<=NOW() AS expired
       FROM print_jobs j WHERE ${item.dispatch_batch != null ? 'dispatch_batch=?' : 'id=? AND dispatch_batch IS NULL'}
       ORDER BY j.id FOR UPDATE`, [item.dispatch_batch ?? item.id])
    const first = rows[0]
    if (!first || !rows.every(r => r.status === STATUS.PENDING && !r.expired && !r.dispatched_at && !r.claimed_client_id
      && (r.dispatch_reason === 'binding' || r.dispatch_reason === 'load_balance')
      && r.printer_id === item.printer_id && r.warehouse_id === first.warehouse_id && r.job_type === first.job_type)) return 0

    // 候选扫描后可能已纠正错仓。复查原机时不反向等待配置事务持有的打印机锁。
    try {
      const [[original]] = await conn.query(
        `SELECT p.client_id, p.status=1 AND pc.revoked_at IS NULL AND ${SAME_WAREHOUSE}
                AND pc.last_seen>=DATE_SUB(NOW(),INTERVAL 30 SECOND) AS usable
         FROM print_jobs j JOIN printers p ON p.id=j.printer_id
         LEFT JOIN print_clients pc ON pc.client_id=p.client_id
         WHERE j.id=? FOR SHARE NOWAIT`, [first.id])
      if (original?.usable || (original?.client_id ?? null) !== item.client_id) return 0
    } catch (error) {
      if (error.code === 'ER_LOCK_NOWAIT') return 0
      throw error
    }

    const target = await resolvePrinterForJob({ conn, warehouseId: first.warehouse_id, jobType: first.job_type,
      contentType: 'zpl', sources: rows, onlineOnly: true, lockTarget: true })
    if (!target.printerId || target.printerId === first.printer_id) {
      outcome.unmatched = !target.printerId && !target.targetChanged
      return 0
    }
    const [change] = await conn.query(
      `UPDATE print_jobs SET printer_id=?
       WHERE id IN (?) AND status=0 AND claimed_client_id IS NULL AND dispatched_at IS NULL
         AND (expires_at IS NULL OR expires_at>NOW())`,
      [target.printerId, rows.map(r => r.id)])
    if (change.affectedRows !== rows.length) throw new Error('改派批次状态已变化')
    return change.affectedRows
  }, { pool })
}

const rerouteWaitingJobs = createReroutePager({ upper: upperJobId, page: waitingPage, visit: rerouteOne, observe: recordReroute })

function startPrintJobSweeper() {
  if (process.env.DISABLE_PRINT_JOB_SWEEPER === '1') return
  const raw = Number(process.env.PRINT_JOB_SWEEP_MS)
  const ms = raw === 0 ? 0 : Number.isFinite(raw) && raw > 0 ? raw : 60_000
  if (ms <= 0) return
  let sweepTick = 0
  const PURGE_EVERY_TICKS = 15
  const tick = () => {
    const runPurge = sweepTick % PURGE_EVERY_TICKS === 0
    sweepTick += 1
    const expiry = expireStaleJobs().catch((e) => {
      logger.error(
        '打印任务过期扫描失败，队列可能存在卡住的 pending/printing 任务',
        e instanceof Error ? e : new Error(String(e)),
        { degradation: 'print_job_sweeper_failed' },
        'PrintJobs',
      )
    })
    const reclaim = reclaimJobsFromOfflineClients()
      .then((n) => {
        if (n > 0) {
          logger.warn(
            '已回收失联打印客户端占用的打印中任务',
            { reclaimed: n, degradation: 'print_client_offline_reclaim' },
            'PrintJobs',
          )
        }
      })
      .catch((e) => {
        logger.error(
          '失联打印客户端任务回收失败，队列可能存在长期卡在打印中的任务',
          e instanceof Error ? e : new Error(String(e)),
          { degradation: 'print_client_reclaim_failed' },
          'PrintJobs',
        )
      })
    const purge = runPurge
      ? purgeFinishedJobs()
          .then((n) => {
            if (n > 0) {
              logger.info('已清理历史打印任务', { purged: n, degradation: 'print_job_retention_purge' }, 'PrintJobs')
            }
          })
          .catch((e) => {
            logger.error(
              '历史打印任务清理失败（保留窗口内正常，不阻断调度）',
              e instanceof Error ? e : new Error(String(e)),
              { degradation: 'print_job_purge_failed' },
              'PrintJobs',
            )
          })
      : Promise.resolve()
    // 四项并行工作分别收尾，停机必须等在途改派完成。
    const reroute = rerouteWaitingJobs().catch(error => {
      const failures = error.errors
      logger.error('待打印批次改派失败', failures?.[0] ?? error,
        { failedBatches: failures?.length, degradation: 'print_job_reroute_failed' }, 'PrintJobs')
    })
    return Promise.allSettled([expiry, reclaim, purge, reroute])
  }
  lifecycle.startTask('print-job-sweeper', tick, ms, { immediate: true })
}

// 已完成、失败或已取消的历史打印任务，超过保留窗口（默认 30 天）后分批限流物理删除，防 print_jobs 无界增长与单次大删除打满云盘 IO。
// 幂等窗口（job_unique_key 活跃期唯一索引）只对未完成/近期任务有意义，过期任务删除不破坏幂等。
async function purgeFinishedJobs() {
  const raw = Number(process.env.PRINT_JOB_RETENTION_DAYS)
  const days = Number.isFinite(raw) && raw > 0 ? raw : 30
  const BATCH_SIZE = 500
  const MAX_BATCHES = 4
  const BUDGET_MS = 500
  const started = Date.now()
  let deleted = 0
  for (let batch = 0; batch < MAX_BATCHES && Date.now() - started < BUDGET_MS; batch++) {
    const [r] = await pool.query(
      `DELETE FROM print_jobs
       WHERE status IN (?, ?, ?)
         AND updated_at < DATE_SUB(NOW(), INTERVAL ? DAY)
       LIMIT ?`,
      [STATUS.DONE, STATUS.FAILED, STATUS.CANCELLED, days, BATCH_SIZE],
    )
    const affected = r.affectedRows ?? 0
    deleted += affected
    if (affected < BATCH_SIZE) break
  }
  return deleted
}

module.exports = {
  rerouteWaitingJobs,
  claimClientJobs,
  getDispatchHintForJob,
  expireStaleJobs,
  reclaimJobsFromOfflineClients,
  voidPendingPrintJobsForContainers,
  purgeFinishedJobs,
  startPrintJobSweeper,
}
