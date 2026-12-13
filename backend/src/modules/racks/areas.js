const { pool } = require('../../config/db')
const { configIntent } = require('../printer-bindings/config-request')
const AppError = require('../../utils/AppError')
const { scopeFilter } = require('../../utils/warehouseScope')
const { lockWarehouse, checkCoverage } = require('../printer-bindings/coverage')

async function list(scope) {
  const filter = scopeFilter(scope, 'a.warehouse_id')
  const [rows] = await pool.query(
    `SELECT a.id,a.name,a.warehouse_id AS warehouseId,a.status
     FROM warehouse_areas a JOIN inventory_warehouses w ON w.id=a.warehouse_id
     WHERE w.deleted_at IS NULL ${filter.sql} ORDER BY a.warehouse_id,a.name`, filter.params)
  return rows
}

async function save({ id, warehouseId, name, status }, scope, context) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockWarehouse(conn, warehouseId, scope)
    const intent = await configIntent(conn, context, id ? 'area.edit.' + id : 'area.create.' + warehouseId,
      { id, warehouseId, name, status })
    if (intent.replay) { await conn.commit(); return intent.replay }
    if (id) {
      const [[area]] = await conn.query('SELECT id FROM warehouse_areas WHERE id=? AND warehouse_id=? FOR UPDATE', [id, warehouseId])
      if (!area) throw new AppError('区域不存在', 404)
      if (!status) {
        const [[used]] = await conn.query(
          'SELECT id FROM warehouse_racks WHERE warehouse_id=? AND area_id=? AND deleted_at IS NULL LIMIT 1', [warehouseId, id])
        if (used) throw new AppError('请先调整该区域下的货架', 409, 'AREA_IN_USE')
      }
      await conn.query('UPDATE warehouse_areas SET name=?,status=? WHERE id=?', [name, status, id])
      await conn.query('UPDATE warehouse_racks SET zone=? WHERE warehouse_id=? AND area_id=? AND deleted_at IS NULL', [name, warehouseId, id])
    } else {
      const [result] = await conn.query('INSERT INTO warehouse_areas (warehouse_id,name,status) VALUES (?,?,?)', [warehouseId, name, status])
      id = result.insertId
    }
    const warning = await checkCoverage(conn, warehouseId)
    const result = await intent.finish({ id, name, status, warehouseId, warning })
    await conn.commit()
    return result
  } catch (error) {
    await conn.rollback()
    if (error.code === 'ER_DUP_ENTRY') throw new AppError('该仓库内已有同名区域', 409)
    throw error
  } finally { conn.release() }
}

// 兼容未分区仓库以及旧端按名称提交的已知区域，不能借文本新增区域。
async function forRack(conn, warehouseId, data) {
  const [rows] = await conn.query('SELECT id,name FROM warehouse_areas WHERE warehouse_id=? AND status=1 FOR SHARE', [warehouseId])
  const name = String(data.zone || '').trim()
  if (!rows.length && !name && !data.areaId) return { id: null, name: '' }
  const area = rows.find(r => data.areaId ? r.id === Number(data.areaId) : r.name === name)
  if (!area) throw new AppError('请选择所属仓库已启用的区域', 400, 'RACK_AREA_INVALID')
  return area
}

module.exports = { list, save, forRack }
