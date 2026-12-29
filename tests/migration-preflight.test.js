const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { checkMigrationConditions, findSensitiveMigrationDdl } = require('../backend/scripts/migration-preflight')
function fixture({ applied = [], flags = { binlog: 1, trusted: 0 }, grants = ['GRANT ALL PRIVILEGES ON `app`.* TO account'], fail = false } = {}) {
  const calls = []
  const conn = { query: async sql => {
    calls.push(sql)
    if (fail) throw Error('synthetic secret must not leak')
    if (sql.includes('information_schema.tables')) return [[{ present: 1 }]]
    if (sql === 'SELECT filename FROM db_migrations') return [applied.map(filename => ({ filename }))]
    if (sql.startsWith('SELECT @@GLOBAL')) return [[flags]]
    if (sql === 'SELECT DATABASE() AS databaseName') return [[{ databaseName: 'app' }]]
    if (sql === 'SHOW GRANTS') return [grants.map(value => ({ grant: value }))]
    throw Error('unexpected query')
  } }
  return { conn, calls }
}
const sources = { '001_base.sql': 'CREATE TABLE sample (id INT)', '241_trigger.sql': 'CREATE TRIGGER t AFTER INSERT ON sample FOR EACH ROW SET @x=1' }
const options = { files: Object.keys(sources), read: filename => sources[filename] }
test('无待执行触发器不把trust=0误判成迁移失败；所有语句只读', async () => {
  const f = fixture({ applied: ['241_trigger.sql'] })
  const result = await checkMigrationConditions(f.conn, options)
  assert.deepEqual(result.pending, ['001_base.sql'])
  assert.equal(f.calls.some(sql => /@@GLOBAL|SHOW GRANTS/.test(sql)), false)
  assert.ok(f.calls.every(sql => /^(SELECT|SHOW)/.test(sql)))
})
test('仅注释提及CREATE TRIGGER不要求额外条件', async () => {
  const f = fixture()
  await checkMigrationConditions(f.conn, { files: ['note.sql'], read: () => '-- CREATE TRIGGER x\nSELECT 1' })
  assert.equal(f.calls.some(sql => /@@GLOBAL/.test(sql)), false)
})
for (const flags of [{ binlog: 0, trusted: 0 }, { binlog: 1, trusted: 1 }]) test('待执行触发器已有数据库条件则通过，不写参数', async () => {
  const f = fixture({ flags })
  await checkMigrationConditions(f.conn, options)
  assert.ok(f.calls.includes('SHOW GRANTS'))
})
test('待执行触发器trust=0只认实际迁移账户已有的全局SUPER/ALL', async () => {
  for (const grant of ['GRANT SUPER ON *.* TO account', 'GRANT ALL PRIVILEGES ON *.* TO account']) await checkMigrationConditions(fixture({ grants: [grant, 'GRANT ALL PRIVILEGES ON `app`.* TO account'] }).conn, options)
  for (const grant of ['GRANT ALL PRIVILEGES ON app.* TO account', 'GRANT SELECT ON app.super TO account']) await assert.rejects(checkMigrationConditions(fixture({ grants: [grant] }).conn, options), /迁移条件不足/)
})
test('查询失败、未知参数均拒绝且不改配置', async () => {
  await assert.rejects(checkMigrationConditions(fixture({ fail: true }).conn, options))
  await assert.rejects(checkMigrationConditions(fixture({ flags: { binlog: 'unknown', trusted: 0 } }).conn, options), /迁移条件未知/)
})

test('所有SQL已执行时trust=0无需参数或GRANT检查', async () => {
  const f = fixture({ applied: Object.keys(sources) })
  assert.deepEqual((await checkMigrationConditions(f.conn, options)).pending, [])
  assert.equal(f.calls.some(sql => /@@GLOBAL|SHOW GRANTS/.test(sql)), false)
})
test('动态字符串中的触发器或函数仍要求已有条件', async () => {
  for (const sql of ["SET @sql='CREATE TRIGGER t AFTER INSERT ON sample FOR EACH ROW SET @v=1'; PREPARE s FROM @sql", "SET @sql='CREATE FUNCTION f() RETURNS INT RETURN 1'"]) {
    await assert.rejects(checkMigrationConditions(fixture().conn, { files: ['dynamic.sql'], read: () => sql }), /迁移条件不足/)
  }
})
test('参数NULL/空串不冒充binlog关闭', async () => {
  for (const binlog of [null, '', undefined]) await assert.rejects(checkMigrationConditions(fixture({ flags: { binlog, trusted: 0 } }).conn, options), /迁移条件未知/)
})

test('binlogoff/trust1不代替数据库TRIGGER权限，SUPER也不代替基本DDL权限', async () => {
  for (const flags of [{ binlog: 0, trusted: 0 }, { binlog: 1, trusted: 1 }]) await assert.rejects(checkMigrationConditions(fixture({flags, grants: []}).conn, options), /迁移条件不足/)
  await assert.rejects(checkMigrationConditions(fixture({grants: ['GRANT SUPER ON *.* TO account']}).conn, options), /迁移条件不足/)
  await assert.rejects(checkMigrationConditions(fixture({flags: {binlog:0,trusted:0}, grants: ['GRANT TRIGGER ON `other`.* TO account']}).conn, options), /迁移条件不足/)
})
test('带空格DEFINER与ALTER FUNCTION必须取得对应数据库权限', async () => {
  for (const [sql, privilege] of [['CREATE FUNCTION f() RETURNS INT RETURN 1', 'CREATE ROUTINE'], ['ALTER FUNCTION f SQL SECURITY INVOKER', 'ALTER ROUTINE']]) {
    const opts={files:['routine.sql'],read:()=>sql}
    await assert.rejects(checkMigrationConditions(fixture({flags:{binlog:0,trusted:0},grants:[]}).conn,opts),/迁移条件不足/)
    await checkMigrationConditions(fixture({flags:{binlog:0,trusted:0},grants:[`GRANT ${privilege} ON \`app\`.* TO account`]}).conn,opts)
  }
})

test('显式DEFINER身份未知必须拒绝，不能只凭SUPER猜目标身份', async () => {
  await assert.rejects(checkMigrationConditions(fixture({grants:['GRANT ALL PRIVILEGES ON *.* TO account']}).conn,{files:['definer.sql'],read:()=>"CREATE DEFINER = 'root' @ 'localhost' FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1"}),/DEFINER/)
})
test('binlog1/trust0即使SUPER也必须有可证明函数声明', async () => {
  const f=()=>fixture({grants:['GRANT ALL PRIVILEGES ON *.* TO account']}).conn
  for (const declaration of ['', 'NOT DETERMINISTIC']) await assert.rejects(checkMigrationConditions(f(),{files:['function.sql'],read:()=>`CREATE FUNCTION f() RETURNS INT ${declaration} RETURN 1`}),/函数声明/)
  for (const declaration of ['DETERMINISTIC','NO SQL','READS SQL DATA']) await checkMigrationConditions(f(),{files:['function.sql'],read:()=>`CREATE FUNCTION f() RETURNS INT ${declaration} RETURN 1`})
})

test('MySQL可执行注释中的敏感DDL不能绕过预检', async () => {
  await assert.rejects(checkMigrationConditions(fixture({grants:[]}).conn,{files:['exec.sql'],read:()=> '/*!50003 CREATE*/ /*!50003 TRIGGER t AFTER INSERT ON sample FOR EACH ROW SET @v=1 */'}),/迁移条件不足/)
})

// 2026-12-06 v0.16.0：生产 MySQL 开启 binlog 且未放开 log_bin_trust_function_creators，
// 新增含 CREATE TRIGGER 的 317 迁移在 PR 阶段未拦住，合入后在生产预检失败并触发钉钉部署告警。
// 冻结历史已执行迁移白名单，禁止任何新迁移再引入 TRIGGER/FUNCTION，改由应用层同事务保证。
const LEGACY_SENSITIVE_MIGRATIONS = new Set([
  '238_party_ledger.sql',
  '239_party_ledger_receipt_identity.sql',
  '240_party_ledger_explicit_identity.sql',
  '241_normalize_party_ledger_trigger_bodies.sql',
  '301_batch_receipt_proof_revision.sql',
])

function assertNoNewSensitiveMigrations(files, read) {
  const forbidden = files.filter(filename => {
    if (LEGACY_SENSITIVE_MIGRATIONS.has(filename)) return false
    return findSensitiveMigrationDdl(read(filename)).definitions.length > 0
  })
  assert.deepEqual(
    forbidden,
    [],
    `禁止新增包含 CREATE/ALTER TRIGGER 或 FUNCTION 的迁移（生产 binlog 预检会阻断部署，请改用后端同事务实现）：${forbidden.join(', ')}`
  )
}

test('仓库新增迁移禁止引入 TRIGGER/FUNCTION（PR 阶段拦截，不拖到生产部署报错）', () => {
  const migrationsDir = path.resolve(__dirname, '../backend/src/database')
  const files = fs.readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort()
  assertNoNewSensitiveMigrations(files, filename => fs.readFileSync(path.join(migrationsDir, filename), 'utf8'))

  // 反向验证：任意新迁移夹带触发器/函数（含 MySQL 可执行注释或动态拼接）都必须失败
  for (const [filename, sql] of [
    ['320_bad_trigger.sql', 'CREATE TRIGGER trg_bad AFTER INSERT ON sale_orders FOR EACH ROW SET @x=1;'],
    ['321_bad_function.sql', 'CREATE FUNCTION fn_bad() RETURNS INT DETERMINISTIC RETURN 1;'],
    ['322_bad_exec_comment.sql', '/*!50003 CREATE TRIGGER trg_hidden AFTER INSERT ON sale_orders FOR EACH ROW SET @x=1 */'],
    ['323_bad_dynamic.sql', "SET @sql='CREATE TRIGGER trg_dyn AFTER INSERT ON sale_orders FOR EACH ROW SET @x=1';"],
  ]) {
    assert.throws(
      () => assertNoNewSensitiveMigrations([filename], () => sql),
      /禁止新增包含 CREATE\/ALTER TRIGGER 或 FUNCTION 的迁移/,
      `反向验证失败：${filename} 未被拦截`
    )
  }

  // 仅注释提及不应误杀
  assert.doesNotThrow(() =>
    assertNoNewSensitiveMigrations(['324_comment_only.sql'], () => '-- 原方案用 CREATE TRIGGER，现改为应用层同事务\nSELECT 1;')
  )
})

const remarkFile = '359_container_merge_remark_capacity.sql'
const original359 = fs.readFileSync(path.join(__dirname, '../backend/src/database', remarkFile), 'utf8')
const proof = 'e'.repeat(64)
function review359({ log = '', container = '', width = 200, marker, applied = ['016_create_inventory_containers.sql'], sql = original359, resume359, files = ['016_create_inventory_containers.sql', remarkFile, '360_next.sql'] } = {}) {
  const calls = []
  const query = async statement => {
    calls.push(statement)
    assert.match(statement, /^\s*SELECT /)
    if (statement.includes('AS hasAttempts')) return [[{ hasAttempts: 1 }]]
    if (statement.includes('FROM db_migration_attempts')) {
      assert.match(statement, /@@server_uuid.*DATABASE\(\).*id.*filename.*started_at/)
      return [marker ? [marker] : []]
    }
    if (statement.includes('AS remarkHex')) {
      assert.match(statement, /NOT EXISTS[\s\S]*information_schema.STATISTICS/)
      return [[{ tableName: 'inventory_containers', width, remarkHex: container },
        { tableName: 'inventory_logs', width: 500, remarkHex: log }]]
    }
    if (statement.includes('information_schema.tables')) return [[{ present: 1 }]]
    if (statement === 'SELECT filename FROM db_migrations') return [applied.map(filename => ({ filename }))]
    throw Error('意外查询')
  }
  return checkMigrationConditions({ query }, { files, read: name => name === remarkFile ? sql : 'SELECT 1', resume359 })
}

test('停写前只读识别 359 两种已知注释，拒绝异常长度、空白、未知注释及变动的兼容源文件', async () => {
  for (const log of ['', 'E5A487E6B3A8']) await review359({ log })
  for (const change of [{ log: '20' }, { log: 'E5A487E6B3A820' }, { log: '00' }, { container: '20' },
    { width: 199 }, { log: null }, { sql: original359 + ' SELECT 2;' }]) {
    await assert.rejects(review359(change), { code: 'MIGRATION_PREFLIGHT_FAILED' })
  }
})

test('停写前拒绝 359 未核实尝试、过期确认、跨库确认、缺前置或已有后继记录及部分改表', async () => {
  const marker = { id: 1, filename: remarkFile, attemptDigest: proof }
  const valid = { marker, resume359: proof }
  await review359(valid)
  for (const change of [{ marker }, { resume359: proof }, { ...valid, resume359: 'f'.repeat(64) },
    { ...valid, width: 3300 }, { ...valid, log: 'E5A487E6B3A8' }, { ...valid, applied: [] },
    { ...valid, applied: ['016_create_inventory_containers.sql', '360_next.sql'] },
    { ...valid, applied: ['016_create_inventory_containers.sql', remarkFile] },
    { ...valid, marker: { ...marker, filename: '360_next.sql' } }]) {
    await assert.rejects(review359(change), { code: 'MIGRATION_ATTEMPT_UNRECONCILED' })
  }
})

test('旧打印机 054 回执须有 102 清理记录，禁止未知额外回执', async () => {
  const valid = { marker: { id: 1, filename: remarkFile, attemptDigest: proof }, resume359: proof }
  const files = ['016_create_inventory_containers.sql', '102_drop_orphan_tspl_printer_columns.sql', remarkFile]
  const applied = files.slice(0, 2)
  const legacy = '054_printers_tspl_compat.sql'
  await review359({ ...valid, files, applied: [...applied, legacy] })
  await assert.rejects(review359({ ...valid, applied: [files[0], legacy] }), { code: 'MIGRATION_ATTEMPT_UNRECONCILED' })
  await assert.rejects(review359({ ...valid, files, applied: [...applied, '054_unknown.sql'] }), { code: 'MIGRATION_ATTEMPT_UNRECONCILED' })
})
