/**
 * 客户授信口径（文档 05）。集中一处实现，供占库校验、客户用信接口、看板复用，避免口径漂移。
 *
 * 已用授信 = max(0, 未清应收余额(A) + 在途订单敞口(B) - 未核销预收(C))。
 * 必须传事务连接 conn：额度校验要在客户行锁 FOR UPDATE 内、同一事务读，才能挡住
 * "同客户两单并发都读到旧已用值、双双放行、合计超限"的竞态（docs/claude-md-archive-2026-09-04.md 第 11 节）。
 */
const { decimalUnits, halfUp } = require('../modules/accounting/voucher-sale-money')
const { moneyNumber } = require('./decimalMoney')

// 折扣按未发比例分摊时，MySQL 的 DECIMAL 结果可能超过四位小数。
// 保留 DECIMAL 的全部小数位，合计、抵减及排除本单后统一取四位。
const EXPOSURE_SCALE = 30
const FOUR_PLACES = 10n ** BigInt(EXPOSURE_SCALE - 4)
function exposureUnits(value) {
  const text = String(value ?? 0).trim()
  return text.startsWith('-') ? -decimalUnits(text.slice(1), EXPOSURE_SCALE) : decimalUnits(text, EXPOSURE_SCALE)
}
function usedAmount(units) {
  return units > 0n ? moneyNumber(halfUp(units, FOUR_PLACES)) : 0
}

async function getCustomerCreditUsed(conn, customerId, { excludeSaleOrderId = null } = {}) {
  const excludeOrderSql = excludeSaleOrderId != null ? ' AND (pr.order_id IS NULL OR pr.order_id <> ?)' : ''
  const excludeSaleSql = excludeSaleOrderId != null ? ' AND so.id <> ?' : ''
  const params = excludeSaleOrderId != null ? [customerId, Number(excludeSaleOrderId)] : [customerId]
  // (A) 未清应收：payment_records type=2 未付清的 balance（同时覆盖关联销售单应收与带 party_id 的手工应收）
  const [[a]] = await conn.query(
    `SELECT COALESCE(SUM(pr.balance), 0) AS used
     FROM payment_records pr
     LEFT JOIN sale_orders so ON so.id = pr.order_id
     WHERE pr.type = 2 AND pr.status IN (1, 2)
       AND COALESCE(so.customer_id, pr.party_id) = ?${excludeOrderSql}`,
    params,
  )
  // (B) 在途敞口：按未发数量占比计算未发净额，避免退货冲减 pr.total_amount 后把已退金额重新算成在途敞口
  const [[b]] = await conn.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN so.total_amount > 0 THEN GREATEST(0,
           (so.total_amount - COALESCE(so.discount_amount, 0))
           * COALESCE((SELECT SUM(GREATEST(0, soi.quantity - soi.shipped_qty) * soi.unit_price)
                         FROM sale_order_items soi WHERE soi.order_id = so.id), 0)
           / so.total_amount)
         ELSE 0
       END
     ), 0) AS used_open
     FROM sale_orders so
     WHERE so.customer_id = ? AND so.status IN (2, 3, 6) AND so.deleted_at IS NULL${excludeSaleSql}`,
    params,
  )
  // (C) 客户未核销预收款余额抵减敞口（含退货转预收的信用余额），结果下限为 0
  const [[adv]] = await conn.query(
    `SELECT COALESCE(SUM(balance), 0) AS advance_credit
       FROM payment_receipts
      WHERE type = 2 AND deleted_at IS NULL AND balance > 0 AND party_id = ?`,
    [customerId],
  )
  return usedAmount(exposureUnits(a.used) + exposureUnits(b.used_open) - exposureUnits(adv?.advance_credit))
}

// Fixed-size batch for approved-request lists. Same A+B-C source predicates as above.
async function getCustomerCreditUsedForOrders(db, orders) {
  if (!orders.length) return new Map()
  const customerIds = [...new Set(orders.map(o => Number(o.customer_id)))]
  const [rows] = await db.query(`SELECT customer_id,order_id,SUM(amount) AS used FROM (
    SELECT COALESCE(so.customer_id, pr.party_id) AS customer_id, COALESCE(so.id, 0) AS order_id, pr.balance AS amount
    FROM payment_records pr LEFT JOIN sale_orders so ON so.id=pr.order_id
    WHERE pr.type=2 AND pr.status IN (1,2) AND COALESCE(so.customer_id, pr.party_id) IN (?)
    UNION ALL
    SELECT so.customer_id, so.id,
      CASE WHEN so.total_amount > 0 THEN GREATEST(0,
        (so.total_amount - COALESCE(so.discount_amount, 0))
        * COALESCE((SELECT SUM(GREATEST(0, soi.quantity - soi.shipped_qty) * soi.unit_price)
                      FROM sale_order_items soi WHERE soi.order_id = so.id), 0)
        / so.total_amount) ELSE 0 END
    FROM sale_orders so
    WHERE so.customer_id IN (?) AND so.status IN (2,3,6) AND so.deleted_at IS NULL
    UNION ALL
    SELECT r.party_id AS customer_id, 0 AS order_id, -r.balance AS amount
    FROM payment_receipts r
    WHERE r.type=2 AND r.deleted_at IS NULL AND r.balance > 0 AND r.party_id IN (?)
  ) credit_parts GROUP BY customer_id,order_id`, [customerIds, customerIds, customerIds])
  const totals = new Map(), own = new Map()
  for (const r of rows) {
    const amount = exposureUnits(r.used)
    totals.set(Number(r.customer_id),(totals.get(Number(r.customer_id)) || 0n)+amount)
    if (Number(r.order_id) > 0) own.set(Number(r.order_id),amount)
  }
  return new Map(orders.map(o => {
    const net = (totals.get(Number(o.customer_id)) || 0n) - (own.get(Number(o.id)) || 0n)
    return [Number(o.id), usedAmount(net)]
  }))
}

module.exports = { getCustomerCreditUsed, getCustomerCreditUsedForOrders }
