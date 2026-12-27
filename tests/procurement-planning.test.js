const test = require('node:test')
const assert = require('node:assert/strict')
const planning = require('../backend/src/modules/procurement/procurement.planning')

test('confirmed orders consume forecast, reservations and expected bindings are not subtracted twice', () => {
  const r = planning.calculateSupply({ forecastDemand: 100, confirmedDemand: 80, reserved: 80, onHand: 20, inTransit: 50, expectedBound: 50, safetyStock: 10 })
  assert.equal(r.residualForecast, 20)
  assert.equal(r.grossDemand, 100)
  assert.equal(r.netRequirement, 40)
})
test('new product without history includes all unshipped demand', () => {
  assert.equal(planning.calculateSupply({ confirmedDemand: 73 }).netRequirement, 73)
})
test('73 net, 12 pack and 100 MOQ orders 108, with 35 additional units', () => {
  const r = planning.calculateSupply({ confirmedDemand: 73, packMultiple: 12, minimumOrderQty: 100 })
  assert.equal(r.suggestedQty, 108)
  assert.equal(r.excessQty, 35)
})
test('retired requisitions do not cover demand; active plans and PO drafts still do', () => {
  const r = planning.calculateSupply({ confirmedDemand: 100, planCoverage: 30, requisitionCoverage: 40, draftCoverage: 30 })
  assert.equal(r.netRequirement, 40)
  assert.equal(r.suggestedQty, 40)
  assert.equal(planning.calculateSupply({ confirmedDemand: 100, planCoverage: 20, requisitionCoverage: 40, draftCoverage: 30 }).netRequirement, 50)
})
test('transfer candidate protects source demand, reservation and safety and does not reduce purchase recommendation', () => {
  assert.equal(planning.transferSurplus({ onHand: 150, confirmedDemand: 90, forecastDemand: 100, reserved: 110, safetyStock: 20 }), 20)
  assert.equal(planning.transferSurplus({ onHand: 20, confirmedDemand: 30, inTransit: 100 }), 0)
  assert.equal(planning.calculateSupply({ confirmedDemand: 73, transferCandidates: [{ quantity: 50 }] }).suggestedQty, 73)
})
test('fractional multiples retain inventory precision and reject invalid packaging', () => {
  assert.equal(planning.roundPurchase(0.73, 0.12, 1), 1.08)
  assert.equal(planning.roundPurchase(0, 12, 100), 0)
  assert.throws(() => planning.roundPurchase(2, -1, 0))
})

// Exercise the coverage reader with a strict connection; retired tables must never
// enter its SQL, while plan exclusion bindings and draft POs remain intact.
test('coverage SQL reads only live plans and purchase drafts', async () => {
  const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path')
  const filename = path.join(__dirname, '../backend/src/modules/inventory/inventory.procurement.js')
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require(name) {
    if (name.endsWith('runtimeLifecycle')) return { lifecycle: { startTask() {} } }
    if (name.endsWith('procurement.snapshots')) return { createProcurementSnapshots: () => ({}) }
    return {}
  } }, { filename })
  const calls = []
  const conn = { async query(sql, params) {
    calls.push({ sql, params })
    return [[{ product_id: 7, warehouse_id: 8, kind: 'plan', quantity: 20 }, { product_id: 7, warehouse_id: 8, kind: 'draft', quantity: 30 }]]
  } }
  const coverage = await module.exports.getCoverage(conn, [{ productId: 7, warehouseId: 8 }], { excludePlanItemIds: [11] })
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0].sql, /purchase_requisition/)
  assert.match(calls[0].sql, /purchase_order_items/)
  assert.deepEqual(Array.from(calls[0].params), [7, 8, 11, 7, 8])
  assert.equal(coverage.get('7:8').planCoverage, 20)
  assert.equal(coverage.get('7:8').draftCoverage, 30)
  assert.equal(Object.hasOwn(coverage.get('7:8'), 'requisitionCoverage'), false)
})

test('plan conversion HTTP body accepts purchase drafts and rejects a retired target', () => {
  const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path')
  const posts = new Map(), router = { use() {}, get() {}, put() {}, post(route, ...handlers) { posts.set(route, handlers) } }
  const module = { exports: {} }, filename = path.join(__dirname, '../backend/src/modules/procurement/procurement.routes.js')
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require(name) {
    if (name === 'express') return { Router: () => router }
    if (name === 'zod') return require('../backend/node_modules/zod')
    if (name.endsWith('auth')) return { authMiddleware() {}, requirePermission() {} }
    if (name.endsWith('permissions')) return { PERMISSIONS: {} }
    if (name.endsWith('/route')) return { validateBody: schema => ({ schema }) }
    if (name.endsWith('qtyPrecision')) return { hasTooManyDecimals: () => false }
    return {}
  } }, { filename })
  const schema = posts.get('/plans/:id/convert').find(handler => handler?.schema).schema
  assert.equal(schema.safeParse({ itemIds: [1], target: 'purchase' }).success, true)
  assert.equal(schema.safeParse({ itemIds: [1] }).success, true)
  assert.equal(schema.safeParse({ itemIds: [1], target: 'requisition' }).success, false)
})

test('unified mode runs waterline replenishment and sales forecast independently in one pass', async () => {
  const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path')
  const filename = path.join(__dirname, '../backend/src/modules/inventory/inventory.procurement.js')
  const module = { exports: {} }
  const projections = new Map([
    ['1:10', { quantity: 2, reserved: 0, available: 2 }],   // 水位触发(2<10)，无历史销量
    ['2:10', { quantity: 20, reserved: 0, available: 20 }], // 未破补货点(20>=10)，但日均2*37天=74预测触发
    ['3:10', { quantity: 5, reserved: 0, available: 5 }],   // 水位触发(目标25->缺20) + 预测触发(日均2*30+10=70->缺65)
  ])
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require(name) {
    if (name.endsWith('runtimeLifecycle')) return { lifecycle: { startTask() {} } }
    if (name.endsWith('procurement.snapshots')) return { createProcurementSnapshots: () => ({}) }
    if (name.endsWith('warehouseScope')) return { scopeFilter: () => ({ sql: '', params: [] }) }
    if (name.endsWith('backendTime')) return { beijingYmdAddDays: d => `2026-12-${String(20 + d).slice(-2)}`, beijingTodayYmd: () => '2026-12-20' }
    if (name.endsWith('expectedStock')) return { getExpectedStock: async () => ({ byPair: new Map(), boundByPair: new Map(), supplyItems: [] }) }
    if (name.endsWith('supplyDemandProjection')) return { getExtraSupplyDemandByPairs: async () => ({ transferInByPair: new Map(), returnPendingByPair: new Map(), prDemandByPair: new Map(), transferOutDemandByPair: new Map() }) }
    if (name.endsWith('containerEngine')) return { getStockProjections: async () => projections }
    if (name.endsWith('procurement.planning')) return planning
    if (name.endsWith('unitConversion')) return { roundQty: n => Math.round((Number(n) || 0) * 100) / 100 }
    if (name.endsWith('pagination')) return { normalizePagination: o => ({ page: 1, pageSize: 20, offset: 0, ...o }) }
    return {}
  } }, { filename })

  const baseRows = [
    { product_id: 1, warehouse_id: 10, product_code: 'P1', product_name: '水位货', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '主仓', total_sold: 0, recent_sold: 0, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 5, reorder_point: 10, target_stock: 20, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 2, warehouse_id: 10, product_code: 'P2', product_name: '预测货', unit: '个', cost_price: 5, allow_decimal_qty: 1, warehouse_name: '主仓', total_sold: 60, recent_sold: 30, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 10, reorder_point: 10, target_stock: 15, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 3, warehouse_id: 10, product_code: 'P3', product_name: '双触发货', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '主仓', total_sold: 75, recent_sold: 45, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 10, reorder_point: 15, target_stock: 25, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
  ]
  const makeConn = () => {
    let call = 0
    return {
      async query(sql) {
        if (sql.includes('procurement_plan_items')) return [[]]
        return [call++ === 0 ? baseRows : []]
      },
    }
  }

  const allRes = await module.exports.getSupplyRows({ mode: 'unified', source: 'all', window: 30, horizon: 30, defaultLeadTime: 0 }, makeConn())
  const byId = new Map(allRes.list.map(r => [r.productId, r]))
  assert.equal(allRes.list.length, 3)
  // 默认紧急排序：跌破补货点(3, 1) 排在仅销量预测(2) 前面
  assert.deepEqual(Array.from(allRes.list.map(r => r.productId)), [3, 1, 2])
  assert.equal(byId.get(1).triggerSource, 'replenishment')
  assert.equal(byId.get(1).replenishmentSuggestQty, 18)
  assert.equal(byId.get(1).forecastSuggestQty, 0)
  assert.equal(byId.get(1).suggestQty, 18)
  assert.equal(byId.get(1).allowDecimalQty, false)

  assert.equal(byId.get(2).triggerSource, 'forecast')
  assert.equal(byId.get(2).replenishmentSuggestQty, 0)
  assert.equal(byId.get(2).forecastSuggestQty, 64)
  assert.equal(byId.get(2).suggestQty, 64)

  assert.equal(byId.get(3).triggerSource, 'both')
  assert.equal(byId.get(3).replenishmentSuggestQty, 20)
  // adu = 75/30 = 2.5; forecastDemand = 2.5*(7+30)=92.5; net = 92.5+10-5 = 97.5; allow_decimal_qty=0 -> ceil to 98
  assert.equal(byId.get(3).forecastNetRequirement, 97.5)
  assert.equal(byId.get(3).forecastSuggestQty, 98)
  assert.equal(byId.get(3).suggestQty, 98)
  assert.equal(byId.get(3).packMultiple, 0)

  const repOnly = await module.exports.getSupplyRows({ mode: 'unified', source: 'replenishment', window: 30, horizon: 30, defaultLeadTime: 0 }, makeConn())
  assert.deepEqual(Array.from(repOnly.list.map(r => r.productId)).sort(), [1, 3])
  assert.equal(repOnly.list.find(r => r.productId === 3).suggestQty, 20)

  const fcOnly = await module.exports.getSupplyRows({ mode: 'unified', source: 'forecast', window: 30, horizon: 30, defaultLeadTime: 0 }, makeConn())
  assert.deepEqual(Array.from(fcOnly.list.map(r => r.productId)).sort(), [2, 3])
  assert.equal(fcOnly.list.find(r => r.productId === 3).suggestQty, 98)

  const seenSql = []
  await module.exports.getSupplyRows({ mode: 'unified', productId: 2, window: 30, horizon: 30, defaultLeadTime: 0 }, {
    async query(sql, params) {
      seenSql.push({ sql, params })
      return [[]]
    },
  })
  assert.match(seenSql[0].sql, /p\.id=\?/)
  assert.ok(seenSql[0].params.includes(2))
})

test('GET /api/inventory/replenishment accepts either REPORT_VIEW or PROCUREMENT_PLAN_VIEW', () => {
  const fs = require('node:fs'), path = require('node:path')
  const src = fs.readFileSync(path.join(__dirname, '../backend/src/modules/inventory/inventory.routes.js'), 'utf8')
  assert.match(src, /router\.get\('\/replenishment',\s*requireAnyPermission\(\[PERMISSIONS\.REPORT_VIEW,\s*PERMISSIONS\.PROCUREMENT_PLAN_VIEW\]\)/)
})

test('cross-warehouse available stock is surfaced per row and flags coveredByOtherWarehouses', async () => {
  const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path')
  const filename = path.join(__dirname, '../backend/src/modules/inventory/inventory.procurement.js')
  const module = { exports: {} }
  const projections = new Map([
    // 商品 10：客户在 A 仓需求 10；A 仓可用 1，B 仓可用 2（即便有安全库存 5 也计入他仓可用），C 仓可用 7，D 仓在库 4 但全部已预占(可用 0)
    ['10:1', { quantity: 1, reserved: 0, available: 1 }],
    ['10:2', { quantity: 2, reserved: 0, available: 2 }],
    ['10:3', { quantity: 7, reserved: 0, available: 7 }],
    ['10:4', { quantity: 4, reserved: 4, available: 0 }],
    // 商品 11：A 仓需求 10、可用 1，他仓仅 B 仓可用 3（不够调），应排在他仓够调的商品 10 前面
    ['11:1', { quantity: 1, reserved: 0, available: 1 }],
    ['11:2', { quantity: 3, reserved: 0, available: 3 }],
  ])
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, require(name) {
    if (name.endsWith('runtimeLifecycle')) return { lifecycle: { startTask() {} } }
    if (name.endsWith('procurement.snapshots')) return { createProcurementSnapshots: () => ({}) }
    if (name.endsWith('warehouseScope')) return { scopeFilter: () => ({ sql: '', params: [] }) }
    if (name.endsWith('backendTime')) return { beijingYmdAddDays: d => `2026-12-${String(20 + d).slice(-2)}`, beijingTodayYmd: () => '2026-12-20' }
    if (name.endsWith('expectedStock')) return { getExpectedStock: async () => ({ byPair: new Map(), boundByPair: new Map(), supplyItems: [] }) }
    if (name.endsWith('supplyDemandProjection')) return { getExtraSupplyDemandByPairs: async () => ({ transferInByPair: new Map(), returnPendingByPair: new Map(), prDemandByPair: new Map(), transferOutDemandByPair: new Map() }) }
    if (name.endsWith('containerEngine')) return { getStockProjections: async () => projections }
    if (name.endsWith('procurement.planning')) return planning
    if (name.endsWith('unitConversion')) return { roundQty: n => Math.round((Number(n) || 0) * 100) / 100 }
    if (name.endsWith('pagination')) return { normalizePagination: o => ({ page: 1, pageSize: 20, offset: 0, ...o }) }
    return {}
  } }, { filename })

  const baseRows = [
    { product_id: 10, warehouse_id: 1, product_code: 'P10', product_name: '清仓品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库A', total_sold: 0, recent_sold: 0, firm_sale_demand: 10, confirmed_demand: 10, draft_demand: 0, earliest_demand_date: null, safety_stock: 0, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 10, warehouse_id: 2, product_code: 'P10', product_name: '清仓品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库B', total_sold: 0, recent_sold: 0, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 5, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 10, warehouse_id: 3, product_code: 'P10', product_name: '清仓品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库C', total_sold: 0, recent_sold: 0, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 0, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 10, warehouse_id: 4, product_code: 'P10', product_name: '清仓品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库D', total_sold: 0, recent_sold: 0, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 0, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 11, warehouse_id: 1, product_code: 'P11', product_name: '紧缺品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库A', total_sold: 0, recent_sold: 0, firm_sale_demand: 10, confirmed_demand: 10, draft_demand: 0, earliest_demand_date: null, safety_stock: 0, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
    { product_id: 11, warehouse_id: 2, product_code: 'P11', product_name: '紧缺品', unit: '个', cost_price: 5, allow_decimal_qty: 0, warehouse_name: '仓库B', total_sold: 0, recent_sold: 0, firm_sale_demand: 0, confirmed_demand: 0, draft_demand: 0, earliest_demand_date: null, safety_stock: 0, reorder_point: 0, target_stock: 0, supplier_id: 1, supplier_name: '甲', lead_time: 7, entry_unit: null, pack_multiple: 0, minimum_order_qty: 0, conversion_rate: 1 },
  ]
  const makeConn = () => {
    let call = 0
    return {
      async query(sql) {
        if (sql.includes('procurement_plan_items')) return [[]]
        return [call++ === 0 ? baseRows : []]
      },
    }
  }

  // 即使按仓库 A 筛选，仍应透出 B/C 仓可用现货，且排除已全量预占的 D 仓
  const res = await module.exports.getSupplyRows({ mode: 'unified', warehouseId: 1, window: 30, horizon: 30, defaultLeadTime: 0 }, makeConn())
  assert.deepEqual(Array.from(res.list.map(r => r.productId)), [11, 10])

  const p10 = res.list.find(r => r.productId === 10)
  assert.equal(p10.netRequirement, 9)
  assert.equal(p10.otherWarehouseAvailable, 9)
  assert.equal(p10.coveredByOtherWarehouses, true)
  assert.deepEqual(Array.from(p10.otherWarehouseStock.map(w => ({ id: w.warehouseId, available: w.available }))), [
    { id: 3, available: 7 },
    { id: 2, available: 2 },
  ])

  const p11 = res.list.find(r => r.productId === 11)
  assert.equal(p11.netRequirement, 9)
  assert.equal(p11.otherWarehouseAvailable, 3)
  assert.equal(p11.coveredByOtherWarehouses, false)
})
