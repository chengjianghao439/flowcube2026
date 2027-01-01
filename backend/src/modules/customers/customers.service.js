const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const AppError = require('../../utils/AppError')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { creditBalance, normalizeCreditLimit } = require('../../utils/creditAmounts')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { getCustomerCreditUsed } = require('../../utils/creditExposure')
const { frozenAmountJoin, frozenAmountColumns, viewFrozenAmounts } = require('../sale/sale.frozen-amounts')
const { normalizePagination } = require('../../utils/pagination')
const { normalizePartyProfile } = require('../../utils/partyProfile')
const { scopeFilter } = require('../../utils/warehouseScope')
const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const {
  SETTLEMENT_TYPE_NAME,
  normalizeSettlementType,
  normalizeTermsDays,
} = require('../../constants/settlementType')

async function ensureCustomerNameUnique(name, currentId = null) {
  const normalized = String(name || '').trim()
  if (!normalized) throw new AppError('客户名称不能为空', 400)
  const [rows] = currentId
    ? await pool.query('SELECT id FROM sale_customers WHERE name=? AND deleted_at IS NULL AND id<>? LIMIT 1', [normalized, currentId])
    : await pool.query('SELECT id FROM sale_customers WHERE name=? AND deleted_at IS NULL LIMIT 1', [normalized])
  if (rows[0]) throw new AppError('客户名称已存在，请勿重复', 400)
  return normalized
}

const fmt = r => ({
  id:r.id,
  code:r.code,
  name:r.name,
  contact:r.contact,
  phone:r.phone,
  email:r.email,
  address:r.address,
  remark:r.remark,
  isActive:!!r.is_active,
  priceLevel:r.price_level || 'A',
  priceLevelName:`价格${r.price_level || 'A'}`,
  priceListId:r.price_list_id != null ? Number(r.price_list_id) : null,
  priceListName:r.price_list_name || null,
  settlementType:normalizeSettlementType(r.settlement_type),
  settlementTypeName:SETTLEMENT_TYPE_NAME[normalizeSettlementType(r.settlement_type)],
  paymentTermsDays:r.payment_terms_days != null ? Number(r.payment_terms_days) : 30,
  creditLimit:r.credit_limit != null ? Number(r.credit_limit) : null,
  createdAt:r.created_at,
})

async function assertCustomerDeletable(conn, id) {
  const checks = [
    { sql: 'SELECT 1 FROM sale_orders WHERE customer_id=? LIMIT 1', label: '销售订单' },
    { sql: 'SELECT 1 FROM sale_returns WHERE customer_id=? LIMIT 1', label: '销售退货单' },
    { sql: 'SELECT 1 FROM warehouse_tasks WHERE customer_id=? LIMIT 1', label: '仓库任务' },
    { sql: 'SELECT 1 FROM payment_records WHERE type=2 AND party_id=? LIMIT 1', label: '应收账款' },
    { sql: 'SELECT 1 FROM payment_receipts WHERE type=2 AND party_id=? LIMIT 1', label: '客户收款单' },
    { sql: 'SELECT 1 FROM sale_credit_overrides WHERE customer_id=? AND deleted_at IS NULL LIMIT 1', label: '超额授信申请' },
  ]
  for (const check of checks) {
    const [rows] = await conn.query(check.sql, [id])
    if (rows[0]) {
      throw new AppError(`客户已被${check.label}引用，禁止删除；请改为停用`, 409)
    }
  }
}

async function findAll({ page=1, pageSize=20, keyword='' }) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like=`%${keyword}%`
  const [rows] = await pool.query(`SELECT * FROM sale_customers WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?) ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,[like,like,ps,offset])
  const [[{total}]] = await pool.query(`SELECT COUNT(*) AS total FROM sale_customers WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?)`,[like,like])
  return { list:rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total } }
}
async function findAllActive() {
  const [rows] = await pool.query('SELECT id,code,name,price_level FROM sale_customers WHERE deleted_at IS NULL AND is_active=1 ORDER BY name ASC')
  return rows
}
async function findById(id) {
  const [rows] = await pool.query('SELECT * FROM sale_customers WHERE id=? AND deleted_at IS NULL',[id])
  if(!rows[0]) throw new AppError('客户不存在',404)
  return fmt(rows[0])
}
async function create({ name,contact,phone,email,address,remark,settlementType,paymentTermsDays,creditLimit }) {
  const profile = normalizePartyProfile({ name, contact, phone, address, remark }, '客户')
  const limit = normalizeCreditLimit(creditLimit)
  const normalizedName = await ensureCustomerNameUnique(profile.name)
  const code = await generateMasterCode(pool, 'CUS', 'sale_customers')
  // 账期只有月结才有意义，normalizeTermsDays 会把其余结算方式强制归零
  const settle = normalizeSettlementType(settlementType)
  const terms = normalizeTermsDays(settle, paymentTermsDays)
  const [r] = await pool.query('INSERT INTO sale_customers (code,name,contact,phone,email,address,remark,price_level,settlement_type,payment_terms_days,credit_limit) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[code,normalizedName,profile.contact||null,profile.phone||null,email||null,profile.address||null,profile.remark||null,'A',settle,terms,limit])
  return { id:r.insertId, code }
}
async function update(id,{name,contact,phone,email,address,remark,isActive,settlementType,paymentTermsDays,creditLimit}, operator) {
  const profile = normalizePartyProfile({ name, contact, phone, address, remark }, '客户')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[cur]] = await conn.query('SELECT * FROM sale_customers WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!cur) throw new AppError('客户不存在', 404)
    const before = fmt(cur)
    const normalizedName = String(profile.name || '').trim()
    if (!normalizedName) throw new AppError('客户名称不能为空', 400)
    const [dup] = await conn.query('SELECT id FROM sale_customers WHERE name=? AND deleted_at IS NULL AND id<>? LIMIT 1', [normalizedName, id])
    if (dup[0]) throw new AppError('客户名称已存在，请勿重复', 400)
    const settle = normalizeSettlementType(settlementType)
    const terms = normalizeTermsDays(settle, paymentTermsDays)
    const newLimit = creditLimit === undefined ? before.creditLimit : normalizeCreditLimit(creditLimit)
    await conn.query('UPDATE sale_customers SET name=?,contact=?,phone=?,email=?,address=?,remark=?,is_active=?,settlement_type=?,payment_terms_days=?,credit_limit=? WHERE id=? AND deleted_at IS NULL',[normalizedName,profile.contact||null,profile.phone||null,email||null,profile.address||null,profile.remark||null,isActive?1:0,settle,terms,newLimit,id])
    const changed = (before.creditLimit == null) !== (newLimit == null)
      || (before.creditLimit != null && newLimit != null && Number(before.creditLimit) !== Number(newLimit))
    if (changed) {
      await conn.query('INSERT INTO sale_customer_credit_logs (customer_id,old_limit,new_limit,operator_id,operator_name) VALUES (?,?,?,?,?)',
        [id, before.creditLimit, newLimit, operator?.operatorId ?? operator?.userId ?? null, operator?.operatorName ?? operator?.realName ?? null])
    }
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}
async function softDelete(id) {
  return withTransaction(async conn => {
    // 先等持有主档共享锁的草稿提交，再建立引用查询的读快照。
    const [[row]] = await conn.query('SELECT id FROM sale_customers WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!row) throw new AppError('客户不存在', 404)
    await assertCustomerDeletable(conn, id)
    await conn.query('UPDATE sale_customers SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [id])
  }, { pool })
}
/** 客户用信情况：额度 / 已用授信 / 可用 / 用信率（%）。creditLimit=null 表示未启用信控 */
async function getCustomerCredit(id) {
  return withReadSnapshot(pool, async conn => {
    const [[c]] = await conn.query('SELECT credit_limit FROM sale_customers WHERE id=? AND deleted_at IS NULL', [id])
    if (!c) throw new AppError('客户不存在', 404)
    const creditLimit = c.credit_limit != null ? Number(c.credit_limit) : null
    const used = await getCustomerCreditUsed(conn, id)
    return {
      creditLimit,
      used,
      available: creditLimit != null ? creditBalance(used, 0, creditLimit).available : null,
      usageRate: creditLimit != null && creditLimit > 0 ? Math.round((used / creditLimit) * 1000) / 10 : null,
    }
  })
}

async function getPerformance(id, scopeWarehouseIds = null) {
  const customer = await findById(id)
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) {
    return {
      customerId: customer.id,
      customerName: customer.name,
      creditLimit: customer.creditLimit,
      orderCount: 0,
      completedCount: 0,
      partialCloseCount: 0,
      totalOrderAmount: 0,
      returnCount: 0,
      returnAmount: 0,
      returnRate: null,
      unpaidReceivableAmount: 0,
      overdueReceivableCount: 0,
      collectionRate: null,
      recentOrders: [],
    }
  }
  const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
  const srScope = scopeFilter(scopeWarehouseIds, 'sr.warehouse_id')
  const [soRows] = await pool.query(
    `SELECT so.id, so.order_no,
            DATE_FORMAT(so.created_at, '%Y-%m-%d') AS order_date,
            so.status,
            CASE
              WHEN EXISTS (
                SELECT 1 FROM sale_order_events soe
                 WHERE soe.sale_order_id = so.id AND soe.event_type = 'partial_ship_closed'
              ) THEN 'partial_ship_closed'
              ELSE so.closed_reason
            END AS closed_reason,
            GREATEST(0, so.total_amount - COALESCE(so.discount_amount, 0)) AS net_amount,
            ${frozenAmountColumns('so', { adjustedOnly: true })}
       FROM sale_orders so ${frozenAmountJoin()}
      WHERE so.customer_id = ? AND so.deleted_at IS NULL AND so.status IN (2, 3, 4, 6)${soScope.sql}
      ORDER BY so.created_at DESC, so.id DESC`,
    [id, ...soScope.params],
  )
  const [[retRow]] = await pool.query(
    `SELECT COUNT(*) AS return_count, COALESCE(SUM(sr.total_amount), 0) AS return_amount
       FROM sale_returns sr
      WHERE sr.customer_id = ? AND sr.deleted_at IS NULL AND sr.status = 3${srScope.sql}`,
    [id, ...srScope.params],
  )
  // 限仓用户仅统计其授权仓库整单关联的应收记录，避免越权读取其他仓库或全局手工账款
  const arScopeSql = Array.isArray(scopeWarehouseIds)
    ? ` AND pr.order_id IS NOT NULL${soScope.sql}`
    : ''
  const arScopeParams = Array.isArray(scopeWarehouseIds) ? soScope.params : []
  const [[arRow]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN pr.status IN (1, 2) THEN pr.balance ELSE 0 END), 0) AS unpaid_amount,
            SUM(CASE WHEN pr.status IN (1, 2) AND pr.due_date IS NOT NULL AND pr.due_date < CURDATE() AND pr.balance > 0 THEN 1 ELSE 0 END) AS overdue_count,
            COALESCE(SUM(CASE WHEN pr.status IN (1, 2, 3) THEN pr.total_amount ELSE 0 END), 0) AS total_ar_amount,
            COALESCE(SUM(CASE WHEN pr.status IN (1, 2, 3) THEN pr.paid_amount ELSE 0 END), 0) AS paid_ar_amount
       FROM payment_records pr
       LEFT JOIN sale_orders so ON so.id = pr.order_id
      WHERE pr.type = 2 AND pr.status IN (1, 2, 3)
        AND COALESCE(so.customer_id, pr.party_id) = ?${arScopeSql}`,
    [id, ...arScopeParams],
  )

  let completedCount = 0
  let partialCloseCount = 0
  let totalOrderAmount = 0
  const recentOrders = []
  for (const r of soRows) {
    const status = Number(r.status)
    const closedReason = r.closed_reason || null
    const netAmount = viewFrozenAmounts(r, { adjustedOnly: true }).frozenNetAmount
      ?? Math.round(Number(r.net_amount || 0) * 100) / 100
    totalOrderAmount += netAmount
    if (status === 4) completedCount += 1
    if (closedReason === 'partial_ship_closed' || closedReason === 'partial_ship_close') partialCloseCount += 1
    if (recentOrders.length < 8) {
      recentOrders.push({
        id: Number(r.id),
        orderNo: r.order_no,
        orderDate: r.order_date,
        status,
        closedReason,
        netAmount,
      })
    }
  }
  totalOrderAmount = Math.round(totalOrderAmount * 100) / 100
  const returnCount = Number(retRow?.return_count || 0)
  const returnAmount = Math.round(Number(retRow?.return_amount || 0) * 100) / 100
  const totalArAmount = Number(arRow?.total_ar_amount || 0)
  const paidArAmount = Number(arRow?.paid_ar_amount || 0)
  return {
    customerId: customer.id,
    customerName: customer.name,
    creditLimit: customer.creditLimit,
    orderCount: soRows.length,
    completedCount,
    partialCloseCount,
    totalOrderAmount,
    returnCount,
    returnAmount,
    returnRate: totalOrderAmount > 0 ? Math.round((returnAmount / totalOrderAmount) * 1000) / 10 : null,
    unpaidReceivableAmount: Math.round(Number(arRow?.unpaid_amount || 0) * 100) / 100,
    overdueReceivableCount: Number(arRow?.overdue_count || 0),
    collectionRate: totalArAmount > 0 ? Math.min(100, Math.round((paidArAmount / totalArAmount) * 1000) / 10) : null,
    recentOrders,
  }
}

module.exports = { findAll, findAllActive, findById, create, update, softDelete, getCustomerCredit, getPerformance }
