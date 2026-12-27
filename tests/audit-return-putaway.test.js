'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
function load(rel, mocks) {
  const filename = path.join(root, rel)
  const realRequire = createRequire(filename)
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : realRequire(name), console,
  }, { filename })
  return module.exports
}
function fixture({ task = {}, container = {}, location = {}, deleteBeforeLock = false, changeBeforeLock = null } = {}) {
  const taskRow = { id: 31, status: 4, warehouse_id: 2, return_type: 'sale', ...task }
  const containerRow = { id: 917, barcode: 'I000123', status: 4, warehouse_id: 2, source_ref_type: 'sale_return', source_ref_id: 31, ...container }
  const locationRow = { id: 804, code: 'LOC-A01', barcode: 'R000456', status: 1, warehouse_id: 2, ...location }
  const calls = []
  const pool = { query: async (sql, params) => {
    calls.push({ sql, params })
    if (sql.includes('FROM return_tasks')) return [[taskRow]]
    if (sql.includes('FROM return_task_items')) return [[]]
    if (sql.includes('FROM product_items')) return [[{ id: params?.[0] ?? 1, avg_cost: 0, cost_price: 0 }]]
    if (sql.includes('c.source_ref_type')) return [[containerRow].filter(r =>
      r.source_ref_id === params[0] && r.status === params[1]
      && (!sql.includes('c.transfer_order_id IS NULL') || r.transfer_order_id == null)
      && (!sql.includes('c.warehouse_id = ?') || r.warehouse_id === params[2]))]

    if (changeBeforeLock && sql.includes('FROM inventory_containers') && sql.includes('FOR UPDATE')) Object.assign(containerRow, changeBeforeLock)
    if (sql.includes('FROM inventory_containers') && deleteBeforeLock && sql.includes('FOR UPDATE')) containerRow.deleted_at = '2026-09-04 12:00:00'
    if (sql.includes('FROM inventory_containers') && sql.includes('deleted_at IS NULL') && containerRow.deleted_at) return [[]]
    if (sql.includes('FROM inventory_containers')) return [[{ ...containerRow }].filter(r => typeof params[0] === 'number'
      ? r.id === params[0] && (!sql.includes('source_ref_id = ?') || (r.source_ref_type === 'sale_return' && r.source_ref_id === params[1]))
      : r.barcode.toUpperCase() === String(params[0]).toUpperCase())]
    if (sql.includes('FROM warehouse_locations')) return [[locationRow].filter(r => [r.code, r.barcode].includes(params[0]))]
    throw new Error(`Unexpected SQL ${sql}`)
  } }
  const base = { '../../config/db': { pool } }
  base['../../utils/warehouseScope'] = load('backend/src/utils/warehouseScope.js', { '../config/db': { pool } })
  const locations = load('backend/src/modules/locations/locations.service.js', base)
  const svc = load('backend/src/modules/return-tasks/return-tasks.service.js', {
    ...base, '../../engine/containerEngine': { CONTAINER_STATUS: { PENDING_PUTAWAY: 4 }, lockStockDimension: async () => {} },
    '../../utils/codeGenerator': {}, '../../utils/statusTransition': { lockStatusRow: async () => taskRow }, '../../utils/operationRequest': {},
    '../locations/locations.service': locations,
    '../sale/sale.commercial-returns': { lockExecution: async () => false },
    './return-tasks.labels': { queueReturnLabels: async () => { throw new Error('Lookup/putaway must not enqueue a receive/QA label') } },
  })
  return { svc, calls, pool }
}
const access = { pdaWarehouseId: 2, scopeWarehouseIds: [2] }
test('container lookup uses the full barcode and returns the actual unrelated primary key', async () => {
  for (const barcode of ['I000123', 'CNT000123']) {
    const h = fixture({ container: { barcode } })
    const found = await h.svc.findPutawayContainer(31, barcode, access)
    assert.equal(found.containerId, 917)
    assert.equal(found.barcode, barcode)
    assert.equal(found.taskId, 31)
    assert.equal(h.calls[1].params[0], barcode)
  }
})
test('location lookup resolves R and LOC codes to actual primary key', async () => {
  for (const code of ['R000456', 'LOC-A01']) {
    const h = fixture()
    const found = await h.svc.findPutawayLocation(31, code, access)
    assert.equal(Number(found.id), 804)
    assert.equal(Number(found.warehouseId), 2)
  }
})
test('container lookup rejects different task, source, warehouse, and consumed state', async () => {
  for (const container of [{ source_ref_id: 99 }, { source_ref_type: 'purchase' }, { warehouse_id: 9 }, { status: 1 }]) {
    const h = fixture({ container })
    await assert.rejects(() => h.svc.findPutawayContainer(31, 'I000123', access), /库存条码|仓库/)
  }
})
test('both lookups enforce task state, warehouse scope and device binding', async () => {
  for (const fn of ['findPutawayContainer', 'findPutawayLocation']) {
    for (const opts of [{ ...access, pdaWarehouseId: 9 }, { ...access, pdaWarehouseId: null }, { ...access, scopeWarehouseIds: [9] }]) {
      await assert.rejects(() => fixture().svc[fn](31, 'I000123', opts), /仓库|绑定|设备/)
    }
    await assert.rejects(() => fixture({ task: { status: 5 } }).svc[fn](31, 'I000123', access), /待上架/)
  }
})
test('location lookup rejects disabled or other-warehouse locations', async () => {
  for (const location of [{ status: 0 }, { warehouse_id: 9 }]) {
    await assert.rejects(() => fixture({ location }).svc.findPutawayLocation(31, 'R000456', access), /停用|仓库/)
  }
})
test('lookup routes require authentication, return execute permission, PDA client and device session', () => {
  const routes = []; const uses = []
  const { routeGuards } = require('./helpers/offlineRouteAccess')
  const { PERMISSIONS } = require('../backend/src/constants/permissions')
  const { authMiddleware } = routeGuards['../../middleware/auth']
  const { pdaOnly } = routeGuards['../../middleware/pdaOnly']
  const router = { use: fn => uses.push(fn), get: (url, ...handlers) => routes.push({ url, handlers, method: 'get' }), post: (url, ...handlers) => routes.push({ url, handlers, method: 'post' }) }
  load('backend/src/modules/return-tasks/return-tasks.routes.js', {
    express: { Router: () => router }, './return-tasks.controller': {},
    ...routeGuards, '../../constants/permissions': { PERMISSIONS },
  })
  assert.ok(uses.includes(authMiddleware))
  for (const url of ['/:id/receive', '/:id/check', '/:id/putaway', '/:id/putaway-container', '/:id/putaway-location']) {
    const readOnly = url.includes('putaway-')
    const route = routes.find(r => r.url === url && r.method === (readOnly ? 'get' : 'post'))
    assert.ok(route, 'missing ' + url)
    assert.ok(route.handlers.includes(pdaOnly))
    assert.ok(route.handlers.some(h => h?.session === 'required'))
    assert.ok(route.handlers.some(h => h?.[readOnly ? 'permission' : 'pdaExecution'] === PERMISSIONS.RETURN_ORDER_EXECUTE))
  }
})

test('direct putaway cannot bypass device binding, scope or task/container warehouse checks', async () => {
  for (const entry of [
    { patch: {}, access: { ...access, pdaWarehouseId: null }, message: /设备|绑定/ },
    { patch: {}, access: { ...access, scopeWarehouseIds: [9] }, message: /仓库/ },
    { patch: { container: { warehouse_id: 9 } }, access, message: /仓库/ },
    { patch: { container: { source_ref_id: 99 } }, access, message: /库存条码/ },
    { patch: { container: { status: 1 } }, access, message: /待上架/ },
  ]) {
    const h = fixture(entry.patch)
    await assert.rejects(() => h.svc.putaway(h.pool, 31, { containerId: 917, locationId: 804, ...entry.access }), entry.message)
    assert.ok(h.calls.every(c => !/^\s*(UPDATE|INSERT)\b/.test(c.sql)))
  }
})

test('soft-deleted batch labels cannot be looked up or put away, including deletion before the locked read', async () => {
  const deleted = { container: { deleted_at: '2026-09-04 12:00:00' } }
  await assert.rejects(() => fixture(deleted).svc.findPutawayContainer(31, 'I000123', access), /条码.*(?:不存在|无法识别)/)
  for (const patch of [deleted, { deleteBeforeLock: true }]) {
    const h = fixture(patch)
    await assert.rejects(() => h.svc.putaway(h.pool, 31, { containerId: 917, locationId: 804, ...access }), /库存条码不存在/)
    assert.ok(h.calls.every(c => !/^\s*(UPDATE|INSERT)\b/.test(c.sql)))
  }
})

test('task detail exposes the real pending container barcode after quality-check splitting', async () => {
  const h = fixture({ container: { barcode: 'I000918', remaining_qty: '4.0000', product_id: 8, product_name: '测试商品' } })
  const detail = await h.svc.findById(31, [2])
  assert.equal(detail.pendingPutawayContainers?.length, 1)
  assert.equal(detail.pendingPutawayContainers[0].barcode, 'I000918')
  assert.equal(detail.pendingPutawayContainers[0].qty, 4)
})

test('调回原仓尚在途的退货箱不再作为退货待上架箱，查码、推荐和提交均拒绝', async () => {
  const h = fixture({ container: { product_id: 8, transfer_order_id: 42, remaining_qty: '4.00' } })
  assert.deepEqual(Array.from((await h.svc.findById(31, [2])).pendingPutawayContainers), [])
  await assert.rejects(h.svc.findPutawayContainer(31, 'I000123', access), /调拨/)
  await assert.rejects(h.svc.getPutawaySuggestion(31, 917, access), /调拨/)
  await assert.rejects(h.svc.putaway(h.pool, 31, { containerId: 917, locationId: 804, ...access }), /调拨/)
  assert.ok(h.calls.every(c => !/^\s*(UPDATE|INSERT)\b/.test(c.sql)))
})

test('退货上架锁箱后重新校验在途和商品仓库维度，不能依赖预读', async () => {
  for (const changeBeforeLock of [{ transfer_order_id: 42 }, { warehouse_id: 3 }, { product_id: 9 }]) {
    const h = fixture({ container: { product_id: 8 }, changeBeforeLock })
    await assert.rejects(h.svc.putaway(h.pool, 31, { containerId: 917, locationId: 804, ...access }), /调拨|仓库|商品/)
    assert.ok(h.calls.some(c => /FROM inventory_containers/.test(c.sql) && /FOR UPDATE/.test(c.sql)))
    assert.ok(h.calls.every(c => !/^\s*(UPDATE|INSERT)\b/.test(c.sql)))
  }
})

function returnSelection({ task = {}, items, products = [] } = {}) {
  const h = fixture({ task: { status: 2, submitted_at: '2026-12-01', ...task } })
  const query = h.pool.query
  const goods = items ?? [
    { product_id: 2, product_code: 'FROZEN-2', article_number: 'ART-2' },
    { product_id: 2, product_code: 'FROZEN-2', article_number: 'ART-2' },
    { product_id: 3, product_code: 'P000002', article_number: 'ART-3' },
  ]
  h.pool.query = async (sql, params) => {
    assert.match(sql, /^\s*SELECT /)
    if (sql.includes('FROM return_tasks')) {
      assert.match(sql, /deleted_at IS NULL/)
      assert.equal(params[0], 31)
      return query(sql, params)
    }
    if (sql.includes('FROM return_task_items')) {
      assert.match(sql, /task_id\s*=\s*\?/)
      assert.match(sql, /t\.warehouse_id = \? AND t\.status = \? AND t\.submitted_at IS NOT NULL/)
      assert.deepEqual(Array.from(params), [31, 2, task.status ?? 2])
      return [goods]
    }
    assert.match(sql, /FROM product_items/)
    assert.match(sql, /deleted_at IS NULL AND \(barcode = \? OR code = \?\)/)
    assert.match(sql, /LIMIT 2/)
    assert.equal(params[0], params[1])
    const raw = params[0].toUpperCase()
    return [products.filter(p => [p.code, p.barcode].includes(raw))]
  }
  return (raw, phase = 'receive', scope = access) => h.svc.findProductForTask(31, raw, phase, scope)
}

test('销退收货和质检先认完整编码及条码，同品多行和停用的原商品仍可辨识，返回仅含本单选择', async () => {
  for (const [status, phase] of [[1, 'receive'], [2, 'receive'], [3, 'check']]) {
    const lookup = returnSelection({ task: { status }, products: [
      { id: 3, code: 'P000002', barcode: 'P000002', is_active: 0, name: '合成件' },
      { id: 2, code: 'NEW', barcode: 'I9000001', is_active: 1 },
    ] })
    for (const [raw, productId] of [['p000002', 3], ['NEW', 2], ['I9000001', 2], ['FROZEN-2', 2], ['art-2', 2], ['P0002', 2], ['PRD003', 3], ['000002', 2]]) {
      const selected = await lookup(raw, phase)
      assert.deepEqual({ ...selected }, { taskId: 31, productId, phase })
    }
    await assert.rejects(lookup('I000002', phase), { statusCode: 404 })
  }
})

test('本单之外的精确商品不能由本单旧编号、数字或货号覆盖，重码和冻结编码冲突均拒绝', async () => {
  for (const raw of ['P000002', 'PRD003', '000002', 'ART-2', 'FROZEN-2']) {
    const lookup = returnSelection({ products: [{ id: 91, code: 'OTHER', barcode: raw, name: '外单不应暴露', is_active: 0 }] })
    await assert.rejects(lookup(raw), e => e.statusCode === 404 && !e.message.includes('外单不应暴露') && !e.data)
  }
  for (const otherId of [3, 91]) {
    const lookup = returnSelection({ products: [{ id: 2, code: 'CLASH' }, { id: otherId, barcode: 'CLASH', is_active: 0 }] })
    await assert.rejects(lookup('CLASH'), { statusCode: 409, code: 'PRODUCT_BARCODE_AMBIGUOUS' })
  }
  const exact = returnSelection({ products: [{ id: 3, barcode: 'ART-2' }, { id: 2, barcode: 'PRD003' }] })
  assert.equal((await exact('ART-2')).productId, 3)
  assert.equal((await exact('PRD003')).productId, 2)
  await assert.rejects(returnSelection({ products: [{ id: 3, barcode: 'FROZEN-2' }] })('FROZEN-2'), { statusCode: 409 })
  await assert.rejects(returnSelection({ items: [{ product_id: 2, article_number: 'SAME' }, { product_id: 3, article_number: 'SAME' }] })('SAME'), { statusCode: 409 })
})

test('扫码选退货商品需用户和设备同仓，已提交的销退单与当前阶段吻合', async () => {
  for (const scope of [{ ...access, pdaWarehouseId: null }, { ...access, pdaWarehouseId: 4 }, { ...access, scopeWarehouseIds: [4] }]) {
    await assert.rejects(returnSelection()('P0002', 'receive', scope), { statusCode: 403 })
  }
  for (const task of [{ submitted_at: null }, { return_type: 'purchase' }, { status: 3 }, { status: 4 }, { status: 5 }, { status: 6 }]) {
    await assert.rejects(returnSelection({ task })('P0002'), { statusCode: 409 })
  }
  await assert.rejects(returnSelection()('P0002', 'check'), { statusCode: 409 })
})

test('销退选货仅允许已认证的 PDA 仓库作业员，要求退货查看及执行权限', () => {
  const { routeGuards } = require('./helpers/offlineRouteAccess')
  const { PERMISSIONS } = require('../backend/src/constants/permissions')
  const uses = []
  let guards
  const router = { use: h => uses.push(h), post() {}, get(path, ...handlers) { if (path === '/:id/scan-product') guards = handlers } }
  load('backend/src/modules/return-tasks/return-tasks.routes.js', {
    express: { Router: () => router }, './return-tasks.controller': {}, ...routeGuards,
  })
  assert.ok(uses.includes(routeGuards['../../middleware/auth'].authMiddleware))
  assert.ok(guards?.includes(routeGuards['../../middleware/pdaOnly'].pdaOnly))
  assert.ok(guards.some(h => h?.session === 'required'))
  assert.ok(guards.some(h => h?.permission === PERMISSIONS.RETURN_ORDER_VIEW))
  assert.ok(guards.some(h => h?.pdaExecution === PERMISSIONS.RETURN_ORDER_EXECUTE))
})
