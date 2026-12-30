const { pool } = require('../../config/db')
const { readAbc } = require('./stockcheck.abc')
const { recompute } = require('./stockcheck.abc-compute')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const logger = require('../../utils/logger')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')

const { withReadSnapshot } = require('../../utils/readSnapshot')
const { warehouseFilter, abcFilter, textFilter } = require('./stockcheck.filters')
const { DEFAULT_INTERVAL, readRules, getRules, saveRules } = require('./stockcheck.cycle-rules')

function recomputeAbc(input) {
  return recompute(pool, input)
}

function listAbc(query, options) {
  return readAbc(pool, query, options)
}

/**
 * 生成抽盘候选商品 id（文档 08）。三模式：
 *   abc: 某 ABC 类 + 到期未盘(coverage) + batch_limit，缺口最久排前
 *   zone: 某库区/货架的 ACTIVE 容器涉及商品
 *   manual: 直接用传入 productIds
 */
async function getCycleCandidates({ warehouseId, scopeType, scopeValue, productIds = null, scopeWarehouseIds = null }) {
  const wid = warehouseFilter(warehouseId, { required: true })
  assertInScope(scopeWarehouseIds, wid, '循环盘候选')
  if (scopeType === 'manual') {
    const ids = [...new Set((productIds || []).map(Number).filter(n => n > 0))]
    return { productIds: ids, scopeType: 'manual', scopeValue: 'manual' }
  }
  if (scopeType === 'zone') {
    const zone = textFilter(scopeValue, '库区')
    if (!zone) throw new AppError('请指定库区或货架', 400, 'INVALID_FILTER')
    const [rows] = await pool.query(
      `SELECT DISTINCT c.product_id
       FROM inventory_containers c
       JOIN warehouse_locations l ON l.id=c.location_id AND l.warehouse_id=c.warehouse_id
       JOIN product_items p ON p.id=c.product_id AND p.deleted_at IS NULL
       JOIN inventory_warehouses w ON w.id=c.warehouse_id AND w.is_active=1 AND w.deleted_at IS NULL
       WHERE c.warehouse_id=? AND c.status=1 AND c.remaining_qty>0 AND c.deleted_at IS NULL
         AND l.status=1 AND l.deleted_at IS NULL AND (l.zone=? OR l.rack=?) ORDER BY c.product_id`,
      [wid, zone, zone],
    )
    return { productIds: rows.map(r => Number(r.product_id)), scopeType: 'zone', scopeValue: zone }
  }
  if (scopeType !== undefined && scopeType !== 'abc') throw new AppError('抽盘方式无效', 400, 'INVALID_FILTER')
  const cls = scopeValue === undefined ? 'A' : abcFilter(scopeValue)
  if (!cls) throw new AppError('请选择分档类别', 400, 'INVALID_FILTER')
  return withReadSnapshot(pool, async conn => {
    const { rules } = await readRules(conn, wid)
    const { enabled, intervalDays, batchLimit } = rules.find(r => r.abcClass === cls)
    const productIds = enabled ? await loadAbcCandidates(conn, wid, cls, intervalDays, batchLimit) : []
    return { productIds, scopeType: 'abc', scopeValue: cls, enabled }
  })
}

async function loadAbcCandidates(conn, warehouseId, abcClass, intervalDays, batchLimit) {
  const [rows] = await conn.query(
    `SELECT s.product_id
     FROM (SELECT DISTINCT c.product_id FROM inventory_containers c
           WHERE c.warehouse_id=? AND c.status=1 AND c.remaining_qty>0 AND c.deleted_at IS NULL) s
     JOIN product_items p ON p.id=s.product_id AND p.deleted_at IS NULL
     JOIN inventory_warehouses w ON w.id=? AND w.is_active=1 AND w.deleted_at IS NULL
     JOIN product_abc_classes a ON a.warehouse_id=? AND a.product_id=s.product_id AND a.abc_class=?
     LEFT JOIN inventory_count_coverage cov ON cov.warehouse_id=? AND cov.product_id=s.product_id
     WHERE cov.last_counted_at IS NULL OR cov.last_counted_at < DATE_SUB(NOW(), INTERVAL ? DAY)
     ORDER BY COALESCE(cov.last_counted_at, '1970-01-01') ASC, s.product_id ASC
     LIMIT ?`,
    [warehouseId, warehouseId, warehouseId, abcClass, warehouseId, intervalDays, batchLimit],
  )
  return rows.map(r => Number(r.product_id))
}

function getCycleRules(input) {
  return getRules(pool, input)
}

function saveCycleRules(input) {
  return saveRules(pool, input)
}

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
  const wid = warehouseFilter(warehouseId)
  const scoped = scopeFilter(scopeWarehouseIds, 'w.id')
  const conds = ['w.deleted_at IS NULL', 'w.is_active=1', 'EXISTS (SELECT 1 FROM inventory_containers c WHERE c.warehouse_id=w.id AND c.product_id=a.product_id AND c.status=1 AND c.remaining_qty>0 AND c.deleted_at IS NULL)']
  const params = []
  if (wid != null) { conds.push('w.id=?'); params.push(wid) }
  const whConds = conds.join(' AND ') + scoped.sql

  const [rows] = await pool.query(
    `SELECT w.id AS warehouse_id, w.name AS warehouse_name,
            a.abc_class,
            MAX(COALESCE(wr.enabled, gr.enabled, 1)) AS enabled,
            MAX(COALESCE(wr.interval_days, gr.interval_days)) AS interval_days,
            COUNT(DISTINCT a.product_id) AS total_items,
            SUM(CASE WHEN COALESCE(wr.enabled, gr.enabled, 1)=1
                      AND (cov.last_counted_at IS NULL OR cov.last_counted_at < DATE_SUB(NOW(), INTERVAL COALESCE(wr.interval_days, gr.interval_days, CASE a.abc_class WHEN 'A' THEN ? WHEN 'B' THEN ? ELSE ? END) DAY))
                 THEN 1 ELSE 0 END) AS due_items
     FROM inventory_warehouses w
     JOIN product_abc_classes a ON a.warehouse_id=w.id
     JOIN product_items p ON p.id=a.product_id AND p.deleted_at IS NULL
     LEFT JOIN inventory_count_coverage cov ON cov.warehouse_id=w.id AND cov.product_id=a.product_id
     LEFT JOIN inventory_cycle_rules wr ON wr.warehouse_id=w.id AND wr.abc_class=a.abc_class
     LEFT JOIN inventory_cycle_rules gr ON gr.warehouse_id=0 AND gr.abc_class=a.abc_class
     WHERE ${whConds}
     GROUP BY w.id, w.name, a.abc_class
     ORDER BY w.name ASC, a.abc_class ASC`,
    [DEFAULT_INTERVAL.A, DEFAULT_INTERVAL.B, DEFAULT_INTERVAL.C, ...params, ...scoped.params],
  )
  return rows.map(r => {
    const total = Number(r.total_items)
    const due = Number(r.due_items)
    return {
      rowKey: `${r.warehouse_id}-${r.abc_class}`,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name,
      abcClass: r.abc_class,
      enabled: Number(r.enabled) === 1,
      intervalDays: Number(r.interval_days ?? DEFAULT_INTERVAL[r.abc_class]),
      totalItems: total,
      dueItems: due,
      coverageRate: total > 0 ? Math.round(((total - due) / total) * 1000) / 10 : 100,
    }
  })
}

module.exports = { recomputeAbc, listAbc, getCycleCandidates, getCycleRules, saveCycleRules, runAutoCycleScheduling, getCoverage }
