const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { withTransaction } = require('../../utils/tx')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { normalizePagination } = require('../../utils/pagination')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const fields = require('./location-fields')

function makeLocationBarcode(id) {
  return `R${String(id).padStart(6, '0')}`
}

function formatRow(row) {
  return {
    id: row.id,
    warehouseId: row.warehouse_id,
    warehouseName: row.warehouse_name ?? null,
    code: row.code,
    barcode: row.barcode ?? null,
    zone: row.zone,
    aisle: row.aisle,
    rack: row.rack,
    level: row.level,
    position: row.position,
    name: row.name,
    capacity: row.capacity,
    editVersion: fields.editVersion(row),
    remark: row.remark,
    status: row.status,
    createdAt: row.created_at,
  }
}

async function lockLocation(conn, id, scopeWarehouseIds) {
  const [[current]] = await conn.query(
    'SELECT * FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id],
  )
  if (!current) throw new AppError('库位不存在', 404)
  assertInScope(scopeWarehouseIds, current.warehouse_id, '库位')
  return current
}

// 移库、上架和商品绑定均先核对持锁的目标库位。先独占库位再建立快照，
// 引用只做存在性检查，不反向锁容器或商品。已清空、作废的历史条码也保留原引用保护。
async function hasContainers(conn, id) {
  const [[row]] = await conn.query('SELECT 1 FROM inventory_containers WHERE location_id=? LIMIT 1', [id])
  return !!row
}

async function hasBindings(conn, id) {
  const [[row]] = await conn.query('SELECT 1 FROM product_rack_bindings WHERE location_id=? AND deleted_at IS NULL LIMIT 1', [id])
  return !!row
}

function findAll(options, conn) {
  return conn ? readPage(conn, options) : withReadSnapshot(pool, db => readPage(db, options))
}

async function readPage(db, { page = 1, pageSize = 20, keyword = '', warehouseId = null, status = '', zone = '', codeOrZone = '', scopeWarehouseIds = null, includeContainerCount = false }) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conditions = ['wl.deleted_at IS NULL']
  const params = []
  if (keyword) {
    conditions.push('(wl.code LIKE ? OR wl.name LIKE ?)')
    params.push(`%${keyword}%`, `%${keyword}%`)
  }
  if (codeOrZone) {
    // 对齐盘点选位的子串匹配，手输或扫码中的 %、_ 都是字面值。
    conditions.push('(LOCATE(LOWER(?), LOWER(wl.code)) > 0 OR LOCATE(LOWER(?), LOWER(wl.zone)) > 0)')
    params.push(codeOrZone, codeOrZone)
  }

  if (warehouseId) {
    conditions.push('wl.warehouse_id = ?')
    params.push(warehouseId)
  }
  if (status) {
    conditions.push('wl.status = ?')
    params.push(Number(status))
  }
  if (zone) {
    conditions.push('wl.zone LIKE ?')
    params.push(`%${zone}%`)
  }
  const scope = scopeFilter(scopeWarehouseIds, 'wl.warehouse_id')
  const where = conditions.join(' AND ') + scope.sql
  const whereParams = [...params, ...scope.params]

  const [rows] = await db.query(
    `SELECT wl.*, iw.name AS warehouse_name
     FROM warehouse_locations wl
     LEFT JOIN inventory_warehouses iw ON iw.id = wl.warehouse_id
     WHERE ${where}
     ORDER BY wl.warehouse_id ASC, wl.code ASC, wl.id ASC LIMIT ? OFFSET ?`,
    [...whereParams, ps, offset],
  )

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM warehouse_locations wl WHERE ${where}`,
    whereParams,
  )

  const list = rows.map(formatRow)
  if (includeContainerCount && list.length) await fillContainerCounts(db, list)
  return { list, pagination: { page: currentPage, pageSize: ps, total } }
}

// 仅按当前页已授权的库位分组。箱数不混入已空、未上架、软删和错误跨仓引用的条码。
async function fillContainerCounts(db, list) {
  const [rows] = await db.query(
    `SELECT c.location_id, COUNT(*) AS n
       FROM inventory_containers c
       JOIN warehouse_locations wl ON wl.id=c.location_id AND wl.warehouse_id=c.warehouse_id
      WHERE c.location_id IN (?) AND c.deleted_at IS NULL AND c.status=1 AND c.remaining_qty>0
      GROUP BY c.location_id`,
    [list.map(row => row.id)],
  )
  const counts = new Map(rows.map(row => [row.location_id, Number(row.n)]))
  for (const row of list) row.containerCount = counts.get(row.id) ?? 0
}

async function findById(id, scopeWarehouseIds = null, db = pool) {
  const [rows] = await db.query(
    `SELECT wl.*, iw.name AS warehouse_name
     FROM warehouse_locations wl
     LEFT JOIN inventory_warehouses iw ON iw.id = wl.warehouse_id
     WHERE wl.id = ? AND wl.deleted_at IS NULL`,
    [id],
  )
  if (!rows[0]) throw new AppError('库位不存在', 404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '库位')
  return formatRow(rows[0])
}

/** 某仓库下全部库位（下拉/上架选位，与前端 getLocationsByWarehouseApi 一致） */
async function findAllByWarehouseId(warehouseId, scopeWarehouseIds = null) {
  const wid = Number(warehouseId)
  if (!Number.isFinite(wid) || wid <= 0) throw new AppError('仓库 ID 无效', 400)
  assertInScope(scopeWarehouseIds, wid, '库位')
  const [rows] = await pool.query(
    `SELECT wl.*, iw.name AS warehouse_name
     FROM warehouse_locations wl
     LEFT JOIN inventory_warehouses iw ON iw.id = wl.warehouse_id
     WHERE wl.deleted_at IS NULL AND wl.warehouse_id = ?
     ORDER BY wl.code ASC`,
    [wid],
  )
  return rows.map(formatRow)
}

function validateWarehouse(warehouseId, scopeWarehouseIds) {
  if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0) throw new AppError('请选择有效仓库', 400)
  assertInScope(scopeWarehouseIds, warehouseId, '库位')
}

async function lockActiveWarehouse(conn, id) {
  const [[warehouse]] = await conn.query(
    'SELECT id FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL AND is_active=1 FOR SHARE', [id],
  )
  if (!warehouse) throw new AppError('目标仓库不存在或已停用', 400)
}

// 迁移 248 按 (code, active_unique_guard) 全库判重。只翻译库位编码冲突，不吞掉条码或其他索引异常。
async function writeLocation(code, command) {
  try {
    return await withTransaction(command, { pool })
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY' && /for key ['`](?:warehouse_locations\.)?uk_location_code['`]/.test(error.sqlMessage || error.message || '')) {
      throw new AppError(`库位编码 ${code} 已存在`, 400, 'LOCATION_CODE_CONFLICT')
    }
    throw error
  }
}

// 旧库位允许使用没有货架主档的文本。已登记时必须锁住同一货架到写入提交，
// 防止核对期间改码、软删或同码重建。定位在事务外，避免提前固定库位引用的读快照。
async function writeAtRack(code, warehouseId, rack, command) {
  const args = [warehouseId, rack]
  const [[hint]] = await pool.query(
    'SELECT id FROM warehouse_racks WHERE warehouse_id=? AND code=? AND active_unique_guard=1 AND deleted_at IS NULL', args,
  )
  return writeLocation(code, async conn => {
    await lockActiveWarehouse(conn, warehouseId)
    const [[target]] = await conn.query(
      'SELECT id, status FROM warehouse_racks WHERE warehouse_id=? AND code=? AND active_unique_guard=1 AND deleted_at IS NULL FOR SHARE', args,
    )
    if (hint?.id !== target?.id) throw new AppError('货架已变更，请核实后重试', 409, 'LOCATION_RACK_CHANGED')
    return command(conn)
  })
}

async function create(data, scopeWarehouseIds = null) {
  const { warehouseId } = data
  validateWarehouse(warehouseId, scopeWarehouseIds)
  const { code, zone, aisle, rack, level, position } = fields.address(data)
  const { name, remark, capacity, status } = fields.details(data)
  return writeAtRack(code, warehouseId, rack, async conn => {
    const [{ insertId }] = await conn.query(
      `INSERT INTO warehouse_locations
         (warehouse_id, code, zone, aisle, rack, level, position, name, remark, capacity, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [warehouseId, code, zone, aisle, rack, level, position, name, remark, capacity, status],
    )
    // 自增编号生成库位条码。条码回填和返回的本仓资料必须与建档一起成功。
    const [result] = await conn.query('UPDATE warehouse_locations SET barcode = ? WHERE id = ?', [makeLocationBarcode(insertId), insertId])
    if (result.affectedRows !== 1) throw new AppError('库位条码未保存，请重新核对', 409, 'LOCATION_BARCODE_INCOMPLETE')
    return findById(insertId, scopeWarehouseIds, conn)
  })
}

async function update(id, data, scopeWarehouseIds = null) {
  const { warehouseId } = data
  validateWarehouse(warehouseId, scopeWarehouseIds)
  const target = fields.address(data, true)
  return writeAtRack(target.code, warehouseId, target.rack, async conn => {
    const current = await lockLocation(conn, id, scopeWarehouseIds)
    const { code, zone, aisle, rack, level, position, name, remark, capacity, status } = fields.applyEdit(data, target, current)
    const moving = Number(current.warehouse_id) !== Number(warehouseId)
    if (moving && await hasContainers(conn, id)) {
      throw new AppError('库位仍被库存条码引用，不能更换仓库', 409, 'LOCATION_HAS_CONTAINERS')
    }
    if ((moving || String(current.rack ?? '').trim() !== String(rack ?? '').trim()) && await hasBindings(conn, id)) {
      throw new AppError('该库位仍有商品绑定，换仓或换架前请先在 PDA 解除绑定', 409, 'LOCATION_HAS_BINDINGS')
    }
    const [result] = await conn.query(
      `UPDATE warehouse_locations SET warehouse_id=?, code=?, zone=?, aisle=?, rack=?, level=?, position=?, name=?, remark=?, capacity=?, status=?
       WHERE id=? AND warehouse_id=? AND deleted_at IS NULL`,
      [warehouseId, code, zone, aisle, rack, level, position, name, remark, capacity, status, id, current.warehouse_id],
    )
    if (result.affectedRows !== 1) throw new AppError('库位已变化，请刷新后重新核对', 409, 'LOCATION_CHANGED')
    return findById(id, scopeWarehouseIds, conn)
  })
}

async function softDelete(id, scopeWarehouseIds = null) {
  await withTransaction(async conn => {
    const location = await lockLocation(conn, id, scopeWarehouseIds)
    if (await hasContainers(conn, id)) {
      throw new AppError('库位仍被库存条码引用，禁止删除；请改为停用', 409)
    }
    if (await hasBindings(conn, id)) {
      throw new AppError('该库位仍有商品绑定，请先在 PDA 解除绑定后再删', 400, 'LOCATION_HAS_BINDINGS')
    }
    const [result] = await conn.query(
      'UPDATE warehouse_locations SET deleted_at = NOW() WHERE id=? AND warehouse_id=? AND deleted_at IS NULL',
      [id, location.warehouse_id],
    )
    if (result.affectedRows !== 1) throw new AppError('库位已变化，请刷新后重新核对', 409, 'LOCATION_CHANGED')
  }, { pool })
}

/**
 * PDA 上架时自动查找或创建库位
 * 规则：code = rackCode + "-" + level.padStart(2,'0') + "-" + position.padStart(2,'0')
 * 例：A01 + 02 + 03 → A01-02-03
 *
 * @param {object} conn       - 事务连接（调用方已开启事务）
 * @param {object} params
 * @param {number} params.warehouseId
 * @param {string} params.rackCode   - 货架编码，如 A01
 * @param {string} params.level      - 层，如 "02" 或 "2"
 * @param {string} params.position   - 位，如 "03" 或 "3"
 * @returns {number} location_id
 */
async function findByCode(code, scopeWarehouseIds = null, warehouseId = null, db = pool) {
  let effectiveScope = scopeWarehouseIds
  if (warehouseId != null) {
    const wid = Number(warehouseId)
    if (!Number.isInteger(wid) || wid <= 0) throw new AppError('仓库 ID 无效', 400)
    assertInScope(scopeWarehouseIds, wid, '库位')
    effectiveScope = [wid]
  }
  const scope = scopeFilter(effectiveScope, 'warehouse_id')
  let rows
  let hasBarcodeCol = true
  try {
    ;[rows] = await db.query(
      `SELECT id, code, barcode, name, zone, aisle, rack, level, position, warehouse_id, status
       FROM warehouse_locations
       WHERE (code = ? OR UPPER(barcode) = UPPER(?)) AND deleted_at IS NULL${scope.sql}
       ORDER BY CASE WHEN UPPER(barcode) = UPPER(?) THEN 0 ELSE 1 END
       LIMIT 2`,
      [code, code, ...scope.params, code],
    )
  } catch (e) {
    if (!(e.code === 'ER_BAD_FIELD_ERROR' || /Unknown column ['`]?barcode/i.test(String(e.message)))) throw e
    hasBarcodeCol = false
    ;[rows] = await db.query(
      `SELECT id, code, name, zone, aisle, rack, level, position, warehouse_id, status
       FROM warehouse_locations
       WHERE code = ? AND deleted_at IS NULL${scope.sql}
       LIMIT 2`,
      [code, ...scope.params],
    )
  }
  if (!rows.length) {
    if (Array.isArray(scopeWarehouseIds)) {
      const [other] = hasBarcodeCol
        ? await db.query(
          'SELECT warehouse_id FROM warehouse_locations WHERE (code = ? OR UPPER(barcode) = UPPER(?)) AND deleted_at IS NULL LIMIT 1',
          [code, code],
        )
        : await db.query(
          'SELECT warehouse_id FROM warehouse_locations WHERE code = ? AND deleted_at IS NULL LIMIT 1',
          [code],
        )
      if (other.length) {
        assertInScope(scopeWarehouseIds, other[0].warehouse_id, '库位')
      }
    }
    throw new AppError(`库位编码 ${code} 不存在`, 404, 'LOCATION_NOT_FOUND')
  }
  if (rows.length !== 1) throw new AppError('条码或编码对应多个库位，请核对库位资料', 409, 'LOCATION_CODE_AMBIGUOUS')
  const r = rows[0]
  assertInScope(scopeWarehouseIds, r.warehouse_id, '库位')
  if (Number(r.status) !== 1) throw new AppError(`库位 ${code} 已停用`, 400)
  return { id: r.id, code: r.code, barcode: r.barcode ?? null, name: r.name, zone: r.zone, aisle: r.aisle, rack: r.rack, level: r.level, position: r.position, warehouseId: r.warehouse_id, status: r.status }
}

/**
 * 库位标签打印入队（对照 racks.service.enqueuePrintLabel）。
 * 返回 null = 未解析到打印机（前端提示未绑定/离线）；其余返回打印任务摘要。
 */
async function enqueuePrintLabel(id, { userId = null, scopeWarehouseIds = null } = {}) {
  await findById(id, scopeWarehouseIds)
  const { enqueueLocationLabelJob } = require('../print-jobs/print-jobs.service')
  // 不传 jobUniqueKey：由打印域按「对象 + 时间窗」默认分桶去重（见 print-jobs.label-command）
  const job = await enqueueLocationLabelJob({
    locationId: id,
    createdBy: userId,
    scopeWarehouseIds,
  })
  if (!job) return null
  return {
    id:            job.id != null ? Number(job.id) : null,
    printerCode:   job.printerCode ?? null,
    printerName:   job.printerName ?? null,
    dispatchHint:  job.dispatchHint ?? null,
    contentType:   job.contentType ?? null,
    content:       job.content ?? null,
  }
}

module.exports = {
  findByCode,
  findAll,
  findById,
  findAllByWarehouseId,
  create,
  update,
  softDelete,
  enqueuePrintLabel,
}
