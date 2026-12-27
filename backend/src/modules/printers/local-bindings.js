const { configIntent } = require('../printer-bindings/config-request')
const crypto = require('node:crypto')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { lockWarehouse, replaceUses } = require('../printer-bindings/coverage')
const { requireClientIdentity } = require('./print-client-auth')
const { normalizePrintMode } = require('./print-mode')

async function lockPrinter(conn, id, scope) {
  const [[row]] = await conn.query('SELECT * FROM printers WHERE id=? FOR UPDATE', [id])
  if (!row) throw new AppError('打印机不存在', 404)
  assertBoundWarehouseInScope(scope, row.warehouse_id, '打印机')
  return row
}

async function assertIdle(conn, id) {
  const [[busy]] = await conn.query('SELECT id FROM print_jobs WHERE printer_id=? AND status IN (0,1) LIMIT 1 FOR UPDATE', [id])
  if (busy) throw new AppError('该打印机仍有排队或打印中的任务，请处理完成后再调整', 409, 'PRINTER_BUSY')
}

async function assertUniqueName(conn, clientId, name, exceptId = 0) {
  const [[dup]] = await conn.query('SELECT id FROM printers WHERE client_id=? AND name=? AND id<>? LIMIT 1 FOR UPDATE', [clientId, name, exceptId])
  if (dup) throw new AppError('本机已绑定该打印机，请直接调整用途', 409, 'PRINTER_ALREADY_BOUND')
}

function assertOriginalPrinter(row, expected) {
  if (expected && ((row.warehouse_id ?? null) !== expected.warehouseId || (row.client_id ?? null) !== expected.clientId
    || row.name !== expected.name || row.type !== expected.type
    || (expected.printMode !== undefined && normalizePrintMode(row.print_mode) !== expected.printMode))) {
    throw new AppError('打印机绑定已变化，请重新打开核对', 409, 'PRINT_BINDING_CHANGED')
  }
}

async function bindLocal({ printerId, name, type, printMode, warehouseId, uses, expectedBinding }, scope, identity, context) {
  const { clientId, credentialHash } = requireClientIdentity(identity)
  name = name.normalize('NFC').replace(/\u200b/g, '').replace(/\u00a0/g, ' ').trim()
  if (!name) throw new AppError('请选择本机打印机', 400)
  const requestedMode = printMode === undefined ? undefined : normalizePrintMode(printMode, { strict: true })
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockWarehouse(conn, warehouseId, scope)
    const [[warehouse]] = await conn.query('SELECT is_active FROM inventory_warehouses WHERE id=?', [warehouseId])
    if (!warehouse?.is_active) throw new AppError('仓库已停用', 400)
    const [[client]] = await conn.query(
      'SELECT warehouse_id FROM print_clients WHERE client_id=? AND credential_hash=? AND revoked_at IS NULL FOR UPDATE', [clientId, credentialHash])
    if (!client) throw new AppError('本机绑定信息已失效', 401, 'PRINT_CLIENT_CREDENTIAL_INVALID')
    assertBoundWarehouseInScope(scope, client.warehouse_id, '打印电脑')
    if (client.warehouse_id != null && Number(client.warehouse_id) !== warehouseId) {
      throw new AppError('请选择本机已绑定的仓库', 403, 'PRINT_CLIENT_WAREHOUSE_MISMATCH')
    }
    const intent = await configIntent(conn, context, 'printer.bind.' + (printerId || warehouseId),
      { clientId, name, printerId, type, printMode: requestedMode, warehouseId, uses, expectedBinding })
    if (intent.replay) { await conn.commit(); return intent.replay }
    await assertUniqueName(conn, clientId, name, printerId)
    let code
    if (printerId) {
      const current = await lockPrinter(conn, printerId, scope)
      assertOriginalPrinter(current, expectedBinding)
      if (current.warehouse_id && current.warehouse_id !== warehouseId) throw new AppError('不能跨仓改绑打印机', 400)
      await assertIdle(conn, printerId)
      code = current.code
      const nextMode = requestedMode ?? normalizePrintMode(current.print_mode)
      await conn.query("UPDATE printers SET name=?,type=?,print_mode=?,warehouse_id=?,client_id=?,source='local_desktop' WHERE id=?",
        [name, type, nextMode, warehouseId, clientId, printerId])
    } else {
      code = 'P-' + crypto.randomBytes(8).toString('hex').toUpperCase()
      const nextMode = requestedMode ?? normalizePrintMode(undefined)
      const [result] = await conn.query(
        "INSERT INTO printers (name,code,type,print_mode,warehouse_id,source,client_id) VALUES (?,?,?,?,?,'local_desktop',?)",
        [name, code, type, nextMode, warehouseId, clientId])
      printerId = result.insertId
    }
    const warning = await replaceUses(conn, { id: printerId, warehouse_id: warehouseId, client_id: clientId, code, type }, uses, expectedBinding?.uses)
    const result = await intent.finish({ id: printerId, code, warning })
    await conn.commit()
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function setUses(id, uses, scope, context, expectedBinding) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const printer = await lockPrinter(conn, id, scope)
    await lockWarehouse(conn, printer.warehouse_id, scope)
    const intent = await configIntent(conn, context, 'printer.uses.' + id, { warehouseId: printer.warehouse_id, id, uses, expectedBinding })
    if (intent.replay) { await conn.commit(); return intent.replay }
    assertOriginalPrinter(printer, expectedBinding)
    await assertIdle(conn, id)
    const warning = await replaceUses(conn, printer, uses, expectedBinding?.uses)
    const result = await intent.finish({ id, warning })
    await conn.commit()
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

module.exports = { bindLocal, setUses, assertIdle, assertUniqueName }
