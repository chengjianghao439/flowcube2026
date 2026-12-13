const crypto = require('node:crypto')

/** Test-only enrollment for fixtures; callers have already asserted an independent test database. */
async function provisionTestPrintClient(pool, { clientId, warehouseId = null, hostname = 'virtual-test-only' }) {
  const target = require('./testEnvironment').validateTestEnvironment()
  const [[current]] = await pool.query('SELECT DATABASE() AS databaseName')
  if (current.databaseName !== target.database) throw new Error('打印测试夹具数据库与显式测试目标不符')
  const credential = crypto.randomBytes(32).toString('hex')
  const credentialHash = crypto.createHash('sha256').update(credential).digest('hex')
  await pool.query(`INSERT INTO print_clients (client_id, hostname, warehouse_id, credential_hash, revoked_at, last_seen, status)
    VALUES (?,?,?,?,NULL,NOW(),1) ON DUPLICATE KEY UPDATE warehouse_id=VALUES(warehouse_id), credential_hash=VALUES(credential_hash), revoked_at=NULL, last_seen=NOW(), status=1`, [clientId, hostname, warehouseId, credentialHash])
  return { clientId, credential, identity: { clientId, credentialHash, warehouseId }, headers: { 'X-Client-Id': clientId, 'X-Print-Client-Credential': credential } }
}

// prepareSmokeContext 已创建带有效测试身份的专用标签机。只清理本次新增的用途，不动同仓其他设备。
async function bindSmokePrintUse({ pool, warehouse, printer }, printType) {
  const target = require('./testEnvironment').validateTestEnvironment()
  const [[db]] = await pool.query('SELECT DATABASE() AS name')
  if (db.name !== target.database || printer.code !== 'SMOKE-PRN') throw new Error('仅可绑定隔离库专用测试打印机')
  const params = [warehouse.id, printType, printer.id]
  const [[existing]] = await pool.query(
    'SELECT id FROM printer_bindings WHERE warehouse_id=? AND print_type=? AND printer_id=?', params,
  )
  if (existing) return async () => {}
  const [binding] = await pool.query(
    'INSERT INTO printer_bindings (warehouse_id, print_type, printer_id, printer_code) VALUES (?,?,?,?)',
    [...params, printer.code],
  )
  return () => pool.query(
    'DELETE FROM printer_bindings WHERE id=? AND warehouse_id=? AND print_type=? AND printer_id=?',
    [binding.insertId, ...params],
  )
}
module.exports = { provisionTestPrintClient, bindSmokePrintUse }
