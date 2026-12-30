'use strict'

const AppError = require('../../utils/AppError')
const { withTransaction } = require('../../utils/tx')
const { assertInScope } = require('../../utils/warehouseScope')
const { warehouseFilter, abcFilter } = require('./stockcheck.filters')

const VALID_ABC = ['A', 'B', 'C']
const DEFAULT_INTERVAL = Object.freeze({ A: 30, B: 90, C: 365 })
const DEFAULT_BATCH_LIMIT = 200

// 本仓停用也属于显式覆盖。只有确实没有规则时才回落到全局和默认周期。
async function readRules(conn, warehouseId, { lock } = {}) {
  const lockSql = lock === 'update' ? ' FOR UPDATE' : lock === 'share' ? ' FOR SHARE' : ''
  const [rows] = await conn.query(
    `SELECT warehouse_id, abc_class, interval_days, batch_limit, enabled
       FROM inventory_cycle_rules WHERE warehouse_id IN (0, ?)
       ORDER BY warehouse_id, abc_class${lockSql}`, [warehouseId],
  )
  const byClass = new Map()
  for (const row of rows) {
    if (!byClass.has(row.abc_class) || Number(row.warehouse_id) === warehouseId) byClass.set(row.abc_class, row)
  }
  const rules = VALID_ABC.map(abcClass => {
    const row = byClass.get(abcClass)
    return {
      abcClass,
      intervalDays: row ? Number(row.interval_days) : DEFAULT_INTERVAL[abcClass],
      batchLimit: row ? Number(row.batch_limit) : DEFAULT_BATCH_LIMIT,
      enabled: row ? Number(row.enabled) === 1 : true,
      isOverride: !!(row && Number(row.warehouse_id) === warehouseId && warehouseId !== 0),
    }
  })
  // 版本只描述生效配置。不依赖秒级 updated_at，能识别同值行从继承变成本仓覆盖。
  const version = [warehouseId, ...rules.map(r =>
    [r.abcClass, r.intervalDays, r.batchLimit, Number(r.enabled), Number(r.isOverride)].join(':'),
  )].join('|')
  return { warehouseId, rules, version }
}

async function getRules(pool, { warehouseId = 0, scopeWarehouseIds = null } = {}) {
  const wid = warehouseFilter(warehouseId, { global: true })
  if (wid > 0) assertInScope(scopeWarehouseIds, wid, '循环盘规则')
  return readRules(pool, wid)
}

function normalizeRules(rules) {
  if (!Array.isArray(rules) || !rules.length || rules.length > VALID_ABC.length) {
    throw new AppError('请选择一至三个档位的规则', 400, 'CYCLE_RULES_INVALID')
  }
  const seen = new Set()
  const validInt = n => Number.isSafeInteger(n) && n > 0 && n <= 4294967295
  const result = rules.map(row => {
    const abcClass = abcFilter(row?.abcClass)
    if (!abcClass || seen.has(abcClass)) throw new AppError('档位不能为空或重复', 400, 'CYCLE_RULES_INVALID')
    seen.add(abcClass)
    if (!validInt(row.intervalDays) || !validInt(row.batchLimit)) {
      throw new AppError(abcClass + ' 类盘点周期和单次上限必须是正整数', 400, 'CYCLE_RULES_INVALID')
    }
    if (row.enabled !== undefined && typeof row.enabled !== 'boolean') {
      throw new AppError('启用状态无效', 400, 'CYCLE_RULES_INVALID')
    }
    return [abcClass, row.intervalDays, row.batchLimit, row.enabled === false ? 0 : 1]
  })
  return result.sort(([a], [b]) => a.localeCompare(b))
}

async function saveRules(pool, { warehouseId = 0, rules, scopeWarehouseIds, expectedVersion }) {
  const wid = warehouseFilter(warehouseId, { global: true, required: true })
  if (scopeWarehouseIds !== null && (!Array.isArray(scopeWarehouseIds) || scopeWarehouseIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new AppError('当前仓库授权无效，请重新登录后重试', 403, 'WAREHOUSE_SCOPE_REQUIRED')
  }
  if (wid === 0 && scopeWarehouseIds !== null) {
    throw new AppError('仅不限仓账号可修改全局默认策略', 403, 'GLOBAL_POLICY_SCOPE_DENIED')
  }
  if (wid > 0) assertInScope(scopeWarehouseIds, wid, '循环盘规则')
  const values = normalizeRules(rules)
  return withTransaction(async conn => {
    if (wid > 0) {
      const [[warehouse]] = await conn.query(
        'SELECT id FROM inventory_warehouses WHERE id=? AND is_active=1 AND deleted_at IS NULL FOR UPDATE', [wid],
      )
      if (!warehouse) throw new AppError('仓库不存在或已停用', 404, 'WAREHOUSE_NOT_FOUND')
    }
    const before = await readRules(conn, wid, { lock: 'update' })
    if (expectedVersion !== undefined && expectedVersion !== before.version) {
      throw new AppError('盘点规则已更新，请核对最新规则后再保存', 409, 'CYCLE_RULES_CHANGED')
    }
    await conn.query(
      `INSERT INTO inventory_cycle_rules (warehouse_id, abc_class, interval_days, batch_limit, enabled)
       VALUES ?
       ON DUPLICATE KEY UPDATE interval_days=VALUES(interval_days), batch_limit=VALUES(batch_limit), enabled=VALUES(enabled)`,
      [values.map(row => [wid, ...row])],
    )
    return readRules(conn, wid)
  }, { pool })
}

module.exports = { DEFAULT_INTERVAL, readRules, getRules, saveRules }
