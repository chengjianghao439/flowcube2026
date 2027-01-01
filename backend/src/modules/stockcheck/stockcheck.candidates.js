'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { warehouseFilter, abcFilter, textFilter } = require('./stockcheck.filters')
const { readRules } = require('./stockcheck.cycle-rules')

/**
 * 生成抽盘候选商品 id（文档 08）。三模式：
 *   abc: 某 ABC 类 + 到期未盘(coverage) + batch_limit，缺口最久排前
 *   zone: 某库区/货架的 ACTIVE 容器涉及商品
 *   manual: 直接用传入 productIds
 */
async function getCycleCandidates(pool, { warehouseId, scopeType, scopeValue, productIds = null, scopeWarehouseIds = null }) {
  const wid = warehouseFilter(warehouseId, { required: true })
  assertInScope(scopeWarehouseIds, wid, '循环盘候选')
  if (scopeType === 'manual') {
    const ids = [...new Set((productIds || []).map(Number).filter(n => n > 0))]
    return { productIds: ids, scopeType: 'manual', scopeValue: 'manual' }
  }
  if (scopeType === 'zone') {
    return zoneCandidates(pool, wid, scopeValue)
  }
  if (scopeType !== undefined && scopeType !== 'abc') throw new AppError('抽盘方式无效', 400, 'INVALID_FILTER')
  const cls = scopeValue === undefined ? 'A' : abcFilter(scopeValue)
  if (!cls) throw new AppError('请选择分档类别', 400, 'INVALID_FILTER')
  return withReadSnapshot(pool, async conn => {
    const { enabled, productIds } = await abcCandidates(conn, wid, cls)
    return { productIds, scopeType: 'abc', scopeValue: cls, enabled }
  })
}

async function zoneCandidates(conn, wid, scopeValue) {
  const zone = textFilter(scopeValue, '库区')
  if (!zone) throw new AppError('请指定库区或货架', 400, 'INVALID_FILTER')
  const [rows] = await conn.query(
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

async function abcCandidates(conn, wid, cls, lock) {
  const { rules } = await readRules(conn, wid, { lock })
  const { enabled, intervalDays, batchLimit } = rules.find(r => r.abcClass === cls)
  const productIds = enabled ? await loadAbcCandidates(conn, wid, cls, intervalDays, batchLimit) : []
  return { productIds, enabled, intervalDays, scopeValue: cls }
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

// 候选查询只是预览。建单在自己的 READ COMMITTED 事务内先锁仓库，再复核规则、分档和本批范围。
// 仓库与规则只取共享锁。商品策略、账面数量和提交时漂移仍由盘点服务核对。
async function lockedCandidates(conn, warehouseId, scopeType, scopeValue) {
  const cls = scopeType === 'abc' ? abcFilter(scopeValue) : null
  if (scopeType === 'abc' && !cls) throw new AppError('请选择分档类别', 400, 'INVALID_FILTER')
  const [[warehouse]] = await conn.query(
    'SELECT id, name FROM inventory_warehouses WHERE id=? AND is_active=1 AND deleted_at IS NULL FOR SHARE', [warehouseId],
  )
  if (!warehouse) throw new AppError('仓库不存在或已停用', 404, 'WAREHOUSE_NOT_FOUND')
  const selection = scopeType === 'abc'
    ? await abcCandidates(conn, warehouseId, cls, 'share')
    : await zoneCandidates(conn, warehouseId, scopeValue)
  return { ...selection, warehouseName: warehouse.name }
}

function assertSelectedProducts(selectedIds, eligibleIds) {
  const allowed = new Set(eligibleIds.map(Number))
  if (selectedIds.some(id => !allowed.has(Number(id)))) {
    throw new AppError('抽盘范围已变化，请重新查询候选商品后再下发', 409, 'STOCKCHECK_CANDIDATES_CHANGED')
  }
}

module.exports = { getCycleCandidates, lockedCandidates, assertSelectedProducts }
