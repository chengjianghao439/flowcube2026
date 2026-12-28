const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const AppError = require('../../utils/AppError')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { normalizePagination } = require('../../utils/pagination')
const { normalizePartyProfile } = require('../../utils/partyProfile')
const { scopeFilter } = require('../../utils/warehouseScope')
const {
  SETTLEMENT_TYPE_NAME,
  normalizeSettlementType,
  normalizeTermsDays,
} = require('../../constants/settlementType')

async function ensureSupplierNameUnique(name, currentId = null) {
  const normalized = String(name || '').trim()
  if (!normalized) throw new AppError('供应商名称不能为空', 400)
  const [rows] = currentId
    ? await pool.query('SELECT id FROM supply_suppliers WHERE name=? AND deleted_at IS NULL AND id<>? LIMIT 1', [normalized, currentId])
    : await pool.query('SELECT id FROM supply_suppliers WHERE name=? AND deleted_at IS NULL LIMIT 1', [normalized])
  if (rows[0]) throw new AppError('供应商名称已存在，请勿重复', 400)
  return normalized
}

function fmt(row) {
  return {
    id: row.id, code: row.code, name: row.name,
    contact: row.contact, phone: row.phone, email: row.email,
    address: row.address, remark: row.remark,
    settlementType: normalizeSettlementType(row.settlement_type),
    settlementTypeName: SETTLEMENT_TYPE_NAME[normalizeSettlementType(row.settlement_type)],
    paymentTermsDays: row.payment_terms_days != null ? Number(row.payment_terms_days) : 30,
    leadTimeDays: row.lead_time_days != null ? Number(row.lead_time_days) : 0,
    isActive: !!row.is_active, createdAt: row.created_at,
  }
}

async function assertSupplierDeletable(conn, id) {
  const checks = [
    { sql: 'SELECT 1 FROM product_items WHERE supplier_id=? AND deleted_at IS NULL LIMIT 1', label: '商品默认供应商' },
    { sql: 'SELECT 1 FROM purchase_orders WHERE supplier_id=? LIMIT 1', label: '采购订单' },
    { sql: 'SELECT 1 FROM purchase_returns WHERE supplier_id=? LIMIT 1', label: '采购退货单' },
    { sql: 'SELECT 1 FROM supplier_refund_orders WHERE supplier_id=? LIMIT 1', label: '供应商退款单' },
    { sql: 'SELECT 1 FROM procurement_plan_items WHERE supplier_id=? LIMIT 1', label: '采购计划明细' },
    { sql: 'SELECT 1 FROM supplier_product_purchase_policies WHERE supplier_id=? LIMIT 1', label: '供应商采购包装策略' },
    { sql: 'SELECT 1 FROM inventory_logs WHERE supplier_id=? LIMIT 1', label: '库存流水' },
    { sql: 'SELECT 1 FROM payment_records WHERE type=1 AND party_id=? LIMIT 1', label: '应付账款' },
    { sql: 'SELECT 1 FROM payment_receipts WHERE type=1 AND party_id=? LIMIT 1', label: '供应商付款单' },
    { sql: 'SELECT 1 FROM kit_definitions WHERE supplier_id=? AND deleted_at IS NULL LIMIT 1', label: '套件' },
  ]
  for (const check of checks) {
    const [rows] = await conn.query(check.sql, [id])
    if (rows[0]) {
      throw new AppError(`供应商已被${check.label}引用，禁止删除；请改为停用`, 409)
    }
  }
}

async function findAll({ page = 1, pageSize = 20, keyword = '' }) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const [rows] = await pool.query(
    `SELECT * FROM supply_suppliers WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?)
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [like, like, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM supply_suppliers WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?)`,
    [like, like],
  )
  return { list: rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total } }
}

async function findAllActive() {
  const [rows] = await pool.query(
    'SELECT id, code, name FROM supply_suppliers WHERE deleted_at IS NULL AND is_active=1 ORDER BY name ASC',
  )
  return rows
}

async function findById(id) {
  const [rows] = await pool.query(
    'SELECT * FROM supply_suppliers WHERE id=? AND deleted_at IS NULL', [id],
  )
  if (!rows[0]) throw new AppError('供应商不存在', 404)
  return fmt(rows[0])
}

async function create({ name, contact, phone, email, address, remark, settlementType, paymentTermsDays, leadTimeDays }) {
  const profile = normalizePartyProfile({ name, contact, phone, address, remark }, '供应商')
  const normalizedName = await ensureSupplierNameUnique(profile.name)
  const code = await generateMasterCode(pool, 'SUP', 'supply_suppliers')
  // 账期只有月结才有意义，normalizeTermsDays 会把其余结算方式强制归零
  const settle = normalizeSettlementType(settlementType)
  const terms = normalizeTermsDays(settle, paymentTermsDays)
  const [r] = await pool.query(
    `INSERT INTO supply_suppliers (code,name,contact,phone,email,address,remark,settlement_type,payment_terms_days,lead_time_days) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [code, normalizedName, profile.contact||null, profile.phone||null, email||null, profile.address||null, profile.remark||null, settle, terms, Math.max(0, Number(leadTimeDays) || 0)],
  )
  return { id: r.insertId, code }
}

async function update(id, { name, contact, phone, email, address, remark, isActive, settlementType, paymentTermsDays, leadTimeDays }) {
  const profile = normalizePartyProfile({ name, contact, phone, address, remark }, '供应商')
  await findById(id)
  const normalizedName = await ensureSupplierNameUnique(profile.name, id)
  const settle = normalizeSettlementType(settlementType)
  const terms = normalizeTermsDays(settle, paymentTermsDays)
  await pool.query(
    `UPDATE supply_suppliers SET name=?,contact=?,phone=?,email=?,address=?,remark=?,is_active=?,settlement_type=?,payment_terms_days=?,lead_time_days=? WHERE id=? AND deleted_at IS NULL`,
    [normalizedName, profile.contact||null, profile.phone||null, email||null, profile.address||null, profile.remark||null, isActive?1:0, settle, terms, Math.max(0, Number(leadTimeDays) || 0), id],
  )
}

async function softDelete(id) {
  return withTransaction(async conn => {
    // 先等持有主档共享锁的草稿提交，再建立引用查询的读快照。
    const [[row]] = await conn.query('SELECT id FROM supply_suppliers WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!row) throw new AppError('供应商不存在', 404)
    await assertSupplierDeletable(conn, id)
    await conn.query('UPDATE supply_suppliers SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [id])
  }, { pool })
}

function diffDaysYmd(laterYmd, earlierYmd) {
  const a = Date.parse(`${laterYmd}T00:00:00Z`)
  const b = Date.parse(`${earlierYmd}T00:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.round((a - b) / 86400000)
}

async function getPerformance(id, scopeWarehouseIds = null) {
  const supplier = await findById(id)
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) {
    return {
      supplierId: supplier.id,
      supplierName: supplier.name,
      leadTimeDays: supplier.leadTimeDays,
      orderCount: 0,
      completedCount: 0,
      shortCloseCount: 0,
      shortCloseRate: null,
      totalOrderAmount: 0,
      evaluatedDeliveryCount: 0,
      onTimeCount: 0,
      onTimeRate: null,
      avgDelayDays: null,
      returnCount: 0,
      returnAmount: 0,
      returnRate: null,
      recentOrders: [],
    }
  }
  const poScope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  const prScope = scopeFilter(scopeWarehouseIds, 'pr.warehouse_id')
  const [poRows] = await pool.query(
    `SELECT po.id, po.order_no,
            DATE_FORMAT(po.created_at, '%Y-%m-%d') AS order_date,
            DATE_FORMAT(po.expected_date, '%Y-%m-%d') AS expected_date,
            po.status, po.closed_reason, po.total_amount,
            DATE_FORMAT(arr.first_arrival_at, '%Y-%m-%d') AS first_arrival_date
       FROM purchase_orders po
       LEFT JOIN (
         SELECT iti.purchase_order_id, MIN(COALESCE(it.audited_at, it.updated_at)) AS first_arrival_at
           FROM inbound_task_items iti
           JOIN inbound_tasks it ON it.id = iti.task_id
           JOIN purchase_orders po2 ON po2.id = iti.purchase_order_id
          WHERE po2.supplier_id = ? AND po2.deleted_at IS NULL
            AND it.deleted_at IS NULL AND it.status IN (3, 4) AND iti.received_qty > 0
          GROUP BY iti.purchase_order_id
       ) arr ON arr.purchase_order_id = po.id
      WHERE po.supplier_id = ? AND po.deleted_at IS NULL AND po.status IN (2, 3)${poScope.sql}
      ORDER BY po.created_at DESC, po.id DESC`,
    [id, id, ...poScope.params],
  )
  const [[retRow]] = await pool.query(
    `SELECT COUNT(*) AS return_count, COALESCE(SUM(pr.total_amount), 0) AS return_amount
       FROM purchase_returns pr
      WHERE pr.supplier_id = ? AND pr.deleted_at IS NULL AND pr.status = 3${prScope.sql}`,
    [id, ...prScope.params],
  )

  let completedCount = 0
  let shortCloseCount = 0
  let totalOrderAmount = 0
  let evaluatedDeliveryCount = 0
  let onTimeCount = 0
  let lateDelaySum = 0
  let lateCount = 0

  const recentOrders = []
  for (const r of poRows) {
    const status = Number(r.status)
    const amt = Number(r.total_amount || 0)
    totalOrderAmount += amt
    if (status === 3) {
      completedCount += 1
      if (r.closed_reason === 'short_close') shortCloseCount += 1
    }
    let onTime = null
    let delayDays = null
    if (r.expected_date && r.first_arrival_date) {
      evaluatedDeliveryCount += 1
      delayDays = diffDaysYmd(r.first_arrival_date, r.expected_date)
      onTime = delayDays <= 0
      if (onTime) {
        onTimeCount += 1
      } else {
        lateCount += 1
        lateDelaySum += delayDays
      }
    }
    if (recentOrders.length < 8) {
      recentOrders.push({
        id: Number(r.id),
        orderNo: r.order_no,
        orderDate: r.order_date,
        expectedDate: r.expected_date || null,
        firstArrivalDate: r.first_arrival_date || null,
        status,
        closedReason: r.closed_reason || null,
        totalAmount: Math.round(amt * 100) / 100,
        onTime,
        delayDays,
      })
    }
  }

  const returnCount = Number(retRow?.return_count || 0)
  const returnAmount = Math.round(Number(retRow?.return_amount || 0) * 100) / 100
  totalOrderAmount = Math.round(totalOrderAmount * 100) / 100

  return {
    supplierId: supplier.id,
    supplierName: supplier.name,
    leadTimeDays: supplier.leadTimeDays,
    orderCount: poRows.length,
    completedCount,
    shortCloseCount,
    shortCloseRate: completedCount > 0 ? Math.round((shortCloseCount / completedCount) * 1000) / 10 : null,
    totalOrderAmount,
    evaluatedDeliveryCount,
    onTimeCount,
    onTimeRate: evaluatedDeliveryCount > 0 ? Math.round((onTimeCount / evaluatedDeliveryCount) * 1000) / 10 : null,
    avgDelayDays: lateCount > 0 ? Math.round((lateDelaySum / lateCount) * 10) / 10 : (evaluatedDeliveryCount > 0 ? 0 : null),
    returnCount,
    returnAmount,
    returnRate: totalOrderAmount > 0 ? Math.round((returnAmount / totalOrderAmount) * 1000) / 10 : null,
    recentOrders,
  }
}

module.exports = { findAll, findAllActive, findById, create, update, softDelete, getPerformance }
