'use strict'

const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { CLIENT_CAPABILITIES_VERSION, clientCapabilitiesSchema } = require('./client-capabilities.schema')

const PDA_MIGRATION = '343_pda_device_soft_delete.sql'
const PRINT_MIGRATIONS = [
  '344_warehouse_print_areas.sql',
  '345_print_reprint_reason.sql',
  '346_preserve_legacy_print_uses.sql',
  '348_repair_legacy_print_uses.sql',
]

async function printIndexesReady() {
  const [rows] = await pool.query(
    `SELECT CONCAT(TABLE_NAME, '.', INDEX_NAME) AS indexKey, NON_UNIQUE AS nonUnique,
            GROUP_CONCAT(CASE WHEN COLUMN_NAME IS NULL THEN '<expression>' WHEN SUB_PART IS NULL THEN COLUMN_NAME
                              ELSE CONCAT(COLUMN_NAME, '(', SUB_PART, ')') END ORDER BY SEQ_IN_INDEX) AS fields
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('warehouse_areas','printer_bindings','print_jobs')
        AND (NON_UNIQUE = 0 OR INDEX_NAME = 'idx_print_batch')
      GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE`,
  )
  const indexes = new Map(rows.map(row => [row.indexKey, row]))
  function matches(key, fields, nonUnique = 0) {
    const index = indexes.get(key)
    return index?.fields === fields && Number(index.nonUnique) === nonUnique
  }
  return matches('warehouse_areas.PRIMARY', 'id')
    && matches('warehouse_areas.uk_area_name', 'warehouse_id,name')
    && matches('printer_bindings.uk_binding_slot', 'warehouse_id,print_type,binding_slot')
    && matches('print_jobs.idx_print_batch', 'dispatch_batch', 1)
    && !rows.some(row => row.indexKey.startsWith('printer_bindings.') && Number(row.nonUnique) === 0
      && ['print_type', 'warehouse_id,print_type', 'print_type,warehouse_id'].includes(row.fields))
}

async function probeCapabilities() {
  // 346 和 348 只迁移数据，不能从列或索引推断成功。幂等 DDL 也可能因同名旧结构跳过。
  const [records] = await pool.query('SELECT filename FROM db_migrations WHERE filename IN (?)',
    [[PDA_MIGRATION, ...PRINT_MIGRATIONS]])
  const applied = new Set(records.map(row => row.filename))
  const [columns] = await pool.query(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS field, DATA_TYPE AS type, IS_NULLABLE AS nullable,
            CHARACTER_MAXIMUM_LENGTH AS width, EXTRA AS extra, GENERATION_EXPRESSION AS generation
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('pda_devices','pda_device_sessions','inventory_warehouses','warehouse_areas',
                           'warehouse_racks','printer_bindings','print_jobs')
        AND COLUMN_NAME IN ('id','name','status','warehouse_id','device_id','is_active','deleted_at','revoked_at','area_id',
                            'area_ids','binding_slot','dispatch_batch','reprint_reason')`,
  )
  const fields = new Map(columns.map(column => [column.field, column]))
  function has(name, type, { nullable, width, extra } = {}) {
    const column = fields.get(name)
    return column?.type === type && (!nullable || column.nullable === 'YES')
      && (!width || column.width >= width) && (!extra || column.extra === extra)
  }
  const warehouseActive = has('inventory_warehouses.is_active', 'tinyint')
  const deviceReady = applied.has(PDA_MIGRATION)
    && has('pda_devices.deleted_at', 'datetime', { nullable: true })
    && has('pda_devices.warehouse_id', 'bigint') && has('pda_devices.status', 'enum')
    && has('pda_device_sessions.device_id', 'bigint')
    && has('pda_device_sessions.revoked_at', 'datetime', { nullable: true })
  const slot = fields.get('printer_bindings.binding_slot')
  const printerAreas = warehouseActive && PRINT_MIGRATIONS.every(filename => applied.has(filename))
    && has('warehouse_areas.id', 'bigint', { extra: 'auto_increment' })
    && has('warehouse_areas.warehouse_id', 'bigint') && has('warehouse_areas.status', 'tinyint')
    && has('warehouse_areas.name', 'varchar', { width: 20 })
    && has('warehouse_racks.area_id', 'bigint', { nullable: true })
    && has('printer_bindings.area_ids', 'json', { nullable: true })
    && has('printer_bindings.binding_slot', 'bigint', { extra: 'STORED GENERATED' })
    && String(slot.generation).toLowerCase().replace(/[\s`()]/g, '') === 'ifwarehouse_id=0,0,printer_id'
    && has('print_jobs.dispatch_batch', 'char', { nullable: true, width: 36 })
    && has('print_jobs.reprint_reason', 'varchar', { nullable: true, width: 100 })
    && await printIndexesReady()
  return {
    schemaVersion: CLIENT_CAPABILITIES_VERSION,
    sharedPdaWarehouse: deviceReady && warehouseActive && has('pda_devices.warehouse_id', 'bigint', { nullable: true })
      && has('pda_device_sessions.warehouse_id', 'bigint'),
    disabledPdaDelete: deviceReady,
    printerAreas,
  }
}

// 仅能力查询触发，进程内共享结构探测结果，不缓存身份、权限或错误。
let cached, expiresAt, pending
async function getClientCapabilities() {
  if (cached && Date.now() < expiresAt) return cached
  if (pending) return pending
  pending = probeCapabilities()
    .then(data => {
      cached = Object.freeze(clientCapabilitiesSchema.parse(data))
      expiresAt = Date.now() + 30_000
      return cached
    })
    .catch(() => { throw new AppError('暂时无法确认客户端功能，请稍后重试', 503, 'CLIENT_CAPABILITIES_UNAVAILABLE') })
    .finally(() => { pending = null })
  return pending
}

module.exports = { getClientCapabilities }
