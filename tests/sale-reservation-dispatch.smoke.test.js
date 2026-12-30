'use strict'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { prepareSmokeContext, dbQuery } = require('./helpers/smokeTestKit')
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')
const { createContainer, syncStockFromContainers, SOURCE_TYPE, CONTAINER_STATUS } = require('../backend/src/engine/containerEngine')

let ctx, token, product, customer, primaryWarehouse, otherWarehouse
async function post(path, json = {}, requestKey = randomUUID()) {
  return ctx.http.post('/api/sale' + path, { token, json, headers: { 'X-Request-Key': requestKey } })
}
function ok(response) {
  assert.ok(response.ok, JSON.stringify(response.data))
  return response.data.data
}
before(async () => {
  ctx = await prepareSmokeContext({ requestTimeoutMs: 15000 })
  const [user] = await dbQuery(ctx.pool, "SELECT id FROM sys_users WHERE username='smoke_admin'")
  token = await issueFixtureAccessToken(ctx.pool, user.id)
  const code = 'W0-' + randomUUID().slice(0, 8)
  const [p] = await ctx.pool.query("INSERT INTO product_items (code,name,unit,sale_price_a) VALUES (?,?,'个',5)", [code, code])
  product = { productId: p.insertId, productCode: code, productName: code, unit: '个', quantity: 10, unitPrice: 5 }
  const [customerRow] = await ctx.pool.query('INSERT INTO sale_customers (code,name) VALUES (?,?)', [code, code])
  customer = { id: customerRow.insertId, name: code }
  const warehouses = []
  for (const name of [code + '-A', code + '-B']) {
    const [row] = await ctx.pool.query('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [name, name])
    warehouses.push({ id: row.insertId, name })
  }
  primaryWarehouse = warehouses[0]
  otherWarehouse = warehouses[1]
  const conn = await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    for (const warehouse of [primaryWarehouse, otherWarehouse]) {
      await createContainer(conn, { productId: p.insertId, warehouseId: warehouse.id, initialQty: 100,
        unit: '个', sourceType: SOURCE_TYPE.TRANSFER, sourceRefId: p.insertId,
        sourceRefType: 'test_seed', sourceRefNo: code, containerStatus: CONTAINER_STATUS.ACTIVE })
      await syncStockFromContainers(conn, p.insertId, warehouse.id)
    }
    await conn.commit()
  } catch (error) { await conn.rollback(); throw error } finally { conn.release() }
})
after(async () => {
  try { if (ctx) await cleanupFixtureSessionFamilies(ctx.pool) }
  finally { if (ctx) await ctx.close(); await require('../backend/src/config/db').pool.end() }
})
async function order(warehouses = [primaryWarehouse]) {
  const { id } = ok(await post('', { customerId: customer.id, customerName: customer.name,
    warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name,
    items: warehouses.map(w => ({ ...product, warehouseId: w.id, warehouseName: w.name })) }))
  const lines = await dbQuery(ctx.pool, 'SELECT id FROM sale_order_items WHERE order_id=? ORDER BY id', [id])
  return { id, lines }
}
async function snapshot(id) {
  const lines = await dbQuery(ctx.pool, 'SELECT warehouse_id,reserved_qty,dispatched_qty FROM sale_order_items WHERE order_id=? ORDER BY id', [id])
  const tasks = await dbQuery(ctx.pool, 'SELECT id FROM warehouse_tasks WHERE sale_order_id=? ORDER BY id', [id])
  const events = await dbQuery(ctx.pool, 'SELECT id FROM sale_order_events WHERE sale_order_id=? ORDER BY id', [id])
  return { lines, tasks, events }
}
test('占库拒绝重复明细，即使分配仓库不同或总量未超限', async () => {
  const { id, lines: [line] } = await order()
  const before = await snapshot(id)
  for (const warehouse of [primaryWarehouse, otherWarehouse]) {
    const response = await post('/' + id + '/reserve', { items: [
      { id: line.id, qty: 1, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name },
      { id: line.id, qty: 1, warehouseId: warehouse.id, warehouseName: warehouse.name },
    ] })
    assert.equal(response.status, 400)
    assert.match(response.data.message, /重复/)
    assert.deepEqual(await snapshot(id), before)
  }
})
test('换仓占库覆盖未选行和单头回退仓，同时保留合法分仓', async () => {
  const { id, lines } = await order([primaryWarehouse, otherWarehouse])
  await ctx.pool.query('UPDATE sale_order_items SET warehouse_id=NULL WHERE id=?', [lines[0].id])
  const before = await snapshot(id)
  const response = await post('/' + id + '/reserve', { items: [{ id: lines[1].id, qty: 1, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name }] })
  assert.equal(response.status, 400)
  assert.match(response.data.message, /重复明细/)
  assert.deepEqual(await snapshot(id), before)
  const items = [primaryWarehouse, otherWarehouse].map((warehouse, i) => ({
    id: lines[i].id, qty: 1, warehouseId: warehouse.id, warehouseName: warehouse.name,
  }))
  ok(await post('/' + id + '/reserve', { items }))
})
for (const flag of ['adjustment_requested_at', 'cancel_requested_at']) {
  test('挂起任务拒绝新的出库并保留原键回执 ' + flag, async () => {
    const { id, lines: [line] } = await order()
    ok(await post('/' + id + '/reserve'))
    const payload = { items: [{ id: line.id, qty: 1 }] }
    const key = randomUUID()
    ok(await post('/' + id + '/ship', payload, key))
    // 原任务挂起时，最近任务可能指向同单另一个批次。
    const first = (await snapshot(id)).tasks[0]
    ok(await post('/' + id + '/ship', payload))
    await ctx.pool.query('UPDATE warehouse_tasks SET ' + flag + '=NOW() WHERE id=?', [first.id])
    const before = await snapshot(id)
    ok(await post('/' + id + '/ship', payload, key))
    const response = await post('/' + id + '/ship', payload)
    assert.equal(response.status, 409)
    assert.match(response.data.message, /取消|改单/)
    assert.deepEqual(await snapshot(id), before)
  })
}
test('减量后的显式、整单派发均受当前订单量约束', async () => {
  const { id, lines: [line] } = await order()
  ok(await post('/' + id + '/reserve'))
  ok(await post('/' + id + '/ship', { items: [{ id: line.id, qty: 2 }] }))
  await ctx.pool.query('UPDATE sale_order_items SET quantity=3 WHERE id=?', [line.id])
  const before = await snapshot(id)
  const response = await post('/' + id + '/ship', { items: [{ id: line.id, qty: 2 }] })
  assert.equal(response.status, 400)
  assert.deepEqual(await snapshot(id), before)
  ok(await post('/' + id + '/ship'))
  const after = await snapshot(id)
  assert.equal(Number(after.lines[0].dispatched_qty), 3)
  assert.equal(after.tasks.length, 2)
  assert.equal((await post('/' + id + '/ship')).status, 400)
  assert.deepEqual(await snapshot(id), after)
})

test('部分释占、原键重放和原释放批次续占共用真实明细', async () => {
  const { id, lines: [line] } = await order()
  ok(await post('/' + id + '/reserve'))
  const before = await snapshot(id)
  const item = { id: line.id, qty: 3 }
  const repeated = await post('/' + id + '/release', { items: [item, item] })
  assert.equal(repeated.status, 400)
  assert.match(repeated.data.message, /重复/)
  assert.deepEqual(await snapshot(id), before)

  const releaseKey = randomUUID()
  ok(await post('/' + id + '/release', { items: [item] }, releaseKey))
  const released = await snapshot(id)
  assert.equal(Number(released.lines[0].reserved_qty), 7)
  ok(await post('/' + id + '/release', { items: [item] }, releaseKey))
  assert.deepEqual(await snapshot(id), released)
  const detail = async () => ok(await ctx.http.get('/api/sale/' + id, { token }))
  const [batch] = (await detail()).releaseBatches
  assert.ok(batch)
  assert.deepEqual(batch.lines, [{ itemId: line.id, warehouseId: primaryWarehouse.id, unit: '个', qty: 3, remaining: 3 }])
  const preview = ok(await ctx.http.get('/api/sale/' + id + '/reserve-preview', { token }))
  ok(await post('/' + id + '/reserve', {
    releaseEventId: batch.id, releaseProofVersion: batch.proofVersion,
    expectedReserveFingerprint: preview.reserveFingerprint, expectedReservationEventId: preview.reservationEventId,
    items: [{ ...item, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name }],
  }))
  assert.equal(Number((await snapshot(id)).lines[0].reserved_qty), 10)
  assert.equal((await detail()).releaseBatches[0].lines[0].remaining, 0)
})

for (const operation of ['预览', '补占', '发送仓库', '释放部分', '取消占库', '取消销售单', '占库期改单']) {
  test('尚未发货时累计已占和本单有效明细不符，拒绝' + operation + '并保留回执', async () => {
    const { id, lines: [line] } = await order()
    const key = randomUUID()
    const payload = { items: [{ id: line.id, qty: 4, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name }] }
    const reserve = () => post('/' + id + '/reserve', payload, key)
    const original = ok(await reserve())
    // 仓库总账与明细都正确，仅订单累计量多记一件。
    await ctx.pool.query('UPDATE sale_order_items SET reserved_qty=5 WHERE id=?', [line.id])
    const request = randomUUID()
    const one = { items: [{ ...payload.items[0], qty: 1 }] }
    const action = () => {
      if (operation === '占库期改单') return ctx.http.put('/api/sale/' + id + '/adjust', {
        token, headers: { 'X-Request-Key': request }, json: {
          customerId: customer.id, customerName: customer.name, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name,
          items: [{ ...product, quantity: 9, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name }],
        },
      })
      if (operation === '取消销售单') return post('/' + id + '/cancel', {}, request)
      if (operation === '预览') return ctx.http.get('/api/sale/' + id + '/reserve-preview', { token })
      if (operation === '补占') return post('/' + id + '/reserve', one, request)
      if (operation === '发送仓库') return post('/' + id + '/ship', { items: [{ id: line.id, qty: 1 }] }, request)
      return post('/' + id + '/release', operation === '取消占库' ? {} : { items: [{ id: line.id, qty: 1 }] }, request)
    }
    const state = async () => ({
      ...await snapshot(id),
      status: await dbQuery(ctx.pool, 'SELECT status,total_amount FROM sale_orders WHERE id=?', [id]),
      detail: await dbQuery(ctx.pool, 'SELECT id,quantity,amount FROM sale_order_items WHERE order_id=? ORDER BY id', [id]),
      ledger: await dbQuery(ctx.pool, "SELECT id,qty,status FROM stock_reservations WHERE ref_id=? AND ref_type='sale_order' ORDER BY id", [id]),
      stock: await dbQuery(ctx.pool, 'SELECT reserved,quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [product.productId, primaryWarehouse.id]),
      requests: await dbQuery(ctx.pool, 'SELECT id FROM operation_requests WHERE request_key=?', [request]),
    })
    const before = await state()
    assert.deepEqual(ok(await reserve()), original)
    const refused = await action()
    assert.equal(refused.status, 409)
    assert.equal(refused.data.code, 'SALE_RESERVATION_LEDGER_MISMATCH')
    assert.deepEqual(await state(), before)
    await ctx.pool.query('UPDATE sale_order_items SET reserved_qty=4 WHERE id=?', [line.id])
    ok(await action())
    const after = await state()
    ok(await action())
    assert.deepEqual(await state(), after)
    assert.equal(Number(after.lines[0].reserved_qty), ({ 补占: 5, 释放部分: 3, 取消占库: 0, 取消销售单: 0 })[operation] ?? 4)
    assert.equal(after.tasks.length, operation === '发送仓库' ? 1 : 0)
    if (operation === '占库期改单') {
      assert.equal(Number(after.detail[0].quantity), 9)
      assert.equal(Number(after.status[0].total_amount), 45)
    }
  })
}

for (const action of ['编辑草稿', '取消草稿', '删除已取消单']) {
  test(action + '不得遗留仍有效的预占，核对后可持原键重试', async () => {
    const { id, lines: [line] } = await order([otherWarehouse])
    const path = '/api/sale/' + id
    const key = randomUUID()
    const auth = { token, headers: { 'X-Request-Key': key } }
    const run = () => {
      if (action === '编辑草稿') return ctx.http.put(path, { ...auth, json: {
        customerId: customer.id, customerName: customer.name, warehouseId: primaryWarehouse.id, warehouseName: primaryWarehouse.name,
        items: [{ ...product, quantity: 8, warehouseId: otherWarehouse.id, warehouseName: otherWarehouse.name }],
      } })
      if (action === '取消草稿') return ctx.http.post(path + '/cancel', { ...auth, json: {} })
      return ctx.http.delete(path, { ...auth, json: {} })
    }
    const state = async () => ({
      ...await snapshot(id),
      head: await dbQuery(ctx.pool, 'SELECT status,deleted_at FROM sale_orders WHERE id=?', [id]),
      items: await dbQuery(ctx.pool, 'SELECT id,quantity FROM sale_order_items WHERE order_id=? ORDER BY id', [id]),
      ledger: await dbQuery(ctx.pool, "SELECT id,status,qty FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? ORDER BY id", [id]),
      requests: await dbQuery(ctx.pool, 'SELECT id FROM operation_requests WHERE request_key=?', [key]),
    })
    ok(await post('/' + id + '/reserve', { items: [{ id: line.id, qty: 2, warehouseId: otherWarehouse.id, warehouseName: otherWarehouse.name }] }))
    await ctx.pool.query('UPDATE sale_orders SET status=? WHERE id=?', [action === '删除已取消单' ? 5 : 1, id])
    await ctx.pool.query('UPDATE sale_order_items SET reserved_qty=0 WHERE id=?', [line.id])
    const before = await state()
    assert.equal(before.ledger.length, 1)
    assert.equal(+before.ledger[0].qty, 2)
    const refused = await run()
    assert.equal(refused.status, 409)
    assert.equal(refused.data.code, 'SALE_RESERVATION_STATE_CONFLICT')
    assert.deepEqual(await state(), before)
    await ctx.pool.query('UPDATE sale_orders SET status=6 WHERE id=?', [id])
    await ctx.pool.query('UPDATE sale_order_items SET reserved_qty=2 WHERE id=?', [line.id])
    ok(await post('/' + id + '/release'))
    if (action === '删除已取消单') ok(await post('/' + id + '/cancel'))
    ok(await run())
    const complete = await state()
    assert.ok(complete.ledger.every(r => Number(r.status) === 3))
    if (action === '编辑草稿') assert.equal(Number(complete.items[0].quantity), 8)
    if (action === '取消草稿') assert.equal(complete.head[0].status, 5)
    if (action === '删除已取消单') assert.ok(complete.head[0].deleted_at)
    ok(await run())
    assert.deepEqual(await state(), complete)
  })
}
test('草稿只留下未解除的采购绑定时仍拒绝取消', async () => {
  const { id, lines: [line] } = await order()
  const [binding] = await ctx.pool.query(`INSERT INTO sale_order_expected_bindings
    (sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty)
    VALUES (?,?,?,?,?,?,?)`, [id, line.id, 91000001, 91000002, product.productId, primaryWarehouse.id, 1])
  const before = await snapshot(id)
  const key = randomUUID()
  const cancel = () => post('/' + id + '/cancel', {}, key)
  const refused = await cancel()
  assert.equal(refused.status, 409)
  assert.equal(refused.data.code, 'SALE_RESERVATION_STATE_CONFLICT')
  assert.deepEqual(await snapshot(id), before)
  const [closed] = await ctx.pool.query('UPDATE sale_order_expected_bindings SET released_at=NOW() WHERE id=? AND released_at IS NULL', [binding.insertId])
  assert.equal(closed.affectedRows, 1)
  ok(await cancel())
})
test('草稿仍标有派发数量时不能直接取消，旧回执在核对后仍可查', async () => {
  const { id, lines: [line] } = await order()
  const key = randomUUID()
  const cancel = () => post('/' + id + '/cancel', {}, key)
  await ctx.pool.query('UPDATE sale_order_items SET dispatched_qty=1 WHERE id=?', [line.id])
  const response = await cancel()
  assert.equal(response.status, 409)
  assert.equal(response.data.code, 'SALE_RESERVATION_STATE_CONFLICT')
  await ctx.pool.query('UPDATE sale_order_items SET dispatched_qty=0 WHERE id=?', [line.id])
  ok(await cancel())
  const state = await snapshot(id)
  ok(await cancel())
  assert.deepEqual(await snapshot(id), state)
})
test('软删除前核对仍在进行的仓库任务，不把已取消的旧任务当未完结', async () => {
  const { id } = await order()
  ok(await post('/' + id + '/cancel'))
  const [task] = await ctx.pool.query(`INSERT INTO warehouse_tasks
    (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status)
    SELECT ?,id,order_no,customer_id,customer_name,warehouse_id,warehouse_name,1 FROM sale_orders WHERE id=?`,
  ['WT-' + randomUUID().slice(0, 12), id])
  const key = randomUUID()
  const remove = () => ctx.http.delete('/api/sale/' + id, { token, json: {}, headers: { 'X-Request-Key': key } })
  const refused = await remove()
  assert.equal(refused.status, 409)
  assert.equal(refused.data.code, 'SALE_RESERVATION_STATE_CONFLICT')
  await ctx.pool.query('UPDATE warehouse_tasks SET status=8 WHERE id=?', [task.insertId])
  ok(await remove())
  ok(await remove())
})
