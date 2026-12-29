'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runMigrations, executeMigrationStatements } = require('../../backend/src/database/migrate')
const migration = '366_credit_exposure_precision.sql'
const database = path.join(__dirname, '../../backend/src/database')
const script = fs.readFileSync(path.join(database, migration), 'utf8')

async function precisionColumns(conn) {
  const [columns] = await conn.query(
    `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND
       ((TABLE_NAME='sale_credit_overrides' AND COLUMN_NAME IN ('credit_limit','used_credit','over_amount'))
         OR (TABLE_NAME='approval_instances' AND COLUMN_NAME='amount'))
       ORDER BY TABLE_NAME, COLUMN_NAME`)
  return columns
}

async function assertShape(conn, count) {
  const columns = await precisionColumns(conn)
  assert.equal(columns.length, 4)
  for (const row of columns) {
    const scale = (row.TABLE_NAME === 'approval_instances' ? count === 4 : count >= 3) ? 4 : 2
    assert.equal(row.COLUMN_TYPE, 'decimal(' + (scale + 12) + ',' + scale + ')')
    assert.equal(row.IS_NULLABLE, 'NO')
    assert.equal(row.COLUMN_DEFAULT, ['amount', 'used_credit'].includes(row.COLUMN_NAME) ? (0).toFixed(scale) : null)
  }
}

async function history(conn) {
  const [overrides] = await conn.query(
    `SELECT id,override_no,sale_order_id,CAST(credit_limit AS DECIMAL(16,4)) AS lim,CAST(used_credit AS DECIMAL(16,4)) AS used,this_amount,
       CAST(over_amount AS DECIMAL(16,4)) AS excess,updated_at,status FROM sale_credit_overrides ORDER BY id`)
  const [instances] = await conn.query(
    'SELECT id,biz_type,biz_id,CAST(amount AS DECIMAL(16,4)) AS amount,status,updated_at FROM approval_instances ORDER BY id')
  const [keys] = await conn.query(
    `SELECT TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('approval_instances','sale_credit_overrides')
       ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`)
  const [links] = await conn.query(
    `SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME, ORDINAL_POSITION
       FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()
       AND (TABLE_NAME IN ('approval_instances','sale_credit_overrides') OR REFERENCED_TABLE_NAME IN ('approval_instances','sale_credit_overrides'))
       ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`)
  return { overrides, instances, keys, links }
}

async function seedOldCredit(conn) {
  await assertShape(conn, 0)
  await conn.query(`INSERT INTO sale_credit_overrides
     (override_no,sale_order_id,sale_order_no,customer_id,customer_name,credit_limit,used_credit,this_amount,over_amount,
      applicant_id,applicant_name,status)
     VALUES ('SYN-CO',1,'SYN-SO',1,'合成历史客户',999999999999.99,999999999999.98,2.50,2.49,91,'合成申请人',3)`)
  await conn.query(`INSERT INTO approval_instances
     (flow_id,biz_type,biz_id,applicant_id,applicant_name,amount,status) VALUES
     (11,'sale_credit_override',1,91,'合成申请人',2.49,2),
     (12,'product_price',2,91,'合成申请人',999999999999.99,1)`)
}

async function verifyCreditUpgrade(conn) {
  const before = await history(conn)
  await runMigrations({ connection: conn, through: migration })
  await assertShape(conn, 4)
  assert.deepEqual(await history(conn), before)
  await runMigrations({ connection: conn, through: migration })
  await executeMigrationStatements(conn, script, migration)
  await assertShape(conn, 4)
  assert.deepEqual(await history(conn), before)
  const [receipts] = await conn.query('SELECT id FROM db_migrations WHERE filename=?', [migration])
  assert.equal(receipts.length, 1)
}

async function verifyCreditStop(conn) {
  await runMigrations({ connection: conn, through: '203_sale_credit_override.sql' })
  await seedOldCredit(conn)
  const before = await history(conn)
  // 即使第二张表列形状异常，第一张表也不能先改。
  await conn.query('ALTER TABLE approval_instances MODIFY COLUMN amount DECIMAL(14,2) NULL')
  await assert.rejects(executeMigrationStatements(conn, script, migration), /__flowcube_check_credit_amounts_before_widening__/)
  const columns = await precisionColumns(conn)
  assert.ok(columns.every(row => row.COLUMN_TYPE === 'decimal(14,2)'))
  await conn.query("ALTER TABLE approval_instances MODIFY COLUMN amount DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT '提交时金额快照'")
  // 模拟首张表已成功、第二张表尚未开始。仅验证独立 SQL 幂等性，不删除迁移尝试记录。
  const boundary = script.indexOf('SET @credit_ddl = IF(@old_approval_amount')
  assert.ok(boundary > 0)
  await executeMigrationStatements(conn, script.slice(0, boundary), migration)
  await assertShape(conn, 3)
  await executeMigrationStatements(conn, script, migration)
  await assertShape(conn, 4)
  assert.deepEqual(await history(conn), before)
}

module.exports = { assertShape, seedOldCredit, verifyCreditUpgrade, verifyCreditStop }
