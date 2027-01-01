'use strict'
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')


// 真实隔离库 + 独立 HTTP 服务；每轮专属商品/仓库，不借既有库存掩盖提前可拣资格。
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { validateTestEnvironment } = require('./helpers/testEnvironment')
validateTestEnvironment()
const { pool } = require('../backend/src/config/db')
const inbound = require('../backend/src/modules/inbound-tasks/inbound-tasks.service')
const { getExpectedForPair } = require('../backend/src/utils/expectedStock')
const ref = `C4-${randomUUID().slice(0, 8)}`
let server, http, token, headers, warehouse, location, supplier, customer, operator, deviceId
let dropCloseKey = null
const taskIds = [], poIds = [], productIds = [], saleIds = [], transferIds = [], destinationIds = []
const fixturePath = `/tmp/flowcube-c4-smoke-${ref}.json`
async function rows(sql, args = []) { return (await pool.query(sql, args))[0] }
async function one(sql, args) { return (await rows(sql, args))[0] }
async function insert(sql, args) { return Number((await pool.query(sql, args))[0].insertId) }
async function post(path, json, extra = {}) { return http.post(`/api${path}`, { token, json, ...extra }) }
function ok(r) { assert.ok(r.status >= 200 && r.status < 300, JSON.stringify(r.data)); return r.data.data }
before(async () => {
  const user = await one('SELECT id, username, token_version FROM sys_users WHERE role_id=1 AND is_active=1 AND deleted_at IS NULL LIMIT 1')
  assert.ok(user, '隔离库必须已有管理员')
  operator = { userId: user.id, realName: ref }
  token = await issueFixtureAccessToken(pool, user.id, { expiresIn: '1h' })
  warehouse = { id: await insert('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [ref, ref]), name: ref }
  location = { id: await insert('INSERT INTO warehouse_locations (warehouse_id,code,name) VALUES (?,?,?)', [warehouse.id, ref, ref]) }
  supplier = { id: await insert('INSERT INTO supply_suppliers (code,name,settlement_type,payment_terms_days) VALUES (?,?,2,30)', [ref, ref]), name: ref }
  customer = { id: await insert('INSERT INTO sale_customers (code,name,credit_limit) VALUES (?,?,NULL)', [ref, ref]), name: ref }
  const secret = randomUUID()
  deviceId = await insert("INSERT INTO pda_devices (device_code,device_name,warehouse_id,status,secret_hash) VALUES (?,?,?,'active',?)", [ref, ref, warehouse.id, require('../backend/node_modules/bcryptjs').hashSync(secret, 4)])
  const s = await require('../backend/src/modules/pda/pda.sessions.service').createSession({ deviceCode: ref, deviceSecret: secret, userId: user.id })
  headers = { 'X-Client': 'pda', 'X-PDA-Session': s.sessionToken }
  server = await new Promise((resolve, reject) => { const s = require('../backend/src/app').listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject) })
  // 仅本轮关闭原键：业务已200提交后真正丢弃HTTP响应，验证网络未知下原回执。
  server.prependListener('request', (req, res) => {
    if (!dropCloseKey || req.headers['x-request-key'] !== dropCloseKey || !req.url.endsWith('/close-receiving')) return
    const originalEnd = res.end
    res.end = function (...args) {
      if (this.statusCode === 200) { dropCloseKey = null; this.destroy(); return this }
      return originalEnd.apply(this, args)
    }
  })
  const request = async (method, path, opts = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), 'Content-Type': 'application/json', ...opts.headers }, body: opts.json === undefined ? undefined : JSON.stringify(opts.json), signal: AbortSignal.timeout(20000) })
    return { status: response.status, data: await response.json() }
  }
  http = { get: (p, o) => request('GET', p, o), post: (p, o) => request('POST', p, o), put: (p, o) => request('PUT', p, o) }
})
// 清理只按本轮捕获的 ID；业务事实保留供失败诊断，不做全表/前缀清理。
after(async () => {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  require('node:fs').writeFileSync(fixturePath, JSON.stringify({ ref, warehouse, location, supplier, customer, taskIds, poIds, productIds, saleIds, transferIds, destinationIds }, null, 2), { mode: 0o600 })
  console.log(`[fixtures] ${fixturePath}`)
  try { if (deviceId) {
    await pool.query('DELETE FROM pda_device_sessions WHERE device_id=?', [deviceId])
    await pool.query('DELETE FROM pda_devices WHERE id=?', [deviceId])
  }
  } finally { try { await cleanupFixtureSessionFamilies(pool) } finally { await pool.end() } }
})
async function fixture(qty = 100, { product, price = 10, taskQty, skipTask = false } = {}) {
  if (!product) {
    const code = `${ref}-${productIds.length}`
    product = { id: await insert("INSERT INTO product_items (code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,?,'个',20,10,0)", [code, code]), code, name: code, unit: '个' }
    productIds.push(product.id)
  }
  const po = ok(await post('/purchase', { supplierId: supplier.id, supplierName: supplier.name, warehouseId: warehouse.id, warehouseName: warehouse.name, expectedDate: '2026-12-01', items: [{ productId: product.id, productCode: product.code, productName: product.name, unit: '个', quantity: qty, unitPrice: price }] }))
  poIds.push(po.id)
  ok(await post(`/purchase/${po.id}/confirm`))
  const pi = await one('SELECT id FROM purchase_order_items WHERE order_id=?', [po.id])
  if (skipTask) return { poId: po.id, purchaseItemId: pi.id, product }
  const task = taskQty ? ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name, items: [{ purchaseItemId: pi.id, qty: taskQty }] })) : ok(await post('/inbound-tasks', { poId: po.id }))
  taskIds.push(task.taskId)
  ok(await post(`/inbound-tasks/${task.taskId}/submit`))
  return { taskId: task.taskId, poId: po.id, purchaseItemId: pi.id, product }
}
async function receive(f, qty, key = randomUUID(), options = {}) {
  return ok(await post(`/inbound-tasks/${f.taskId}/receive`, { productId: f.product.id, packages: [{ qty }], ...options }, { headers: { ...headers, 'X-Request-Key': key } }))
}
async function put(f, c, key = randomUUID()) { return ok(await post(`/inbound-tasks/${f.taskId}/putaway`, { containerId: c.containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': key } })) }
async function task(f) { return one('SELECT status,audit_status,closed_reason FROM inbound_tasks WHERE id=?', [f.taskId]) }
async function ap(f) { return one('SELECT * FROM payment_records WHERE type=1 AND order_id=?', [f.poId]) }
async function snapshot(f) { return one(`SELECT (SELECT COUNT(*) FROM inbound_task_events WHERE task_id=?) AS events, (SELECT COUNT(*) FROM inventory_logs WHERE ref_type='inbound_task' AND ref_id=?) AS logs, (SELECT COUNT(*) FROM payment_records WHERE type=1 AND order_id=?) AS aps`, [f.taskId, f.taskId, f.poId]) }
test('100→20提前上架供真实销售占库派发拣货；继续30/50后仅末箱统一结算', async () => {
  const f = await fixture()
  const r20 = await receive(f, 20)
  await put(f, r20.containers[0])
  assert.deepEqual(await task(f), { status: 2, audit_status: 0, closed_reason: null })
  assert.equal(await ap(f), undefined)
  assert.equal(Number((await one('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.product.id, warehouse.id])).quantity), 20)
  assert.equal(await getExpectedForPair(pool, f.product.id, warehouse.id), 80)
  const sale = ok(await post('/sale', { customerId: customer.id, customerName: customer.name, warehouseId: warehouse.id, warehouseName: warehouse.name, items: [{ productId: f.product.id, productCode: f.product.code, productName: f.product.name, unit: '个', quantity: 20, unitPrice: 20 }] }))
  saleIds.push(sale.id)
  const si = await one('SELECT id FROM sale_order_items WHERE order_id=?', [sale.id])
  ok(await post(`/sale/${sale.id}/reserve`, { items: [{ id: si.id, warehouseId: warehouse.id, warehouseName: warehouse.name, qty: 20 }] }))
  ok(await post(`/sale/${sale.id}/ship`))
  const wt = await one('SELECT id FROM warehouse_tasks WHERE sale_order_id=?', [sale.id])
  ok(await http.put(`/api/warehouse-tasks/${wt.id}/start-picking`, { token, json: {}, headers }))
  const wi = await one('SELECT id FROM warehouse_task_items WHERE task_id=?', [wt.id])
  const pick = await post('/scan-logs', { taskId: wt.id, itemId: wi.id, containerId: r20.containers[0].containerId, productId: f.product.id, barcode: r20.containers[0].containerCode, qty: 20, scanMode: '整件' }, { headers })
  ok(pick)
  assert.equal(Number((await one('SELECT picked_qty FROM warehouse_task_items WHERE task_id=?', [wt.id])).picked_qty), 20)
  const denied = await post(`/inbound-tasks/${f.taskId}/request-void`, { reason: '核对已拣货保护' })
  assert.equal(denied.status, 409)
  assert.match(denied.data.message, /拣货|锁定/)
  assert.equal((await one('SELECT void_requested_at FROM inbound_tasks WHERE id=?', [f.taskId])).void_requested_at, null)
  assert.equal(Number((await one('SELECT locked_by_task_id FROM inventory_containers WHERE id=?', [r20.containers[0].containerId])).locked_by_task_id), wt.id)
  const r30 = await receive(f, 30)
  await put(f, r30.containers[0])
  assert.equal((await task(f)).status, 2); assert.equal(await ap(f), undefined)
  const r50 = await receive(f, 50)
  assert.equal((await task(f)).status, 3); assert.equal(await ap(f), undefined)
  await put(f, r50.containers[0])
  assert.equal((await task(f)).status, 4); assert.equal((await task(f)).audit_status, 1)
  assert.equal(Number((await ap(f)).total_amount), 1000)
  assert.equal(await getExpectedForPair(pool, f.product.id, warehouse.id), 0)
})
test('已收全部提前上架→短装结案即完成；丢响应同键重放原阶段无副作用，scope重放也校验', async () => {
  const f = await fixture()
  const r = await receive(f, 20); await put(f, r.containers[0])
  assert.equal(await ap(f), undefined, '开放收货尚未结案，不提前生成采购应付')
  const key = randomUUID()
  dropCloseKey = key
  await assert.rejects(post(`/inbound-tasks/${f.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': key } }), /fetch failed/)
  const first = { taskId: f.taskId, status: 4 }
  assert.equal((await task(f)).status, 4)
  const before = await snapshot(f)
  const replay = ok(await post(`/inbound-tasks/${f.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': key } }))
  assert.deepEqual(replay, first); assert.deepEqual(await snapshot(f), before)
  const payable = await ap(f)
  assert.equal(Number(payable.total_amount), 200)
  await assert.rejects(inbound.closeReceiving(f.taskId, operator, [], { requestKey: key }), { statusCode: 403 })
  // 通用回执查询通过 action 参数精确定位。
  const scoped = await http.get(`/api/system/request-status/${key}?action=inbound.closeReceiving.${f.taskId}`, { token })
  assert.equal(scoped.data.data.status, 'success'); assert.deepEqual(scoped.data.data.data, first)
})
test('短装尚有待上架保持3→末箱4；零实收拒绝；普通收满上架保持兼容', async () => {
  const f = await fixture(10)
  const r = await receive(f, 8)
  const close = ok(await post(`/inbound-tasks/${f.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': randomUUID() } }))
  assert.equal(close.status, 3); assert.equal(await ap(f), undefined)
  await put(f, r.containers[0]); assert.equal((await task(f)).status, 4); assert.equal(Number((await ap(f)).total_amount), 80)
  const zero = await fixture(10)
  assert.equal((await post(`/inbound-tasks/${zero.taskId}/close-receiving`)).status, 409)
  const normal = await fixture(10); const receiveKey = randomUUID(), putawayKey = randomUUID()
  const nr = await receive(normal, 10, receiveKey); await put(normal, nr.containers[0], putawayKey); assert.equal(Number((await ap(normal)).total_amount), 100)
  const completed = await snapshot(normal)
  await put(normal, nr.containers[0], putawayKey)
  assert.deepEqual(await receive(normal, 10, receiveKey), nr)
  assert.deepEqual(await snapshot(normal), completed, '已完成任务原键回放不重结算/打印/库存流水')
})

test('提前上架兑现销售预计绑定；库存20+预计80守恒，兑现后可真实派发', async () => {
  const f = await fixture()
  const sale = ok(await post('/sale', { customerId: customer.id, customerName: customer.name, warehouseId: warehouse.id, warehouseName: warehouse.name, items: [{ productId: f.product.id, productCode: f.product.code, productName: f.product.name, unit: '个', quantity: 20, unitPrice: 20 }] }))
  saleIds.push(sale.id)
  const si = await one('SELECT id FROM sale_order_items WHERE order_id=?', [sale.id])
  ok(await post(`/sale/${sale.id}/reserve`, { items: [{ id: si.id, warehouseId: warehouse.id, warehouseName: warehouse.name, qty: 20 }] }))
  assert.equal(Number((await one('SELECT SUM(qty) AS qty FROM sale_order_expected_bindings WHERE purchase_order_id=? AND released_at IS NULL', [f.poId])).qty), 20)
  const r = await receive(f, 20); await put(f, r.containers[0])
  assert.equal(await getExpectedForPair(pool, f.product.id, warehouse.id), 80)
  assert.equal(Number((await one('SELECT SUM(qty) AS qty FROM sale_order_expected_bindings WHERE purchase_order_id=? AND released_at IS NULL', [f.poId])).qty), 0)
  ok(await post(`/sale/${sale.id}/ship`))
  assert.equal((await task(f)).status, 2); assert.equal(await ap(f), undefined)
})
test('混合来源不同采购价仍按容器归属上架结算，重复确认沿旧闸门', async () => {
  const a = await fixture(10, { price: 10, skipTask: true })
  const b = await fixture(10, { product: a.product, price: 30, skipTask: true })
  const made = ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name, items: [{ purchaseItemId: a.purchaseItemId, qty: 10 }, { purchaseItemId: b.purchaseItemId, qty: 10 }] }))
  taskIds.push(made.taskId); a.taskId = b.taskId = made.taskId
  ok(await post(`/inbound-tasks/${a.taskId}/submit`))
  const first = await receive(a, 10); await put(a, first.containers[0])
  assert.equal((await task(a)).status, 2); assert.equal(await ap(a), undefined); assert.equal(await ap(b), undefined)
  const duplicate = await post(`/inbound-tasks/${a.taskId}/receive`, { productId: a.product.id, packages: [{ qty: 10 }] }, { headers })
  assert.equal(duplicate.status, 409); assert.equal(duplicate.data.code, 'DUPLICATE_SCAN_CONFIRM_REQUIRED')
  const second = await receive(a, 10, randomUUID(), { confirmDuplicate: true }); await put(a, second.containers[0])
  assert.equal(Number((await ap(a)).total_amount), 100); assert.equal(Number((await ap(b)).total_amount), 300)
  const costs = await rows("SELECT unit_price FROM inventory_logs WHERE ref_type='inbound_task' AND ref_id=? ORDER BY id", [a.taskId])
  assert.deepEqual(costs.map(r => Number(r.unit_price)), [10, 30])
})
test('历史收货错仓不能收货、计应付或借数退货，原草稿仍可撤销', async () => {
  const f = await fixture(4)
  const foreign = await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [ref + 'W', ref + 'W'])
  destinationIds.push(foreign)
  // 仅在本用例独占的合成单上模拟历史错链，保留任务的原设备仓。
  const setOrigin = id => rows('UPDATE purchase_orders SET warehouse_id=? WHERE id=?', [id, f.poId])
  const key = randomUUID()
  const before = await snapshot(f)
  try {
    await setOrigin(foreign)
    const rejected = await post(`/inbound-tasks/${f.taskId}/receive`, { productId: f.product.id, packages: [{ qty: 4 }] },
      { headers: { ...headers, 'X-Request-Key': key } })
    assert.equal(rejected.status, 409)
    assert.equal(rejected.data.code, 'INBOUND_PURCHASE_SOURCE_INVALID')
    assert.deepEqual(await snapshot(f), before)
    assert.equal(await ap(f), undefined)
  } finally { await setOrigin(warehouse.id) }

  const received = await receive(f, 4, key)
  await put(f, received.containers[0])
  const account = await ap(f)
  assert.equal(Number(account.total_amount), 40)
  const body = {
    supplierId: supplier.id, supplierName: supplier.name, warehouseId: warehouse.id, warehouseName: warehouse.name,
    purchaseOrderId: f.poId, purchaseOrderNo: account.order_no,
    items: [{ sourceItemId: f.purchaseItemId, productId: f.product.id, productCode: f.product.code,
      productName: f.product.name, unit: '个', quantity: 1, unitPrice: 10 }],
  }
  const draft = ok(await post('/returns/purchase', body))
  const conn = await pool.getConnection()
  try {
    await rows('UPDATE inbound_tasks SET warehouse_id=? WHERE id=?', [foreign, f.taskId])
    const source = await http.get('/api/returns/purchase/source-order?orderNo=' + encodeURIComponent(account.order_no), { token })
    const create = await post('/returns/purchase', body)
    const confirm = await post(`/returns/purchase/${draft.id}/confirm`)
    for (const result of [source, create, confirm]) {
      assert.equal(result.status, 409)
      assert.equal(result.data.code, 'PURCHASE_RETURN_SOURCE_INVALID')
    }
    assert.deepEqual(await rows('SELECT id,status FROM purchase_returns WHERE purchase_order_id=?', [f.poId]), [{ id: draft.id, status: 1 }])
    assert.equal(await one("SELECT id FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=?", [draft.id]), undefined)
    const { recomputePurchasePayable } = require('../backend/src/modules/inbound-tasks/inbound-tasks.settle')
    await conn.beginTransaction()
    await conn.query('SELECT id FROM purchase_orders WHERE id=? FOR UPDATE', [f.poId])
    await assert.rejects(recomputePurchasePayable(conn, f.poId), { code: 'INBOUND_PURCHASE_SOURCE_INVALID' })
    await conn.rollback()
    ok(await post(`/returns/purchase/${draft.id}/cancel`))
    assert.deepEqual(await ap(f), account)
    const stock = await one('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.product.id, warehouse.id])
    assert.deepEqual([Number(stock.quantity), Number(stock.reserved)], [4, 0])
  } finally {
    await conn.rollback()
    conn.release()
    await rows('UPDATE inbound_tasks SET warehouse_id=? WHERE id=?', [warehouse.id, f.taskId])
  }
})

test('同采购跨批结算保留已付与首次账期，并扣已执行退货来源金额', async () => {
  const f = await fixture(100, { taskQty: 40 })
  const first = await receive(f, 40); await put(f, first.containers[0])
  const paid = await ap(f)
  // 已付/已执行退货作为既有账款夹具；这里只验证新批结算不抹掉原事实，不声称出款/退货实操。
  await pool.query('UPDATE payment_records SET paid_amount=50, balance=350, status=2 WHERE id=?', [paid.id])
  await pool.query('UPDATE supply_suppliers SET settlement_type=1,payment_terms_days=5 WHERE id=?', [supplier.id])
  // Generate real frozen source/line proof at creation; only the already-executed state is a fixture.
  const returned = ok(await post('/returns/purchase', { supplierId: supplier.id, supplierName: supplier.name,
    warehouseId: warehouse.id, warehouseName: warehouse.name, purchaseOrderId: f.poId, purchaseOrderNo: paid.order_no,
    items: [{ sourceItemId: f.purchaseItemId, productId: f.product.id, productCode: f.product.code,
      productName: f.product.name, unit: '个', quantity: 2, unitPrice: 10 }],
  }))
  const returnId = returned.id
  const frozen = await one('SELECT total_amount,cash_execution_basis FROM purchase_returns WHERE id=?', [returnId])
  assert.equal(Number(frozen.total_amount), 20)
  assert.ok(frozen.cash_execution_basis, 'new source return must have its actual frozen cash proof')
  await pool.query('UPDATE purchase_returns SET status=3 WHERE id=?', [returnId])
  const secondTask = ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name, items: [{ purchaseItemId: f.purchaseItemId, qty: 60 }] }))
  taskIds.push(secondTask.taskId); const second = { ...f, taskId: secondTask.taskId }
  ok(await post(`/inbound-tasks/${second.taskId}/submit`))
  const r = await receive(second, 20); await put(second, r.containers[0]); assert.equal(Number((await ap(f)).total_amount), 400)
  const close = ok(await post(`/inbound-tasks/${second.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': randomUUID() } }))
  assert.equal(close.status, 4)
  const final = await ap(f)
  assert.equal(Number(final.total_amount), 580); assert.equal(Number(final.paid_amount), 50); assert.equal(Number(final.balance), 530)
  assert.equal(final.settlement_type, paid.settlement_type); assert.deepEqual(final.due_date, paid.due_date)
  await pool.query('DELETE FROM purchase_return_items WHERE return_id=?', [returnId])
  await pool.query('DELETE FROM purchase_returns WHERE id=?', [returnId])
})
for (const legacy of [false, true]) {
  test('没有折让的采购补收也须核对原余额，差一分不入库，原键重试一次，旧单=' + legacy, async () => {
    const f = await fixture(10, { taskQty: 4 })
    await put(f, (await receive(f, 4)).containers[0])
    const original = await ap(f)
    assert.deepEqual([+original.total_amount, +original.paid_amount, +original.balance], [40, 0, 40])
    if (legacy) {
      await pool.query('UPDATE purchase_orders SET cash_basis=NULL WHERE id=?', [f.poId])
      await pool.query('UPDATE payment_records SET cash_projection=NULL WHERE id=?', [original.id])
    }
    const next = ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name,
      items: [{ purchaseItemId: f.purchaseItemId, qty: 6 }] }))
    taskIds.push(next.taskId)
    const last = { ...f, taskId: next.taskId }
    ok(await post('/inbound-tasks/' + last.taskId + '/submit'))
    const [box] = (await receive(last, 6)).containers
    const key = randomUUID()
    const read = async () => ({
      task: await task(last), changes: await snapshot(last), payable: await ap(f),
      containers: await rows('SELECT id,status,remaining_qty,location_id FROM inventory_containers WHERE product_id=? ORDER BY id', [f.product.id]),
      stock: await one('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.product.id, warehouse.id]),
      cost: await one('SELECT avg_cost FROM product_items WHERE id=?', [f.product.id]),
      receipts: await rows('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [key]),
    })
    // 只有余额少一分，原始金额、投影和已付均未改变。
    await pool.query('UPDATE payment_records SET balance=39.99 WHERE id=?', [original.id])
    const before = await read()
    const denied = await post('/inbound-tasks/' + last.taskId + '/putaway',
      { containerId: box.containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': key } })
    const after = await read()
    console.log('补收核账', { legacy, status: denied.status, balance: +after.payable.balance, stock: +after.stock.quantity })
    assert.equal(denied.status, 409)
    assert.equal(denied.data.code, 'PURCHASE_CASH_BASIS_REQUIRED')
    assert.deepEqual(after, before)
    await pool.query('UPDATE payment_records SET balance=? WHERE id=?', [original.balance, original.id])
    await put(last, box, key)
    const complete = await read()
    assert.deepEqual([+complete.payable.total_amount, +complete.payable.balance, +complete.stock.quantity], [100, 100, 10])
    assert.equal(complete.receipts.length, 1)
    await put(last, box, key)
    assert.deepEqual(await read(), complete)
  })

  test('采购补收与折让交错，库存实收和调整后的应付各自闭合，旧单=' + legacy, async () => {
    const { interleave } = require('./helpers/interleaved-read')
    const f = await fixture(10, { taskQty: 4 })
    const first = await receive(f, 4)
    await put(f, first.containers[0])
    const original = await ap(f)
    assert.equal(Number(original.total_amount), 40)
    if (legacy) {
      // 模拟没有新分摊凭据的原整分旧单，后续收货仍走实际 HTTP。
      await pool.query('UPDATE purchase_orders SET cash_basis=NULL WHERE id=?', [f.poId])
      await pool.query('UPDATE payment_records SET cash_projection=NULL WHERE id=?', [original.id])
    }
    const adjust = amount => post(`/payments/${original.id}/adjustments`, {
      amount, adjustType: 'discount', reason: '补收前折让',
    }, { headers: { 'X-Request-Key': randomUUID() } }).then(ok)
    await adjust(0.11)
    const next = ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name,
      items: [{ purchaseItemId: f.purchaseItemId, qty: 6 }] }))
    taskIds.push(next.taskId)
    const second = { ...f, taskId: next.taskId }
    ok(await post(`/inbound-tasks/${second.taskId}/submit`))
    const last = await receive(second, 6)
    const key = randomUUID()
    const finish = () => put(second, last.containers[0], key)
    await interleave(/SELECT id FROM payment_records WHERE type=1 AND order_id=\?/i, finish, () => adjust(1))
    const final = await ap(f)
    assert.equal(final.id, original.id)
    assert.equal(Number(final.total_amount), 98.89)
    assert.equal(Number(final.balance), 98.89)
    assert.equal(Number(final.confirm_status), 0)
    assert.equal(final.settlement_type, original.settlement_type)
    assert.deepEqual(final.due_date, original.due_date)
    if (legacy) assert.equal(final.cash_projection, null)
    else assert.equal(Number(final.cash_projection.payable), 100)
    const facts = () => one(
      `SELECT (SELECT SUM(remaining_qty) FROM inventory_containers WHERE status=1 AND product_id=? AND warehouse_id=?) AS actual,
              (SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?) AS cached,
              (SELECT SUM(amount) FROM payment_adjustments WHERE payment_record_id=? AND status=1) AS adjusted,
              (SELECT SUM(total_amount) FROM payment_records WHERE type=1 AND order_id=?) AS payable`,
      [f.product.id, warehouse.id, f.product.id, warehouse.id, original.id, f.poId],
    )
    const state = await facts()
    assert.deepEqual([state.actual, state.cached, state.adjusted, state.payable].map(Number), [10, 10, 1.11, 98.89])
    await finish()
    assert.deepEqual(await facts(), state)
    if (legacy) {
      const create = key => post('/returns/purchase', {
        supplierId: supplier.id, supplierName: supplier.name, warehouseId: warehouse.id, warehouseName: warehouse.name,
        purchaseOrderId: f.poId, purchaseOrderNo: final.order_no, items: [{ sourceItemId: f.purchaseItemId,
          productId: f.product.id, productCode: f.product.code, productName: f.product.name, unit: '个', quantity: 1, unitPrice: 10 }],
      }, { headers: { 'X-Request-Key': key } })
      // 原价100，生效折让1.11，只有98.89是正确净额。故意漏扣折让与合法旧账分别验证。
      const validKey = randomUUID()
      const valid = await create(validKey)
      const returns = () => rows('SELECT id,total_amount,status FROM purchase_returns WHERE purchase_order_id=? ORDER BY id', [f.poId])
      const before = await returns()
      try {
        await pool.query('UPDATE payment_records SET total_amount=100,balance=100 WHERE id=?', [original.id])
        const invalid = await create(randomUUID())
        console.log('旧采购折让后退货开单', { correct: valid.status, ignoredDiscount: invalid.status })
        assert.equal(invalid.status, 409)
        assert.equal(invalid.data.code, 'PURCHASE_CASH_BASIS_REQUIRED')
        assert.deepEqual(await returns(), before)
      } finally {
        await pool.query('UPDATE payment_records SET total_amount=?,balance=? WHERE id=?',
          [final.total_amount, final.balance, original.id])
      }
      const pr = ok(valid)
      assert.equal(before.length, 1)
      assert.equal(Number(before[0].total_amount), 10)
      assert.equal(ok(await create(validKey)).id, pr.id)
      assert.deepEqual(await returns(), before)
      assert.deepEqual(await facts(), state)
      assert.equal((await ap(f)).cash_projection, null)
      ok(await post('/returns/purchase/' + pr.id + '/cancel', {}))
    }
  })
}

test('既有折让仍差一分时末箱上架完整回滚，核清原账后同键仅入库一次', async () => {
  const f = await fixture(10, { taskQty: 4 })
  await put(f, (await receive(f, 4)).containers[0])
  const { id } = await ap(f)
  ok(await post(`/payments/${id}/adjustments`, { amount: 0.01, adjustType: 'discount', reason: '末箱上架折让' },
    { headers: { 'X-Request-Key': randomUUID() } }))
  const valid = await ap(f)
  assert.equal(Number(valid.total_amount), 39.99)
  const next = ok(await post('/inbound-tasks', { supplierId: supplier.id, supplierName: supplier.name,
    items: [{ purchaseItemId: f.purchaseItemId, qty: 6 }] }))
  taskIds.push(next.taskId)
  const last = { ...f, taskId: next.taskId }
  ok(await post(`/inbound-tasks/${last.taskId}/submit`))
  const [box] = (await receive(last, 6)).containers
  const key = randomUUID()
  // 只在本例中模拟已被旧版覆盖的折让。已审向量与原调整单均保持原值。
  await pool.query('UPDATE payment_records SET total_amount=40, balance=40 WHERE id=?', [id])
  const state = async () => ({
    stage: await task(last), activity: await snapshot(last), payable: await ap(f),
    containers: await rows('SELECT id,status,remaining_qty FROM inventory_containers WHERE product_id=? ORDER BY id', [f.product.id]),
    stock: await one('SELECT quantity FROM inventory_stock WHERE warehouse_id=? AND product_id=?', [warehouse.id, f.product.id]),
    receipts: await rows('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [key]),
  })
  const before = await state()
  const denied = await post(`/inbound-tasks/${last.taskId}/putaway`,
    { containerId: box.containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': key } })
  assert.equal(denied.status, 409)
  assert.equal(denied.data.code, 'PURCHASE_CASH_BASIS_REQUIRED')
  assert.deepEqual(await state(), before)
  await pool.query('UPDATE payment_records SET total_amount=?, balance=? WHERE id=?', [valid.total_amount, valid.balance, id])
  const [adjustment] = await rows('SELECT id,party_id FROM payment_adjustments WHERE payment_record_id=?', [id])
  assert.equal(Number(adjustment.party_id), Number(supplier.id))
  for (const fault of ['调整单', '应付']) {
    if (fault === '调整单') await pool.query('UPDATE payment_adjustments SET party_id=? WHERE id=?', [Number(supplier.id) + 100, adjustment.id])
    else await pool.query('UPDATE payment_records SET party_id=? WHERE id=?', [Number(supplier.id) + 100, id])
    try {
      const initial = await state()
      const conflict = await post(`/inbound-tasks/${last.taskId}/putaway`,
        { containerId: box.containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': key } })
      assert.equal(conflict.status, 409, fault + '与原采购供应商冲突时不能补收')
      assert.equal(conflict.data.code, 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED')
      assert.deepEqual(await state(), initial)
    } finally {
      await pool.query('UPDATE payment_adjustments SET party_id=? WHERE id=?', [supplier.id, adjustment.id])
      await pool.query('UPDATE payment_records SET party_id=NULL WHERE id=?', [id])
    }
  }
  await put(last, box, key)
  const accepted = await state()
  assert.equal(Number(accepted.stock.quantity), 10)
  assert.equal(Number(accepted.payable.total_amount), 99.99)
  assert.equal(accepted.receipts.length, 1)
  await put(last, box, key)
  assert.deepEqual(await state(), accepted)
})

test('同任务收货/上架/结案并发按任务锁串行；同键并发结案一次', async () => {
  const f = await fixture()
  const r = await receive(f, 20)
  const key = randomUUID()
  const results = await Promise.all([
    post(`/inbound-tasks/${f.taskId}/putaway`, { containerId: r.containers[0].containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': randomUUID() } }),
    post(`/inbound-tasks/${f.taskId}/receive`, { productId: f.product.id, packages: [{ qty: 30 }] }, { headers: { ...headers, 'X-Request-Key': randomUUID() } }),
    post(`/inbound-tasks/${f.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': key } }),
    post(`/inbound-tasks/${f.taskId}/close-receiving`, {}, { headers: { 'X-Request-Key': key } }),
  ])
  ok(results[0]); ok(results[2]); ok(results[3]); assert.deepEqual(results[2].data.data, results[3].data.data)
  assert.ok([200, 400].includes(results[1].status))
  const received = Number((await one('SELECT SUM(received_qty) AS qty FROM inbound_task_items WHERE task_id=?', [f.taskId])).qty)
  assert.ok([20, 50].includes(received))
  const waiting = await rows('SELECT id FROM inventory_containers WHERE inbound_task_id=? AND status=4', [f.taskId])
  for (const c of waiting) await put(f, { containerId: c.id })
  assert.equal((await task(f)).status, 4); assert.equal(Number((await ap(f)).total_amount), received * 10)
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM inbound_task_events WHERE task_id=? AND event_type='receiving_closed'", [f.taskId])).n), 1)
  assert.equal((await post(`/inbound-tasks/${f.taskId}/receive`, { productId: f.product.id, packages: [{ qty: 1 }] }, { headers })).status, 400)
})
test('错误任务/非法阶段/他仓与设备仓拒绝，提前上架同键回放也不绕过范围', async () => {
  const f = await fixture(); const other = await fixture()
  for (const qty of [1.5, 1.001]) {
    const rejected = await post(`/inbound-tasks/${f.taskId}/receive`, { productId: f.product.id, packages: [{ qty }] }, { headers })
    assert.equal(rejected.status, 400)
    assert.ok(['QTY_INTEGER_REQUIRED', 'QTY_DECIMALS_EXCEEDED'].includes(rejected.data.code))
  }
  const r = await receive(f, 20); const otherR = await receive(other, 20)
  assert.equal((await post(`/inbound-tasks/${f.taskId}/putaway`, { containerId: otherR.containers[0].containerId, locationId: location.id }, { headers })).status, 400)
  await assert.rejects(inbound.putaway(f.taskId, { containerId: r.containers[0].containerId, locationId: location.id }, operator, { scopeWarehouseIds: [] }), { statusCode: 403 })
  await assert.rejects(inbound.putaway(f.taskId, { containerId: r.containers[0].containerId, locationId: location.id }, operator, { pdaWarehouseId: warehouse.id + 999 }), { statusCode: 403 })
  const key = randomUUID(); await put(f, r.containers[0], key)
  const before = await snapshot(f)
  await put(f, r.containers[0], key); assert.deepEqual(await snapshot(f), before)
  await assert.rejects(inbound.putaway(f.taskId, { containerId: r.containers[0].containerId, locationId: location.id }, operator, { requestKey: key, scopeWarehouseIds: [] }), { statusCode: 403 })
})

test('收货阶段、上架进度和打印异常独立，收货中不被覆盖', () => {
  const { buildReceiptStatus } = require('../backend/src/modules/inbound-tasks/inbound-tasks.status')
  assert.deepEqual(buildReceiptStatus({ status: 2, auditStatus: 0, putawayStatus: { key: 'putting_away' }, exceptionFlags: { hasException: true } }), { key: 'receiving', label: '收货中' })
  assert.deepEqual(buildReceiptStatus({ status: 4, auditStatus: 1, exceptionFlags: { hasException: true } }), { key: 'audited', label: '已完成' })
})

async function inTransitAfterEarlyPutaway() {
  const f = await fixture(10)
  const { containers: [box] } = await receive(f, 4)
  await put(f, box)
  const code = 'W0-' + randomUUID().slice(0, 8)
  const destination = await insert('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [code, code])
  destinationIds.push(destination)
  const transfer = ok(await post('/transfer', {
    fromWarehouseId: warehouse.id, fromWarehouseName: warehouse.name,
    toWarehouseId: destination, toWarehouseName: code,
    items: [{ productId: f.product.id, productCode: f.product.code, productName: f.product.name, unit: '个', quantity: 4 }],
  }))
  transferIds.push(transfer.id)
  ok(await post('/transfer/' + transfer.id + '/confirm'))
  ok(await post('/transfer/' + transfer.id + '/scan-out', { containerBarcode: box.containerCode }, { headers }))
  return { f, box, destination }
}
test('在途箱不计入收货待上架明细、数量与超时标记', async () => {
  const { f, box, destination } = await inTransitAfterEarlyPutaway()
  const queries = require('../backend/src/modules/inbound-tasks/inbound-tasks.query')
  const summary = (await queries.loadInboundTaskClosureSummary([f.taskId])).get(f.taskId)
  assert.equal(summary.waitingContainers, 0)
  assert.equal(summary.waitingQty, 0)
  assert.equal(summary.putawayQty, 4)
  assert.equal(summary.totalContainers, 1)
  assert.deepEqual(await queries.listWaitingContainers(f.taskId, [warehouse.id]), [])
  await pool.query('UPDATE inventory_containers SET putaway_deadline_at=DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id=?', [box.containerId])
  assert.ok(!(await queries.listAllPendingPutawayContainers([warehouse.id, destination])).some(row => Number(row.id) === Number(box.containerId)))
  assert.equal(Number((await one('SELECT is_overdue FROM inventory_containers WHERE id=?', [box.containerId])).is_overdue), 0)
})
test('提前上架的在途箱不会阻止末箱收货结算', async () => {
  const { f } = await inTransitAfterEarlyPutaway()
  const { containers: [last] } = await receive(f, 6)
  await put(f, last)
  assert.equal(Number((await task(f)).audit_status), 1)
  assert.equal(Number((await ap(f)).total_amount), 100)
})

test('工作台与履约仅展示收货仓仍待上架的箱和打印异常', async () => {
  const { fetchRoleWorkbenchRows } = require('../backend/src/modules/reports/reports.query')
  const { getInboundClosureThresholds } = require('../backend/src/utils/inboundThresholds')
  const { detect } = require('../backend/src/modules/fulfillment/fulfillment.detect')
  const thresholds = await getInboundClosureThresholds()
  const workbench = () => fetchRoleWorkbenchRows({ thresholds, scopeWarehouseIds: [warehouse.id], batchSize: 200 })
  const initialCount = Number((await workbench()).waitingPutawayCount.count)
  const { f, box, destination } = await inTransitAfterEarlyPutaway()
  const { containers: [waiting] } = await receive(f, 2)
  const [source] = await rows('SELECT transfer_order_id, warehouse_id FROM inventory_containers WHERE id=?', [box.containerId])
  const ids = [box.containerId, waiting.containerId]
  await rows('UPDATE inventory_containers SET putaway_deadline_at=NOW()-INTERVAL 1 DAY WHERE id IN (?)', [ids])
  const printIds = []
  for (const id of ids) {
    printIds.push(await insert("INSERT INTO print_jobs (ref_type,ref_id,title,content,status) VALUES ('inventory_container',?,?,?,3)", [id, ref, ref]))
  }
  async function check() {
    const report = await workbench()
    assert.equal(Number(report.waitingPutawayCount.count), initialCount + 1)
    assert.deepEqual(report.waitingPutawayRows.map(c => Number(c.id)).filter(id => ids.includes(id)), [waiting.containerId])
    const issues = await detect(pool, 'inbound', { id: f.taskId, status: 2, warehouse_id: warehouse.id })
    assert.deepEqual(issues.map(i => i.key).sort(), [`putaway:${waiting.containerId}`, `print:${printIds[1]}`].sort())
  }
  await check()
  // 分别只保留在途标记或异仓，覆盖两项独立条件。
  try {
    await rows('UPDATE inventory_containers SET warehouse_id=? WHERE id=?', [warehouse.id, box.containerId])
    await check()
    await rows('UPDATE inventory_containers SET transfer_order_id=NULL, warehouse_id=? WHERE id=?', [destination, box.containerId])
    await check()
  } finally {
    await rows('UPDATE inventory_containers SET transfer_order_id=?, warehouse_id=? WHERE id=?', [source.transfer_order_id, source.warehouse_id, box.containerId])
  }
})

test('首次收货冻结预算内部自洽却与采购行矛盾，必须连同库存和应付一起拒绝，复原后原键只入一次', async () => {
  const f = await fixture(4)
  const [box] = (await receive(f, 4)).containers
  const key = randomUUID()
  const read = async () => ({
    task: await task(f), changes: await snapshot(f), payable: await ap(f),
    containers: await rows('SELECT id,status,remaining_qty,location_id FROM inventory_containers WHERE product_id=? ORDER BY id', [f.product.id]),
    stock: await one('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [f.product.id, warehouse.id]),
    cost: await one('SELECT avg_cost FROM product_items WHERE id=?', [f.product.id]),
    receipts: await rows('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [key]),
  })
  const { cash_basis: original } = await one('SELECT cash_basis FROM purchase_orders WHERE id=?', [f.poId])
  assert.equal(original.gross, '40.00')
  const before = await read()
  async function rejectInvalidBasis() {
    const denied = await post('/inbound-tasks/' + f.taskId + '/putaway',
      { containerId: box.containerId, locationId: location.id }, { headers: { ...headers, 'X-Request-Key': key } })
    const after = await read()
    console.log('首次应付核对采购原行', { status: denied.status, payable: after.payable?.total_amount, stock: after.stock?.quantity })
    assert.equal(denied.status, 409)
    assert.equal(denied.data.code, 'PURCHASE_CASH_BASIS_REQUIRED')
    assert.deepEqual(after, before)
  }
  try {
    await pool.query(`UPDATE purchase_orders SET cash_basis=JSON_SET(cash_basis,
      '$.gross','40.01','$.items[0].amount','40.01') WHERE id=?`, [f.poId])
    await rejectInvalidBasis()
    // 非空 JSON 不是历史单的 SQL NULL。驱动解码后 null、false 或 0 均不能退化为旧单。
    for (const invalid of ['null', 'false', '0']) {
      await pool.query('UPDATE purchase_orders SET cash_basis=? WHERE id=?', [invalid, f.poId])
      await rejectInvalidBasis()
    }
  } finally {
    await pool.query('UPDATE purchase_orders SET cash_basis=? WHERE id=?', [JSON.stringify(original), f.poId])
  }
  await put(f, box, key)
  const complete = await read()
  assert.deepEqual([+complete.stock.quantity, +complete.payable.total_amount, +complete.payable.balance], [4, 40, 40])
  assert.equal(complete.receipts.length, 1)
  await put(f, box, key)
  assert.deepEqual(await read(), complete)
})
