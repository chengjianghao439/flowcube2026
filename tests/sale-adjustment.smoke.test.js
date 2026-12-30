#!/usr/bin/env node
'use strict'

const { setTimeout: delay } = require('node:timers/promises')
const {
  createLogger,
  createPurchaseOrder,
  confirmPurchaseOrder,
  prepareSmokeContext,
  dbQuery,
  login,
  randomRef,
  uploadSmokeShipPhoto,
  verifySmokeTaskPackages,
} = require('./helpers/smokeTestKit')

const { reserve } = require('../backend/src/engine/reservationEngine')
const { reservationGap } = require('./helpers/sale-reservation-drift')
const { createContainer, syncStockFromContainers, splitTaskLockedContainerForReturn, lockStockDimension, SOURCE_TYPE, CONTAINER_STATUS } = require('../backend/src/engine/containerEngine')

async function seedActiveContainer(pool, { product, warehouse, qty, locationId = null }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const sourceRefId = Math.floor(Date.now() / 1000) + Math.floor(Math.random() * 1000)
    const { containerId, barcode } = await createContainer(conn, {
      productId: Number(product.id),
      warehouseId: Number(warehouse.id),
      initialQty: Number(qty),
      unit: product.unit,
      sourceType: SOURCE_TYPE.TRANSFER,
      sourceRefId,
      sourceRefType: 'test_seed',
      sourceRefNo: randomRef('SEED'),
      remark: 'sale-adjustment smoke seed',
      containerStatus: CONTAINER_STATUS.ACTIVE,
      locationId: locationId != null ? Number(locationId) : null,
    })
    await syncStockFromContainers(conn, Number(product.id), Number(warehouse.id))
    await conn.commit()
    return { containerId: Number(containerId), barcode }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function createSaleOrder(http, token, { customer, warehouse, product, quantity }) {
  return http.post('/api/sale', {
    token,
    json: {
      customerId: Number(customer.id),
      customerName: customer.name,
      warehouseId: Number(warehouse.id),
      warehouseName: warehouse.name,
      remark: randomRef('adj-sale'),
      items: [{
        productId: Number(product.id),
        productCode: product.code,
        productName: product.name,
        unit: product.unit,
        quantity,
        unitPrice: 10,
      }],
    },
  })
}

async function shipToTask(http, token, pool, saleId) {
  await http.post(`/api/sale/${saleId}/reserve`, { token })
  const shipResp = await http.post(`/api/sale/${saleId}/ship`, { token })
  if (!shipResp.ok) throw new Error(`ship failed: ${JSON.stringify(shipResp.data)}`)
  const [saleRow] = await dbQuery(pool, 'SELECT task_id FROM sale_orders WHERE id=?', [saleId])
  return Number(saleRow.task_id)
}

async function pickContainer(ctx, token, { taskId, itemId, container, product, qty, scanMode = '整件' }) {
  const resp = await ctx.http.post('/api/scan-logs', {
    token, headers: ctx.pdaHeaders(),
    json: { taskId, itemId, containerId: container.containerId, barcode: container.barcode, productId: Number(product.id), qty, scanMode },
  })
  if (!resp.ok) throw new Error(`pick scan failed: ${JSON.stringify(resp.data)}`)
  return resp
}

// 提交改单：占库期(2/6)直调 PUT /sale/:id/adjust；执行期(3)必须走「提交改单申请 → PDA 仓库同意」两步正式链路
async function requestAdjustment(ctx, token, saleId, newItems, extraHeaders = {}, targetTaskId = null) {
  const detail = await ctx.http.get(`/api/sale/${saleId}`, { token })
  const order = detail.data.data
  const body = {
    customerId: order.customerId,
    customerName: order.customerName,
    warehouseId: order.warehouseId,
    warehouseName: order.warehouseName,
    remark: order.remark || '',
    items: newItems,
    ...(targetTaskId == null ? {} : { targetTaskId, changeReason: '分批实物归还' }),
  }
  if (Number(order.status) !== 3 && !order.taskId) {
    return ctx.http.put(`/api/sale/${saleId}/adjust`, { token, headers: extraHeaders, json: body })
  }
  const reqRes = await ctx.http.post(`/api/sale/${saleId}/adjustment-requests`, {
    token,
    headers: extraHeaders,
    json: body,
  })
  if (!reqRes.ok) return reqRes
  const reqId = Number(reqRes.data?.data?.id)
  const reportKey = extraHeaders['X-Request-Key'] ? `report-${extraHeaders['X-Request-Key']}` : randomRef('smoke-adr-report')
  const repRes = await ctx.http.post(`/api/warehouse-tasks/adjustment-requests/${reqId}/report-intercept`, {
    token,
    headers: ctx.pdaHeaders({ 'X-Request-Key': reportKey }),
    json: { interceptable: true },
  })
  if (!repRes.ok) return repRes
  const confirmKey = extraHeaders['X-Request-Key'] ? `confirm-${extraHeaders['X-Request-Key']}` : randomRef('smoke-adr-confirm')
  return ctx.http.post(`/api/sale/${saleId}/adjustment-requests/${reqId}/confirm`, {
    token,
    headers: { 'X-Request-Key': confirmKey },
    json: {},
  })
}

function itemsFrom(product, quantity) {
  return [{
    productId: Number(product.id),
    productCode: product.code,
    productName: product.name,
    unit: product.unit,
    quantity,
    unitPrice: 10,
  }]
}

// 专属回归库中早先的待分格任务有先分资格。保留原队列，再为本组准备 12 个格位。
async function seedSortingBins(pool, warehouseId) {
  const { listAwaitingSortingBin } = require('../backend/src/modules/warehouse-tasks/warehouse-tasks.sorting-bin')
  const { pagination } = await listAwaitingSortingBin({ warehouseId, pageSize: 1 })
  const marker = randomRef('ADJ-BIN')
  const codes = Array.from({ length: pagination.total + 12 }, (_, index) => `${marker}-${index + 1}`)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.query('INSERT INTO sorting_bins (warehouse_id, code) VALUES ?', [codes.map(code => [warehouseId, code])])
    const [rows] = await conn.query('SELECT id FROM sorting_bins WHERE warehouse_id=? AND code IN (?)', [warehouseId, codes])
    if (rows.length !== codes.length) throw new Error('未能确认本轮创建的分拣格')
    await conn.commit()
    return rows.map(row => Number(row.id))
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

async function cleanupSortingBins(pool, ids) {
  if (!ids.length) return
  await pool.query(
    'UPDATE warehouse_tasks SET sorting_bin_id=NULL, sorting_bin_code=NULL WHERE sorting_bin_id IN (?)',
    [ids],
  )
  await pool.query('DELETE FROM sorting_bins WHERE id IN (?)', [ids])
}

async function waitForBlockOrResponse(pool, connectionId, table, pending) {
  let responded = false
  void pending.then(() => { responded = true }, () => { responded = true })
  const deadline = Date.now() + 5000
  while (!responded) {
    const [[{ blocked }]] = await pool.query(
      `SELECT EXISTS(
         SELECT 1 FROM performance_schema.data_lock_waits w
         JOIN performance_schema.threads blocker ON blocker.THREAD_ID=w.BLOCKING_THREAD_ID
         JOIN performance_schema.data_locks requested ON requested.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
         WHERE blocker.PROCESSLIST_ID=? AND requested.OBJECT_SCHEMA=DATABASE() AND requested.OBJECT_NAME=?
       ) AS blocked`, [connectionId, table],
    )
    if (blocked) return true
    if (Date.now() >= deadline) throw new Error(`等待 ${table} 锁或响应超时`)
    await delay(20)
  }
  return false
}

// Hold the parent lock in the same order as sale adjustments and cancellation.
async function finishWhileSaleLocked(pool, saleId, taskId, finish) {
  const holder = await pool.getConnection()
  let pending
  let holderError = null
  try {
    await holder.beginTransaction()
    const [[{ connectionId }]] = await holder.query('SELECT CONNECTION_ID() AS connectionId')
    await holder.query('SELECT id FROM sale_orders WHERE id=? FOR UPDATE', [saleId])
    pending = finish()
    if (!await waitForBlockOrResponse(pool, connectionId, 'sale_orders', pending)) {
      throw new Error('完成拣货请求未进入预期的销售单锁等待')
    }
    try {
      await holder.query({ sql: 'SELECT id FROM warehouse_tasks WHERE id=? FOR UPDATE', timeout: 5000 }, [taskId])
    } catch (error) { holderError = error.code || error.message }
  } finally {
    await holder.rollback()
    holder.release()
    if (pending) await Promise.allSettled([pending])
  }
  return { response: await pending, holderError }
}

// ── 场景①：增量——task 已推进到待复核(4)后加数量，应回退到拣货中(2)让 PDA 补拣 ──
async function scenarioIncrease(log, ctx, token) {
  log.section('Scenario: 改单增量 — 待复核阶段加数量，回退拣货中补拣')
  const container = await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 2, locationId: ctx.location.id })
  // 初始单占用并拣走 2 件，另留 1 件未预占现货供本次增量改单追加。
  await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 1, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 2 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const [itemRow] = await dbQuery(ctx.pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])

  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container, product: ctx.product, qty: 2 })
  const readyPath = `/api/warehouse-tasks/${taskId}/ready`
  const readyKey = randomRef('PICK-DONE')
  const readyHeaders = ctx.pdaHeaders({ 'X-Request-Key': readyKey })
  const { response: readyRequests, holderError } = await finishWhileSaleLocked(ctx.pool, saleId, taskId,
    () => Promise.all([1, 2].map(() => ctx.http.put(readyPath, { token, headers: readyHeaders }))))
  log.assert('完成单任务拣货与销售侧持锁并行，无互锁', holderError === null, holderError)
  log.assert('同键并发完成拣货均返回原待分拣结果', readyRequests.every(res => res.ok
    && Number(res.data?.data?.taskId) === taskId && Number(res.data?.data?.status) === 3),
  JSON.stringify(readyRequests.map(res => ({ status: res.status, data: res.data }))))
  const sortDoneResp = await ctx.http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { token, headers: ctx.pdaHeaders(), json: {} })
  log.assert('分拣完成推进到待复核(4)', sortDoneResp.ok, JSON.stringify(sortDoneResp.data))
  const readyReplay = await ctx.http.put(readyPath, { token, headers: readyHeaders })
  log.assert('已推进到待复核仍可按原键取得原拣货结果', readyReplay.ok
    && Number(readyReplay.data?.data?.taskId) === taskId && Number(readyReplay.data?.data?.status) === 3,
  JSON.stringify(readyReplay.data))
  const readyNew = await ctx.http.put(readyPath, { token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('PICK-DONE') }) })
  log.assert('已推进到待复核时拒绝用新键重复完成拣货', readyNew.status === 400, JSON.stringify(readyNew.data))

  const [taskBefore] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('改单前任务确实在待复核(4)', Number(taskBefore.status) === 4, JSON.stringify(taskBefore))

  const adjResp = await requestAdjustment(ctx, token, saleId, itemsFrom(ctx.product, 3))
  log.assert('增量改单提交成功', adjResp.ok, JSON.stringify(adjResp.data))
  log.assert('增量改单无需物理确认(pending=false)', adjResp.data?.data?.pending === false, JSON.stringify(adjResp.data?.data))

  const [itemAfter] = await dbQuery(ctx.pool, 'SELECT required_qty, picked_qty FROM warehouse_task_items WHERE id=?', [itemRow.id])
  log.assert('required_qty已上调为3', Number(itemAfter.required_qty) === 3, JSON.stringify(itemAfter))

  const [taskAfter] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('任务已回退到拣货中(2)', Number(taskAfter.status) === 2, JSON.stringify(taskAfter))

  const [resv] = await dbQuery(ctx.pool, "SELECT SUM(qty) AS total FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1", [saleId])
  log.assert('预占已追加到3', Number(resv.total) === 3, JSON.stringify(resv))

  // 补拣剩余1件，验证正常流程能重新走通
  const extraContainer = await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 1, locationId: ctx.location.id })
  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container: extraContainer, product: ctx.product, qty: 1 })
  const ready2 = await ctx.http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() })
  log.assert('补拣完成后可重新推进到待分拣(3)', ready2.ok, JSON.stringify(ready2.data))
}

async function scenarioWaveFinishLockOrder(log, ctx, token) {
  log.section('Scenario: 波次完成与销售侧加锁顺序')
  const { http, pool } = ctx
  const members = []
  const containers = []
  for (let index = 0; index < 2; index++) {
    containers.push(await seedActiveContainer(pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 1, locationId: ctx.location.id }))
    const created = await createSaleOrder(http, token, { ...ctx, quantity: 1 })
    if (!created.ok) throw new Error(`创建波次夹具销售单失败：${created.status}`)
    const saleId = Number(created.data.data.id)
    members.push({ saleId, taskId: await shipToTask(http, token, pool, saleId) })
  }
  const taskIds = members.map(member => member.taskId)
  const createWave = () => http.post('/api/picking-waves', { token, json: { taskIds } })
  const createdWave = await createWave()
  if (!createdWave.ok) throw new Error(`创建波次失败：${createdWave.status}`)
  const waveId = createdWave.data.data.waveId
  const wavePath = `/api/picking-waves/${waveId}`
  const started = await http.post(`${wavePath}/start`, { token })
  if (!started.ok) throw new Error(`开始波次失败：${started.status}`)
  for (const [index, member] of members.entries()) {
    const [[item]] = await pool.query('SELECT id FROM warehouse_task_items WHERE task_id=?', [member.taskId])
    await pickContainer(ctx, token, { taskId: member.taskId, itemId: item.id, container: containers[index], product: ctx.product, qty: 1 })
  }
  const picked = await http.post(`${wavePath}/finish-picking`, { token })
  if (!picked.ok) throw new Error(`完成波次拣货失败：${picked.status}`)

  const waveHolder = await pool.getConnection()
  let duplicateRequest
  let blockedOnWave
  let waveHolderError
  try {
    await waveHolder.beginTransaction()
    const [[{ connectionId }]] = await waveHolder.query('SELECT CONNECTION_ID() AS connectionId')
    await waveHolder.query('SELECT id FROM picking_waves WHERE id=? FOR UPDATE', [waveId])
    duplicateRequest = createWave()
    blockedOnWave = await waitForBlockOrResponse(pool, connectionId, 'picking_waves', duplicateRequest)
    try {
      await waveHolder.query({ sql: 'SELECT id FROM warehouse_tasks WHERE id IN (?) ORDER BY id FOR UPDATE', timeout: 5000 }, [taskIds])
    } catch (error) { waveHolderError = error.code || error.message }
  } finally {
    await waveHolder.rollback()
    waveHolder.release()
    if (duplicateRequest) await Promise.allSettled([duplicateRequest])
  }
  const duplicate = await duplicateRequest
  log.assert('重复建波次拒绝时不反向等待已绑定波次行', !blockedOnWave && !waveHolderError && duplicate.status === 409,
    JSON.stringify({ blockedOnWave, waveHolderError, status: duplicate.status }))

  const { saleId, taskId } = members[1]
  const { response, holderError } = await finishWhileSaleLocked(pool, saleId, taskId,
    () => http.post(`${wavePath}/finish`, { token }))
  log.assert('完成波次与销售侧持锁并行，无互锁', holderError === null && response.ok,
    JSON.stringify({ holderError, status: response.status }))
  const [tasks] = await dbQuery(pool, 'SELECT COUNT(*) AS n FROM warehouse_tasks WHERE id IN (?) AND status=3', [members.map(member => member.taskId)])
  log.assert('完成波次后两张销售仓库任务进入待分拣', Number(tasks.n) === members.length)
}

// ── 场景②：减量——仅命中未拣部分，无需物理确认，立即生效 ──
async function scenarioAdjustmentLedger(log, ctx, token, targeted) {
  const { http, pool, warehouse, customer } = ctx
  const label = targeted ? '指定任务改单' : '整单执行期改单'
  log.section(label + '同时验证申请前与截停后的单据预占')
  const product = { code: randomRef('ADJ-R'), name: '合成预占测试品', unit: '件' }
  const [created] = await pool.query('INSERT INTO product_items(code,name,unit,sale_price_a) VALUES (?,?,?,10)',
    [product.code, product.name, product.unit])
  product.id = Number(created.insertId)
  await seedActiveContainer(pool, { product, warehouse, qty: 6, locationId: ctx.location.id })
  const order = await createSaleOrder(http, token, { customer, warehouse, product, quantity: 4 })
  const saleId = order.data.data.id
  const taskId = await shipToTask(http, token, pool, saleId)
  const [line] = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=?', [saleId])
  const gap = reservationGap(pool, { saleId, orderNo: order.data.data.orderNo, itemId: line.id, productId: product.id, warehouseId: warehouse.id })
  const path = '/api/sale/' + saleId + '/adjustment-requests'
  const key = randomRef('ADJ-REQ')
  const confirmKey = randomRef('ADJ-CFM')
  const submit = () => http.post(path, { token, headers: { 'X-Request-Key': key }, json: {
    customerId: Number(customer.id), customerName: customer.name, warehouseId: Number(warehouse.id), warehouseName: warehouse.name,
    items: itemsFrom(product, 3), ...(targeted ? { targetTaskId: taskId, changeReason: '核对预占' } : {}),
  } })
  const state = async () => (await dbQuery(pool, `SELECT si.id,si.quantity,si.reserved_qty,so.total_amount,wt.adjustment_requested_at,
      wi.required_qty,s.reserved,s.quantity on_hand,
      (SELECT SUM(qty) FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=so.id AND status=1) active_qty,
      (SELECT COUNT(*) FROM operation_requests WHERE request_key IN (?,?)) receipts,
      (SELECT GROUP_CONCAT(status ORDER BY id) FROM sale_order_adjustment_requests WHERE sale_order_id=so.id) requests
    FROM sale_orders so JOIN sale_order_items si ON si.order_id=so.id JOIN warehouse_tasks wt ON wt.id=?
    JOIN warehouse_task_items wi ON wi.task_id=wt.id AND wi.product_id=si.product_id
    JOIN inventory_stock s ON s.product_id=si.product_id AND s.warehouse_id=si.warehouse_id WHERE so.id=?`,
  [key, confirmKey, taskId, saleId]))[0]
  const checkRefusal = async (phase, action) => {
    await gap.introduce()
    const before = await state()
    const refused = await action()
    log.assert(label + phase + '拦截累计量与流水不符', refused.status === 409 &&
      refused.data.code === 'SALE_RESERVATION_LEDGER_MISMATCH', JSON.stringify({ status: refused.status, code: refused.data.code }))
    log.assert(label + phase + '不改挂起、回执、申请、金额或库存', JSON.stringify(before) === JSON.stringify(await state()))
    await gap.restore()
  }
  await checkRefusal('申请时', submit)
  const approved = await submit()
  if (!approved.ok) throw new Error(label + '按原键申请失败 ' + approved.data.code)
  const reqId = Number(approved.data.data.id)
  const report = await http.post('/api/warehouse-tasks/adjustment-requests/' + reqId + '/report-intercept', {
    token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('ADJ-RPT') }), json: { interceptable: true },
  })
  if (!report.ok) throw new Error(label + '现场回报失败 ' + report.data.code)
  const confirm = () => http.post(path + '/' + reqId + '/confirm', { token, headers: { 'X-Request-Key': confirmKey }, json: {} })
  await checkRefusal('确认时', async () => {
    const replay = await submit()
    log.assert(label + '原申请回放不重验后续变化', replay.ok && Number(replay.data.data.id) === reqId)
    return confirm()
  })
  const confirmed = await confirm()
  const after = await state()
  log.assert(label + '核对后按原键确认，数量、流水、金额和实物一致', confirmed.ok &&
    [after.quantity, after.reserved_qty, after.required_qty, after.reserved, after.active_qty].every(v => Number(v) === 3) &&
    Number(after.total_amount) === 30 && Number(after.on_hand) === 6 && after.adjustment_requested_at == null, JSON.stringify(after))
  log.assert(label + '确认回放不重复释放', (await confirm()).ok && JSON.stringify(await state()) === JSON.stringify(after))
}

async function scenarioDecimalAdjustment(log, ctx, token) {
  log.section('小数商品改单同时核对销售、仓库任务、预占及金额')
  for (const [stage, from, target] of [
    ['占库', 1.01, 1], ['占库', 0.3, 0.1], ['执行', 1.01, 1], ['执行', 1, 1.01], ['执行', 0.3, 0.1],
  ]) {
    const code = randomRef('ADJ-Q')
    const [created] = await ctx.pool.query(
      "INSERT INTO product_items(code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,'合成小数商品','米',10,1,1)", [code])
    const product = { id: created.insertId, name: '合成小数商品', unit: '米', code }
    await seedActiveContainer(ctx.pool, { product, warehouse: ctx.warehouse, qty: 3, locationId: ctx.location.id })
    const sale = await createSaleOrder(ctx.http, token, { ...ctx, product, quantity: from })
    if (!sale.ok) throw new Error('小数销售单创建失败 ' + sale.data.code)
    const saleId = Number(sale.data.data.id)
    let taskId = null
    if (stage === '执行') taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
    else {
      const reserved = await ctx.http.post('/api/sale/' + saleId + '/reserve', { token })
      if (!reserved.ok) throw new Error('小数预占失败 ' + reserved.data.code)
    }
    const label = stage + '期 ' + from + ' → ' + target
    if (from === 1.01) {
      const invalid = await requestAdjustment(ctx, token, saleId, itemsFrom(product, 1.001), { 'X-Request-Key': randomRef('Q-BAD') })
      log.assert(label + ' 直接输入三位小数仍拒绝', invalid.status === 400, JSON.stringify(invalid.data))
      const [[original]] = await ctx.pool.query('SELECT quantity,reserved_qty FROM sale_order_items WHERE order_id=?', [saleId])
      log.assert(label + ' 非法小数未改变订单和预占', Number(original.quantity) === from && Number(original.reserved_qty) === from)
    }
    const result = await requestAdjustment(ctx, token, saleId, itemsFrom(product, target), { 'X-Request-Key': randomRef('Q') })
    log.assert(label + ' 按百分位增减成功', result.ok && result.data.data?.pending === false, JSON.stringify(result.data))
    const [row] = await dbQuery(ctx.pool, `SELECT si.quantity,si.reserved_qty,si.amount,so.total_amount,s.reserved,s.quantity on_hand,
      (SELECT SUM(qty) FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=so.id AND status=1) active_qty,
      (SELECT SUM(required_qty) FROM warehouse_task_items WHERE task_id=? AND product_id=si.product_id) required_qty
      FROM sale_orders so JOIN sale_order_items si ON si.order_id=so.id
      JOIN inventory_stock s ON s.product_id=si.product_id AND s.warehouse_id=si.warehouse_id WHERE so.id=?`,
    [taskId, saleId])
    log.assert(label + ' 本单、在册、缓存及任务数量一致，实物不变', row && Number(row.on_hand) === 3 &&
      [row.quantity, row.reserved_qty, row.reserved, row.active_qty].every(v => Number(v) === target) &&
      (taskId == null ? row.required_qty == null : Number(row.required_qty) === target), JSON.stringify(row))
    log.assert(label + ' 订单金额和行金额按分一致', row && [row.amount, row.total_amount].every(v =>
      Math.round(Number(v) * 100) === Math.round(target * 100) * 10), JSON.stringify(row))
  }
}

async function scenarioDecreaseImmediate(log, ctx, token) {
  log.section('Scenario: 改单减量 — 仅命中未拣部分，立即生效')
  await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 3, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 3 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const [itemRow] = await dbQuery(ctx.pool, 'SELECT id, required_qty, picked_qty FROM warehouse_task_items WHERE task_id=?', [taskId])
  log.assert('初始required=3, picked=0', Number(itemRow.required_qty) === 3 && Number(itemRow.picked_qty) === 0, JSON.stringify(itemRow))

  const adjResp = await requestAdjustment(ctx, token, saleId, itemsFrom(ctx.product, 1))
  log.assert('减量改单提交成功', adjResp.ok, JSON.stringify(adjResp.data))
  log.assert('未拣部分减量无需物理确认(pending=false)', adjResp.data?.data?.pending === false, JSON.stringify(adjResp.data?.data))

  const [itemAfter] = await dbQuery(ctx.pool, 'SELECT required_qty FROM warehouse_task_items WHERE id=?', [itemRow.id])
  log.assert('required_qty已立即下调为1', Number(itemAfter.required_qty) === 1, JSON.stringify(itemAfter))

  const [taskAfter] = await dbQuery(ctx.pool, 'SELECT status, adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('任务状态未变(仍拣货中2)，无挂起标记', Number(taskAfter.status) === 2 && taskAfter.adjustment_requested_at === null, JSON.stringify(taskAfter))

  const [resv] = await dbQuery(ctx.pool, "SELECT SUM(qty) AS total FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1", [saleId])
  const [finalQty] = await dbQuery(ctx.pool, 'SELECT reserved_qty,dispatched_qty FROM sale_order_items WHERE order_id=?', [saleId])
  log.assert('归还确认后数量账对齐为1', Number(finalQty.reserved_qty) === 1 && Number(finalQty.dispatched_qty) === 1, JSON.stringify(finalQty))
  log.assert('预占已释放到1', Number(resv.total) === 1, JSON.stringify(resv))
}

async function scenarioCrossLayerPartialPicks(log, ctx, token) {
  log.section('跨层减量：立即释放未拣预占，按两只容器实拣份额归还，余量实际出库')
  const { pool, http, warehouse } = ctx
  const product = { code: randomRef('ADJ-P'), name: '跨层减量测试商品', unit: '个' }
  const [newProduct] = await pool.query(
    'INSERT INTO product_items (code,name,unit,sale_price_a) VALUES (?,?,?,10)',
    [product.code, product.name, product.unit],
  )
  product.id = Number(newProduct.insertId)
  const seed = qty => seedActiveContainer(pool, { product, warehouse, qty, locationId: ctx.location.id })
  const first = await seed(4)
  await seed(6)
  const second = await seed(5)
  const po = await createPurchaseOrder(http, token, { supplier: ctx.supplier, warehouse, product, quantity: 3 })
  const confirmed = await confirmPurchaseOrder(http, token, po.data?.data?.id)
  log.assert('3件预计库存来自已提交的采购单', po.ok && confirmed.ok, JSON.stringify(confirmed.data))
  const order = await createSaleOrder(http, token, { customer: ctx.customer, warehouse, product, quantity: 18 })
  const saleId = Number(order.data?.data?.id)
  const reserveRes = await http.post(`/api/sale/${saleId}/reserve`, { token, json: {} })
  log.assert('15件现货+3件采购预计量占库18件成功', reserveRes.ok, JSON.stringify(reserveRes.data))
  const blockedShip = await http.post(`/api/sale/${saleId}/ship`, { token, json: {} })
  log.assert('现货不足18件时普通单发货前被409现货闸门拦截', blockedShip.status === 409, JSON.stringify(blockedShip.data))
  await seed(3)
  const shipRes = await http.post(`/api/sale/${saleId}/ship`, { token, json: {} })
  log.assert('补齐现货后18件整单派发成功', shipRes.ok, JSON.stringify(shipRes.data))
  const [shippedSaleRow] = await dbQuery(pool, 'SELECT task_id FROM sale_orders WHERE id=?', [saleId])
  const taskId = Number(shippedSaleRow.task_id)
  const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])
  const balances = async () => {
    const [row] = await dbQuery(pool,
      `SELECT s.reserved, s.quantity,
              (SELECT COALESCE(SUM(qty),0) FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1) AS ledger,
              (SELECT COALESCE(SUM(qty),0) FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL) AS bound,
              (SELECT reserved_qty FROM sale_order_items WHERE order_id=? AND product_id=s.product_id) AS line_reserved
         FROM inventory_stock s WHERE product_id=? AND warehouse_id=?`, [saleId, saleId, saleId, product.id, warehouse.id])
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]))
  }
  const before = await balances()
  log.assert('改单前15件现货及3件采购预计量已支撑18件预占', before.ledger === 18 && before.bound === 3, JSON.stringify(before))
  await pickContainer(ctx, token, { taskId, itemId: item.id, container: first, product, qty: 4, scanMode: '整件' })
  await pickContainer(ctx, token, { taskId, itemId: item.id, container: second, product, qty: 5 })
  const adjustment = await requestAdjustment(ctx, token, saleId, itemsFrom(product, 3), { 'X-Request-Key': randomRef('ADJ-REQ') })
  log.assert('18件需求、已拣9件减至3件进入待归还', adjustment.ok && adjustment.data?.data?.pending === true, JSON.stringify(adjustment.data))
  const pending = await balances()
  log.assert('9件未拣量立即释放，采购绑定清零，实拣的9件仍由原单预占',
    pending.ledger === 9 && pending.reserved === 9 && pending.line_reserved === 9 && pending.bound === 0, JSON.stringify(pending))
  const detail = await http.get(`/api/warehouse-tasks/adjustments/${adjustment.data?.data?.adjustmentId}`, { token })
  const returns = detail.data?.data?.items?.[0]?.containerReturns ?? []
  const correctReturns = returns.length === 2 && returns[0].containerId === first.containerId
    && returns[0].qty === 4 && returns[0].containerRemainingQty === 4
    && returns[1].containerId !== second.containerId && returns[1].qty === 2
  log.assert('第一只原容器实存4、归还全部实拣4，第二只从实拣5中拆出2', correctReturns, JSON.stringify(returns))
  if (!correctReturns) return

  const confirm = id => http.post(`/api/warehouse-tasks/adjustments/container-returns/${id}/confirm`, {
    token, headers: ctx.pdaHeaders(), json: { targetLocationId: Number(ctx.location.id) },
  })
  const partial = await confirm(returns[0].id)
  const duplicate = await confirm(returns[0].id)
  const intermediate = await balances()
  const [unlocked] = await dbQuery(pool, 'SELECT remaining_qty, locked_by_task_id FROM inventory_containers WHERE id=?', [first.containerId])
  log.assert('整只归位保留4件实存，分批确认重试不重复解锁或释放预占',
    partial.ok && partial.data?.data?.finalized === false && !duplicate.ok
    && unlocked.locked_by_task_id === null && Number(unlocked.remaining_qty) === 4 && intermediate.ledger === 9,
    JSON.stringify({ partial: partial.data, duplicate: duplicate.status, unlocked, intermediate }))

  // 第一只条码已实际归位，另一任务可以重新整箱拣走。原单稍后收尾只能减少自己的流水和预占。
  const nextOrder = await createSaleOrder(http, token, { customer: ctx.customer, warehouse, product, quantity: 4 })
  const nextTask = await shipToTask(http, token, pool, nextOrder.data.data.id)
  const [nextItem] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [nextTask])
  await pickContainer(ctx, token, { taskId: nextTask, itemId: nextItem.id, container: first, product, qty: 4, scanMode: '整件' })

  // 模拟确认前原有效拣货流水与归还凭据不符。必须整笔回滚，补齐原凭据后同一项可重新确认。
  const [scan] = await dbQuery(pool, 'SELECT id,qty FROM scan_logs WHERE task_id=? AND item_id=? AND container_id=? AND scan_purpose=1', [taskId, item.id, second.containerId])
  for (const [qty, label] of [[1, '有效拣货不足'], [6, '剩余有效拣货超过新目标']]) {
    await pool.query('UPDATE scan_logs SET qty=? WHERE id=?', [qty, scan.id])
    try {
      const corrupt = await confirm(returns[1].id)
      const [rollback] = await dbQuery(pool,
        'SELECT r.status, c.locked_by_task_id FROM sale_order_adjustment_container_returns r JOIN inventory_containers c ON c.id=r.source_container_id WHERE r.id=?', [returns[1].id])
      const unchanged = await balances()
      log.assert(`${label}时返回409，最后一项、容器锁和预占均回滚`,
        corrupt.status === 409 && Number(rollback.status) === 1 && Number(rollback.locked_by_task_id) === taskId && unchanged.ledger === 9,
        JSON.stringify({ status: corrupt.status, rollback, unchanged }))
    } finally {
      await pool.query('UPDATE scan_logs SET qty=? WHERE id=?', [scan.qty, scan.id])
    }
  }

  const final = await confirm(returns[1].id)
  const after = await balances()
  const scans = await dbQuery(pool, 'SELECT container_id, qty FROM scan_logs WHERE task_id=? AND COALESCE(scan_purpose,1)=1', [taskId])
  log.assert('最终确认后只保留第二只原容器实拣3件，账本和行预占均为3',
    final.ok && final.data?.data?.finalized && scans.length === 1 && Number(scans[0].container_id) === second.containerId
    && Number(scans[0].qty) === 3 && after.ledger === 3 && after.reserved === 7 && after.line_reserved === 3,
    JSON.stringify({ final: final.data, scans, after }))
  if (!final.ok) return
  const [reused] = await dbQuery(pool,
    `SELECT c.locked_by_task_id, s.qty FROM inventory_containers c JOIN scan_logs s ON s.container_id=c.id
     WHERE c.id=? AND s.task_id=? AND s.item_id=? AND COALESCE(s.scan_purpose,1)=1`, [first.containerId, nextTask, nextItem.id])
  log.assert('原单收尾后下一任务的容器锁、4件实拣和预占均保留',
    Number(reused?.locked_by_task_id) === nextTask && Number(reused?.qty) === 4 && after.reserved - after.ledger === 4, JSON.stringify(reused))
  const cancel = await http.post(`/api/sale/${nextOrder.data.data.id}/cancel`, { token })
  const putBack = await http.post('/api/scan-logs/cancel-return', {
    token, headers: ctx.pdaHeaders(),
    json: { taskId: nextTask, barcode: first.barcode, containerId: first.containerId, locationId: Number(ctx.location.id) },
  })
  log.assert('下一任务通过原销售取消入口归还复用条码', cancel.ok && putBack.ok, JSON.stringify(putBack.data))
  const pda = () => ({ token, headers: ctx.pdaHeaders() })
  const ready = await http.put(`/api/warehouse-tasks/${taskId}/ready`, pda())
  const sorted = await http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { ...pda(), json: {} })
  const checked = await http.post('/api/scan-logs/check', { ...pda(), json: { taskId, barcode: second.barcode } })
  const pkg = await http.post('/api/packages', { ...pda(), json: { warehouseTaskId: taskId } })
  const packageId = Number(pkg.data?.data?.id)
  const added = await http.post(`/api/packages/${packageId}/add-item`, { ...pda(), json: { productCode: product.code, qty: 3 } })
  const closed = await http.put(`/api/packages/${packageId}/finish`, pda())
  await pool.query("UPDATE print_jobs SET status=2 WHERE ref_type='package' AND ref_id=?", [packageId])
  const packed = await http.put(`/api/warehouse-tasks/${taskId}/pack-done`, pda())
  const verified = await verifySmokeTaskPackages(http, pool, taskId, pda())
  const photo = await uploadSmokeShipPhoto(http, taskId, pda())
  const shipped = await http.put(`/api/warehouse-tasks/${taskId}/ship`, pda())
  const done = await balances()
  const stages = [ready, sorted, checked, pkg, added, closed, packed, ...verified, photo, shipped]
  log.assert('改单余量完成拣货、分拣、复核、装箱和出库，实存15、有效预占及绑定归零',
    stages.every(r => r.ok) && done.quantity === 15 && done.reserved === 0 && done.ledger === 0 && done.bound === 0,
    JSON.stringify({ stages: stages.map(r => r.data?.message), done }))
  const card = await http.get(`/api/sale/${saleId}`, { token })
  const page = await http.get(`/api/sale?keyword=${encodeURIComponent(card.data?.data?.orderNo || '')}`, { token })
  const listed = page.data?.data?.list?.find(row => Number(row.id) === saleId)
  const amountsOnly = row => row?.frozenNetAmount === 30 && row.shippedNetAmount === 30 && row.unshippedNetAmount === 0
    && !Object.hasOwn(row, '_frozenAmount') && !Object.hasOwn(row, 'source_snapshot')
  log.assert('改单余量出库后列表、详情一致展示应计与已发30元，未发归零且不下发原始成交快照',
    card.ok && page.ok && amountsOnly(card.data.data) && amountsOnly(listed),
    JSON.stringify({ detailStatus: card.status, listStatus: page.status, listed: Boolean(listed) }))
}

async function scenarioAdjustmentLockOrder(log, ctx, token) {
  log.section('占库期只减少后一个商品时，也先锁较小商品的采购绑定维度')
  const { pool, warehouse, customer } = ctx
  const items = []
  for (const name of ['保留预计预占', '减少实物预占']) {
    const code = randomRef('ADJ-LOCK')
    const [result] = await pool.query('INSERT INTO product_items(code,name,unit,sale_price_a) VALUES (?,?,?,10)', [code, name, '个'])
    items.push({ code, name, unit: '个', id: Number(result.insertId) })
  }
  const [a, b] = items
  const po = await createPurchaseOrder(ctx.http, token, { supplier: ctx.supplier, warehouse, product: a, quantity: 2 })
  if (!po.ok || !(await confirmPurchaseOrder(ctx.http, token, po.data.data.id)).ok) throw new Error('改单预计供给准备失败')
  await seedActiveContainer(pool, { product: b, warehouse, qty: 3, locationId: ctx.location.id })
  const sale = await ctx.http.post('/api/sale', { token, json: {
    customerId: Number(customer.id), customerName: customer.name, warehouseId: Number(warehouse.id), warehouseName: warehouse.name,
    items: [...itemsFrom(a, 2), ...itemsFrom(b, 3)],
  } })
  const saleId = sale.data.data.id
  const reserved = await ctx.http.post('/api/sale/' + saleId + '/reserve', { token })
  if (!reserved.ok) throw new Error('双商品占库失败 ' + reserved.data.code)
  const { pool: servicePool } = require('../backend/src/config/db')
  const acquire = servicePool.getConnection
  const locks = []
  servicePool.getConnection = async function (...args) {
    const conn = await acquire.apply(servicePool, args)
    return new Proxy(conn, {
      get(target, prop) {
        if (prop === 'query') return (sql, ...params) => {
          if (/^SELECT quantity FROM inventory_stock .*FOR UPDATE/i.test(String(sql).trim())) locks.push(Number(params[0][0]))
          return target.query(sql, ...params)
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    const result = await requestAdjustment(ctx, token, saleId, [...itemsFrom(a, 2), ...itemsFrom(b, 2)])
    log.assert('预计采购维持两件，实物商品减一件', result.ok, JSON.stringify(result.data))
  } finally { servicePool.getConnection = acquire }
  const acquired = [...new Set(locks.filter(id => id === a.id || id === b.id))]
  log.assert('跨商品库存维度首次加锁按商品编号递增', acquired.length === 2 && acquired[0] === a.id && acquired[1] === b.id,
    JSON.stringify({ locks, a: a.id, b: b.id }))
  const [entry] = await dbQuery(pool, `SELECT b.qty, i.reserved_qty FROM sale_order_expected_bindings b
    JOIN sale_order_items i ON i.id=b.sale_order_item_id AND i.order_id=b.sale_order_id AND i.product_id=b.product_id
      AND i.warehouse_id=b.warehouse_id WHERE b.sale_order_id=? AND b.released_at IS NULL`, [saleId])
  log.assert('保留的预计预占仍引用重建后的正确行', entry && Number(entry.qty) === 2 && Number(entry.reserved_qty) === 2)
}

async function scenarioRemovedLine(log, ctx, token, both) {
  log.section(both ? '两批任务先后移除同一商品，各自归还自己的预占' : '已整行移除的实拣商品仍待归还，其他任务可独立改单')
  const { pool, http, warehouse, location, customer } = ctx
  const { reservationDocumentDelta } = require('../backend/scripts/audit-reservation-ledger.cjs')
  const must = response => {
    if (!response.ok) throw new Error('整行移除夹具失败 ' + response.status + ' ' + response.data.code)
    return response.data.data
  }
  const product = async () => {
    const item = { code: randomRef('ADJ-RM'), name: '整行移除测试商品', unit: '件' }
    const [created] = await pool.query('INSERT INTO product_items(code,name,unit,sale_price_a) VALUES (?,?,?,10)',
      [item.code, item.name, item.unit])
    return { ...item, id: Number(created.insertId) }
  }
  const a = await product(), b = await product()
  const seed = (product, qty) => seedActiveContainer(pool, { product, warehouse, qty, locationId: location.id })
  const first = await seed(a, 1), second = await seed(a, 1)
  const other = both ? await seed(a, 2) : null
  await seed(b, 4)
  const sale = must(await http.post('/api/sale', { token, json: {
    customerId: Number(customer.id), customerName: customer.name, warehouseId: Number(warehouse.id), warehouseName: warehouse.name,
    items: [...itemsFrom(a, both ? 4 : 2), ...itemsFrom(b, 4)],
  } }))
  const base = '/api/sale/' + sale.id
  must(await http.post(base + '/reserve', { token }))
  const lines = await dbQuery(pool, 'SELECT id, product_id FROM sale_order_items WHERE order_id=? ORDER BY product_id', [sale.id])
  const dispatch = async items => {
    must(await http.post(base + '/ship', { token, json: { items: items.map(({ id }) => ({ id: Number(id), qty: 2 })) } }))
    const [task] = await dbQuery(pool, 'SELECT task_id FROM sale_orders WHERE id=?', [sale.id])
    return Number(task.task_id)
  }
  const sibling = await dispatch(both ? lines : [lines[1]])
  if (both) {
    const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=? AND product_id=?', [sibling, a.id])
    await pickContainer(ctx, token, { taskId: sibling, itemId: item.id, container: other, product: a, qty: 2 })
  }
  const taskId = await dispatch(lines)
  const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=? AND product_id=?', [taskId, a.id])
  for (const container of [first, second]) await pickContainer(ctx, token, { taskId, itemId: item.id, container, product: a, qty: 1 })
  const adjust = must(await requestAdjustment(ctx, token, sale.id, itemsFrom(b, 2), {}, taskId))
  const detail = must(await http.get('/api/warehouse-tasks/adjustments/' + adjust.adjustmentId, { token }))
  const entries = detail.items.find(i => Number(i.productId) === a.id).containerReturns
  const delta = (connection = pool) => dbQuery(connection, `SELECT * FROM (${reservationDocumentDelta}) d WHERE ref_type='sale_order' AND id=?`, [sale.id])
  const check = async (name, expected) => {
    const rows = await delta()
    log.assert(name, rows.length === expected && rows.every(r => Number(r.product_id) === a.id), JSON.stringify(rows))
  }
  const confirm = entry => http.post('/api/warehouse-tasks/adjustments/container-returns/' + entry.id + '/confirm',
    { token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('removed') }), json: { targetLocationId: Number(location.id) } })
  const present = () => dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=? AND product_id=?', [sale.id, a.id])
  log.assert('两件实物待归还，原商品行只在同品仍有剩余需求时保留', entries.length === 2 && (await present()).length === (both ? 1 : 0))
  await check('整行移除待归还与本单有效预占相符', 0)
  must(await confirm(entries[0]))
  await check('一箱已归还，另一箱未归还，仍保留整项预占', 0)
  const key = randomRef('sibling')
  const changeOther = () => requestAdjustment(ctx, token, sale.id, itemsFrom(b, 1), { 'X-Request-Key': key }, sibling)
  const quantities = async () => (await dbQuery(pool,
    'SELECT product_id,quantity,reserved FROM inventory_stock WHERE warehouse_id=? AND product_id IN (?) ORDER BY product_id',
    [warehouse.id, [a.id, b.id]])).map(r => [Number(r.quantity), Number(r.reserved)])
  if (both) {
    const adjusted = must(await changeOther())
    const next = must(await http.get('/api/warehouse-tasks/adjustments/' + adjusted.adjustmentId, { token }))
    const last = next.items.find(i => Number(i.productId) === a.id).containerReturns[0]
    log.assert('两个任务均移除同一商品，原行消失并保留四件预占', !(await present()).length &&
      JSON.stringify(await quantities()) === '[[4,4],[4,3]]')
    await check('两份待归还应一起对账，不能把四件预占报为串单', 0)
    await pool.query('UPDATE sale_order_adjustment_container_returns SET qty=1 WHERE id=?', [last.id])
    const refused = await confirm(entries[1])
    log.assert('另一批次的归还明细矛盾，不允许本批越过核对', refused.status === 409 &&
      refused.data.code === 'ADJUSTMENT_RETURN_RESERVATION_MISMATCH' && JSON.stringify(await quantities()) === '[[4,4],[4,3]]')
    await pool.query('UPDATE sale_order_adjustment_container_returns SET qty=2 WHERE id=?', [last.id])
    const done = await confirm(entries[1])
    log.assert('第一批可单独办完归还，仅释放自己两件', done.ok && JSON.stringify(await quantities()) === '[[4,2],[4,3]]',
      JSON.stringify({ status: done.status, code: done.data.code }))
    await check('一批已归还，未办完批次仍有两件预占', 0)
    const final = await confirm(last)
    log.assert('第二批单独办完，保留其他商品三件', final.ok && JSON.stringify(await quantities()) === '[[4,0],[4,3]]',
      JSON.stringify({ status: final.status, code: final.data.code }))
    await check('两批办完，无多余预占和待归还记录', 0)
    return
  }
  const txn = await pool.getConnection()
  try {
    await txn.beginTransaction()
    await txn.query(`INSERT INTO warehouse_task_items(task_id,product_id,product_code,product_name,unit,required_qty,picked_qty)
      VALUES (?,?,?,?,?,1,0)`, [sibling, a.id, a.code, a.name, a.unit])
    log.assert('整行已删，其他任务却有未完成的同品需求，不得用待还量抵平', (await delta(txn)).length === 1)
  } finally {
    try { await txn.rollback() } finally { txn.release() }
  }
  await pool.query('UPDATE sale_order_adjustment_container_returns SET qty=2 WHERE id=?', [entries[1].id])
  await check('实际归还记录合计错误时不可按待归还抵平', 1)
  const blocked = await changeOther()
  log.assert('归还事实矛盾时保留单据，不能继续改另一任务', blocked.status === 409 &&
    blocked.data.code === 'SALE_RESERVATION_LEDGER_MISMATCH', JSON.stringify({ status: blocked.status, code: blocked.data.code }))
  await pool.query('UPDATE sale_order_adjustment_container_returns SET qty=1 WHERE id=?', [entries[1].id])
  const changed = await changeOther()
  log.assert('恢复待归还依据后同键调整另一任务，不误挡合法预占', changed.ok && changed.data.data.pending === false,
    JSON.stringify({ status: changed.status, code: changed.data.code }))
  const during = await quantities()
  log.assert('其他任务减量不提前释放待归还的两件', JSON.stringify(during) === '[[2,2],[4,3]]', JSON.stringify(during))
  must(await confirm(entries[1]))
  await check('全部归还后不再计入待归还', 0)
  const after = await quantities()
  const [head] = await dbQuery(pool, 'SELECT total_amount FROM sale_orders WHERE id=?', [sale.id])
  log.assert('经 PDA 确认后只释放已删商品，保留另一商品三件及三十元', JSON.stringify(after) === '[[2,0],[4,3]]' &&
    Number(head.total_amount) === 30, JSON.stringify(after))
}

async function scenarioSharedReservation(log, ctx, token, mode) {
  log.section(`同仓同品分批预占：${mode}`)
  const { pool, http, warehouse, location } = ctx
  const product = { code: randomRef('ADJ-H'), name: '分批实物归还', unit: '个' }
  const [created] = await pool.query('INSERT INTO product_items (code,name,unit,sale_price_a) VALUES (?,?,?,10)', [product.code, product.name, product.unit])
  product.id = Number(created.insertId)
  const seed = qty => seedActiveContainer(pool, { product, warehouse, qty, locationId: location.id })
  const first = await seed(4)
  const second = await seed(2)
  const sale = await createSaleOrder(http, token, { customer: ctx.customer, warehouse, product, quantity: 6 })
  const saleId = Number(sale.data.data.id)
  const base = `/api/sale/${saleId}`
  const must = response => {
    if (!response.ok) throw new Error(`分批归还夹具失败 ${response.status} ${response.data?.code || ''}`)
    return response.data.data
  }
  must(await http.post(base + '/reserve', { token }))
  const [line] = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=?', [saleId])
  async function dispatch(qty, container) {
    must(await http.post(base + '/ship', { token, json: { items: [{ id: Number(line.id), qty }] } }))
    const [task] = await dbQuery(pool, 'SELECT task_id FROM sale_orders WHERE id=?', [saleId])
    const taskId = Number(task.task_id)
    const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])
    if (container) await pickContainer(ctx, token, { taskId, itemId: Number(item.id), container, product, qty })
    return taskId
  }
  const both = mode === '两批均待归还'
  const sibling = mode === '另有未派预占' ? null : await dispatch(2, both ? second : null)
  const target = await dispatch(4, first)
  async function adjust(taskId, qty) {
    const adj = must(await requestAdjustment(ctx, token, saleId, itemsFrom(product, qty), {}, taskId))
    const detail = must(await http.get(`/api/warehouse-tasks/adjustments/${adj.adjustmentId}`, { token }))
    const ret = detail.items[0].containerReturns[0]
    const headers = ctx.pdaHeaders({ 'X-Request-Key': randomRef('confirm-return') })
    return () => http.post(`/api/warehouse-tasks/adjustments/container-returns/${ret.id}/confirm`,
      { token, headers, json: { targetLocationId: Number(location.id) } })
  }
  const confirm = await adjust(target, 3)
  const confirmOther = both ? await adjust(sibling, 1) : null
  const snapshot = async () => {
    const [s] = await dbQuery(pool, `SELECT i.quantity, i.reserved_qty, i.dispatched_qty, s.reserved,
      (SELECT COALESCE(SUM(qty),0) FROM stock_reservations WHERE ref_id=i.order_id AND ref_type='sale_order' AND status=1) AS ledger,
      (SELECT COUNT(*) FROM warehouse_tasks WHERE sale_order_id=i.order_id AND adjustment_requested_at IS NOT NULL) AS waiting,
      (SELECT COUNT(*) FROM inventory_containers WHERE product_id=i.product_id AND locked_by_task_id=?) AS locked,
      (SELECT picked_qty FROM warehouse_task_items WHERE task_id=? AND product_id=i.product_id) AS picked
      FROM sale_order_items i JOIN inventory_stock s ON s.product_id=i.product_id AND s.warehouse_id=i.warehouse_id WHERE i.id=?`, [target, target, line.id])
    return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Number(v)]))
  }
  const agrees = (s, n) => s.reserved_qty === n && s.ledger === n && s.reserved === n
  const pending = await snapshot()
  log.assert('归还前原预占不减，任务与占用可核对', agrees(pending, 6) && pending.waiting === (both ? 2 : 1)
    && pending.locked === 2 && pending.picked === 4, JSON.stringify(pending))
  // 模拟旧单缺失一件累计预占的矛盾，恢复夹具前不得解锁、清队列或部分释放。
  await pool.query('UPDATE sale_order_items SET reserved_qty=5 WHERE id=?', [line.id])
  try {
    const denied = await confirm()
    const s = await snapshot()
    log.assert('预占证据不符时完整回滚，不吞掉另一份预占',
      denied.status === 409 && denied.data.code === 'ADJUSTMENT_RETURN_RESERVATION_MISMATCH'
      && JSON.stringify(s) === JSON.stringify({ ...pending, reserved_qty: 5 }), JSON.stringify(s))
  } finally {
    await pool.query('UPDATE sale_order_items SET reserved_qty=6 WHERE id=?', [line.id])
  }
  const response = await confirm()
  const state = await snapshot()
  log.assert('只释放本任务一件，保留另一份预占和锁，重放不重复释放',
    response.ok && response.data.data.finalized && agrees(state, 5) && state.picked === 3 && state.locked === 1
    && state.waiting === (both ? 1 : 0) && state.quantity === (both ? 4 : 5) && state.dispatched_qty === (both ? 4 : sibling ? 5 : 3)
    && (await confirm()).ok && JSON.stringify(state) === JSON.stringify(await snapshot()),
    JSON.stringify({ status: response.status, code: response.data.code, state }))
  if (confirmOther) {
    const next = await confirmOther()
    const final = await snapshot()
    log.assert('另一任务也能单独完成归还且没有额外释放',
      next.ok && agrees(final, 4) && final.waiting === 0 && final.locked === 1 && final.picked === 3, JSON.stringify(final))
  }
}

async function scenarioLegacyPendingReservation(log, ctx, token, extra) {
  log.section(`旧待确认队列：校验尚在原单账本内的 ${extra} 件未拣预占`)
  const { pool, http, warehouse } = ctx
  const product = { code: randomRef('ADJ-L'), name: '历史改单测试商品', unit: '个' }
  const [created] = await pool.query('INSERT INTO product_items (code,name,unit,sale_price_a) VALUES (?,?,?,10)', [product.code, product.name, product.unit])
  product.id = Number(created.insertId)
  const container = await seedActiveContainer(pool, { product, warehouse, qty: 6, locationId: ctx.location.id })
  const purchase = await createPurchaseOrder(http, token, { supplier: ctx.supplier, warehouse, product, quantity: 4 })
  const confirmedPurchase = await confirmPurchaseOrder(http, token, purchase.data.data.id)
  if (!confirmedPurchase.ok) throw new Error(confirmedPurchase.data.message)
  const order = await createSaleOrder(http, token, { customer: ctx.customer, warehouse, product, quantity: 10 })
  const saleId = order.data.data.id
  await http.post(`/api/sale/${saleId}/reserve`, { token, json: {} })
  const bridgeContainer = await seedActiveContainer(pool, { product, warehouse, qty: 4, locationId: ctx.location.id })
  const legacyShip = await http.post(`/api/sale/${saleId}/ship`, { token, json: {} })
  if (!legacyShip.ok) throw new Error(`ship failed: ${JSON.stringify(legacyShip.data)}`)
  await pool.query('UPDATE inventory_containers SET status=5, remaining_qty=0 WHERE id=?', [bridgeContainer.containerId])
  await pool.query('UPDATE inventory_stock SET quantity=6 WHERE product_id=? AND warehouse_id=?', [product.id, warehouse.id])
  const [legacySaleRow] = await dbQuery(pool, 'SELECT task_id FROM sale_orders WHERE id=?', [saleId])
  const taskId = Number(legacySaleRow.task_id)
  const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])
  await pickContainer(ctx, token, { taskId, itemId: item.id, container, product, qty: 6 })
  const adjustment = await requestAdjustment(ctx, token, saleId, itemsFrom(product, 4))
  const detail = await http.get(`/api/warehouse-tasks/adjustments/${adjustment.data.data.adjustmentId}`, { token })
  const entry = detail.data.data.items[0].containerReturns[0]
  const [line] = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=? AND product_id=?', [saleId, product.id])
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    // 重建旧版挂起账本：用同一预占引擎恢复原单的预计绑定、预占流水与缓存。
    await reserve(conn, { productId: product.id, warehouseId: warehouse.id, qty: extra,
      refType: 'sale_order', refId: saleId, refItemId: line.id, refNo: order.data.data.orderNo, includeExpected: true })
    await conn.query('UPDATE sale_order_items SET reserved_qty=reserved_qty+? WHERE id=?', [extra, line.id])
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally { conn.release() }

  const confirm = () => http.post(`/api/warehouse-tasks/adjustments/container-returns/${entry.id}/confirm`, {
    token, headers: ctx.pdaHeaders(), json: { targetLocationId: Number(ctx.location.id) },
  })
  if (extra === 4) {
    const [sibling] = await pool.query(
      `INSERT INTO warehouse_tasks (task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status)
       SELECT ?,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,2 FROM warehouse_tasks WHERE id=?`, [randomRef('ADJ-WT'), taskId])
    try {
      const denied = await confirm()
      log.assert('旧队列若另有关联任务，拒绝推断原单超额预占', denied.status === 409, JSON.stringify(denied.data))
    } finally {
      await pool.query('DELETE FROM warehouse_tasks WHERE id=? AND sale_order_id=?', [sibling.insertId, saleId])
    }
    await pool.query('UPDATE inventory_stock SET reserved=reserved-1 WHERE product_id=? AND warehouse_id=?', [product.id, warehouse.id])
    try {
      const denied = await confirm()
      log.assert('旧队列若维度缓存和总账不符，拒绝补释', denied.status === 409, JSON.stringify(denied.data))
    } finally {
      await pool.query('UPDATE inventory_stock SET reserved=reserved+1 WHERE product_id=? AND warehouse_id=?', [product.id, warehouse.id])
    }
  }
  const response = await confirm()
  const [state] = await dbQuery(pool, `SELECT
      (SELECT SUM(qty) FROM stock_reservations WHERE ref_id=? AND ref_type='sale_order' AND status=1) AS ledger,
      (SELECT COALESCE(SUM(qty),0) FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL) AS bound,
      (SELECT reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?) AS cache_qty,
      (SELECT reserved_qty FROM sale_order_items WHERE id=?) AS line_qty,
      r.status, c.locked_by_task_id FROM sale_order_adjustment_container_returns r
      JOIN inventory_containers c ON c.id=r.source_container_id WHERE r.id=?`,
    [saleId,saleId,product.id,warehouse.id,line.id,entry.id])
  if (extra === 4) {
    log.assert('旧队列可证缺少4件未拣释放，确认同时解绑采购并使有效预占、缓存、销售明细均为4',
      response.ok && response.data.data.finalized && Number(state.ledger) === 4 && Number(state.cache_qty) === 4
      && Number(state.line_qty) === 4 && Number(state.bound) === 0 && Number(state.status) === 2, JSON.stringify({ response: response.data, state }))
  } else {
    log.assert('超额1件与旧未拣层4件不符，409保留原7件预占、1件绑定、容器锁及待确认状态',
      response.status === 409 && Number(state.ledger) === 7 && Number(state.cache_qty) === 7 && Number(state.line_qty) === 7
      && Number(state.bound) === 1 && Number(state.status) === 1 && Number(state.locked_by_task_id) === taskId, JSON.stringify({ response: response.data, state }))
  }
}

async function scenarioLegacySplitReturn(log, ctx, token) {
  log.section('升级前待确认的拆分归还：原容器仅包含未拣实物')
  const { pool, http, product, warehouse } = ctx
  const seed = qty => seedActiveContainer(pool, { product, warehouse, qty, locationId: ctx.location.id })
  const first = await seed(4)
  const second = await seed(4)
  const order = await createSaleOrder(http, token, { customer: ctx.customer, warehouse, product, quantity: 8 })
  const taskId = await shipToTask(http, token, pool, order.data.data.id)
  const [item] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])
  for (const container of [first, second]) await pickContainer(ctx, token, { taskId, itemId: item.id, container, product, qty: 4 })
  const adjustment = await requestAdjustment(ctx, token, order.data.data.id, itemsFrom(product, 4))
  const detail = await http.get(`/api/warehouse-tasks/adjustments/${adjustment.data.data.adjustmentId}`, { token })
  const ret = detail.data.data.items[0].containerReturns[0]

  // 按旧版本存储形态（升级前曾允许从 10 件大箱部分拣 4 件并整箱锁定），
  // 在隔离库把原箱还原为 10 件并拆出应归还的 4 件到子条码，余下 6 件仍锁在原任务。
  if (ret.containerId === first.containerId) {
    const { syncStockFromContainers } = require('../backend/src/engine/containerEngine')
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      await lockStockDimension(conn, product.id, warehouse.id)
      await conn.query('UPDATE inventory_containers SET remaining_qty=10 WHERE id=?', [first.containerId])
      await syncStockFromContainers(conn, product.id, warehouse.id)
      const split = await splitTaskLockedContainerForReturn(conn, { taskId, containerId: first.containerId, qty: 4 })
      await conn.query('UPDATE sale_order_adjustment_container_returns SET source_container_id=? WHERE id=?', [split.containerId, ret.id])
      await conn.commit()
    } catch (err) {
      await conn.rollback()
      throw err
    } finally {
      conn.release()
    }
  }
  const confirmed = await http.post(`/api/warehouse-tasks/adjustments/container-returns/${ret.id}/confirm`, {
    token, headers: ctx.pdaHeaders(), json: { targetLocationId: Number(ctx.location.id) },
  })
  const [source] = await dbQuery(pool, 'SELECT remaining_qty,locked_by_task_id FROM inventory_containers WHERE id=?', [first.containerId])
  const ready = await http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() })
  log.assert('旧拆分队列归还后，原条码剩余6件已解锁，另一只条码继续完成拣货',
    confirmed.ok && source.locked_by_task_id === null && Number(source.remaining_qty) === 6 && ready.ok,
    JSON.stringify({ confirmed: confirmed.data, source, ready: ready.data }))
}

// ── 场景③：减量——命中已打包部分，需要PDA拆箱+归还双重确认才真正生效 ──
async function scenarioDecreasePendingConfirm(log, ctx, token) {
  log.section('Scenario: 改单减量 — 命中已打包部分，PDA确认后生效')
  const container = await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 2, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 2 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const [itemRow] = await dbQuery(ctx.pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])

  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container, product: ctx.product, qty: 2 })
  await ctx.http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() })
  await ctx.http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { token, headers: ctx.pdaHeaders(), json: {} })
  const [containerRow] = await dbQuery(ctx.pool, 'SELECT id, barcode, location_id FROM inventory_containers WHERE id=?', [container.containerId])
  const checkScan = await ctx.http.post('/api/scan-logs/check', { token, headers: ctx.pdaHeaders(), json: { taskId, barcode: containerRow.barcode } })
  log.assert('复核扫码成功(全量复核，自动收口进待打包)', checkScan.ok, JSON.stringify(checkScan.data))

  const pkgResp = await ctx.http.post('/api/packages', { token, headers: ctx.pdaHeaders(), json: { warehouseTaskId: taskId } })
  const packageId = Number(pkgResp.data?.data?.id)
  await ctx.http.post(`/api/packages/${packageId}/add-item`, { token, headers: ctx.pdaHeaders(), json: { productCode: ctx.product.code, qty: 2 } })
  const finishResp = await ctx.http.put(`/api/packages/${packageId}/finish`, { token, headers: ctx.pdaHeaders() })
  log.assert('装箱2件并finish成功', finishResp.ok, JSON.stringify(finishResp.data))

  const [taskBefore] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('改单前任务在待打包(5)', Number(taskBefore.status) === 5, JSON.stringify(taskBefore))

  const adjResp = await requestAdjustment(ctx, token, saleId, itemsFrom(ctx.product, 1))
  log.assert('减量改单提交成功', adjResp.ok, JSON.stringify(adjResp.data))
  log.assert('命中已打包部分需要物理确认(pending=true)', adjResp.data?.data?.pending === true, JSON.stringify(adjResp.data?.data))
  const adjustmentId = Number(adjResp.data?.data?.adjustmentId)

  const [pendingQty] = await dbQuery(ctx.pool, 'SELECT reserved_qty,dispatched_qty FROM sale_order_items WHERE order_id=?', [saleId])
  log.assert('归还确认前仍记录实际占库2，目标派发1', Number(pendingQty.reserved_qty) === 2 && Number(pendingQty.dispatched_qty) === 1, JSON.stringify(pendingQty))
  const [pkgAfter] = await dbQuery(ctx.pool, 'SELECT status FROM packages WHERE id=?', [packageId])
  log.assert('箱子已被作废(3)', Number(pkgAfter.status) === 3, JSON.stringify(pkgAfter))

  const [taskAfter] = await dbQuery(ctx.pool, 'SELECT status, adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('任务已回退到待复核(4)且挂起标记非空', Number(taskAfter.status) === 4 && !!taskAfter.adjustment_requested_at, JSON.stringify(taskAfter))

  // 挂起期间，推进性接口一律应被拒绝
  const blockedCheck = await ctx.http.put(`/api/warehouse-tasks/${taskId}/check-done`, { token, headers: ctx.pdaHeaders() })
  log.assert('挂起期间check-done应返回409', blockedCheck.status === 409, `status=${blockedCheck.status}`)

  const detailResp = await ctx.http.get(`/api/warehouse-tasks/adjustments/${adjustmentId}`, { token })
  const detailItems = detailResp.data?.data?.items || []
  log.assert('改单详情能查到待确认项', detailItems.length === 1, JSON.stringify(detailItems))
  const voidId = detailItems[0]?.packageVoids?.[0]?.id
  const returnId = detailItems[0]?.containerReturns?.[0]?.id
  log.assert('详情包含1个待拆箱项和1个待归还项', !!voidId && !!returnId, JSON.stringify(detailItems[0]))

  const pendingListResp = await ctx.http.get('/api/warehouse-tasks/adjustments/pending', { token })
  log.assert('待处理列表能查到该任务', (pendingListResp.data?.data || []).some(t => Number(t.id) === taskId), JSON.stringify(pendingListResp.data?.data))

  const voidKey = randomRef('void-confirm')
  const returnKey = randomRef('return-confirm')
  const confirmVoid = () => ctx.http.post(`/api/warehouse-tasks/adjustments/package-voids/${voidId}/confirm`, { token, headers: { ...ctx.pdaHeaders(), 'X-Request-Key': voidKey } })
  const confirmVoidResp = await confirmVoid()
  log.assert('确认拆箱成功但尚未finalize(还有容器待归还)', confirmVoidResp.ok && confirmVoidResp.data?.data?.finalized === false, JSON.stringify(confirmVoidResp.data))

  const confirmReturn = () => ctx.http.post(`/api/warehouse-tasks/adjustments/container-returns/${returnId}/confirm`, {
    token, headers: { ...ctx.pdaHeaders(), 'X-Request-Key': returnKey }, json: { targetLocationId: Number(containerRow.location_id) },
  })
  const confirmReturnResp = await confirmReturn()
  log.assert('确认归还成功且finalize=true(最后一项)', confirmReturnResp.ok && confirmReturnResp.data?.data?.finalized === true, JSON.stringify(confirmReturnResp.data))

  for (const [action, entryId, key, replay, finalized] of [
    ['warehouse.adjustment-void', voidId, voidKey, confirmVoid, false],
    ['warehouse.adjustment-return', returnId, returnKey, confirmReturn, true],
  ]) {
    const receipt = await ctx.http.get(`/api/system/request-status/${key}?action=${action}.${entryId}`, { token, headers: ctx.pdaHeaders() })
    log.assert(`${action} 原键回执保存该明细及原结果`, receipt.data?.data?.status === 'success' && Number(receipt.data.data.resourceId) === entryId && receipt.data.data.data?.finalized === finalized)
    const again = await replay()
    log.assert(`${action} 对已完成明细复用原键返回原结果`, again.ok && again.data?.data?.finalized === finalized)
  }
  const [itemFinal] = await dbQuery(ctx.pool, 'SELECT required_qty, picked_qty, sorted_qty, checked_qty FROM warehouse_task_items WHERE task_id=?', [taskId])
  log.assert('picked_qty已降到新目标1', Number(itemFinal.picked_qty) === 1, JSON.stringify(itemFinal))
  log.assert('checked_qty已清零等待重新复核', Number(itemFinal.checked_qty) === 0, JSON.stringify(itemFinal))

  const [taskFinal] = await dbQuery(ctx.pool, 'SELECT status, adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('挂起标记已清空，任务仍在待复核(4)', taskFinal.adjustment_requested_at === null && Number(taskFinal.status) === 4, JSON.stringify(taskFinal))

  const [resv] = await dbQuery(ctx.pool, "SELECT COALESCE(SUM(qty),0) AS total FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1", [saleId])
  log.assert('预占已释放到1', Number(resv.total) === 1, JSON.stringify(resv))

  // 重新复核并推进，验证任务能正常收尾（不残留坏状态）
  const recheckScan = await ctx.http.post('/api/scan-logs/check', { token, headers: ctx.pdaHeaders(), json: { taskId, barcode: containerRow.barcode } })
  log.assert('重新复核扫码成功', recheckScan.ok, JSON.stringify(recheckScan.data))
  const [taskRecheck] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('重新复核后推进到待打包(5)', Number(taskRecheck.status) === 5, JSON.stringify(taskRecheck))
}

// ── 场景④：增量——任务还没离开拣货中(2)就改单，回退动作必须是no-op而不是报错 ──
// 复现并回归 finalizeTaskStatusAfterAdjustment 曾经的 bug：目标状态就是当前状态时
// 直接调用 assertWarehouseTaskAction 会因为 PICKING(2) 不在 adjustReopenPicking 的
// allowed 列表里而误抛异常，把一次单纯的加数量请求搞崩。
async function scenarioIncreaseWhileStillPicking(log, ctx, token) {
  log.section('Scenario: 改单增量 — 任务仍在拣货中(2)时加数量')
  await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 3, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 2 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)

  const [taskBefore] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('改单前任务在拣货中(2)，尚未拣货', Number(taskBefore.status) === 2, JSON.stringify(taskBefore))

  const adjResp = await requestAdjustment(ctx, token, saleId, itemsFrom(ctx.product, 3))
  log.assert('拣货中阶段加数量不应报错', adjResp.ok, JSON.stringify(adjResp.data))

  const [taskAfter] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('任务仍在拣货中(2)，无需回退', Number(taskAfter.status) === 2, JSON.stringify(taskAfter))

  const [itemAfter] = await dbQuery(ctx.pool, 'SELECT required_qty FROM warehouse_task_items WHERE task_id=?', [taskId])
  log.assert('required_qty已上调为3', Number(itemAfter.required_qty) === 3, JSON.stringify(itemAfter))
}

// ── 场景⑤：减量命中已拣但任务仍在拣货中(2)——回退动作必须是no-op，且归还库位强校验生效 ──
async function scenarioDecreaseWhileStillPicking(log, ctx, token) {
  log.section('Scenario: 改单减量 — 已拣满但任务仍在拣货中(2)时减数量')
  const container = await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 3, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 3 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const [itemRow] = await dbQuery(ctx.pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])
  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container, product: ctx.product, qty: 3 })

  const [taskBefore] = await dbQuery(ctx.pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('改单前任务仍在拣货中(2)（已拣满但未点ready）', Number(taskBefore.status) === 2, JSON.stringify(taskBefore))

  const adjResp = await requestAdjustment(ctx, token, saleId, itemsFrom(ctx.product, 1))
  log.assert('拣货中阶段减数量命中已拣部分不应报错', adjResp.ok, JSON.stringify(adjResp.data))
  log.assert('命中已拣部分需要物理确认(pending=true)', adjResp.data?.data?.pending === true, JSON.stringify(adjResp.data?.data))
  const adjustmentId = Number(adjResp.data?.data?.adjustmentId)

  const [taskAfter] = await dbQuery(ctx.pool, 'SELECT status, adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('任务仍在拣货中(2)，无需回退，但挂起标记已写入', Number(taskAfter.status) === 2 && !!taskAfter.adjustment_requested_at, JSON.stringify(taskAfter))

  const detailResp = await ctx.http.get(`/api/warehouse-tasks/adjustments/${adjustmentId}`, { token })
  const returnItem = (detailResp.data?.data?.items || [])[0]?.containerReturns?.[0]
  log.assert('详情包含1个待归还容器项', !!returnItem, JSON.stringify(detailResp.data?.data))

  const [containerRow] = await dbQuery(ctx.pool, 'SELECT location_id FROM inventory_containers WHERE id=?', [container.containerId])

  const wrongLocationResp = await ctx.http.post(`/api/warehouse-tasks/adjustments/container-returns/${returnItem.id}/confirm`, {
    token, headers: ctx.pdaHeaders(), json: { targetLocationId: Number(containerRow.location_id) + 999999 },
  })
  log.assert('扫描非原库位应被拒绝(不允许操作员自选库位)', wrongLocationResp.status === 400, `status=${wrongLocationResp.status} body=${JSON.stringify(wrongLocationResp.data)}`)

  const rightLocationResp = await ctx.http.post(`/api/warehouse-tasks/adjustments/container-returns/${returnItem.id}/confirm`, {
    token, headers: ctx.pdaHeaders(), json: { targetLocationId: Number(containerRow.location_id) },
  })
  log.assert('扫回原库位归还成功且finalize=true', rightLocationResp.ok && rightLocationResp.data?.data?.finalized === true, JSON.stringify(rightLocationResp.data))

  const [itemFinal] = await dbQuery(ctx.pool, 'SELECT required_qty, picked_qty FROM warehouse_task_items WHERE task_id=?', [taskId])
  log.assert('picked_qty已降到新目标1', Number(itemFinal.picked_qty) === 1 && Number(itemFinal.required_qty) === 1, JSON.stringify(itemFinal))

  const readyResp = await ctx.http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() })
  log.assert('归还完成后任务能正常推进到待分拣(3)', readyResp.ok, JSON.stringify(readyResp.data))
}

// ── 场景：装箱闭合强校验 —— 装箱总量必须等于复核量才能进入待出库（业务决策 2026-07-28）──
async function scenarioPackagingClosure(log, ctx, token) {
  log.section('Scenario: 装箱闭合 — 装不满不得进入待出库')
  const container = await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 5, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 5 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const [itemRow] = await dbQuery(ctx.pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])

  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container, product: ctx.product, qty: 5 })
  await ctx.http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() })
  await ctx.http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { token, headers: ctx.pdaHeaders(), json: {} })
  const [containerRow] = await dbQuery(ctx.pool, 'SELECT barcode FROM inventory_containers WHERE id=?', [container.containerId])
  const checkScan = await ctx.http.post('/api/scan-logs/check', { token, headers: ctx.pdaHeaders(), json: { taskId, barcode: containerRow.barcode } })
  log.assert('全量复核收口进待打包(5)', checkScan.ok, JSON.stringify(checkScan.data))

  // 只装 3 件（复核 5）→ pack-done 应被装箱闭合拦下
  const pkgResp = await ctx.http.post('/api/packages', { token, headers: ctx.pdaHeaders(), json: { warehouseTaskId: taskId } })
  const packageId = Number(pkgResp.data?.data?.id)
  await ctx.http.post(`/api/packages/${packageId}/add-item`, { token, headers: ctx.pdaHeaders(), json: { productCode: ctx.product.code, qty: 3 } })
  await ctx.http.put(`/api/packages/${packageId}/finish`, { token, headers: ctx.pdaHeaders() })
  const shortPack = await ctx.http.put(`/api/warehouse-tasks/${taskId}/pack-done`, { token, headers: ctx.pdaHeaders() })
  log.assert('★ 装箱3件<复核5件时 pack-done 被拒(400)（装箱闭合强校验）',
    shortPack.status === 400, `status=${shortPack.status} ${JSON.stringify(shortPack.data?.message || '')}`)

  // 补装到 5 件 → pack-done 通过，进入待出库(6)
  const pkg2 = await ctx.http.post('/api/packages', { token, headers: ctx.pdaHeaders(), json: { warehouseTaskId: taskId } })
  const packageId2 = Number(pkg2.data?.data?.id)
  await ctx.http.post(`/api/packages/${packageId2}/add-item`, { token, headers: ctx.pdaHeaders(), json: { productCode: ctx.product.code, qty: 2 } })
  await ctx.http.put(`/api/packages/${packageId2}/finish`, { token, headers: ctx.pdaHeaders() })
  const fullPack = await ctx.http.put(`/api/warehouse-tasks/${taskId}/pack-done`, { token, headers: ctx.pdaHeaders() })
  // 装满后不应再被「装箱闭合」拦下：要么直接成功，要么卡在其后的箱贴打印闭合(409)——后者是打印
  // 链路前置、与本用例无关（测试环境无真实打印客户端回执），关键是不再报「装箱数量不一致」。
  log.assert('装满5件后越过装箱闭合校验（不再报装箱数量不一致）',
    fullPack.ok || (fullPack.status === 409 && /箱贴|打印/.test(String(fullPack.data?.message || ''))),
    `status=${fullPack.status} ${JSON.stringify(fullPack.data?.message || '')}`)
}

// ── 场景：销售退货按实际合格入库量冲减应收（业务决策 2026-07-28）——质检不合格部分不退客户 ──
async function scenarioSaleReturnQualifiedQty(log, ctx, token) {
  log.section('Scenario: 销售退货按合格量冲减应收（不合格不退）')
  const { http, pool } = ctx
  const container = await seedActiveContainer(pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 10, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 10 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(http, token, pool, saleId)
  const [itemRow] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=?', [taskId])

  // 完整出库链到已出库(7)
  await pickContainer(ctx, token, { taskId, itemId: itemRow.id, container, product: ctx.product, qty: 10 })
  const review = () => ({ token: ctx.reviewerToken, headers: ctx.reviewerPdaHeaders() })
  function requireStep(name, result) {
    if (!result.ok) throw new Error(`${name}失败，HTTP ${result.status}，${result.data?.code || result.data?.message || '未知错误'}`)
    return result.data.data
  }
  requireStep('完成拣货', await http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: ctx.pdaHeaders() }))
  requireStep('完成分拣', await http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { token, headers: ctx.pdaHeaders(), json: {} }))
  const [cRow] = await dbQuery(pool, 'SELECT barcode FROM inventory_containers WHERE id=?', [container.containerId])
  requireStep('复核扫码', await http.post('/api/scan-logs/check', { ...review(), json: { taskId, barcode: cRow.barcode } }))
  const pkg = requireStep('建箱', await http.post('/api/packages', { ...review(), json: { warehouseTaskId: taskId } }))
  const pkgId = Number(pkg?.id)
  if (!Number.isSafeInteger(pkgId) || pkgId < 1) throw new Error('建箱回执缺少有效箱号')
  requireStep('装箱', await http.post(`/api/packages/${pkgId}/add-item`, { ...review(), json: { productCode: ctx.product.code, qty: 10 } }))
  requireStep('封箱', await http.put(`/api/packages/${pkgId}/finish`, review()))
  // 造数据跨过箱贴打印闭合（测试环境无真实打印客户端回执）：把该箱的箱贴打印任务标记完成(status=2)
  await pool.query("UPDATE print_jobs SET status=2 WHERE ref_type='package' AND ref_id=?", [pkgId])
  const packDone = await http.put(`/api/warehouse-tasks/${taskId}/pack-done`, review())
  log.assert('装满并跨过箱贴打印后进入待出库(6)', packDone.ok, `status=${packDone.status} ${JSON.stringify(packDone.data?.message || '')}`)
  const verified = await verifySmokeTaskPackages(http, pool, taskId, { token, headers: ctx.pdaHeaders() })
  log.assert('出库逐箱扫码核对成功', verified.every(r => r.ok), JSON.stringify(verified.map(r => r.data)))
  const photoResp = await uploadSmokeShipPhoto(http, taskId, { token, headers: ctx.pdaHeaders() })
  log.assert('出库前留证照片上传成功', photoResp.ok, JSON.stringify(photoResp.data))
  const shipResp = await http.put(`/api/warehouse-tasks/${taskId}/ship`, { token, headers: ctx.pdaHeaders() })
  log.assert('出库成功进入已出库(7)', shipResp.ok, `status=${shipResp.status} ${JSON.stringify(shipResp.data?.message || '')}`)

  const [ar0] = await dbQuery(pool, 'SELECT id, total_amount FROM payment_records WHERE type=2 AND order_id=?', [saleId])
  log.assert('出库后生成应收 = 10×10 = 100', !!ar0 && Number(ar0.total_amount) === 100, JSON.stringify(ar0))

  // 销售退货 4 件，质检 3 合格 / 1 不合格 → 应收只冲减合格 3 件
  const [srItemRow] = await dbQuery(pool, 'SELECT id FROM sale_order_items WHERE order_id=? AND product_id=? LIMIT 1', [saleId, ctx.product.id])
  const srCreate = await http.post('/api/returns/sale', {
    token,
    json: {
      customerId: Number(ctx.customer.id), customerName: ctx.customer.name,
      warehouseId: Number(ctx.warehouse.id), warehouseName: ctx.warehouse.name,
      saleOrderId: saleId,
      remark: randomRef('adj-sr'),
      items: [{ sourceItemId: Number(srItemRow.id), productId: Number(ctx.product.id), productCode: ctx.product.code, productName: ctx.product.name, unit: ctx.product.unit, quantity: 4, unitPrice: 10 }],
    },
  })
  log.assert('创建销售退货单成功(201)', srCreate.status === 201, `status=${srCreate.status} ${JSON.stringify(srCreate.data?.message || '')}`)
  const srId = Number(srCreate.data?.data?.id)
  await http.post(`/api/returns/sale/${srId}/confirm`, { token })
  const [srTask] = await dbQuery(pool, "SELECT id FROM return_tasks WHERE return_id=? AND return_type='sale' ORDER BY id DESC LIMIT 1", [srId])
  const srTaskId = srTask.id
  const recv = await http.post(`/api/return-tasks/${srTaskId}/receive`, { token, headers: ctx.pdaHeaders(), json: { productId: Number(ctx.product.id), packages: [{ qty: 4 }] } })
  const chk = await http.post(`/api/return-tasks/${srTaskId}/check`, { token, headers: ctx.pdaHeaders(), json: { productId: Number(ctx.product.id), passedQty: 3, rejectedQty: 1 } })
  const srContainerId = (chk.data?.data?.containers || []).find(c => Number(c.status) === 4)?.containerId
    || recv.data?.data?.containers?.[0]?.containerId
  await http.post(`/api/return-tasks/${srTaskId}/putaway`, { token, headers: ctx.pdaHeaders(), json: { containerId: srContainerId, locationId: Number(ctx.location.id) } })

  const [ar1] = await dbQuery(pool, 'SELECT total_amount, confirm_status FROM payment_records WHERE id=?', [ar0.id])
  log.assert('★ 销售退货只按合格量(3)冲减应收：100 − 3×10 = 70（不合格1件不退，业务决策）',
    Number(ar1.total_amount) === 70, `total=${ar1.total_amount}`)
  log.assert('★ 销售退货冲减应收后 confirm_status 打回 0（业务决策）',
    Number(ar1.confirm_status) === 0, `confirm_status=${ar1.confirm_status}`)
  const [origin] = await dbQuery(pool, 'SELECT order_no FROM sale_orders WHERE id=?', [saleId])
  const exact = await http.get(`/api/returns/sale?saleOrderNo=${encodeURIComponent(origin.order_no)}`, { token })
  const similar = await http.get(`/api/returns/sale?saleOrderNo=${encodeURIComponent(origin.order_no + '0')}`, { token })
  const detail = await http.get(`/api/returns/sale/${srId}?trace=1`, { token })
  log.assert('原单追查按稳定销售 ID 找到未留原单号快照的退货，排除近似单号',
    exact.ok && exact.data?.data?.list?.some(row => Number(row.id) === srId && row.saleOrderNo === origin.order_no)
      && similar.ok && similar.data?.data?.list?.length === 0, `status=${exact.status}/${similar.status}`)
  log.assert('已执行退货按原任务回执返回实际冲减 30，沿用原销售单号',
    detail.ok && detail.data?.data?.executedAmount === 30 && detail.data?.data?.saleOrderNo === origin.order_no, `status=${detail.status}`)
}

async function scenarioDiscountGuard(log, ctx, token) {
  log.section('Scenario: 改单后原折扣不得超过新货款')
  await seedActiveContainer(ctx.pool, {
    product: ctx.product, warehouse: ctx.warehouse, qty: 20, locationId: ctx.location.id,
  })
  const createDiscountedSale = () => ctx.http.post('/api/sale', {
    token,
    json: {
      customerId: Number(ctx.customer.id), customerName: ctx.customer.name,
      warehouseId: Number(ctx.warehouse.id), warehouseName: ctx.warehouse.name,
      discountAmount: 90,
      items: [{
        productId: Number(ctx.product.id), productCode: ctx.product.code,
        productName: ctx.product.name, unit: ctx.product.unit, quantity: 10, unitPrice: 10,
      }],
    },
  })

  const reservedSale = await createDiscountedSale()
  const reservedSaleId = Number(reservedSale.data?.data?.id)
  await ctx.http.post(`/api/sale/${reservedSaleId}/reserve`, { token })
  const reservedAdjust = await requestAdjustment(ctx, token, reservedSaleId, itemsFrom(ctx.product, 1))
  log.assert('占库期减量导致折扣超过新货款时拒绝且返回明确错误码',
    reservedAdjust.status === 400 && reservedAdjust.data?.code === 'SALE_DISCOUNT_EXCEEDS_TOTAL',
    `status=${reservedAdjust.status} code=${reservedAdjust.data?.code}`)
  const [reservedAfter] = await dbQuery(ctx.pool, 'SELECT total_amount, discount_amount FROM sale_orders WHERE id=?', [reservedSaleId])
  log.assert('占库期折扣校验失败后订单金额保持不变',
    Number(reservedAfter.total_amount) === 100 && Number(reservedAfter.discount_amount) === 90,
    JSON.stringify(reservedAfter))

  const pickingSale = await createDiscountedSale()
  const pickingSaleId = Number(pickingSale.data?.data?.id)
  await shipToTask(ctx.http, token, ctx.pool, pickingSaleId)
  const pickingAdjust = await requestAdjustment(ctx, token, pickingSaleId, itemsFrom(ctx.product, 1))
  log.assert('执行期减量导致折扣超过新货款时拒绝且返回明确错误码',
    pickingAdjust.status === 400 && pickingAdjust.data?.code === 'SALE_DISCOUNT_EXCEEDS_TOTAL',
    `status=${pickingAdjust.status} code=${pickingAdjust.data?.code}`)
  const [pickingAfter] = await dbQuery(ctx.pool, 'SELECT total_amount, discount_amount FROM sale_orders WHERE id=?', [pickingSaleId])
  log.assert('执行期折扣校验失败后订单金额保持不变',
    Number(pickingAfter.total_amount) === 100 && Number(pickingAfter.discount_amount) === 90,
    JSON.stringify(pickingAfter))
}

async function scenarioIntegrity(log, ctx, token) {
  log.section('Scenario: 分批改单边界、数量守恒和补占授信')
  await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 100, locationId: ctx.location.id })
  const create = async () => {
    const r = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 10 })
    return Number(r.data.data.id)
  }
  const id = await create()
  await shipToTask(ctx.http, token, ctx.pool, id)
  const key = randomRef('adjust-retry')
  const result = await requestAdjustment(ctx, token, id, itemsFrom(ctx.product, 9), { 'X-Request-Key': key })
  log.assert('完整派发单任务改单成功', result.ok, JSON.stringify(result.data))
  const [row] = await dbQuery(ctx.pool, 'SELECT quantity,reserved_qty,dispatched_qty FROM sale_order_items WHERE order_id=?', [id])
  log.assert('改单后订单数量账保持9/9/9', [row.quantity,row.reserved_qty,row.dispatched_qty].every(v => Number(v) === 9), JSON.stringify(row))
  const replay = await requestAdjustment(ctx, token, id, itemsFrom(ctx.product, 9), { 'X-Request-Key': key })
  log.assert('同键重试返回原回执', replay.ok && JSON.stringify(replay.data.data) === JSON.stringify(result.data.data), JSON.stringify(replay.data))
  const splitId = await create()
  await ctx.http.post(`/api/sale/${splitId}/reserve`, { token })
  const [splitRow] = await dbQuery(ctx.pool, 'SELECT id FROM sale_order_items WHERE order_id=?', [splitId])
  const dispatch = qty => ctx.http.post(`/api/sale/${splitId}/ship`, { token, json: { items: [{ id: Number(splitRow.id), qty }] } })
  await dispatch(4)
  const partial = await requestAdjustment(ctx, token, splitId, itemsFrom(ctx.product, 8))
  log.assert('单任务只派发部分数量时禁止执行期改单', partial.status === 409, JSON.stringify(partial.data))
  await dispatch(6)
  const multi = await requestAdjustment(ctx, token, splitId, itemsFrom(ctx.product, 3))
  log.assert('同仓多任务禁止执行期改单', multi.status === 409, JSON.stringify(multi.data))
  const [sum] = await dbQuery(ctx.pool, 'SELECT SUM(required_qty) AS qty FROM warehouse_task_items WHERE task_id IN (SELECT id FROM warehouse_tasks WHERE sale_order_id=?)', [splitId])
  log.assert('拒绝改单后任务合计仍为10', Number(sum.qty) === 10, JSON.stringify(sum))
  await scenarioTargetTaskApproval(log, ctx, token, splitId, id)

  const creditId = await create()
  const [creditRow] = await dbQuery(ctx.pool, 'SELECT id FROM sale_order_items WHERE order_id=?', [creditId])
  const { getCustomerCreditUsed } = require('../backend/src/utils/creditExposure')
  const used = await getCustomerCreditUsed(ctx.pool, Number(ctx.customer.id))
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=? WHERE id=?', [used + 100, ctx.customer.id])
  try {
    const reserve = qty => ctx.http.post(`/api/sale/${creditId}/reserve`, { token, json: { items: [{ id: Number(creditRow.id), warehouseId: Number(ctx.warehouse.id), warehouseName: ctx.warehouse.name, qty }] } })
    const first = await reserve(4)
    log.assert('额度刚好足够时首次部分占库成功', first.ok, JSON.stringify(first.data))
    const preview = await ctx.http.get(`/api/sale/${creditId}/reserve-preview`, { token })
    log.assert('补占预检不重复计算本单', preview.data?.data?.credit?.willExceed === false, JSON.stringify(preview.data?.data?.credit))
    const second = await reserve(6)
    log.assert('补占不需要额外授信放行', second.ok, JSON.stringify(second.data))
  } finally {
    await ctx.pool.query('UPDATE sale_customers SET credit_limit=NULL WHERE id=?', [ctx.customer.id])
  }
}

async function scenarioTargetTaskApproval(log, ctx, token, saleId, otherSaleId) {
  const [target] = await dbQuery(ctx.pool,
    `SELECT wt.id FROM warehouse_tasks wt JOIN warehouse_task_items wti ON wti.task_id = wt.id
      WHERE wt.sale_order_id = ? AND wti.required_qty = 4`, [saleId])
  const targetTaskId = Number(target.id)
  const base = `/api/sale/${saleId}/adjustment-requests`
  const submit = qty => ctx.http.post(base, {
    token, headers: { 'X-Request-Key': randomRef('task-create') },
    json: {
      customerId: Number(ctx.customer.id), customerName: ctx.customer.name,
      warehouseId: Number(ctx.warehouse.id), warehouseName: ctx.warehouse.name,
      targetTaskId, items: itemsFrom(ctx.product, qty), changeReason: '只调整四件的子任务',
    },
  })
  const report = reqId => ctx.http.post(`/api/warehouse-tasks/adjustment-requests/${reqId}/report-intercept`, {
    token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('task-report') }), json: { interceptable: true },
  })
  const confirm = (reqId, key) => ctx.http.post(`${base}/${reqId}/confirm`, {
    token, headers: { 'X-Request-Key': key }, json: {},
  })
  const unchanged = await submit(4)
  log.assert('分批订单只比较目标任务，4→4 无需申请', unchanged.data?.code === 'SALE_ADJUSTMENT_NO_CHANGES', JSON.stringify(unchanged.data))

  const first = await submit(5)
  const firstId = Number(first.data?.data?.id)
  const diff = first.data?.data?.diffSnapshot
  log.assert('4+6 单独增加第一批，申请显示 4→5，整单 100→110',
    first.ok && diff?.oldTotal === 100 && diff?.newTotal === 110 && diff?.items?.length === 1
    && diff.items[0].oldQty === 4 && diff.items[0].newQty === 5 && diff.items[0].delta === 1,
    JSON.stringify(first.data))
  if (!first.ok) return
  // 还原修复前已经写入的反向差异，确认时必须整笔回滚并允许撤回。
  await ctx.pool.query(
    'UPDATE sale_order_adjustment_requests SET diff_snapshot_json=? WHERE id=? AND sale_order_id=?',
    [JSON.stringify({ ...diff, newTotal: 50, items: [{ ...diff.items[0], oldQty: 10, delta: -5, changeType: 'decrease' }] }), firstId, saleId],
  )
  log.assert('现场只回报截停，不直接变更订单', (await report(firstId)).ok)
  const stale = await confirm(firstId, randomRef('task-stale'))
  const [frozen] = await dbQuery(ctx.pool,
    `SELECT r.status, wt.adjustment_requested_at, so.total_amount FROM sale_order_adjustment_requests r
       JOIN warehouse_tasks wt ON wt.id = r.warehouse_task_id JOIN sale_orders so ON so.id = r.sale_order_id WHERE r.id=?`, [firstId])
  log.assert('旧减量申请不能实际增量，原申请与挂起状态保留',
    stale.status === 409 && stale.data?.code === 'SALE_ADJUSTMENT_SNAPSHOT_CHANGED'
    && Number(frozen.status) === 5 && frozen.adjustment_requested_at && Number(frozen.total_amount) === 100, JSON.stringify(stale.data))
  const cancelKey = randomRef('task-cancel')
  const cancel = id => ctx.http.post(`/api/sale/${id}/adjustment-requests/${firstId}/cancel`, {
    token, headers: { 'X-Request-Key': cancelKey }, json: {},
  })
  log.assert('原单撤回后可重复查询同键回执', (await cancel(saleId)).ok && (await cancel(saleId)).ok)
  log.assert('其他销售单不能使用本次撤回回执', (await cancel(otherSaleId)).status === 404)

  const second = await submit(5)
  const secondId = Number(second.data?.data?.id)
  log.assert('重新申请后可重新核查', second.ok && (await report(secondId)).ok)
  const key = randomRef('task-confirm')
  const result = await confirm(secondId, key)
  const replay = await confirm(secondId, key)
  log.assert('有效申请只生效一次，原确认回执可重放', result.ok && replay.ok && replay.data?.data?.id === secondId, JSON.stringify(result.data))
  const [final] = await dbQuery(ctx.pool,
    `SELECT so.total_amount, soi.quantity, soi.dispatched_qty, soi.reserved_qty, (
        SELECT SUM(wti.required_qty) FROM warehouse_task_items wti JOIN warehouse_tasks wt ON wt.id = wti.task_id
        WHERE wt.sale_order_id = so.id
      ) AS required_qty FROM sale_orders so JOIN sale_order_items soi ON soi.order_id = so.id WHERE so.id=?`, [saleId])
  log.assert('两批改单后的整单金额 110，数量、已派、预占和任务合计均为 11',
    Number(final.total_amount) === 110 && [final.quantity, final.dispatched_qty, final.reserved_qty, final.required_qty].every(qty => Number(qty) === 11),
    JSON.stringify(final))
}

// ── 场景 0：执行期改单必须经 PDA 仓库同意（防绕过 + 挂起 + 拒绝恢复 + 撤回恢复） ──
async function scenarioAdjustmentPdaApprovalWorkflow(log, ctx, token) {
  log.section('Scenario: 执行期改单申请 → PDA 审批同意/拒绝/撤回闭环')
  await seedActiveContainer(ctx.pool, { product: ctx.product, warehouse: ctx.warehouse, qty: 10, locationId: ctx.location.id })
  const saleCreate = await createSaleOrder(ctx.http, token, { customer: ctx.customer, warehouse: ctx.warehouse, product: ctx.product, quantity: 3 })
  const saleId = Number(saleCreate.data?.data?.id)
  const taskId = await shipToTask(ctx.http, token, ctx.pool, saleId)
  const detail = await ctx.http.get(`/api/sale/${saleId}`, { token })
  const order = detail.data.data
  const body = {
    customerId: order.customerId,
    customerName: order.customerName,
    warehouseId: order.warehouseId,
    warehouseName: order.warehouseName,
    remark: order.remark || '',
    changeReason: '客户临时调增 2 件',
    items: itemsFrom(ctx.product, 5),
  }

  // 1. 直接绕过申请调 PUT /sale/:id/adjust 必须返回 409 SALE_ADJUSTMENT_APPROVAL_REQUIRED
  const bypass = await ctx.http.put(`/api/sale/${saleId}/adjust`, { token, json: body })
  log.assert('执行期直调 PUT /sale/:id/adjust 被 409 SALE_ADJUSTMENT_APPROVAL_REQUIRED 拦死',
    bypass.status === 409 && bypass.data?.code === 'SALE_ADJUSTMENT_APPROVAL_REQUIRED',
    `status=${bypass.status} body=${JSON.stringify(bypass.data)}`)

  // 2. 提交改单申请后立即挂起仓库任务，PDA 列表可见对比且 todo-counts.adjustments >= 1
  const submitRes = await ctx.http.post(`/api/sale/${saleId}/adjustment-requests`, {
    token,
    headers: { 'X-Request-Key': randomRef('adr-submit-reject') },
    json: body,
  })
  const reqId1 = Number(submitRes.data?.data?.id)
  log.assert('销售提交改单申请成功并生成 diffSnapshot',
    submitRes.status === 201 && reqId1 > 0 && submitRes.data?.data?.diffSnapshot?.items?.[0]?.delta === 2,
    JSON.stringify(submitRes.data))
  const [wtSuspended] = await dbQuery(ctx.pool, 'SELECT adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('提交申请后立即给仓库任务置 adjustment_requested_at 挂起', Boolean(wtSuspended?.adjustment_requested_at))
  const pendingList = await ctx.http.get('/api/warehouse-tasks/adjustment-requests/pending', { token, headers: ctx.pdaHeaders() })
  log.assert('PDA 待审批改单申请列表可见该申请',
    pendingList.ok && pendingList.data?.data?.some(r => Number(r.id) === reqId1),
    JSON.stringify(pendingList.data))

  // 3. 1A：旧 PDA reject 接口返回 410；PDA 只能回报无法截停（status=6），由 ERP 终止改单（cancel）恢复原任务
  const legacyReject = await ctx.http.post(`/api/warehouse-tasks/adjustment-requests/${reqId1}/reject`, {
    token,
    headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('adr-reject-legacy') }),
    json: { remark: '已打包不便拆箱' },
  })
  log.assert('旧 PDA 直接拒绝接口已废止返回 410 ADJUSTMENT_PDA_DECISION_MOVED',
    legacyReject.status === 410 && legacyReject.data?.code === 'ADJUSTMENT_PDA_DECISION_MOVED',
    `status=${legacyReject.status} body=${JSON.stringify(legacyReject.data)}`)

  const blockedRes = await ctx.http.post(`/api/warehouse-tasks/adjustment-requests/${reqId1}/report-intercept`, {
    token,
    headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('adr-blocked') }),
    json: { interceptable: false, remark: '已打包不便拆箱' },
  })
  log.assert('PDA 回报无法截停成功（status=6，不动订单）', blockedRes.ok && Number(blockedRes.data?.data?.status) === 6, JSON.stringify(blockedRes.data))

  const cancelBlocked = await ctx.http.post(`/api/sale/${saleId}/adjustment-requests/${reqId1}/cancel`, {
    token,
    headers: { 'X-Request-Key': randomRef('adr-cancel-blocked') },
    json: {},
  })
  log.assert('ERP 收到无法截停后终止改单并恢复原任务', cancelBlocked.ok && Number(cancelBlocked.data?.data?.status) === 4, JSON.stringify(cancelBlocked.data))
  const [wtAfterReject] = await dbQuery(ctx.pool, 'SELECT adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('ERP 终止改单后立刻解除任务挂起，订单原数量保持 3 件不变', wtAfterReject?.adjustment_requested_at == null)

  // 4. 再次提交申请后，销售主动撤回同样立刻解除挂起
  const submitRes2 = await ctx.http.post(`/api/sale/${saleId}/adjustment-requests`, {
    token,
    headers: { 'X-Request-Key': randomRef('adr-submit-cancel') },
    json: body,
  })
  const reqId2 = Number(submitRes2.data?.data?.id)
  const cancelReqRes = await ctx.http.post(`/api/sale/${saleId}/adjustment-requests/${reqId2}/cancel`, {
    token,
    headers: { 'X-Request-Key': randomRef('adr-cancel') },
    json: {},
  })
  const [wtAfterCancel] = await dbQuery(ctx.pool, 'SELECT adjustment_requested_at FROM warehouse_tasks WHERE id=?', [taskId])
  log.assert('销售主动撤回改单申请后状态转 4 且解除任务挂起',
    cancelReqRes.ok && Number(cancelReqRes.data?.data?.status) === 4 && wtAfterCancel?.adjustment_requested_at == null,
    JSON.stringify({ cancelReqRes: cancelReqRes.data, wtAfterCancel }))

  // 清理本场景订单（取消未拣订单释放预占）
  await ctx.http.post(`/api/sale/${saleId}/cancel`, { token, json: { changeReason: 'smoke cleanup' } })
}

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  let sortingBinIds = []
  try {
    const adminLogin = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
    const token = adminLogin.token
    log.assert('smoke_admin 登录成功', !!token, `status=${adminLogin.response.status}`)
    await ctx.pool.query(
      `INSERT INTO printer_bindings (warehouse_id, print_type, printer_id, printer_code)
       VALUES (?, 'package_label', ?, ?)
       ON DUPLICATE KEY UPDATE printer_id=VALUES(printer_id), printer_code=VALUES(printer_code)`,
      [Number(ctx.warehouse.id), Number(ctx.printer.id), ctx.printer.code],
    )
    sortingBinIds = await seedSortingBins(ctx.pool, ctx.warehouse.id)

    await scenarioAdjustmentPdaApprovalWorkflow(log, ctx, token)
    await scenarioIncrease(log, ctx, token)
    await scenarioWaveFinishLockOrder(log, ctx, token)
    await scenarioDecreaseImmediate(log, ctx, token)
    await scenarioCrossLayerPartialPicks(log, ctx, token)
    await scenarioLegacySplitReturn(log, ctx, token)
    await scenarioLegacyPendingReservation(log, ctx, token, 4)
    await scenarioLegacyPendingReservation(log, ctx, token, 1)
    await scenarioDecreasePendingConfirm(log, ctx, token)
    await scenarioIncreaseWhileStillPicking(log, ctx, token)
    await scenarioDecreaseWhileStillPicking(log, ctx, token)
    await scenarioPackagingClosure(log, ctx, token)
    await scenarioSaleReturnQualifiedQty(log, ctx, token)
    await scenarioDiscountGuard(log, ctx, token)
    await scenarioIntegrity(log, ctx, token)
    for (const mode of ['另有未派预占', '另有活动任务', '两批均待归还']) {
      await scenarioSharedReservation(log, ctx, token, mode)
    }
    await scenarioDecimalAdjustment(log, ctx, token)
    await scenarioAdjustmentLedger(log, ctx, token, false)
    await scenarioAdjustmentLedger(log, ctx, token, true)
    await scenarioRemovedLine(log, ctx, token, false)
    await scenarioRemovedLine(log, ctx, token, true)
    await scenarioAdjustmentLockOrder(log, ctx, token)
  } catch (error) {
    log.assert('销售改单烟雾测试无未捕获异常', false, error?.stack || error?.message || String(error))
  } finally {
    try {
      await cleanupSortingBins(ctx.pool, sortingBinIds)
    } catch (error) {
      log.assert('本次分拣格夹具已清理', false, error?.message || String(error))
    }
    await ctx.close()
  }
  const summary = log.summary()
  process.exit(summary.failed > 0 ? 1 : 0)
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error?.message || String(error)}\n`)
  process.exit(1)
})
