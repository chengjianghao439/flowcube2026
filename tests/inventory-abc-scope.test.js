'use strict'

// Actual controllers/services with SQL/auth context doubles. Live scoped HTTP
// and MySQL evidence is recorded separately; these tests do not claim login.
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
function load(file, mocks, source = null) {
  const filename = path.join(root, file), real = createRequire(filename), module = { exports: {} }
  vm.runInNewContext(source ?? fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, require: name => Object.hasOwn(mocks, name) ? mocks[name] : real(name) }, { filename })
  return module.exports
}
function warehouseScope(pool) { return load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } }) }
const controllerCases = [
  ['inventory', 'trace', 'traceByProductId', 1],
  ['inventory', 'checkConsistency', 'checkStockConsistency', 0],
  ['inventory', 'containers', 'getContainers', 0],
  ['inventory', 'containerLogs', 'getContainerLogs', 1],
  ['inventory', 'stockPolicies', 'getStockPolicies', 0],
  ['inventory', 'saveStockPolicies', 'saveStockPolicies', 1],
  ['stockcheck', 'abcBasis', 'getAbcBasis', 0],
  ['stockcheck', 'recomputeAbc', 'recomputeAbc', 0],
  ['stockcheck', 'cycleCandidates', 'getCycleCandidates', 0],
  ['stockcheck', 'cycleRules', 'getCycleRules', 0],
  ['stockcheck', 'saveCycleRules', 'saveCycleRules', 0],
]
for (const [domain, controllerName, method, index] of controllerCases) {
  test(`${domain}.${controllerName} forwards authenticated current scope, ignoring client scope`, async () => {
    const calls = [], api = { [method]: async (...args) => { calls.push(args); return { ok: true } } }
    const controllers = load(`backend/src/modules/${domain}/${domain}.controller.js`, {
      './inventory.service': api, './inventory.aging': {}, './inventory.procurement': {}, './inventory.reservations': {},
      './stockcheck.service': {}, './stockcheck.cycle': api,
      '../../utils/response': { successResponse: (res, data) => data },
    })
    for (const scope of [[8], [], null]) {
      const req = { user: { warehouseIds: scope }, params: { id: '14', productId: '37' }, query: { productId: '37', warehouseId: '8', scopeWarehouseIds: [9] }, body: { warehouseId: 8, scopeWarehouseIds: [9], items: [], rules: [] } }
      let error
      await controllers[controllerName](req, {}, e => { error = e })
      assert.equal(error, undefined)
      const arg = calls.at(-1)[index]
      const forwarded = ['containerLogs', 'saveStockPolicies'].includes(controllerName) ? arg : arg.scopeWarehouseIds
      assert.equal(forwarded, scope)
    }
  })
}

function services({ inventorySource = null, sourceDocument = null } = {}) {
  const calls = [], writes = []
  const own = { id: 14, containerId: 14, barcode: 'OWN-A', warehouseId: 8, warehouse_id: 8, warehouseName: 'A', warehouse_name: 'A', sourceType: sourceDocument ? 'stockcheck' : null, sourceRefId: sourceDocument ? 7 : null, remainingQty: 2, remaining_qty: 2, initial_qty: 2 }
  const other = { ...own, id: 15, containerId: 15, barcode: 'OTHER-B', warehouseId: 9, warehouse_id: 9, warehouseName: 'B', warehouse_name: 'B' }
  const query = async (sql, params = []) => {
    calls.push({ sql, params })
    if (/^\s*(INSERT|UPDATE|DELETE)\b/.test(sql)) { writes.push({ sql, params }); return [{ affectedRows: 1 }] }
    if (sql.includes('allow_decimal_qty')) return [[{ id: 37, name: '合成商品', allow_decimal_qty: 0 }]]
    if (sql.includes('FROM inventory_checks')) return [sourceDocument && !sql.includes('warehouse_id IN') ? [{ id: 7, check_no: 'B-SC', warehouse_name: 'B', status: 2 }] : []]
    if (sql.includes('FROM product_items')) return [[{ id: 37, code: 'P37', name: '合成商品', unit: '个' }]]
    if (sql.includes('FROM product_stock_policies')) {
      const rows = [0, 8, 9].map(warehouse_id => ({ product_id: 37, warehouse_id, warehouse_name: String(warehouse_id), safety_stock: 1, reorder_point: 2 }))
      return [sql.includes('AND 1=0') ? rows.filter(r => !r.warehouse_id) : sql.includes('sp.warehouse_id IN') ? rows.filter(r => r.warehouse_id !== 9) : rows]
    }
    if (sql.includes('FROM inventory_logs')) return [sql.includes('AND 1=0') || sql.includes('il.warehouse_id IN') ? [] : [{ quantity: 3, type: 1, ref_no: 'B-IMPORT', warehouse_id: 9 }]]
    if (sql.includes('SUM(c.remaining_qty)') && sql.includes('cacheQty')) return [[]]
    if (sql.includes('FROM inventory_stock s')) return [sql.includes('s.warehouse_id IN') || sql.includes('AND 1=0') ? [] : [{ productId: 37, warehouseId: 9, cacheQty: 1 }]]
    if (sql.includes('FROM inventory_containers c')) return [sql.includes('AND 1=0') ? [] : sql.includes('c.warehouse_id IN') ? [own] : [own, other]]
    if (sql.includes('FROM inventory_warehouses') && sql.includes('FOR UPDATE')) return [[{ id: 8, max_days: 300000 }]]
    if (sql.includes('FROM inventory_cycle_rules')) return [[]]
    return [[]]
  }
  const conn = { query, async beginTransaction() {}, async rollback() {}, async commit() {}, release() {} }
  const pool = { query, getConnection: async () => conn }, scopes = warehouseScope(pool)
  const lookup = load('backend/src/modules/inventory/inventory.product-lookup.js', {
    '../../utils/warehouseScope': scopes,
    '../racks/rack-bindings.service': { async loadProductBindingsMap() { throw new Error('未授权不能读取货架') } },
  })
  const inventory = load('backend/src/modules/inventory/inventory.service.js', {
    './inventory.product-lookup': lookup,
    '../../config/db': { pool }, '../../utils/warehouseScope': scopes,
    './manual-stock-request': {}, '../../engine/inventoryEngine': { MOVE_TYPE_LABEL: {} }, '../../engine/containerEngine': {},
    '../../utils/operationRequest': {}, '../../utils/expectedStock': {},
  }, inventorySource)
  const cycle = load('backend/src/modules/stockcheck/stockcheck.cycle.js', { '../../config/db': { pool }, '../../utils/warehouseScope': scopes })
  return { inventory, cycle, calls, writes }
}
for (const [method, invoke] of [
  ['containers', s => s.inventory.getContainers({ productId: 37, warehouseId: 9, scopeWarehouseIds: [8] })],
  ['barcode-product', s => s.inventory.queryByProduct({ productId: 37, warehouseId: 9, scopeWarehouseIds: [8] })],
  ['keyword-product', s => s.inventory.queryByProductKeyword({ keyword: '样件', warehouseId: 9, scopeWarehouseIds: [8] })],
  ['consistency', s => s.inventory.checkStockConsistency({ warehouseId: 9, scopeWarehouseIds: [8] })],
  ['policy-save', s => s.inventory.saveStockPolicies([{ productId: 37, warehouseId: 9, safetyStock: 1 }], [8])],
  ['ABC-basis', s => s.cycle.getAbcBasis({ warehouseId: 9, scopeWarehouseIds: [8] })],
  ['ABC-recompute', s => s.cycle.recomputeAbc({ warehouseId: 9, scopeWarehouseIds: [8] })],
  ['cycle-manual-candidates', s => s.cycle.getCycleCandidates({ warehouseId: 9, scopeType: 'manual', productIds: [37], scopeWarehouseIds: [8] })],
  ['cycle-rules', s => s.cycle.getCycleRules({ warehouseId: 9, scopeWarehouseIds: [8] })],
  ['cycle-rules-save', s => s.cycle.saveCycleRules({ warehouseId: 9, rules: [{ abcClass: 'A', intervalDays: 30, batchLimit: 20 }], scopeWarehouseIds: [8] })],
]) {
  test(`${method} rejects an explicit other warehouse before any data SQL`, async () => {
    const s = services()
    await assert.rejects(invoke(s), { statusCode: 403, code: 'WAREHOUSE_SCOPE_DENIED' })
    assert.deepEqual(s.calls, [])
    assert.deepEqual(s.writes, [])
  })
}
for (const scope of [[8], []]) {
  test(`containers/trace/logs/consistency lists filter current scope ${JSON.stringify(scope)}`, async () => {
    const s = services()
    const containers = await s.inventory.getContainers({ productId: 37, scopeWarehouseIds: scope })
    assert.equal(containers.length, scope.length ? 1 : 0)
    const trace = await s.inventory.traceByProductId(37, { scopeWarehouseIds: scope })
    assert.equal(trace.containers.length, scope.length ? 1 : 0)
    assert.equal(trace.summary.length, scope.length ? 1 : 0)
    assert.deepEqual(Array.from(await s.inventory.getContainerLogs(15, scope)), [])
    const diagnostic = await s.inventory.checkStockConsistency({ scopeWarehouseIds: scope })
    assert.equal(diagnostic.mismatchCount, 0)
    const logQuery = s.calls.find(c => c.sql.includes('FROM inventory_logs'))
    assert.match(logQuery.sql, scope.length ? /il\.warehouse_id IN/ : /AND 1=0/)
    // History follows the original log warehouse. It must not be reauthorized
    // by the container's current warehouse after a legitimate transfer.
    assert.doesNotMatch(logQuery.sql, /JOIN inventory_containers/)
  })
}
test('stock policy list retains original global default reads but filters positive warehouses', async () => {
  const s = services()
  const rows = await s.inventory.getStockPolicies({ productId: 37, scopeWarehouseIds: [8] })
  assert.deepEqual(Array.from(rows, r => Number(r.warehouseId)), [0, 8])
})
test('mixed warehouse policy batch is fully authorized before any quantity or write SQL', async () => {
  const s = services()
  await assert.rejects(s.inventory.saveStockPolicies([{ productId: 37, warehouseId: 8, safetyStock: 1 }, { productId: 37, warehouseId: 9, safetyStock: 2 }], [8]), { statusCode: 403 })
  assert.deepEqual(s.calls, [])
})
test('trace enrichment cannot resolve an other-warehouse source document', async () => {
  const s = services({ sourceDocument: true })
  const trace = await s.inventory.traceByProductId(37, { scopeWarehouseIds: [8] })
  assert.equal(trace.chains.length, 1)
  assert.equal(trace.chains[0].document, null)
  assert.match(s.calls.find(c => c.sql.includes('FROM inventory_checks')).sql, /warehouse_id IN/)
})
test('unlimited internal ABC/rules calls preserve the scheduler contract', async () => {
  const s = services()
  const result = await s.cycle.recomputeAbc({ warehouseId: 8 })
  assert.equal(result.warehouseId, 8)
  assert.equal((await s.cycle.getCycleRules({ warehouseId: 8 })).rules.length, 3)
  assert.equal((await s.cycle.getCycleRules({ warehouseId: 0, scopeWarehouseIds: [8] })).warehouseId, 0)
  assert.deepEqual(Array.from((await s.cycle.getCycleCandidates({ warehouseId: 8, scopeType: 'manual', productIds: [37], scopeWarehouseIds: [8] })).productIds), [37])
})
test('removing a real trace scope filter is caught by the collection expectations', async () => {
  const file = path.join(root, 'backend/src/modules/inventory/inventory.service.js')
  const source = fs.readFileSync(file, 'utf8')
  const start = source.indexOf('async function traceByProductId('), end = source.indexOf('\n/**', start)
  const body = source.slice(start, end)
  const mutantBody = body.replace("scopeFilter(scopeWarehouseIds, 'c.warehouse_id')", "scopeFilter(null, 'c.warehouse_id')")
  assert.notEqual(mutantBody, body, 'mutation must remove a real guard')
  const s = services({ inventorySource: source.slice(0, start) + mutantBody + source.slice(end) })
  assert.equal((await s.inventory.traceByProductId(37, { scopeWarehouseIds: [8] })).containers.length, 2)
})

// Execute the actual relational aggregate against an in-memory SQLite database.
// Only MySQL DATE_SUB/NOW syntax is adapted; this is not native MySQL evidence.
function coverageFixture(rules) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE inventory_warehouses (id INTEGER PRIMARY KEY,name TEXT,deleted_at TEXT,is_active INTEGER);
    CREATE TABLE inventory_containers (warehouse_id INTEGER,product_id INTEGER,status INTEGER,deleted_at TEXT,remaining_qty REAL);
    CREATE TABLE product_items (id INTEGER PRIMARY KEY,deleted_at TEXT);
    INSERT INTO product_items VALUES (37,NULL),(38,NULL),(39,NULL);
    CREATE TABLE product_abc_classes (warehouse_id INTEGER,product_id INTEGER,abc_class TEXT);
    CREATE TABLE inventory_count_coverage (warehouse_id INTEGER,product_id INTEGER,last_counted_at TEXT);
    CREATE TABLE inventory_cycle_rules (warehouse_id INTEGER,abc_class TEXT,interval_days INTEGER,enabled INTEGER,UNIQUE(warehouse_id,abc_class));
    INSERT INTO inventory_warehouses VALUES (8,'A',NULL,1),(9,'B',NULL,1);
    INSERT INTO inventory_containers VALUES (8,37,1,NULL,1),(8,38,1,NULL,1),(9,39,1,NULL,1);
    INSERT INTO product_abc_classes VALUES (8,37,'A'),(8,38,'A'),(9,39,'A');
    INSERT INTO inventory_count_coverage VALUES (8,37,'2026-09-01'),(8,38,'2026-10-14');`)
  for (const r of rules) db.prepare('INSERT INTO inventory_cycle_rules VALUES (?,?,?,?)').run(...r)
  db.function('cutoff_days', days => new Date(Date.parse('2026-10-15T00:00:00Z') - Number(days) * 86400000).toISOString().slice(0, 10))
  const queries = []
  const pool = { query: async (sql, params) => {
    queries.push({ sql, params })
    assert.match(sql, /^\s*SELECT/)
    const translated = sql.replace(/DATE_SUB\(NOW\(\), INTERVAL (COALESCE\([\s\S]*?\)) DAY\)/g, 'cutoff_days($1)')
    const expanded = []; let index = 0
    const bound = translated.replace(/\?/g, () => {
      const value = params[index++]
      expanded.push(...(Array.isArray(value) ? value : [value]))
      return Array.isArray(value) ? value.map(() => '?').join(',') : '?'
    })
    return [db.prepare(bound).all(...expanded)]
  } }
  const cycle = load('backend/src/modules/stockcheck/stockcheck.cycle.js', { '../../config/db': { pool }, '../../utils/warehouseScope': warehouseScope(pool) })
  return { cycle, queries, close: () => db.close() }
}
for (const [label, rules, due] of [
  ['global only', [[0,'A',30,1]], 1],
  ['warehouse only', [[8,'A',90,1]], 0],
  ['warehouse period overrides global without double counting', [[0,'A',30,1],[8,'A',90,1]], 0],
  ['two matching due rules count each SKU once', [[0,'A',30,1],[8,'A',30,1]], 1],
  ['disabled warehouse override does not fall back to enabled global', [[0,'A',30,1],[8,'A',30,0]], 0],
  ['enabled warehouse override replaces disabled global', [[0,'A',30,0],[8,'A',30,1]], 1],
  ['disabled global with no override has no due obligations', [[0,'A',30,0]], 0],
  ['missing rule retains A default', [], 1],
]) {
  test('coverage executes real aggregate: '+label, async () => {
    const f = coverageFixture(rules)
    try {
      const [row] = await f.cycle.getCoverage({ warehouseId: 8, scopeWarehouseIds: [8] })
      assert.equal(row.totalItems, 2); assert.equal(row.dueItems, due)
      assert.equal(row.coverageRate, (2-due)/2*100)
      assert.ok(row.dueItems >= 0 && row.dueItems <= row.totalItems)
      assert.equal(f.queries.length, 1)
    } finally { f.close() }
  })
}
test('coverage keeps null, empty, own warehouse and explicit other warehouse scope', async () => {
  const f = coverageFixture([[0,'A',30,1],[8,'A',30,1]])
  try {
    assert.deepEqual((await f.cycle.getCoverage({})).map(r=>r.warehouseId), [8,9])
    assert.deepEqual(Array.from(await f.cycle.getCoverage({scopeWarehouseIds:[]})), [])
    assert.deepEqual((await f.cycle.getCoverage({scopeWarehouseIds:[8]})).map(r=>r.warehouseId), [8])
    assert.deepEqual(Array.from(await f.cycle.getCoverage({warehouseId:9,scopeWarehouseIds:[8]})), [])
  } finally { f.close() }
})

// 旧文件与核实批次分别自增。执行真实查询，只展开 mysql2 的 IN (?) 数组参数。
function importTraceFixture(t) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE product_items (id INTEGER,code TEXT,name TEXT,unit TEXT,article_number TEXT,spec TEXT,color TEXT,deleted_at TEXT);
    CREATE TABLE inventory_warehouses (id INTEGER,name TEXT,deleted_at TEXT);
    CREATE TABLE inventory_containers (id INTEGER PRIMARY KEY,barcode TEXT,warehouse_id INTEGER,product_id INTEGER,inbound_task_id INTEGER,
      source_type TEXT,source_ref_type TEXT,source_ref_id INTEGER,source_ref_no TEXT,remaining_qty INTEGER,created_at TEXT,is_legacy INTEGER,status INTEGER,deleted_at TEXT);
    CREATE TABLE inventory_import_batches (id INTEGER PRIMARY KEY,file_name TEXT,row_count INTEGER,created_at TEXT);
    CREATE TABLE stock_init_batches (id INTEGER PRIMARY KEY,batch_no TEXT,warehouse_id INTEGER,status INTEGER,deleted_at TEXT);
    CREATE TABLE stock_init_items (id INTEGER PRIMARY KEY,batch_id INTEGER,product_id INTEGER);
    CREATE TABLE stock_init_scans (batch_id INTEGER,item_id INTEGER,entry_type TEXT,container_id INTEGER,barcode TEXT,label_confirmed_at TEXT);
    INSERT INTO product_items(id,name) VALUES (37,'合成商品');
    INSERT INTO inventory_warehouses VALUES (8,'甲',NULL),(9,'乙',NULL);
    INSERT INTO inventory_import_batches VALUES (7,'legacy.csv',4,'2025-03-02'),(8,'unrelated.csv',88,'2026-03-01');
    INSERT INTO stock_init_batches VALUES (7,'INIT-41-8',8,3,NULL),(9,'INIT-41-9',9,3,NULL);
    INSERT INTO stock_init_items VALUES (17,7,37),(19,9,37);`)
  const calls = []
  const pool = { query: async (sql, params) => {
    calls.push(sql)
    assert.match(sql, /^\s*SELECT\b/)
    let i = 0
    const bound = sql.replace(/\?/g, () => {
      const p = params[i++]
      return Array.isArray(p) ? p.map(() => '?').join(',') : '?'
    })
    assert.equal(i, params.length)
    return [db.prepare(bound).all(...params.flat())]
  } }
  const inventory = load('backend/src/modules/inventory/inventory.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': warehouseScope(pool),
    './manual-stock-request': {}, '../../engine/inventoryEngine': { MOVE_TYPE_LABEL: {} }, '../../engine/containerEngine': {},
    '../../utils/operationRequest': {}, '../../utils/expectedStock': {},
  })
  function add(id, type, refId, no, qty, scanItem = null) {
    const barcode = 'BOX' + id
    db.prepare("INSERT INTO inventory_containers VALUES (?,?,8,37,NULL,'import',?,?,?,?,NULL,0,1,NULL)").run(id, barcode, type, refId, no, qty)
    if (scanItem != null) db.prepare("INSERT INTO stock_init_scans VALUES (?,?,'new_container',?,?,'2026-03-01')").run(refId, scanItem, id, barcode)
  }
  const trace = (scopeWarehouseIds, options = {}) => inventory.traceByProductId(37, { scopeWarehouseIds, ...options })
  return { add, trace, calls, db }
}

test('库存追溯区分同号旧文件和期初核实单，按细类批量补全，汇总不串单', async t => {
  const { add, trace, calls } = importTraceFixture(t)
  add(1, 'import', 7, 'IMP7', 4)
  for (let i = 2; i <= 51; i++) add(i, 'stock_init', 7, 'INIT-41-8', 2, 17)
  const data = await trace([8], { sourceType: 'import', sourceRefId: 7 })
  assert.equal(data.containers.length, 51)
  assert.equal(data.chains.length, 51)
  assert.deepEqual(Array.from(data.summary, s => [s.sourceRefNo, s.totalQty, s.containerCount]), [['IMP7',4,1],['INIT-41-8',100,50]])
  assert.deepEqual({ ...data.chains[0].document }, { kind: 'import', id: 7, fileName: 'legacy.csv', rowCount: 4, createdAt: '2025-03-02' })
  for (const chain of data.chains.slice(1)) {
    assert.deepEqual({ ...chain.document }, { kind: 'stock_init', id: 7, no: 'INIT-41-8' })
    assert.equal(chain.source.sourceRefType, 'stock_init')
  }
  assert.equal(calls.length, 4)
  assert.equal(calls.filter(sql => sql.includes('inventory_import_batches')).length, 1)
  assert.equal(calls.filter(sql => sql.includes('stock_init_batches')).length, 1)
})

test('库存追溯不根据缺失或不符的来源猜测同号文件，也不借用同批另一箱的证明', async t => {
  const { add, trace, calls } = importTraceFixture(t)
  add(1, 'stock_init', 7, 'INIT-41-8', 1, 17)
  add(2, 'stock_init', 7, 'INIT-41-8', 2) // 同批无此箱
  add(3, 'stock_init', 7, 'INIT-42-8', 3, 17)
  add(4, 'stock_init', 8, 'INIT-43-8', 4) // 无批次，有同号无关文件
  add(5, 'stock_init', 7, null, 5, 17)
  add(6, 'stock_init', null, 'INIT-41-8', 6)
  add(7, null, 8, 'INIT-43-8', 7)
  add(8, 'unexpected', 8, 'IMP8', 8)
  const data = await trace([8])
  assert.equal(data.chains.length, 8)
  assert.equal(data.summary.reduce((sum, r) => sum + r.totalQty, 0), 36)
  assert.equal(data.chains[0].document?.kind, 'stock_init')
  for (const chain of data.chains.slice(1)) assert.equal(chain.document, null)
  assert.doesNotMatch(JSON.stringify(data), /legacy\.csv|unrelated\.csv/)
  assert.ok(!calls.some(sql => sql.includes('inventory_import_batches')))
  assert.equal(calls.length, 3)
})

test('库存追溯按期初单原仓补全，调入仓仍能查看实物，授权双仓才可追溯原单', async t => {
  const { add, trace, calls } = importTraceFixture(t)
  add(1, 'stock_init', 9, 'INIT-41-9', 5, 19)
  for (const scope of [[8], [8,9], null, [9], []]) {
    calls.length = 0
    const data = await trace(scope)
    const visibleBox = scope == null || scope.includes(8)
    assert.equal(data.containers.length, visibleBox ? 1 : 0)
    assert.equal(data.chains.length, visibleBox ? 1 : 0)
    assert.equal(calls.length, visibleBox ? 3 : 2)
    if (!visibleBox) continue
    assert.equal(data.summary[0].totalQty, 5)
    if (!scope || scope.includes(9)) assert.deepEqual({ ...data.chains[0].document }, { kind: 'stock_init', id: 9, no: 'INIT-41-9' })
    else assert.equal(data.chains[0].document, null)
  }
})

test('库存追溯要求期初批次、商品、扫描记录与实物逐箱一致，旧文件仍按文件表读取', async t => {
  const { add, trace, db } = importTraceFixture(t)
  add(1, 'stock_init', 7, 'INIT-41-8', 3, 17)
  add(2, 'import', 7, 'IMP7', 4)
  add(3, 'import', 9, 'IMP9', 5) // 仅有同号期初批次
  for (const change of [
    "UPDATE stock_init_batches SET deleted_at='2026-03-02'", 'UPDATE stock_init_batches SET status=4',
    'UPDATE stock_init_batches SET status=6', 'UPDATE stock_init_items SET product_id=38',
    'UPDATE stock_init_items SET batch_id=9', 'UPDATE stock_init_scans SET batch_id=9',
    "UPDATE stock_init_scans SET entry_type='existing'", "UPDATE stock_init_scans SET barcode='OTHER'",
    'UPDATE stock_init_scans SET label_confirmed_at=NULL',
  ]) {
    db.exec('SAVEPOINT bad_row')
    db.exec(change)
    const data = await trace(null)
    assert.equal(data.chains[0].document, null, change)
    assert.equal(data.chains[1].document.fileName, 'legacy.csv')
    assert.equal(data.chains[2].document, null)
    assert.equal(data.containers.length, 3)
    db.exec('ROLLBACK TO bad_row; RELEASE bad_row')
  }
})

test('旧导入保留无号与历史自定义号，显式冲突不能复用同号已缓存文件', async t => {
  const { add, trace, calls } = importTraceFixture(t)
  add(1, 'import', 7, 'IMP7', 1)
  add(2, 'import', 7, null, 2)
  add(3, 'import', 7, 'HISTORY-7', 3)
  add(4, 'import', 7, 'IMP8', 4)
  add(5, 'import', 7, 'INIT-41-8', 5)
  add(6, 'import', null, 'IMP7', 6)
  add(7, null, 7, 'IMP7', 7)
  const data = await trace([8])
  assert.deepEqual(Array.from(data.chains, c => c.document?.fileName ?? null),
    ['legacy.csv','legacy.csv','legacy.csv',null,null,null,null])
  assert.equal(data.summary.reduce((sum, r) => sum + r.totalQty, 0), 28)
  assert.equal(calls.length, 3)
})
