'use strict'

/**
 * 数据库迁移精度政策守卫：
 * 1. 全历史迁移禁止使用非精确浮点类型（FLOAT / DOUBLE）；
 * 2. 编号 > 320 的新增迁移中，凡涉及数量列（*qty / *quantity）必须使用 DECIMAL(m, 2)，
 *    与 AGENTS.md 两位小数数量精度政策保持一致（存量历史迁移冻结不倒改）。
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const MIGRATIONS_DIR = path.join(ROOT, 'backend/src/database')
const NEW_QTY_POLICY_START = 320

function stripSqlCommentsAndStrings(sql) {
  // 先剥离单引号字符串字面量（避免 COMMENT 'double check' 误报）和注释，保留 SQL 标识符与类型声明
  return String(sql || '')
    .replace(/'(?:''|\\'|[^'])*'/g, "''")
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
}

function auditMigrationSql(filename, rawSql) {
  const problems = []
  const sql = stripSqlCommentsAndStrings(rawSql)
  if (/\b(?:FLOAT|DOUBLE(?:\s+PRECISION)?)\b/i.test(sql)) {
    problems.push(`${filename}: 禁止使用 FLOAT/DOUBLE 非精确浮点类型，请改用 DECIMAL`)
  }
  const numMatch = /^(\d+)_/.exec(filename)
  const num = numMatch ? Number(numMatch[1]) : 0
  if (num > NEW_QTY_POLICY_START) {
    // 覆盖 DECIMAL / NUMERIC 及 INT/BIGINT/SMALLINT/TINYINT/MEDIUMINT，防止新增数量列绕过两位小数政策
    const qtyColRe = /`?([a-z0-9_]*(?:qty|quantity)[a-z0-9_]*)`?\s+(DECIMAL|NUMERIC|BIGINT|INT|INTEGER|SMALLINT|MEDIUMINT|TINYINT)(?:\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\))?/gi
    for (const m of sql.matchAll(qtyColRe)) {
      const [, col, rawType, precision, scale] = m
      const type = String(rawType || '').toUpperCase()
      if (type !== 'DECIMAL' || Number(scale) !== 2) {
        const decl = scale != null ? `${type}(${precision},${scale})` : (precision != null ? `${type}(${precision})` : type)
        problems.push(`${filename}: 新增数量列 ${col} 使用了 ${decl}，必须为两位小数 DECIMAL(_,2)`)
      }
    }
  }
  return problems
}

test('全部现存迁移零 FLOAT/DOUBLE，且新增迁移（>320）数量列严格遵守 DECIMAL(_,2)', () => {
  const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()
  assert.ok(files.length > 0, '未找到 SQL 迁移文件')
  const allProblems = []
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8')
    allProblems.push(...auditMigrationSql(file, sql))
  }
  assert.deepEqual(allProblems, [], allProblems.join('\n'))
})

test('反向验证：新增迁移引入 FLOAT/DOUBLE、非两位 DECIMAL 或 INT 数量列时守卫必须报错，且放行注释字符串', () => {
  const floatProblems = auditMigrationSql('321_bad_float.sql', 'CREATE TABLE x (amount DOUBLE NOT NULL);')
  assert.equal(floatProblems.length, 1)
  assert.match(floatProblems[0], /FLOAT\/DOUBLE/)

  const qty4Problems = auditMigrationSql('321_bad_qty.sql', 'ALTER TABLE t ADD COLUMN ship_qty DECIMAL(12,4) NOT NULL DEFAULT 0;')
  assert.equal(qty4Problems.length, 1)
  assert.match(qty4Problems[0], /DECIMAL\(_,2\)/)

  const qtyIntProblems = auditMigrationSql('321_bad_int_qty.sql', 'ALTER TABLE t ADD COLUMN ship_qty INT NOT NULL DEFAULT 0;')
  assert.equal(qtyIntProblems.length, 1)
  assert.match(qtyIntProblems[0], /DECIMAL\(_,2\)/)

  const qty2Ok = auditMigrationSql('321_good_qty.sql', "ALTER TABLE t ADD COLUMN ship_qty DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT 'double check float text';")
  assert.deepEqual(qty2Ok, [])
})
