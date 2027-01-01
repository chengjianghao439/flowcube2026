'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { validateTestEnvironment } = require('./helpers/testEnvironment')

test('严格 schema 对账不把迁移创建的视图误判为意外物理表', () => {
  validateTestEnvironment()
  const script = path.resolve(__dirname, '../backend/scripts/schema-reconcile.js')
  const run = spawnSync(process.execPath, [script, '--strict'], { cwd: path.resolve(__dirname, '..'), env: process.env, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(`${run.stdout}\n${run.stderr}`, /意外表[^\n]*\n\s+- party_identity_names/)
})

test('货架软删允许同仓重建，同一时刻只允许一条活跃记录', async () => {
  const config = validateTestEnvironment()
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection(config)
  try {
    await conn.beginTransaction()
    const code = 'R-' + require('node:crypto').randomUUID().slice(0, 12)
    await conn.query('INSERT INTO warehouse_racks (warehouse_id,code) VALUES (1,?)', [code])
    await conn.query('UPDATE warehouse_racks SET deleted_at=NOW() WHERE warehouse_id=1 AND code=?', [code])
    await conn.query('INSERT INTO warehouse_racks (warehouse_id,code) VALUES (1,?)', [code])
    await assert.rejects(conn.query('INSERT INTO warehouse_racks (warehouse_id,code) VALUES (1,?)', [code]), { code: 'ER_DUP_ENTRY' })
  } finally { await conn.rollback(); await conn.end() }
})

test('货架迁移拒绝前缀和表达式索引，完整三列索引可重复执行', async () => {
  const config = validateTestEnvironment()
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection({ ...config, multipleStatements: true })
  const table = 'rack_shape_' + require('node:crypto').randomBytes(6).toString('hex')
  const sql = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/302_rack_active_code.sql'), 'utf8').replaceAll('warehouse_racks', table)
  try {
    await conn.query(`CREATE TABLE ${table} LIKE warehouse_racks`)
    for (const columns of ['warehouse_id,code(4),active_unique_guard', 'warehouse_id,code,active_unique_guard,(CHAR_LENGTH(code))']) {
      await conn.query(`ALTER TABLE ${table} DROP INDEX uk_rack_code, ADD UNIQUE KEY uk_rack_code (${columns})`)
      await assert.rejects(conn.query(sql), /__rack_302_unknown_index_shape__/)
    }
    await conn.query(`ALTER TABLE ${table} DROP INDEX uk_rack_code, ADD UNIQUE KEY uk_rack_code (warehouse_id,code,active_unique_guard)`)
    await conn.query(sql)
    await conn.query(sql)
  } finally {
    try { await conn.query(`DROP TABLE IF EXISTS ${table}`) } finally { await conn.end() }
  }
})

test('八张明细快照和改单商品名容得下主档允许的最大宽度', async () => {
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection(validateTestEnvironment())
  try {
    const tables = ['purchase_order_items','sale_order_items','transfer_order_items','inbound_task_items','purchase_return_items','sale_return_items','package_items','warehouse_task_items']
    const widths = { article_number: 100, spec: 200, color: 60 }
    const [rows] = await conn.query('SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col, CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name IN (?) AND column_name IN (?)', [tables, Object.keys(widths)])
    assert.equal(rows.length, 24)
    for (const row of rows) assert.ok(Number(row.width) >= widths[row.col], row.tbl + '.' + row.col)
    const [[row]] = await conn.query("SELECT CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='sale_order_adjustment_items' AND column_name='product_name'")
    assert.ok(row.width >= 150)
  } finally { await conn.end() }
})

test('收货、销售组件和拣货波次保留原列空值约束并容纳主档宽度', async () => {
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection(validateTestEnvironment())
  try {
    for (const [table, column, minimum, nullable] of [
      ['inbound_task_items', 'product_name', 150, 'NO'],
      ['sale_commercial_components', 'spec', 200, 'YES'],
      ['picking_wave_items', 'product_name', 150, 'NO'],
      ['picking_wave_routes', 'product_name', 150, 'NO'],
    ]) {
      const [[row]] = await conn.query(`SELECT character_maximum_length AS width, is_nullable AS nullable
        FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?`, [table, column])
      assert.ok(row.width >= minimum, `${table}.${column} 宽度 ${row.width} 小于 ${minimum}`)
      assert.equal(row.nullable, nullable)
    }
  } finally { await conn.end() }
})

test('管理员引导遇到不存在的目标必须报错', () => {
  validateTestEnvironment()
  const result = spawnSync(process.execPath, ['backend/scripts/bootstrap-admin.js'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: { ...process.env, ADMIN_USERNAME: require('node:crypto').randomUUID(), ADMIN_PASSWORD: require('node:crypto').randomUUID() } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /不存在|已删除/)
  assert.doesNotMatch(result.stdout, /已初始化/)
})

test('模板 219 盘点区分可解码字符串、缺失布局和正常模板，保留原始布局', async () => {
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection(validateTestEnvironment())
  const { inspectTemplates } = require('../backend/scripts/audit-template-elements')
  try {
    await conn.beginTransaction()
    const layouts = [{ elements: '[]' }, {}, { elements: [] }, { format: 'zpl' }, { elements: null }, { elements: '[]' }, { format: 'zpl', body: '^XA^XZ' }, { elements: '[截断' }]
    const types = [1, 2, 3, 4, 4, 5, 6, 3]
    const ids = []
    for (const [i, layout] of layouts.entries()) {
      const [row] = await conn.query('INSERT INTO print_templates (type,name,layout_json) VALUES (?,?,?)',
        [types[i], '219 盘点测试', JSON.stringify(layout)])
      ids.push(row.insertId)
    }
    const rows = (await inspectTemplates(conn)).filter(row => ids.includes(row.id))
    assert.deepEqual(rows.map(row => [row.id, row.state]), [
      [ids[0], 'encoded-array'], [ids[1], 'needs-original'], [ids[3], 'needs-original'], [ids[4], 'needs-original'], [ids[5], 'encoded-array'], [ids[7], 'needs-original'],
    ])
    const [original] = await conn.query('SELECT layout_json FROM print_templates WHERE id IN (?) ORDER BY id', [ids])
    assert.deepEqual(original.map(row => row.layout_json), layouts)
  } finally {
    await conn.rollback()
    await conn.end()
  }
})

test('快照迁移预检拒绝生成列，并在两种反斜杠模式下保留原值和列定义', async () => {
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection({ ...validateTestEnvironment(), multipleStatements: true })
  const suffix = require('node:crypto').randomBytes(5).toString('hex')
  const tables = ['sale_order_items', 'purchase_order_items', 'transfer_order_items',
    'inbound_task_items', 'purchase_return_items', 'sale_return_items', 'package_items',
    'warehouse_task_items', 'sale_order_adjustment_items', 'picking_wave_items',
    'picking_wave_routes', 'sale_commercial_components']
  const clone = table => table + '_' + suffix
  const migrations = ['303_snapshot_field_widths.sql', '304_complete_snapshot_field_widths.sql']
    .map(file => {
      const sql = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database', file), 'utf8')
      return tables.reduce((result, table) => result.replaceAll("'" + table + "'", "'" + clone(table) + "'"), sql)
    })
  const created = []
  const name = clone('inbound_task_items')
  const color = clone('sale_order_items')
  const spec = clone('sale_commercial_components')
  const wide = clone('picking_wave_routes')
  const value = "合成'默认\\值"
  const comment = "合成'注释\\尾"
  async function shape(table, column) {
    const [[row]] = await conn.execute(`SELECT character_maximum_length AS width, is_nullable AS nullable,
      column_default AS def, column_comment AS comment, character_set_name AS charset, collation_name AS collation
      FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?`, [table, column])
    return row
  }
  try {
    for (const table of tables) {
      await conn.query('CREATE TABLE ?? LIKE ??', [clone(table), table])
      created.push(clone(table))
    }
    for (const mode of ['STRICT_TRANS_TABLES', 'STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES']) {
      // mysql2 的文本参数转义使用普通模式。先准备等价的旧元数据，再切换迁移会话模式。
      await conn.query("SET SESSION sql_mode='STRICT_TRANS_TABLES'")
      await conn.query('ALTER TABLE ?? MODIFY product_name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT ? COMMENT ?', [name, value, comment])
      await conn.query('ALTER TABLE ?? MODIFY color VARCHAR(30) NULL DEFAULT NULL COMMENT ?', [color, comment])
      await conn.query('ALTER TABLE ?? MODIFY product_name VARCHAR(175) NOT NULL COMMENT ?', [wide, comment])
      await conn.query('ALTER TABLE ?? DROP COLUMN spec, ADD spec VARCHAR(200) GENERATED ALWAYS AS (product_name) VIRTUAL', [spec])
      const beforeName = await shape(name, 'product_name')
      const beforeColor = await shape(color, 'color')
      const beforeWide = await shape(wide, 'product_name')
      await conn.execute('SET SESSION sql_mode=?', [mode])
      await conn.query(migrations[0])
      await assert.rejects(conn.query(migrations[1]), /__snapshot_304_unknown_column_shape__/)
      assert.deepEqual(await shape(name, 'product_name'), beforeName)
      assert.deepEqual(await shape(color, 'color'), beforeColor)
      await conn.query('ALTER TABLE ?? DROP COLUMN spec, ADD spec VARCHAR(100) NULL DEFAULT NULL', [spec])
      for (let run = 0; run < 2; run++) {
        for (const migration of migrations) await conn.query(migration)
        assert.deepEqual(await shape(name, 'product_name'), { ...beforeName, width: 150 })
        assert.deepEqual(await shape(color, 'color'), { ...beforeColor, width: 60 })
        assert.deepEqual(await shape(wide, 'product_name'), beforeWide)
        assert.equal((await shape(spec, 'spec')).width, 200)
      }
    }
  } finally {
    try {
      for (const table of created) await conn.query('DROP TABLE ??', [table])
    } finally { await conn.end() }
  }
})

test('手工账款与其他出库的往来引用可保留历史有符号数和大编号', async () => {
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection({ ...validateTestEnvironment(), multipleStatements: true })
  const suffix = require('node:crypto').randomBytes(5).toString('hex')
  const tables = ['payment_records', 'stock_outbound_order_items']
  const names = tables.map(table => table + '_' + suffix)
  const created = []
  try {
    const [columns] = await conn.query(
      `SELECT TABLE_NAME t,COLUMN_NAME c,COLUMN_TYPE ty,IS_NULLABLE n,COLUMN_DEFAULT d,COLUMN_COMMENT note
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
          AND (TABLE_NAME,COLUMN_NAME) IN (('payment_records','party_id'),('stock_outbound_order_items','supplier_id'))
        ORDER BY TABLE_NAME`)
    assert.deepEqual(columns.map(r => [r.t, r.c, r.ty, r.n, r.d, r.note]), [
      [tables[0], 'party_id', 'bigint', 'YES', null, '往来单位 ID（供应商/客户）'],
      [tables[1], 'supplier_id', 'bigint', 'YES', null, ''],
    ])
    const sql = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/360_party_link_capacity.sql'), 'utf8')
    const fixture = sql.replace(/\bpayment_records\b/g, names[0]).replace(/\bstock_outbound_order_items\b/g, names[1])
    assert.doesNotMatch(fixture, /\b(payment_records|stock_outbound_order_items)\b/)
    await conn.query("CREATE TABLE ?? (id INT PRIMARY KEY, type INT, party_id INT NULL COMMENT '往来单位 ID（供应商/客户）', KEY idx_payment_records_party(type,party_id)) ENGINE=InnoDB", [names[0]])
    created.push(names[0])
    await conn.query("CREATE TABLE ?? (id INT PRIMARY KEY, supplier_id INT NULL COMMENT '自定义') ENGINE=InnoDB", [names[1]])
    created.push(names[1])
    const [pay, draft] = names
    await conn.query('INSERT INTO ?? VALUES (1,1,NULL),(2,1,-2147483648),(3,2,2147483647)', [pay])
    await conn.query('INSERT INTO ?? VALUES (1,NULL),(2,-2147483648),(3,2147483647)', [draft])
    const shape = async () => {
      const [rows] = await conn.query(
        "SELECT COLUMN_TYPE ty FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) AND COLUMN_NAME IN ('party_id','supplier_id') ORDER BY TABLE_NAME", [names])
      return rows.map(r => r.ty)
    }
    await assert.rejects(conn.query(fixture), /__flowcube_check_party_link_columns_before_widening__/)
    assert.deepEqual(await shape(), ['int', 'int'])
    await conn.query('ALTER TABLE ?? MODIFY supplier_id INT NULL DEFAULT NULL', [draft])
    await conn.query(fixture)
    await conn.query('INSERT INTO ?? VALUES (4,1,2147483648)', [pay])
    await conn.query('INSERT INTO ?? VALUES (4,2147483648)', [draft])
    await conn.query(fixture)
    assert.deepEqual(await shape(), ['bigint', 'bigint'])
    for (const [table, column] of [[pay, 'party_id'], [draft, 'supplier_id']]) {
      const [values] = await conn.query('SELECT ?? AS v FROM ?? ORDER BY id', [column, table])
      assert.deepEqual(values.map(row => row.v), [null, -2147483648, 2147483647, 2147483648])
    }
  } finally {
    try {
      for (const table of created) await conn.query('DROP TABLE ??', [table])
    } finally { await conn.end() }
  }
})

test('分仓价格来源只新增可空 JSON，不回填旧行，遇到同名异义字段应停止', async () => {
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection({ ...validateTestEnvironment(), multipleStatements: true })
  const name = 'sale_order_items_' + require('node:crypto').randomBytes(5).toString('hex')
  let created = false
  try {
    const note = '分仓前非直接报价的原录入依据，仅供历史价排除'
    const shape = async table => {
      const [rows] = await conn.query(
        `SELECT DATA_TYPE ty,IS_NULLABLE n,COLUMN_DEFAULT d,COLUMN_COMMENT note,EXTRA e
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='split_price_origin'`,
        [table])
      return rows
    }
    const expected = [{ ty: 'json', n: 'YES', d: null, note, e: '' }]
    assert.deepEqual(await shape('sale_order_items'), expected)
    const migration = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/361_sale_item_split_price_origin.sql'), 'utf8')
    const fixture = migration.replace(/\bsale_order_items\b/g, name)
    assert.doesNotMatch(fixture, /\bsale_order_items\b/)
    await conn.query('CREATE TABLE ?? (id INT PRIMARY KEY, amount DECIMAL(10,2)) ENGINE=InnoDB', [name])
    created = true
    await conn.query('INSERT INTO ?? VALUES (1, 12.34)', [name])
    await conn.query(fixture)
    assert.deepEqual(await shape(name), expected)
    await conn.query(`INSERT INTO ?? VALUES (2, 15.00, JSON_OBJECT('sourceItemId', 1))`, [name])
    await conn.query(fixture)
    const [rows] = await conn.query(`SELECT id, amount, split_price_origin->>'$.sourceItemId' sourceId FROM ?? ORDER BY id`, [name])
    assert.deepEqual(rows.map(r => [r.id, Number(r.amount), r.sourceId]), [[1, 12.34, null], [2, 15, '1']])
    await conn.query("ALTER TABLE ?? MODIFY split_price_origin JSON NULL COMMENT '自定义用途'", [name])
    await assert.rejects(conn.query(fixture), /__flowcube_check_sale_split_price_origin__/)
    assert.equal((await shape(name))[0].note, '自定义用途')
  } finally {
    try {
      if (created) await conn.query('DROP TABLE ??', [name])
    } finally { await conn.end() }
  }
})

test('共用请求回执容纳 128 字符并保留完整键、动作和人员唯一索引', async () => {
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection(validateTestEnvironment())
  try {
    const [[col]] = await conn.query(
      `SELECT CHARACTER_MAXIMUM_LENGTH n, COLLATION_NAME collationName, IS_NULLABLE nullable
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
          AND TABLE_NAME='operation_requests' AND COLUMN_NAME='request_key'`)
    assert.ok(Number(col.n) >= 128)
    assert.equal(col.collationName, 'utf8mb4_unicode_ci')
    assert.equal(col.nullable, 'NO')
    const [idx] = await conn.query(
      `SELECT COLUMN_NAME c, SUB_PART prefix, NON_UNIQUE nu, IS_VISIBLE visible
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
          AND TABLE_NAME='operation_requests' AND INDEX_NAME='uk_operation_requests_key' ORDER BY SEQ_IN_INDEX`)
    assert.deepEqual(idx.map(row => [row.c, row.prefix, Number(row.nu), row.visible]),
      ['request_key', 'action', 'user_id'].map(c => [c, null, 0, 'YES']))
  } finally { await conn.end() }
})

test('期初与其他出库四处仓库和商品引用一起预检，原值、注释和批次商品唯一性保留', async () => {
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection({ ...validateTestEnvironment(), multipleStatements: true })
  const suffix = require('node:crypto').randomBytes(5).toString('hex')
  const tables = ['stock_init_batches', 'stock_init_items', 'stock_outbound_orders', 'stock_outbound_order_items']
  const names = tables.map(table => table + '_' + suffix)
  const columns = ['warehouse_id', 'product_id', 'warehouse_id', 'product_id']
  const notes = ['所属仓库 ID', '', '出库仓库 ID', '']
  const created = []
  const shape = async (list, type) => {
    const [rows] = await conn.query(
      `SELECT TABLE_NAME t, COLUMN_NAME c, COLUMN_TYPE ty, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT note
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
          AND TABLE_NAME IN (?) AND COLUMN_NAME IN ('product_id','warehouse_id') ORDER BY FIELD(TABLE_NAME, ?)`, [list, list])
    assert.deepEqual(rows.map(r => [r.t, r.c, r.ty, r.n, r.d, r.note]),
      list.map((name, i) => [name, columns[i], type, 'NO', null, notes[i]]))
    const [idx] = await conn.query(
      `SELECT COLUMN_NAME c, NON_UNIQUE nu, SUB_PART prefix, IS_VISIBLE visible
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
          AND INDEX_NAME='uk_sii_batch_product' ORDER BY SEQ_IN_INDEX`, [list[1]])
    assert.deepEqual(idx.map(r => [r.c, Number(r.nu), r.prefix, r.visible]),
      [['batch_id', 0, null, 'YES'], ['product_id', 0, null, 'YES']])
  }
  try {
    await shape(tables, 'bigint')
    const migration = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/363_stock_reference_id_capacity.sql'), 'utf8')
    const fixture = migration.replace(/\b(stock_init_batches|stock_init_items|stock_outbound_orders|stock_outbound_order_items)\b/g, t => names[tables.indexOf(t)])
    assert.doesNotMatch(fixture, /\b(stock_init_batches|stock_init_items|stock_outbound_orders|stock_outbound_order_items)\b/)
    for (const [i, table] of names.entries()) {
      const unique = i === 1 ? ', UNIQUE KEY uk_sii_batch_product (batch_id,product_id)' : ''
      await conn.query(`CREATE TABLE ?? (batch_id INT NOT NULL, ?? INT NOT NULL COMMENT ?${unique}) ENGINE=InnoDB`,
        [table, columns[i], notes[i]])
      created.push(table)
      await conn.query('INSERT INTO ?? VALUES (1,-2147483648),(1,2147483647)', [table])
    }
    await conn.query("ALTER TABLE ?? MODIFY product_id INT NOT NULL COMMENT '其他用途'", [names[3]])
    await assert.rejects(conn.query(fixture), /__flowcube_check_stock_link_columns_before_widening__/)
    await conn.query('ALTER TABLE ?? MODIFY product_id INT NOT NULL', [names[3]])
    await shape(names, 'int')
    await conn.query(fixture)
    for (const table of names) await conn.query('INSERT INTO ?? VALUES (1,2147483648)', [table])
    await conn.query(fixture)
    await shape(names, 'bigint')
    await assert.rejects(conn.query('INSERT INTO ?? VALUES (1,2147483648)', [names[1]]), { code: 'ER_DUP_ENTRY' })
    for (const [i, table] of names.entries()) {
      const [rows] = await conn.query('SELECT ?? AS v FROM ?? ORDER BY v', [columns[i], table])
      assert.deepEqual(rows.map(row => row.v), [-2147483648, 2147483647, 2147483648])
    }
  } finally {
    try {
      for (const table of created) await conn.query('DROP TABLE ??', [table])
    } finally { await conn.end() }
  }
})

test('364 只删除完全重复的时间索引，重跑不变，异常结构原样保留', async () => {
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection({
    ...validateTestEnvironment(), multipleStatements: true,
  })
  const table = 'event_time_' + require('node:crypto').randomBytes(6).toString('hex')
  const sql = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/364_warehouse_event_created_index.sql'), 'utf8')
  const fixture = sql.replaceAll('warehouse_task_events', table)
  const indexes = async tbl => {
    const [rows] = await conn.query(
      'SELECT INDEX_NAME idx, COLUMN_NAME col, NON_UNIQUE nu, IS_VISIBLE vis, COLLATION dir FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME IN (?,?) ORDER BY INDEX_NAME, SEQ_IN_INDEX',
      [tbl, 'idx_created_at', 'idx_wt_events_created_at'])
    return rows.map(row => [row.idx, row.col, Number(row.nu), row.vis, row.dir])
  }
  const wanted = [['idx_created_at', 'created_at', 1, 'YES', 'A']]
  let created = false
  try {
    assert.deepEqual(await indexes('warehouse_task_events'), wanted)
    await conn.query('CREATE TABLE ?? (id INT PRIMARY KEY, created_at DATETIME NOT NULL, INDEX idx_created_at(created_at)) ENGINE=InnoDB', [table])
    created = true
    await conn.query("INSERT INTO ?? VALUES (1,'2026-01-01'),(2,'2026-01-01')", [table])
    for (const definition of ['(created_at,id)', '(created_at DESC)', '(id)', "(created_at) COMMENT 'local'", '(created_at) INVISIBLE']) {
      await conn.query('ALTER TABLE ?? ADD INDEX idx_wt_events_created_at ' + definition, [table])
      const original = await indexes(table)
      await assert.rejects(conn.query(fixture), /__warehouse_event_time_index_shape_364__/)
      assert.deepEqual(await indexes(table), original)
      await conn.query('ALTER TABLE ?? DROP INDEX idx_wt_events_created_at', [table])
    }
    await conn.query('ALTER TABLE ?? DROP INDEX idx_created_at, ADD INDEX idx_wt_events_created_at(created_at)', [table])
    await assert.rejects(conn.query(fixture), /__warehouse_event_time_index_shape_364__/)
    await conn.query('ALTER TABLE ?? ADD INDEX idx_created_at(created_at)', [table])
    await conn.query(fixture)
    await conn.query(fixture)
    assert.deepEqual(await indexes(table), wanted)
    const [rows] = await conn.query('SELECT id FROM ?? FORCE INDEX(idx_created_at) ORDER BY created_at,id', [table])
    assert.deepEqual(rows.map(row => row.id), [1, 2])
  } finally {
    try { if (created) await conn.query('DROP TABLE ??', [table]) } finally { await conn.end() }
  }
})

test('365 在操作前拒绝异形和异名重复索引，允许缺一项补一项和整套重跑', async () => {
  const conn = await require('../backend/node_modules/mysql2/promise').createConnection({
    ...validateTestEnvironment(), multipleStatements: true,
  })
  const suffix = require('node:crypto').randomBytes(5).toString('hex')
  const targets = [
    ['logistics_tracking_events', 'idx_lte_created_at', 'created_at'],
    ['refresh_token_sessions', 'idx_refresh_sessions_revoked', 'revoked_at'],
    ['auth_session_families', 'idx_auth_family_retention', 'revoked_at,created_at'],
  ]
  let fixture = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database/365_retention_time_indexes.sql'), 'utf8')
  const tables = []
  const indexes = async table => {
    const [rows] = await conn.query(
      `SELECT INDEX_NAME idx, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) cols FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME <> 'PRIMARY' GROUP BY INDEX_NAME`, [table])
    return rows.map(item => [item.idx, item.cols])
  }
  try {
    for (const [name, index, columns] of targets) {
      assert.ok((await indexes(name)).some(([idx, cols]) => idx === index && cols === columns))
      const table = name + '_' + suffix
      fixture = fixture.replaceAll(name, table)
      await conn.query('CREATE TABLE ?? (id INT PRIMARY KEY, revoked_at DATETIME, created_at DATETIME NOT NULL) ENGINE=InnoDB', [table])
      tables.push(table)
      await conn.query('INSERT INTO ?? VALUES (1, NULL, NOW())', [table])
    }
    for (const [name, columns] of [
      ['idx_auth_family_retention', '(created_at, revoked_at)'],
      ['idx_auth_family_retention', '(revoked_at, created_at) INVISIBLE'],
      ['other_name', '(revoked_at, created_at)'],
    ]) {
      await conn.query('ALTER TABLE ?? ADD INDEX ?? ' + columns, [tables[2], name])
      await assert.rejects(conn.query(fixture), /__retention_index_shape_365__/)
      assert.deepEqual(await indexes(tables[0]), [])
      assert.deepEqual(await indexes(tables[1]), [])
      assert.equal((await indexes(tables[2]))[0][0], name)
      await conn.query('ALTER TABLE ?? DROP INDEX ??', [tables[2], name])
    }
    await conn.query(fixture)
    await conn.query('ALTER TABLE ?? DROP INDEX idx_refresh_sessions_revoked', [tables[1]])
    await conn.query(fixture)
    await conn.query(fixture)
    for (const [i, table] of tables.entries()) {
      assert.deepEqual(await indexes(table), [targets[i].slice(1)])
      const [rows] = await conn.query('SELECT id FROM ??', [table])
      assert.deepEqual(rows.map(row => row.id), [1])
    }
  } finally {
    try { if (tables.length) await conn.query('DROP TABLE ??', [tables]) } finally { await conn.end() }
  }
})

test('367 先完整核对两张表，再补有效预占和在途绑定索引，重复执行不动历史记录', async () => {
  const config = validateTestEnvironment()
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection(config)
  const suffix = '_' + require('node:crypto').randomBytes(5).toString('hex')
  const tables = []
  const names = ['stock_reservations', 'sale_order_expected_bindings']
  const keys = ['idx_sr_wh_active_ref', 'idx_seb_wh_live_sale']
  const columns = ['product_id,warehouse_id,status,ref_type,ref_id', 'product_id,warehouse_id,released_at,sale_order_id']
  const shape = async (table, index) => {
    const [rows] = await conn.query(
      `SELECT COLUMN_NAME col, INDEX_TYPE kind, NON_UNIQUE nonUnique, IS_VISIBLE visible, COLLATION dir, SUB_PART prefixLength
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX`,
      [table, index])
    assert.ok(rows.every(r => r.kind === 'BTREE' && r.nonUnique === 1 && r.visible === 'YES' && r.dir === 'A' && r.prefixLength == null))
    return rows.map(r => r.col).join(',')
  }
  let holder
  try {
    for (const [i, name] of names.entries()) {
      assert.equal(await shape(name, keys[i]), columns[i])
      const table = name + suffix
      await conn.query('CREATE TABLE ?? LIKE ??', [table, name])
      tables.push(table)
      await conn.query('ALTER TABLE ?? DROP INDEX ??', [table, keys[i]])
    }
    const [ledger, bindings] = tables
    await conn.query(`INSERT INTO ?? (id,product_id,warehouse_id,qty,ref_type,ref_id,ref_no,status)
      VALUES (1,9,6,2.35,'sale_order',1,'S1',2),(2,9,6,1.27,'sale_order',2,'S2',1)`, [ledger])
    await conn.query(`INSERT INTO ?? (id,sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty,released_at)
      VALUES (1,1,1,5,5,9,6,2.35,'2026-01-01'),(2,2,2,5,5,9,6,0.25,NULL)`, [bindings])
    const snapshot = () => Promise.all(tables.map(async table => (await conn.query('SELECT * FROM ?? ORDER BY id', [table]))[0]))
    const before = await snapshot()
    const file = '367_reservation_active_indexes.sql'
    const { executeMigrationStatements } = require('../backend/src/database/migrate')
    let script = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database', file), 'utf8')
    for (const [i, name] of names.entries()) script = script.replaceAll(name, tables[i])
    const apply = () => executeMigrationStatements(conn, script, file)
    for (const [index, ddl] of [
      [keys[1], '(warehouse_id,product_id,released_at,sale_order_id)'],
      [keys[1], '(product_id,warehouse_id,released_at,sale_order_id) INVISIBLE'],
      ['already_indexed', '(product_id,warehouse_id,released_at,sale_order_id)'],
    ]) {
      await conn.query('ALTER TABLE ?? ADD INDEX ?? ' + ddl, [bindings, index])
      await assert.rejects(apply(), /__reservation_index_shape_367__/)
      assert.equal(await shape(ledger, keys[0]), '', '第二表异常时首表不得改写')
      await conn.query('ALTER TABLE ?? DROP INDEX ??', [bindings, index])
    }
    await conn.query('ALTER TABLE ?? MODIFY released_at DATETIME(3) NULL', [bindings])
    await assert.rejects(apply(), /__reservation_index_shape_367__/)
    assert.equal(await shape(ledger, keys[0]), '')
    await conn.query('ALTER TABLE ?? MODIFY released_at DATETIME NULL', [bindings])
    await apply()
    await conn.query('ALTER TABLE ?? DROP INDEX ??', [bindings, keys[1]])
    await apply()
    await apply()
    assert.deepEqual(await snapshot(), before)
    holder = await mysql.createConnection(config)
    for (const [i, table] of tables.entries()) {
      assert.equal(await shape(table, keys[i]), columns[i])
      const sql = i === 0
        ? 'SELECT ref_type,ref_id,SUM(qty) qty FROM ?? FORCE INDEX (??) WHERE product_id=9 AND warehouse_id=6 AND status=1 GROUP BY ref_type,ref_id FOR UPDATE NOWAIT'
        : 'SELECT sale_order_id,SUM(qty) qty FROM ?? FORCE INDEX (??) WHERE product_id=9 AND warehouse_id=6 AND released_at IS NULL GROUP BY sale_order_id FOR UPDATE NOWAIT'
      for (const id of [1, 2]) {
        await holder.beginTransaction()
        try {
          await holder.query('SELECT id FROM ?? WHERE id=? FOR UPDATE', [table, id])
          const read = conn.query(sql, [table, keys[i]])
          if (id === 2) await assert.rejects(read, { code: 'ER_LOCK_NOWAIT' })
          else assert.deepEqual((await read)[0].map(r => +r.qty), [i === 0 ? 1.27 : 0.25])
        } finally { await holder.rollback() }
      }
    }
  } finally {
    try {
      await holder?.end()
      if (tables.length) await conn.query('DROP TABLE ??', [tables])
    } finally { await conn.end() }
  }
})

test('368 给期初批次补审批轮次，错列即停，原状态和已有轮次重跑不变', async () => {
  const config = validateTestEnvironment()
  const mysql = require('../backend/node_modules/mysql2/promise')
  const conn = await mysql.createConnection(config)
  const name = 'stock_init_batches_' + require('node:crypto').randomBytes(5).toString('hex')
  const file = '368_stock_init_approval_round.sql'
  const query = 'SELECT COLUMN_TYPE kind, IS_NULLABLE nullable, COLUMN_DEFAULT initial, EXTRA extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=\'approval_round\''
  const expected = [{ kind: 'int unsigned', nullable: 'NO', initial: '0', extra: '' }]
  const rows = async () => (await conn.query('SELECT id, status, approval_round FROM ?? ORDER BY id', [name]))[0]
  try {
    assert.deepEqual((await conn.query(query, ['stock_init_batches']))[0], expected)
    const { executeMigrationStatements } = require('../backend/src/database/migrate')
    const sql = require('node:fs').readFileSync(path.resolve(__dirname, '../backend/src/database', file), 'utf8')
    const apply = () => executeMigrationStatements(conn, sql.replaceAll('stock_init_batches', name), file)
    await assert.rejects(apply(), /__stock_init_approval_round_368__/)
    await conn.query('CREATE TABLE ?? LIKE stock_init_batches', [name])
    await conn.query('INSERT INTO ?? (id,batch_no,warehouse_id,status,approval_round) VALUES (1,?,1,5,7)', [name, 'S368'])
    for (const type of ['INT NOT NULL DEFAULT 0', 'INT UNSIGNED NULL DEFAULT 0', 'INT UNSIGNED NOT NULL DEFAULT 1']) {
      await conn.query('ALTER TABLE ?? MODIFY approval_round ' + type, [name])
      await assert.rejects(apply(), /__stock_init_approval_round_368__/)
      assert.deepEqual(await rows(), [{ id: 1, status: 5, approval_round: 7 }])
    }
    await conn.query('ALTER TABLE ?? DROP COLUMN approval_round', [name])
    await apply()
    assert.deepEqual((await conn.query(query, [name]))[0], expected)
    assert.deepEqual(await rows(), [{ id: 1, status: 5, approval_round: 0 }])
    await conn.query('UPDATE ?? SET approval_round=8 WHERE id=1', [name])
    await apply()
    assert.deepEqual(await rows(), [{ id: 1, status: 5, approval_round: 8 }])
  } finally {
    try { await conn.query('DROP TABLE IF EXISTS ??', [name]) } finally { await conn.end() }
  }
})
