'use strict'
require('./warehouse-work-receipt.test.js')
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
function load(file, mocks) {
  const filename = path.join(root, file), module = { exports: {} }, real = createRequire(filename)
  const source = process.env.SECURITY_SCOPE_BASELINE ? require('node:child_process').execFileSync('git', ['show', `${process.env.SECURITY_SCOPE_BASELINE}:${file}`], { cwd: root, encoding: 'utf8' }) : fs.readFileSync(filename, 'utf8')
  function loadDependency(name) {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    // 盘点子模块与门面使用同一份源码基线、数据库替身和授权上下文。
    if (name.startsWith('./stockcheck.')) return load(path.relative(root, real.resolve(name)), mocks)
    return real(name)
  }
  vm.runInNewContext(source, { module, exports: module.exports, require: loadDependency }, { filename })
  return module.exports
}
function scope(pool) { return load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } }) }
function tx(query) { return { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} } }

function returnReadFixture(t) {
  const { db, pool: fixture } = require('./helpers/changeRecordsActivityScope').activityPrintFixture(t)
  const pool = { query: (sql, params) => sql.includes('FROM return_task_items rti') ? [[]] : fixture.query(sql, params) }
  db.function('NOW', () => '2026-12-18 12:00:00')
  db.exec(`
    UPDATE inventory_containers SET warehouse_id=8 WHERE id=2;
    UPDATE print_jobs SET status=4 WHERE id IN (45,46);
    INSERT INTO inventory_containers(id,barcode,warehouse_id,source_ref_type,source_ref_id,remaining_qty,status,deleted_at,transfer_order_id) VALUES
      (11,'OWN',8,'sale_return',12,1,6,NULL,NULL),(12,'OTHER',9,'sale_return',12,2,6,NULL,NULL),
      (13,'REMOVED',8,'sale_return',12,3,6,1,NULL),(14,'ON-ROUTE',8,'sale_return',12,4,4,NULL,77),
      (15,'WAITING',8,'sale_return',12,5,4,NULL,NULL);
    INSERT INTO print_jobs(id,warehouse_id,ref_id,ref_type,status) VALUES
      (51,8,13,'inventory_container',4),(52,8,14,'inventory_container',4),(53,8,15,'inventory_container',4);
  `)
  const conn = tx(pool.query)
  const service = load('backend/src/modules/return-tasks/return-tasks.service.js', {
    '../../config/db': { pool: { ...pool, getConnection: async () => conn } }, '../../utils/warehouseScope': scope(pool),
    '../../engine/containerEngine': { CONTAINER_STATUS: { REJECTED: 6, PENDING_PUTAWAY: 4 } },
    '../../utils/codeGenerator': {}, './return-tasks.labels': {},
    '../../utils/statusTransition': { lockStatusRow: async () => ({ id: 12, warehouse_id: 8, status: 1 }) },
    '../../utils/operationRequest': {}, '../../utils/unitConversion': {}, '../../utils/qtyPrecision': {},
  })
  const controller = load('backend/src/modules/return-tasks/return-tasks.controller.js', {
    '../../config/db': { pool }, './return-tasks.service': service, '../../utils/response': { successResponse: (_res, data) => data },
  })
  const detail = (warehouseIds, warehouseId) => controller.detail({ params: { id: 12 }, user: { warehouseIds }, pda: { warehouseId } }, null, e => { throw e })
  return { detail, service, db, conn }
}

test('PDA 退货详情只按任务仓显示现存隔离箱、待上架箱和待打印任务', async t => {
  const { detail } = returnReadFixture(t)
  for (const ids of [[8],[8,9],null]) {
    const result = await detail(ids, 8)
    assert.deepEqual(Array.from(result.rejectedContainers, c => c.barcode), ['OWN'])
    assert.deepEqual(Array.from(result.pendingPutawayContainers, c => c.barcode), ['WAITING'])
    assert.deepEqual(Array.from(result.awaitingPrintJobIds), [45,53])
  }
  await assert.rejects(detail([8,9], 9), { statusCode: 403 })
  await assert.rejects(detail([9], 8), { statusCode: 403 })
})

test('退货任务提交后沿用原账号范围回读，提交后改仓不能返回错仓任务', async t => {
  const { service, db, conn } = returnReadFixture(t)
  db.exec('ALTER TABLE return_tasks ADD COLUMN submitted_at; ALTER TABLE return_tasks ADD COLUMN submitted_by; ALTER TABLE return_tasks ADD COLUMN submitted_by_name')
  const operator = { userId: 7, realName: '测试' }
  assert.equal((await service.submit(12, operator, [8])).warehouseId, 8)
  conn.commit = async () => db.exec('UPDATE return_tasks SET warehouse_id=9')
  await assert.rejects(service.submit(12, operator, [8]), { statusCode: 403 })
})
function returns(task = { id: 1, warehouse_id: 2, status: 3 }) {
  const calls = [], pool = { query: async (sql, params) => { if(sql==='SELECT warehouse_id FROM return_tasks WHERE id=? AND deleted_at IS NULL'){calls.push('scope:peek');assert.equal(params[0],task.id);return [[{warehouse_id:task.warehouse_id}]]}calls.push({ sql, params }); return [[]] } }
  const svc = load('backend/src/modules/return-tasks/return-tasks.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope(pool),
    '../../engine/containerEngine': { CONTAINER_STATUS: {} }, '../../utils/codeGenerator': {}, './return-tasks.labels': {},
    '../../utils/statusTransition': { lockStatusRow: async () => { calls.push('lock'); return task } },
    '../sale/sale.commercial-returns': { lockExecution: async () => {calls.push('kit:proof')} },
    // Net-basis locking has separate actual-module tests; preserve this task-scope-before-replay boundary.
    '../sale/sale.ordinary-return-money': { lockReturn: async () => {calls.push('ordinary:proof')} },
    '../../utils/operationRequest': { beginResourceOperationRequest: async () => { calls.push('receipt'); return { replay: true, responseData: { taskId: 1 } } } },
  })
  return { svc, calls, pool }
}
for (const method of ['receive', 'check', 'putaway']) {
  test(`return ${method} rejects user scope before replay`, async () => {
    const h = returns()
    await assert.rejects(() => h.svc[method](h.pool, 1, { requestKey: 'r', pdaWarehouseId: 2, scopeWarehouseIds: [1] }), e => e.statusCode === 403)
    assert.deepEqual(h.calls, ['scope:peek'])
  })
  test(`return ${method} requires device warehouse before replay`, async () => {
    for (const pdaWarehouseId of [null, 1]) {
      const h = returns()
      await assert.rejects(() => h.svc[method](h.pool, 1, { requestKey: 'r', pdaWarehouseId, scopeWarehouseIds: [2] }), e => e.statusCode === 403)
      assert.deepEqual(h.calls, ['scope:peek'])
    }
  })
  test(`return ${method} preserves an authorized original receipt regardless of terminal task status`, async () => {
    const h = returns({ id: 1, warehouse_id: 2, status: 5 })
    assert.equal((await h.svc[method](h.pool, 1, { requestKey: 'r', pdaWarehouseId: 2, scopeWarehouseIds: [2] })).taskId, 1)
    assert.deepEqual(h.calls, method==='receive'?['scope:peek','ordinary:proof','lock','receipt']:['scope:peek','ordinary:proof','kit:proof','lock','receipt'])
  })
}
test('return PDA queue intersects device warehouse with user scope and rejects unbound devices', async () => {
  const h = returns()
  await assert.rejects(() => h.svc.findPdaTasks(null, [2]), e => e.statusCode === 403)
  await assert.rejects(() => h.svc.findPdaTasks(2, [1]), e => e.statusCode === 403)
  await h.svc.findPdaTasks(2, [2])
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].sql, /warehouse_id = \?/)
  assert.equal(h.calls[0].params[0], 2)
})
function packages(warehouseId = 2) {
  const calls = [], conn = tx(async (sql, params) => {
    calls.push({ sql, params })
    if (sql.includes('FROM warehouse_tasks')) return [[{ id: 1, warehouse_id: warehouseId, status: 5 }]]
    if (sql.includes('JOIN warehouse_tasks')) return [[{ id: 3, warehouse_task_id: 1, warehouse_id: warehouseId }]]
    if (sql.startsWith('INSERT')) return [{ insertId: 3 }]
    return [[]]
  })
  const pool = { query: conn.query, getConnection: async () => conn }, scopes = scope(pool)
  const helper = load('backend/src/modules/warehouse-tasks/warehouse-tasks.helpers.js', { '../../utils/warehouseScope': scopes, '../../utils/codeGenerator': {}, '../../utils/logger': {} })
  const svc = load('backend/src/modules/packages/packages.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scopes,
    '../warehouse-tasks/warehouse-tasks.helpers': helper, '../print-jobs/print-jobs.service': {},
    '../logistics/logistics.service': {}, '../warehouse-tasks/warehouse-task-events.service': {},
    './packages.receipt-guard': {}, '../../utils/operationRequest': {},
    '../../utils/inboundThresholds': { getInboundClosureThresholds: async () => ({}) },
  })
  return { svc, calls }
}
test('package task list denies other warehouse and null-owner tasks before item/print reads', async () => {
  for (const warehouseId of [2, null]) {
    const h = packages(warehouseId)
    await assert.rejects(() => h.svc.listByTask(1, [1]), e => e.statusCode === 403)
    assert.equal(h.calls.length, 1)
  }
})
test('package barcode denies other warehouse before package/print detail reads', async () => {
  const h = packages()
  await assert.rejects(() => h.svc.getByBarcode('L000003', [1]), e => e.statusCode === 403)
  assert.equal(h.calls.length, 1)
})
test('PDA package creation checks device warehouse even for a multiwarehouse user', async () => {
  for (const pdaWarehouseId of [null, 1]) {
    const h = packages()
    await assert.rejects(() => h.svc.createPackage(1, null, [1, 2], pdaWarehouseId), e => e.statusCode === 403)
    assert.equal(h.calls.length, 1)
  }
})
test('PDA package creation accepts matching user and device warehouse', async () => {
  const h = packages()
  assert.equal((await h.svc.createPackage(1, null, [2], 2)).warehouseTaskId, 1)
  assert.equal(h.calls.filter(c => c.sql.startsWith('INSERT')).length, 1)
})
function stockcheck() {
  const calls = [], conn = tx(async () => { throw new Error('No scan SQL expected') }), pool = { getConnection: async () => conn }
  const svc = load('backend/src/modules/stockcheck/stockcheck.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope(pool),
    '../../engine/containerEngine': {}, '../../engine/inventoryEngine': {}, '../../utils/codeGenerator': {},
    '../../utils/statusTransition': { lockStatusRow: async () => { calls.push('lock'); return { warehouse_id: 2, status: 5 } } },
    '../../utils/operationRequest': { beginResourceOperationRequest: async () => { calls.push('receipt'); return { replay: true, responseData: { scannedContainers: 1 } } } },
  })
  return { svc, calls }
}
for (const method of ['saveItemContainerScans', 'saveLocationContainerScans']) test(method + ' device and current scope are checked before an old successful receipt', async () => {
  for (const [scopeWarehouseIds, pdaWarehouseId] of [[[1, 2], 1], [[1, 2], null], [[1], 2]]) {
    const h = stockcheck()
    await assert.rejects(() => h.svc[method](1, 1, [], { userId: 1 }, scopeWarehouseIds, 'r', pdaWarehouseId), e => e.statusCode === 403)
    assert.deepEqual(h.calls, ['lock'])
  }
  const h = stockcheck()
  assert.equal((await h.svc[method](1, 1, [], { userId: 1 }, [2], 'r', 2)).scannedContainers, 1)
  assert.deepEqual(h.calls, ['lock', 'receipt'])
})

test('PDA controllers propagate authenticated scope/device context and ignore body-supplied context', async () => {
  const calls = [], conn = tx(async () => [[]])
  const req = { query: { taskId: 1 }, params: { id: 1, itemId: 1, barcode: 'L1' }, body: { warehouseTaskId: 1, pdaWarehouseId: 9, scopeWarehouseIds: [9], scans: [] }, user: { userId: 8, warehouseIds: [2] }, pda: { warehouseId: 2 }, headers: { 'x-request-key': 'r' } }
  const response = { successResponse: () => {} }
  const record = name => async (...args) => { calls.push({ name, args }); return {} }
  const returns = load('backend/src/modules/return-tasks/return-tasks.controller.js', {
    '../../config/db': { pool: { getConnection: async () => conn } }, '../../utils/response': response,
    './return-tasks.service': Object.fromEntries(['findPdaTasks','receive','check','putaway'].map(n => [n,record(n)])),
  })
  for (const method of ['pdaList','receive','check','putaway']) await returns[method](req, {}, e => { throw e })
  assert.equal(calls[0].args[0],2); assert.equal(calls[0].args[1][0],2)
  for (const c of calls.slice(1)) { assert.equal(c.args[2].scopeWarehouseIds[0],2); assert.equal(c.args[2].pdaWarehouseId,2) }
  calls.length = 0
  const packages = load('backend/src/modules/packages/packages.controller.js', { '../../utils/response': response,
    './packages.service': Object.fromEntries(['listByTask','createPackage','getByBarcode'].map(n => [n,record(n)])),
  })
  for (const method of ['list','create','getByBarcode']) await packages[method](req, {}, e => { throw e })
  assert.equal(calls[0].args[1][0],2); assert.equal(calls[1].args[2][0],2); assert.equal(calls[1].args[3],2); assert.equal(calls[2].args[1][0],2)
  calls.length = 0
  const checks = load('backend/src/modules/stockcheck/stockcheck.controller.js', { '../../utils/response': response,
    './stockcheck.service': { saveItemContainerScans: record('scan'), saveLocationContainerScans: record('location') }, './stockcheck.cycle': {},
  })
  await checks.saveItemScans(req, {}, e => { throw e })
  await checks.saveLocationScans({ ...req, params: { id: 1, locationId: 6 } }, {}, e => { throw e })
  assert.deepEqual(calls.map(c => c.name), ['scan', 'location'])
  for (const c of calls) {
    assert.equal(c.args[4][0], 2)
    assert.equal(c.args[6], 2)
  }
})

test('print-jobs read endpoints enforce intersected PDA device warehouse while keeping desktop scope', async () => {
  const calls = []
  const response = { successResponse: () => {} }
  const record = name => async (...args) => { calls.push({ name, args }); return {} }
  const ctrl = load('backend/src/modules/print-jobs/print-jobs.controller.js', {
    './print-jobs.service': {
      findAll: record('findAll'),
      findById: record('findById'),
      getStatsCounts: record('getStatsCounts'),
      listPrinterHealth: record('listPrinterHealth'),
      findBarcodeRecords: record('findBarcodeRecords'),
      parseListStatus: () => undefined,
    },
    '../../utils/AppError': require('../backend/src/utils/AppError'),
    '../../utils/requestKey': { extractRequestKey: () => null },
    '../../utils/response': response,
  })
  const pdaReq = { params: { id: '7' }, query: {}, user: { userId: 8, warehouseIds: [1, 2] }, pda: { warehouseId: 1 } }
  for (const method of ['detail', 'list', 'stats', 'printerHealth', 'barcodeRecords']) {
    await ctrl[method](pdaReq, {}, e => { throw e })
  }
  assert.deepEqual([...calls[0].args[1]], [1])
  assert.deepEqual([...calls[1].args[0].scopeWarehouseIds], [1])
  assert.deepEqual([...calls[2].args[0]], [1])
  assert.deepEqual([...calls[3].args[0]], [1])
  assert.deepEqual([...calls[4].args[0].scopeWarehouseIds], [1])

  // PDA 设备绑定的仓库不在员工范围内时，交集为空（拒绝读任何仓）
  calls.length = 0
  const mismatchedPdaReq = { params: { id: '7' }, query: {}, user: { userId: 8, warehouseIds: [1, 2] }, pda: { warehouseId: 9 } }
  await ctrl.detail(mismatchedPdaReq, {}, e => { throw e })
  assert.deepEqual([...calls[0].args[1]], [])

  // 纯桌面端请求保留员工原有仓库范围
  calls.length = 0
  const desktopReq = { params: { id: '7' }, query: {}, user: { userId: 8, warehouseIds: [1, 2] }, pda: null }
  await ctrl.detail(desktopReq, {}, e => { throw e })
  assert.deepEqual([...calls[0].args[1]], [1, 2])
})

test('warehouse-tasks checkDone replays authorized success receipt even after cancel/adjustment flag is set', async () => {
  const order = []
  const conn = tx(async () => [[]])
  const checkMod = load('backend/src/modules/warehouse-tasks/warehouse-tasks.check.js', {
    '../../config/db': { pool: { getConnection: async () => conn } },
    '../../utils/AppError': require('../backend/src/utils/AppError'),
    '../../utils/statusTransition': {
      lockStatusRow: async () => {
        order.push('lock')
        return { id: 12, task_no: 'WT12', status: 5, cancel_requested_at: '2026-12-01 10:00:00', adjustment_requested_at: null, warehouse_id: 2 }
      },
      compareAndSetStatus: async () => { throw new Error('replay must not update status') },
    },
    '../../constants/warehouseTaskStatus': { isValidTransition: () => true, assertWarehouseTaskAction: () => ({ toStatus: 5 }) },
    './warehouse-task-events.service': { WT_EVENT: { CHECK_DONE: 'CHECK_DONE' }, record: async () => {} },
    '../../utils/operationRequest': {
      beginResourceOperationRequest: async () => {
        order.push('receipt')
        return { replay: true, responseData: { taskId: 12, status: 5 } }
      },
      completeOperationRequest: async () => {},
    },
    './warehouse-tasks.helpers': {
      logSideEffectFailure: () => {},
      assertTaskCheckScanClosure: async () => {},
      assertTaskScope: () => { order.push('scope') },
    },
  })
  const res = await checkMod.checkDone(12, { requestKey: 'k-check', userId: 8, scopeWarehouseIds: [2], pdaWarehouseId: 2 })
  assert.deepEqual(res, { taskId: 12, status: 5 })
  assert.deepEqual(order, ['lock', 'scope', 'receipt'])
})
