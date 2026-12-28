'use strict'
require('./helpers/testEnvironment').configureTestEnvironment()
const test = require('node:test'), assert = require('node:assert/strict'), crypto = require('node:crypto')
const { pool } = require('../backend/src/config/db')
const plan = require('../backend/src/modules/procurement/procurement.service')
const policies = require('../backend/src/modules/procurement/procurement.policies')
const { getSupplyRows } = require('../backend/src/modules/inventory/inventory.procurement')
const containers = require('../backend/src/engine/containerEngine')
const purchase = require('../backend/src/modules/purchase/purchase.service')
const { beijingTodayYmd } = require('../backend/src/utils/backendTime')
const insert = async (sql, params) => (await pool.query(sql, params))[0].insertId

test.after(() => pool.end())
test('real DB: concurrent plan generation, conversion and cancellation preserve one supply commitment', async () => {
  const suffix = 'PP' + crypto.randomBytes(5).toString('hex')
  const warehouseId = await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [suffix, suffix])
  const supplierId = await insert('INSERT INTO supply_suppliers(code,name) VALUES(?,?)', [suffix, suffix])
  const productId = await insert('INSERT INTO product_items(code,name,unit,supplier_id) VALUES(?,?,?,?)', [suffix, suffix, '件', supplierId])
  const salesId = await insert('INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,1,?,?,?,1,?)', [suffix, suffix, warehouseId, suffix, suffix])
  await insert('INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,quantity,warehouse_id) VALUES(?,?,?,?,?,73,?)', [salesId, productId, suffix, suffix, '件', warehouseId])
  const operator = { userId: 1, realName: '测试采购员', operatorId: 1, operatorName: '测试采购员', roleId: 1, warehouseIds: [warehouseId] }
  const options = { warehouseId, scopeWarehouseIds: [warehouseId], operator }
  try {
    await policies.savePolicy({ productId, supplierId, entryUnit: '件', packMultiple: 12, minimumOrderQty: 100 })
    const r = (await getSupplyRows(options)).list.find(i => i.productId === productId)
    assert.equal(r.confirmedDemand, 73); assert.equal(r.suggestedQty, 108); assert.equal(r.excessQty, 35)
    const race = await Promise.allSettled([plan.generatePlan({ ...options, requestKey: suffix + '-1' }), plan.generatePlan({ ...options, requestKey: suffix + '-2' })])
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(race.find(r => r.status === 'rejected').reason.statusCode, 409)
    const generated = race.find(r => r.status === 'fulfilled').value
    await plan.cancel(generated.id, [warehouseId])
    const next = await plan.generatePlan({ ...options, requestKey: suffix + '-4' })
    const detail = await plan.getPlan(next.id, [warehouseId])
    assert.equal(detail.items[0].expectedArrival, detail.items[0].supplySnapshot.expectedArrival)
    const converted = await plan.convert(next.id, { itemIds: detail.items.map(i => i.id), operator, scopeWarehouseIds: [warehouseId], requestKey: suffix + '-convert' })
    const row = (await getSupplyRows(options)).list.find(i => i.productId === productId)
    assert.equal(row.planCoverage || 0, 0); assert.equal(row.draftCoverage, 108)
    await assert.rejects(plan.generatePlan({ ...options, requestKey: suffix + '-5' }), e => e.statusCode === 409)
    await purchase.cancel(converted.createdOrders[0].purchaseOrderId, operator, [warehouseId])
    // 取消由采购计划转出的草稿采购单后，原计划明细自动释放回待处理(1)并保持计划覆盖，避免重复生成计划
    const reverted = await plan.getPlan(next.id, [warehouseId])
    assert.equal(reverted.status, 1)
    assert.equal(reverted.items[0].status, 1)
    assert.equal(reverted.items[0].purchaseOrderId, null)
    const afterCancelRow = (await getSupplyRows(options)).list.find(i => i.productId === productId)
    assert.equal(afterCancelRow.planCoverage, 108); assert.equal(afterCancelRow.draftCoverage || 0, 0)
    await assert.rejects(plan.generatePlan({ ...options, requestKey: suffix + '-5b' }), e => e.statusCode === 409)
    await plan.cancel(next.id, [warehouseId])
    const final = await plan.generatePlan({ ...options, requestKey: suffix + '-6' })
    assert.ok(final.id)
    await plan.cancel(final.id, [warehouseId])
    // 清空和重新选择未设专属交期的供应商都沿用本计划默认值，尤其是明确的零天。
    await pool.query('UPDATE supply_suppliers SET lead_time_days=0 WHERE id=?', [supplierId])
    for (const days of [0, 5]) {
      const created = await plan.generatePlan({ ...options, defaultLeadTime: days, requestKey: suffix + '-lead-' + days })
      const original = await plan.getPlan(created.id, [warehouseId])
      const row = original.items.find(i => i.productId === productId)
      assert.equal(original.defaultLeadTime, days)
      assert.equal(row.leadTimeDays, days)
      try {
        for (const nextSupplier of [null, supplierId]) {
          const today = beijingTodayYmd()
          const next = await plan.updatePlanItem(created.id, row.id, { supplierId: nextSupplier }, [warehouseId])
          const changed = next.items.find(i => i.id === row.id)
          assert.equal(changed.supplierId, nextSupplier)
          assert.equal(changed.leadTimeDays, days)
          const dates = [today, beijingTodayYmd()].map(date => beijingTodayYmd(new Date(Date.parse(date + 'T00:00:00+08:00') + days * 86400000)))
          assert.ok(dates.includes(changed.expectedArrival))
        }
      } finally {
        await plan.cancel(created.id, [warehouseId])
      }
    }
    await policies.savePolicy({ productId, supplierId, entryUnit: '件', packMultiple: 12, minimumOrderQty: 0 })
    const reducePlan = await plan.generatePlan({ ...options, requestKey: suffix + '-reduce' })
    const reduceItems = (await plan.getPlan(reducePlan.id, [warehouseId])).items
    await plan.updatePlanItem(reducePlan.id, reduceItems[0].id, { adjustedQty: 60 }, [warehouseId])
    const remainder = (await getSupplyRows(options)).list.find(i => i.productId === productId)
    assert.equal(remainder.netRequirement, 13); assert.equal(remainder.suggestedQty, 24)
    await plan.cancel(reducePlan.id, [warehouseId])
  } finally {
    // Keep source documents as inspectable evidence in this dedicated disposable test DB.
    await pool.query('UPDATE sale_orders SET deleted_at=NOW() WHERE id=?', [salesId])
    await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [productId])
    await pool.query('UPDATE inventory_warehouses SET deleted_at=NOW() WHERE id=?', [warehouseId])
    await pool.query('UPDATE supply_suppliers SET deleted_at=NOW() WHERE id=?', [supplierId])
  }
})

test('计划生成后按当前可见仓计数并筛选调拨候选、转单参考价与采购跳转', async () => {
  const prefix = 'PS' + crypto.randomBytes(5).toString('hex')
  const warehouses = []
  for (const code of ['A', 'B', 'C']) {
    warehouses.push(await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [prefix + code, prefix + code]))
  }
  const [a, b, c] = warehouses
  const operator = { userId: 1, realName: '合成采购员', roleId: 1, warehouseIds: warehouses }
  const supplierId = await insert('INSERT INTO supply_suppliers(code,name) VALUES(?,?)', [prefix, prefix])
  const product = cost => insert('INSERT INTO product_items(code,name,unit,supplier_id,cost_price) VALUES(?,?,?,?,?)',
    [prefix + cost, prefix, '件', supplierId, cost])
  const p1 = await product(3), p2 = await product(4)
  await insert("INSERT INTO product_units(product_id,unit_name,conversion_rate) VALUES(?,'箱',2)", [p1])
  await policies.savePolicy({ productId: p1, supplierId, entryUnit: '箱', packMultiple: 1, minimumOrderQty: 0 })
  for (const [w, p] of [[a, p1], [a, p2], [c, p1]]) {
    const sale = await insert('INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,1,?,?,?,1,?)',
      [prefix + w + '-' + p, prefix, w, prefix, prefix])
    await insert('INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,quantity,warehouse_id) VALUES(?,?,?,?,?,10,?)',
      [sale, p, prefix, prefix, '件', w])
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await containers.lockStockDimension(conn, p1, b)
    await containers.createContainer(conn, { productId: p1, warehouseId: b, initialQty: 20, unit: '件', sourceType: 'transfer', sourceRefId: 1 })
    await containers.syncStockFromContainers(conn, p1, b)
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
  for (const [w, p, price] of [[a, p1, 8], [b, p1, 91.25], [b, p2, 85]]) {
    const id = await insert('INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name,total_amount) VALUES(?,?,?,?,?,3,1,?,?)',
      [prefix + price, supplierId, prefix, w, prefix, prefix, price])
    await insert('INSERT INTO purchase_order_items(order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES(?,?,?,?,?,1,?,?)',
      [id, p, prefix, prefix, '件', price, price])
  }
  const made = await plan.generatePlan({ scopeWarehouseIds: warehouses, operator, requestKey: prefix + '-plan' })
  assert.equal(made.itemCount, 3)
  const view = async (scopeWarehouseIds, count, candidates) => {
    const detail = await plan.getPlan(made.id, scopeWarehouseIds)
    const list = await plan.listPlans({ keyword: made.code, status: 1, scopeWarehouseIds })
    assert.equal(list.pagination.total, 1)
    assert.equal(list.list[0].itemCount, count)
    assert.equal(detail.itemCount, count)
    assert.equal(detail.items.length, count)
    for (const item of detail.items.filter(i => i.productId === p1)) {
      assert.deepEqual(item.supplySnapshot.transferCandidates.map(v => v.warehouseId), candidates)
      assert.deepEqual(item.currentSupply.transferCandidates.map(v => v.warehouseId), candidates)
    }
    return detail.items
  }
  const items = await view([a], 2, [])
  const secondary = await view([b, c], 1, [b])
  await view([c], 1, [])
  await view(null, 3, [b])
  await assert.rejects(plan.getPlan(made.id, []), { statusCode: 403 })
  assert.equal((await plan.listPlans({ keyword: made.code, scopeWarehouseIds: [] })).pagination.total, 0)
  const convert = async (rows, scopeWarehouseIds, key) => {
    const result = await plan.convert(made.id, { itemIds: rows.map(r => r.id), operator, scopeWarehouseIds, requestKey: prefix + key })
    const id = result.createdOrders[0].purchaseOrderId
    const [lines] = await pool.query('SELECT product_id,entry_unit,entry_qty,quantity,unit_price FROM purchase_order_items WHERE order_id=? ORDER BY product_id', [id])
    return { id, lines }
  }
  const first = await convert(items, [a], '-a')
  assert.deepEqual(first.lines.map(r => [r.entry_unit, Number(r.entry_qty), Number(r.unit_price)]), [['箱', 5, 8], ['件', 10, 4]])
  const second = await convert(secondary, [b, c], '-c')
  assert.equal(Number(second.lines[0].unit_price), 91.25)
  // 正常编辑草稿换仓。保留计划行，不能用旧行的仓库代替当前采购单的仓库。
  await purchase.update(first.id, {
    supplierId, supplierName: prefix, warehouseId: b, warehouseName: prefix + 'B', scopeWarehouseIds: [a, b],
    items: first.lines.map(r => ({ productId: r.product_id, productCode: prefix, productName: prefix,
      unit: '件', quantity: Number(r.quantity), unitPrice: Number(r.unit_price) })),
  })
  for (const scope of [[a], [a, b], null]) {
    const detail = await plan.getPlan(made.id, scope)
    const rows = detail.items.filter(i => i.warehouseId === a)
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.status, 2)
      if (scope && !scope.includes(b)) {
        assert.equal(row.purchaseOrderId, null)
        assert.equal(row.purchaseOrderNo, null)
      } else {
        assert.equal(row.purchaseOrderId, first.id)
        assert.ok(row.purchaseOrderNo)
      }
    }
  }
})

test('real DB: ACTIVE projection ignores cache drift and scope protects transfer candidate quantities', async () => {
  const suffix = 'PA' + crypto.randomBytes(5).toString('hex')
  const wh = []
  for (let i = 0; i < 3; i++) wh.push(await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [suffix + i, suffix + i]))
  const productId = await insert('INSERT INTO product_items(code,name,unit) VALUES(?,?,?)', [suffix, suffix, '件'])
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    for (const warehouseId of wh.slice(1)) {
      await containers.lockStockDimension(conn, productId, warehouseId)
      await containers.createContainer(conn, { productId, warehouseId, initialQty: 100, unit: '件', sourceType: 'transfer', sourceRefId: 1 })
      await containers.syncStockFromContainers(conn, productId, warehouseId)
    }
    await conn.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES(?,?,999,0)', [productId, wh[0]])
    await conn.query('INSERT INTO product_stock_policies(product_id,warehouse_id,safety_stock,reorder_point,target_stock) VALUES(?,?,0,73,73),(?,?,20,0,20)', [productId, wh[0], productId, wh[1]])
    await conn.commit()
    const rows = (await getSupplyRows({ mode: 'replenishment', warehouseId: wh[0], scopeWarehouseIds: wh.slice(0, 2) })).list
    const r = rows.find(i => i.productId === productId)
    assert.equal(r.onHand, 0); assert.equal(r.suggestedQty, 73)
    assert.equal(r.transferCandidates.length, 1); assert.equal(r.transferCandidates[0].warehouseId, wh[1]); assert.equal(r.transferCandidates[0].quantity, 73)
  } finally {
    await conn.rollback(); conn.release()
    await pool.query('UPDATE inventory_warehouses SET deleted_at=NOW() WHERE id IN (?)', [wh])
    await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [productId])
  }
})

test('real DB: fully bound expected purchase still covers demand and retains unknown/late date evidence', async () => {
  const suffix = 'PD' + crypto.randomBytes(5).toString('hex')
  const warehouseId = await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [suffix, suffix])
  const productId = await insert('INSERT INTO product_items(code,name,unit) VALUES(?,?,?)', [suffix, suffix, '件'])
  const salesId = await insert('INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name,status) VALUES(?,1,?,?,?,1,?,2)', [suffix, suffix, warehouseId, suffix, suffix])
  const itemId = await insert('INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,quantity,warehouse_id) VALUES(?,?,?,?,?,100,?)', [salesId, productId, suffix, suffix, '件', warehouseId])
  const purchaseId = await insert('INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name,expected_date) VALUES(?,1,?,?,?,5,1,?,?)', [suffix, suffix, warehouseId, suffix, suffix, '2026-09-20'])
  const purchaseItemId = await insert('INSERT INTO purchase_order_items(order_id,product_id,product_code,product_name,unit,quantity) VALUES(?,?,?,?,?,100)', [purchaseId, productId, suffix, suffix, '件'])
  try {
    await pool.query('INSERT INTO inventory_stock(product_id,warehouse_id,quantity,reserved) VALUES(?,?,0,100)', [productId, warehouseId])
    await pool.query('INSERT INTO sale_order_expected_bindings(sale_order_id,sale_order_item_id,purchase_order_id,purchase_item_id,product_id,warehouse_id,qty) VALUES(?,?,?,?,?,?,100)', [salesId, itemId, purchaseId, purchaseItemId, productId, warehouseId])
    await pool.query("INSERT INTO order_delivery_commitments(document_type,document_id,item_id,promised_date) VALUES('sale',?,0,'2026-09-10')", [salesId])
    const opts = { warehouseId, scopeWarehouseIds: [warehouseId], includeAll: true }
    let row = (await getSupplyRows(opts)).list.find(r => r.productId === productId)
    assert.equal(row.inTransit, 100); assert.equal(row.expectedBound, 100); assert.equal(row.netRequirement, 0)
    assert.equal(row.earliestDemandDate, '2026-09-10'); assert.equal(row.lateSupplyQty, 100)
    assert.equal(row.expectedArrivals[0].expectedDate, '2026-09-20')
    await pool.query('UPDATE purchase_orders SET expected_date=NULL WHERE id=?', [purchaseId])
    row = (await getSupplyRows(opts)).list.find(r => r.productId === productId)
    assert.equal(row.arrivalUnconfirmedQty, 100); assert.equal(row.lateSupplyQty, 0)
  } finally {
    await pool.query('UPDATE sale_orders SET deleted_at=NOW() WHERE id=?', [salesId])
    await pool.query('UPDATE purchase_orders SET deleted_at=NOW() WHERE id=?', [purchaseId])
    await pool.query('UPDATE inventory_warehouses SET deleted_at=NOW() WHERE id=?', [warehouseId])
    await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=?', [productId])
  }
})

test('备货计划从当前基本单位可核实的已下单、完成报价取价，跳过待审批和错误换算', async () => {
  const prefix = 'QP' + crypto.randomBytes(5).toString('hex')
  const warehouseId = await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [prefix, prefix])
  const supplierId = await insert('INSERT INTO supply_suppliers(code,name) VALUES(?,?)', [prefix, prefix])
  const operator = { userId: 1, realName: '合成采购', roleId: 1, warehouseIds: [warehouseId] }
  const sale = await insert('INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,1,?,?,?,1,?)',
    [prefix, prefix, warehouseId, prefix, prefix])
  const products = []
  for (const [index, unit] of ['件', '包', '件', '件'].entries()) {
    const code = prefix + index
    const id = await insert('INSERT INTO product_items(code,name,unit,supplier_id,cost_price) VALUES(?,?,?,?,7)',
      [code, code, unit, supplierId])
    products.push(id)
    await insert('INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,quantity,warehouse_id) VALUES(?,?,?,?,?,24,?)',
      [sale, id, code, code, unit, warehouseId])
  }
  const [first, changed, pendingOnly, boxed] = products
  await insert("INSERT INTO product_units(product_id,unit_name,conversion_rate) VALUES(?,'箱',12)", [boxed])
  await policies.savePolicy({ productId: boxed, supplierId, entryUnit: '箱', packMultiple: 1, minimumOrderQty: 0 })
  let index = 0
  const quote = async (product, status, price, entryUnit = '件', rate = 1, qty = 1) => {
    const amount = Number((qty * price).toFixed(2))
    const order = await insert('INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name,total_amount) VALUES(?,?,?,?,?,?,1,?,?)',
      [prefix + '-' + ++index, supplierId, prefix, warehouseId, prefix, status, prefix, amount])
    await insert(`INSERT INTO purchase_order_items(order_id,product_id,product_code,product_name,unit,entry_unit,entry_qty,conversion_rate,quantity,unit_price,amount)
        VALUES(?,?,?,?,'件',?,1,?,?,?,?)`, [order, product, prefix, prefix, entryUnit, rate, qty, price, amount])
  }
  await quote(first, 2, 10)
  await quote(first, 5, 90)
  await quote(first, 3, 52, '箱', 2, 3)
  await quote(first, 3, 62, '箱', 1)
  await quote(changed, 3, 65)
  await quote(pendingOnly, 5, 91)
  await quote(boxed, 3, 1.1876375, '箱', 8, 8)
  const options = { scopeWarehouseIds: [warehouseId], operator }
  const made = await plan.generatePlan({ ...options, requestKey: prefix + '-plan' })
  const { items } = await plan.getPlan(made.id, [warehouseId])
  assert.equal(items.length, 4)
  const input = { ...options, itemIds: items.map(i => i.id), requestKey: prefix + '-convert' }
  const { createdOrders } = await plan.convert(made.id, input)
  assert.equal(createdOrders.length, 1)
  assert.deepEqual((await plan.convert(made.id, input)).createdOrders, createdOrders)
  const [rows] = await pool.query('SELECT product_id,unit,entry_unit,entry_qty,unit_price,amount FROM purchase_order_items WHERE order_id=? ORDER BY product_id', [createdOrders[0].purchaseOrderId])
  assert.deepEqual(rows.map(r => [Number(r.product_id), r.unit, r.entry_unit, Number(r.unit_price)]), [
    [first, '件', '件', 10], [changed, '包', '包', 7], [pendingOnly, '件', '件', 7], [boxed, '件', '箱', 1.18764167],
  ])
  assert.equal(Number(rows[3].entry_qty), 2)
  assert.equal(Number(rows[3].amount), 28.50)
  const { findSupplierPriceHistory } = require('../backend/src/modules/purchase/purchase.price-history')
  const history = await findSupplierPriceHistory({ supplierId, productId: first, limit: 10, scopeWarehouseIds: [warehouseId] })
  assert.deepEqual(history.map(r => [r.baseUnitPrice, r.conversionVerified]), [[62, false], [52, false], [10, true]])
  assert.deepEqual(await findSupplierPriceHistory({ supplierId, productId: pendingOnly }), [])
})

test('旧基本单位阻止本次所有选中行转单，排除问题行后保留成功回放，待审单允许驳回', async () => {
  const code = 'UX' + crypto.randomBytes(5).toString('hex')
  const w = await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)', [code, code])
  const operator = { userId: 1, realName: '合成采购', roleId: 1, warehouseIds: [w] }
  const options = { scopeWarehouseIds: [w], operator }
  const sale = await insert('INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES(?,1,?,?,?,1,?)',
    [code, code, w, code, code])
  for (const suffix of ['A', 'B']) {
    const name = code + suffix
    const supplier = await insert('INSERT INTO supply_suppliers(code,name) VALUES(?,?)', [name, name])
    const product = await insert("INSERT INTO product_items(code,name,unit,supplier_id,cost_price) VALUES(?,?,'件',?,10)", [name, name, supplier])
    await insert("INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,quantity,warehouse_id) VALUES(?,?,?,?,'件',10,?)", [sale, product, name, name, w])
  }
  const { id } = await plan.generatePlan({ ...options, requestKey: code + '-plan' })
  const { items } = await plan.getPlan(id, [w])
  assert.equal(items.length, 2)
  const [keep, stale] = items.sort((a, b) => a.id - b.id)
  const input = { ...options, itemIds: items.map(r => r.id), requestKey: code + '-both' }
  const pending = await insert(`INSERT INTO purchase_orders(order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,status,operator_id,operator_name,total_amount,need_approval)
    VALUES(?,?,?,?,?,5,1,?,100,1)`, [code + '-old', stale.supplierId, code, w, code, code])
  await insert("INSERT INTO purchase_order_items(order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES(?,?,?,?,'件',10,10,100)",
    [pending, stale.productId, code, code])
  const rename = productId => pool.query("UPDATE product_items SET unit='包' WHERE id=? AND unit='件'", [productId])
  // 待审批订单在供给测算中已占 10 件，按原规则同步增加需求，单独验证单位变化。
  await pool.query('UPDATE sale_order_items SET quantity=20 WHERE order_id=? AND product_id=?', [sale, stale.productId])
  await rename(stale.productId)
  await assert.rejects(plan.convert(id, input), { code: 'PROCUREMENT_BASE_UNIT_CHANGED', statusCode: 409 })
  const [[orders]] = await pool.query('SELECT COUNT(*) n FROM purchase_orders WHERE source_plan_id=?', [id])
  const [[lines]] = await pool.query('SELECT COUNT(*) n FROM procurement_plan_items WHERE plan_id=? AND status=1 AND purchase_order_id IS NULL', [id])
  assert.equal(Number(orders.n), 0)
  assert.equal(Number(lines.n), 2)
  const valid = { ...input, itemIds: [keep.id], requestKey: code + '-one' }
  const result = await plan.convert(id, valid)
  assert.equal(result.createdOrders.length, 1)
  await rename(keep.productId)
  assert.deepEqual((await plan.convert(id, valid)).createdOrders, result.createdOrders)
  const draft = result.createdOrders[0].purchaseOrderId
  await assert.rejects(purchase.confirm(draft, operator, [w]), { code: 'PURCHASE_BASE_UNIT_CHANGED', statusCode: 409 })
  const reviewer = { ...operator, userId: 2, realName: '合成审批' }
  await assert.rejects(purchase.approve(pending, reviewer, [w]), { code: 'PURCHASE_BASE_UNIT_CHANGED', statusCode: 409 })
  assert.equal((await purchase.reject(pending, { reason: '核实单位' }, reviewer, [w])).status, 1)
  await purchase.cancel(draft, operator, [w])
})
