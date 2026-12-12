const { pool } = require('../../config/db')
const { lockWarehouse, checkCoverage } = require('./coverage')
const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope, scopeFilter } = require('../../utils/warehouseScope')

const findAll = async (scopeWarehouseIds = null) => {
  // 公司级绑定仍参与默认路由；限仓读取还须校验它所指向的打印机仓库。
  // 全局/未知仓打印机不会因为公司级绑定而成为限仓可见资源。
  let whereSql = ''
  let whereParams = []
  if (Array.isArray(scopeWarehouseIds)) {
    whereSql = scopeWarehouseIds.length
      ? 'WHERE (b.warehouse_id IN (?) OR b.warehouse_id = 0)'
      : 'WHERE b.warehouse_id = 0'
    if (scopeWarehouseIds.length) whereParams = [scopeWarehouseIds]
  }
  const printerScope = scopeFilter(scopeWarehouseIds, 'p.warehouse_id')
  whereSql += (whereSql ? '' : 'WHERE 1=1') + printerScope.sql
  whereParams.push(...printerScope.params)
  const [rows] = await pool.query(
    `SELECT b.*, p.name AS printer_name, p.type AS printer_type FROM printer_bindings b
       LEFT JOIN printers p ON p.id = b.printer_id
       ${whereSql}
       ORDER BY b.warehouse_id, b.print_type`,
    whereParams)
  const map = {}
  for (const r of rows) {
    if (Number(r.warehouse_id) !== 0) continue
    const k = r.print_type
    if (!map[k]) map[k] = r
  }
  return { defaultBindings: map, routes: rows }
}

const bind = async (type, printerId, warehouseId, scopeWarehouseIds = null) => {
  assertBoundWarehouseInScope(scopeWarehouseIds, Number(warehouseId) || null, '打印机绑定')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    if (warehouseId) await lockWarehouse(conn, warehouseId, scopeWarehouseIds)
    // 持有打印机锁直至提交，避免校验后发生跨仓变更。
    const [[printer]] = await conn.query('SELECT id, code, warehouse_id, type AS device_type FROM printers WHERE id=? FOR UPDATE', [printerId])
    if (!printer) throw new AppError('打印机不存在', 404, 'NOT_FOUND')
    assertBoundWarehouseInScope(scopeWarehouseIds, printer.warehouse_id, '打印机')
    if (warehouseId && printer.warehouse_id && Number(printer.warehouse_id) !== Number(warehouseId)) {
      throw new AppError('打印机与用途所属仓库不一致', 400)
    }
    // 打印链路统一走 ZPL RAW，A4/文档打印机收到后只会吐乱码。
    if (Number(printer.device_type) === 3) {
      throw new AppError(
        'A4 / 文档打印机不能绑定打印用途：标签打印统一使用 ZPL 指令，该类设备无法处理',
        400,
        'PRINT_BINDING_DEVICE_TYPE_INVALID',
      )
    }
    // 旧桌面只传 printerId。仓级规则优先，若仍写公司默认，旧端会显示成功却继续派往其他电脑。
    // 按锁定后的设备所属仓当前读，同一台全仓设备的旧请求仍兼容。
    if (!warehouseId && printer.warehouse_id) {
      const [[conflict]] = await conn.query(
        `SELECT id FROM printer_bindings
          WHERE warehouse_id=? AND print_type=? AND (printer_id<>? OR area_ids IS NOT NULL)
          LIMIT 1 FOR SHARE`,
        [printer.warehouse_id, type, printer.id],
      )
      if (conflict) {
        throw new AppError('该用途已按仓库或区域分配，请升级桌面端后在「打印机管理」调整用途', 409, 'PRINT_BINDING_MANAGED_BY_WAREHOUSE')
      }
    }
    await conn.query(
      `INSERT INTO printer_bindings (warehouse_id, print_type, printer_id, printer_code)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE printer_id=VALUES(printer_id), printer_code=VALUES(printer_code)`,
      [warehouseId, type, printer.id, printer.code])
    const warning = await checkCoverage(conn, warehouseId)
    await conn.commit()
    return { warehouse_id: warehouseId, print_type: type, printer_id: printer.id, printer_code: printer.code, warning }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

const unbind = async (type, warehouseId, scope) => {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    if (warehouseId) await lockWarehouse(conn, warehouseId, scope)
    const [rows] = await conn.query('SELECT id,area_ids FROM printer_bindings WHERE print_type=? AND warehouse_id=? FOR UPDATE', [type, warehouseId])
    if (rows.length > 1 || rows[0]?.area_ids != null) throw new AppError('请在打印机管理中按设备调整用途', 409)
    if (rows.length) {
      await conn.query('DELETE FROM printer_bindings WHERE id=?', [rows[0].id])
      await checkCoverage(conn, warehouseId, [type])
    }
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

module.exports = { findAll, bind, unbind }
