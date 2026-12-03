const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const logger = require('../../utils/logger')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')

// 帕累托经典切点（服务端常量，可后续暴露配置）
const A_THRESHOLD = 0.80
const B_THRESHOLD = 0.95

// 循环盘频率规则的行业常见起点（seed 与本兜底保持一致：A 月盘 / B 季盘 / C 年盘）
const VALID_ABC = ['A', 'B', 'C']
const DEFAULT_INTERVAL = { A: 30, B: 90, C: 365 }
const DEFAULT_BATCH_LIMIT = 200

/**
 * 重算某仓 ABC 分类（文档 08）。默认 sold_value：近 windowDays 天出库消耗金额=picked_qty×avg_cost，
 * 帕累托排序累计≤80%→A、≤95%→B、其余→C。整仓覆盖 upsert。纯只读聚合、绝不碰库存写。
 */
async function recomputeAbc({ warehouseId, metricType = 'sold_value', windowDays = 90, scopeWarehouseIds = null }) {
  const wid = Number(warehouseId)
  assertInScope(scopeWarehouseIds, wid, 'ABC分类')
  const N = Math.max(1, Number(windowDays) || 90)
  let rows
  if (metricType === 'stock_value') {
    ;[rows] = await pool.query(
      `SELECT c.product_id, SUM(c.remaining_qty * COALESCE(NULLIF(p.avg_cost,0), NULLIF(p.cost_price,0), 0)) AS metric_value
       FROM inventory_containers c JOIN product_items p ON p.id=c.product_id AND p.deleted_at IS NULL
       WHERE c.warehouse_id=? AND c.status=1 AND c.deleted_at IS NULL
       GROUP BY c.product_id HAVING metric_value > 0 ORDER BY metric_value DESC`,
      [wid],
    )
  } else {
    ;[rows] = await pool.query(
      `SELECT wti.product_id, SUM(wti.picked_qty * COALESCE(NULLIF(p.avg_cost,0), NULLIF(p.cost_price,0), 0)) AS metric_value
       FROM warehouse_tasks wt JOIN warehouse_task_items wti ON wti.task_id=wt.id
       JOIN product_items p ON p.id=wti.product_id AND p.deleted_at IS NULL
       WHERE wt.warehouse_id=? AND wt.task_type='sale_out' AND wt.status=7
         AND wt.shipped_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
       GROUP BY wti.product_id HAVING metric_value > 0 ORDER BY metric_value DESC`,
      [wid, N],
    )
  }
  const total = rows.reduce((s, r) => s + Number(r.metric_value), 0)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.query('DELETE FROM product_abc_classes WHERE warehouse_id=?', [wid])   // 整仓覆盖
    let cum = 0
    const insertRows = rows.map(r => {
      const mv = Number(r.metric_value)
      cum += mv
      const pct = total > 0 ? cum / total : 1
      const cls = pct <= A_THRESHOLD ? 'A' : (pct <= B_THRESHOLD ? 'B' : 'C')
      return [wid, r.product_id, cls, metricType, mv, Math.round(pct * 1e6) / 1e6, N]
    })
    if (insertRows.length) {
      await conn.query(
        `INSERT INTO product_abc_classes (warehouse_id,product_id,abc_class,metric_type,metric_value,cumulative_pct,window_days)
         VALUES ?`,
        [insertRows],
      )
    }
    await conn.commit()
    return { warehouseId: wid, metricType, windowDays: N, classified: rows.length, totalMetric: Math.round(total * 100) / 100 }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** ABC 分类结果列表（只读，带 scopeFilter） */
async function listAbc({ warehouseId = null, abcClass = null, scopeWarehouseIds = null }) {
  const conds = ['1=1']
  const params = []
  if (warehouseId) { conds.push('a.warehouse_id=?'); params.push(Number(warehouseId)) }
  if (abcClass) { conds.push('a.abc_class=?'); params.push(abcClass) }
  const scope = scopeFilter(scopeWarehouseIds, 'a.warehouse_id')
  const [rows] = await pool.query(
    `SELECT a.warehouse_id, w.name AS warehouse_name, a.product_id, p.code AS product_code, p.name AS product_name,
            p.article_number, p.spec, p.color,
            a.abc_class, a.metric_type, a.metric_value, a.cumulative_pct, a.window_days, a.computed_at
     FROM product_abc_classes a
     JOIN product_items p ON p.id=a.product_id
     JOIN inventory_warehouses w ON w.id=a.warehouse_id
     WHERE ${conds.join(' AND ')}${scope.sql}
     ORDER BY a.warehouse_id, a.metric_value DESC LIMIT 1000`,
    [...params, ...scope.params],
  )
  return rows.map(r => ({
    warehouseId: r.warehouse_id, warehouseName: r.warehouse_name,
    productId: r.product_id, productCode: r.product_code, productName: r.product_name,
    articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null,
    abcClass: r.abc_class, metricType: r.metric_type, metricValue: Number(r.metric_value),
    cumulativePct: Number(r.cumulative_pct), windowDays: r.window_days, computedAt: r.computed_at,
  }))
}

/**
 * 生成抽盘候选商品 id（文档 08）。三模式：
 *   abc: 某 ABC 类 + 到期未盘(coverage) + batch_limit，缺口最久排前
 *   zone: 某库区/货架的 ACTIVE 容器涉及商品
 *   manual: 直接用传入 productIds
 */
async function getCycleCandidates({ warehouseId, scopeType, scopeValue, productIds = null, scopeWarehouseIds = null }) {
  const wid = Number(warehouseId)
  assertInScope(scopeWarehouseIds, wid, '循环盘候选')
  if (scopeType === 'manual') {
    const ids = [...new Set((productIds || []).map(Number).filter(n => n > 0))]
    return { productIds: ids, scopeType: 'manual', scopeValue: 'manual' }
  }
  if (scopeType === 'zone') {
    const [rows] = await pool.query(
      `SELECT DISTINCT c.product_id
       FROM inventory_containers c JOIN warehouse_locations l ON l.id=c.location_id
       WHERE c.warehouse_id=? AND c.status=1 AND c.deleted_at IS NULL AND (l.zone=? OR l.rack=?)`,
      [wid, scopeValue, scopeValue],
    )
    return { productIds: rows.map(r => Number(r.product_id)), scopeType: 'zone', scopeValue }
  }
  // abc（默认）
  const cls = String(scopeValue || 'A').toUpperCase()
  const [[rule]] = await pool.query(
    `SELECT interval_days, batch_limit FROM inventory_cycle_rules
     WHERE abc_class=? AND enabled=1 AND warehouse_id IN (?, 0) ORDER BY warehouse_id DESC LIMIT 1`,
    [cls, wid],
  )
  const intervalDays = rule ? Number(rule.interval_days) : 90
  const batchLimit = rule ? Number(rule.batch_limit) : 200
  return { productIds: await loadAbcCandidates(pool, wid, cls, intervalDays, batchLimit), scopeType: 'abc', scopeValue: cls }
}

async function loadAbcCandidates(conn, warehouseId, abcClass, intervalDays, batchLimit) {
  const [rows] = await conn.query(
    `SELECT s.product_id
     FROM (SELECT DISTINCT c.product_id FROM inventory_containers c
           WHERE c.warehouse_id=? AND c.status=1 AND c.deleted_at IS NULL) s
     JOIN product_abc_classes a ON a.warehouse_id=? AND a.product_id=s.product_id AND a.abc_class=?
     LEFT JOIN inventory_count_coverage cov ON cov.warehouse_id=? AND cov.product_id=s.product_id
     WHERE cov.last_counted_at IS NULL OR cov.last_counted_at < DATE_SUB(NOW(), INTERVAL ? DAY)
     ORDER BY COALESCE(cov.last_counted_at, '1970-01-01') ASC, s.product_id ASC
     LIMIT ?`,
    [warehouseId, warehouseId, abcClass, warehouseId, intervalDays, batchLimit],
  )
  return rows.map(r => Number(r.product_id))
}

/**
 * 读取某仓生效的循环盘频率规则（A/B/C 各一条，本仓 override 优先于 warehouse_id=0 全局默认，
 * 缺行按行业默认兜底）。warehouseId 省略/0 即读全局默认。纯只读配置。
 */
async function getCycleRules({ warehouseId = 0, scopeWarehouseIds = null }) {
  const wid = Number(warehouseId) || 0
  if (wid > 0) assertInScope(scopeWarehouseIds, wid, '循环盘规则')
  const [rows] = await pool.query(
    `SELECT warehouse_id, abc_class, interval_days, batch_limit, enabled
     FROM inventory_cycle_rules WHERE warehouse_id IN (?, 0)`,
    [wid],
  )
  const byClass = {}
  for (const r of rows) {
    // 本仓 override 覆盖全局默认；同类只保留优先级更高的一条
    if (!byClass[r.abc_class] || Number(r.warehouse_id) === wid) byClass[r.abc_class] = r
  }
  return {
    warehouseId: wid,
    rules: VALID_ABC.map(cls => {
      const r = byClass[cls]
      return {
        abcClass: cls,
        intervalDays: r ? Number(r.interval_days) : DEFAULT_INTERVAL[cls],
        batchLimit: r ? Number(r.batch_limit) : DEFAULT_BATCH_LIMIT,
        enabled: r ? Number(r.enabled) === 1 : true,
        // 该行是否为本仓自身覆盖（true）还是继承自全局默认（false）——供前端标注
        isOverride: !!(r && Number(r.warehouse_id) === wid && wid !== 0),
      }
    }),
  }
}

/**
 * upsert 循环盘频率规则。warehouseId=0 编辑全局默认，>0 为本仓 override（COALESCE 生效）。
 * 只写配置表 inventory_cycle_rules，不碰库存/盘点执行。
 */
async function saveCycleRules({ warehouseId = 0, rules, scopeWarehouseIds }) {
  const wid = Number(warehouseId) || 0
  if (scopeWarehouseIds !== null && (!Array.isArray(scopeWarehouseIds) || scopeWarehouseIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new AppError('当前仓库授权无效，请重新登录后重试', 403, 'WAREHOUSE_SCOPE_REQUIRED')
  }
  if (wid === 0 && scopeWarehouseIds !== null) {
    throw new AppError('仅不限仓账号可修改全局默认策略', 403, 'GLOBAL_POLICY_SCOPE_DENIED')
  }
  if (wid > 0) assertInScope(scopeWarehouseIds, wid, '循环盘规则')
  if (!Array.isArray(rules) || !rules.length) throw new AppError('规则不能为空', 400)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (const r of rules) {
      const cls = String(r.abcClass || '').toUpperCase()
      if (!VALID_ABC.includes(cls)) throw new AppError(`无效 ABC 类：${r.abcClass}`, 400)
      const interval = Number(r.intervalDays)
      const limit = Number(r.batchLimit)
      if (!Number.isFinite(interval) || interval <= 0) throw new AppError(`${cls} 类盘点周期必须大于 0 天`, 400)
      if (!Number.isFinite(limit) || limit <= 0) throw new AppError(`${cls} 类单次上限必须大于 0`, 400)
      await conn.query(
        `INSERT INTO inventory_cycle_rules (warehouse_id, abc_class, interval_days, batch_limit, enabled)
         VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE interval_days=VALUES(interval_days), batch_limit=VALUES(batch_limit), enabled=VALUES(enabled)`,
        [wid, cls, interval, limit, r.enabled === false ? 0 : 1],
      )
    }
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  return getCycleRules({ warehouseId: wid, scopeWarehouseIds })
}

/** Warehouse/class/day claim, candidate read and creation share one READ COMMITTED transaction. */
async function scheduleCycleClass(warehouse, rule, plannedDate, operator) {
  const warehouseId = Number(warehouse.id)
  const { abcClass, intervalDays, batchLimit } = rule
  const key = [plannedDate, warehouseId, abcClass]
  const conn = await pool.getConnection()
  let reusable = true
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    try {
      await conn.query(
        "INSERT INTO inventory_cycle_runs (planned_date,warehouse_id,abc_class,outcome) VALUES (?,?,?,'pending')", key,
      )
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error
      // Read the winner after the unique-key wait. A durable pending row needs review.
      const [[winner]] = await conn.query(
        'SELECT outcome FROM inventory_cycle_runs WHERE planned_date=? AND warehouse_id=? AND abc_class=?', key,
      )
      if (!winner || !['created', 'no_candidates'].includes(winner.outcome)) {
        throw new AppError('循环盘进度记录缺少完成结果，请核对', 409, 'STOCKCHECK_CYCLE_RUN_INCOMPLETE')
      }
      await conn.rollback()
      return { outcome: 'already_done' }
    }

    const productIds = await loadAbcCandidates(conn, warehouseId, abcClass, intervalDays, batchLimit)
    const stockcheck = productIds.length ? await require('./stockcheck.service').create({
      warehouseId,
      warehouseName: warehouse.name,
      remark: `系统自动循环抽盘 ${abcClass} 类（周期 ${intervalDays} 天）`,
      operator,
      scopeWarehouseIds: null,
      checkType: 2,
      scopeType: 'abc',
      scopeValue: abcClass,
      productIds,
    }, conn) : null
    const outcome = stockcheck ? 'created' : 'no_candidates'
    const [finalized] = await conn.query(
      `UPDATE inventory_cycle_runs SET outcome=?,stockcheck_id=?
       WHERE planned_date=? AND warehouse_id=? AND abc_class=? AND outcome='pending'`,
      [outcome, stockcheck?.id ?? null, ...key],
    )
    if (finalized.affectedRows !== 1) throw new Error('循环盘完成记录没有写入')
    await conn.commit()
    return { outcome, checkNo: stockcheck?.checkNo, items: productIds.length }
  } catch (error) {
    try { await conn.rollback() } catch {
      reusable = false
      conn.destroy()
    }
    throw error
  } finally {
    if (reusable) conn.release()
  }
}

/** Retry unfinished classes as long as the scheduler is in the same Beijing business day. */
async function runAutoCycleScheduling({ plannedDate = beijingTodayYmd() } = {}) {
  const [warehouses] = await pool.query(
    `SELECT DISTINCT w.id, w.name
     FROM inventory_warehouses w
     WHERE w.deleted_at IS NULL AND w.is_active=1
       AND EXISTS (SELECT 1 FROM inventory_containers c WHERE c.warehouse_id=w.id AND c.status=1 AND c.deleted_at IS NULL)
       AND EXISTS (SELECT 1 FROM inventory_cycle_rules r WHERE r.warehouse_id IN (0, w.id) AND r.enabled=1)
     ORDER BY w.id`,
  )
  const results = { plannedDate, warehouses: warehouses.length, created: [], skipped: [], failed: [] }
  const operator = { userId: 1, realName: '系统自动排程', roleId: 1, warehouseIds: null }
  const recordFailure = (warehouseId, abcClass, stage, error) => {
    const failure = { plannedDate, warehouseId, abcClass, stage, code: error.code ?? null }
    results.failed.push(failure)
    logger.warn('循环盘自动排程失败，本计划日可重试', { ...failure, reason: error.message }, 'Stockcheck')
  }

  for (const wh of warehouses) {
    const warehouseId = Number(wh.id)
    let pending
    try {
      const { rules } = await getCycleRules({ warehouseId })
      const [completed] = await pool.query(
        `SELECT abc_class FROM inventory_cycle_runs
         WHERE planned_date=? AND warehouse_id=? AND outcome IN ('created','no_candidates')`, [plannedDate, warehouseId],
      )
      const completedClasses = new Set(completed.map(row => row.abc_class))
      pending = rules.filter(rule => rule.enabled && !completedClasses.has(rule.abcClass))
    } catch (error) {
      recordFailure(warehouseId, null, 'read_schedule', error)
      continue
    }
    if (!pending.length) continue
    try {
      await recomputeAbc({ warehouseId })
    } catch (error) {
      for (const rule of pending) recordFailure(warehouseId, rule.abcClass, 'recompute_abc', error)
      continue
    }
    for (const rule of pending) {
      const { abcClass } = rule
      try {
        const result = await scheduleCycleClass(wh, rule, plannedDate, operator)
        if (result.outcome === 'created') {
          results.created.push({ warehouse: wh.name, warehouseId, abcClass, checkNo: result.checkNo, items: result.items })
        } else {
          results.skipped.push(`${wh.name}-${abcClass}(${result.outcome === 'no_candidates' ? '无到期商品' : '已完成'})`)
        }
      } catch (error) {
        recordFailure(warehouseId, abcClass, 'schedule_class', error)
      }
    }
  }
  return results
}

/**
 * 盘点覆盖率看板（文档08 Phase2）：各仓各 ABC 类的应盘/到期未盘/覆盖率。
 * 应盘商品 = 该仓有 ACTIVE 容器且有 ABC 分类的商品；到期 = 从未盘 或 last_counted_at 距今超周期。
 * 覆盖率 = 1 - 到期未盘/应盘。供前端循环盘页/盘点页展示，纯只读。
 */
async function getCoverage({ warehouseId = null, scopeWarehouseIds = null } = {}) {
  const scoped = scopeFilter(scopeWarehouseIds, 'w.id')
  const conds = ['w.deleted_at IS NULL', 'w.is_active=1', 'EXISTS (SELECT 1 FROM inventory_containers c WHERE c.warehouse_id=w.id AND c.product_id=a.product_id AND c.status=1 AND c.deleted_at IS NULL)']
  const params = []
  if (warehouseId) { conds.push('w.id=?'); params.push(Number(warehouseId)) }
  const whConds = conds.join(' AND ') + scoped.sql

  const [rows] = await pool.query(
    `SELECT w.id AS warehouse_id, w.name AS warehouse_name,
            a.abc_class,
            COUNT(DISTINCT a.product_id) AS total_items,
            SUM(CASE WHEN COALESCE(wr.enabled, gr.enabled, 1)=1
                      AND (cov.last_counted_at IS NULL OR cov.last_counted_at < DATE_SUB(NOW(), INTERVAL COALESCE(wr.interval_days, gr.interval_days, CASE a.abc_class WHEN 'A' THEN 30 WHEN 'B' THEN 90 ELSE 365 END) DAY))
                 THEN 1 ELSE 0 END) AS due_items
     FROM inventory_warehouses w
     JOIN product_abc_classes a ON a.warehouse_id=w.id
     LEFT JOIN inventory_count_coverage cov ON cov.warehouse_id=w.id AND cov.product_id=a.product_id
     LEFT JOIN inventory_cycle_rules wr ON wr.warehouse_id=w.id AND wr.abc_class=a.abc_class
     LEFT JOIN inventory_cycle_rules gr ON gr.warehouse_id=0 AND gr.abc_class=a.abc_class
     WHERE ${whConds}
     GROUP BY w.id, w.name, a.abc_class
     ORDER BY w.name ASC, a.abc_class ASC`,
    [...params, ...scoped.params],
  )
  return rows.map(r => {
    const total = Number(r.total_items)
    const due = Number(r.due_items)
    return {
      rowKey: `${r.warehouse_id}-${r.abc_class}`,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name,
      abcClass: r.abc_class,
      totalItems: total,
      dueItems: due,
      coverageRate: total > 0 ? Math.round(((total - due) / total) * 1000) / 10 : 100,
    }
  })
}

module.exports = { recomputeAbc, listAbc, getCycleCandidates, getCycleRules, saveCycleRules, runAutoCycleScheduling, getCoverage }
