'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { configureTestEnvironment, validateTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const mysql = require('../backend/node_modules/mysql2/promise')
const creditPrecision = require('./helpers/credit-precision')
const { runMigrations, executeMigrationStatements } = require('../backend/src/database/migrate')
const approved = require('./fixtures/qa-roles-approved-20261021.json').roles
const root = path.resolve(__dirname, '..')
const bootstrapSql = fs.readFileSync(path.join(root, 'backend/src/database/bootstrap/new-install-role-defaults.sql'), 'utf8')
const exec = promisify(execFile)
const json = value => typeof value === 'string' ? JSON.parse(value) : value
const { builtinLayout } = require('../backend/src/modules/print-templates/builtin-layouts')
// 旧编号 4 不再提供在线版式。用 354 的出厂快照核对升级链，避免把旧模板带回新建入口。
const taskSnapshot = JSON.parse(fs.readFileSync(path.join(root, 'backend/src/database/354_print_unified_a4_documents.sql'), 'utf8')
  .match(/SET layout_json = CAST\('([^']+)' AS JSON\), updated_at = updated_at\s+WHERE type = 4 /)[1])
const retireTaskTemplate = '355_retire_warehouse_task_print_template.sql'

// Only the database boundary is supplied. Parse/validation/formatting are the
// actual service implementation, on this test's freshly bootstrapped schema.
function printModule(relative, conn) {
  const filename = path.join(root, 'backend/src', relative)
  const localRequire = createRequire(filename)
  const module_ = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: module_, process, Buffer,
    require: id => id === '../../config/db' ? { pool: conn } : localRequire(id),
  }, { filename })
  return module_.exports
}

// These schemas are created by this process, never reused, and dropped by exact
// generated name in finally. The caller must supply an isolated test instance.
async function schema(fn) {
  const cfg = validateTestEnvironment()
  const name = `flowcube_qanew_${process.pid}_${randomBytes(5).toString('hex')}_test`
  const admin = await mysql.createConnection(cfg)
  let created = false, conn
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci', [name])
    created = true
    conn = await mysql.createConnection({ ...cfg, database: name })
    await fn({ conn, name })
  } finally {
    if (conn) { await conn.rollback(); await conn.end() }
    try { if (created) await admin.query('DROP DATABASE ??', [name]) } finally { await admin.end() }
  }
}
function cli(name) {
  return exec(process.execPath, [path.join(root, 'backend/scripts/bootstrap-new-database.js')], {
    cwd: root, env: { ...process.env, DB_NAME: name }, maxBuffer: 8 * 1024 * 1024,
  })
}
async function projection(conn) {
  const [roles] = await conn.query('SELECT id,code,name,remark,is_system FROM sys_roles ORDER BY id')
  const [permissions] = await conn.query('SELECT role_id,permission FROM sys_role_permissions ORDER BY role_id,BINARY permission')
  return { roles, permissions }
}

test('真实新库CLI走001—295及新SQL后正常执行严格296，核对既有角色及新增复核员；重跑不改库', async () => schema(async ({ conn, name }) => {
  const result = await cli(name)
  assert.match(result.stdout, /新库初始化完成/)
  await creditPrecision.assertShape(conn, 4)
  const templates = printModule('modules/print-templates/print-templates.service.js', conn)
  const list = await templates.findAll()
  assert.equal(list.some(item => item.type === 4), false)
  assert.equal((await conn.query('SELECT id FROM print_templates WHERE type=4'))[0].length, 0)
  for (const type of [1, 2, 3, 5, 6, 7, 8, 9, 10, 11]) {
    const defaults = list.filter(item => item.type === type && item.isDefault)
    assert.equal(defaults.length, 1, `模板 ${type} 默认值唯一`)
    assert.deepEqual(json(defaults[0].layout), builtinLayout(type), `模板 ${type} 与画布和打印端一致`)
  }
  const sale = list.find(t => t.name === '默认销售订单模板' && t.type === 1)
  assert.ok(sale?.isDefault, 'fresh installation must expose the default sale document through the real template list')
  assert.ok(Array.isArray(sale.layout.elements))
  assert.deepEqual(await templates.findById(sale.id), sale)
  const productLabel = list.find(t => t.type === 8 && t.isDefault)
  assert.ok(Array.isArray(productLabel?.layout.elements))
  assert.equal(productLabel.layout.elements.find(e => e.fieldKey === 'spec').label, '型号')
  const labels = printModule('modules/print-jobs/labelZplTemplate.js', conn)
  const zpl = await labels.getLabelZplFromDefaultTemplate(8, { product_code: 'QA-SEED-8', product_name: '新库模板测试', spec: '测试型号' })
  assert.match(zpl, /^\^XA[\s\S]*\^GFA[\s\S]*\^XZ$/)
  const state = await projection(conn)
  const reviewer = state.roles.find(r => r.code === 'preset_warehouse_reviewer')
  assert.ok(reviewer)
  const roles = approved.map(({ id, code, name, remark, is_system }) => ({
    id, code, name, is_system, remark: code === 'preset_warehouse_operator' ? '系统预置岗位：收货、上架、拣货与分拣' : remark,
  }))
  roles.push({ id: Number(reviewer.id), code: 'preset_warehouse_reviewer', name: '复核员', is_system: 1,
    remark: '负责出库复核与装箱，可查看同仓任务，不可拣货' })
  assert.deepEqual(state.roles.map(r => ({ ...r, id: Number(r.id), is_system: Number(r.is_system) })), roles)
  // 296 之后的 307_seed_assistant_use_permission.sql 按既有业务权限向非 smoke_limited 角色幂等追加 assistant.use / knowledge.view；
  // 316_seed_inbound_void_receipt_permission.sql 向持有 inbound.order.cancel 的角色平滑补授 inbound.order.void_receipt；
  // 320_seed_hr_payroll_permissions.sql 向非 smoke_limited 的既有财务/会计角色平滑补授 hr.payroll.view / hr.payroll.manage。
  const reviewOnly = ['warehouse.task.check', 'warehouse.task.check_done', 'warehouse.task.pack', 'warehouse.task.pack_done']
  const expectedPerms = approved.flatMap(r => {
    const perms = new Set(r.after)
    if (r.code !== 'smoke_limited') {
      if (perms.has('dashboard.view') || perms.has('report.view')) perms.add('assistant.use')
      if (perms.has('product.view') || perms.has('sale.order.view') || perms.has('purchase.order.view') || perms.has('inventory.view')) perms.add('knowledge.view')
      if (perms.has('accounting.ledger.view')) perms.add('hr.payroll.view')
      if (perms.has('accounting.voucher.manage')) perms.add('hr.payroll.manage')
    }
    if (perms.has('inbound.order.cancel')) perms.add('inbound.order.void_receipt')
    // 338、339 拆分现场执行与审批，342 再拆分出库复核和装箱。
    if (r.code === 'sales') perms.delete('return.order.execute')
    if (r.code !== 'preset_warehouse_operator') {
      if (perms.has('stockcheck.submit')) perms.add('stockcheck.approve')
      if (perms.has('import.stock.execute')) perms.add('stock.init.approve')
    }
    if (['warehouse', 'warehouse_manager', 'preset_warehouse_operator'].includes(r.code)) {
      for (const code of [
        'pda.warehouse.execute', 'sorting.bin.view', 'inbound.print.reprint', 'return.order.view',
        'return.order.execute', 'stock.outbound.execute', 'inventory.disposal.view', 'inventory.disposal.execute',
        'stockcheck.view', 'stockcheck.update', 'stockcheck.submit', 'inbound.order.void_execute', 'stock.init.execute',
        'inventory.container.move', 'inventory.container.split', 'transfer.order.view', 'transfer.order.execute',
        'warehouse.task.ship', 'warehouse.task.adjust', 'warehouse.task.adjust.view',
        'warehouse.task.cancel_return', 'warehouse.task.cancel_return.view',
      ]) perms.add(code)
    }
    if (r.id !== 1) for (const code of reviewOnly) perms.delete(code)
    return [...perms].map(p => `${r.id}:${p}`)
  })
  for (const code of [...reviewOnly, 'pda.warehouse.execute', 'warehouse.task.view', 'sorting.bin.view',
    'scan.log.view', 'scan.log.create', 'print.job.reprint']) {
    expectedPerms.push(`${reviewer.id}:${code}`)
  }
  expectedPerms.sort()
  assert.deepEqual(state.permissions.map(r => `${Number(r.role_id)}:${r.permission}`).sort(), expectedPerms)
  const split = '342_warehouse_reviewer.sql'
  await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', split), 'utf8'), split)
  assert.deepEqual(await projection(conn), state, '重跑岗位隔离迁移不得重复建岗或改变权限')
  const [done] = await conn.query('SELECT filename FROM db_migrations ORDER BY filename')
  const expectedFiles = fs.readdirSync(path.join(root, 'backend/src/database')).filter(f => f.endsWith('.sql')).sort()
  assert.deepEqual(done.map(r => r.filename), expectedFiles)
  const [[counts]] = await conn.query("SELECT COUNT(*) n FROM sys_role_default_revisions WHERE revision_key='qa_roles_20261021_v2'")
  assert.equal(Number(counts.n), 13)
  await assert.rejects(cli(name), error => /db_migrations/.test(error.stderr) && /新建空库/.test(error.stderr))
  assert.deepEqual(await projection(conn), state)
  await runMigrations({ connection: conn })
  assert.deepEqual(await projection(conn), state, 'ordinary upgrade replay cannot reset customized/new role state')
}))

test('从342升级时仅撤销未封和作废箱的旧标签，保留已领取、已打印、真实失败和面单，重跑不变', async () => schema(async ({ conn }) => {
  await runMigrations({ through: '295_role_duties_approval.sql', connection: conn })
  await executeMigrationStatements(conn, bootstrapSql, 'bootstrap/new-install-role-defaults.sql')
  await runMigrations({ through: '342_warehouse_reviewer.sql', connection: conn })
  const [boxes] = await conn.query('INSERT INTO packages (barcode,warehouse_task_id,status) VALUES ?', [
    [['L000071', 71, 1], ['L000072', 71, 2], ['L000073', 71, 3]],
  ])
  const [ids] = await conn.query('SELECT id, status FROM packages WHERE id>=? ORDER BY status', [boxes.insertId])
  assert.equal(ids.length, 3)
  const old = '2026-11-07 10:00:00'
  const jobs = ids.flatMap(box => [0, 1, 2, 3, 4].map(status => [
    'package', box.id, status === 4 ? null : 'package_label', '历史箱贴', 'fixture', status,
    status === 1 ? randomBytes(16).toString('hex') : null, status === 2 ? old : null, old,
  ]))
  jobs.push(['package', ids[0].id, 'waybill', '物流面单', 'fixture', 0, null, null, old])
  jobs.push(['container', ids[2].id, 'inventory_label', '库存标签', 'fixture', 4, null, null, old])
  await conn.query(`INSERT INTO print_jobs
    (ref_type,ref_id,job_type,title,content,status,ack_token,acknowledged_at,updated_at) VALUES ?`, [jobs])
  const select = 'SELECT id,ref_id,ref_type,job_type,status,SHA2(ack_token,256) AS ackHash,acknowledged_at,updated_at'
  const [before] = await conn.query(`${select} FROM print_jobs ORDER BY id`)
  assert.equal(before.length, jobs.length)
  await runMigrations({ connection: conn })
  const read = async () => (await conn.query(`${select},package_label_invalidated_at FROM print_jobs ORDER BY id`))[0]
  const after = await read()
  assert.equal(after.length, before.length)
  before.forEach((job, i) => {
    const stale = job.ref_type === 'package' && job.job_type !== 'waybill' && job.ref_id !== ids[1].id
    const { package_label_invalidated_at: invalidatedAt, ...actual } = after[i]
    assert.equal(invalidatedAt != null, stale)
    const expected = { ...job, status: stale && [0, 4].includes(job.status) ? 5 : job.status }
    assert.deepEqual(actual, expected)
  })
  const file = '349_package_label_validity.sql'
  await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  assert.deepEqual(await read(), after)
}))

test('无模板的空库并发保存首批模板，只有一个默认且不能删除最后一张', async () => schema(async ({ conn, name }) => {
  const file = '020_print_templates.sql'
  await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  const db = mysql.createPool({ ...validateTestEnvironment(), database: name, connectionLimit: 4 })
  try {
    // 记录事务内部死锁，避免创建重试成功掩盖首批保存的并发冲突。
    let deadlocks = 0
    const templates = printModule('modules/print-templates/print-templates.service.js', {
      async getConnection() {
        const client = await db.getConnection()
        const query = client.query.bind(client)
        client.query = async (...args) => {
          try { return await query(...args) }
          catch (error) {
            if (error.code === 'ER_LOCK_DEADLOCK') deadlocks++
            throw error
          }
        }
        return client
      },
      query: db.query.bind(db),
    })
    const clients = await Promise.all(Array.from({ length: 4 }, () => db.getConnection()))
    clients.forEach(c => c.release())
    const results = await Promise.allSettled(clients.map((_, i) =>
      templates.create({ type: 8, name: `商品标签${i}`, layout: builtinLayout(8) })))
    for (const result of results) if (result.status === 'rejected') throw result.reason
    const [rows] = await db.query('SELECT id,is_default FROM print_templates WHERE type=8')
    assert.equal(rows.length, clients.length)
    assert.equal(rows.filter(r => r.is_default).length, 1)
    const selected = rows.find(r => r.is_default)
    for (const row of rows) if (!row.is_default) await templates.remove(row.id)
    await assert.rejects(templates.remove(selected.id), err => err.code === 'PRINT_TEMPLATE_LAST_REQUIRED')
    assert.equal((await templates.findById(selected.id)).isDefault, true)
    const mixed = await Promise.allSettled([8, 8, 9, 9].map(type =>
      templates.create({ type, name: '同名模板', layout: builtinLayout(type) })))
    for (const pair of [mixed.slice(0, 2), mixed.slice(2)]) {
      assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1)
      assert.equal(pair.find(r => r.status === 'rejected').reason.code, 'PRINT_TEMPLATE_NAME_CONFLICT')
    }
    const [defaults] = await db.query('SELECT type,id FROM print_templates WHERE is_default=1 ORDER BY type')
    assert.deepEqual(defaults.map(row => row.type), [8, 9])
    assert.equal(defaults[0].id, selected.id)
    assert.equal(deadlocks, 0, '首批保存不应依赖死锁重试')
  } finally { await db.end() }
}))

test('350 至 354 逐项核对旧出厂模板，保留自定义布局、非默认选择和原始 ZPL，重放不改动', async () => schema(async ({ conn }) => {
  async function run(file) {
    await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  }
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql',
    '219_print_spec_label_rename.sql', '297_fix_builtin_product_label_layout.sql']) await run(file)
  const read = async () => (await conn.query('SELECT * FROM print_templates ORDER BY id'))[0]
  const old = await read()
  const get = type => old.find(row => row.type === type)
  const custom = structuredClone(json(get(1).layout_json))
  custom.elements[1].x += 0.25
  await conn.query('UPDATE print_templates SET layout_json=? WHERE type=1', [JSON.stringify(custom)])
  await conn.query('UPDATE print_templates SET is_default=0 WHERE type=2')
  await conn.query("UPDATE print_templates SET name='自有退货单' WHERE type=3")
  await conn.query("UPDATE print_templates SET created_by='qa' WHERE type=5")
  await conn.query("UPDATE print_templates SET paper_size='thermal80' WHERE type=6")
  await conn.query('INSERT INTO print_templates(name,type,paper_size,layout_json,is_default) VALUES ?', [[
    ['自定义采购单', 2, 'A4', JSON.stringify(json(get(2).layout_json)), 1],
    ['任务自选', 4, 'A5', '{"elements":[]}', 0],
    ['用户取货码', 11, 'thermal75', '{"format":"zpl","body":"^XA^XZ"}', 1],
  ]])
  const before = await read()
  const upgrade = async () => {
    await run('350_refresh_builtin_print_templates.sql')
    await run('351_print_letterheads_and_product_names.sql')
    await run('352_print_company_document_header.sql')
    await run('353_print_sale_order_header.sql')
    await run('354_print_unified_a4_documents.sql')
  }
  await upgrade()
  const after = await read()
  const upgradeTypes = [7, 8, 9, 10]
  assert.deepEqual(after, before.map(row => upgradeTypes.includes(row.type)
    ? { ...row, layout_json: typeof row.layout_json === 'string' ? JSON.stringify(builtinLayout(row.type)) : builtinLayout(row.type) }
    : row))
  await upgrade()
  assert.deepEqual(await read(), after)
}))

test('351 只替换未编辑的 A4 与品名标签，保留同名非默认、改动过字段及自建版式', async () => schema(async ({ conn }) => {
  const run = file => executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql',
    '219_print_spec_label_rename.sql', '297_fix_builtin_product_label_layout.sql', '350_refresh_builtin_print_templates.sql']) await run(file)
  const read = async () => (await conn.query('SELECT * FROM print_templates ORDER BY id'))[0]
  const base = await read()
  const get = type => base.find(row => row.type === type)
  const custom = type => {
    const layout = structuredClone(json(get(type).layout_json))
    layout.elements[0].width -= 0.25
    return JSON.stringify(layout)
  }
  await conn.query('UPDATE print_templates SET layout_json=? WHERE type=1', [custom(1)])
  await conn.query('UPDATE print_templates SET is_default=0 WHERE type=2')
  await conn.query("UPDATE print_templates SET paper_size='A5' WHERE type=3")
  await conn.query("UPDATE print_templates SET created_by='qa' WHERE type=4")
  await conn.query('UPDATE print_templates SET layout_json=? WHERE type=6', [custom(6)])
  await conn.query("UPDATE print_templates SET name='我的商品标签' WHERE type=8")
  await conn.query('UPDATE print_templates SET layout_json=? WHERE type=9', [JSON.stringify({ format: 'zpl', body: '^XA^XZ' })])
  const before = await read()
  const migration = '351_print_letterheads_and_product_names.sql'
  await run(migration)
  const after = await read()
  assert.deepEqual(after.filter(r => r.type !== 11), before.filter(r => r.type !== 11))
  const pick = after.find(r => r.type === 11)
  assert.notDeepEqual(json(pick.layout_json), json(get(11).layout_json))
  assert.deepEqual(json(pick.layout_json), builtinLayout(11))
  assert.deepEqual({ ...pick, layout_json: get(11).layout_json }, get(11))
  await run(migration)
  assert.deepEqual(await read(), after)
}))

test('352 仅把原样的公司标识单据更新为可维护的公司抬头，保留改过的名称、坐标和选择', async () => schema(async ({ conn }) => {
  const run = file => executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql',
    '219_print_spec_label_rename.sql', '297_fix_builtin_product_label_layout.sql', '350_refresh_builtin_print_templates.sql',
    '351_print_letterheads_and_product_names.sql']) await run(file)
  const read = async () => (await conn.query('SELECT * FROM print_templates ORDER BY id'))[0]
  await conn.query("UPDATE print_templates SET name='自选销售格式' WHERE type=1")
  await conn.query("UPDATE print_templates SET layout_json=JSON_SET(layout_json,'$.elements[0].x',10) WHERE type=2")
  await conn.query('UPDATE print_templates SET is_default=0 WHERE type=3')
  const before = await read()
  const migration = '352_print_company_document_header.sql'
  await run(migration)
  const after = await read()
  assert.deepEqual(after.filter(r => r.type !== 4), before.filter(r => r.type !== 4))
  const task = after.find(r => r.type === 4)
  assert.notDeepEqual(json(task.layout_json), json(before.find(r => r.type === 4).layout_json))
  assert.ok(json(task.layout_json).elements.some(el => el.fieldKey === 'companyAddress'))
  await run(migration)
  assert.deepEqual(await read(), after)
  await run('354_print_unified_a4_documents.sql')
  assert.deepEqual(json((await read()).find(row => row.id === task.id).layout_json), taskSnapshot)
}))

test('353 只调整未编辑的默认 A4 销售单，保留其它单据、修改时间和用户版式，重放无变化', async () => schema(async ({ conn }) => {
  const run = file => executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql',
    '219_print_spec_label_rename.sql', '297_fix_builtin_product_label_layout.sql', '350_refresh_builtin_print_templates.sql',
    '351_print_letterheads_and_product_names.sql', '352_print_company_document_header.sql']) await run(file)
  const read = async () => (await conn.query('SELECT * FROM print_templates ORDER BY id'))[0]
  const sale = (await read()).find(row => row.type === 1)
  const old = json(sale.layout_json)
  const moved = structuredClone(old)
  moved.elements.find(el => el.fieldKey === 'remark').x += 0.25
  const variants = [{ layout_json: moved }, { name: '我的销售单' }, { paper_size: 'A5' }, { created_by: 'qa' }, { is_default: 0 }]
  const rows = variants.map(change => {
    const row = { ...sale, layout_json: old, ...change }
    return [row.name, row.type, row.paper_size, JSON.stringify(row.layout_json), row.is_default, row.created_by]
  })
  await conn.query('INSERT INTO print_templates (name,type,paper_size,layout_json,is_default,created_by) VALUES ?', [rows])
  await conn.query("UPDATE print_templates SET updated_at='2025-06-01 08:00:00' WHERE id=?", [sale.id])
  const before = await read()
  const migration = '353_print_sale_order_header.sql'
  await run(migration)
  const after = await read()
  const current = after.find(row => row.id === sale.id)
  assert.notDeepEqual(json(current.layout_json), old)
  assert.ok(json(current.layout_json).elements.some(el => el.fieldKey === 'warehouseName' && el.labelStyle === 'inline'))
  assert.deepEqual(after.map(row => row.id === sale.id ? { ...row, layout_json: sale.layout_json } : row), before)
  await run(migration)
  assert.deepEqual(await read(), after)
  await run('354_print_unified_a4_documents.sql')
  assert.deepEqual(json((await read()).find(row => row.id === sale.id).layout_json), builtinLayout(1))
}))

test('354 仅更新出厂 A4，355 仅移除原装仓库任务单，保留手工布局和其它模板并支持重放', async () => schema(async ({ conn }) => {
  const run = file => executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql',
    '219_print_spec_label_rename.sql', '297_fix_builtin_product_label_layout.sql', '350_refresh_builtin_print_templates.sql',
    '351_print_letterheads_and_product_names.sql', '352_print_company_document_header.sql', '353_print_sale_order_header.sql']) await run(file)
  const read = async () => (await conn.query('SELECT * FROM print_templates ORDER BY id'))[0]
  const defaults = (await read()).filter(row => row.type <= 4)
  assert.deepEqual(defaults.map(row => row.type).sort(), [1, 2, 3, 4])
  const copies = defaults.flatMap(row => {
    const old = json(row.layout_json)
    const changed = structuredClone(old)
    changed.elements.find(el => el.fieldKey === 'remark').x += 0.25
    return [{ layout: changed }, { name: row.name + ' ' }, { paper_size: 'A5' }, { created_by: 'qa' }, { is_default: 0 }]
      .map(change => [change.name ?? row.name, row.type, change.paper_size ?? row.paper_size,
        JSON.stringify(change.layout ?? old), change.is_default ?? row.is_default, change.created_by ?? null])
  })
  await conn.query('INSERT INTO print_templates (name,type,paper_size,layout_json,is_default,created_by) VALUES ?', [copies])
  await conn.query("UPDATE print_templates SET updated_at='2025-06-01 08:00:00' WHERE type BETWEEN 1 AND 4")
  const before = await read()
  const migration = '354_print_unified_a4_documents.sql'
  await run(migration)
  const after = await read()
  const originalIds = new Set(defaults.map(row => row.id))
  assert.deepEqual(after.map(row => ({ ...row, layout_json: json(row.layout_json) })),
    before.map(row => ({ ...row, layout_json: originalIds.has(row.id) ? (row.type === 4 ? taskSnapshot : builtinLayout(row.type)) : json(row.layout_json) })))
  await run(migration)
  assert.deepEqual(await read(), after)

  const task = defaults.find(row => row.type === 4)
  // 对 354 当前版式另做单维度变体，验证每个条件都不可缺少。
  const users = [{ name: task.name + ' ' }, { paper: 'A5' }, { author: 'qa' }, { active: 0 },
    { layout: { ...taskSnapshot, margins: { ...taskSnapshot.margins, top: 15 } } }]
  await conn.query('INSERT INTO print_templates (name,type,paper_size,layout_json,is_default,created_by) VALUES ?', [
    users.map(change => [change.name ?? task.name, 4, change.paper ?? task.paper_size,
      JSON.stringify(change.layout ?? taskSnapshot), change.active ?? 1, change.author ?? null]),
  ])
  const keep = (await read()).filter(row => row.id !== task.id)
  for (let pass = 0; pass < 2; pass++) {
    await run(retireTaskTemplate)
    assert.deepEqual(await read(), keep)
  }
  const templates = printModule('modules/print-templates/print-templates.service.js', conn)
  assert.ok((await templates.findAll()).every(t => t.type !== 4))
  await assert.rejects(templates.findById(keep.find(row => row.type === 4).id), err => err.statusCode === 404)
}))

test('297只修复219造成的完整已知内置种子，保留自定义/未知/截断布局与默认选择，重放无变化', async () => schema(async ({ conn }) => {
  for (const file of ['020_print_templates.sql', '079_seed_default_print_templates.sql', '214_seed_location_label_template.sql']) {
    await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database', file), 'utf8'), file)
  }
  const [[original]] = await conn.query('SELECT layout_json FROM print_templates WHERE type=8')
  const layout = json(original.layout_json)
  const customized = JSON.parse(JSON.stringify(layout))
  customized.elements[0].width = 68
  await conn.query('UPDATE print_templates SET layout_json=? WHERE type=8', [JSON.stringify(customized)])
  // Exercise the historical migration itself, including its JSON string bug.
  await executeMigrationStatements(conn, fs.readFileSync(path.join(root, 'backend/src/database/219_print_spec_label_rename.sql'), 'utf8'), '219_print_spec_label_rename.sql')
  const [[customizedRow]] = await conn.query('SELECT layout_json FROM print_templates WHERE type=8')
  const known = JSON.parse(JSON.stringify(layout))
  known.elements.find(e => e.fieldKey === 'spec').label = '型号'
  const broken = JSON.stringify({ elements: JSON.stringify(known.elements) })
  await conn.query('UPDATE print_templates SET layout_json=?,is_default=0 WHERE type=8', [broken])
  await conn.query('INSERT INTO print_templates(name,type,paper_size,layout_json,is_default,created_by) VALUES ?', [[
    ['员工默认标签', 8, 'thermal75', JSON.stringify(known), 1, 'qa-template'],
    ['默认产品条码标签模板', 8, 'thermal75', JSON.stringify(json(customizedRow.layout_json)), 0, null],
    ['默认产品条码标签模板', 8, 'thermal75', JSON.stringify({ elements: JSON.stringify(known.elements).slice(0, 300) + ']' }), 0, null],
    ['默认产品条码标签模板', 8, 'thermal75', JSON.stringify({ elements: JSON.stringify(known.elements), extra: 'unknown' }), 0, null],
    ['默认产品条码标签模板', 8, 'thermal75', broken, 0, 'qa-template'],
    ['自定义名称', 8, 'thermal75', broken, 0, null],
    ['默认产品条码标签模板', 8, 'thermal58', broken, 0, null],
    ['默认产品条码标签模板', 9, 'thermal75', broken, 0, null],
  ]])
  const [before] = await conn.query('SELECT * FROM print_templates ORDER BY id')
  const target = before.find(t => t.type === 8)
  const repairSql = fs.readFileSync(path.join(root, 'backend/src/database/297_fix_builtin_product_label_layout.sql'), 'utf8')
  await executeMigrationStatements(conn, repairSql, '297_fix_builtin_product_label_layout.sql')
  const [after] = await conn.query('SELECT * FROM print_templates ORDER BY id')
  assert.deepEqual(json(after.find(t => t.id === target.id).layout_json), known)
  for (const row of after) {
    const old = before.find(t => t.id === row.id)
    if (row.id !== target.id) assert.deepEqual(row, old, `unknown/customized template ${row.id} must remain unchanged`)
    else for (const key of Object.keys(old).filter(k => !['layout_json', 'updated_at'].includes(k))) assert.deepEqual(row[key], old[key], key)
  }
  await executeMigrationStatements(conn, repairSql, '297_fix_builtin_product_label_layout.sql')
  assert.deepEqual((await conn.query('SELECT * FROM print_templates ORDER BY id'))[0], after)
  // 异常行只暴露可管理的元数据，读取原布局仍逐张拒绝。列表读取不能改动历史行。
  const templates = printModule('modules/print-templates/print-templates.service.js', conn)
  const fixed = await templates.findById(target.id)
  assert.equal(fixed.isDefault, false)
  assert.equal(fixed.layout.elements.find(e => e.fieldKey === 'spec').label, '型号')
  const list = await templates.findAll()
  const invalidRows = after.filter(row => typeof json(row.layout_json)?.elements === 'string' && row.type !== 4)
  assert.ok(invalidRows.length >= 7)
  assert.ok(list.some(t => t.id === target.id && t.layout && !t.isDefault))
  assert.ok(list.some(t => t.name === '员工默认标签' && t.isDefault && t.layout))
  for (const bad of invalidRows) {
    const item = list.find(t => t.id === bad.id)
    assert.ok(item?.invalidReason && item.revision)
    assert.equal(item.layout, undefined)
    await assert.rejects(templates.findById(bad.id), /标签模板须使用画布布局/)
  }
  assert.deepEqual((await conn.query('SELECT * FROM print_templates ORDER BY id'))[0], after)
}))

for (const [kind, sql] of [
  ['迁移记录表', 'CREATE TABLE db_migrations (id INT)'],
  ['普通表', 'CREATE TABLE existing_table (id INT)'],
  ['视图', 'CREATE VIEW existing_view AS SELECT 1 AS id'],
  ['存储过程', 'CREATE PROCEDURE existing_proc() SELECT 1'],
  ['函数', 'CREATE FUNCTION existing_func() RETURNS INT DETERMINISTIC RETURN 1'],
  ['事件', 'CREATE EVENT existing_event ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1'],
]) {
  test(`真实新库入口在写入前拒绝已有${kind}，不创建迁移表`, async () => schema(async ({ conn, name }) => {
    await conn.query(sql)
    const [before] = await conn.query('SHOW FULL TABLES')
    await assert.rejects(cli(name), error => /新库初始化仅接受/.test(error.stderr))
    assert.deepEqual((await conn.query('SHOW FULL TABLES'))[0], before)
  }))
}

test('普通空库迁移仍严格拒绝12角色默认种子，不伪造296回执；新入口拒绝中断非空库', async () => schema(async ({ conn, name }) => {
  await assert.rejects(runMigrations({ connection: conn }), error => error.code === 'MIGRATION_PREFLIGHT_FAILED' && /role_missing|metadata/.test(error.message))
  await conn.rollback()
  const [[count]] = await conn.query("SELECT COUNT(*) n FROM db_migrations WHERE filename='296_qa_role_permissions.sql'")
  assert.equal(Number(count.n), 0)
  const state = await projection(conn)
  assert.equal(state.roles.length, 12)
  await assert.rejects(cli(name), error => /NEW_DATABASE_NOT_EMPTY|新库初始化仅接受/.test(error.stderr))
  assert.deepEqual(await projection(conn), state)
}))

for (const [kind, mutate, diagnostic] of [
  ['同数换权', async c => { await c.query("UPDATE sys_role_permissions SET permission='qa.bootstrap.unknown' WHERE role_id=4 AND permission='dashboard.view'") }, /missing seed permission.*dashboard.view[\s\S]*|extra seed permission.*qa.bootstrap.unknown/],
  ['元数据', async c => { await c.query("UPDATE sys_roles SET name='自定义岗位' WHERE id=4") }, /seed metadata drift/],
]) {
  test(`初始化SQL在${kind}漂移时全量诊断并拒绝，完整授权保持`, async () => schema(async ({ conn }) => {
    await runMigrations({ through: '295_role_duties_approval.sql', connection: conn })
    await mutate(conn)
    const before = await projection(conn)
    await assert.rejects(executeMigrationStatements(conn, bootstrapSql, 'bootstrap/new-install-role-defaults.sql'), error => {
      assert.equal(error.code, 'MIGRATION_PREFLIGHT_FAILED')
      assert.match(error.message, diagnostic)
      if (kind === '同数换权') {
        assert.match(error.message, /missing seed permission: 4\/sales\/dashboard.view/)
        assert.match(error.message, /extra seed permission: 4\/sales\/qa.bootstrap.unknown/)
      }
      return true
    })
    await conn.rollback()
    assert.deepEqual(await projection(conn), before)
    if (kind === '同数换权') {
      // A same-count change must expose both sides, not just a count mismatch.
      const [grants] = await conn.query('SELECT permission FROM sys_role_permissions WHERE role_id=4')
      assert.ok(grants.some(r => r.permission === 'qa.bootstrap.unknown'))
    }
    const [[count]] = await conn.query("SELECT COUNT(*) n FROM db_migrations WHERE filename='296_qa_role_permissions.sql'")
    assert.equal(Number(count.n), 0)
  }))
}

test('真实SQL逐条执行同一工作单元，诊断/SQL错误立即停止、不派发后续、不写成功回执且可回滚', async () => schema(async ({ conn }) => {
  await conn.query('CREATE TABLE db_migrations (filename VARCHAR(200) PRIMARY KEY) ENGINE=InnoDB')
  await conn.query('CREATE TABLE sequence_probe (n INT PRIMARY KEY) ENGINE=InnoDB')
  const calls = [], query = conn.query.bind(conn)
  let active = 0, maximum = 0
  const tracked = { async query(sql, params) {
    calls.push(sql)
    maximum = Math.max(maximum, ++active)
    try { return await query(sql, params) } finally { active-- }
  } }
  await executeMigrationStatements(tracked, 'INSERT INTO sequence_probe VALUES (1); INSERT INTO sequence_probe SELECT n+1 FROM sequence_probe;', 'success.sql', { recordMigration: true })
  assert.equal(maximum, 1)
  assert.match(calls.at(-1), /^INSERT INTO db_migrations/)
  assert.deepEqual((await query('SELECT n FROM sequence_probe ORDER BY n'))[0].map(r => r.n), [1, 2])
  calls.length = 0
  const diagnostic = 'x'.repeat(1800)
  await assert.rejects(executeMigrationStatements(tracked, `START TRANSACTION; INSERT INTO sequence_probe VALUES (3); SELECT '${diagnostic}' AS migration_error UNION ALL SELECT 'second diagnostic'; INSERT INTO sequence_probe VALUES (4); COMMIT;`, 'diagnostics.sql', { recordMigration: true }), error => error.code === 'MIGRATION_PREFLIGHT_FAILED' && error.message.includes(diagnostic) && error.message.includes('second diagnostic'))
  assert.ok(!calls.some(sql => /VALUES \(4\)|^COMMIT|^INSERT INTO db_migrations/.test(sql)))
  await conn.rollback()
  calls.length = 0
  await assert.rejects(executeMigrationStatements(tracked, 'START TRANSACTION; INSERT INTO sequence_probe VALUES (3); SELECT missing_column FROM sequence_probe; INSERT INTO sequence_probe VALUES (4); COMMIT;', 'failure.sql', { recordMigration: true }), error => error.code === 'ER_BAD_FIELD_ERROR')
  assert.ok(!calls.some(sql => /VALUES \(4\)|^COMMIT|^INSERT INTO db_migrations/.test(sql)))
  await conn.rollback()
  assert.deepEqual((await query('SELECT n FROM sequence_probe ORDER BY n'))[0].map(r => r.n), [1, 2])
  assert.deepEqual((await query('SELECT filename FROM db_migrations'))[0].map(r => r.filename), ['success.sql'])
}))

test('365 升级至 366 保留历史额度、其它审批、索引和默认值，重跑不重建', async () => schema(async ({ conn }) => {
  await runMigrations({ through: '295_role_duties_approval.sql', connection: conn })
  await executeMigrationStatements(conn, bootstrapSql, 'bootstrap/new-install-role-defaults.sql')
  await runMigrations({ through: '365_retention_time_indexes.sql', connection: conn })
  await creditPrecision.seedOldCredit(conn)
  await creditPrecision.verifyCreditUpgrade(conn)
}))

test('366 检查两张表后再修改，异常列形状停止，半程重跑不改已有值', async () => schema(async ({ conn }) => {
  await creditPrecision.verifyCreditStop(conn)
}))
