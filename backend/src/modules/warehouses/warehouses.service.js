const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const AppError = require('../../utils/AppError')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { normalizePagination } = require('../../utils/pagination')

const TYPE_NAMES = { 1: '成品仓', 2: '原料仓', 3: '退货仓', 4: '其他' }

function formatRow(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    typeName: TYPE_NAMES[row.type] ?? '其他',
    manager: row.manager,
    phone: row.phone,
    address: row.address,
    remark: row.remark,
    isActive: !!row.is_active,
    createdAt: row.created_at,
  }
}

async function assertWarehouseDeletable(conn, id) {
  const checks = [
    'SELECT 1 FROM warehouse_locations WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM warehouse_racks WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM sorting_bins WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM printers WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM sale_orders WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM sale_order_items WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM purchase_orders WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM warehouse_tasks WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM inbound_tasks WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM purchase_returns WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM sale_returns WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM transfer_orders WHERE from_warehouse_id=? OR to_warehouse_id=? LIMIT 1',
    'SELECT 1 FROM inventory_checks WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM stock_init_batches WHERE warehouse_id=? AND status IN (1, 2, 5, 6) AND deleted_at IS NULL LIMIT 1',
    'SELECT 1 FROM inventory_containers WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM inventory_stock WHERE warehouse_id=? LIMIT 1',
    'SELECT 1 FROM inventory_logs WHERE warehouse_id=? LIMIT 1',
  ]
  for (const sql of checks) {
    const params = sql.includes('OR to_warehouse_id=?') ? [id, id] : [id]
    const [rows] = await conn.query(sql, params)
    if (rows[0]) {
      throw new AppError('仓库已被库位、库存、任务或业务单据引用，禁止删除；请改为停用', 409)
    }
  }
  const [assignments] = await conn.query(
    `SELECT 1 FROM user_warehouse_scope s
       JOIN sys_users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.role_id <> 1
      WHERE s.warehouse_id = ? LIMIT 1`,
    [id],
  )
  if (assignments.length) throw new AppError('仓库仍用于账号授权，请先核对并调整账号仓库范围', 409, 'WAREHOUSE_IN_USER_SCOPE')
}

async function findAll({ page = 1, pageSize = 20, keyword = '', scopeWarehouseIds = null }) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const scope = scopeFilter(scopeWarehouseIds, 'id')

  const [rows] = await pool.query(
    `SELECT * FROM inventory_warehouses
     WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?)${scope.sql}
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [like, like, ...scope.params, ps, offset],
  )

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM inventory_warehouses
     WHERE deleted_at IS NULL AND (code LIKE ? OR name LIKE ?)${scope.sql}`,
    [like, like, ...scope.params],
  )

  return { list: rows.map(formatRow), pagination: { page: currentPage, pageSize: ps, total } }
}

async function findAllActive(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'id')
  const [rows] = await pool.query(
    `SELECT id, code, name, type FROM inventory_warehouses WHERE deleted_at IS NULL AND is_active = 1${scope.sql} ORDER BY name ASC`,
    scope.params,
  )
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, type: r.type }))
}

async function findById(id, scopeWarehouseIds = null) {
  const [rows] = await pool.query(
    'SELECT * FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL',
    [id],
  )
  if (!rows[0]) throw new AppError('仓库不存在', 404)
  assertInScope(scopeWarehouseIds, rows[0].id, '仓库')
  return formatRow(rows[0])
}

async function create({ name, type, manager, phone, address, remark }) {
  const code = await generateMasterCode(pool, 'WH', 'inventory_warehouses')
  const [result] = await pool.query(
    `INSERT INTO inventory_warehouses (code, name, type, manager, phone, address, remark)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [code, name, type, manager || null, phone || null, address || null, remark || null],
  )
  return { id: result.insertId, code }
}

async function update(id, { name, type, manager, phone, address, remark, isActive }, scopeWarehouseIds = null) {
  await findById(id, scopeWarehouseIds)
  await pool.query(
    `UPDATE inventory_warehouses
     SET name=?, type=?, manager=?, phone=?, address=?, remark=?, is_active=?
     WHERE id=? AND deleted_at IS NULL`,
    [name, type, manager || null, phone || null, address || null, remark || null, isActive ? 1 : 0, id],
  )
}

async function softDelete(id, scopeWarehouseIds = null) {
  return withTransaction(async conn => {
    // 先等持有主档共享锁的草稿提交，再建立引用查询的读快照。
    const [[row]] = await conn.query('SELECT id FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id])
    if (!row) throw new AppError('仓库不存在', 404)
    assertInScope(scopeWarehouseIds, row.id, '仓库')
    await assertWarehouseDeletable(conn, id)
    await conn.query('UPDATE inventory_warehouses SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL', [id])
  }, { pool })
}

module.exports = { findAll, findAllActive, findById, create, update, softDelete }
