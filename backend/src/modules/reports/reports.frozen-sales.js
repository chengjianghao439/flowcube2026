'use strict'

const { frozenAmountJoin, frozenAmountColumns, viewFrozenAmounts } = require('../sale/sale.frozen-amounts')

// 利润按创建日期、KPI 按业务日期。先按同一整单权限及时间窗口取调量单，
// 复用出库按原行预算计算的两个分位终点，避免 SQL 自行实现分数分摊及舍入。
const saleEligibility = `so.deleted_at IS NULL AND (so.status = 4 OR (so.status = 3 AND EXISTS (
  SELECT 1 FROM sale_order_items si_s WHERE si_s.order_id = so.id AND COALESCE(si_s.shipped_qty, 0) > 0
)))`

async function readAdjustedSales(conn, where, params) {
  const [rows] = await conn.query(
    `SELECT so.id, DATE_FORMAT(so.sale_date, '%Y-%m-%d') AS saleDay,
            ${frozenAmountColumns('so', { adjustedOnly: true })}
       FROM sale_orders so ${frozenAmountJoin()}
       ${where} AND frozen_basis.order_id IS NOT NULL
       HAVING _frozenAmount IS NOT NULL`, params,
  )
  const result = []
  for (const row of rows) {
    const { frozenNetAmount, shippedNetAmount } = viewFrozenAmounts(row, { adjustedOnly: true })
    if (frozenNetAmount == null) continue
    result.push({ id: row.id, saleDay: row.saleDay, target: frozenNetAmount, earned: shippedNetAmount })
  }
  return result
}

// 不把完整快照传回 SQL。按单号物化为一单一行，先替换再算税、退货、排行和分页。
// 无调量单时保留原 SQL 及绑定参数，含普通单未改量时的原始比例精度。
function adjustedSaleJoin(sales, start, end) {
  const selected = start == null ? sales : sales.filter(row => row.saleDay >= start && row.saleDay < end)
  if (!selected.length) return { sql: '', params: [], earned: sql => sql, target: sql => sql }
  return {
    sql: `LEFT JOIN (
            SELECT order_id, MAX(target) AS target, MAX(earned) AS earned
            FROM JSON_TABLE(?, '$[*]' COLUMNS (
              order_id BIGINT UNSIGNED PATH '$.id',
              target DECIMAL(18,2) PATH '$.target', earned DECIMAL(18,2) PATH '$.earned'
            )) amounts GROUP BY order_id
          ) adjusted ON adjusted.order_id = so.id`,
    params: [JSON.stringify(selected.map(({ id, target, earned }) => ({ id, target, earned })))],
    earned: sql => `COALESCE(MAX(adjusted.earned), ${sql})`,
    target: sql => `COALESCE(MAX(adjusted.target), ${sql})`,
  }
}

module.exports = { saleEligibility, readAdjustedSales, adjustedSaleJoin }
