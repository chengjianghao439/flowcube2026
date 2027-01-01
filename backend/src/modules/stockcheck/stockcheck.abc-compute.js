'use strict'

const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { withTransaction } = require('../../utils/tx')
const { warehouseFilter } = require('./stockcheck.filters')

const STOCK_METRIC = `
  SELECT c.product_id, SUM(c.remaining_qty * COALESCE(NULLIF(p.avg_cost,0), p.cost_price, 0)) AS metric_value
    FROM inventory_containers c JOIN product_items p ON p.id=c.product_id AND p.deleted_at IS NULL
   WHERE c.warehouse_id=? AND c.status=1 AND c.deleted_at IS NULL
   GROUP BY c.product_id HAVING metric_value > 0`

const SOLD_METRIC = `
  SELECT wti.product_id, SUM(wti.picked_qty * COALESCE(NULLIF(p.avg_cost,0), p.cost_price, 0)) AS metric_value
    FROM warehouse_tasks wt JOIN warehouse_task_items wti ON wti.task_id=wt.id
    JOIN product_items p ON p.id=wti.product_id AND p.deleted_at IS NULL
   WHERE wt.warehouse_id=? AND wt.task_type='sale_out' AND wt.status=7 AND wt.deleted_at IS NULL
     AND wt.shipped_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY) AND wt.shipped_at <= NOW()
   GROUP BY wti.product_id HAVING metric_value > 0`

function parseDays(value) {
  const days = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(days) || days < 1 || days > 4294967295) {
    throw new AppError('统计天数必须是正整数', 400, 'ABC_WINDOW_INVALID')
  }
  return days
}

// 分档页可能已经筛选或没有命中。重算取整仓的已保存口径，不需要加载商品明细。
async function readBasis(db, { warehouseId, scopeWarehouseIds = null }) {
  const wid = warehouseFilter(warehouseId, { required: true })
  assertInScope(scopeWarehouseIds, wid, 'ABC分类')
  return basisForWarehouse(db, wid)
}

async function basisForWarehouse(db, wid) {
  const [[row]] = await db.query(
    `SELECT w.id, COUNT(a.id) AS total, CAST(COALESCE(SUM(a.id),0) AS CHAR) AS id_sum,
            MIN(a.metric_type) AS min_metric, MAX(a.metric_type) AS max_metric,
            MIN(a.window_days) AS min_days, MAX(a.window_days) AS max_days
       FROM inventory_warehouses w LEFT JOIN product_abc_classes a ON a.warehouse_id=w.id
      WHERE w.id=? AND w.is_active=1 AND w.deleted_at IS NULL
      GROUP BY w.id`, [wid],
  )
  if (!row) throw new AppError('仓库不存在或已停用', 404, 'WAREHOUSE_NOT_FOUND')
  const stock = row.min_metric === 'stock_value' && row.max_metric === 'stock_value'
  const sales = row.min_metric === 'sold_value' && row.max_metric === 'sold_value'
    && row.min_days > 0 && row.min_days === row.max_days
  return {
    warehouseId: wid, version: [wid, row.total, row.id_sum].join(':'),
    metricType: stock ? 'stock_value' : sales ? 'sold_value' : null,
    windowDays: sales ? Number(row.min_days) : null,
    mixed: Number(row.total) > 0 && !sales && !stock,
  }
}

// 聚合前独占目标仓的档案行，同仓其他重算等提交后再读取来源。来源商品及容器只做一致性读。
async function classify(conn, warehouseId, metricType, days, expectedVersion) {
  const [[warehouse]] = await conn.query(
    `SELECT id, DATEDIFF(CURDATE(), '1000-01-01') AS max_days
       FROM inventory_warehouses WHERE id=? AND is_active=1 AND deleted_at IS NULL FOR UPDATE`, [warehouseId],
  )
  if (!warehouse) throw new AppError('仓库不存在或已停用', 404, 'WAREHOUSE_NOT_FOUND')
  if (days > warehouse.max_days) throw new AppError('统计天数超出日期范围', 400, 'ABC_WINDOW_INVALID')

  if (expectedVersion !== undefined) {
    // 首个一致性读在仓库锁之后。同仓另一个发布者先提交时，本次必须看到新版本。
    const current = await basisForWarehouse(conn, warehouseId)
    if (current.version !== expectedVersion) {
      throw new AppError('本仓分档结果已更新，请核对最新统计口径后再重算', 409, 'ABC_RESULTS_CHANGED')
    }
  }

  // 只在两个固定 SQL 模板中选择。数量×成本按原 DECIMAL 精度排序，先比较再舍入显示占比。
  const stock = metricType === 'stock_value'
  const [rows] = await conn.query(
    `WITH metrics AS (${stock ? STOCK_METRIC : SOLD_METRIC}),
     ranked AS (
       SELECT product_id, metric_value, SUM(metric_value) OVER () AS total_value,
              SUM(metric_value) OVER (ORDER BY metric_value DESC, product_id ROWS UNBOUNDED PRECEDING) AS running_value
         FROM metrics
     )
     SELECT product_id, metric_value, ROUND(total_value,2) AS total_metric,
            CASE WHEN running_value * 100 <= total_value * 80 THEN 'A'
                 WHEN running_value * 100 <= total_value * 95 THEN 'B'
                 ELSE 'C' END AS abc_class,
            ROUND(running_value / total_value,6) AS cumulative_pct, NOW() AS computed_at
       FROM ranked ORDER BY metric_value DESC, product_id`,
    stock ? [warehouseId] : [warehouseId, days],
  )
  return rows
}

async function recompute(pool, { warehouseId, metricType = 'sold_value', windowDays = 90, expectedVersion, scopeWarehouseIds = null }) {
  const wid = warehouseFilter(warehouseId, { required: true })
  assertInScope(scopeWarehouseIds, wid, 'ABC分类')
  if (metricType !== 'sold_value' && metricType !== 'stock_value') {
    throw new AppError('分档统计口径无效', 400, 'ABC_METRIC_INVALID')
  }
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'string'
    || !/^[1-9]\d{0,19}:(?:0|[1-9]\d{0,19}):(?:0|[1-9]\d{0,39})$/.test(expectedVersion))) {
    throw new AppError('分档结果版本无效，请重新核对', 400, 'ABC_VERSION_INVALID')
  }
  const days = parseDays(windowDays)
  return withTransaction(async conn => {
    const rows = await classify(conn, wid, metricType, days, expectedVersion)
    await conn.query('DELETE FROM product_abc_classes WHERE warehouse_id=?', [wid])
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500).map(r => [
        wid, r.product_id, r.abc_class, metricType, r.metric_value, r.cumulative_pct, days, r.computed_at,
      ])
      const [result] = await conn.query(
        `INSERT INTO product_abc_classes
           (warehouse_id,product_id,abc_class,metric_type,metric_value,cumulative_pct,window_days,computed_at) VALUES ?`,
        [batch],
      )
      if (result.affectedRows !== batch.length) {
        throw new AppError('分档写入不完整，请重试', 409, 'ABC_RECOMPUTE_INCOMPLETE')
      }
    }
    return { warehouseId: wid, metricType, windowDays: days, classified: rows.length, totalMetric: Number(rows[0]?.total_metric ?? 0) }
  }, { pool })
}

module.exports = { recompute, readBasis }
