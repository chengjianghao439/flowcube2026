const { effectiveCostSql, effectiveCostSourceSql } = require('../../utils/costBasis')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { readBuckets } = require('./inventory.aging-buckets')
const { createAgingSnapshots } = require('./inventory.aging-snapshots')
const snapshots = createAgingSnapshots()
const AppError = require('../../utils/AppError')
const { normalizePagination } = require('../../utils/pagination')
const { pool } = require('../../config/db')
const { scopeFilter } = require('../../utils/warehouseScope')

/**
 * 库龄与呆滞报表（文档 09）。纯只读：直接聚合容器事实表 inventory_containers（status=1 ACTIVE），
 * 不读缓存、不写、不 FOR UPDATE，不碰任何库存扣减判定。全程接仓库数据权限 scopeFilter(c.warehouse_id)。
 *
 * 库龄取本仓入库日至快照业务日的日历天数，调拨或拆分后按新容器重新起算。
 * 金额按当前不含税单位成本估算。无非零均价及进价时按零估值，出库快照和实际账款不受影响。
 * 呆滞 = 某商品×某仓仍有在库，且从未出库或最近出库距今超过 staleDays 个业务日历日。
 */

const UNIT_COST = effectiveCostSql('p')
const VALUE_EXPR = `c.remaining_qty * (${UNIT_COST})`
const AGE_EXPR = 'DATEDIFF(report_day.today, c.created_at)'

/** 每个商品仓一行。旧分组键兼容不变，实际边界为 0–29、30–59、60–89、90 天起。 */
async function getInventoryAging(query) {
  const { page = 1, pageSize = 20, keyword = '', warehouseId = null, staleDays = 90 } = query
  if (![page, pageSize].every(v => Number.isSafeInteger(Number(v)) && Number(v) > 0)) throw new AppError('分页参数无效', 400)
  const pagination = normalizePagination({ page, pageSize })
  if (!Number.isSafeInteger(pagination.offset)) throw new AppError('分页参数无效', 400)
  if (!Number.isSafeInteger(Number(staleDays)) || Number(staleDays) < 1) throw new AppError('滞销天数无效', 400)
  const filters = { keyword, warehouseId, staleDays: Number(staleDays), scopeWarehouseIds: query.scopeWarehouseIds }
  if (query.readMode === 'snapshot') {
    return snapshots.getPage({
      ...filters, page: pagination.page, pageSize: pagination.pageSize,
      snapshotId: query.snapshotId, userId: query.userId, device: query.device,
    }, limit => readReport(filters, { page: 1, pageSize: limit, offset: 0 }))
  }
  return readReport(filters, pagination)
}

function readReport({ keyword, warehouseId, staleDays, scopeWarehouseIds }, pagination) {
  const conds = ['c.status = 1', 'c.remaining_qty > 0', 'c.deleted_at IS NULL', 'p.deleted_at IS NULL']
  const params = []
  if (keyword) { conds.push('(p.code LIKE ? OR p.name LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`) }
  if (warehouseId) { conds.push('c.warehouse_id = ?'); params.push(warehouseId) }
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const where = conds.join(' AND ') + scope.sql
  const whereParams = [...params, ...scope.params]

  const baseJoin = `
    FROM inventory_containers c
    JOIN product_items p ON p.id = c.product_id
    JOIN inventory_warehouses w ON w.id = c.warehouse_id AND w.deleted_at IS NULL`

  return withReadSnapshot(pool, async conn => {
    const { buckets, asOfDate } = await readBuckets(conn, `${baseJoin} WHERE ${where}`, whereParams)
    const { list, total } = asOfDate
      ? await readPage(conn, { baseJoin, where, whereParams, pagination, asOfDate, staleDays })
      : { list: [], total: 0 }
    return { asOfDate, buckets, list, pagination: { page: pagination.page, pageSize: pagination.pageSize, total }, staleDays }
  })
}

// 分页排序与上次出库无关，先取当前页，再按商品、仓库、类型、时间取最新一笔。
// 保留 idx_inv_logs_dim 完整排序前缀，MySQL 可反向读取首条。只按时间排序会在相关查询中再排序整段流水。
// 汇总与明细共用第一条 SQL 返回的业务日。
async function readPage(conn, { baseJoin, where, whereParams, pagination, asOfDate, staleDays }) {
  const [rows] = await conn.query(
    `SELECT stock.*, lo.last_outbound_at, DATEDIFF(?, lo.last_outbound_at) AS days_since_outbound
     FROM (
       SELECT COUNT(*) OVER() AS pair_count, c.product_id, p.code AS product_code, p.name AS product_name, NULLIF(TRIM(p.unit), '') AS unit,
            p.article_number, p.spec, p.color,
            c.warehouse_id, w.name AS warehouse_name,
            SUM(CASE WHEN ${AGE_EXPR} < 30 THEN c.remaining_qty ELSE 0 END)               AS qty_0_30,
            SUM(CASE WHEN ${AGE_EXPR} BETWEEN 30 AND 59 THEN c.remaining_qty ELSE 0 END)   AS qty_30_60,
            SUM(CASE WHEN ${AGE_EXPR} BETWEEN 60 AND 89 THEN c.remaining_qty ELSE 0 END)   AS qty_60_90,
            SUM(CASE WHEN ${AGE_EXPR} >= 90 THEN c.remaining_qty ELSE 0 END)               AS qty_90p,
            SUM(c.remaining_qty)                                                            AS total_qty,
            ROUND(SUM(c.remaining_qty * ${AGE_EXPR}) / NULLIF(SUM(c.remaining_qty),0), 1)   AS avg_age_days,
            MAX(${AGE_EXPR})                                                                AS max_age_days,
            SUM(${VALUE_EXPR})                                                              AS total_value,
            ${UNIT_COST} AS unit_cost, ${effectiveCostSourceSql('p')} AS unit_cost_source
       ${baseJoin}
       CROSS JOIN (SELECT CAST(? AS DATE) AS today) report_day
       WHERE ${where}
       GROUP BY c.product_id, c.warehouse_id
       ORDER BY total_value DESC, c.product_id ASC, c.warehouse_id ASC LIMIT ? OFFSET ?
     ) stock
     LEFT JOIN LATERAL (
       SELECT l.created_at AS last_outbound_at
       FROM inventory_logs l
       WHERE l.product_id = stock.product_id AND l.warehouse_id = stock.warehouse_id AND l.type = 2
       ORDER BY l.product_id DESC, l.warehouse_id DESC, l.type DESC, l.created_at DESC LIMIT 1
     ) lo ON TRUE
     ORDER BY stock.total_value DESC, stock.product_id ASC, stock.warehouse_id ASC`,
    [asOfDate, asOfDate, ...whereParams, pagination.pageSize, pagination.offset],
  )

  let total = Number(rows[0]?.pair_count ?? 0)
  if (!rows.length && pagination.offset) {
    const [[count]] = await conn.query(
      `SELECT COUNT(DISTINCT c.product_id, c.warehouse_id) AS total ${baseJoin} WHERE ${where}`, whereParams,
    )
    total = Number(count.total)
  }
  const list = rows.map(r => {
    const daysSinceOutbound = r.days_since_outbound == null ? null : Number(r.days_since_outbound)
    const isStale = daysSinceOutbound == null || daysSinceOutbound > staleDays
    return {
      id: `${r.product_id}-${r.warehouse_id}`,
      productId: r.product_id,
      productCode: r.product_code,
      productName: r.product_name,
      unit: r.unit,
      articleNumber: r.article_number || null,
      spec: r.spec || null,
      color: r.color || null,
      warehouseId: r.warehouse_id,
      warehouseName: r.warehouse_name,
      qty0_30: Number(r.qty_0_30),
      qty30_60: Number(r.qty_30_60),
      qty60_90: Number(r.qty_60_90),
      qty90p: Number(r.qty_90p),
      totalQty: Number(r.total_qty),
      avgAgeDays: r.avg_age_days != null ? Number(r.avg_age_days) : 0,
      maxAgeDays: r.max_age_days != null ? Number(r.max_age_days) : 0,
      totalValue: Number(r.total_value),
      unitCost: Number(r.unit_cost),
      unitCostSource: r.unit_cost_source,
      lastOutboundAt: r.last_outbound_at,
      daysSinceOutbound,
      isStale,
    }
  })
  return { list, total }
}

module.exports = { getInventoryAging }
