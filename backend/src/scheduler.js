/**
 * 极序 Flow 定时任务调度器
 */

const { lifecycle } = require('./utils/runtimeLifecycle')
const { startCleanupSweeper } = require('./utils/operationRequest')
const { pool } = require('./config/db')
const { cleanupRetentionRows } = require('./utils/retentionCleanup')
const { WT_STATUS_TERMINAL } = require('./constants/warehouseTaskStatus')

const RETENTION_INTERVAL_MS = 15 * 60 * 1000
const logger = require('./utils/logger')
const { beijingTodayYmd } = require('./utils/backendTime')
const { runWithRequestContext } = require('./utils/requestContext')
const { runFetchWaybills, runTrackWaybills } = require('./modules/logistics/logistics.worker')
const { cleanupSessionFamilies } = require('./modules/auth/sessionFamilies')

const num = (name, def) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : def
}
const bool = (name, def) => {
  const raw = String(process.env[name] || '').trim().toLowerCase()
  if (!raw) return def
  return ['1', 'true', 'yes', 'on'].includes(raw)
}

/**
 * 事务外异步 worker 的通用启动器：带"上一轮未跑完就跳过本轮"的重入保护，
 * 避免慢平台/长队列时多轮任务叠加。worker 自身已捕获异常，这里再兜一层。
 * 2026-08-22 加固：每轮 tick 注入 scheduler:<name> 的 requestId 上下文，
 * 让 worker 内所有 logger 输出可追溯到具体调度任务。
 */
function startWorker(name, fn, intervalMs, options = {}) {
  lifecycle.startTask(`scheduler:${name}`, () => runWithRequestContext({ requestId: `scheduler:${name}` }, fn), intervalMs, {
    ...options,
    onError: e => logger.error(`[scheduler] ${name} 执行异常`, e, {}, 'Scheduler'),
  })
}

const {
  PROTECTED_PROPOSAL_SQL,
  ALIASED_PROTECTED_PROPOSAL_SQL,
} = require('./modules/assistant/proposal-status-sql')

/**
 * 清理软删超期的小满会话（F16）：
 * - 单批小额删除（默认消息 500 条 / 提案 200 条），遵循低 IO 约束；
 * - 绝不删除仍在执行或待核对结果（含旧版误记 failed）的提案；
 * - 仅在消息与提案全部清零后才删除父级 ai_sessions，避免超过 200 条提案时留下孤儿提案。
 */
async function cleanupStaleDeletedAiSessions(dbPool, {
  ttlDays = 30,
  sessionBatchSize = 50,
  messageBatchSize = 500,
  proposalBatchSize = 200,
} = {}) {
  // 跳过「仅剩受保护提案、已无可删提案」的会话，避免前 50 条受保护会话长期占满批次、
  // 导致第 51 条起已过期的可清理会话永远扫描不到（R7）。
  const [staleSessions] = await dbPool.query(
    `SELECT s.id
       FROM ai_sessions s
      WHERE s.deleted_at IS NOT NULL
        AND s.deleted_at < DATE_SUB(NOW(), INTERVAL ? DAY)
        AND (
          NOT EXISTS (
            SELECT 1 FROM ai_action_proposals p
             WHERE p.session_id = s.id AND ${ALIASED_PROTECTED_PROPOSAL_SQL}
          )
          OR EXISTS (
            SELECT 1 FROM ai_action_proposals p
             WHERE p.session_id = s.id AND NOT ${ALIASED_PROTECTED_PROPOSAL_SQL}
          )
        )
      ORDER BY s.deleted_at ASC, s.id ASC
      LIMIT ?`,
    [ttlDays, sessionBatchSize],
  )
  let deletedSessions = 0
  let skippedProtected = 0
  for (const row of staleSessions || []) {
    const [[protectedRow]] = await dbPool.query(
      `SELECT COUNT(*) AS cnt FROM ai_action_proposals WHERE session_id = ? AND ${PROTECTED_PROPOSAL_SQL}`,
      [row.id],
    )
    if (Number(protectedRow?.cnt || 0) > 0) {
      await dbPool.query(
        `DELETE FROM ai_action_proposals WHERE session_id = ? AND NOT ${PROTECTED_PROPOSAL_SQL} LIMIT ?`,
        [row.id, proposalBatchSize],
      )
      skippedProtected++
      continue
    }
    const [messages] = await dbPool.query('DELETE FROM ai_session_messages WHERE session_id = ? LIMIT ?', [row.id, messageBatchSize])
    // 不足一批已清空，满批时只需知道是否还有消息。保留先消息后提案的顺序。
    if (messages.affectedRows >= messageBatchSize) {
      const [[remaining]] = await dbPool.query('SELECT 1 FROM ai_session_messages WHERE session_id = ? LIMIT 1', [row.id])
      if (remaining) continue
    }

    await dbPool.query(
      `DELETE FROM ai_action_proposals WHERE session_id = ? AND NOT ${PROTECTED_PROPOSAL_SQL} LIMIT ?`,
      [row.id, proposalBatchSize],
    )
    // 在同一条删除语句内判定两类子记录，避免先计数、再作相同的存在性检查。
    const [delRes] = await dbPool.query(
      `DELETE FROM ai_sessions
        WHERE id = ?
          AND deleted_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ai_session_messages WHERE session_id = ?)
          AND NOT EXISTS (SELECT 1 FROM ai_action_proposals WHERE session_id = ?)
        LIMIT 1`,
      [row.id, row.id, row.id],
    )
    deletedSessions += Number(delRes?.affectedRows || 0)
  }
  return { scanned: (staleSessions || []).length, deletedSessions, skippedProtected }
}

// 拣货、复核和取消归还仍需原始扫码。先普通读取已结束任务的过期行，避免范围删除锁住未完任务。
// 删除时按主键再次确认保留期和终态，不以任务缺失或未知状态推断已结束。
async function cleanupExpiredTaskScans() {
  const days = num('SCAN_LOG_TTL_DAYS', 180)
  return cleanupRetentionRows((limit, ids) => pool.query(
    `DELETE FROM scan_logs
      WHERE id IN (?) AND scanned_at < DATE_SUB(NOW(), INTERVAL ? DAY)
        AND EXISTS (SELECT 1 FROM warehouse_tasks t WHERE t.id=scan_logs.task_id AND t.status IN (?))
      ORDER BY id LIMIT ?`,
    [ids, days, WT_STATUS_TERMINAL, limit],
  ), {
    selectIds: async limit => {
      const [rows] = await pool.query(
        `SELECT CAST(s.id AS CHAR) AS scan_id FROM scan_logs s
           JOIN warehouse_tasks t ON t.id=s.task_id
          WHERE s.scanned_at < DATE_SUB(NOW(), INTERVAL ? DAY) AND t.status IN (?)
          ORDER BY s.scanned_at, s.id LIMIT ?`,
        [days, WT_STATUS_TERMINAL, limit],
      )
      return rows.map(row => row.scan_id)
    },
  })
}

function startScheduler() {
  const { runFulfillmentSync } = require('./modules/fulfillment/fulfillment.worker')
  startWorker('order-fulfillment', runFulfillmentSync, 30 * 1000)
  const { runFulfillmentRefresh } = require('./modules/fulfillment/fulfillment.refresh')
  startWorker('order-fulfillment-refresh', runFulfillmentRefresh, 1000)

  startCleanupSweeper({ intervalMs: num('OP_REQ_CLEAN_INTERVAL_MS', 15 * 60 * 1000), ttlDays: 7 })

  // 默认小批轮转，错开初次运行；保留时间与历史规则一致。
  const { clearOld: clearOpLogs } = require('./modules/oplogs/oplogs.service')
  startWorker('oplogs-cleanup', () => clearOpLogs({ scheduled: true }),
    num('OPLOGS_CLEAN_INTERVAL_MS', RETENTION_INTERVAL_MS), { initialDelayMs: 30_000, immediate: true })

  startWorker('scan-log-cleanup', cleanupExpiredTaskScans,
    num('SCAN_LOG_CLEAN_INTERVAL_MS', RETENTION_INTERVAL_MS), { initialDelayMs: 60_000, immediate: true })

  startWorker('inventory-log-cleanup', () => cleanupRetentionRows(limit => pool.query(
    `DELETE FROM inventory_logs
      WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)
        AND NOT EXISTS (
          SELECT 1 FROM disposal_handling_links dhl
           WHERE dhl.state = 'ACTIVE'
             AND (
               (dhl.target_type = 'inventory_disposal' AND inventory_logs.ref_type = 'disposal' AND inventory_logs.ref_id = dhl.target_id)
               OR (dhl.target_type IN ('sale_order', 'purchase_return') AND inventory_logs.ref_type = 'warehouse_task'
                   AND EXISTS (
                     SELECT 1 FROM warehouse_tasks wt
                      WHERE wt.id = inventory_logs.ref_id
                        AND ((dhl.target_type = 'sale_order' AND wt.sale_order_id = dhl.target_id)
                          OR (dhl.target_type = 'purchase_return' AND wt.task_type = 'purchase_return' AND wt.return_id = dhl.target_id))
                   ))
             )
        )
      ORDER BY created_at LIMIT ?`,
    [num('INVENTORY_LOG_TTL_DAYS', 180), limit],
  )), num('INVENTORY_LOG_CLEAN_INTERVAL_MS', RETENTION_INTERVAL_MS), { initialDelayMs: 90_000, immediate: true })

  const eventRetention = [
    'DELETE FROM warehouse_task_events WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?',
    'DELETE FROM sale_order_events WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?',
    'DELETE FROM inbound_task_events WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?',
    'DELETE FROM logistics_tracking_events WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?',
  ]
  let nextEventTable = 0
  startWorker('event-log-cleanup', async () => {
    const statement = eventRetention[nextEventTable]
    nextEventTable = (nextEventTable + 1) % eventRetention.length
    await cleanupRetentionRows(limit => pool.query(statement, [num('EVENT_LOG_TTL_DAYS', 180), limit]))
  }, num('EVENT_LOG_CLEAN_INTERVAL_MS', RETENTION_INTERVAL_MS), { initialDelayMs: 120_000, immediate: true })

  // PDA 设备会话 TTL（2026-08-22 扫描）：过期/吊销会话无清理任务，表随设备数缓慢膨胀。
  // 已撤销从撤销时刻、未撤销从过期时刻保留 30 天；未到期的有效会话不清理。
  // 每轮最多 1000 条，不引用会话表不存在的 updated_at，也不以创建/心跳时间代替失效时间。
  startWorker('pda-session-cleanup', async () => {
    // 拆为两条索引友好 DELETE（分别命中 revoked_at / expires_at 索引），避免 OR + COALESCE 全表扫描
    await pool.query(
      'DELETE FROM pda_device_sessions WHERE revoked_at IS NOT NULL AND revoked_at < DATE_SUB(NOW(), INTERVAL 30 DAY) LIMIT 500',
    )
    await pool.query(
      'DELETE FROM pda_device_sessions WHERE revoked_at IS NULL AND expires_at < DATE_SUB(NOW(), INTERVAL 30 DAY) LIMIT 500',
    )
  }, num('PDA_SESSION_CLEAN_INTERVAL_MS', 24 * 60 * 60 * 1000), { initialDelayMs: 180_000, immediate: true })

  // refresh token 会话清理（迁移 221，一次性轮换配套）：作废/过期的 jti 记录不再需要，
  // 只保留「已作废且 7 天前」或「已过期且 7 天前」的，避免表随登录次数无界增长。
  // 拆为两条独立查询以充分利用 expires_at 索引，避免 OR + COALESCE 退化为全表扫描。
  startWorker('refresh-session-cleanup', async () => {
    for (let batch = 0; batch < 2; batch++) {
      const [res] = await pool.query(
        'DELETE FROM refresh_token_sessions WHERE revoked_at IS NULL AND expires_at < DATE_SUB(NOW(), INTERVAL 7 DAY) LIMIT 500',
      )
      if ((res?.affectedRows ?? 0) < 500) break
    }
    for (let batch = 0; batch < 2; batch++) {
      const [res] = await pool.query(
        'DELETE FROM refresh_token_sessions WHERE revoked_at IS NOT NULL AND revoked_at < DATE_SUB(NOW(), INTERVAL 7 DAY) LIMIT 500',
      )
      if ((res?.affectedRows ?? 0) < 500) break
    }
    await cleanupSessionFamilies()
  }, num('REFRESH_SESSION_CLEAN_INTERVAL_MS', 24 * 60 * 60 * 1000), { initialDelayMs: 210_000, immediate: true })

  // PDA 现场错误扫码/撤销流水清理（2026-08-30 审计）：两表（迁移 293 建表，含 created_at 索引）无 TTL 会随 PDA 作业无界增长。
  // 默认保留 180 天（与 scan_logs 一致），支持 PDA_ANOMALY_LOG_TTL_DAYS 配置。
  startWorker('pda-anomaly-log-cleanup', async () => {
    const ttlDays = num('PDA_ANOMALY_LOG_TTL_DAYS', 180)
    for (const t of ['pda_error_logs', 'pda_undo_logs']) {
      await cleanupRetentionRows(limit => pool.query(`DELETE FROM \`${t}\` WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?`, [ttlDays, limit]))
    }
  }, num('PDA_ANOMALY_LOG_CLEAN_INTERVAL_MS', 24 * 60 * 60 * 1000), { initialDelayMs: 240_000, immediate: true })

  // 小满 2.0 审计日志与过期提案/已软删会话低 IO 留存清理（迁移 310）：
  // 遵循生产云盘低 IO 约束，全部小批轮转，避免单次大删除阻塞业务写入。
  startWorker('ai-agent-retention-cleanup', async () => {
    try {
      // 1) 超期未确认提案自动标记为 expired（每次最多 200 条）
      await pool.query(
        "UPDATE ai_action_proposals SET status = 'expired' WHERE status = 'pending_confirm' AND expires_at < NOW() LIMIT 200",
      )
      // 2) 工具审计日志默认保留 90 天，分批删除
      const auditTtlDays = num('AI_AUDIT_LOG_TTL_DAYS', 90)
      await cleanupRetentionRows(limit => pool.query(
        'DELETE FROM ai_tool_audit_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at LIMIT ?',
        [auditTtlDays, limit],
      ))
      // 3) 软删超过 30 天的会话，先小批清理其消息与可清理提案，待子记录全部清零后再删父会话（F16）
      const deletedSessionTtlDays = num('AI_DELETED_SESSION_TTL_DAYS', 30)
      await cleanupStaleDeletedAiSessions(pool, { ttlDays: deletedSessionTtlDays })
    } catch (err) {
      if (err?.code === 'ER_NO_SUCH_TABLE') return
      throw err
    }
  }, num('AI_AGENT_RETENTION_INTERVAL_MS', RETENTION_INTERVAL_MS), { initialDelayMs: 150_000 })

  // 电子面单（文档 06）：取号 worker + 轨迹 worker，均在事务外做 HTTP。
  // 可用 LOGISTICS_WORKER_ENABLED=0 关闭（如无快递平台对接的部署）。
  if (bool('LOGISTICS_WORKER_ENABLED', true)) {
    startWorker('waybill-fetch', runFetchWaybills, num('LOGISTICS_FETCH_INTERVAL_MS', 10 * 1000))
    startWorker('waybill-track', runTrackWaybills, num('LOGISTICS_TRACK_INTERVAL_MS', 60 * 1000))
    logger.info('[scheduler] 物流取号/轨迹 worker 已启动', {}, 'Scheduler')
  }

  // 循环盘持久化记录每天各仓各类别的结果。进程只在当天全部成功后跳过后续检查。
  const { runAutoCycleScheduling } = require('./modules/stockcheck/stockcheck.cycle')
  let lastCycleDate = ''
  startWorker('stockcheck-cycle', async () => {
    const today = beijingTodayYmd()
    if (lastCycleDate === today) return
    const result = await runAutoCycleScheduling({ plannedDate: today })
    if (!result.failed.length) lastCycleDate = today
    logger.info(`[scheduler] 循环盘自动排程：${result.warehouses} 仓，生成 ${result.created.length} 单，${result.failed.length} 项待重试`, result, 'Scheduler')
  }, num('STOCKCHECK_CYCLE_INTERVAL_MS', 60 * 60 * 1000))
  logger.info('[scheduler] 循环盘自动排程 worker 已启动（默认每小时检查，按业务日记录结果）', {}, 'Scheduler')

  // 钉钉只推作业异常；普通经营计数保留站内。消息带单号/持续时间/处理位置。
  const { sendDingtalkAlert } = require('./utils/dingtalkAlert')
  const { buildOperationAlerts, createOperationAlertWorker } = require('./modules/notifications/operation-alerts.service')
  const { getInboundClosureThresholds } = require('./utils/inboundThresholds')
  const operationAlert = createOperationAlertWorker({
    query: async () => buildOperationAlerts(pool, await getInboundClosureThresholds()),
    send: sendDingtalkAlert,
    publicUrl: () => process.env.APP_PUBLIC_URL,
  })
  startWorker('operation-alert', async () => {
    if (!String(process.env.DINGTALK_ALERT_WEBHOOK || '').trim()) return
    await operationAlert()
  }, num('DINGTALK_ALERT_INTERVAL_MS', 5 * 60 * 1000))
  logger.info('[scheduler] 作业异常预警已启动（5分钟扫描，未配置webhook则跳过）', {}, 'Scheduler')

  // 库存缓存漂移巡检（2026-08-25）：缓存(投影)与容器(事实源)失联时,业务判断会静默出错。
  // 每 30 分钟跑一次 findStockDrift,发现漂移推钉钉,人工经成本对账页「修复缓存」或 resync 处理。
  // 与 dingtalk-alert 复用同一 webhook;去重:按「业务日 + 漂移集合指纹」去重，新增/变化漂移当天仍及时通知。
  // 注意:巡检只报警不自动修——漂移是「机制失效」信号,自动改可能掩盖根因。
  let lastDriftAlertKey = ''
  startWorker('stock-drift-check', async () => {
    if (!String(process.env.DINGTALK_ALERT_WEBHOOK || '').trim()) return
    const today = beijingTodayYmd()
    const { findStockDrift } = require('./modules/inventory/inventory.service')
    const { list } = await findStockDrift({})
    const drifted = list.filter(r => r.drifted)
    if (!drifted.length) {
      lastDriftAlertKey = ''
      return
    }
    const fingerprint = drifted
      .map(r => `${r.productId}:${r.warehouseId}:${r.diffQty}`)
      .sort()
      .join(',')
    const alertKey = `${today}|${fingerprint}`
    if (lastDriftAlertKey === alertKey) return
    const totalDiffValue = Math.round(drifted.reduce((s, r) => s + r.diffValue, 0) * 100) / 100
    const top = drifted.slice(0, 5).map(r => `- ${r.productName}（仓 ${r.warehouseId}）缓存 ${r.cacheQty} / 容器 ${r.containerQty}，差 ${r.diffQty}`)
    const ok = await sendDingtalkAlert(
      `🔴 极序 Flow 库存缓存漂移 ${today}`,
      `### 发现 ${drifted.length} 项缓存漂移,总价值差 ¥${totalDiffValue.toLocaleString('zh-CN')}\n\n${top.join('\n')}${drifted.length > 5 ? `\n- …共 ${drifted.length} 项` : ''}\n\n> 请在「报表 → 库存分析 → 成本对账」查看明细并点击「修复缓存」。`,
    )
    if (ok) {
      lastDriftAlertKey = alertKey
      logger.warn(`[scheduler] 库存缓存漂移告警已推送：${drifted.length} 项`, { top }, 'Scheduler')
    }
  }, num('STOCK_DRIFT_CHECK_INTERVAL_MS', 30 * 60 * 1000))
  logger.info('[scheduler] 库存缓存漂移巡检 worker 已启动（30 分钟扫描，DINGTALK_ALERT_WEBHOOK 未配置则静默）', {}, 'Scheduler')
}

module.exports = { startScheduler, cleanupStaleDeletedAiSessions }
