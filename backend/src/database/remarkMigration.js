'use strict'

const { createHash } = require('node:crypto')
const filename = '359_container_merge_remark_capacity.sql'
const originalHash = 'f1e7cc974ecd2f8ea233f6801c8bba5a27a317879990b6228031303eeec885b7'
const knownComment = Buffer.from('备注').toString('hex').toUpperCase()

function rejectAttempt() {
  throw Object.assign(new Error('迁移 359 的续办确认与未完成记录或原始结构不符，请核对备份与迁移现场。'), {
    code: 'MIGRATION_ATTEMPT_UNRECONCILED',
  })
}

function rejectShape() {
  throw Object.assign(new Error('迁移 359 无法确认库存备注列定义、注释或原始迁移文件，请先核对。'), {
    code: 'MIGRATION_PREFLIGHT_FAILED',
  })
}

// 预检与持锁迁移均按同一实例、库、尝试和完整前序记录复核。确认值只由操作员在核实现场后提供。
async function checkAttempt(conn, files, applied, resume359) {
  const [[table]] = await conn.query("SELECT COUNT(*) AS hasAttempts FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='db_migration_attempts'")
  if (![0, '0', 1, '1'].includes(table?.hasAttempts)) rejectAttempt()
  const [attempts] = Number(table.hasAttempts) ? await conn.query(`
    SELECT id, filename,
           SHA2(CONCAT_WS('|', @@server_uuid, DATABASE(), id, filename, DATE_FORMAT(started_at, '%Y-%m-%d %H:%i:%s')), 256) AS attemptDigest
      FROM db_migration_attempts
  `) : [[]]
  const [attempt] = attempts
  if (!resume359) {
    if (attempts.some(row => !applied.has(row.filename))) rejectAttempt()
    return
  }
  const position = files.indexOf(filename)
  // 早期打印机 054 已在 0a3d3fdc 移除，102 清理了旧列，执行过的库仍保留这条历史回执。
  const legacyReceipt = applied.has('054_printers_tspl_compat.sql') && applied.has('102_drop_orphan_tspl_printer_columns.sql')
  const expectedCount = position + (legacyReceipt ? 1 : 0)
  if (!/^[a-f0-9]{64}$/.test(resume359) || attempts.length !== 1 || attempt.id !== 1 ||
      attempt.filename !== filename || attempt.attemptDigest !== resume359 ||
      position < 0 || applied.size !== expectedCount || !files.slice(0, position).every(name => applied.has(name))) {
    rejectAttempt()
  }
}

async function prepareRemarkSql(conn, sql, resume359) {
  const [columns] = await conn.query(`
    SELECT c.TABLE_NAME AS tableName, c.CHARACTER_MAXIMUM_LENGTH AS width, HEX(c.COLUMN_COMMENT) AS remarkHex
      FROM information_schema.TABLES t
      JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
     WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME IN ('inventory_containers', 'inventory_logs')
       AND t.TABLE_TYPE = 'BASE TABLE' AND t.ENGINE = 'InnoDB'
       AND c.COLUMN_NAME = 'remark' AND c.DATA_TYPE = 'varchar' AND c.COLLATION_NAME = 'utf8mb4_unicode_ci'
       AND c.IS_NULLABLE = 'YES' AND c.COLUMN_DEFAULT IS NULL AND c.EXTRA = ''
       AND NOT EXISTS (SELECT 1 FROM information_schema.STATISTICS s
                        WHERE s.TABLE_SCHEMA = c.TABLE_SCHEMA AND s.TABLE_NAME = c.TABLE_NAME AND s.COLUMN_NAME = c.COLUMN_NAME)
  `)
  const container = columns.find(row => row.tableName === 'inventory_containers')
  const log = columns.find(row => row.tableName === 'inventory_logs')
  const allowed = (width, prior) => Number.isSafeInteger(width) && (width === prior || width >= 3300)
  if (columns.length !== 2 || container?.remarkHex !== '' || !allowed(container.width, 200) ||
      !['', knownComment].includes(log?.remarkHex) || !allowed(log.width, 500)) rejectShape()
  if (resume359 && (container.width !== 200 || log.width !== 500 || log.remarkHex !== '')) rejectAttempt()
  if (log.remarkHex === knownComment) return sql

  // 旧库仅允许零字节注释。固定 359 原文后同步调整 SQL 内部检查和输出，保留全部其他断言。
  if (createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex') !== originalHash) rejectShape()
  return sql.replace("COLUMN_COMMENT = '备注'", 'OCTET_LENGTH(COLUMN_COMMENT) = 0')
    .replace(" COMMENT ''备注''", '')
}

module.exports = { filename, checkAttempt, prepareRemarkSql, rejectAttempt }
