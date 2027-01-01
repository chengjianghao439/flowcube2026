/**
 * 客户授信口径（文档 05）。集中一处实现，供占库校验、客户用信接口、看板复用，避免口径漂移。
 *
 * 已用授信 = max(0, 未清应收余额(A) + 在途订单敞口(B) - 未核销预收(C))。
 * 必须传事务连接 conn：额度校验要在客户行锁 FOR UPDATE 内、同一事务读，才能挡住
 * "同客户两单并发都读到旧已用值、双双放行、合计超限"的竞态（docs/claude-md-archive-2026-09-04.md 第 11 节）。
 */
const { decimalUnits, halfUp } = require('../modules/accounting/voucher-sale-money')
const { creditNumber } = require('./creditAmounts')
const { cashNumber, cashText } = require('./cashMoney')
const { frozenAmountColumns, frozenAmountJoin, readFrozenAmounts } = require('../modules/sale/sale.frozen-amounts')

// 折扣按未发比例分摊时，MySQL 的 DECIMAL 结果可能超过四位小数。
// 保留 DECIMAL 的全部小数位，合计、抵减及排除本单后统一取四位。
const EXPOSURE_SCALE = 30
const FOUR_PLACES = 10n ** BigInt(EXPOSURE_SCALE - 4)
function exposureUnits(value) {
  const text = String(value ?? 0).trim()
  return text.startsWith('-') ? -decimalUnits(text.slice(1), EXPOSURE_SCALE) : decimalUnits(text, EXPOSURE_SCALE)
}
function usedAmount(units) {
  return units > 0n ? creditNumber(halfUp(units, FOUR_PLACES)) : 0
}

// Keep the unfrozen / legacy DECIMAL calculation intact. For a frozen order, the two cash
// endpoints are computed from the same order and item snapshot in this query, with no N+1.
const openOrders = `SELECT so.customer_id, so.id AS order_id,
       CASE WHEN so.total_amount > 0 THEN GREATEST(0,
         (so.total_amount - COALESCE(so.discount_amount, 0))
         * COALESCE((SELECT SUM(GREATEST(0, soi.quantity - soi.shipped_qty) * soi.unit_price)
                       FROM sale_order_items soi WHERE soi.order_id = so.id), 0)
         / so.total_amount) ELSE 0 END AS used_open,
       ${frozenAmountColumns('so', { adjustedOnly: true })}
     FROM sale_orders so ${frozenAmountJoin()}
     WHERE so.status IN (2,3,6) AND so.deleted_at IS NULL`

function openUnits(amounts, fallback) {
  // A partial shipment alone must not round an existing four-place exposure to cents.
  return exposureUnits(amounts?.adjusted ? cashText(amounts.openCents) : fallback)
}

async function getSaleCreditExposure(conn, customerId, excludeSaleOrderId, nominalNet) {
  const excludeOrderSql = excludeSaleOrderId != null ? ' AND (pr.order_id IS NULL OR pr.order_id <> ?)' : ''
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
  // (B) 只计未发。已退和已收在 A、C 中处理，不能从当前应收倒推发货进度。
  const [orders] = await conn.query(`${openOrders} AND so.customer_id = ?`, [customerId])
  let open = 0n
  let thisAmount = nominalNet
  for (const order of orders) {
    if (excludeSaleOrderId != null && Number(order.order_id) === Number(excludeSaleOrderId)) {
      if (nominalNet !== undefined) {
        const amounts = readFrozenAmounts(order)
        if (amounts?.adjusted) thisAmount = cashNumber(amounts.targetCents)
      }
      continue
    }
    open += openUnits(readFrozenAmounts(order), order.used_open)
  }
  // (C) 客户未核销预收款余额抵减敞口（含退货转预收的信用余额），结果下限为 0
  const [[adv]] = await conn.query(
    `SELECT COALESCE(SUM(balance), 0) AS advance_credit
       FROM payment_receipts
      WHERE type = 2 AND deleted_at IS NULL AND balance > 0 AND party_id = ?`,
    [customerId],
  )
  return { used: usedAmount(exposureUnits(a.used) + open - exposureUnits(adv?.advance_credit)), thisAmount }
}

async function getCustomerCreditUsed(conn, customerId, { excludeSaleOrderId = null } = {}) {
  return (await getSaleCreditExposure(conn, customerId, excludeSaleOrderId)).used
}

// Fixed-size batch for approved-request lists. Same A+B-C source predicates as above.
async function getCustomerCreditUsedForOrders(db, orders) {
  if (!orders.length) return new Map()
  const customerIds = [...new Set(orders.map(o => Number(o.customer_id)))]
  // One open-order row per order. Separate A/B/C groups keep the one B proof intact even when A exists.
  const [rows] = await db.query(`SELECT customer_id,order_id,SUM(amount) AS used,ANY_VALUE(_frozenAmount) AS _frozenAmount FROM (
    SELECT COALESCE(so.customer_id, pr.party_id) AS customer_id, COALESCE(so.id, 0) AS order_id,
           pr.balance AS amount, NULL AS _frozenAmount, 1 AS source_part
    FROM payment_records pr LEFT JOIN sale_orders so ON so.id=pr.order_id
    WHERE pr.type=2 AND pr.status IN (1,2) AND COALESCE(so.customer_id, pr.party_id) IN (?)
    UNION ALL
    SELECT customer_id,order_id,used_open,_frozenAmount,2 FROM
      (${openOrders} AND so.customer_id IN (?)) open_sales
    UNION ALL
    SELECT r.party_id AS customer_id, 0 AS order_id, -r.balance AS amount, NULL,3
    FROM payment_receipts r
    WHERE r.type=2 AND r.deleted_at IS NULL AND r.balance > 0 AND r.party_id IN (?)
  ) credit_parts GROUP BY customer_id,order_id,source_part`, [customerIds, customerIds, customerIds])
  const totals = new Map(), own = new Map()
  for (const r of rows) {
    const amount = openUnits(readFrozenAmounts(r), r.used)
    totals.set(Number(r.customer_id),(totals.get(Number(r.customer_id)) || 0n)+amount)
    if (Number(r.order_id) > 0) own.set(Number(r.order_id),(own.get(Number(r.order_id)) || 0n) + amount)
  }
  return new Map(orders.map(o => {
    const net = (totals.get(Number(o.customer_id)) || 0n) - (own.get(Number(o.id)) || 0n)
    return [Number(o.id), usedAmount(net)]
  }))
}

// 一次读取有授信额度的客户。应收与预收已按客户汇总，每户只取一次；在途逐单按同一冻结依据计入。
// 合计后再判断是否超限，避免把原单头推算未超限、实际已超限的客户提前过滤掉。
async function getCreditWarningRows(conn) {
  const [rows] = await conn.query(
    `SELECT c.id, c.name, c.credit_limit,
            COALESCE(a.used_receivable, 0) - COALESCE(adv.advance_credit, 0) AS used,
            b.order_id, b.used_open, b._frozenAmount
     FROM sale_customers c
     LEFT JOIN (
        SELECT COALESCE(so.customer_id, pr.party_id) AS customer_id, SUM(pr.balance) AS used_receivable
        FROM payment_records pr LEFT JOIN sale_orders so ON so.id=pr.order_id
        WHERE pr.type=2 AND pr.status IN (1,2) AND COALESCE(so.customer_id, pr.party_id) IS NOT NULL
        GROUP BY COALESCE(so.customer_id, pr.party_id)
     ) a ON a.customer_id = c.id
     LEFT JOIN (${openOrders}) b ON b.customer_id = c.id
     LEFT JOIN (
        SELECT party_id AS customer_id, SUM(balance) AS advance_credit
        FROM payment_receipts
        WHERE type=2 AND deleted_at IS NULL AND balance > 0 AND party_id IS NOT NULL
        GROUP BY party_id
     ) adv ON adv.customer_id = c.id
     WHERE c.deleted_at IS NULL AND c.credit_limit IS NOT NULL`,
  )
  const customers = new Map()
  for (const row of rows) {
    const id = Number(row.id)
    if (!customers.has(id)) {
      customers.set(id, { id, name: row.name, credit_limit: row.credit_limit, units: exposureUnits(row.used) })
    }
    if (row.order_id != null) customers.get(id).units += openUnits(readFrozenAmounts(row), row.used_open)
  }
  // 额度为零表示不允许赊欠。只有未启用（NULL）和合计取四位后没有占用的客户免于预警。
  return [...customers.values()].map(({ id, name, credit_limit, units }) =>
    ({ id, name, credit_limit, used: usedAmount(units) })).filter(c => c.used > 0)
}

module.exports = { getCustomerCreditUsed, getCustomerCreditUsedForOrders, getSaleCreditExposure, getCreditWarningRows }
