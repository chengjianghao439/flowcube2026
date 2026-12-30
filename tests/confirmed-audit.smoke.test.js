'use strict'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
require('./helpers/testEnvironment').validateTestEnvironment()
process.env.DISABLE_PRINT_JOB_SWEEPER = '1'
const { prepareSmokeContext, login } = require('./helpers/smokeTestKit')
const { pool } = require('../backend/src/config/db')
const sale = require('../backend/src/modules/sale/sale.service')
const stock = require('../backend/src/modules/inventory/inventory.service')
const checks = require('../backend/src/modules/stockcheck/stockcheck.service')
const outbound = require('../backend/src/modules/stock-outbound/stock-outbound.service')
const engine = require('../backend/src/engine/containerEngine')
let ctx, operator, token, limited, productId, wh2, containers, taskId
const saleIds = []
const prefix = 'CONF' + crypto.randomBytes(5).toString('hex')
const q = (sql, params) => pool.query(sql, params)
before(async () => {
  ctx = await prepareSmokeContext()
  const admin = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
  token = admin.token; operator = { userId: Number(admin.user.id), realName: '测试' }
  assert.ok(Number.isSafeInteger(operator.userId) && operator.userId > 0)
  limited = await login(ctx.http, 'smoke_limited', 'SmokeLimited123!')
  const [p] = await q('INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,?,?,1)', [prefix, '审计回归商品', '件'])
  productId = p.insertId
  const [w] = await q('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [prefix, '审计回归仓库'])
  wh2 = w.insertId; containers = []
  const c = await pool.getConnection()
  try {
    await c.beginTransaction()
    for (const warehouseId of [ctx.warehouse.id, wh2]) {
      await engine.lockStockDimension(c, productId, warehouseId)
      containers.push(await engine.createContainer(c, { productId, warehouseId, initialQty: 10, unit: '件', sourceType: engine.SOURCE_TYPE.MANUAL, sourceRefId: operator.userId, containerStatus: engine.CONTAINER_STATUS.PENDING_PUTAWAY }))
      await engine.promotePendingContainerToActive(c, containers.at(-1).containerId, productId, warehouseId)
      await engine.syncStockFromContainers(c, productId, warehouseId)
    }
    await c.commit()
  } catch (e) { await c.rollback(); throw e } finally { c.release() }
})
after(async () => {
  // 部分发货金额夹具只模拟本用例所需状态，不进入其他会计套件的全库来源审计。
  if (saleIds.length) {
    await q('UPDATE inventory_containers SET locked_by_task_id=NULL WHERE locked_by_task_id IN (SELECT id FROM warehouse_tasks WHERE sale_order_id IN (?))', [saleIds])
    await q('UPDATE sale_order_items SET shipped_qty=0,dispatched_qty=0 WHERE order_id IN (?)', [saleIds])
    await q('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE sale_order_id IN (?)', [saleIds])
    await q('UPDATE sale_orders SET deleted_at=NOW() WHERE id IN (?)', [saleIds])
  }
  if (ctx) await ctx.close()
  await pool.end()
})
const payload = () => ({ customerId: ctx.customer.id, warehouseId: ctx.warehouse.id, items: [{ productId, quantity: 2, unitPrice: 1.2345 }], operator })
test('sale draft identical update replays without replacing line IDs or adding events', async () => {
  const order = await sale.create({ ...payload(), requestKey: prefix + 'create' }); saleIds.push(order.id)
  const input = { ...payload(), remark: 'edit', requestKey: prefix + 'edit' }
  await sale.update(order.id, input)
  const [before] = await q('SELECT id FROM sale_order_items WHERE order_id=?', [order.id])
  await sale.update(order.id, input)
  const [after] = await q('SELECT id FROM sale_order_items WHERE order_id=?', [order.id])
  assert.deepEqual(after, before)
  const [[events]] = await q("SELECT COUNT(*) n FROM sale_order_events WHERE sale_order_id=? AND event_type='updated'", [order.id])
  assert.equal(events.n, 1)
})
test('partially shipped close preserves its original rounded line budget and receivable', async () => {
  const order = await sale.create({ ...payload(), requestKey: prefix + 'partial' }); saleIds.push(order.id)
  // Freeze the real original 2.47 budget before simulating this test's one-unit shipped endpoint.
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[source]] = await conn.query('SELECT * FROM sale_orders WHERE id=? FOR UPDATE', [order.id])
    await require('../backend/src/modules/sale/sale.ordinary-return-money').prepareShipment(conn, source)
    await conn.commit()
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
  await q('UPDATE sale_order_items SET shipped_qty=1,dispatched_qty=1 WHERE order_id=?', [order.id])
  await q('UPDATE sale_orders SET status=3 WHERE id=?', [order.id])
  const [task] = await q("INSERT INTO warehouse_tasks(task_no,task_type,sale_order_id,warehouse_id,warehouse_name,status,sale_order_no,customer_id,customer_name) VALUES(?,'sale_out',?,?,?,7,?,?,?)", [prefix, order.id, ctx.warehouse.id, ctx.warehouse.name, order.orderNo, ctx.customer.id, ctx.customer.name])
  taskId = task.insertId
  await q("INSERT INTO warehouse_task_items(task_id,product_id,product_code,product_name,unit,required_qty,picked_qty) VALUES(?,?,?,'审计回归商品','件',1,1)", [taskId, productId, prefix])
  await q("INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,confirm_status) VALUES(2,?,?,'审计客户',1.24,0,1.24,1,1)", [order.id, order.orderNo])
  await sale.cancel(order.id, operator, null, prefix + 'close')
  const [[row]] = await q('SELECT amount FROM sale_order_items WHERE order_id=?', [order.id])
  // 2.47 / 2 = 1.235, half-up to cents is 1.24; do not replace the frozen budget with a fresh one-unit price.
  assert.equal(row.amount, '1.2400')
  const [[ar]] = await q('SELECT total_amount,balance FROM payment_records WHERE type=2 AND order_id=?', [order.id])
  assert.deepEqual(ar, { total_amount: '1.2400', balance: '1.2400' })
})
test('PDA ticket rejects other JWT for work and renewal while owner works', async () => {
  const headers = ctx.pdaHeaders()
  assert.equal((await ctx.http.get('/api/pda/todo-counts', { token, headers })).status, 200)
  assert.equal((await ctx.http.get('/api/pda/todo-counts', { token: limited.token, headers })).status, 403)
  assert.equal((await ctx.http.post('/api/pda/sessions/renew', { token: limited.token, headers, json: {} })).status, 403)
})
test('outbound retries once, same key on another warehouse performs its own deduction', async () => {
  for (const [index, warehouseId] of [ctx.warehouse.id, wh2].entries()) {
    const application = {
      warehouseId, items: [{ productId, quantity: 1 }], operator, requestKey: prefix + 'createOut' + index,
    }
    const order = await outbound.create(application)
    assert.equal(order.status, 2)
    const [[before]] = await q('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, warehouseId])
    assert.equal(Number(before.quantity), 10)
    const input = {
      operator, pdaWarehouseId: warehouseId, scopeWarehouseIds: [warehouseId], requestKey: prefix + 'out',
      scans: [{ itemId: order.items[0].id, containerId: containers[index].containerId, qty: 1 }],
    }
    // 两仓分别读取详情与列表。取完单头、尚未取明细时，另一连接实际整单出库。
    const readOrder = async () => index === 0
      ? outbound.findById(order.id, [warehouseId])
      : (await outbound.findAll({ keyword: order.orderNo, scopeWarehouseIds: [warehouseId] })).list[0]
    let executed
    const prior = await require('./helpers/interleaved-read').interleave(
      /SELECT \* FROM stock_outbound_orders\b/i, readOrder,
      async () => { executed = await outbound.executeByPda(order.id, input) },
    )
    assert.equal(executed.id, order.id)
    assert.equal(executed.status, 3)
    assert.deepEqual(await outbound.executeByPda(order.id, input), executed)
    assert.equal(prior.status, 2)
    assert.equal(prior.items[0].executedQty, 0, '旧单头不拼入新实扣')
    assert.deepEqual(prior.scans, [])
    const current = await readOrder()
    assert.equal(current.status, 3)
    assert.equal(current.items[0].executedQty, 1)
    assert.equal(current.scans.length, 1)
    const original = JSON.parse(JSON.stringify(order))
    assert.deepEqual(JSON.parse(JSON.stringify(await outbound.create(application))), original)
  }
  const [rows] = await q('SELECT quantity FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId])
  assert.deepEqual(rows.map(r => Number(r.quantity)), [9, 9])
  await assert.rejects(stock.getContainerByBarcode(containers[1].barcode, [ctx.warehouse.id]), e => e.statusCode === 403)
})
async function recordCount(checkId, itemId, scans) {
  const warehouseId = ctx.warehouse.id
  const detail = await checks.getScanItems(checkId, [warehouseId])
  const item = detail.items.find(i => i.id === itemId)
  const result = await checks.saveItemContainerScans(checkId, itemId, scans, operator, [warehouseId],
    prefix + 'scan' + itemId, warehouseId, item.formalVersion)
  assert.equal(result.scannedContainers, scans.length)
  return result
}

async function approveCount(checkId) {
  const warehouseId = ctx.warehouse.id
  assert.equal((await checks.requestApproval(checkId, operator, [warehouseId], warehouseId)).status, 4)
  const { reviewVersion } = await checks.getScanItems(checkId, [warehouseId])
  assert.equal((await checks.approveDiff(checkId, operator, [warehouseId], warehouseId, { expectedReviewVersion: reviewVersion })).status, 5)
}

function submitCount(checkId, requestKey) {
  return checks.submit(checkId, operator, [ctx.warehouse.id], requestKey, ctx.warehouse.id)
}

const reserveForCount = (t, pid, qty) => require('./helpers/countReservation')(t, ctx, operator, pid, qty)

test('stockcheck rejects standard and scanned loss without changing counts or reservations', async t => {
  await reserveForCount(t, productId, 8)
  for (const mode of ['legacy', 'scanned', 'zero']) {
    const check = await checks.create({ warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, checkType: 2, productIds: [productId], operator })
    const [[item]] = await q('SELECT id FROM inventory_check_items WHERE check_id=? AND product_id=?', [check.id, productId])
    const actualQty = mode === 'zero' ? 0 : 5
    if (mode === 'legacy') {
      // 兼容旧单据已有盘亏实盘数、没有逐箱记录的分支，仍要经过申请、审批和预占检查。
      await q('UPDATE inventory_check_items SET actual_qty=5,diff_qty=-4 WHERE id=?', [item.id])
    } else {
      const saved = await recordCount(check.id, item.id, mode === 'zero' ? [] : [{ barcode: containers[0].barcode, countedQty: actualQty }])
      assert.equal(saved.actualQty, actualQty)
    }
    await approveCount(check.id)
    await assert.rejects(submitCount(check.id, prefix + 'check' + mode), { statusCode: 409, code: 'STOCKCHECK_RESERVED_SHORTAGE' })
    const [[row]] = await q('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, ctx.warehouse.id])
    assert.equal(Number(row.quantity), 9); assert.equal(Number(row.reserved), 8)
    const [[saved]] = await q('SELECT actual_qty FROM inventory_check_items WHERE id=?', [item.id])
    assert.equal(Number(saved.actual_qty), actualQty)
  }
})

test('unsupported import file returns a business 400 rather than a server error', async () => {
  const form = new FormData()
  form.append('file', new Blob(['fixture'], { type: 'application/octet-stream' }), 'fixture.bin')
  const result = await ctx.http.post('/api/import/products', { token, formData: form })
  assert.equal(result.status, 400)
  assert.equal(result.data.code, 'IMPORT_FILE_TYPE_INVALID')
})

test('scanned stockcheck rejects incomplete shelf counts without posting a loss against picked stock', async t => {
  await reserveForCount(t, productId, 6)
  const c = await pool.getConnection()
  let picked
  try {
    await c.beginTransaction()
    await engine.lockStockDimension(c, productId, ctx.warehouse.id)
    picked = await engine.createContainer(c, { productId, warehouseId: ctx.warehouse.id, initialQty: 6, unit: '件', sourceType: engine.SOURCE_TYPE.MANUAL, sourceRefId: operator.userId, containerStatus: engine.CONTAINER_STATUS.PENDING_PUTAWAY })
    await engine.promotePendingContainerToActive(c, picked.containerId, productId, ctx.warehouse.id)
    await c.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [taskId, picked.containerId])
    await engine.syncStockFromContainers(c, productId, ctx.warehouse.id)
    await c.commit()
  } catch (e) { await c.rollback(); throw e } finally { c.release() }
  t.after(() => q('UPDATE inventory_containers SET locked_by_task_id=NULL WHERE id=? AND locked_by_task_id=?', [picked.containerId, taskId]))
  const check = await checks.create({ warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, checkType: 2, productIds: [productId], operator })
  const [[item]] = await q('SELECT id FROM inventory_check_items WHERE check_id=?', [check.id])
  await assert.rejects(recordCount(check.id, item.id, [{ barcode: containers[0].barcode, countedQty: 9 }]),
    { statusCode: 409, code: 'STOCKCHECK_SCOPE_LOCKED' })
  await assert.rejects(checks.requestApproval(check.id, operator, [ctx.warehouse.id], ctx.warehouse.id), { code: 'STOCKCHECK_ITEMS_UNFILLED' })
  const result = await checks.findById(check.id)
  assert.deepEqual([result.status, result.items[0].actualQty, result.items[0].diffQty], [1, null, null])
  const [[logs]] = await q("SELECT COUNT(*) n FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=?", [check.id])
  assert.equal(+logs.n, 0)
  const [[row]] = await q('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, ctx.warehouse.id])
  assert.equal(Number(row.quantity), 15); assert.equal(Number(row.reserved), 6)
  const [[saved]] = await q('SELECT remaining_qty,locked_by_task_id FROM inventory_containers WHERE id=?', [picked.containerId])
  assert.equal(Number(saved.remaining_qty), 6); assert.equal(Number(saved.locked_by_task_id), taskId)
})

test('a later stockcheck shortage is rejected before the first container write', async t => {
  const [p] = await q('INSERT INTO product_items(code,name,unit) VALUES(?,?,?)', [prefix + 'B', '第二行测试商品', '件'])
  const secondId = p.insertId, c = await pool.getConnection()
  try {
    await c.beginTransaction()
    await engine.lockStockDimension(c, secondId, ctx.warehouse.id)
    const item = await engine.createContainer(c, { productId: secondId, warehouseId: ctx.warehouse.id, initialQty: 5, unit: '件', sourceType: engine.SOURCE_TYPE.MANUAL, sourceRefId: operator.userId, containerStatus: engine.CONTAINER_STATUS.PENDING_PUTAWAY })
    await engine.promotePendingContainerToActive(c, item.containerId, secondId, ctx.warehouse.id)
    await engine.syncStockFromContainers(c, secondId, ctx.warehouse.id)
    await c.commit()
  } catch (e) { await c.rollback(); throw e } finally { c.release() }
  const check = await checks.create({ warehouseId: ctx.warehouse.id, warehouseName: ctx.warehouse.name, checkType: 2, productIds: [productId, secondId], operator })
  const [items] = await q('SELECT id,product_id,book_qty FROM inventory_check_items WHERE check_id=? ORDER BY id', [check.id])
  assert.equal(items.length, 2)
  for (const [index, item] of items.entries()) {
    const [[box]] = await q(
      'SELECT barcode, remaining_qty FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND deleted_at IS NULL AND status=1 AND locked_by_task_id IS NULL',
      [item.product_id, ctx.warehouse.id],
    )
    const countedQty = Number(box.remaining_qty) - 1
    const scan = await recordCount(check.id, item.id, [{ barcode: box.barcode, countedQty }])
    assert.equal(scan.actualQty, countedQty)
    if (index === 1) await reserveForCount(t, item.product_id, Number(item.book_qty))
    const [[stock]] = await q('SELECT reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [item.product_id, ctx.warehouse.id])
    assert.equal(Number(stock.reserved), index === 1 ? Number(item.book_qty) : 0)
  }
  await approveCount(check.id)
  const originalGet = pool.getConnection.bind(pool)
  let writes = 0
  pool.getConnection = async () => {
    const conn = await originalGet()
    return new Proxy(conn, { get(target, key) {
      if (key === 'query') return (sql, values) => { if (/UPDATE inventory_containers/.test(sql)) writes++; return target.query(sql, values) }
      return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
    } })
  }
  try { await assert.rejects(submitCount(check.id, prefix + 'all-lines'), e => e.code === 'STOCKCHECK_RESERVED_SHORTAGE') }
  finally { pool.getConnection = originalGet }
  assert.equal(writes, 0)
})

test('其他出库草稿、下发和有效预占', t => require('./helpers/outboundPreflight')(t, {
  customerId: ctx.customer.id, warehouseId: wh2, operator, prefix,
}))

test('非销售出库扫码保护有效销售占用', t => require('./helpers/outboundReservationCoverage')(t, {
  customerId: ctx.customer.id, warehouseId: ctx.warehouse.id, prefix,
  operator: { userId: ctx.warehouseUser.id, realName: '测试作业员' }, approver: operator,
}))

test('逐箱实扣先核实再落账且整仓余量守恒', t => require('./helpers/specificContainerDeduction')(t, {
  warehouseId: wh2, prefix,
}))

test('其他出库两件商品交错多行实扣和整单回滚', t => require('./helpers/outboundMultiLine')(t, {
  warehouseId: wh2, prefix, operator,
}))

test('独立报废单的参考估价、执行快照和字段上限', t => require('./helpers/disposalValuation')(t, {
  warehouseId: ctx.warehouse.id, prefix, operator: { userId: ctx.warehouseUser.id, realName: '测试作业员' }, approver: operator,
}))

test('报废分行实扣、成本和台账在同一事务，任何缺行都须回滚', async t => {
  const unbind = await require('./helpers/printClientIdentity').bindSmokePrintUse(ctx, 'container_label')
  try {
    await require('./helpers/disposalBatch')(t, {
      warehouseId: ctx.warehouse.id, prefix, operator: { userId: ctx.warehouseUser.id, realName: '测试作业员' }, approver: operator,
    })
  } finally { await unbind() }
})

test('多商品实扣必须先整单核对，拒绝跨商品抵销、逐组漏账和附带变动', t => require('./helpers/outboundProductGroup')(t, {
  warehouseId: wh2, otherWarehouseId: ctx.warehouse.id, prefix,
}))

test('处置建议、列表、详情和 PDA 待办在并发提交时各自一致', t => require('./helpers/disposalRead')(t, {
  warehouseId: wh2, otherWarehouseId: ctx.warehouse.id, prefix,
  operator: { userId: ctx.warehouseUser.id, realName: '测试作业员' }, approver: operator,
}))

test('处置建议按仓库和出库日期筛选，条数与明细只读取一次', t => require('./helpers/disposalSuggestions')(t, {
  warehouseId: wh2, otherWarehouseId: ctx.warehouse.id, prefix,
}))
