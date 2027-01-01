const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const { createRequire } = require('node:module')
const filename = path.resolve(__dirname, '../backend/src/engine/containerEngine.js')
const localRequire = createRequire(filename)
const module_ = { exports: {} }
const stubs = { '../utils/logger': { warn() {}, info() {} }, '../utils/codeGenerator': {}, '../utils/expectedStock': {} }
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: module_, require: id => id in stubs ? stubs[id] : localRequire(id) }, { filename })
const engine = module_.exports

function inventory({ bound = 0, reserved = 8, ledger = reserved, boundSale = 9, cached = 10 } = {}) {
  let quantity = 10
  return { get quantity() { return quantity }, async query(sql, args) {
    if (sql.includes('FROM product_items') && sql.includes('allow_decimal_qty')) return [[{ id: 1, name: '合成整数商品', allow_decimal_qty: 0 }]]
    if (sql.includes('sale_order_expected_bindings')) return [bound ? [{ sale_order_id: boundSale, qty: bound, smallest: bound }] : []]
    if (sql.includes('FROM stock_reservations')) return [ledger ? [{ ref_type: 'sale_order', ref_id: 9, qty: ledger, smallest: ledger }] : []]
    if (sql.includes('SELECT COALESCE(quantity')) return [[{ qty: cached, quantity: cached, reserved }]]
    if (sql.includes('UPDATE inventory_stock SET quantity')) { cached = args[0]; return [{ affectedRows: 1 }] }
    if (sql.includes('SELECT quantity FROM inventory_stock')) return [[{ quantity }]]
    if (sql.includes('SELECT remaining_qty')) return [[{ remaining_qty: quantity }]]
    if (sql.includes('SELECT id, barcode')) return [[{ id: 1, barcode: 'I1', remaining_qty: quantity }]]
    if (sql.includes('UPDATE inventory_containers')) { quantity = args[0]; return [{ affectedRows: 1 }] }
    if (sql.includes('SUM(remaining_qty)')) return [[{ total: quantity }]]
    if (sql.includes('INSERT INTO inventory_stock')) return [{ affectedRows: 1 }]
    throw Error(sql)
  } }
}
test('stockcheck loss cannot remove physical sales reservations', async () => {
  const conn = inventory()
  await assert.rejects(engine.adjustContainersForStockcheck(conn, { productId: 1, warehouseId: 2, diffQty: -5 }), e => e.code === 'STOCKCHECK_RESERVED_SHORTAGE')
  assert.equal(conn.quantity, 10)
})
test('stockcheck refuses a stale reservation projection or binding from a different sale', async () => {
  for (const input of [{ reserved: 0, ledger: 8 }, { bound: 6, boundSale: 10 }, { bound: 9 }]) {
    const conn = inventory(input)
    await assert.rejects(engine.adjustContainersForStockcheck(conn, { productId: 1, warehouseId: 2, diffQty: -5 }),
      { statusCode: 409, code: 'STOCK_RESERVATION_MISMATCH' })
    assert.equal(conn.quantity, 10)
  }
})
test('legacy stockcheck uses locked container totals for opening balance even with stale cache', async () => {
  const conn = inventory({ reserved: 2, cached: 41 })
  const result = await engine.adjustContainersForStockcheck(conn, { productId: 1, warehouseId: 2, diffQty: -5 })
  assert.deepEqual([result.before, result.after, conn.quantity], [10, 5, 5])
})
test('expected bindings are not mistaken for physical reservations', async () => {
  const conn = inventory({ bound: 6 })
  await engine.adjustContainersForStockcheck(conn, { productId: 1, warehouseId: 2, diffQty: -5 })
  assert.equal(conn.quantity, 5)
})
test('container deduction rejects nonpositive quantities instead of changing their sign', async () => {
  for (const qty of [-1, 0]) {
    const conn = inventory()
    await assert.rejects(engine.deductFromContainers(conn, { productId: 1, warehouseId: 2, qty }), e => e.statusCode === 400)
    assert.equal(conn.quantity, 10)
  }
})

// 同一只读聚合提供完整单位统计；不从跨页/截断明细伪造全局数量。
function overviewFixture({ scope = [8], groups, count = 2, failGroups = false, drift = false, decimals = false, halfCent = false, cycle = false } = {}) {
  const serviceFile = path.resolve(__dirname, '../backend/src/modules/inventory/inventory.service.js')
  const serviceRequire = createRequire(serviceFile), serviceModule = { exports: {} }, queries = []
  const scopeFile = path.resolve(__dirname, '../backend/src/utils/warehouseScope.js'), scopeModule = { exports: {} }, scopeRequire = createRequire(scopeFile)
  vm.runInNewContext(fs.readFileSync(scopeFile, 'utf8'), { module: scopeModule, require: id => id === '../config/db' ? { pool: {} } : scopeRequire(id) }, { filename: scopeFile })
  const empty = Array.isArray(scope) && !scope.length
  const unitRows = groups ?? [
    { quantity_unit: Buffer.from('个'), matched_rows: 1, total_on_hand: '100.00', total_reserved: '30.00' },
    { quantity_unit: Buffer.from('米'), matched_rows: 1, total_on_hand: '5.00', total_reserved: '1.00' },
  ]
  const pool = { async query(sql, params = []) {
    queries.push({ sql, params }); assert.match(sql.trim(), /^SELECT\b/)
    if (halfCent && sql.includes('SUM(c.remaining_qty) AS containerQty')) return [[{ productId: 4, warehouseId: 8, containerQty: '2.00', cacheQty: '1.00' }]]
    if (halfCent && sql.includes('AS unit_cost')) return [[{ id: 4, unit_cost: '1.0050', unit_cost_source: 'avg_cost' }]]
    if(drift && sql.includes('SUM(c.remaining_qty) AS containerQty')) return [[{productId:1,warehouseId:8,warehouseName:'合成仓八',containerQty:10,cacheQty:12},{productId:2,warehouseId:8,containerQty:20,cacheQty:25},{productId:3,warehouseId:8,containerQty:30,cacheQty:30}]]
    if(drift && sql.includes('FROM inventory_stock s')) return [[]]
    if(drift && sql.includes('AS unit_cost')) return [[{id:1,code:'P1',name:'合成均价',unit:'个',unit_cost:'3.4567',unit_cost_source:'avg_cost'},{id:2,code:'P2',name:'合成进价',unit:'个',unit_cost:'4.1234',unit_cost_source:'cost_price'},{id:3,code:'P3',name:'合成缺成本',unit:'个',unit_cost:'0.0000',unit_cost_source:'zero_fallback'}]]

    if (cycle && sql.includes('FROM product_categories')) {
      let reads = 0
      return [[{ id: 3, get name() { assert.equal(++reads, 1, '同一路径不能重复访问分类'); return '环内分类' }, path: '/3/', parent_id: 3 }]]
    }
    if (sql.includes('FROM product_categories')) return [[{ id: 3, name: '合成类', path: '/3/', parent_id: null }, { id: 4, name: '子类', path: '/3/4/', parent_id: 3 }]]
    if (sql.includes('AS quantity_unit')) { if (failGroups) throw new Error('合成聚合读取失败'); return [empty ? [] : unitRows] }
    if (sql.includes('AS total_skus')) return [[{ total: empty ? 0 : count, total_skus: empty ? 0 : 2, total_on_hand: empty ? 0 : decimals ? 0.3 : 105, total_reserved: empty ? 0 : decimals ? 0.1 : 31 }]]
    if (sql.includes('COUNT(*) AS total')) return [[{ total: empty ? 0 : count }]]
    if (sql.includes('p.id AS product_id')) return [empty ? [] : [{ id: -1000008, category_id: 3, total: count, product_id: 1, product_code: 'G-1', product_name: '合成商品', unit: '个', warehouse_id: 8, warehouse_name: '合成仓', quantity: decimals ? '0.30' : 100, reserved: decimals ? '0.10' : 30 }]]
    throw new Error(sql)
  } }
  const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
  const serviceStubs = {
    '../../utils/cashMoney': serviceRequire('../../utils/cashMoney'),
    '../../utils/readSnapshot': serviceRequire('../../utils/readSnapshot'),
    '../../utils/unitConversion': serviceRequire('../../utils/unitConversion'),
    '../inbound-tasks/inbound-purchase-visibility': serviceRequire('../inbound-tasks/inbound-purchase-visibility'),
    '../../config/db': { pool }, '../../utils/warehouseScope': scopeModule.exports,
    './inventory.filters': serviceRequire('./inventory.filters'), './inventory.drift': serviceRequire('./inventory.drift'),
    './inventoryProjection': serviceRequire('./inventoryProjection'), '../../utils/pagination': serviceRequire('../../utils/pagination'),
    '../../utils/AppError': serviceRequire('../../utils/AppError'), './manual-stock-request': {},
    '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {},
    '../../utils/expectedStock': { getExpectedStock: async (conn, pairs, options) => {
      snapshot.assertConnection(conn)
      assert.deepEqual(JSON.parse(JSON.stringify(pairs)), [{ productId: 1, warehouseId: 8 }])
      assert.equal(options.includePendingApproval, true)
      return { byPair: new Map([['1:8', 0.1]]), boundByPair: new Map(), supplyItems: [] }
    } },
    '../../utils/supplyDemandProjection': { getTransferInByPairs: async (conn, pairs) => {
      snapshot.assertConnection(conn)
      assert.deepEqual(JSON.parse(JSON.stringify(pairs)), [{ productId: 1, warehouseId: 8 }])
      return new Map([['1:8', 0.2]])
    } },
    '../../utils/operationRequest': {}, '../../utils/qtyPrecision': {},
  }
  vm.runInNewContext(fs.readFileSync(serviceFile, 'utf8'), { module: serviceModule, Buffer, require: id => { if (!(id in serviceStubs)) throw new Error('Unexpected dependency '+id); return serviceStubs[id] } }, { filename: serviceFile })
  return { api: serviceModule.exports, queries, snapshot, input: { keyword: '筛选', warehouseId: 8, categoryId: 3, scopeWarehouseIds: scope, pageSize: 1 } }
}
test('overview unit statistics cover complete filtered range in one grouped read, retaining original fields and row batching', async () => {
  const f = overviewFixture(); const data = await f.api.getOverview(f.input)
  assert.equal(data.stats.totalOnHand, 105); assert.equal(data.stats.totalReserved, 31); assert.equal(data.stats.totalAvailable, 74)
  assert.deepEqual(JSON.parse(JSON.stringify(data.stats.quantitiesByUnit)), { complete: true, matchedRows: 2, groups: [{ unit: '个', onHand: 100, reserved: 30 }, { unit: '米', onHand: 5, reserved: 1 }] })
  assert.equal(data.list.length, 1); assert.equal(data.pagination.total, 2)
  const group = f.queries.filter(q => q.sql.includes('AS quantity_unit')); assert.equal(group.length, 1)
  assert.match(group[0].sql, /GROUP BY CAST\(p\.unit AS BINARY\)/)
  assert.deepEqual(group[0].params, f.queries.find(q => q.sql.includes('AS total_skus')).params)
  assert.equal(group[0].sql.split('WHERE ')[1].split('GROUP BY')[0].trim(), f.queries.find(q => q.sql.includes('AS total_skus')).sql.split('WHERE ')[1].trim())
  assert.match(group[0].sql, /ip\.warehouse_id IN \(\?\)/)
  assert.equal(f.queries.length, 4)
  assert.match(f.queries.find(q => q.sql.includes('AS total_skus')).sql, /COUNT\(\*\) AS total\b/)
  assert.equal(f.queries.filter(q => /COUNT\(\*\) AS total\b/.test(q.sql)).length, 1)
  assert.match(f.queries.find(q => q.sql.includes('p.id AS product_id')).sql, /ip\.updated_at/)
  f.snapshot.assertRead()
})
test('overview unit statistics preserve empty warehouse scope and return known empty groups', async () => {
  const f = overviewFixture({ scope: [] }); const data = await f.api.getOverview(f.input)
  assert.deepEqual(JSON.parse(JSON.stringify(data.stats.quantitiesByUnit)), { complete: true, matchedRows: 0, groups: [] })
  assert.match(f.queries.find(q => q.sql.includes('AS quantity_unit')).sql, /AND 1=0/)
})
test('overview preserves null units and exact case labels without guessing conversion', async () => {
  const f = overviewFixture({ count: 3, groups: [
    { quantity_unit: null, matched_rows: 1, total_on_hand: 10, total_reserved: 0 },
    { quantity_unit: Buffer.from('m'), matched_rows: 1, total_on_hand: 5, total_reserved: 0 },
    { quantity_unit: Buffer.from('M'), matched_rows: 1, total_on_hand: 6, total_reserved: 0 },
  ] }); const data = await f.api.getOverview(f.input)
  assert.deepEqual(Array.from(data.stats.quantitiesByUnit.groups, g => g.unit), [null, 'm', 'M'])
  assert.equal(data.stats.quantitiesByUnit.matchedRows, 3)
})
test('unit aggregate read failure refuses partial success response', async () => {
  const f = overviewFixture({ failGroups: true })
  await assert.rejects(f.api.getOverview(f.input), /合成聚合读取失败/)
  f.snapshot.assertRead('rollback')
})
test('overview subsequent row batches preserve legacy response without repeating global unit aggregation', async () => {
  const f = overviewFixture(); const data = await f.api.getOverview({ ...f.input, page: 2 })
  assert.equal(data.stats.totalOnHand, 105); assert.equal(data.stats.quantitiesByUnit, undefined)
  assert.equal(f.queries.filter(q => q.sql.includes('AS quantity_unit')).length, 0)
  assert.equal(f.queries.length, 3)
  assert.equal(data.pagination.total, 2)
  assert.match(f.queries.find(q => q.sql.includes('AS total_skus')).sql, /COUNT\(\*\) AS total\b/)
  f.snapshot.assertRead()
})

test('库存对账只读DTO标注当前估值来源，原单位成本及两位价值不改',async()=>{
  const f=overviewFixture({drift:true}),data=await f.api.findStockDrift({scopeWarehouseIds:[8]})
  assert.equal(data.list.length, 3)
  const rows=new Map(data.list.map(r=>[r.productId,r]))
  assert.equal(rows.get(1).unitCostSource,'avg_cost');assert.equal(rows.get(2).unitCostSource,'cost_price');assert.equal(rows.get(3).unitCostSource,'zero_fallback')
  assert.equal(rows.get(1).warehouseName,'合成仓八'); assert.equal(rows.get(1).unitCost,3.4567);assert.equal(rows.get(1).cacheValue,41.48);assert.equal(rows.get(1).containerValue,34.57);assert.equal(rows.get(1).diffValue,6.91)
  assert.equal(rows.get(2).unitCost,4.1234);assert.equal(rows.get(2).diffValue,20.62);assert.equal(rows.get(3).unitCost,0)
  const sql=f.queries.find(q=>q.sql.includes('AS unit_cost')).sql
  assert.match(sql,/COALESCE\(NULLIF\(avg_cost,0\), NULLIF\(cost_price,0\), 0\) AS unit_cost/)
  assert.match(sql,/CASE WHEN NULLIF\(avg_cost,0\) IS NOT NULL/)
  assert.match(sql,/WHEN NULLIF\(cost_price,0\) IS NOT NULL/)
  assert.match(sql,/AS unit_cost_source/)
})

test('成本对账201行只标注截断范围，200行价值口径及仓筛选保持',async()=>{
  const filename=path.resolve(__dirname,'../backend/src/modules/reports/reports.metrics.js')
  const source=fs.readFileSync(filename,'utf8'),start=source.indexOf('async function avgCostReconciliation('),end=source.indexOf(String.fromCharCode(10)+'}',start)+2
  assert(start>=0 && end>start)
  for(const n of [200,201]){
    let selectedScope
    const m={exports:{}},rows=Array.from({length:n},(_,i)=>({rowKey:(i+1)+'-8',drifted:true,diffValue:20,unitCostSource:'avg_cost'}))
    vm.runInNewContext(source.slice(start,end)+';module.exports=avgCostReconciliation',{module:m,require:id=>{
      if (id === '../../utils/cashMoney') return createRequire(filename)(id)
      assert.equal(id,'../inventory/inventory.service')
      return{findStockDrift:async({scopeWarehouseIds})=>{selectedScope=scopeWarehouseIds;return{list:rows}}}
    }},{filename})
    const data=await m.exports({scopeWarehouseIds:[8]})
    assert.deepEqual(selectedScope,[8]);assert.equal(data.list.length,200);assert.equal(data.totalRows,200);assert.equal(data.totalDiffValue,4000);assert.equal(data.driftedCount,200)
    assert.equal(data.matchedRows,n);assert.equal(data.truncated,n===201);assert.equal(data.list[0].unitCostSource,'avg_cost')
  }
})

test('存放报表按 MySQL 业务日历天与处置建议判定同一滞销边界', async () => {
  const filename = path.resolve(__dirname, '../backend/src/modules/inventory/inventory.aging.js')
  const agingRequire = createRequire(filename)
  const module = { exports: {} }
  const rows = [
    { product_id: 1, warehouse_id: 8, avg_age_days: 0, days_since_outbound: null, last_outbound_at: null },
    { product_id: 2, warehouse_id: 8, avg_age_days: 123, days_since_outbound: null, last_outbound_at: null },
    { product_id: 3, warehouse_id: 8, days_since_outbound: 90, last_outbound_at: new Date() },
    { product_id: 4, warehouse_id: 8, days_since_outbound: 91, last_outbound_at: new Date() },
  ]
  const calls = []
  const pool = { async query(sql, params) {
    calls.push({ sql, params })
    if (sql.includes('GROUP BY age_bucket')) {
      assert.match(sql, /DATE_FORMAT\(CURDATE\(\), '%Y-%m-%d'\) AS as_of/)
      return [[{ age_bucket: '90+', unit: '件', sku_count: 4, total_qty: 5,
        total_value: 10, zero_cost_count: 0, as_of: '2026-02-28' }]]
    }
    if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: rows.length }]]
    assert.match(sql, /DATEDIFF\(\?, lo.last_outbound_at\) AS days_since_outbound/)
    assert.match(sql, /DATEDIFF\(report_day.today, c.created_at\)/)
    assert.match(sql, /CROSS JOIN \(SELECT CAST\(\? AS DATE\) AS today\) report_day/)
    assert.deepEqual(Array.from(params.slice(0, 2)), ['2026-02-28', '2026-02-28'])
    assert.match(sql, /LIMIT \? OFFSET \?[\s\S]*JOIN LATERAL[\s\S]*product_id = stock.product_id[\s\S]*warehouse_id = stock.warehouse_id[\s\S]*type = 2[\s\S]*LIMIT 1/)
    assert.match(sql, /ORDER BY l\.product_id DESC, l\.warehouse_id DESC, l\.type DESC, l\.created_at DESC LIMIT 1/)
    assert.match(sql, /COUNT\(\*\) OVER\(\) AS pair_count/)
    return [rows.map(row => ({ ...row, pair_count: rows.length }))]
  } }
  const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: id => {
    if (id === '../../config/db') return { pool }
    if (id === '../../utils/warehouseScope') return { scopeFilter: () => ({ sql: '', params: [] }) }
    return agingRequire(id)
  } }, { filename })
  const { list } = await module.exports.getInventoryAging({ staleDays: 90, scopeWarehouseIds: [8] })
  snapshot.assertRead()
  assert.equal(calls.length, 2)
  assert.deepEqual(Array.from(list, row => row.daysSinceOutbound), [null, null, 90, 91])
  assert.deepEqual(Array.from(list, row => row.isStale), [true, true, false, true])
  assert.equal(list[0].avgAgeDays, 0)
})

test('总览按百分单位显示可用数，并只取当前页采购与调入在途', async () => {
  const f = overviewFixture({ decimals: true })
  const data = await f.api.getOverview(f.input)
  assert.equal(data.stats.totalAvailable, 0.2)
  assert.equal(data.list[0].available, 0.2)
  assert.equal(data.list[0].inTransitQty, 0.3)
  assert.equal(data.list[0].transferInTransitQty, 0.2)
  f.snapshot.assertRead()
})

test('校验可见范围内无容器的正负缓存，不重复全仓聚合，估值半分对称进位', async () => {
  const f = overviewFixture({ drift: true, halfCent: true })
  const { list } = await f.api.findStockDrift({ productId: 4, warehouseId: 8, scopeWarehouseIds: [8] })
  assert.equal(list[0].diffQty, -1)
  assert.equal(list[0].cacheValue, 1.01)
  assert.equal(list[0].containerValue, 2.01)
  assert.equal(list[0].diffValue, -1.01)
  f.snapshot.assertRead()
  const orphan = f.queries.find(q => q.sql.includes('FROM inventory_stock s'))
  assert.match(orphan.sql, /s\.quantity <> 0/)
  assert.match(orphan.sql, /NOT EXISTS/)
  assert.match(orphan.sql, /s\.warehouse_id IN \(\?\)/)
  assert.match(orphan.sql, /status = 1 AND c\.deleted_at IS NULL/)
  assert.doesNotMatch(orphan.sql, /GROUP BY/)
  assert.deepEqual(Array.from(orphan.params), [4, 8, [8]])
})


test('查现货时仓权与商品筛选下推到容器和预占，单次查询返回总数与精确两位可用', async () => {
  const f = overviewFixture({ decimals: true })
  const data = await f.api.getStock({ ...f.input, productIds: [1] })
  assert.equal(data.list[0].available, 0.2)
  assert.equal(data.pagination.total, 2)
  assert.equal(f.queries.length, 1)
  const { sql, params } = f.queries[0]
  assert.equal(sql.match(/FROM inventory_containers/g).length, 1)
  assert.equal(sql.match(/FROM inventory_stock/g).length, 1)
  assert.equal(sql.match(/warehouse_id IN \(\?\)/g).length, 2)
  assert.match(sql, /status = 1 AND deleted_at IS NULL/)
  assert.match(sql, /COUNT\(\*\) OVER\(\) AS total/)
  assert.deepEqual(Array.from(params), [[1], 8, [8], [1], 8, [8], '%筛选%', '%筛选%', 1, 0])
})

test('异常自引用分类不阻塞总览和数据库连接释放', async () => {
  const f = overviewFixture({ cycle: true })
  const data = await f.api.getOverview(f.input)
  assert.equal(data.list[0].categoryPath, '环内分类')
  f.snapshot.assertRead()
})

test('金额按分累计，库存与预占各最多展示200行，跨两类差异在整个范围去重', async () => {
  const filename = path.resolve(__dirname, '../backend/src/modules/reports/reports.metrics.js')
  const source = fs.readFileSync(filename, 'utf8'), start = source.indexOf('async function avgCostReconciliation(')
  const end = source.indexOf('\n}', start) + 2
  const module = { exports: {} }
  const values = [80000000000000, 0.01, 0.01, -80000000000000]
  const list = Array.from({ length: 201 }, (_, i) => ({
    rowKey: i + '-8', drifted: true, diffValue: i === 200 ? -0.03 : (values[i] ?? 0),
  }))
  const reserved = Array.from({ length: 201 }, (_, i) => ({ rowKey: i + 100 + '-8', diffReserved: i + 1 }))
  const requests = []
  const service = { async findStockDrift(opts) { requests.push(opts); return { list, reserved } } }
  vm.runInNewContext(source.slice(start, end) + ';module.exports=avgCostReconciliation', {
    module, require: id => id === '../inventory/inventory.service' ? service : createRequire(filename)(id),
  }, { filename })
  const data = await module.exports({ scopeWarehouseIds: [8], includeReserved: true })
  assert.equal(data.totalDiffValue, 0.02)
  assert.equal(data.allDiffValue, -0.01)
  assert.equal(data.allDriftedCount, 201)
  assert.equal(data.driftedCount, 200)
  assert.equal(data.allConsistent, false)
  assert.equal(data.affectedDimensions, 301)
  assert.equal(data.reservedDriftedCount, 201)
  assert.equal(data.reservedList.length, 200)
  assert.equal(data.reservedTruncated, true)
  assert.equal(requests[0].includeReserved, true)
  assert.equal(requests[0].previewLimit, 200)
  const restricted = await module.exports({ scopeWarehouseIds: [8] })
  assert.equal(requests[1].includeReserved, false)
  assert.equal('reservedList' in restricted, false)
  assert.equal('affectedDimensions' in restricted, false)
})

test('核对商品按唯一编号限量读取，同名同差按商品再按仓库排列', async () => {
  const { describeStockDrift, readDriftProducts } = require('../backend/src/modules/inventory/inventory.drift')
  const batches = []
  const conn = { async query(sql, [ids]) {
    assert.match(sql, /FROM product_items/)
    batches.push(ids)
    return [ids.map(id => ({ id, unit_cost: 1, name: '同名商品', unit: '件' }))]
  } }
  const rows = Array.from({ length: 501 }, (_, i) => ({
    productId: 501 - i, warehouseId: 8, containerQty: 1, cacheQty: 2, diffQty: 1, drifted: true,
  }))
  rows.push({ ...rows.at(-1), warehouseId: 6 })
  const candidates = [
    { productId: 502, warehouseId: 9, cacheReserved: '0.10', ledgerReserved: '0.30' },
  ]
  const products = await readDriftProducts(conn, rows, candidates)
  const { list, reserved } = describeStockDrift(products, rows, candidates)
  assert.deepEqual(batches.map(b => b.length), [500, 2])
  assert.equal(new Set(batches.flat()).size, 502)
  assert.deepEqual(list.slice(0, 3).map(row => row.rowKey), ['1-6', '1-8', '2-8'])
  assert.equal(reserved[0].diffReserved, -0.2)
  assert.equal(reserved[0].productName, '同名商品')
})

test('预览上限由调用方指定为正整数，零、小数和字符串不能截断整份报告', async () => {
  const f = overviewFixture({ drift: true })
  for (const previewLimit of [0, -1, 1.5, '200']) {
    await assert.rejects(f.api.findStockDrift({ previewLimit }), error => error.statusCode === 400)
  }
  assert.equal(f.queries.length, 0)
})

test('校正确认绑定账号、设备、仓库集合和每项差异，排序与驱动数字类型不影响确认', () => {
  const { stockReviewVersion } = require('../backend/src/modules/inventory/inventory.reconciliation')
  const actor = [7, 8, null]
  const stock = [{ productId: 9, warehouseId: 2, cacheQty: 3, containerQty: 2 },
    { productId: 12, warehouseId: 3, cacheQty: 1, containerQty: 2 }]
  const reserved = [{ productId: 9, warehouseId: 2, cacheReserved: 4, ledgerReserved: 5 }]
  const baseline = stockReviewVersion(actor, [2, 3], stock, reserved)
  assert.equal(stockReviewVersion(actor, [3, 2, 3], [...stock].reverse(),
    [{ ...reserved[0], cacheReserved: '4.00', ledgerReserved: '5.00' }]), baseline)
  for (const reviewer of [[6, 8, null], [7, 9, null], [7, 8, 5]]) {
    assert.notEqual(stockReviewVersion(reviewer, [2, 3], stock, reserved), baseline)
  }
  for (const scope of [[], null, [2], [2, 3, 4]]) assert.notEqual(stockReviewVersion(actor, scope, stock, reserved), baseline)
  assert.notEqual(stockReviewVersion(actor, [2, 3], stock, []), stockReviewVersion(actor, [2, 3], stock, null))
  for (const change of [{ containerQty: 1 }, { cacheQty: 4 }, { productId: 7 }, { warehouseId: 3 }]) {
    assert.notEqual(stockReviewVersion(actor, [2, 3], [{ ...stock[0], ...change }, stock[1]], reserved), baseline)
  }
  for (const change of [{ cacheReserved: 1 }, { ledgerReserved: 3 }, { productId: 7 }, { warehouseId: 3 }]) {
    assert.notEqual(stockReviewVersion(actor, [2, 3], stock, [{ ...reserved[0], ...change }]), baseline)
  }
})

test('带版本校正重验报表权限，账号、角色和设备只能取自认证上下文', () => {
  const filename = path.resolve(__dirname, '../backend/src/modules/inventory/inventory.reconciliation.js')
  const local = createRequire(filename)
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require: id => id === '../../middleware/auth'
    ? { hasPermission: (req, permission) => req.user.permissions.includes(permission) }
    : local(id) }, { filename })
  const { readStockConfirmation, assertStockConfirmation, stockReviewVersion } = module.exports
  const stock = [{ productId: 5, warehouseId: 3, cacheQty: 3, containerQty: 2 }]
  const req = { user: { userId: 5, roleId: 6, permissions: ['inventory.adjust'] }, pda: { deviceId: 78 },
    body: { reviewVersion: stockReviewVersion([5, 6, 78], [3], stock, null), reviewer: [9, 9, null], includeReserved: true } }
  assert.throws(() => readStockConfirmation(req), error => error.statusCode === 403)
  req.user.permissions.push('report.view')
  const confirmation = readStockConfirmation(req)
  assert.deepEqual(Array.from(confirmation.reviewer), [5, 6, 78])
  assert.equal(confirmation.includeReserved, false)
  assert.doesNotThrow(() => assertStockConfirmation(confirmation, [3], stock, []))
  req.user.permissions.push('inventory.view')
  assert.throws(() => assertStockConfirmation(readStockConfirmation(req), [3], stock, []),
    error => error.statusCode === 409 && error.code === 'INVENTORY_REVIEW_CHANGED')
})
