const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertBoundWarehouseInScope, scopeFilter } = require('../../utils/warehouseScope')
const crypto = require('crypto')
const { requireClientIdentity, hashCredential, SAFE_CLIENT_ID } = require('./print-client-auth')

const { lockWarehouse, checkCoverage } = require('../printer-bindings/coverage')
const { bindLocal, setUses, assertIdle, assertUniqueName } = require('./local-bindings')
const { normalizePrintMode, printModeLabel } = require('./print-mode')

const TYPE_NAME = { 1: '标签打印机', 2: '面单打印机', 3: 'A4打印机' }

function fmt(row) {
  return {
    id:          row.id,
    name:        row.name,
    code:        row.code,
    type:        row.type,
    warehouseName: row.warehouse_name,
    online: Boolean(row.online),
    warehouseId: row.warehouse_id != null ? Number(row.warehouse_id) : null,
    typeName:    TYPE_NAME[row.type] || '其他',
    printMode:   normalizePrintMode(row.print_mode),
    description: row.description,
    status:      row.status,
    source:      row.source,
    clientId:    row.client_id,
    clientAliasName: row.client_alias_name,
    clientHostname: row.client_hostname,
    clientDisplayName: row.client_alias_name || row.client_hostname || row.client_id || null,
    createdAt:   row.created_at,
    updatedAt:   row.updated_at,
  }
}

async function findAll({ type, scopeWarehouseIds = null } = {}) {
  const conds = ['1=1']
  const params = []
  if (type) {
    conds.push('p.type=?')
    params.push(type)
  }
  const scope = scopeFilter(scopeWarehouseIds, 'p.warehouse_id')
  params.push(...scope.params)
  const where = 'WHERE ' + conds.join(' AND ') + scope.sql
  const [rows] = await pool.query(
    `SELECT p.*, w.name AS warehouse_name,
            pc.last_seen >= DATE_SUB(NOW(),INTERVAL 30 SECOND) AND pc.revoked_at IS NULL AND pc.credential_hash IS NOT NULL AS online,
            pc.alias_name AS client_alias_name, pc.hostname AS client_hostname
     FROM printers p
     LEFT JOIN inventory_warehouses w ON w.id=p.warehouse_id
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     ${where} ORDER BY p.type, p.id`,
    params,
  )
  return rows.map(fmt)
}

async function findById(id, scopeWarehouseIds = null, exec = pool, lock = false) {
  const [[row]] = await exec.query(
    `SELECT p.*, w.name AS warehouse_name,
            pc.last_seen >= DATE_SUB(NOW(),INTERVAL 30 SECOND) AND pc.revoked_at IS NULL AND pc.credential_hash IS NOT NULL AS online,
            pc.alias_name AS client_alias_name, pc.hostname AS client_hostname
     FROM printers p
     LEFT JOIN inventory_warehouses w ON w.id=p.warehouse_id
     LEFT JOIN print_clients pc ON pc.client_id = p.client_id
     WHERE p.id=?${lock ? ' FOR SHARE OF p' : ''}`,
    [id],
  )
  if (!row) throw new AppError('打印机不存在', 404)
  assertBoundWarehouseInScope(scopeWarehouseIds, row.warehouse_id, '打印机')
  return fmt(row)
}

function normalizePrinterName(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '')
}

/** printers.code 表级全局唯一。 */
async function allocateUniqueCodeGlobally(baseCode) {
  const b = String(baseCode || '').trim().slice(0, 50)
  if (!b) throw new AppError('编码不能为空', 400)
  let candidate = b
  let n = 2
  while (true) {
    const [[exists]] = await pool.query('SELECT id FROM printers WHERE code=? LIMIT 1', [candidate])
    if (!exists) return candidate
    const suffix = `_${n}`
    candidate = (b.slice(0, Math.max(0, 50 - suffix.length)) + suffix).slice(0, 50)
    n += 1
    if (n > 502) throw new AppError('无法生成唯一打印机编码', 500)
  }
}

function printerWarehouseId(value) {
  if (value == null || value === '') return null
  const id = typeof value === 'string' ? Number(value) : value
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('仓库编号无效', 400)
  return id
}

// 改仓同时保护旧仓的用途和新仓的存活状态。两个方向都先锁较小编号。
async function lockPrinterWarehouses(conn, previous, next, scope) {
  const ids = [...new Set([previous, next].filter(id => id != null).map(Number))].sort((a, b) => a - b)
  for (const id of ids) await lockWarehouse(conn, id, scope)
}

async function create({
  name,
  code,
  type,
  printMode,
  description,
  warehouseId,
  source,
  clientId,
}, scopeWarehouseIds = null) {
  const nameNorm = normalizePrinterName(name)
  if (!nameNorm) throw new AppError('名称不能为空', 400)
  if (!code) throw new AppError('编码不能为空', 400)
  if (!type) throw new AppError('类型不能为空', 400)
  const mode = normalizePrintMode(printMode, { strict: printMode !== undefined })
  const wh = printerWarehouseId(warehouseId)
  assertBoundWarehouseInScope(scopeWarehouseIds, wh, '打印机')
  // 兜底 'manual' 而非 null：printers.source 在历史库中为 NOT NULL DEFAULT 'manual'，
  // 显式传 NULL 不会回落到列默认值，会直接报错 —— 桌面端「从本机添加」不传 source，正会踩到。
  const src =
    source === 'local_desktop' || source === 'client' || source === 'manual' ? source : 'manual'
  const clientIdVal = clientId != null ? String(clientId).trim().slice(0, 200) || null : null
  const finalCode = await allocateUniqueCodeGlobally(code)
  const conn = await pool.getConnection()
  let id
  try {
    await conn.beginTransaction()
    if (wh != null) await lockWarehouse(conn, wh, scopeWarehouseIds)
    if (clientIdVal) {
      await assertClientForPrinter(clientIdVal, wh, scopeWarehouseIds, conn)
      await assertUniqueName(conn, clientIdVal, nameNorm)
    }
    const [r] = await conn.query(
      'INSERT INTO printers (name, code, type, print_mode, warehouse_id, description, source, client_id) VALUES (?,?,?,?,?,?,?,?)',
      [nameNorm, finalCode, type, mode, wh, description || null, src, clientIdVal],
    )
    id = r.insertId
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  return findById(id, scopeWarehouseIds)
}

async function assertClientForPrinter(clientId, warehouseId, scopeWarehouseIds, exec = pool) {
  const [[client]] = await exec.query('SELECT client_id, warehouse_id, credential_hash, revoked_at FROM print_clients WHERE client_id=? FOR UPDATE', [clientId])
  if (!client?.credential_hash || client.revoked_at) throw new AppError('请由管理员在连接打印机的电脑上重新绑定打印机', 400, 'PRINT_CLIENT_NOT_REGISTERED')
  assertBoundWarehouseInScope(scopeWarehouseIds, client.warehouse_id, '打印工作站')
  if (client.warehouse_id != null && Number(client.warehouse_id) !== Number(warehouseId)) throw new AppError('打印机与所属电脑的仓库不一致', 403, 'PRINT_CLIENT_WAREHOUSE_MISMATCH')
}

async function update(id, input, scopeWarehouseIds = null) {
  if (input.status !== undefined && ![0, 1].includes(Number(input.status))) throw new AppError('打印机状态只能是 0(停用) 或 1(启用)', 400)
  const requestedPrintMode = input.printMode === undefined ? undefined : normalizePrintMode(input.printMode, { strict: true })
  let warning = null
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[row]] = await conn.query('SELECT * FROM printers WHERE id=? FOR UPDATE', [id])
    if (!row) throw new AppError('打印机不存在', 404)
    assertBoundWarehouseInScope(scopeWarehouseIds, row.warehouse_id, '打印机')
    const wh = printerWarehouseId(input.warehouseId === undefined ? row.warehouse_id : input.warehouseId)
    assertBoundWarehouseInScope(scopeWarehouseIds, wh, '打印机')
    const name = input.name === undefined ? row.name : normalizePrinterName(input.name)
    if (!name) throw new AppError('名称不能为空', 400)
    const clientId = input.clientId === undefined ? row.client_id : String(input.clientId || '').trim() || null
    const previousWarehouseId = row.warehouse_id == null ? null : Number(row.warehouse_id)
    const associationChanged = clientId !== row.client_id || wh !== previousWarehouseId
    const changed = associationChanged || name !== row.name || (input.type ?? row.type) !== row.type
    const disabling = input.status === 0 && row.status === 1
    if (changed || disabling) {
      await lockPrinterWarehouses(conn, previousWarehouseId, wh, scopeWarehouseIds)
      // 只有新关联需要有效工作站，保留旧工作站停用和编辑说明的入口。
      if (clientId && associationChanged) await assertClientForPrinter(clientId, wh, scopeWarehouseIds, conn)
      await assertIdle(conn, id)
      if (changed) {
        if (clientId) await assertUniqueName(conn, clientId, name, id)
        const [[binding]] = await conn.query('SELECT id FROM printer_bindings WHERE printer_id=? LIMIT 1', [id])
        if (binding) throw new AppError('请在打印机管理中重新绑定该打印机', 409)
      }
    }
    await conn.query('UPDATE printers SET name=?, code=?, type=?, print_mode=?, description=?, status=?, client_id=?, warehouse_id=? WHERE id=?', [
      name, input.code ?? row.code, input.type ?? row.type,
      requestedPrintMode ?? normalizePrintMode(row.print_mode),
      input.description === undefined ? row.description : input.description || null,
      input.status === undefined ? row.status : Number(input.status), clientId, wh, id,
    ])
    warning = disabling ? await checkCoverage(conn, wh) : null
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  return { ...(await findById(id, scopeWarehouseIds)), warning }
}

// 用途绑定和设备在同一事务内删除，覆盖不足时一起回滚。
async function remove(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[printer]] = await conn.query('SELECT id, warehouse_id FROM printers WHERE id=? FOR UPDATE', [id])
    if (!printer) throw new AppError('打印机不存在', 404)
    assertBoundWarehouseInScope(scopeWarehouseIds, printer.warehouse_id, '打印机')
    await lockWarehouse(conn, printer.warehouse_id, scopeWarehouseIds)
    await assertIdle(conn, id)
    const [before] = await conn.query('SELECT print_type FROM printer_bindings WHERE warehouse_id=? AND printer_id=?', [printer.warehouse_id, id])
    await conn.query('DELETE FROM printer_bindings WHERE printer_id=?', [id])
    await conn.query('DELETE FROM printers WHERE id=?', [id])
    const warning = await checkCoverage(conn, printer.warehouse_id, before.map(r => r.print_type))
    await conn.commit()
    return { warning }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function registrationWarehouses(scopeWarehouseIds = null) {
  const scope = scopeFilter(scopeWarehouseIds, 'id')
  const [rows] = await pool.query(`SELECT id, name FROM inventory_warehouses WHERE is_active=1 AND deleted_at IS NULL ${scope.sql} ORDER BY id`, scope.params)
  return rows.map(r => ({ id: Number(r.id), name: r.name }))
}

/** Only a manager may provision a new random desktop identity; never overwrite another registration. */
async function registerClient({ clientId, hostname, warehouseId }, scopeWarehouseIds = null) {
  if (!SAFE_CLIENT_ID.test(clientId || '') || !String(hostname || '').trim()) throw new AppError('工作站资料无效', 400)
  const wh = warehouseId == null ? null : Number(warehouseId)
  if (wh != null && (!Number.isSafeInteger(wh) || wh <= 0)) throw new AppError('仓库编号无效', 400)
  assertBoundWarehouseInScope(scopeWarehouseIds, wh, '打印工作站')
  if (wh != null) {
    const [[warehouse]] = await pool.query('SELECT id FROM inventory_warehouses WHERE id=? AND is_active=1 AND deleted_at IS NULL', [wh])
    if (!warehouse) throw new AppError('仓库不存在或已停用', 400)
  }
  const credential = crypto.randomBytes(32).toString('hex')
  try {
    await pool.query('INSERT INTO print_clients (client_id, hostname, warehouse_id, credential_hash, revoked_at, status) VALUES (?, ?, ?, ?, NULL, 0)', [clientId, String(hostname).trim().slice(0, 200), wh, hashCredential(credential)])
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new AppError('本机已有打印绑定，无法直接覆盖', 409, 'PRINT_CLIENT_ALREADY_REGISTERED')
    throw e
  }
  return { clientId, credential, warehouseId: wh }
}

async function assertManagedClient(clientId, scopeWarehouseIds = null, exec = pool, locked = false) {
  const [[client]] = await exec.query(`SELECT client_id, warehouse_id FROM print_clients WHERE client_id=?${locked ? ' FOR UPDATE' : ''}`, [clientId])
  if (!client) throw new AppError('客户端不存在', 404)
  assertBoundWarehouseInScope(scopeWarehouseIds, client.warehouse_id, '打印工作站')
  const [printers] = await exec.query('SELECT warehouse_id FROM printers WHERE client_id=?', [clientId])
  for (const printer of printers) assertBoundWarehouseInScope(scopeWarehouseIds, printer.warehouse_id, '打印机')
  return client
}

async function revokeClient(clientId, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertManagedClient(clientId, scopeWarehouseIds, conn, true)
    await conn.query('UPDATE print_clients SET revoked_at=NOW(), credential_hash=NULL, status=0 WHERE client_id=?', [clientId])
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  return { clientId, revoked: true }
}

/** Authenticated heartbeat updates only this registered client; printer associations are manager-owned. */
async function heartbeatClient({ identity, hostname, ip, scopeWarehouseIds = null }) {
  const { clientId, credentialHash } = requireClientIdentity(identity)
  await pool.query('UPDATE print_clients SET hostname=?, ip_address=?, last_seen=NOW(), status=1 WHERE client_id=? AND credential_hash=? AND revoked_at IS NULL', [String(hostname || '').trim().slice(0, 200), ip || null, clientId, credentialHash])
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [printers] = await pool.query(`SELECT id, name, code FROM printers WHERE client_id=? AND status=1 ${scope.sql} ORDER BY id`, [clientId, ...scope.params])
  return { clientId, printers }
}

async function markOfflineClients() {
  await pool.query('UPDATE print_clients SET status=0 WHERE status=1 AND last_seen < DATE_SUB(NOW(), INTERVAL 30 SECOND)')
}

async function listClients(scopeWarehouseIds, onlineOnly) {
  const scope = scopeFilter(scopeWarehouseIds, 'pc.warehouse_id')
  const [clients] = await pool.query(`SELECT pc.client_id, pc.hostname, pc.alias_name, pc.ip_address, pc.last_seen, pc.status, pc.warehouse_id, pc.revoked_at FROM print_clients pc WHERE 1=1 ${onlineOnly ? "AND pc.revoked_at IS NULL AND pc.last_seen >= DATE_SUB(NOW(), INTERVAL 30 SECOND)" : ''} ${scope.sql} ORDER BY pc.last_seen DESC`, scope.params)
  if (!clients.length) return []
  const printerScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [printers] = await pool.query(`SELECT client_id, name, code FROM printers WHERE client_id IN (?) AND status=1 ${printerScope.sql} ORDER BY id`, [clients.map(c => c.client_id), ...printerScope.params])
  return clients.map(c => ({ ...c, clientId: c.client_id, hostname: c.hostname, aliasName: c.alias_name, displayName: c.alias_name || c.hostname, printers: printers.filter(p => p.client_id === c.client_id).map(({ name, code }) => ({ name, code })), registeredAt: c.last_seen, lastSeen: new Date(c.last_seen).getTime() }))
}
const listOnlineClients = (scopeWarehouseIds = null) => listClients(scopeWarehouseIds, true)
const listAllClients = (scopeWarehouseIds = null) => listClients(scopeWarehouseIds, false)

async function updateClientAlias(clientId, aliasName, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await assertManagedClient(clientId, scopeWarehouseIds, conn, true)
    await conn.query('UPDATE print_clients SET alias_name=? WHERE client_id=?', [String(aliasName || '').trim().slice(0, 100) || null, clientId])
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  return { clientId, aliasName: aliasName || null }
}

function beijingNowLabel(date = new Date()) {
  const d = new Date(date.getTime() + 8 * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

async function testPrint(id, options = {}) {
  if (!options.requestKey) return queueTestPrint(id, options)
  const { withTransaction } = require('../../utils/tx')
  const { beginIssue, TEST } = require('../print-jobs/print-jobs.issue')
  return withTransaction(async conn => {
    const intent = await beginIssue(conn, TEST, [id], options)
    if (intent.replay) return { ...intent.replay, replayed: true }
    return queueTestPrint(id, options, conn, intent)
  }, { pool })
}

async function queueTestPrint(id, { userId = null, scopeWarehouseIds = null }, conn, intent) {
  const printer = await findById(id, scopeWarehouseIds, conn, !!conn)
  if (printer.status !== 1) throw new AppError('该打印机已停用，请先启用后再测试打印', 400, 'PRINTER_DISABLED')
  if (!printer.clientId) throw new AppError('该打印机未绑定电脑，请先在连接打印机的电脑上完成绑定', 400, 'PRINTER_NOT_BOUND')
  if (printer.type === 3) throw new AppError('A4 打印机不使用标签队列，请到单据页面进行预览打印测试', 400, 'PRINTER_TEST_UNSUPPORTED')

  const { renderLabelAsync } = require('../print-jobs/labelRasterService')
  const printJobsCommand = require('../print-jobs/print-jobs.command')
  const modeText = printModeLabel(printer.printMode)
  const barcode = `TEST-${printer.id}`
  const layout = {
    canvasWidthMm: 75,
    canvasHeightMm: 50,
    dpi: 203,
    elements: [
      { id: 'tp_badge', type: 'title', fieldKey: 'labelTitle', label: '测试', x: 3, y: 2, width: 15.5, height: 6.5, fontSize: 10, fontHeightMm: 3.4, textAlign: 'center', printStyle: 'badge', showLabel: false },
      { id: 'tp_mode', type: 'text', fieldKey: 'modeLine', label: '模式', x: 20, y: 2, width: 52, height: 6.5, fontSize: 10, fontHeightMm: 3.3, textAlign: 'right', printStyle: 'detail', showLabel: false },
      { id: 'tp_name', type: 'text', fieldKey: 'printerName', label: '打印机', x: 3, y: 10, width: 69, height: 10.5, fontSize: 10, fontHeightMm: 5.2, textAlign: 'left', printStyle: 'headline', showLabel: false },
      { id: 'tp_meta', type: 'text', fieldKey: 'metaLine', label: '信息', x: 3, y: 21.5, width: 69, height: 5, fontSize: 10, fontHeightMm: 3.2, textAlign: 'left', printStyle: 'detail', showLabel: false },
      { id: 'tp_time', type: 'text', fieldKey: 'printedAt', label: '时间', x: 3, y: 27, width: 69, height: 4.5, fontSize: 10, fontHeightMm: 3.1, textAlign: 'left', printStyle: 'detail', showLabel: false },
      { id: 'tp_bc', type: 'barcode', fieldKey: 'testCode', label: '测试条码', x: 2, y: 33, width: 71, height: 15, fontSize: 10, textAlign: 'center', barcodeSymbology: 'code128', barcodeHRI: true },
    ],
  }
  const rendered = await renderLabelAsync({
    layout,
    paperSize: 'thermal75',
    preview: false,
    data: {
      labelTitle: '测试',
      modeLine: `${modeText} · 75×50mm`,
      printerName: printer.name,
      metaLine: [printer.warehouseName, printer.clientDisplayName].filter(Boolean).join(' · ') || printer.code,
      printedAt: `极序 Flow · ${beijingNowLabel()}`,
      testCode: barcode,
    },
  })
  const payload = {
    printerId: printer.id,
    warehouseId: printer.warehouseId,
    jobType: printer.type === 2 ? 'waybill' : 'container_label',
    title: `测试打印 · ${printer.name}`,
    contentType: 'zpl',
    content: rendered.zpl,
    copies: 1,
    priority: 1,
    dispatchReason: 'test_print',
    createdBy: userId,
    scopeWarehouseIds,
  }
  const job = conn ? await printJobsCommand.createWithinTransaction(conn, payload) : await printJobsCommand.create(payload)
  if (intent) await intent.finish([{ id, warehouseId: printer.warehouseId, jobId: Number(job.id) }], printer.printMode)
  return {
    jobId: job.id,
    printerId: printer.id,
    printerName: printer.name,
    printMode: printer.printMode,
    online: printer.online,
  }
}

module.exports = { bindLocal, setUses, findAll, findById, create, update, remove, testPrint, heartbeatClient, markOfflineClients, listOnlineClients, listAllClients, updateClientAlias, registerClient, revokeClient, registrationWarehouses }
