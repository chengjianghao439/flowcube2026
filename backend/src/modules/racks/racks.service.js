const { pool } = require('../../config/db')
const { withTransaction } = require('../../utils/tx')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { forRack } = require('./areas')
const { findProductForScan } = require('../products/products.scan')
const AppError = require('../../utils/AppError')
const { lockWarehouseReferences } = require('../warehouses/warehouse-references')
const { normalizePagination } = require('../../utils/pagination')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')

function fmt(r) {
  return {
    id:           r.id,
    warehouseId:  r.warehouse_id,
    warehouseName: r.warehouse_name || null,
    barcode:      r.barcode ?? null,
    zone:         r.zone,
    areaId:       r.area_id ?? null,
    code:         r.code,
    name:         r.name,
    maxLevels:    r.max_levels,
    maxPositions: r.max_positions,
    status:       r.status,
    remark:       r.remark || null,
    createdAt:    r.created_at,
  }
}

function makeRackBarcode(id) {
  return `H${String(id).padStart(6, '0')}`
}

function findAll(options, conn) {
  return conn ? readPage(conn, options) : withReadSnapshot(pool, db => readPage(db, options))
}

async function readPage(db, { page = 1, pageSize = 20, keyword = '', warehouseId = null, zone = null, scopeWarehouseIds = null }) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const conds = ['r.deleted_at IS NULL', '(r.code LIKE ? OR r.name LIKE ? OR r.zone LIKE ?)']
  const params = [like, like, like]

  if (warehouseId) { conds.push('r.warehouse_id = ?'); params.push(warehouseId) }
  if (zone)        { conds.push('r.zone = ?');         params.push(zone) }
  const scope = scopeFilter(scopeWarehouseIds, 'r.warehouse_id')
  const where = conds.join(' AND ') + scope.sql
  const whereParams = [...params, ...scope.params]

  const [rows] = await db.query(
    `SELECT r.*, w.name AS warehouse_name
     FROM warehouse_racks r
     LEFT JOIN inventory_warehouses w ON w.id = r.warehouse_id
     WHERE ${where}
     ORDER BY r.warehouse_id ASC, r.zone ASC, r.code ASC, r.id ASC LIMIT ? OFFSET ?`,
    [...whereParams, ps, offset],
  )
  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM warehouse_racks r WHERE ${where}`,
    whereParams,
  )
  return { list: rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total } }
}

async function findActive(warehouseId, scopeWarehouseIds = null) {
  const conds = ['r.deleted_at IS NULL', 'r.status = 1']
  const params = []
  if (warehouseId) { conds.push('r.warehouse_id = ?'); params.push(warehouseId) }
  const scope = scopeFilter(scopeWarehouseIds, 'r.warehouse_id')
  const [rows] = await pool.query(
    `SELECT r.* FROM warehouse_racks r WHERE ${conds.join(' AND ')}${scope.sql} ORDER BY r.zone ASC, r.code ASC`,
    [...params, ...scope.params],
  )
  return rows.map(fmt)
}

async function findById(id, scopeWarehouseIds = null, db = pool) {
  const [[row]] = await db.query(
    `SELECT r.*, w.name AS warehouse_name
     FROM warehouse_racks r
     LEFT JOIN inventory_warehouses w ON w.id = r.warehouse_id
     WHERE r.id = ? AND r.deleted_at IS NULL`,
    [id],
  )
  if (!row) throw new AppError('货架不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '货架')
  return fmt(row)
}

function checkedCode(value) {
  if (typeof value !== 'string' || !value.trim()) throw new AppError('货架编码不能为空', 400)
  const code = value.trim()
  if (Array.from(code).length > 50) throw new AppError('货架编码不能超过 50 个字符', 400)
  return code
}

async function lockRack(conn, id, scopeWarehouseIds) {
  const [[row]] = await conn.query(
    'SELECT id, warehouse_id, code FROM warehouse_racks WHERE id=? AND deleted_at IS NULL FOR UPDATE', [id],
  )
  if (!row) throw new AppError('货架不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '货架')
  return fmt(row)
}

async function writeRack(code, command) {
  try {
    return await withTransaction(command, { pool })
  } catch (e) {
    // 迁移 302 的同仓活动编码唯一索引是并发写的最终依据。不要把条码冲突误报成编码重复。
    if (e.code === 'ER_DUP_ENTRY' && /for key ['`](?:warehouse_racks\.)?uk_rack_code['`]/.test(e.sqlMessage || e.message || '')) {
      throw new AppError(`货架编码 ${code} 已存在`, 400, 'RACK_CODE_CONFLICT')
    }
    if (e.code === 'ER_BAD_FIELD_ERROR' && /Unknown column ['`]?(?:\w+\.)?barcode/i.test(String(e.message))) {
      throw new AppError('数据库缺少货架条码字段，请先执行迁移 backend/src/database/051_warehouse_racks_barcode.sql', 503)
    }
    throw e
  }
}

async function create(data, scopeWarehouseIds = null) {
  const { warehouseId, name = '', maxLevels = 5, maxPositions = 10, remark } = data
  if (!warehouseId) throw new AppError('仓库不能为空', 400)
  assertInScope(scopeWarehouseIds, warehouseId, '货架')
  const code = checkedCode(data.code)
  return writeRack(code, async conn => {
    await lockWarehouseReferences(conn, [warehouseId])
    const area = await forRack(conn, warehouseId, data)
    const [result] = await conn.query(
      `INSERT INTO warehouse_racks (warehouse_id, zone, area_id, code, name, max_levels, max_positions, remark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [warehouseId, area.name, area.id, code, name, maxLevels, maxPositions, remark || null],
    )
    const newId = result.insertId
    const [filled] = await conn.query('UPDATE warehouse_racks SET barcode = ? WHERE id = ?', [makeRackBarcode(newId), newId])
    if (filled.affectedRows !== 1) throw new AppError('货架条码未保存，请重试', 409, 'RACK_BARCODE_INCOMPLETE')
    return findById(newId, scopeWarehouseIds, conn)
  })
}

async function update(id, data, scopeWarehouseIds = null) {
  const { zone, name, maxLevels, maxPositions, status, remark } = data
  const code = data.code === undefined ? null : checkedCode(data.code)
  // 区域维护按仓库、区域、货架顺序更新。先定位仓库，锁区后再用独占读确认货架仍属于该仓。
  const changeArea = zone !== undefined || data.areaId !== undefined
  const hint = changeArea ? await findById(id, scopeWarehouseIds) : null
  return writeRack(code, async conn => {
    if (hint) await lockWarehouseReferences(conn, [hint.warehouseId])
    const area = hint ? await forRack(conn, hint.warehouseId, data) : null
    const current = await lockRack(conn, id, scopeWarehouseIds)
    if (hint && current.warehouseId !== hint.warehouseId) throw new AppError('货架所属仓库已变更，请刷新后重试', 409)
    if (code !== null && code !== current.code) await assertRackLocationsFree(conn, current, true)
    await conn.query(
      `UPDATE warehouse_racks
       SET zone=COALESCE(?,zone), area_id=IF(?, ?, area_id), code=COALESCE(?,code), name=COALESCE(?,name),
           max_levels=COALESCE(?,max_levels), max_positions=COALESCE(?,max_positions),
           status=COALESCE(?,status), remark=COALESCE(?,remark)
       WHERE id = ? AND warehouse_id=? AND deleted_at IS NULL`,
      [area?.name ?? null, changeArea, area?.id ?? null, code ?? null, name ?? null, maxLevels ?? null,
       maxPositions ?? null, status ?? null, remark ?? null, id, current.warehouseId],
    )
    return findById(id, scopeWarehouseIds, conn)
  })
}

// 库位靠货架编码定位。持有货架排他锁后才做首次一致性读，避免沿用另一连接绑定之前的快照。
async function assertRackLocationsFree(conn, rack, renaming = false) {
  const wid = Number(rack.warehouseId)
  const rackCode = String(rack.code || '').trim()
  if (!wid || !rackCode) throw new AppError('货架数据不完整', 400)

  const [[locRow]] = await conn.query(
    `SELECT COUNT(*) AS c FROM warehouse_locations
     WHERE warehouse_id = ? AND deleted_at IS NULL
       AND rack IS NOT NULL AND TRIM(rack) = ?`,
    [wid, rackCode],
  )
  const locCnt = Number(locRow.c)
  if (locCnt > 0) {
    if (renaming) throw new AppError(`该货架仍有 ${locCnt} 个库位，请先调整库位再修改货架编码`, 409, 'RACK_HAS_LOCATIONS')
    throw new AppError(
      `无法删除：仍有 ${locCnt} 个库位的「货架」字段指向编码「${rackCode}」，请先调整库位后再删`,
      400,
    )
  }

  const [[cntRow]] = await conn.query(
    `SELECT COUNT(*) AS c
     FROM inventory_containers c
     JOIN warehouse_locations wl ON wl.id = c.location_id AND wl.warehouse_id = c.warehouse_id AND wl.deleted_at IS NULL
     WHERE c.warehouse_id = ? AND c.deleted_at IS NULL AND c.status = 1 AND c.remaining_qty > 0
       AND wl.rack IS NOT NULL AND TRIM(wl.rack) = ?`,
    [wid, rackCode],
  )
  const cnt = Number(cntRow.c)
  if (cnt > 0) {
    if (renaming) throw new AppError('相关库位仍有在库库存条码，不能修改货架编码', 409, 'RACK_HAS_STOCK')
    throw new AppError(
      `无法删除：该货架相关库位上仍有 ${cnt} 个在库库存条码（含商品库存），请先移库或出库后再删`,
      400,
    )
  }
}

async function assertRackUnbound(conn, rack) {
  const [[bindRow]] = await conn.query(
    `SELECT COUNT(*) AS c
     FROM product_rack_bindings
     WHERE rack_id = ? AND deleted_at IS NULL`,
    [Number(rack.id)],
  )
  const bindCnt = Number(bindRow?.c || 0)
  if (bindCnt > 0) {
    throw new AppError(
      `无法删除：仍有 ${bindCnt} 条商品货架绑定指向该货架，请先在 PDA 解除绑定后再删`,
      400,
    )
  }
}

async function softDelete(id, scopeWarehouseIds = null) {
  await withTransaction(async conn => {
    const rack = await lockRack(conn, id, scopeWarehouseIds)
    await assertRackLocationsFree(conn, rack)
    await assertRackUnbound(conn, rack)
    await conn.query(
      'UPDATE warehouse_racks SET deleted_at = NOW() WHERE id = ? AND warehouse_id=? AND deleted_at IS NULL',
      [id, rack.warehouseId],
    )
  }, { pool })
}

/**
 * 新建货架前扫描提示：H 冲突、P/I/商品编码 与 rack 维度上在库关系
 */
async function scanHint({ warehouseId, rackCode, scanRaw, excludeRackId = null }, scopeWarehouseIds = null) {
  const wid = Number(warehouseId)
  assertInScope(scopeWarehouseIds, wid, '货架')
  const code = String(rackCode || '').trim()
  const raw = String(scanRaw || '').trim()
  if (!wid || !code || !raw) {
    return { kind: 'invalid', message: '请先选择仓库、填写货架编码，再扫描' }
  }

  const up = raw.toUpperCase()

  const rackScan = /^(?:H|RCK)(\d+)$/i.exec(raw)
  if (rackScan) {
    try {
      const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
      const [[existing]] = await pool.query(
        `SELECT id, code FROM warehouse_racks WHERE UPPER(barcode) = ? AND deleted_at IS NULL${scope.sql}`,
        [up, ...scope.params],
      )
      if (existing && (!excludeRackId || Number(existing.id) !== Number(excludeRackId))) {
        return {
          kind:    'warn',
          message: `该货架条码已存在（货架编码：${existing.code}），请勿重复使用`,
        }
      }
    } catch (e) {
      if (e.code === 'ER_BAD_FIELD_ERROR' || /Unknown column ['`]?barcode/i.test(String(e.message))) {
        return { kind: 'invalid', message: '数据库未迁移货架条码字段，无法校验 H 条码' }
      }
      throw e
    }
    return { kind: 'ok', message: '条码可用；保存后将自动生成 H 条码' }
  }

  const cntM = /^(?:I|B|CNT)(\d+)$/i.exec(raw)
  if (cntM) {
    const [[c]] = await pool.query(
      `SELECT c.barcode, wl.rack FROM inventory_containers c
       LEFT JOIN warehouse_locations wl ON wl.id = c.location_id AND wl.warehouse_id = c.warehouse_id AND wl.deleted_at IS NULL
       WHERE c.warehouse_id = ? AND UPPER(c.barcode) = ? AND c.deleted_at IS NULL AND c.status IN (1, 4)`,
      [wid, up],
    )
    if (c && c.rack != null && String(c.rack).trim() === code) {
      return {
        kind:    'binding',
        message: `库存条码 ${c.barcode} 已位于「货架=${code}」的库位上，请注意与新建货架的关系`,
      }
    }
    if (c && c.rack != null && String(c.rack).trim() !== code) {
      return {
        kind: 'ok',
        message: `容器 ${c.barcode} 所在库位货架字段为「${String(c.rack).trim()}」，与当前编码 ${code} 不一致`,
      }
    }
    if (c) return { kind: 'ok', message: '未找到该容器或暂无库位货架信息' }
  }

  const prod = await findProductForScan(pool, raw, { allowBareId: true })
  if (prod) {
    const [[c2]] = await pool.query(
      `SELECT COUNT(*) AS c FROM inventory_containers c
       JOIN warehouse_locations wl ON wl.id = c.location_id AND wl.warehouse_id = c.warehouse_id AND wl.deleted_at IS NULL
       WHERE c.warehouse_id = ? AND c.product_id = ? AND c.status = 1 AND c.deleted_at IS NULL
         AND c.remaining_qty > 0 AND wl.rack IS NOT NULL AND TRIM(wl.rack) = ?`,
      [wid, prod.id, code],
    )
    if (Number(c2.c) > 0) {
      return {
        kind:    'binding',
        message: `商品「${prod.name}」在货架「${code}」相关库位仍有在库，若需调整库存请先移库`,
      }
    }
    return { kind: 'ok', message: '未发现该商品在此货架维度上的在库容器' }
  }

  if (cntM) return { kind: 'ok', message: '未找到该容器或暂无库位货架信息' }
  return { kind: 'ok', message: '未识别为 H/P/I 等条码或仓库内商品编码，无额外绑定提示' }
}

async function enqueuePrintLabel(id, { userId = null, scopeWarehouseIds = null } = {}) {
  await findById(id, scopeWarehouseIds)
  const { enqueueRackLabelJob } = require('../print-jobs/print-jobs.service')
  // 不传 jobUniqueKey：由打印域按「对象 + 时间窗」默认分桶去重（见 print-jobs.label-command）
  const job = await enqueueRackLabelJob({
    rackId: id,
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
  findAll,
  findActive,
  findById,
  create,
  update,
  softDelete,
  scanHint,
  enqueuePrintLabel,
}
