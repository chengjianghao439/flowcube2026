'use strict'

// Real routes, services and ExcelJS parsing; only database/auth/stock dependencies
// are stubbed in ordinary CI. The explicit owned-MySQL branch below additionally
// proves migration DDL; it never reads an environment file or uses the app pool.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')

function load(relative, stubs) {
  const filename = path.join(root, relative)
  const localRequire = createRequire(filename)
  const module_ = { exports: {} }
  // ExcelJS checks Array identity while building templates, so execute in the
  // current realm and inject require without evaluating database dependencies.
  const execute = vm.runInThisContext(`(function(require, module) { ${fs.readFileSync(filename, 'utf8')}\n})`, { filename })
  execute(id => Object.hasOwn(stubs, id) ? stubs[id] : localRequire(id), module_)
  return module_.exports
}

const noop = () => {}
const permission = value => Object.assign(noop.bind(null), { permission: value })
function routes(kind) {
  return load(`backend/src/modules/${kind}/${kind}.routes.js`, {
    [`./${kind}.controller`]: new Proxy({}, { get: () => noop }),
    '../../middleware/auth': { authMiddleware: noop, requirePermission: permission },
    '../../config/db': { pool: {} },
    '../../utils/codeGenerator': { generateMasterCode: noop },
  })
}
function parse(router, method, body) {
  const route = router.stack.find(l => l.route?.path === (method === 'post' ? '/' : '/:id') && l.route.methods[method]).route
  const req = { body }; let error
  route.stack[1].handle(req, {}, e => { error = e })
  if (error) throw error
  return req.body
}

const astral = '𠮷'
const full = { name: astral.repeat(100), contact: astral.repeat(50), phone: '+86 (010) 1234-5678', address: astral.repeat(200), remark: astral.repeat(500) }
for (const kind of ['customers', 'suppliers']) {
  const router = routes(kind)
  for (const method of ['post', 'put']) {
    test(`${kind} ${method}: accepts and trims full Unicode profile without changing finance fields`, () => {
      const input = Object.fromEntries(Object.entries(full).map(([k, v]) => [k, `  ${v}  `]))
      const parsed = parse(router, method, { ...input, settlementType: 2, paymentTermsDays: 60, creditLimit: 0, leadTimeDays: 7, isActive: false })
      for (const [field, value] of Object.entries(full)) assert.equal(parsed[field], value)
      assert.equal(parsed.settlementType, 2); assert.equal(parsed.paymentTermsDays, 60)
      if (method === 'put') assert.equal(parsed.isActive, false)
      if (kind === 'customers') assert.equal(parsed.creditLimit, 0)
      else assert.equal(parsed.leadTimeDays, 7)
    })
    test(`${kind} ${method}: rejects one character over each limit and whitespace-only name`, () => {
      for (const [field, limit] of Object.entries({ name: 100, contact: 50, phone: 30, address: 200, remark: 500 })) {
        assert.throws(() => parse(router, method, { name: '测试企业', [field]: (field === 'phone' ? '1' : astral).repeat(limit + 1), isActive: true }),
          error => error.issues?.some(i => i.path[0] === field && i.message.includes(String(limit))))
      }
      assert.throws(() => parse(router, method, { name: '  \t  ', isActive: true }), error => error.issues?.some(i => i.path[0] === 'name'))
    })
    test(`${kind} ${method}: accepts landline/30 digits/blank and rejects unapproved telephone symbols`, () => {
      for (const phone of ['', '   ', '010-12345678', '1'.repeat(30), '+86 (010) 1234-5678']) {
        assert.equal(parse(router, method, { name: '测试企业', phone, isActive: true }).phone, phone.trim())
      }
      for (const phone of ['01012345678转2', '01012345678x2', '123/456', '123\t456', '１２３']) {
        assert.throws(() => parse(router, method, { name: '测试企业', phone, isActive: true }), error => error.issues?.some(i => i.path[0] === 'phone'))
      }
      assert.throws(() => parse(router, method, { name: '企业\ud800', isActive: true }), error => error.issues?.some(i => i.path[0] === 'name'))
    })
  }
  test(`${kind}: original create/update/delete permissions remain attached`, () => {
    const localRequire = createRequire(path.join(root, `backend/src/modules/${kind}/${kind}.routes.js`))
    const { PERMISSIONS } = localRequire('../../constants/permissions')
    const prefix = kind === 'customers' ? 'CUSTOMER' : 'SUPPLIER'
    for (const [method, action] of [['post', 'CREATE'], ['put', 'UPDATE'], ['delete', 'DELETE']]) {
      const route = router.stack.find(l => l.route?.methods[method]).route
      assert.equal(route.stack[0].handle.permission, PERMISSIONS[`${prefix}_${action}`])
    }
  })
  test(`${kind} service: rejects profile before DB access; stores full normalized identity and preserves duplicate/soft-delete rules`, async () => {
    const calls = []; let duplicate = false
    const pool = { query: async (sql, values) => {
      calls.push({ sql, values })
      if (sql.startsWith('SELECT *')) return [[{ id: 1, name: '旧名', is_active: 1, settlement_type: 2, credit_limit: null }]]
      if (sql.startsWith('SELECT id')) return [duplicate ? [{ id: 2 }] : []]
      return [{ insertId: 9 }]
    } }
    const service = load(`backend/src/modules/${kind}/${kind}.service.js`, {
      '../../config/db': { pool }, '../../utils/codeGenerator': { generateMasterCode: async () => 'AUTOCODE' },
      '../../utils/creditExposure': { getCustomerCreditUsed: noop },
      '../../utils/warehouseScope': { scopeFilter: () => ({ sql: '', params: [] }) },
      '../../utils/saleDocumentScope': { saleDocumentScopeFilter: () => ({ sql: '', params: [] }) },
    })
    for (const write of [data => service.create(data), data => service.update(1, data)]) {
      await assert.rejects(write({ name: '名'.repeat(101) }), error => error.statusCode === 400 && error.message.includes('100'))
      assert.equal(calls.length, 0)
    }
    await service.create({ ...full, name: ` ${full.name} `, phone: ` ${full.phone} `, settlementType: 1, creditLimit: 0, paymentTermsDays: 60, leadTimeDays: 7 })
    const inserted = calls.find(c => c.sql.includes('INSERT INTO'))
    assert.equal(inserted.values[1], full.name); assert.equal(inserted.values[2], full.contact)
    assert.equal(inserted.values[3], full.phone); assert.equal(inserted.values[5], full.address); assert.equal(inserted.values[6], full.remark)
    const identity = calls.find(c => c.sql.startsWith('SELECT id'))
    assert.match(identity.sql, /deleted_at IS NULL/); assert.equal(identity.values[0], full.name)
    duplicate = true
    await assert.rejects(service.create({ name: full.name }), /名称已存在/)
    assert.equal(calls.filter(c => c.sql.includes('INSERT INTO')).length, 1)
  })
}

// 真实删除服务和事务封装，替身只模拟锁等待前后可见的引用，不连接数据库。
function deletionFixture(kind, { reference, pending = false, missing = false, failWrite = false } = {}) {
  const master = { customers: 'sale_customers', suppliers: 'supply_suppliers', warehouses: 'inventory_warehouses' }[kind]
  const events = []
  let locked = false
  async function query(sql, params, inTransaction) {
    assert.deepEqual(params, sql.includes('OR to_warehouse_id=?') ? [8, 8] : [8])
    if (sql.includes('FROM ' + master + ' WHERE')) {
      assert.match(sql, /deleted_at IS NULL/)
      locked = inTransaction && /FOR UPDATE$/.test(sql)
      events.push(locked ? 'lock' : 'read')
      return [missing ? [] : [{ id: 8 }]]
    }
    if (kind === 'warehouses' && sql.startsWith('SELECT 1 FROM user_warehouse_scope s')) {
      assert.ok(inTransaction && locked, '检查账号授权前须持有仓库主档锁')
      assert.equal(sql.replace(/\s+/g, ' '), 'SELECT 1 FROM user_warehouse_scope s JOIN sys_users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.role_id <> 1 WHERE s.warehouse_id = ? LIMIT 1')
      events.push('user_warehouse_scope')
      return [reference === 'user_warehouse_scope' ? [{ found: 1 }] : []]
    }
    const table = sql.match(/^SELECT 1 FROM (\w+) WHERE /)?.[1]
    if (table) {
      events.push(table)
      if (table === 'sale_order_items') assert.match(sql, /WHERE warehouse_id=\? LIMIT 1/)
      if (table === 'stock_init_batches') assert.match(sql, /WHERE warehouse_id=\? AND status IN \(1, 2, 5, 6\) AND deleted_at IS NULL LIMIT 1$/)
      if (kind === 'suppliers') {
        if (table === 'payment_records' || table === 'payment_receipts') assert.match(sql, / WHERE type=1 AND party_id=\? LIMIT 1$/)
        else if (table === 'kit_definitions' || table === 'product_items') assert.match(sql, / WHERE supplier_id=\? AND deleted_at IS NULL LIMIT 1$/)
        else assert.match(sql, / WHERE supplier_id=\? LIMIT 1$/)
      }
      return [table === reference && (!pending || locked && inTransaction) ? [{ found: 1 }] : []]
    }
    assert.ok(sql.startsWith('UPDATE ' + master + ' SET deleted_at'))
    assert.match(sql, /WHERE id\s*=\s*\? AND deleted_at IS NULL/)
    events.push(inTransaction ? 'write' : 'outside')
    if (failWrite) throw new Error('模拟写入失败')
    return [{ affectedRows: 1 }]
  }
  const conn = {
    beginTransaction: async () => events.push('begin'),
    query: (sql, params) => query(sql, params, true),
    commit: async () => events.push('commit'),
    rollback: async () => events.push('rollback'),
    release: () => events.push('release'),
  }
  const pool = { getConnection: async () => conn, query: (sql, params) => query(sql, params, false) }
  const service = load('backend/src/modules/' + kind + '/' + kind + '.service.js', {
    '../../config/db': { pool }, '../../utils/codeGenerator': { generateMasterCode: noop },
  })
  return { remove: (scope = [8]) => service.softDelete(8, scope), events }
}

for (const [kind, reference] of [
  ['customers', 'sale_orders'], ['suppliers', 'purchase_orders'], ['warehouses', 'sale_orders'],
  ['warehouses', 'sale_order_items'], ['warehouses', 'purchase_orders'], ['warehouses', 'stock_init_batches'],
]) {
  test(kind + ' 删除等待前笔业务提交后能看到 ' + reference + ' 引用', async () => {
    const f = deletionFixture(kind, { reference, pending: true })
    await assert.rejects(f.remove(), e => e.statusCode === 409 && /禁止删除/.test(e.message))
    assert.deepEqual(f.events.slice(0, 2), ['begin', 'lock'])
    assert.deepEqual(f.events.slice(-3), [reference, 'rollback', 'release'])
  })
}
test('仓库仍用于非管理员账号授权时禁止删除，仓库主档锁内复查后回滚释放', async () => {
  const linked = deletionFixture('warehouses', { reference: 'user_warehouse_scope' })
  await assert.rejects(linked.remove(), e => e.statusCode === 409 && e.code === 'WAREHOUSE_IN_USER_SCOPE')
  assert.deepEqual(linked.events.slice(0, 2), ['begin', 'lock'])
  assert.deepEqual(linked.events.slice(-3), ['user_warehouse_scope', 'rollback', 'release'])
  assert.ok(!linked.events.includes('write'))
})
test('仅销售行引用的仓库也禁止删除，越仓调用仍受原仓范围限制', async () => {
  const linked = deletionFixture('warehouses', { reference: 'sale_order_items' })
  await assert.rejects(linked.remove(), e => e.statusCode === 409)
  const denied = deletionFixture('warehouses')
  await assert.rejects(denied.remove([9]), e => e.statusCode === 403 && e.code === 'WAREHOUSE_SCOPE_DENIED')
  assert.deepEqual(denied.events, ['begin', 'lock', 'rollback', 'release'])
})
for (const kind of ['customers', 'suppliers', 'warehouses']) {
  test(kind + ' 未引用可软删，原行已删及写入失败时回滚释放', async () => {
    const unused = deletionFixture(kind)
    await unused.remove()
    if (kind === 'warehouses') assert.equal(unused.events.at(-4), 'user_warehouse_scope')
    assert.deepEqual(unused.events.slice(0, 2), ['begin', 'lock'])
    assert.deepEqual(unused.events.slice(-3), ['write', 'commit', 'release'])
    const missing = deletionFixture(kind, { missing: true })
    await assert.rejects(missing.remove(), e => e.statusCode === 404)
    assert.deepEqual(missing.events, ['begin', 'lock', 'rollback', 'release'])
    const failed = deletionFixture(kind, { failWrite: true })
    await assert.rejects(failed.remove(), /模拟写入失败/)
    assert.deepEqual(failed.events.slice(-3), ['write', 'rollback', 'release'])
  })
}

// 归属按供应商编号判断。已结清的应付或付款、已停用但未删除的套件也保留引用。
for (const [reference, reason] of [
  ['product_items', '商品默认供应商'], ['purchase_orders', '采购订单'],
  ['purchase_returns', '采购退货单'], ['supplier_refund_orders', '供应商退款单'],
  ['procurement_plan_items', '采购计划明细'], ['supplier_product_purchase_policies', '供应商采购包装策略'],
  ['inventory_logs', '库存流水'], ['payment_records', '应付账款'],
  ['payment_receipts', '付款'], ['kit_definitions', '套件'],
]) {
  test('供应商删除在主档锁内检查 ' + reference + ' 的最新引用', async () => {
    const f = deletionFixture('suppliers', { reference, pending: true })
    await assert.rejects(f.remove(), e => e.statusCode === 409 && e.message.includes(reason) && e.message.includes('请改为停用'))
    assert.deepEqual(f.events.slice(0, 2), ['begin', 'lock'])
    assert.deepEqual(f.events.slice(-3), [reference, 'rollback', 'release'])
    assert.ok(!f.events.includes('write') && !f.events.includes('outside'))
  })
}

// 真实保存入口，模拟已在表单打开后删除的目标 8。停用但未删的档案仍沿用原规则。
function bindingFixture(kind, {
  missing = false, replay = false, duplicate = false, resourceId = 4,
  action = 'transfer.create', currentFrom = 8,
} = {}) {
  const events = [], locks = [], replayReads = []
  const product = { id: 4, supplier_id: '7', revision: 1, cost_price: 2, allow_decimal_qty: 1 }
  const draft = { id: 4, status: 1, from_warehouse_id: '7', to_warehouse_id: '3' }
  const receipt = async (db, options) => {
    if (kind !== 'transfer' || !replay) return { replay, responseData: { id: 4 } }
    assert.equal(db, conn)
    assert.equal(options.action, 'transfer.create')
    assert.equal(options.userId, 1)
    assert.equal(options.requestKey, 'fixture-transfer-create')
    return { id: 61, requestKey: options.requestKey, action, userId: options.userId, replay, responseData: { id: 4 } }
  }
  async function query(sql, params, inTransaction) {
    if (/FROM (supply_suppliers|inventory_warehouses) WHERE/.test(sql)) {
      assert.ok(inTransaction && events[0] === 'begin')
      assert.match(sql, /deleted_at IS NULL/)
      assert.match(sql, /FOR SHARE$/)
      assert.doesNotMatch(sql, /is_active/)
      if (kind === 'products') assert.match(sql, /FROM supply_suppliers WHERE id\s*=\s*\?/)
      else assert.match(sql, /FROM inventory_warehouses WHERE id IN \(\?\).*ORDER BY id FOR SHARE/)
      const ids = params.flat()
      locks.push(ids)
      events.push('lock')
      return [ids.filter(id => !missing || id !== 8).map(id => ({ id, is_active: 0 }))]
    }
    if (sql.includes('FROM product_categories')) return [[{ id: 1 }]]
    if (sql.includes('FROM product_items')) {
      if (sql.includes('FOR UPDATE')) {
        events.push('product')
        return [[sql.includes('supplier_id') ? product : { ...product, supplier_id: undefined }]]
      }
      return [[product]]
    }
    if (kind === 'transfer' && replay && sql.includes('FROM operation_requests')) {
      assert.ok(inTransaction && events[0] === 'begin')
      assert.match(sql, /resource_type, resource_id FROM operation_requests\s+WHERE id=\? AND request_key=\? AND action=\? AND user_id <=> \? AND status=1 FOR SHARE$/)
      assert.deepEqual(params, [61, 'fixture-transfer-create', action, 1])
      replayReads.push('binding')
      return [[{ resource_type: 'transfer_order', resource_id: resourceId }]]
    }
    if (sql.includes('FROM transfer_orders')) {
      if (!replay) return [[draft]]
      assert.ok(inTransaction && events[0] === 'begin')
      assert.match(sql, /from_warehouse_id, to_warehouse_id FROM transfer_orders WHERE id = \? FOR SHARE$/)
      assert.deepEqual(params, [4])
      replayReads.push('order')
      return [[{ ...draft, from_warehouse_id: String(currentFrom) }]]
    }
    if (/FROM transfer_(order_items|discrepancies)/.test(sql)) return [[]]
    if (sql.includes('FROM warehouse_racks r')) return [[{ id: 4, warehouse_id: 8 }]]
    if (sql.includes('FROM warehouse_racks WHERE')) return [[]]
    if (sql.includes('FROM sorting_bins WHERE')) return [duplicate ? [{ id: 4 }] : []]
    if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) {
      events.push(inTransaction ? 'write' : 'outside')
      return [{ insertId: 4, affectedRows: 1 }]
    }
    throw new Error('未预期的查询 ' + sql)
  }
  const conn = {
    beginTransaction: async () => events.push('begin'), rollback: async () => events.push('rollback'),
    commit: async () => events.push('commit'), release: () => events.push('release'),
    query: (sql, params) => query(sql, params, true),
  }
  const pool = { getConnection: async () => conn, query: (sql, params) => query(sql, params, false) }
  const scope = load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } })
  const service = load('backend/src/modules/' + kind + '/' + kind + '.service.js', {
    '../../config/db': { pool }, '../../utils/warehouseScope': scope,
    './transfer.create-receipt': load('backend/src/modules/transfer/transfer.create-receipt.js', { '../../utils/warehouseScope': scope }),
    '../../utils/operationRequest': { beginCreationOperationRequest: receipt, beginOperationRequest: receipt, completeOperationRequest: noop },
    '../../utils/codeGenerator': { generateMasterCode: () => 'P', generateDailyCode: () => 'TR' },
    '../../utils/priceLevels': { loadPriceRates: noop, computeTierPrices: () => ({}) },
    '../document-activity/document-change-audit': { assertChangeRequest: noop, normalizeReason: noop, bindChangeRequest: noop },
    '../inventory/inventoryProjection': {}, '../../utils/expectedStock': {}, '../../utils/qtyPrecision': { assertQtyPrecision: noop },
    '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {}, './transfer-requests': {},
    '../../utils/statusTransition': { lockStatusRow: async () => { events.push('draft'); return draft } },
    './transfer-events.service': { TRANSFER_EVENT: {}, record: noop },
    '../fulfillment/fulfillment.refresh': { commitFulfillment: c => c.commit(), captureDimensions: noop },
    './areas': { forRack: async () => { events.push('area'); return { id: null, name: '' } } },
    '../warehouse-tasks/warehouse-tasks.sorting-bin': { autoAssignAfterCommit: async () => events.push('assign') },
  })
  return { service, events, locks, replayReads }
}
const newProduct = { name: '合成商品', categoryId: 1, unit: '件', supplierId: 8, costPrice: 2, revision: 1, isActive: true }
const transferDraft = { requestKey: 'fixture-transfer-create', fromWarehouseId: 8, toWarehouseId: 3, operator: { userId: 1 }, items: [{ productId: 4, quantity: 1 }] }
const bins = { warehouseId: 8, prefix: 'Q', from: 1, to: 2 }
for (const [kind, action, save, ids] of [
  ['products', '创建', s => s.create(newProduct), [8]],
  ['products', '更换供应商', s => s.update(4, newProduct), [8]],
  ['racks', '创建', s => s.create({ warehouseId: 8, code: 'Q' }), [8]],
  ['sorting-bins', '创建', s => s.create({ warehouseId: 8, code: 'Q' }), [8]],
  ['sorting-bins', '批建', s => s.batchCreate(bins), [8]],
  ['transfer', '创建调出', s => s.create(transferDraft), [3, 8]],
  ['transfer', '创建调入', s => s.create({ ...transferDraft, fromWarehouseId: 3, toWarehouseId: 8 }), [3, 8]],
  ['transfer', '更换调出', s => s.update(4, transferDraft), [8]],
  ['transfer', '更换调入', s => s.update(4, { ...transferDraft, fromWarehouseId: 7, toWarehouseId: 8 }), [8]],
]) {
  test(kind + ' ' + action + ' 仅在同事务锁住新引用后才写，目标消失则回滚', async () => {
    const gone = bindingFixture(kind, { missing: true })
    await assert.rejects(save(gone.service), { statusCode: 404 })
    assert.deepEqual(gone.locks, [ids])
    assert.deepEqual(gone.events.slice(-2), ['rollback', 'release'])
    assert.ok(!gone.events.some(x => ['write', 'outside', 'assign', 'commit', 'area'].includes(x)))
    const kept = bindingFixture(kind)
    await save(kept.service)
    assert.deepEqual(kept.locks, [ids])
    assert.ok(!kept.events.includes('outside') && kept.events.indexOf('lock') < kept.events.indexOf('write'))
    if (kind === 'racks') assert.ok(kept.events.indexOf('lock') < kept.events.indexOf('area'))
    assert.deepEqual(kept.events.slice(kept.events.indexOf('commit')),
      kind === 'sorting-bins' ? ['commit', 'release', 'assign'] : ['commit', 'release'])
  })
}
test('保留原档案、内部无供应商与旧键回放不新增绑定，也不因旧档案缺失而重写', async () => {
  for (const [kind, save] of [
    ['products', s => s.update(4, { ...newProduct, supplierId: 7 })],
    ['products', s => s.create({ ...newProduct, supplierId: null })],
    ['products', s => s.update(4, { ...newProduct, supplierId: undefined })],
    ['transfer', s => s.update(4, { ...transferDraft, fromWarehouseId: 7 })],
  ]) {
    const f = bindingFixture(kind, { missing: true })
    await save(f.service)
    assert.deepEqual(f.locks, [])
    assert.ok(f.events.includes('commit'))
  }
  for (const kind of ['products', 'transfer']) {
    const f = bindingFixture(kind, { missing: true, replay: true })
    const result = kind === 'products' ? await f.service.update(4, newProduct) : await f.service.create(transferDraft)
    assert.equal(result.id, 4)
    assert.deepEqual(f.locks, [])
    assert.deepEqual(f.events, kind === 'products' ? ['begin', 'product', 'rollback', 'release'] : ['begin', 'rollback', 'release'])
    assert.deepEqual(f.replayReads, kind === 'transfer' ? ['binding', 'order'] : [])
  }
})
test('调拨创建重试独立核对绑定和原调拨单，不用响应正文自证或另写主档', async () => {
  const hashed = 'transfer.create.0123456789abcdef'
  for (const [options, visibleWarehouse, code, reads] of [
    [{ resourceId: 5 }, 8, 'TRANSFER_CREATE_RECEIPT_INVALID', ['binding']],
    [{ currentFrom: 7 }, 3, 'TRANSFER_CREATE_RECEIPT_INVALID', ['binding', 'order']],
    [{ currentFrom: 7 }, 8, 'WAREHOUSE_SCOPE_DENIED', ['binding', 'order']],
    [{ currentFrom: 7, action: hashed }, 8, 'WAREHOUSE_SCOPE_DENIED', ['binding', 'order']],
  ]) {
    const f = bindingFixture('transfer', { ...options, replay: true })
    await assert.rejects(f.service.create({ ...transferDraft, scopeWarehouseIds: [visibleWarehouse] }), { code })
    assert.deepEqual(f.replayReads, reads)
    assert.deepEqual(f.events, ['begin', 'rollback', 'release'])
    assert.deepEqual(f.locks, [])
  }
  const ok = bindingFixture('transfer', { currentFrom: 7, action: hashed, replay: true })
  assert.equal((await ok.service.create({ ...transferDraft, scopeWarehouseIds: [3] })).id, 4)
  assert.deepEqual(ok.replayReads, ['binding', 'order'])
  assert.deepEqual(ok.events, ['begin', 'rollback', 'release'])
  assert.deepEqual(ok.locks, [])
})
test('版本冲突和调拨范围仍优先处理，分拣格全部重号时不新增也不触发分配', async () => {
  const item = bindingFixture('products', { missing: true })
  await assert.rejects(item.service.update(4, { ...newProduct, revision: 2 }), { code: 'PRODUCT_VERSION_CONFLICT' })
  assert.deepEqual(item.locks, [])
  const move = bindingFixture('transfer', { missing: true })
  await assert.rejects(move.service.update(4, { ...transferDraft, scopeWarehouseIds: [7] }), { code: 'WAREHOUSE_SCOPE_DENIED' })
  assert.deepEqual(move.locks, [])
  const full = bindingFixture('sorting-bins', { missing: true, duplicate: true })
  assert.deepEqual(await full.service.batchCreate(bins), [])
  assert.deepEqual(full.events.filter(x => ['assign', 'write', 'outside'].includes(x)), [])
})

function importer(importPool) {
  const calls = []; const names = new Set(); const generatedCodes = []
  const pool = importPool ?? { query: async (sql, values) => {
    calls.push({ sql, values })
    if (sql.startsWith('SELECT id')) return [sql.includes('name=?') && names.has(values[0]) ? [{ id: 1 }] : []]
    if (sql.includes('INSERT INTO')) names.add(values[1])
    return [{ insertId: calls.length }]
  }, getConnection: async () => ({
    query: (...args) => pool.query(...args),
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
  }) }
  return { calls, generatedCodes, service: load('backend/src/modules/import/import.service.js', {
    '../../utils/warehouseScope': load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } }),
    './import.stock-init': { stageStockImportRow() { throw Error('往来单位导入不得写入期初库存批次') } },
    './stockImportBatches': load('backend/src/modules/import/stockImportBatches.js', { '../../config/db': { pool } }),
    '../../config/db': { pool }, '../../utils/codeGenerator': { generateMasterCode: async () => { generatedCodes.push('AUTOCODE'); return 'AUTOCODE' } },
    '../../engine/inventoryEngine': {}, '../../engine/containerEngine': {},
  }) }
}
const csv = rows => Buffer.from(rows.map(row => row.map(v => `"${String(v ?? '').replaceAll('"', '""')}"`).join(',')).join('\n'))
async function xlsx(rows) {
  const localRequire = createRequire(path.join(root, 'backend/src/modules/import/import.service.js'))
  const ExcelJS = localRequire('exceljs')
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('资料导入').addRows(rows)
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
for (const [format, encode] of [['CSV', csv], ['XLSX', xlsx]]) {
  test(`商品 ${format} 导入逐行锁住预读的供应商编号，删除后跳过该行，保留空值与停用档案`, async () => {
    const events = []
    const f = importer({
      async query(sql) {
        assert.equal(sql, 'SELECT id, code, name FROM supply_suppliers WHERE deleted_at IS NULL')
        events.push('map')
        return [[{ id: 11, name: '旧供方', code: 'S11' }, { id: 12, name: '保留', code: 'S12' }]]
      },
      async getConnection() {
        return {
          async beginTransaction() { events.push('begin') },
          async query(sql, args) {
            if (sql === 'SELECT id FROM supply_suppliers WHERE id=? AND deleted_at IS NULL FOR SHARE') {
              events.push(`supplier:${args[0]}:codes:${f.generatedCodes.length}`)
              return [args[0] === 12 ? [{ id: 12, is_active: 0 }] : []]
            }
            if (sql.startsWith('INSERT INTO product_items')) {
              events.push('item:' + args[4])
              return [{ insertId: 45 }]
            }
            assert.match(sql, /^INSERT INTO product_units/)
            events.push('unit')
            return [{}]
          },
          async commit() { events.push('commit') },
          async rollback() { events.push('rollback') },
          release() { events.push('release') },
        }
      },
    })
    const row = (supplier, code) => [code, '件', '型号', '原色', '', 1, 2, '', '', '', '', supplier, code]
    const fileBuffer = await encode([
      ['商品名称', '单位', '型号', '颜色', '货号', '进价', '价格A', '价格B', '价格C', '价格D', '分类', '供应商', '条码'],
      row('', 'P1'), row('旧供方', 'P2'), row('S12', 'P3'), row('S11', 'P4'),
    ])
    const { data } = await f.service.importProducts({ fileBuffer })
    assert.deepEqual(data, { success: 2, skip: 0, errors: ['第3行：供应商「旧供方」不存在', '第5行：供应商「S11」不存在'] })
    assert.deepEqual(events, [
      'map', 'begin', 'item:null', 'unit', 'commit', 'release',
      'begin', 'supplier:11:codes:2', 'rollback', 'release',
      'begin', 'supplier:12:codes:2', 'item:12', 'unit', 'commit', 'release',
      'begin', 'supplier:11:codes:4', 'rollback', 'release',
    ])
    assert.equal(f.generatedCodes.length, 4)
  })
}
for (const kind of ['Customers', 'Suppliers']) {
  const supplier = kind === 'Suppliers'
  const header = supplier ? ['编码', '名称', '联系人', '电话', '结算方式', '账期', '提前期', '地址'] : ['编码', '名称', '联系人', '电话', '结算方式', '授信额度']
  const row = (name, contact = full.contact, phone = full.phone, address = full.address) => supplier
    ? ['', name, contact, phone, '1', 60, 7, address]
    : ['', name, contact, phone, '1', 0, address]
  for (const [format, encode] of [['CSV', csv], ['XLSX', xlsx]]) {
    test(`import${kind} ${format}: validates every nonempty row and keeps source row numbers after true blanks`, async () => {
      const only = (column, value) => {
        const cells = Array(supplier ? 8 : 7).fill('')
        cells[column] = value
        return cells
      }
      const incomplete = [only(2, '仅联系人'), only(3, '010-12345678'), only(supplier ? 7 : 6, '仅地址'), only(4, '2'), only(5, 0), only(0, 0)]
      const blank = Array(supplier ? 8 : 7).fill(' \t ')
      const invalid = importer()
      const invalidResult = await invalid.service[`import${kind}`]({ fileBuffer: await encode([header, [], blank, ...incomplete]) })
      assert.equal(invalidResult.data.success, 0)
      assert.equal(invalidResult.data.errors.length, 6, 'each partial/zero-valued row must report missing name')
      for (let i = 0; i < 6; i++) assert.match(invalidResult.data.errors[i], new RegExp(`^第${i + 4}行：.*名称.*不能为空`))
      assert.equal(invalid.calls.length, 0, 'invalid rows do not reach duplicate queries or INSERT')
      assert.equal(invalid.generatedCodes.length, 0, 'invalid rows are never numbered')

      const mixed = importer()
      const legal = row('空行后的合法企业', '', '')
      const result = await mixed.service[`import${kind}`]({ fileBuffer: await encode([header, [], blank, ...incomplete, legal, [], legal]) })
      assert.equal(result.data.success, 1)
      assert.equal(result.data.errors.length, 7)
      for (let i = 0; i < 6; i++) assert.match(result.data.errors[i], new RegExp(`^第${i + 4}行：.*名称.*不能为空`))
      assert.match(result.data.errors[6], /^第12行：.*名称.*已存在/)
      assert.equal(mixed.calls.filter(c => c.sql.includes('INSERT INTO')).length, 1)
      assert.ok(mixed.calls.filter(c => c.sql.startsWith('SELECT id')).every(c => c.values[0] === '空行后的合法企业'))
      assert.equal(mixed.generatedCodes.length, 1)
    })
  }
  test(`import${kind}: retains complete identity, contact, phone and address; old columns stay compatible`, async () => {
    const { calls, service } = importer()
    const result = await service[`import${kind}`]({ fileBuffer: csv([header, row(` ${full.name} `), row(`${'企业'.repeat(15)}甲`), row(`${'企业'.repeat(15)}乙`), row('旧模板客户', '', '').slice(0, header.length)]) })
    assert.equal(result.data.success, 4); assert.equal(result.data.errors.length, 0)
    const writes = calls.filter(c => c.sql.includes('INSERT INTO'))
    const write = writes[0]
    assert.equal(write.values[1], full.name); assert.equal(write.values[2], full.contact); assert.equal(write.values[3], full.phone)
    const columns = write.sql.slice(write.sql.indexOf('(') + 1, write.sql.indexOf(')')).split(',').map(s => s.trim())
    assert.equal(write.values[columns.indexOf('address')], full.address)
    assert.equal(writes[1].values[1], '企业'.repeat(15) + '甲'); assert.equal(writes[2].values[1], '企业'.repeat(15) + '乙')
    assert.ok(calls.filter(c => c.sql.startsWith('SELECT id')).every(c => c.sql.includes('deleted_at IS NULL')))
  })
  test(`import${kind}: reports original row and field; invalid rows are never truncated, queried or numbered`, async () => {
    const { calls, service } = importer()
    const result = await service[`import${kind}`]({ fileBuffer: csv([header, [], row('名'.repeat(101)), row('联系人超长', '人'.repeat(51)), row('电话超长', '', '1'.repeat(31)), row('电话非法', '', '123x456'), row('地址超长', '', '', '址'.repeat(201))]) })
    assert.equal(result.data.success, 0); assert.equal(calls.length, 0)
    for (const [i, field] of ['名称', '联系人', '电话', '电话', '地址'].entries()) assert.match(result.data.errors[i], new RegExp(`第${i + 3}行：.*${field}`))
  })
  test(`import${kind}: identical full identity stays duplicate and invalid settlement remains strict`, async () => {
    const { calls, service } = importer()
    const invalid = row('结算错误'); invalid[4] = '01'
    const result = await service[`import${kind}`]({ fileBuffer: csv([header, row(full.name), row(full.name), invalid]) })
    assert.equal(result.data.success, 1); assert.match(result.data.errors[0], /第3行：.*名称.*已存在/)
    assert.match(result.data.errors[1], /第4行：.*结算方式/)
    assert.equal(calls.filter(c => c.sql.includes('INSERT INTO')).length, 1)
  })
}

test('customer template appends optional address after the original six columns', async () => {
  const { service } = importer()
  const localRequire = createRequire(path.join(root, 'backend/src/modules/import/import.service.js'))
  const ExcelJS = localRequire('exceljs')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load((await service.buildCustomerTemplate()).buffer)
  assert.deepEqual(workbook.worksheets[0].getRow(1).values.slice(1), ['客户编码', '客户名称*', '联系人', '电话', '结算方式(现结/1/月结/2；空=月结)', '授信额度', '地址（选填）'])
})

test('migration widens only known profile bottlenecks and is conditional/idempotent', () => {
  const filename = path.join(root, 'backend/src/database/278_party_profile_capacity.sql')
  assert.ok(fs.existsSync(filename), 'original capacity migration 278 remains present')
  const source = fs.readFileSync(filename, 'utf8').replace(/^\s*--.*$/gm, '')
  assert.match(source, /information_schema\.COLUMNS/i)
  for (const table of ['sale_customers', 'supply_suppliers', 'sale_credit_overrides']) assert.ok(source.includes(table))
  assert.match(source, /CHARACTER_MAXIMUM_LENGTH\s*=\s*20/i)
  assert.match(source, /CHARACTER_MAXIMUM_LENGTH\s*=\s*80/i)
  assert.match(source, /MODIFY COLUMN `phone` VARCHAR\(30\)/i)
  assert.match(source, /MODIFY COLUMN `customer_name` VARCHAR\(100\)/i)
  assert.doesNotMatch(source, /\b(UPDATE|DELETE|DROP|TRUNCATE)\b/i)
  const { splitSqlStatements } = require('../backend/src/database/sqlStatements')
  const statements = splitSqlStatements(source)
  assert.equal(statements.length, 12, 'each conditional DDL has SET/PREPARE/EXECUTE/DEALLOCATE')
  // A metadata plan stub verifies the emitted known-shape condition and replay.
  // This does not execute SQL or stand in for MySQL migration acceptance.
  const run = columns => {
    const altered = []
    for (let i = 0; i < statements.length; i += 4) {
      const condition = statements[i]
      assert.match(condition, /TABLE_SCHEMA = DATABASE\(\)/)
      const table = condition.match(/TABLE_NAME = '([^']+)'/)[1]
      const column = condition.match(/COLUMN_NAME = '([^']+)'/)[1]
      const expected = Number(condition.match(/CHARACTER_MAXIMUM_LENGTH = (\d+)/)[1])
      const ddl = condition.match(/, '((?:[^']|'')*)', 'SELECT 1'\)$/)[1].replaceAll("''", "'")
      const length = Number(ddl.match(/VARCHAR\((\d+)\)/)[1])
      const key = `${table}.${column}`
      assert.match(statements[i + 1], /^PREPARE party_profile_stmt FROM @party_profile_sql$/)
      assert.equal(statements[i + 2], 'EXECUTE party_profile_stmt')
      assert.equal(statements[i + 3], 'DEALLOCATE PREPARE party_profile_stmt')
      if (columns[key] === expected) { columns[key] = length; altered.push(key) }
    }
    return altered
  }
  const known = { 'sale_customers.phone': 20, 'supply_suppliers.phone': 20, 'sale_credit_overrides.customer_name': 80 }
  assert.equal(run(known).length, 3)
  assert.deepEqual(Object.values(known), [30, 30, 100])
  assert.equal(run(known).length, 0, 'replay emits no DDL')
  assert.equal(run({ 'sale_customers.phone': 40, 'supply_suppliers.phone': 10, 'sale_credit_overrides.customer_name': 150 }).length, 0, 'unknown shapes are not shrunk or rewritten')
})

const phone281File = path.join(root, 'backend/src/database/281_party_phone_capacity_known_legacy.sql')
function assertPhone281Contract(source) {
  const { splitSqlStatements } = require('../backend/src/database/sqlStatements')
  const statements = splitSqlStatements(source.replace(/^\s*--.*$/gm, ''))
  assert.equal(statements.length, 8)
  const targets = []
  for (let i = 0; i < statements.length; i += 4) {
    const sql = statements[i]
    targets.push(sql.match(/TABLE_NAME = '([^']+)'/)?.[1])
    for (const pattern of [/TABLE_SCHEMA = DATABASE\(\)/, /COLUMN_NAME = 'phone'/, /DATA_TYPE = 'varchar'/,
      /CHARACTER_MAXIMUM_LENGTH = 11/, /IS_NULLABLE = 'YES'/, /COLUMN_DEFAULT IS NULL/,
      /EXTRA = ''/, /GENERATION_EXPRESSION = ''/, /CHARACTER_SET_NAME REGEXP '\^\[A-Za-z_\]\[A-Za-z0-9_\]\*\$'/,
      /COLLATION_NAME REGEXP '\^\[A-Za-z_\]\[A-Za-z0-9_\]\*\$'/,
      /VARCHAR\(30\) CHARACTER SET `/, /CHARACTER_SET_NAME/, /COLLATION_NAME/, /QUOTE\(COLUMN_COMMENT\)/,
      /NO_BACKSLASH_ESCAPES/, /REPLACE\(COLUMN_COMMENT, CHAR\(39\), CONCAT\(CHAR\(39\), CHAR\(39\)\)\)/]) assert.match(sql, pattern)
    assert.match(sql, /'SELECT 1'\)$/)
    assert.equal(statements[i + 1], 'PREPARE party_phone_281_stmt FROM @party_phone_281_sql')
    assert.equal(statements[i + 2], 'EXECUTE party_phone_281_stmt')
    assert.equal(statements[i + 3], 'DEALLOCATE PREPARE party_phone_281_stmt')
  }
  assert.deepEqual(targets, ['sale_customers', 'supply_suppliers'])
  assert.doesNotMatch(source, /\b(?:UPDATE|DELETE|DROP|TRUNCATE)\b/i)
  return statements
}
test('281 repairs exactly the verified nullable 11-character phone shapes and preserves metadata', () => {
  assert.ok(fs.existsSync(phone281File), 'add 281 after verified maximum 280; do not change executed 278')
  assertPhone281Contract(fs.readFileSync(phone281File, 'utf8'))
})
test('281 contract rejects removing shape, metadata or SQL-mode guards', () => {
  const source = fs.readFileSync(phone281File, 'utf8')
  for (const change of [s => s.replace('CHARACTER_MAXIMUM_LENGTH = 11', 'CHARACTER_MAXIMUM_LENGTH = 20'),
    s => s.replace("AND IS_NULLABLE = 'YES'", ''), s => s.replace('AND COLUMN_DEFAULT IS NULL', ''),
    s => s.replace("AND EXTRA = ''", ''), s => s.replace('QUOTE(COLUMN_COMMENT)', "QUOTE('fixed comment')"),
    s => s.replace('NO_BACKSLASH_ESCAPES', 'OTHER_MODE'), s => s.replace('COLLATION_NAME REGEXP', 'COLLATION_NAME LIKE')]) {
    const changed = change(source)
    assert.notEqual(changed, source)
    assert.throws(() => assertPhone281Contract(changed))
  }
})

// The existing --go-live runner enables this branch in CI and locally. Positive
// live-runner/UUID/container/volume/port ownership is mandatory before scratch
// creation, every fixture rebuild and exact scratch deletion. Ordinary tests
// remain offline; a caller-supplied test database name alone cannot enable DDL.
if (process.env.FLOWCUBE_PARTY_PROFILE_MYSQL_PROOF === '1') test('owned MySQL executes real 278/281, preserving data and all non-capacity metadata', async t => {
  const { randomBytes } = require('node:crypto')
  const backendRequire = createRequire(path.join(root, 'backend/package.json'))
  const mysql = backendRequire('mysql2/promise')
  const { assertOwnedRepairInstance } = require('./helpers/repairInstanceOwnership')
  const { assertSqlIdentifier } = require('../backend/src/utils/sqlIdentifier')
  const { splitSqlStatements } = require('../backend/src/database/sqlStatements')
  const config = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, database: process.env.DB_NAME, charset: 'utf8mb4' }
  assert.equal(process.env.NODE_ENV, 'test')
  assert.equal(config.host, '127.0.0.1')
  assert.ok(Number.isSafeInteger(config.port) && config.port > 0 && ![3306, 3307].includes(config.port))
  assert.match(config.database || '', /^flowcube_[a-zA-Z0-9_]+_test$/)
  const admin = await mysql.createConnection(config)
  const scratch = assertSqlIdentifier('flowcube_phone281_' + randomBytes(12).toString('hex') + '_test', 'owned scratch schema')
  let fixture, created = false
  const guard = () => assertOwnedRepairInstance(admin, { config })
  try {
    const owner = await guard()
    const [present] = await admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [scratch])
    assert.equal(present.length, 0, 'fresh random scratch schema must not exist')
    await admin.query(`CREATE DATABASE \`${scratch}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
    created = true
    fixture = await mysql.createConnection({ ...config, database: scratch })
    const [[identity]] = await fixture.query('SELECT @@server_uuid AS serverUuid')
    assert.equal(identity.serverUuid, owner.serverUuid)
    const [[initialMode]] = await fixture.query('SELECT @@SESSION.sql_mode AS sqlMode')
    const source281 = fs.readFileSync(phone281File, 'utf8')
    const source278 = fs.readFileSync(path.join(root, 'backend/src/database/278_party_profile_capacity.sql'), 'utf8')
    const execute = async source => { for (const sql of splitSqlStatements(source)) await fixture.query(sql) }
    const metadata = async () => (await fixture.query("SELECT TABLE_NAME AS tableName,COLUMN_NAME AS name,COLUMN_TYPE AS type,IS_NULLABLE AS nullable,COLUMN_DEFAULT AS defaultValue,CHARACTER_SET_NAME AS charset,COLLATION_NAME AS collation,COLUMN_COMMENT AS comment,EXTRA AS extra,GENERATION_EXPRESSION AS generation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('phone','customer_name') ORDER BY TABLE_NAME,COLUMN_NAME"))[0].map(r => ({ ...r }))
    const tables = ['sale_customers', 'supply_suppliers']
    const cases = [
      { name: 'known 11 default mode', definition: 'VARCHAR(11) NULL DEFAULT NULL', expected: 30, narrow: true },
      { name: 'known 11 NO_BACKSLASH_ESCAPES', definition: 'VARCHAR(11) NULL DEFAULT NULL', expected: 30, narrow: true, noBackslash: true },
      { name: 'known 11 retains different column charset', definition: 'VARCHAR(11) NULL DEFAULT NULL', expected: 30, narrow: true, charset: 'latin1', collation: 'latin1_bin' },
      { name: 'original 20 uses 278 then 281 no-op', definition: 'VARCHAR(20) NULL DEFAULT NULL', expected: 30, old: true },
      { name: 'already 30 remains exact', definition: 'VARCHAR(30) NULL DEFAULT NULL', expected: 30 },
      { name: 'unknown 40 remains exact', definition: 'VARCHAR(40) NULL DEFAULT NULL', expected: 40 },
      { name: 'unknown 10 remains exact', definition: 'VARCHAR(10) NULL DEFAULT NULL', expected: 10 },
      { name: 'unknown nonnullable 11 remains exact', definition: 'VARCHAR(11) NOT NULL', expected: 11 },
      { name: 'unknown non-NULL default remains exact', definition: "VARCHAR(11) NULL DEFAULT '123'", expected: 11 },
      { name: 'unknown CHAR remains exact', definition: 'CHAR(11) NULL DEFAULT NULL', expected: 11 },
      { name: 'unknown generated 11 remains exact', definition: "VARCHAR(11) GENERATED ALWAYS AS ('12345678901') VIRTUAL", expected: 11, generated: true },
    ]
    for (const scenario of cases) await t.test(scenario.name, async () => {
      await guard()
      await fixture.query('SET SESSION sql_mode=?', [initialMode.sqlMode])
      for (const table of [...tables, 'sale_credit_overrides', 'unrelated_parties']) {
        assertSqlIdentifier(table, 'owned fixture table')
        await fixture.query(`DROP TABLE IF EXISTS \`${table}\``)
      }
      for (const table of tables) {
        const comment = scenario.old ? (table === 'supply_suppliers' ? '联系电话' : '') : "仅本批'电话\\Unicode联系𠮷"
        const collation = scenario.collation || (scenario.old ? 'utf8mb4_unicode_ci' : 'utf8mb4_bin')
        const charset = scenario.charset || 'utf8mb4'
        assertSqlIdentifier(charset, 'owned fixture charset')
        assertSqlIdentifier(collation, 'owned fixture collation')
        const definition = scenario.definition.replace(/^(VARCHAR|CHAR)\(\d+\)/, '$& CHARACTER SET ' + charset + ' COLLATE ' + collation)
        await fixture.query(`CREATE TABLE \`${table}\` (id INT PRIMARY KEY, phone ${definition} COMMENT ${fixture.escape(comment)}) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
        if (scenario.generated) await fixture.query(`INSERT INTO \`${table}\` (id) VALUES (1)`)
        else await fixture.query(`INSERT INTO \`${table}\` (id,phone) VALUES (1,?)`, ['1234567890'])
      }
      await fixture.query('CREATE TABLE sale_credit_overrides (customer_name VARCHAR(80) NOT NULL) DEFAULT CHARSET=utf8mb4')
      await fixture.query('CREATE TABLE unrelated_parties (phone VARCHAR(11) NULL DEFAULT NULL) DEFAULT CHARSET=utf8mb4')
      if (scenario.noBackslash) await fixture.query('SET SESSION sql_mode=?', [initialMode.sqlMode + ',NO_BACKSLASH_ESCAPES'])
      if (scenario.old) await execute(source278)
      const before = await metadata()
      if (scenario.narrow) {
        await execute(source278)
        assert.deepEqual((await metadata()).filter(r => tables.includes(r.tableName)), before.filter(r => tables.includes(r.tableName)), '278 does not repair the observed 11-character phone shape')
        for (const table of tables) await assert.rejects(fixture.query(`INSERT INTO \`${table}\` (id,phone) VALUES (99,?)`, ['1'.repeat(30)]), e => e.code === 'ER_DATA_TOO_LONG')
      }
      const baseline = await metadata()
      await execute(source281)
      const after = await metadata()
      const expected = baseline.map(row => tables.includes(row.tableName) && scenario.narrow ? { ...row, type: 'varchar(30)' } : row)
      assert.deepEqual(after, expected, '281 changes only known 11 capacity; charset/default/comment/extra and other tables remain exact')
      await execute(source281)
      assert.deepEqual(await metadata(), after, 'replay changes no metadata')
      for (const table of tables) {
        const [rows] = await fixture.query(`SELECT phone FROM \`${table}\` WHERE id=1`)
        assert.equal(rows[0].phone, scenario.generated ? '12345678901' : '1234567890')
        if (scenario.expected === 30) {
          await fixture.query(`INSERT INTO \`${table}\` (id,phone) VALUES (99,?)`, ['1'.repeat(30)])
          const [[saved]] = await fixture.query(`SELECT phone FROM \`${table}\` WHERE id=99`)
          assert.equal(saved.phone, '1'.repeat(30))
        }
      }
    })
  } finally {
    try {
      if (fixture) await fixture.end()
      if (created) {
        await guard()
        await admin.query(`DROP DATABASE \`${scratch}\``)
        const [remaining] = await admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [scratch])
        assert.equal(remaining.length, 0, 'only this exact owned scratch schema is deleted')
        t.diagnostic('Owned scratch schema removed and absence verified; container/volume teardown belongs to the live runner')
      }
    } finally { await admin.end() }
  }
})

test('master/order/credit/party exports preserve full names and opt into wrapping without changing row values', async () => {
  const filename = 'backend/src/modules/export/export.service.js'
  const source = fs.readFileSync(path.join(root, filename), 'utf8')
  const profile = { id: 1, code: 'TEST', ...full, customerName: full.name, partyName: full.name, totalAmount: 7, settlementTypeName: '月结', paymentTermsDays: 60, leadTimeDays: 7, isActive: true, creditLimit: 0 }
  const stubs = {
    '../../config/db': { pool: {
      query: async sql => sql === 'SELECT NOW() AS validityAt'
        ? [[{ validityAt: '2026-12-01 09:00:00' }]]
        : [[{ customer_name: full.name, supplier_name: full.name, party_name: full.name, total_amount: '7.0000', discount_amount: '0.20' }]],
    } },
    '../../utils/warehouseScope': { scopeFilter: () => ({ sql: '', params: [] }), transferScopeFilter: noop },
  }
  for (const match of source.matchAll(/require\('([^']+)'\)/g)) {
    if (match[1].startsWith('../') && !match[1].startsWith('../../')) stubs[match[1]] = { findAll: async () => ({ list: [profile], pagination: { total: 1 } }) }
  }
  const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(stubs['../../config/db'].pool)
  for (const key of ['../payments/payment-receipts.service', '../credit-overrides/credit-overrides.service']) {
    const find = stubs[key].findAll
    stubs[key].findAll = async (query, conn) => {
      snapshot.assertConnection(conn)
      if (key.includes('credit-overrides')) assert.equal(query.validityAt, '2026-12-01 09:00:00')
      return find(query, conn)
    }
  }
  stubs['../sale/sale.list-order'] = require('../backend/src/modules/sale/sale.list-order')
  stubs['../sale/sale.frozen-amounts'] = require('../backend/src/modules/sale/sale.frozen-amounts')
  stubs['../reports/reports.service'] = { reconciliationReport: async () => ({ type: 2, list: [profile], pagination: { total: 1 } }) }
  const side = { buckets: [], topParties: [{ ...profile, amount: 7, overdueAmount: 3 }] }
  stubs['../payments/payment-aging.service'] = { aging: async () => ({ receivable: side, payable: side }) }
  const service = load(filename, stubs)
  for (const name of ['getCustomersExportPayload', 'getSuppliersExportPayload']) {
    const payload = await service[name]()
    assert.equal(payload.rows[0].name, full.name); assert.equal(payload.rows[0].address, full.address)
    for (const key of ['name', 'contact', 'phone', 'address']) assert.equal(payload.columns.find(c => c.key === key).wrapText, true)
  }
  for (const name of ['getSaleExportPayload', 'getPurchaseExportPayload']) {
    const payload = await service[name]({})
    const key = name === 'getSaleExportPayload' ? 'customer_name' : 'supplier_name'
    assert.equal(payload.rows[0][key], full.name); assert.equal(payload.columns.find(c => c.key === key).wrapText, true)
    if (name === 'getSaleExportPayload') assert.equal(payload.rows[0].net_amount, 6.8)
  }
  const credit = await service.getCreditOverridesExportPayload({})
  assert.equal(credit.rows[0].customer_name, full.name)
  assert.equal(credit.columns.find(c => c.key === 'customer_name').wrapText, true)
  const transactions = await service.getFinanceTransactionsExportPayload({})
  assert.equal(transactions.rows[0].party_name, full.name)
  assert.equal(transactions.columns.find(c => c.key === 'party_name').wrapText, true)
  for (const name of ['getReconciliationExportPayload', 'getPaymentsExportPayload', 'getPaymentReceiptsExportPayload', 'getStatementsExportPayload']) {
    const payload = await service[name]({ type: 2 })
    assert.equal(payload.rows[0].partyName, full.name)
    assert.equal(payload.columns.find(c => c.key === 'partyName').wrapText, true, `${name} must wrap the complete party name`)
    if (name !== 'getPaymentReceiptsExportPayload') assert.equal(payload.rows[0].totalAmount, 7)
  }
  const aging = await service.getAgingExportPayload()
  for (const sheet of aging.sheets.slice(1)) {
    assert.equal(sheet.rows[0].partyName, full.name)
    assert.equal(sheet.columns.find(c => c.key === 'partyName').wrapText, true)
    assert.equal(sheet.rows[0].amount, '7.00')
  }
})

test('financial party-name carriers accept 100 Unicode characters while retaining original payload and permissions', async t => {
  const router = load('backend/src/modules/payments/payments.routes.js', {
    './payments.controller': new Proxy({}, { get: () => noop }),
    '../../middleware/auth': { authMiddleware: noop, requirePermission: permission },
  })
  for (const [url, fields] of [
    ['/receipts', { type: 2, amount: 1, paymentDate: '2031-01-01', accountId: 1, partyId: 7 }],
    ['/statements', { type: 2, recordIds: [1] }],
    ['/', { type: 2, orderNo: 'MANUAL', totalAmount: 1 }],
  ]) {
    await t.test(url, () => {
    const route = router.stack.find(l => l.route?.path === url && l.route.methods.post).route
    const req = { body: { ...fields, partyName: full.name } }; let error
    route.stack[1].handle(req, {}, e => { error = e })
    assert.equal(error, undefined, `${url} must carry the valid full enterprise name`)
    assert.equal(req.body.partyName, full.name)
    assert.ok(route.stack[0].handle.permission.startsWith('payment.'))
    route.stack[1].handle({ body: { ...fields, partyName: astral.repeat(101) } }, {}, e => { error = e })
    assert.ok(error?.issues?.some(i => i.path[0] === 'partyName'))
    })
  }
  await t.test('invoices', () => {
  const accounting = load('backend/src/modules/accounting/accounting.routes.js', {
    './accounting.controller': new Proxy({}, { get: () => noop }),
    '../../middleware/auth': { authMiddleware: noop, requirePermission: permission },
    '../../middleware/companyScope': { companyScope: noop },
    './finance-backfills.routes': noop,
  })
  const invoices = accounting.stack.find(l => l.regexp?.test('/invoices/') && l.handle?.stack?.some(s => s.route?.methods.put)).handle
  const route = invoices.stack.find(l => l.route?.methods.put).route
  const req = { body: { partyName: full.name } }; let error
  route.stack[1].handle(req, {}, e => { error = e })
  assert.equal(error, undefined); assert.equal(req.body.partyName, full.name)
  route.stack[1].handle({ body: { partyName: astral.repeat(101) } }, {}, e => { error = e })
  assert.ok(error?.issues?.some(i => i.path[0] === 'partyName'))
  })
})

test('客户授信允许四位、零和关闭，拒绝第五位及超出额度存储范围', () => {
  const router = routes('customers')
  for (const method of ['post', 'put']) {
    const submit = creditLimit => parse(router, method, { name: '额度合成客户', creditLimit, isActive: true })
    for (const value of [null, 0, 0.0001, 9999999999.9999]) assert.equal(submit(value).creditLimit, value)
    for (const value of [0.00001, 1.00001, 10000000000, -0.0001]) assert.throws(() => submit(value),
      error => error.issues?.some(issue => issue.path[0] === 'creditLimit'))
  }
})

test('客户授信详情在一次快照内读取额度和已用，差额精确至四位', async () => {
  const pool = { query: async sql => {
    assert.match(sql, /SELECT credit_limit FROM sale_customers/)
    return [[{ credit_limit: '0.3000' }]]
  } }
  const snapshot = require('./helpers/readSnapshotFixture').attachReadSnapshot(pool)
  const customers = load('backend/src/modules/customers/customers.service.js', {
    '../../config/db': { pool },
    '../../utils/tx': {},
    '../../utils/codeGenerator': {},
    '../../utils/creditExposure': { async getCustomerCreditUsed(conn, id) {
      snapshot.assertConnection(conn)
      assert.equal(id, 7)
      return 0.1
    } },
    '../../utils/warehouseScope': {},
    '../../utils/saleDocumentScope': {},
  })
  const credit = await customers.getCustomerCredit(7)
  assert.deepEqual(credit, { creditLimit: 0.3, used: 0.1, available: 0.2, usageRate: 33.3 })
  snapshot.assertRead()
})
