'use strict'

// Execute the real settings handlers with an in-memory connection. No database
// config or environment files are loaded. Assertions inspect writes, including
// the integer-product policy and raw input before storage/conversion rounding.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
const qtyPrecision = require('../backend/src/utils/qtyPrecision')
const AppError = require('../backend/src/utils/AppError')
const units = require('../backend/src/utils/unitConversion')
const noop = () => {}

function load(rel, mocks, tail = '') {
  const filename = path.join(root, rel)
  const localRequire = createRequire(filename)
  const module_ = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8') + tail, {
    module: module_,
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.endsWith('/qtyPrecision')) return qtyPrecision
      if (id.endsWith('/AppError')) return AppError
      if (id.endsWith('/unitConversion')) return units
      if (['express', 'zod'].includes(id) || id.endsWith('/route') || id.endsWith('/permissions')) return localRequire(id)
      return {}
    },
  }, { filename })
  return module_.exports
}

function context({ allowDecimal = true, rate = 1 } = {}) {
  const writes = []
  const conn = {
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: noop,
    async query(sql, params) {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) { writes.push({ sql, params }); return [{ affectedRows: 1 }] }
      if (sql.includes('allow_decimal_qty')) return [[{ id: 7, name: '数量策略商品', allow_decimal_qty: allowDecimal ? 1 : 0 }]]
      if (sql.includes('supply_suppliers')) return [[{ id: 8 }]]
      if (sql.includes('FROM product_items')) return [[{ id: 7, unit: '个', is_active: 1 }]]
      if (sql.includes('supplier_product_purchase_policies')) return [[]]
      if (sql.includes('FROM product_units')) return [[{ unit_name: '箱', conversion_rate: rate, unitName: '箱', conversionRate: rate }]]
      if (sql.includes('FROM procurement_plan_items')) return [[{ id: 9, product_id: 7, warehouse_id: 1, status: 1, adjusted_qty: 0 }]]
      throw new Error(`Unexpected query: ${sql}`)
    },
  }
  const mocks = { '../../config/db': { pool: { ...conn, getConnection: async () => conn } } }
  return { conn, writes, mocks }
}

function policyService(ctx) {
  return load('backend/src/modules/procurement/procurement.policies.js', {
    ...ctx.mocks, './procurement.planning': { lockPlanning: async () => {} },
  })
}
const policyInput = { productId: 7, supplierId: 8, entryUnit: '个', packMultiple: 0, minimumOrderQty: 0 }
const decimalsError = error => error.code === 'QTY_DECIMALS_EXCEEDED'
const integerError = error => error.code === 'QTY_INTEGER_REQUIRED'

test('包装策略先锁计划再核对启用供应商，主档删除先完成时不写策略', async () => {
  for (const deleted of [true, false]) {
    const ctx = context(), events = []
    const query = ctx.conn.query.bind(ctx.conn)
    ctx.conn.query = async (sql, params) => {
      if (sql.includes('FROM supply_suppliers')) {
        assert.match(sql, /WHERE id=\? AND is_active=1 AND deleted_at IS NULL/)
        assert.deepEqual([...params], [8])
        events.push('supplier')
        if (deleted && sql.endsWith('FOR SHARE')) return [[]]
      }
      return query(sql, params)
    }
    ctx.conn.beginTransaction = async () => events.push('begin')
    ctx.conn.rollback = async () => events.push('rollback')
    ctx.conn.commit = async () => events.push('commit')
    ctx.conn.release = () => events.push('release')
    const service = load('backend/src/modules/procurement/procurement.policies.js', {
      ...ctx.mocks, './procurement.planning': { lockPlanning: async conn => {
        assert.equal(conn, ctx.conn)
        events.push('planning')
      } },
    })
    const save = service.savePolicy({ ...policyInput, packMultiple: 2 })
    if (deleted) await assert.rejects(save, e => e.statusCode === 400 && e.message === '供应商不存在或已停用')
    else await save
    assert.equal(ctx.writes.length, deleted ? 0 : 1)
    assert.deepEqual(events, ['begin', 'planning', 'supplier', deleted ? 'rollback' : 'commit', 'release'])
  }
})


test('purchase policy rejects each raw overprecision field without writes', async () => {
  for (const field of ['packMultiple', 'minimumOrderQty']) {
    const ctx = context()
    await assert.rejects(() => policyService(ctx).savePolicy({ ...policyInput, [field]: 1.005 }), decimalsError)
    assert.equal(ctx.writes.length, 0)
  }
})
test('purchase policy rejects overprecision base quantity before rounding', async () => {
  const ctx = context({ rate: 1.1 })
  await assert.rejects(() => policyService(ctx).savePolicy({ ...policyInput, entryUnit: '箱', packMultiple: 0.01 }), decimalsError)
  assert.equal(ctx.writes.length, 0)
})
test('purchase policy rejects fractional input even when conversion would yield an integer base', async () => {
  const invalid = context({ allowDecimal: false, rate: 3 })
  await assert.rejects(() => policyService(invalid).savePolicy({ ...policyInput, entryUnit: '箱', packMultiple: 0.5 }), integerError)
  assert.equal(invalid.writes.length, 0)
  const valid = context({ allowDecimal: false, rate: 2 })
  await assert.rejects(() => policyService(valid).savePolicy({ ...policyInput, entryUnit: '箱', packMultiple: 0.5, minimumOrderQty: 1 }), integerError)
  assert.equal(valid.writes.length, 0)
})
test('purchase policy preserves valid decimals and unrestricted zero', async () => {
  const ctx = context()
  await policyService(ctx).savePolicy({ ...policyInput, packMultiple: 0.12, minimumOrderQty: 0 })
  assert.equal(ctx.writes[0].params[3], 0.12)
  assert.equal(ctx.writes[0].params[4], 0)
})

function stockPolicy(ctx) {
  const save = load('backend/src/modules/products/products.service.js', ctx.mocks,
    '\nmodule.exports.testStockPolicy = upsertDefaultStockPolicy\n').testStockPolicy
  return (db, productId, input) => save(db, productId, input, null)
}
test('stock settings reject each overprecision value before INSERT/DELETE', async () => {
  for (const field of ['safetyStock', 'reorderPoint']) {
    const ctx = context()
    await assert.rejects(() => stockPolicy(ctx)(ctx.conn, 7, { [field]: 0.001 }), decimalsError)
    assert.equal(ctx.writes.length, 0)
  }
})
test('stock settings honor integer product policy', async () => {
  const ctx = context({ allowDecimal: false })
  await assert.rejects(() => stockPolicy(ctx)(ctx.conn, 7, { safetyStock: 1.5 }), integerError)
  assert.equal(ctx.writes.length, 0)
})
test('stock settings preserve decimals, omitted fields and zero clear behavior', async () => {
  const ctx = context()
  const save = stockPolicy(ctx)
  await save(ctx.conn, 7, {})
  assert.equal(ctx.writes.length, 0)
  await save(ctx.conn, 7, { safetyStock: 1.25, reorderPoint: 2.5 })
  assert.equal(ctx.writes[0].params[1], 1.25)
  assert.equal(ctx.writes[0].params[2], 2.5)
  await save(ctx.conn, 7, { safetyStock: 0, reorderPoint: 0 })
  assert.match(ctx.writes[1].sql, /^DELETE/)
})

function planService(ctx, extra = {}) {
  return load('backend/src/modules/procurement/procurement.service.js', {
    ...ctx.mocks,
    './procurement.planning': { lockPlanning: async () => {} },
    '../../utils/statusTransition': { lockStatusRow: async () => ({ id: 1, status: 1 }) },
    '../../constants/documentStatusRules': { assertStatusAction: noop },
    '../../utils/warehouseScope': { assertInScope: noop },
    ...extra,
  }, '\ngetPlan = async () => ({ id: 1 })\n')
}
function planGeneration({ suppliers = [19, 7, null, 19], missing = false, replay = false } = {}) {
  const ctx = context()
  const events = []
  const list = suppliers.map((supplierId, i) => ({ productId: i + 1, warehouseId: 1, supplierId, suggestedQty: 3 }))
  const query = ctx.conn.query
  ctx.conn.query = async (sql, args) => {
    if (sql.includes('allow_decimal_qty')) {
      assert.match(sql, /ORDER BY id FOR SHARE$/)
      events.push('products')
      return [list.map(row => ({ id: row.productId, allow_decimal_qty: 0 }))]
    }
    if (sql.includes('FROM supply_suppliers')) {
      assert.match(sql, /WHERE id IN \(\?\) AND deleted_at IS NULL ORDER BY id FOR SHARE$/)
      assert.deepEqual([...args[0]], [7, 19])
      events.push('suppliers')
      return [missing ? [{ id: 7 }] : [{ id: 7 }, { id: 19 }]]
    }
    if (sql.startsWith('SELECT id, product_id, warehouse_id')) return [list.map(row => ({
      id: row.productId, product_id: row.productId, warehouse_id: row.warehouseId,
    }))]
    if (sql.startsWith('SELECT soi.order_id')) return [[]]
    if (/^INSERT/.test(sql)) {
      await query(sql, args)
      return [{ insertId: 21 }]
    }
    throw Error('Unexpected plan query: ' + sql)
  }
  ctx.conn.rollback = async () => events.push('rollback')
  ctx.conn.commit = async () => events.push('commit')
  ctx.conn.release = () => events.push('release')
  const svc = planService(ctx, {
    './procurement.planning': { lockPlanning: async conn => { assert.equal(conn, ctx.conn); events.push('planning') } },
    '../../utils/operationRequest': {
      beginCreationOperationRequest: async () => ({ replay, responseData: { id: 24 } }),
      completeOperationRequest: async () => events.push('receipt'),
    },
    './procurement.generate-receipt': { assertGenerateReplay: async () => events.push('scope') },
    '../inventory/inventory.procurement': { getProcurementPlan: async () => ({ list, params: {} }) },
    '../../utils/codeGenerator': { generateMasterCode: async () => { events.push('number'); return 'PLAN' } },
  })
  return { events, writes: ctx.writes, save: () => svc.generatePlan({ operator: { userId: 1 } }) }
}

test('备货计划批量锁定快照供应商一次，保留多商品顺序与未指定行', async () => {
  const f = planGeneration()
  assert.equal((await f.save()).id, 21)
  assert.deepEqual(f.events, ['planning', 'products', 'suppliers', 'number', 'receipt', 'commit', 'release'])
  assert.deepEqual(Array.from(f.writes[1].params[0], row => row[7]), [19, 7, null, 19])
  const empty = planGeneration({ suppliers: [null] })
  await empty.save()
  assert.deepEqual(empty.events, ['planning', 'products', 'number', 'receipt', 'commit', 'release'])
})
test('备货快照有一家供应商消失则整批不取号、不写头行或预测，旧回执仍按原范围查回', async () => {
  const f = planGeneration({ missing: true })
  await assert.rejects(f.save(), { statusCode: 404 })
  assert.equal(f.writes.length, 0)
  assert.deepEqual(f.events, ['planning', 'products', 'suppliers', 'rollback', 'release'])
  const replay = planGeneration({ missing: true, replay: true })
  assert.equal((await replay.save()).id, 24)
  assert.equal(replay.writes.length, 0)
  assert.deepEqual(replay.events, ['planning', 'scope', 'rollback', 'release'])
})
test('手工改备货供应商按编号当前读，保留停用校验与解除关联', async () => {
  for (const mode of ['deleted', 'inactive', 'active', 'clear']) {
    const ctx = context()
    const query = ctx.conn.query
    const selected = []
    ctx.conn.query = async (sql, args) => {
      if (!sql.includes('FROM supply_suppliers')) return query(sql, args)
      assert.match(sql, /WHERE id = \? AND deleted_at IS NULL FOR SHARE$/)
      selected.push(args[0])
      return [mode === 'deleted' ? [] : [{ id: 8, name: '合成供方', is_active: mode !== 'inactive', lead_time_days: 2 }]]
    }
    const service = planService(ctx, { '../../utils/backendTime': require('../backend/src/utils/backendTime') })
    const save = service.updatePlanItem(1, 9, { supplierId: mode === 'clear' ? null : 8 })
    if (mode === 'deleted' || mode === 'inactive') {
      await assert.rejects(save, { statusCode: mode === 'deleted' ? 404 : 400 })
      assert.equal(ctx.writes.length, 0)
    } else {
      await save
      assert.equal(ctx.writes.length, 1)
      if (mode === 'clear') assert.match(ctx.writes[0].sql, /supplier_id = NULL, supplier_name = NULL/)
      else assert.deepEqual(Array.from(ctx.writes[0].params).slice(0, 3), [8, '合成供方', 2])
    }
    assert.deepEqual(selected, mode === 'clear' ? [] : [8])
  }
})
test('plan adjusted quantity rejects overprecision and fractional integer products', async () => {
  for (const [qty, allowDecimal, predicate] of [[1.005, true, decimalsError], [1.5, false, integerError]]) {
    const ctx = context({ allowDecimal })
    await assert.rejects(() => planService(ctx).updatePlanItem(1, 9, { adjustedQty: qty }), predicate)
    assert.equal(ctx.writes.length, 0)
  }
})
test('plan adjusted quantity preserves legal decimal/zero values', async () => {
  for (const qty of [1.25, 0]) {
    const ctx = context()
    await planService(ctx).updatePlanItem(1, 9, { adjustedQty: qty })
    assert.equal(ctx.writes[0].params[0], qty)
  }
})

test('procurement setting routes reject more than two decimals', () => {
  const routes = load('backend/src/modules/procurement/procurement.routes.js', {
    './procurement.controller': new Proxy({}, { get: () => noop }),
    '../../middleware/auth': { authMiddleware: noop, requirePermission: () => noop },
  })
  const inputs = [
    ['/purchase-policy', { ...policyInput, packMultiple: 1.005 }],
    ['/purchase-policy', { ...policyInput, minimumOrderQty: 1.005 }],
    ['/plans/:id/items/:itemId', { adjustedQty: 1.005 }],
  ]
  for (const [url, body] of inputs) {
    const route = routes.stack.find(layer => layer.route?.path === url && layer.route.methods.put).route
    let failure
    route.stack[1].handle({ body }, {}, error => { failure = error })
    assert.ok(failure?.issues?.length, url)
  }
})

function inventoryPolicies(ctx) {
  const scope = load('backend/src/utils/warehouseScope.js', { '../config/db': ctx.mocks['../../config/db'] })
  return load('backend/src/modules/inventory/inventory.service.js', { ...ctx.mocks, '../../utils/warehouseScope': scope })
}
test('warehouse stock policies validate all raw quantities before batch writes', async () => {
  for (const field of ['safetyStock', 'reorderPoint', 'targetStock']) {
    const ctx = context()
    await assert.rejects(() => inventoryPolicies(ctx).saveStockPolicies([
      { productId: 7, warehouseId: 1, safetyStock: 1 },
      { productId: 7, warehouseId: 2, [field]: 0.005 },
    ], null), decimalsError)
    assert.equal(ctx.writes.length, 0)
  }
})
test('warehouse stock policies apply integer rules to target quantity as well', async () => {
  const ctx = context({ allowDecimal: false })
  await assert.rejects(() => inventoryPolicies(ctx).saveStockPolicies([
    { productId: 7, warehouseId: 1, targetStock: 1.5 },
  ], null), integerError)
  assert.equal(ctx.writes.length, 0)
})
test('warehouse stock policies retain decimals, target zero and default fallback deletion', async () => {
  const ctx = context()
  const result = await inventoryPolicies(ctx).saveStockPolicies([
    { productId: 7, warehouseId: 1, safetyStock: 1.25, reorderPoint: 2.5, targetStock: 3.75 },
    { productId: 7, warehouseId: 2, targetStock: 0 },
    { productId: 7, warehouseId: 0 },
  ], null)
  assert.equal(result.saved, 2)
  assert.equal(result.deleted, 1)
  assert.equal(ctx.writes[0].params[2], 1.25)
  assert.equal(ctx.writes[0].params[4], 3.75)
  assert.equal(ctx.writes[1].params[4], 0)
  assert.match(ctx.writes[2].sql, /^DELETE/)
})
