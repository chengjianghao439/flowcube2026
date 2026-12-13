'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { backendRoutes } = require('./helpers/httpContracts')
const { loader } = require('./helpers/offlineModuleLoader')
const { offlineRouteAccess } = require('./helpers/offlineRouteAccess')

const source = name => require.resolve('../backend/src/' + name)
const ready = { schemaVersion: 1, sharedPdaWarehouse: true, disabledPdaDelete: true, printerAreas: true }
const migrations = [
  '343_pda_device_soft_delete.sql', '344_warehouse_print_areas.sql',
  '345_print_reprint_reason.sql', '346_preserve_legacy_print_uses.sql',
  '348_repair_legacy_print_uses.sql',
]

// 真实系统路由、认证和控制器，替换数据库边界，完全离线。
function fixture() {
  const { auth, headers } = offlineRouteAccess([])
  const state = {
    reads: 0,
    applied: new Set(migrations),
    columns: {
      'pda_devices.deleted_at': { type: 'datetime', nullable: 'YES' },
      'pda_devices.warehouse_id': { type: 'bigint', nullable: 'YES' },
      'pda_devices.status': { type: 'enum' },
      'pda_device_sessions.device_id': { type: 'bigint' },
      'pda_device_sessions.warehouse_id': { type: 'bigint' },
      'pda_device_sessions.revoked_at': { type: 'datetime', nullable: 'YES' },
      'inventory_warehouses.is_active': { type: 'tinyint' },
      'warehouse_areas.id': { type: 'bigint', extra: 'auto_increment' },
      'warehouse_areas.warehouse_id': { type: 'bigint' },
      'warehouse_areas.name': { type: 'varchar', width: 20 },
      'warehouse_areas.status': { type: 'tinyint' },
      'warehouse_racks.area_id': { type: 'bigint', nullable: 'YES' },
      'printer_bindings.area_ids': { type: 'json', nullable: 'YES' },
      'printer_bindings.binding_slot': { type: 'bigint', extra: 'STORED GENERATED', generation: 'if((`warehouse_id` = 0),0,`printer_id`)' },
      'print_jobs.dispatch_batch': { type: 'char', nullable: 'YES', width: 36 },
      'print_jobs.reprint_reason': { type: 'varchar', nullable: 'YES', width: 100 },
    },
    indexes: {
      'warehouse_areas.PRIMARY': { nonUnique: 0, fields: 'id' },
      'warehouse_areas.uk_area_name': { nonUnique: 0, fields: 'warehouse_id,name' },
      'printer_bindings.uk_binding_slot': { nonUnique: 0, fields: 'warehouse_id,print_type,binding_slot' },
      'print_jobs.idx_print_batch': { nonUnique: 1, fields: 'dispatch_batch' },
    },
  }
  const pool = { async query(sql, params) {
    state.reads++
    if (state.fail) throw new Error('synthetic private SQL diagnostics')
    assert.match(sql, /^\s*SELECT\b/i)
    if (sql.includes('FROM db_migrations')) {
      return [params.flat().filter(filename => state.applied.has(filename)).map(filename => ({ filename }))]
    }
    assert.match(sql, /TABLE_SCHEMA\s*=\s*DATABASE\(\)/i)
    if (sql.includes('information_schema.COLUMNS')) return [Object.entries(state.columns).map(([field, meta]) => ({ field, ...meta }))]
    if (sql.includes('information_schema.STATISTICS')) return [Object.entries(state.indexes).map(([indexKey, meta]) => ({ indexKey, ...meta }))]
    assert.fail('能力探测只能读取迁移回执及当前库结构')
  } }
  const load = loader(new Map([
    [source('middleware/auth'), auth], [source('config/db'), { pool }],
    [source('config/env'), { env: {} }], [source('utils/logger'), {}],
    [source('utils/operationRequest'), {}], [source('modules/packages/packages.receipt-guard'), {}],
    [source('modules/system/system.split-device'), { splitReceiptDevice() { assert.fail('能力查询无需设备会话') } }],
  ]))
  const router = load(source('modules/system/system.routes'))
  state.get = (requestHeaders = headers) => new Promise((resolve, reject) => {
    router.handle({ url: '/client-capabilities', method: 'GET', headers: requestHeaders }, {
      status(status) { this.statusCode = status; return this },
      json(body) { resolve({ status: this.statusCode, ...body }) },
    }, error => error ? reject(error) : resolve({ status: 404 }))
  })
  return state
}

test('声明的能力都有对应正式路由', () => {
  const { routes } = backendRoutes()
  for (const route of [
    'GET /api/system/client-capabilities', 'POST /api/pda-devices', 'PUT /api/pda-devices/:p',
    'DELETE /api/pda-devices/:p', 'POST /api/pda/sessions', 'POST /api/pda/sessions/renew',
    'GET /api/racks/areas', 'POST /api/racks/areas', 'POST /api/printers/bind-local', 'PUT /api/printers/:p/uses',
  ]) assert.ok(routes.has(route), route)
})

test('未登录不查结构，普通用户无业务权限也能读取协议和能力', async () => {
  const f = fixture()
  await assert.rejects(f.get({}), { statusCode: 401 })
  assert.equal(f.reads, 0)
  assert.deepEqual(await f.get(), { status: 200, success: true, message: '查询成功', data: ready })
})

test('每份迁移都必须有成功回执，PDA 与打印分别降级', async () => {
  for (const filename of migrations) {
    const f = fixture()
    f.applied.delete(filename)
    const flags = filename.startsWith('343') ? { sharedPdaWarehouse: false, disabledPdaDelete: false } : { printerAreas: false }
    assert.deepEqual((await f.get()).data, { ...ready, ...flags }, filename)
  }
})

test('迁移有回执但字段、生成列或索引不符时，禁用受影响的能力', async () => {
  for (const [change, flags] of [
    [f => delete f.columns['pda_devices.deleted_at'], { sharedPdaWarehouse: false, disabledPdaDelete: false }],
    [f => delete f.columns['pda_devices.status'], { sharedPdaWarehouse: false, disabledPdaDelete: false }],
    [f => delete f.columns['pda_device_sessions.device_id'], { sharedPdaWarehouse: false, disabledPdaDelete: false }],
    [f => { f.columns['pda_devices.warehouse_id'].nullable = 'NO' }, { sharedPdaWarehouse: false }],
    [f => delete f.columns['pda_device_sessions.warehouse_id'], { sharedPdaWarehouse: false }],
    [f => delete f.columns['inventory_warehouses.is_active'], { sharedPdaWarehouse: false, printerAreas: false }],
    [f => delete f.columns['warehouse_areas.id'].extra, { printerAreas: false }],
    [f => delete f.columns['warehouse_areas.status'], { printerAreas: false }],
    [f => delete f.columns['warehouse_racks.area_id'], { printerAreas: false }],
    [f => { f.columns['printer_bindings.area_ids'].type = 'varchar' }, { printerAreas: false }],
    [f => { f.columns['printer_bindings.binding_slot'].generation = '0' }, { printerAreas: false }],
    [f => delete f.columns['print_jobs.dispatch_batch'], { printerAreas: false }],
    [f => delete f.columns['print_jobs.reprint_reason'], { printerAreas: false }],
    [f => delete f.indexes['warehouse_areas.PRIMARY'], { printerAreas: false }],
    [f => { f.indexes['print_jobs.idx_print_batch'].nonUnique = 0 }, { printerAreas: false }],
    [f => { f.indexes['printer_bindings.uk_binding_slot'].fields = 'print_type,warehouse_id,binding_slot' }, { printerAreas: false }],
    [f => { f.indexes['printer_bindings.uk_binding_slot'].nonUnique = 1 }, { printerAreas: false }],
    [f => { f.indexes['printer_bindings.uk_wh_print_type'] = { nonUnique: 0, fields: 'warehouse_id,print_type' } }, { printerAreas: false }],
  ]) {
    const f = fixture()
    change(f)
    assert.deepEqual((await f.get()).data, { ...ready, ...flags }, String(change))
  }
})

test('探测错误返回可重试的 503，不透传数据库诊断，不缓存失败', async () => {
  const f = fixture()
  f.fail = true
  await assert.rejects(f.get(), error => {
    assert.equal(error.statusCode, 503)
    assert.equal(error.code, 'CLIENT_CAPABILITIES_UNAVAILABLE')
    assert.doesNotMatch(error.message, /private SQL/)
    assert.equal(error.data, null)
    return true
  })
  f.fail = false
  assert.deepEqual((await f.get()).data, ready)
})

test('并发查询合并，短缓存过期后重新核对迁移', async t => {
  const f = fixture()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  f.applied.delete(migrations[3])
  const responses = await Promise.all([f.get(), f.get(), f.get()])
  assert.ok(responses.every(r => r.data?.printerAreas === false))
  assert.ok(f.reads > 0 && f.reads <= 3)
  const reads = f.reads
  f.applied.add(migrations[3])
  assert.equal((await f.get()).data.printerAreas, false)
  assert.equal(f.reads, reads)
  now += 60_000
  assert.deepEqual((await f.get()).data, ready)
  now += 60_000
  f.fail = true
  await assert.rejects(f.get(), { statusCode: 503 })
  f.fail = false
  f.applied.clear()
  assert.deepEqual((await f.get()).data, {
    schemaVersion: 1, sharedPdaWarehouse: false, disabledPdaDelete: false, printerAreas: false,
  })
})
