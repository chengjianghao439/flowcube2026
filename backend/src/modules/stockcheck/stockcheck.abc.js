'use strict'

const AppError = require('../../utils/AppError')
const { scopeFilter } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { collectExportRows, assertExportLimit, EXPORT_MAX_ROWS } = require('../../utils/exportRows')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { abcFilter, warehouseFilter, textFilter } = require('./stockcheck.filters')

function abcSource(query) {
  const warehouseId = warehouseFilter(query.warehouseId)
  const abcClass = abcFilter(query.abcClass)
  const keyword = textFilter(query.keyword, '搜索条件')
  const scope = scopeFilter(query.scopeWarehouseIds, 'a.warehouse_id')
  const where = ['p.deleted_at IS NULL', 'w.deleted_at IS NULL']
  const params = []
  if (warehouseId != null) { where.push('a.warehouse_id=?'); params.push(warehouseId) }
  if (abcClass) { where.push('a.abc_class=?'); params.push(abcClass) }
  if (keyword) {
    where.push('(p.code LIKE ? OR p.name LIKE ? OR p.article_number LIKE ? OR p.spec LIKE ? OR p.color LIKE ?)')
    params.push(...Array(5).fill(`%${keyword}%`))
  }
  const sql = `FROM product_abc_classes a
    JOIN product_items p ON p.id=a.product_id
    JOIN inventory_warehouses w ON w.id=a.warehouse_id
   WHERE ${where.join(' AND ')}${scope.sql}`
  return { sql, params: [...params, ...scope.params] }
}

function formatClass(row) {
  return {
    id: row.id, warehouseId: row.warehouse_id, warehouseName: row.warehouse_name,
    productId: row.product_id, productCode: row.product_code, productName: row.product_name,
    articleNumber: row.article_number || null, spec: row.spec || null, color: row.color || null,
    abcClass: row.abc_class, metricType: row.metric_type, metricValue: Number(row.metric_value),
    cumulativePct: Number(row.cumulative_pct), windowDays: row.window_days, computedAt: row.computed_at,
  }
}

// 每次重算都是本仓整批替换，新记录取得新主键。相同总数也必须拒绝跨重算拼页。
// 无分页参数的旧客户端仍读数组。旧版和导出在单个只读快照中按 500 条收齐。
async function readAbc(pool, query = {}, { exporting = false } = {}) {
  const { sql, params } = abcSource(query)
  const paged = !exporting && (query.page != null || query.pageSize != null || query.snapshotId != null)
  return withReadSnapshot(pool, async conn => {
    const [[summary]] = await conn.query(
      `SELECT COUNT(*) AS total, CAST(COALESCE(SUM(a.id),0) AS CHAR) AS id_sum ${sql}`, params,
    )
    const total = Number(summary.total)
    const snapshotId = `${summary.id_sum}-${total}`
    if (query.snapshotId != null && query.snapshotId !== snapshotId) {
      throw new AppError('分档结果已更新，请刷新后重新查看', 409, 'ABC_RESULTS_CHANGED')
    }
    async function readPage(options) {
      const { page, pageSize, offset } = normalizePagination(options)
      const [rows] = offset >= total ? [[]] : await conn.query(
        `SELECT a.id, a.warehouse_id, w.name AS warehouse_name, a.product_id, p.code AS product_code, p.name AS product_name,
                p.article_number, p.spec, p.color,
                a.abc_class, a.metric_type, a.metric_value, a.cumulative_pct, a.window_days, a.computed_at
           ${sql} ORDER BY a.warehouse_id, a.metric_value DESC, a.product_id LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return { list: rows.map(formatClass), pagination: { page, pageSize, total }, snapshotId }
    }
    if (paged) return readPage(query)
    if (exporting) assertExportLimit(total)
    if (!exporting && total > EXPORT_MAX_ROWS) {
      throw new AppError('分档结果过多，请按仓库或档位缩小范围', 400, 'ABC_LIST_LIMIT_EXCEEDED')
    }
    return (await collectExportRows(readPage)).list
  })
}

module.exports = { readAbc }
