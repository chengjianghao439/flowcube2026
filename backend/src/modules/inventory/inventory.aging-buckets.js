'use strict'

const { effectiveCostSql } = require('../../utils/costBasis')
const { quantity } = require('./inventory.lookup-quantities')

const KEYS = ['0-30', '30-60', '60-90', '90+']

// 先按分档和商品去重，同一商品在多仓有货仍只计一个 SKU。数量按基本单位汇总。
// 金额在数据库中以原始精度跨单位合计。不能将跨档的 SKU 数相加推算商品仓总数。
async function readBuckets(conn, baseJoin, params) {
  const [rows] = await conn.query(
    `SELECT age_bucket, HEX(unit) AS unit_key, MAX(unit) AS unit, DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS as_of,
            COUNT(*) AS sku_count, SUM(unit_cost = 0) AS zero_cost_count, SUM(qty) AS total_qty,
            SUM(SUM(qty * unit_cost)) OVER (PARTITION BY age_bucket) AS total_value
     FROM (
       SELECT CASE WHEN DATEDIFF(CURDATE(), c.created_at) < 30 THEN '0-30'
                   WHEN DATEDIFF(CURDATE(), c.created_at) < 60 THEN '30-60'
                   WHEN DATEDIFF(CURDATE(), c.created_at) < 90 THEN '60-90'
                   ELSE '90+' END AS age_bucket,
              c.product_id, SUM(c.remaining_qty) AS qty, ${effectiveCostSql('p')} AS unit_cost,
              NULLIF(TRIM(p.unit), '') AS unit
       ${baseJoin}
       GROUP BY age_bucket, c.product_id
     ) aged
     GROUP BY age_bucket, unit_key
     ORDER BY age_bucket, unit_key`,
    params,
  )
  const buckets = KEYS.map(bucket => {
    const group = rows.filter(r => r.age_bucket === bucket)
    const unitTotals = group.map(r => ({
      unit: r.unit || null,
      skuCount: Number(r.sku_count),
      totalQty: r.unit ? quantity(r.total_qty) : null,
    }))
    return {
      bucket, unitTotals,
      skuCount: unitTotals.reduce((n, row) => n + row.skuCount, 0),
      totalQty: unitTotals.length > 1 ? null : unitTotals.length ? unitTotals[0].totalQty : 0,
      totalValue: Number(group[0]?.total_value ?? 0),
      zeroCostSkuCount: group.reduce((n, r) => n + Number(r.zero_cost_count), 0),
    }
  })
  return { asOfDate: rows[0]?.as_of ?? null, buckets }
}

module.exports = { readBuckets }
