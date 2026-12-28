#!/usr/bin/env node
'use strict'

/**
 * 销售退货单「中间态取消」守卫 —— 回归测试
 * （2026-09-26 一致性审查 · 任务卡 任务 1 第一期 → 第二期返货出库）
 *
 * 被守卫的行为：销售退货单已有合格品上架入库（包括后来调走或耗尽的箱）时，
 *   不允许直接取消，也不得产生
 *   「库存已增加 + 应收未冲减 + 单据已取消」这一自相矛盾且无法追溯的状态。
 *
 * 处置沿革（第二期返货出库取代了第一期的直接拒绝）：
 *   第一期：取消直接返回 409 SALE_RETURN_HAS_INBOUND_CONTAINERS，把问题挡回去。
 *   第二期：取消受理为「先返货出库」（202）——自动生成返货出库单，把已入库的那批货
 *     按原批次逐个容器出库退回客户，出库完成后退货单自动转为已取消(4)。
 *   会计不变式两期相同：可取消的状态只有 2（已确认），此时应收从未冲减、退货凭证
 *   从未生成（凭证引擎取数条件是 sr.status = 3）——所以返货出库在会计上必须
 *   「什么都不做」：不碰 payment_records、不生成收入/成本。
 *
 * 场景（真实 HTTP 链路 + 调拨服务 + 独立测试库）：
 *   §A 部分明细已上架 → 取消 → 受理为 202：生成返货出库单、退货任务冻结为 REVERSING(7)、
 *      未上架容器作废，且库存/应收/单据状态一律不变
 *   §B 返货出库闭环：拣货扫码 → 待出库(6) → 出库 → 库存实减、应收与凭证零变化、
 *      同商品另一批分毫未动 → 退货单自动取消(4)、退货任务收口为已取消(6)
 *   §C 一条完全未收货的退货单 → 取消 → 必须成功（不能把正常取消一起堵掉）
 *   §D 同商品分次退货，已上架的原箱被其他销售出库完全耗尽，取消须拒绝并保留单据。
 *   §E 无源与历史未冻结净额的退货单，质检和上架须在锁任务前先锁本退货单。
 *
 * 运行：
 *   npm run dev:test-db -- smoke:audit-20260926
 */

const assert = require('node:assert/strict')
const {
  createLogger, prepareSmokeContext, dbQuery, login, randomRef,
  uploadSmokeShipPhoto, verifySmokeTaskPackages,
} = require('./helpers/smokeTestKit')
const {
  createContainer, syncStockFromContainers, SOURCE_TYPE, CONTAINER_STATUS,
} = require('../backend/src/engine/containerEngine')
const { RT_STATUS } = require('../backend/src/modules/return-tasks/return-tasks.service')

const SEED_QTY = 100
const SALE_QTY = 10
const UNIT_PRICE = 15

async function shipAndProveReceiptAtomicity(ctx, { taskId, saleId, returnId, returnTaskId, productId, warehouseId, token, headers }) {
  const appPool = require('../backend/src/config/db').pool
  const originalGet = appPool.getConnection
  const key = randomRef('SHIP-ROLLBACK')
  const path = `/api/warehouse-tasks/${taskId}/ship`
  const request = () => ctx.http.put(path, { token, headers: { ...headers, 'X-Request-Key': key } })

  async function capture(reader) {
    const [[task]] = await reader.query('SELECT status,shipped_at FROM warehouse_tasks WHERE id=?', [taskId])
    const [[sale]] = await reader.query('SELECT status FROM sale_orders WHERE id=?', [saleId])
    const [items] = await reader.query('SELECT shipped_qty,cost_snapshot FROM sale_order_items WHERE order_id=? ORDER BY id', [saleId])
    const [receivable] = await reader.query('SELECT total_amount,paid_amount,balance FROM payment_records WHERE type=2 AND order_id=?', [saleId])
    const [[stock]] = await reader.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId,warehouseId])
    const [containers] = await reader.query('SELECT id,remaining_qty,status,locked_by_task_id FROM inventory_containers WHERE product_id=? AND warehouse_id=? ORDER BY id', [productId,warehouseId])
    const [[{ movements }]] = await reader.query("SELECT COUNT(*) AS movements FROM inventory_logs WHERE ref_type='warehouse_task' AND ref_id=?", [taskId])
    const [receipt] = await reader.query('SELECT status,response_json FROM operation_requests WHERE request_key=? AND action=?',
      [key, `warehouse.ship.${taskId}`])
    const [[returnOrder]] = returnId ? await reader.query('SELECT status FROM sale_returns WHERE id=?', [returnId]) : [[]]
    const [[returnTask]] = returnTaskId ? await reader.query('SELECT status FROM return_tasks WHERE id=?', [returnTaskId]) : [[]]
    return { task, sale, items, receivable, stock, containers, movements, receipt, returnOrder, returnTask }
  }

  const verified = await verifySmokeTaskPackages(ctx.http, ctx.pool, taskId, { token, headers })
  assert.ok(verified.every(r => r.ok), `verify-ship 失败: ${JSON.stringify(verified.map(r => r.data))}`)
  const photo = await uploadSmokeShipPhoto(ctx.http, taskId, { token, headers })
  assert.ok(photo.ok, `ship-photos 上传失败: ${JSON.stringify(photo.data)}`)

  const before = await capture(ctx.pool)
  let beforeFailedReceipt
  appPool.getConnection = async (...args) => {
    const conn = await originalGet.apply(appPool, args)
    const originalQuery = conn.query
    const originalRelease = conn.release
    conn.query = async (sql, params) => {
      if (typeof sql === 'string' && /UPDATE operation_requests/.test(sql)
        && params?.[3] === 'warehouse_task' && params[4] === Number(taskId)) {
        beforeFailedReceipt = await capture(conn)
        throw new Error('合成出库回执写入失败')
      }
      return originalQuery.call(conn, sql, params)
    }
    conn.release = () => {
      conn.query = originalQuery
      conn.release = originalRelease
      return originalRelease.call(conn)
    }
    return conn
  }
  let failed
  try { failed = await request() } finally { appPool.getConnection = originalGet }

  assert.equal(failed.status, 500)
  assert.equal(beforeFailedReceipt?.task.status, 7, '故障发生在库存和任务状态已经写入后')
  assert.ok(Number(beforeFailedReceipt.movements) > Number(before.movements))
  assert.notDeepEqual(beforeFailedReceipt.containers, before.containers)
  assert.notDeepEqual(beforeFailedReceipt.stock, before.stock)
  if (returnId) {
    assert.equal(beforeFailedReceipt.returnOrder.status, 4)
    assert.equal(beforeFailedReceipt.returnTask.status, RT_STATUS.CANCELLED)
    assert.deepEqual(beforeFailedReceipt.receivable, before.receivable)
  } else {
    assert.equal(beforeFailedReceipt.sale.status, 4)
    assert.notDeepEqual(beforeFailedReceipt.items, before.items)
    assert.notDeepEqual(beforeFailedReceipt.receivable, before.receivable)
  }
  assert.deepEqual(await capture(ctx.pool), before, '回执失败必须回滚库存、出库单、单据和账款')

  const success = await request()
  assert.equal(success.status, 200, JSON.stringify(success.data))
  const committed = await capture(ctx.pool)
  assert.equal(committed.receipt.length, 1)
  const replay = await request()
  assert.equal(replay.status, 200, JSON.stringify(replay.data))
  assert.deepEqual(replay.data.data, success.data.data, '同键重放返回原始出库回执')
  assert.deepEqual(await capture(ctx.pool), committed, '重放不得重复扣库存或改变业务事实')
  return success
}

const money = v => `¥${Number(v ?? 0).toFixed(2)}`

async function seedActiveContainer(pool, { product, warehouse, qty, locationId = null }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const { containerId, barcode } = await createContainer(conn, {
      productId: Number(product.id),
      warehouseId: Number(warehouse.id),
      initialQty: Number(qty),
      unit: product.unit,
      sourceType: SOURCE_TYPE.TRANSFER,
      sourceRefId: Math.floor(Date.now() / 1000) + Math.floor(Math.random() * 100000),
      sourceRefType: 'test_seed',
      sourceRefNo: randomRef('SEED'),
      remark: 'sale-return-cancel-guard seed',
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

const stockQty = async (pool, productId, warehouseId) => {
  const [rows] = await pool.query(
    'SELECT quantity, reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?',
    [productId, warehouseId],
  )
  return rows[0] || { quantity: 0, reserved: 0 }
}

const receivableOf = async (pool, saleOrderId) => {
  const [rows] = await pool.query(
    'SELECT id, total_amount, paid_amount, confirm_status, status FROM payment_records WHERE type=2 AND order_id=?',
    [saleOrderId],
  )
  return rows[0] || null
}

const saleReturnStatus = async (pool, id) => {
  const [rows] = await pool.query('SELECT status FROM sale_returns WHERE id=?', [id])
  return rows[0] ? Number(rows[0].status) : null
}

/** 取出挂在该退货任务下的全部容器；并单独给出"仍指向本单的 ACTIVE 容器" */
const containersOfReturnTask = async (pool, taskId) => {
  const [rows] = await pool.query(
    `SELECT id, barcode, status, remaining_qty FROM inventory_containers
      WHERE source_ref_type='sale_return' AND source_ref_id=? AND deleted_at IS NULL ORDER BY id`,
    [taskId],
  )
  return rows.map(r => ({
    id: Number(r.id), barcode: r.barcode, status: Number(r.status), qty: Number(r.remaining_qty),
  }))
}

const activeOnReturn = list => list.filter(c => c.status === CONTAINER_STATUS.ACTIVE)

/** 该销售退货单当前的返货出库任务（第二期：取消退货单时自动生成） */
const reverseTaskOf = async (pool, srId) => {
  const [rows] = await pool.query(
    `SELECT id, task_no, task_type, status FROM warehouse_tasks
      WHERE task_type='sale_return_out' AND return_id=? AND deleted_at IS NULL
      ORDER BY id DESC LIMIT 1`, [srId])
  return rows[0]
    ? { id: Number(rows[0].id), task_no: rows[0].task_no, task_type: rows[0].task_type, status: Number(rows[0].status) }
    : null
}

const returnTaskStatus = async (pool, taskId) => {
  const [rows] = await pool.query('SELECT status FROM return_tasks WHERE id=?', [taskId])
  return rows[0] ? Number(rows[0].status) : null
}

const taskItemOf = async (pool, taskId) => {
  const [rows] = await pool.query(
    'SELECT id, product_id, required_qty FROM warehouse_task_items WHERE task_id=? ORDER BY id LIMIT 1', [taskId])
  return rows[0]
    ? { id: Number(rows[0].id), productId: Number(rows[0].product_id), requiredQty: Number(rows[0].required_qty) }
    : null
}

/** 当前被某任务锁定的容器（返货出库前 = 建单时预锁的原批次；出库后应为空） */
const containersOfTask = async (pool, taskId) => {
  const [rows] = await pool.query(
    `SELECT id, barcode, status, remaining_qty FROM inventory_containers
      WHERE locked_by_task_id=? AND deleted_at IS NULL ORDER BY id`, [taskId])
  return rows.map(r => ({
    id: Number(r.id), barcode: r.barcode, status: Number(r.status), qty: Number(r.remaining_qty),
  }))
}

const lockedCount = async (pool, taskId) => {
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS c FROM inventory_containers WHERE locked_by_task_id=? AND deleted_at IS NULL', [taskId])
  return Number(rows[0].c)
}

const containerOf = async (pool, id) => {
  const [rows] = await pool.query(
    'SELECT id, status, remaining_qty, locked_by_task_id FROM inventory_containers WHERE id=?', [id])
  return rows[0]
    ? { id: Number(rows[0].id), status: Number(rows[0].status), remaining_qty: Number(rows[0].remaining_qty), locked_by_task_id: rows[0].locked_by_task_id }
    : null
}

/** 全库凭证条数：返货出库在任何情况下都不该新增凭证（可取消状态 2 从未生成退货凭证） */
const voucherCount = async (pool) => {
  const [rows] = await pool.query('SELECT COUNT(*) AS c FROM acct_vouchers')
  return Number(rows[0].c)
}

const pendingPutawayQty = async (pool, taskId) => {
  const [rows] = await pool.query(
    'SELECT COALESCE(SUM(checked_qty - rejected_qty - putaway_qty), 0) AS remaining FROM return_task_items WHERE task_id=?',
    [taskId],
  )
  return Number(rows[0].remaining)
}

/** 建销售单 → 占库 → 拣货 → 复核 → 装箱 → 出库（走完整 PDA 链路，返回已出库的销售单） */
async function shipSale(ctx, token, { product, seed, qty }) {
  const { pool, http, warehouse, customer, pdaHeaders } = ctx
  const H = pdaHeaders()

  const saleResp = await http.post('/api/sale', {
    token,
    json: {
      customerId: Number(customer.id), customerName: customer.name,
      warehouseId: Number(warehouse.id), warehouseName: warehouse.name,
      remark: randomRef('guard-sale'),
      items: [{
        productId: Number(product.id), productCode: product.code, productName: product.name,
        unit: product.unit, quantity: qty, unitPrice: UNIT_PRICE,
      }],
    },
  })
  if (!saleResp.ok) throw new Error(`建销售单失败: ${JSON.stringify(saleResp.data)}`)
  const saleId = Number(saleResp.data.data.id)

  await http.post(`/api/sale/${saleId}/reserve`, { token })
  const shipDispatch = await http.post(`/api/sale/${saleId}/ship`, { token })
  if (!shipDispatch.ok) throw new Error(`发起出库失败: ${JSON.stringify(shipDispatch.data)}`)

  const [saleRow] = await dbQuery(pool, 'SELECT task_id, order_no FROM sale_orders WHERE id=?', [saleId])
  const taskId = Number(saleRow.task_id)
  const [itemRow] = await dbQuery(pool, 'SELECT id FROM warehouse_task_items WHERE task_id=? ORDER BY id LIMIT 1', [taskId])

  const pick = await http.post('/api/scan-logs', {
    token, headers: H,
    json: {
      taskId, itemId: Number(itemRow.id), containerId: seed.containerId, barcode: seed.barcode,
      productId: Number(product.id), qty, scanMode: '整件',
    },
  })
  if (!pick.ok) throw new Error(`拣货扫码失败: ${JSON.stringify(pick.data)}`)

  const ready = await http.put(`/api/warehouse-tasks/${taskId}/ready`, { token, headers: H })
  if (!ready.ok) throw new Error(`ready 失败: ${JSON.stringify(ready.data)}`)

  const [taskInfo] = await dbQuery(pool, 'SELECT warehouse_id, sorting_bin_id FROM warehouse_tasks WHERE id=?', [taskId])
  if (!taskInfo.sorting_bin_id) {
    await pool.query('INSERT INTO sorting_bins (code, warehouse_id) VALUES (?,?)',
      [randomRef('GUARD-BIN').slice(0, 40), taskInfo.warehouse_id])
    const assigned = await http.post(`/api/warehouse-tasks/${taskId}/assign-sorting-bin`, {
      token, headers: { 'X-Request-Key': randomRef('guard-assign') }, json: {},
    })
    if (!assigned.ok) throw new Error(`assign-sorting-bin 失败: ${JSON.stringify(assigned.data)}`)
  }

  const sortDone = await http.put(`/api/warehouse-tasks/${taskId}/sort-done`, { token, headers: H, json: {} })
  if (!sortDone.ok) throw new Error(`sort-done 失败: ${JSON.stringify(sortDone.data)}`)

  const checkScan = await http.post('/api/scan-logs/check', { token, headers: H, json: { taskId, barcode: seed.barcode } })
  if (!checkScan.ok) throw new Error(`复核扫码失败: ${JSON.stringify(checkScan.data)}`)

  const pkg = await http.post('/api/packages', { token, headers: H, json: { warehouseTaskId: taskId } })
  const pkgId = Number(pkg.data?.data?.id)
  if (!pkgId) throw new Error(`创建装箱失败: ${JSON.stringify(pkg.data)}`)
  await http.post(`/api/packages/${pkgId}/add-item`, { token, headers: H, json: { productCode: product.code, qty } })
  await http.put(`/api/packages/${pkgId}/finish`, { token, headers: H })
  // 测试环境无真实打印客户端回执，直接置箱贴打印任务完成，跨过打印闭合
  await pool.query("UPDATE print_jobs SET status=2 WHERE ref_type='package' AND ref_id=?", [pkgId])

  const packDone = await http.put(`/api/warehouse-tasks/${taskId}/pack-done`, { token, headers: H })
  if (!packDone.ok) throw new Error(`pack-done 失败: ${JSON.stringify(packDone.data)}`)

  const shipDone = await shipAndProveReceiptAtomicity(ctx, {
    taskId, saleId, productId: product.id, warehouseId: warehouse.id, token, headers: H,
  })
  if (!shipDone.ok) throw new Error(`出库失败: ${JSON.stringify(shipDone.data)}`)

  const [taskAfter] = await dbQuery(pool, 'SELECT status FROM warehouse_tasks WHERE id=?', [taskId])
  if (Number(taskAfter.status) !== 7) throw new Error(`销售出库未到 status=7（实际 ${taskAfter.status}），前置条件不成立`)
  const recv = await receivableOf(pool, saleId)
  if (!recv) throw new Error('出库后未生成应收，前置条件不成立')

  return { saleId, taskId, orderNo: saleRow.order_no, receivable: recv }
}

/** 建销售退货单并确认，返回 { srId, srTaskId } */
async function createReturnOrder(ctx, token, { product, saleId, saleOrderNo, qty }) {
  const { pool, http, warehouse, customer } = ctx
  const [soi] = saleId ? await dbQuery(pool, 'SELECT id, unit_price FROM sale_order_items WHERE order_id=? LIMIT 1', [saleId]) : []
  const srCreate = await http.post('/api/returns/sale', {
    token,
    json: {
      customerId: Number(customer.id), customerName: customer.name,
      warehouseId: Number(warehouse.id), warehouseName: warehouse.name,
      saleOrderId: saleId, saleOrderNo,
      remark: randomRef('guard-sr'),
      items: [{
        sourceItemId: saleId ? Number(soi.id) : undefined, productId: Number(product.id), productCode: product.code,
        productName: product.name, unit: product.unit, quantity: qty, unitPrice: saleId ? Number(soi.unit_price) : UNIT_PRICE,
      }],
    },
  })
  if (!srCreate.ok) throw new Error(`建销售退货单失败: ${JSON.stringify(srCreate.data)}`)
  const srId = Number(srCreate.data.data.id)
  const confirm = await http.post(`/api/returns/sale/${srId}/confirm`, { token })
  if (!confirm.ok) throw new Error(`确认退货单失败: ${JSON.stringify(confirm.data)}`)

  const [srTask] = await dbQuery(pool,
    "SELECT id FROM return_tasks WHERE return_id=? AND return_type='sale' ORDER BY id DESC LIMIT 1", [srId])
  if (!srTask) throw new Error('退货单确认后未生成退货任务')
  return { srId, srTaskId: Number(srTask.id) }
}

/** 收货（分 2 包）→ 质检全合格，返回待上架容器列表 */
async function receiveAndCheck(ctx, token, { product, srTaskId, qty }) {
  const { http, pdaHeaders } = ctx
  const H = pdaHeaders()
  const half = Math.floor(qty / 2)

  const recvResp = await http.post(`/api/return-tasks/${srTaskId}/receive`, {
    token, headers: H,
    json: { productId: Number(product.id), packages: [{ qty: half }, { qty: qty - half }] },
  })
  if (!recvResp.ok) throw new Error(`退货收货失败: ${JSON.stringify(recvResp.data)}`)

  const checkResp = await http.post(`/api/return-tasks/${srTaskId}/check`, {
    token, headers: H,
    json: { productId: Number(product.id), passedPackages: [{ qty: half }, { qty: qty - half }] },
  })
  if (!checkResp.ok) throw new Error(`退货质检失败: ${JSON.stringify(checkResp.data)}`)

  const containers = (checkResp.data?.data?.containers || [])
    .filter(c => Number(c.status) === CONTAINER_STATUS.PENDING_PUTAWAY)
    .map(c => ({ containerId: Number(c.containerId), qty: Number(c.qty) }))
  if (containers.length < 2) {
    throw new Error(`期望至少 2 个待上架容器才能构造"部分上架"，实际 ${containers.length}`)
  }
  return containers
}

async function assertCancellationBlocked(ctx, token, ret, saleId) {
  const { pool, http } = ctx
  const snapshot = async () => ({
    sr: await saleReturnStatus(pool, ret.srId),
    task: await returnTaskStatus(pool, ret.srTaskId),
    reverse: await reverseTaskOf(pool, ret.srId),
    ar: await receivableOf(pool, saleId),
    boxes: await dbQuery(pool, `SELECT id, warehouse_id, status, remaining_qty, transfer_order_id, locked_by_task_id
      FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? ORDER BY id`, [ret.srTaskId]),
    items: await dbQuery(pool, 'SELECT id, putaway_qty FROM return_task_items WHERE task_id=? ORDER BY id', [ret.srTaskId]),
    events: await dbQuery(pool, "SELECT id FROM return_order_events WHERE return_id=? AND return_type='sale' ORDER BY id", [ret.srId]),
  })
  const before = await snapshot()
  assert.deepEqual([before.sr, before.task, before.reverse], [2, RT_STATUS.PENDING_PUTAWAY, null])
  assert.ok(before.items.some(i => Number(i.putaway_qty) > 0))
  const cancel = await http.post(`/api/returns/sale/${ret.srId}/cancel`, { token })
  assert.equal(cancel.status, 409, '已上架箱不在原仓，禁止直接取消或创建无法履行的返货任务')
  assert.equal(cancel.data.code, 'SALE_RETURN_REVERSE_STOCK_CHANGED')
  assert.deepEqual(await snapshot(), before, '拒绝取消须回滚退货单、实物、任务、事件和账款')
}

async function checkReturnTransferIsolation(ctx, token, cleanup, { ret, saleId, product, box }) {
  const { pool, http, warehouse, location, warehouseUser } = ctx
  const transfer = require('../backend/src/modules/transfer/transfer.service')
  const name = randomRef('SR-WH')
  const [other] = await pool.query('INSERT INTO inventory_warehouses (code, name) VALUES (?,?)', [name, name])
  cleanup.otherWarehouse = other.insertId
  const [loc] = await pool.query('INSERT INTO warehouse_locations (warehouse_id, code, name) VALUES (?,?,?)',
    [other.insertId, randomRef('SR-LOC'), name])
  cleanup.otherLocation = loc.insertId
  const home = { id: Number(warehouse.id), name: warehouse.name, location: Number(location.id) }
  const away = { id: other.insertId, name, location: loc.insertId }
  const operator = { userId: warehouseUser.id, realName: '合成仓员' }
  const scopeWarehouseIds = [home.id, away.id]
  const containerBarcode = box.barcode
  const initial = await stockQty(pool, product.id, home.id)
  for (const [from, to] of [[home, away], [away, home]]) {
    // 通过真实调拨服务构造在途和异仓状态。被测退货接口全部走 HTTP。
    const { id } = await transfer.create({
      fromWarehouseId: from.id, fromWarehouseName: from.name, toWarehouseId: to.id, toWarehouseName: to.name,
      operator, scopeWarehouseIds, requestKey: randomRef('SR-CREATE'),
      items: [{ productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, quantity: box.qty }],
    })
    cleanup.transferIds.push(id)
    await transfer.confirm(id, operator, scopeWarehouseIds)
    await transfer.scanOut(id, { containerBarcode }, operator, randomRef('SR-OUT'), [from.id], from.id)
    await assertCancellationBlocked(ctx, token, ret, saleId)
    const base = `/api/return-tasks/${ret.srTaskId}`
    const auth = { token, headers: ctx.pdaHeaders() }
    const detail = await http.get(base, auth)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.data.pendingPutawayContainers.length, 1)
    assert.ok(!detail.data.data.pendingPutawayContainers.some(c => c.id === box.id))
    if (to === home) {
      const lookup = await http.get(`${base}/putaway-container?barcode=${encodeURIComponent(containerBarcode)}`, auth)
      assert.equal(lookup.status, 409, '调回原仓的在途箱不能被误扫为第二次退货上架')
      const retry = await http.post(`${base}/putaway`, {
        token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('SR-WRONG') }),
        json: { containerId: box.id, locationId: home.location },
      })
      assert.equal(retry.status, 409)
      assert.equal(await saleReturnStatus(pool, ret.srId), 2)
      assert.equal(await pendingPutawayQty(pool, ret.srTaskId), SALE_QTY - box.qty)
    }
    const received = await transfer.scanIn(id, { containerBarcode, locationId: to.location }, operator,
      randomRef('SR-IN'), [to.id], to.id)
    assert.equal(received.completed, true)
    if (to === away) await assertCancellationBlocked(ctx, token, ret, saleId)
  }
  assert.deepEqual(await stockQty(pool, product.id, home.id), initial)
  assert.equal(Number((await stockQty(pool, product.id, away.id)).quantity), 0)
}

async function checkCompletionLockOrder(ctx, token, cleanup, product, neighborId) {
  const { pool, warehouse, location, customer, warehouseUser, http } = ctx
  const rt = require('../backend/src/modules/return-tasks/return-tasks.service')
  const args = { productId: product.id, pdaWarehouseId: warehouse.id, scopeWarehouseIds: [warehouse.id], userId: warehouseUser.id }
  const missing = []
  for (const legacy of [false, true]) {
    const qty = legacy ? 2 : 1
    const { srId, srTaskId } = await createReturnOrder(ctx, token, { product, qty })
    cleanup.srIds.push(srId)
    cleanup.srTaskIds.push(srTaskId)
    if (legacy) {
      // 合成一张没有折扣、也没有冻结净额记录的旧销售单。仅连接本用例新建的退货单。
      const no = randomRef('LEGACY')
      const [sale] = await pool.query(
        `INSERT INTO sale_orders (order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,operator_id,operator_name)
         VALUES (?,?,?,?,?,4,?,'合成仓员')`, [no, customer.id, customer.name, warehouse.id, warehouse.name, warehouseUser.id])
      cleanup.saleIds.push(sale.insertId)
      await pool.query('UPDATE sale_returns SET sale_order_id=?,sale_order_no=? WHERE id=?', [sale.insertId, no, srId])
    }
    const submit = (action, body) => http.post(`/api/return-tasks/${srTaskId}/${action}`, {
      token, headers: ctx.pdaHeaders({ 'X-Request-Key': randomRef('guard-lock') }), json: { productId: product.id, ...body },
    })
    assert.equal((await submit('receive', { qty })).status, 200)
    for (const stage of ['check', 'putaway']) {
      const checked = stage === 'putaway' ? await submit('check', { passedPackages: Array.from({ length: qty }, () => ({ qty: 1 })) }) : null
      if (checked) assert.equal(checked.status, 200)
      const worker = await pool.getConnection()
      let inspected = false
      try {
        await worker.beginTransaction()
        const tx = { query: async (sql, params) => {
          const result = await worker.query(sql, params)
          if (!/FROM return_tasks WHERE id\s*=.*FOR UPDATE/i.test(sql)) return result
          inspected = true
          // ERP 取消先锁原单。PDA 此时已拿到任务锁，若 ERP 还能抢到原单，两者就能互等。
          const erp = await pool.getConnection()
          try {
            await erp.beginTransaction()
            const lock = id => erp.query('SELECT id FROM sale_returns WHERE id=? FOR UPDATE NOWAIT', [id])
            assert.equal((await lock(neighborId))[0].length, 1, '不能连带锁住相邻退货单')
            try {
              assert.equal((await lock(srId))[0].length, 1)
              missing.push(`${legacy ? '无冻结依据旧单' : '无源单'}-${stage}`)
            } catch (e) {
              if (e.errno !== 3572) throw e // ER_LOCK_NOWAIT
            }
          } finally {
            await erp.rollback()
            erp.release()
          }
          return result
        } }
        if (checked) {
          await rt.putaway(tx, srTaskId, { ...args, containerId: checked.data.data.containers[0].containerId, locationId: location.id })
        } else {
          await rt.check(tx, srTaskId, { ...args, passedQty: 0, rejectedQty: qty })
        }
        assert.equal(inspected, true)
      } finally {
        await worker.rollback()
        worker.release()
      }
    }
    neighborId = srId
  }
  assert.deepEqual(missing, [], '锁任务时必须已持有对应销售退货单锁')
}

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  const { pool, http, warehouse, location, printer } = ctx
  const cleanup = { productIds: [], saleIds: [], srIds: [], srTaskIds: [], taskIds: [], printerBindings: [], transferIds: [] }
  let step = 'init'

  try {
    // 夹具自备（2026-09-27 复核）：不依赖任何库的历史残留行。
    // 出库链路 PUT /api/packages/:id/finish 要按「仓库 + package_label」找打印绑定，
    // 找不到就直接 409 PRINT_BINDING_MISSING，随后 pack-done / ship 全线连锁失败。
    // 共享库恰好有早期手工建的三条绑定，独立库一条都没有——所以本套件自带，
    // 收尾只删自己新建的那几条（按本轮 INSERT 的 id 精确删）。
    step = 'fixture:printer-bindings'
    for (const printType of ['package_label', 'container_label', 'rack_label']) {
      const [has] = await pool.query(
        'SELECT id FROM printer_bindings WHERE warehouse_id = ? AND print_type = ?',
        [warehouse.id, printType])
      if (has.length > 0) continue
      const [ins] = await pool.query(
        'INSERT INTO printer_bindings (warehouse_id, print_type, printer_id, printer_code) VALUES (?,?,?,?)',
        [warehouse.id, printType, printer.id, printer.code])
      cleanup.printerBindings.push(ins.insertId)
    }

    const adminLogin = await login(http, 'smoke_admin', 'SmokeAdmin123!')
    const token = adminLogin.token
    if (!token) throw new Error('smoke_admin 登录失败')

    // ── 播种：独立商品 + 独立库存 ──────────────────────────────
    step = 'seed'
    const code = `GUARD-SR-${randomRef('P')}`
    const [pr] = await pool.query(
      "INSERT INTO product_items (code, name, unit, sale_price_a) VALUES (?, '退货取消守卫测试商品', '个', 15)",
      [code],
    )
    const product = { id: pr.insertId, code, name: '退货取消守卫测试商品', unit: '个' }
    cleanup.productIds.push(product.id)
    const seedA = await seedActiveContainer(pool, { product, warehouse, qty: SALE_QTY, locationId: location.id })
    const seedC = await seedActiveContainer(pool, { product, warehouse, qty: 1, locationId: location.id })
    await seedActiveContainer(pool, { product, warehouse, qty: SEED_QTY - SALE_QTY - 1, locationId: location.id })

    // ══════════════════════════════════════════════════════════
    // §A 已上架箱调走或在途时拒绝取消，回到原仓后可以按原样返货
    // ══════════════════════════════════════════════════════════
    log.section('§A 部分上架后调拨往返，核实在途保护与原仓返货')
    step = 'A:ship'
    const saleA = await shipSale(ctx, token, { product, seed: seedA, qty: SALE_QTY })
    cleanup.saleIds.push(saleA.saleId)
    cleanup.taskIds.push(saleA.taskId)

    step = 'A:return-create'
    const retA = await createReturnOrder(ctx, token, {
      product, saleId: saleA.saleId, saleOrderNo: saleA.orderNo, qty: SALE_QTY,
    })
    cleanup.srIds.push(retA.srId)
    cleanup.srTaskIds.push(retA.srTaskId)

    step = 'A:receive-check'
    const boxesA = await receiveAndCheck(ctx, token, { product, srTaskId: retA.srTaskId, qty: SALE_QTY })

    step = 'A:putaway-first-box'
    const putawayA = await http.post(`/api/return-tasks/${retA.srTaskId}/putaway`, {
      token, headers: ctx.pdaHeaders(),
      json: { containerId: boxesA[0].containerId, locationId: Number(location.id) },
    })
    if (!putawayA.ok) throw new Error(`退货上架失败: ${JSON.stringify(putawayA.data)}`)

    // 中间态快照
    const midStatus = await saleReturnStatus(pool, retA.srId)
    const midPending = await pendingPutawayQty(pool, retA.srTaskId)
    const midStock = Number((await stockQty(pool, product.id, warehouse.id)).quantity)
    const midRecv = Number((await receivableOf(pool, saleA.saleId)).total_amount)
    const midContainers = await containersOfReturnTask(pool, retA.srTaskId)
    console.log(`\n[中间态] 退货单=${midStatus}(2=已确认) 待上架=${midPending} 库存=${midStock} 应收=${money(midRecv)}`)
    console.log(`[中间态] 容器=${JSON.stringify(midContainers)}`)
    log.assert('前置成立：退货单停在已确认(2)', midStatus === 2, `实际=${midStatus}`)
    log.assert('前置成立：仍有待上架量（部分上架）', midPending > 0, `待上架=${midPending}`)
    log.assert('前置成立：已上架容器为 ACTIVE 并计入库存',
      activeOnReturn(midContainers).length > 0 && midStock > SEED_QTY - SALE_QTY,
      `ACTIVE=${activeOnReturn(midContainers).length} 库存=${midStock}`)

    step = 'A:transfer-before-cancel'
    await checkReturnTransferIsolation(ctx, token, cleanup, {
      ret: retA, saleId: saleA.saleId, product, box: activeOnReturn(midContainers)[0],
    })
    step = 'A:cancel'
    const cancelA = await http.post(`/api/returns/sale/${retA.srId}/cancel`, { token })
    console.log(`\n[取消请求] HTTP ${cancelA.status} ${JSON.stringify(cancelA.data).slice(0, 240)}`)
    // 第二期（返货出库）取代了第一期的「直接拒绝」：取消不再被挡回，而是受理为
    // 「先返货出库」——202 表示请求已受理但单据尚未终结，返货出库完成后退货单自动取消。
    log.assert('★ 取消被受理为「需先返货出库」（202）', cancelA.status === 202,
      `实际 HTTP ${cancelA.status}`)
    const reverseA = cancelA.data?.data || {}
    log.assert('★ 返回 pendingReverse 与返货出库单号',
      reverseA.pendingReverse === true && !!reverseA.taskNo,
      JSON.stringify(cancelA.data).slice(0, 240))
    const repeatCancel = await http.post(`/api/returns/sale/${retA.srId}/cancel`, { token })
    assert.equal(repeatCancel.status, 202)
    assert.equal(repeatCancel.data.data.alreadyRequested, true)
    assert.equal(repeatCancel.data.data.taskId, reverseA.taskId)

    const afterStatusA = await saleReturnStatus(pool, retA.srId)
    const afterStockA = Number((await stockQty(pool, product.id, warehouse.id)).quantity)
    const afterRecvA = Number((await receivableOf(pool, saleA.saleId)).total_amount)
    const afterContainersA = await containersOfReturnTask(pool, retA.srTaskId)
    console.log(`[取消后] 退货单=${afterStatusA} 库存=${afterStockA} 应收=${money(afterRecvA)}`)

    log.assert('★ 退货单未被直接取消（仍为 2，等返货出库收口）', afterStatusA === 2, `实际=${afterStatusA}`)
    log.assert('★ 库存未被改动', afterStockA === midStock, `中间态=${midStock} 取消后=${afterStockA}`)
    log.assert('★ 应收未被改动', afterRecvA === midRecv, `中间态=${money(midRecv)} 取消后=${money(afterRecvA)}`)
    log.assert('★ 已入库容器仍是 ACTIVE 且挂在未取消的退货单上（追溯链未断裂）',
      activeOnReturn(afterContainersA).length === activeOnReturn(midContainers).length && afterStatusA !== 4,
      JSON.stringify(afterContainersA))

    step = 'A:reverse-task'
    const revTask = await reverseTaskOf(pool, retA.srId)
    if (revTask) cleanup.taskIds.push(revTask.id)
    log.assert('★ 已生成返货出库任务（task_type=sale_return_out）',
      !!revTask && revTask.task_type === 'sale_return_out',
      JSON.stringify(revTask))
    log.assert('★ 返货任务号与响应一致', !!revTask && revTask.task_no === reverseA.taskNo,
      `响应=${reverseA.taskNo} 库内=${revTask?.task_no}`)
    log.assert('★ 返货任务以「拣货中(2)」创建（走拣货→出库，无分拣/复核/打包）',
      !!revTask && Number(revTask.status) === 2, `实际=${revTask?.status}`)

    const rtpA = await returnTaskStatus(pool, retA.srTaskId)
    log.assert('★ 退货任务被冻结为反向处理中(7)（不能再上架，防重复入账）',
      rtpA === RT_STATUS.REVERSING, `实际=${rtpA}`)

    const pendingBeforeCancelIds = midContainers
      .filter(c => c.status === CONTAINER_STATUS.PENDING_PUTAWAY)
      .map(c => c.id)
    const voidedA = afterContainersA.filter(c => c.status === CONTAINER_STATUS.VOID)
    const voidedIdSet = new Set(voidedA.map(c => c.id))
    log.assert('★ 未上架的待上架容器被作废为 VOID(3)（不会再被上架）',
      pendingBeforeCancelIds.length > 0 && pendingBeforeCancelIds.every(id => voidedIdSet.has(id)),
      `作废=${JSON.stringify(voidedA)} 中间态=${JSON.stringify(midContainers)}`)

    // ══════════════════════════════════════════════════════════
    // §B 返货出库闭环：拣货 → 待出库 → 出库 → 退货单自动取消
    //    （原 §B 假设「取消后还能继续 putaway」，与第二期返货流程冲突——
    //      取消已把退货任务置 REVERSING(7)，该状态没有回 4 的边，上架必然被拒。
    //      这里改为按真实新流程断言完整闭环。）
    // ══════════════════════════════════════════════════════════
    log.section('§B 返货出库闭环：拣货 → 出库 → 退货单自动取消')
    step = 'B:cancel-forbidden'
    if (!revTask) throw new Error('§B 前置不成立：未找到返货出库任务')
    const cancelRev = await http.put(`/api/warehouse-tasks/${revTask.id}/cancel`, { token })
    log.assert('★ 返货出库单不能单独取消（须随退货单流程走完）',
      cancelRev.status === 409 &&
      String(cancelRev.data?.code || cancelRev.data?.error?.code || '') === 'SALE_RETURN_REVERSE_CANCEL_FORBIDDEN',
      `HTTP ${cancelRev.status} ${JSON.stringify(cancelRev.data).slice(0, 200)}`)

    // 同商品「另一批」容器（不是这张退货单退回来的）：扫它必须被拒，且出库后它分毫不动
    step = 'B:seed-foreign-batch'
    const foreign = await seedActiveContainer(pool, {
      product, warehouse, qty: 50, locationId: location.id,
    })

    step = 'B:pick'
    const revItem = await taskItemOf(pool, revTask.id)
    if (!revItem) throw new Error('§B 前置不成立：返货任务无明细')
    const revContainers = (await containersOfTask(pool, revTask.id)).filter(c => c.status === CONTAINER_STATUS.ACTIVE)
    log.assert('★ 建单时已把原批次容器预锁给返货任务（出库只能扣这批）',
      revContainers.length === activeOnReturn(midContainers).length && revContainers.length > 0,
      `预锁=${JSON.stringify(revContainers)}`)

    await stockQty(pool, product.id, warehouse.id)
    const foreignScan = await http.post('/api/scan-logs', {
      token, headers: ctx.pdaHeaders(),
      json: {
        taskId: revTask.id, itemId: Number(revItem.id), containerId: foreign.containerId,
        barcode: foreign.barcode, productId: Number(product.id), qty: 5, scanMode: '整件',
      },
    })
    log.assert('★ 扫同商品另一批条码被拒（409，只能退原退货单那批）',
      foreignScan.status === 409 &&
      String(foreignScan.data?.code || foreignScan.data?.error?.code || '') === 'SALE_RETURN_REVERSE_CONTAINER_NOT_OWNED',
      `HTTP ${foreignScan.status} ${JSON.stringify(foreignScan.data).slice(0, 200)}`)

    let pickedTotal = 0
    for (const c of revContainers) {
      const pickOne = await http.post('/api/scan-logs', {
        token, headers: ctx.pdaHeaders(),
        json: {
          taskId: revTask.id, itemId: Number(revItem.id), containerId: c.id,
          barcode: c.barcode, productId: Number(product.id), qty: c.qty, scanMode: '整件',
        },
      })
      if (!pickOne.ok) throw new Error(`返货拣货扫码失败(${c.barcode}): ${JSON.stringify(pickOne.data)}`)
      pickedTotal += c.qty
    }
    log.assert('★ 预锁容器逐个扫码拣货成功（合计 = 预返数量）',
      pickedTotal === revContainers.reduce((s, c) => s + c.qty, 0) && pickedTotal > 0,
      `已拣=${pickedTotal}`)

    step = 'B:ready'
    const readyRev = await http.put(`/api/warehouse-tasks/${revTask.id}/ready`, {
      token, headers: ctx.pdaHeaders(),
    })
    log.assert('★ 返货任务拣货完成直接推进到待出库(6)（跳过分拣/复核/打包）',
      readyRev.ok && Number(readyRev.data?.data?.status) === 6,
      `HTTP ${readyRev.status} ${JSON.stringify(readyRev.data).slice(0, 200)}`)

    step = 'B:verify-return-boxes'
    for (const c of revContainers) {
      const vr = await http.post(`/api/warehouse-tasks/${revTask.id}/verify-return-barcode`, {
        token, headers: ctx.pdaHeaders(), json: { barcode: c.barcode },
      })
      if (!vr.ok) throw new Error(`返货逐箱核对失败(${c.barcode}): ${JSON.stringify(vr.data)}`)
    }

    const stockBeforeShip = Number((await stockQty(pool, product.id, warehouse.id)).quantity)
    const recvBeforeShip = Number((await receivableOf(pool, saleA.saleId)).total_amount)
    const vouchersBefore = await voucherCount(pool)
    const foreignBeforeShip = await containerOf(pool, foreign.containerId)

    step = 'B:ship'
    const shipRev = await shipAndProveReceiptAtomicity(ctx, {
      taskId: revTask.id, saleId: saleA.saleId, returnId: retA.srId, returnTaskId: retA.srTaskId,
      productId: product.id, warehouseId: warehouse.id, token, headers: ctx.pdaHeaders(),
    })
    log.assert('★ 返货出库成功', shipRev.ok,
      `HTTP ${shipRev.status} ${JSON.stringify(shipRev.data).slice(0, 200)}`)

    const stockAfterShip = Number((await stockQty(pool, product.id, warehouse.id)).quantity)
    const recvAfterShip = Number((await receivableOf(pool, saleA.saleId)).total_amount)
    const vouchersAfter = await voucherCount(pool)
    const foreignAfterShip = await containerOf(pool, foreign.containerId)
    const revTaskAfter = await reverseTaskOf(pool, retA.srId)
    const rtpAfter = await returnTaskStatus(pool, retA.srTaskId)
    const statusAfterShip = await saleReturnStatus(pool, retA.srId)
    console.log(`[出库后] 退货单=${statusAfterShip} 退货任务=${rtpAfter} 返货任务=${revTaskAfter?.status} 库存=${stockAfterShip} 应收=${money(recvAfterShip)}`)

    log.assert('★ 库存按预锁容器实减（返货确实出库）',
      stockAfterShip === stockBeforeShip - pickedTotal,
      `出库前=${stockBeforeShip} 出库后=${stockAfterShip} 预期减 ${pickedTotal}`)
    log.assert('★ 应收未被重复增加（客户不会被多收一次钱）',
      recvAfterShip === recvBeforeShip, `出库前=${money(recvBeforeShip)} 出库后=${money(recvAfterShip)}`)
    log.assert('★ 未新增任何凭证（可取消状态 2 从未冲减应收、从未生成退货凭证）',
      vouchersAfter === vouchersBefore, `出库前=${vouchersBefore} 出库后=${vouchersAfter}`)
    log.assert('★ 同商品另一批容器分毫未动（没把别批发出去）',
      !!foreignBeforeShip && !!foreignAfterShip &&
      Number(foreignAfterShip.remaining_qty) === Number(foreignBeforeShip.remaining_qty) &&
      Number(foreignAfterShip.status) === Number(foreignBeforeShip.status),
      `前=${JSON.stringify(foreignBeforeShip)} 后=${JSON.stringify(foreignAfterShip)}`)
    log.assert('★ 返货任务到已出库(7)', Number(revTaskAfter?.status) === 7, `实际=${revTaskAfter?.status}`)
    log.assert('★ 退货任务由反向处理中(7)收口为已取消(6)', rtpAfter === RT_STATUS.CANCELLED,
      `实际=${rtpAfter}`)
    log.assert('★ 退货单自动取消(4)（返货出库完成后收口）', statusAfterShip === 4, `实际=${statusAfterShip}`)

    const [eventsB] = await pool.query(
      `SELECT title, description FROM return_order_events
        WHERE return_id=? AND return_type='sale' AND title LIKE '%已取消%' ORDER BY id DESC LIMIT 1`,
      [retA.srId],
    )
    log.assert('★ 取消事件明确说明「未冲减应收」',
      !!eventsB[0] && String(eventsB[0].description).includes('未冲减应收'),
      eventsB[0] ? eventsB[0].description : '(无事件)')

    // 出库后库存条码不再被本任务锁定（锁已释放，可被后续业务正常使用）
    const releasedLocks = await lockedCount(pool, revTask.id)
    log.assert('★ 出库后容器锁已释放', releasedLocks === 0, `仍锁=${releasedLocks}`)

    // ══════════════════════════════════════════════════════════
    // §C 完全未收货的退货单 → 取消必须成功（不能误伤正常取消）
    // ══════════════════════════════════════════════════════════
    log.section('§C 完全未收货的退货单 → 取消必须成功')
    step = 'C:ship'
    const saleC = await shipSale(ctx, token, { product, seed: seedC, qty: 1 })
    cleanup.saleIds.push(saleC.saleId)
    cleanup.taskIds.push(saleC.taskId)

    step = 'C:return-create'
    const retC = await createReturnOrder(ctx, token, {
      product, saleId: saleC.saleId, saleOrderNo: saleC.orderNo, qty: 1,
    })
    cleanup.srIds.push(retC.srId)
    cleanup.srTaskIds.push(retC.srTaskId)

    step = 'C:cancel'
    const cancelC = await http.post(`/api/returns/sale/${retC.srId}/cancel`, { token })
    console.log(`\n[取消请求] HTTP ${cancelC.status} ${JSON.stringify(cancelC.data).slice(0, 160)}`)
    log.assert('★ 未入库的退货单可以正常取消', cancelC.ok,
      `HTTP ${cancelC.status} ${JSON.stringify(cancelC.data).slice(0, 160)}`)

    const statusC = await saleReturnStatus(pool, retC.srId)
    const containersC = await containersOfReturnTask(pool, retC.srTaskId)
    log.assert('★ 退货单已置为已取消(4)', statusC === 4, `实际=${statusC}`)
    log.assert('★ 取消后不存在指向该退货单的 ACTIVE 容器（追溯链完整）',
      activeOnReturn(containersC).length === 0,
      JSON.stringify(containersC))

    const [eventsC] = await pool.query(
      `SELECT title, description FROM return_order_events
        WHERE return_id=? AND return_type='sale' ORDER BY id DESC LIMIT 1`, [retC.srId],
    )
    log.assert('★ 事件文案与实际一致（明确"无合格品上架"）',
      !!eventsC[0] && String(eventsC[0].description).includes('无合格品上架'),
      eventsC[0] ? eventsC[0].description : '(无事件)')

    step = 'D:partial-receipt'
    log.section('§D 分次退货判重、同键恢复和已上架箱耗尽保护')
    const retD = await createReturnOrder(ctx, token, {
      product, saleId: saleA.saleId, saleOrderNo: saleA.orderNo, qty: SALE_QTY,
    })
    cleanup.srIds.push(retD.srId)
    cleanup.srTaskIds.push(retD.srTaskId)
    const path = `/api/return-tasks/${retD.srTaskId}`
    const submit = (action, body, key = randomRef('guard-return')) => http.post(`${path}/${action}`, {
      token, headers: ctx.pdaHeaders({ 'X-Request-Key': key }), json: { productId: product.id, ...body },
    })
    const keys = [randomRef('receive'), randomRef('receive')]
    const first = await Promise.all(keys.map(key => submit('receive', { qty: 1 }, key)))
    const winner = first.findIndex(r => r.status === 200)
    assert.deepEqual(first.map(r => r.status).sort(), [200, 409], '同批并发收货须提示重复')
    assert.equal(first[1 - winner].data.code, 'DUPLICATE_SCAN_CONFIRM_REQUIRED')
    assert.deepEqual((await submit('receive', { qty: 1 }, keys[winner])).data.data, first[winner].data.data)
    assert.equal((await submit('receive', { qty: 1, confirmDuplicate: true })).status, 200)
    assert.equal((await submit('receive', { qty: 2 })).status, 200, '不同总量不是同一批')
    assert.equal((await submit('receive', { packages: [{ qty: 2 }, { qty: 4 }] })).data.data.status, 3)
    const check = await submit('check', { passedPackages: [{ qty: 5 }, { qty: 5 }] })
    assert.equal(check.status, 200)
    const [seed] = check.data.data.containers
    assert.equal((await submit('putaway', { containerId: seed.containerId, locationId: Number(location.id) })).status, 200)
    step = 'D:consumed'
    const resale = await shipSale(ctx, token, { product, seed, qty: 5 })
    cleanup.saleIds.push(resale.saleId)
    cleanup.taskIds.push(resale.taskId)
    assert.equal((await containerOf(pool, seed.containerId)).remaining_qty, 0)
    await assertCancellationBlocked(ctx, token, retD, saleA.saleId)
    assert.equal(await pendingPutawayQty(pool, retD.srTaskId), 5)
    step = 'E:completion-lock-order'
    await checkCompletionLockOrder(ctx, token, cleanup, product, retD.srId)
  } catch (e) {
    console.error(`\n[中止于 step=${step}] ${e.message}`)
    console.error(e.stack)
    throw e
  } finally {
    // 只按本脚本记录的 ID 精确删除，绝不按名字/模糊条件删（污染共享夹具会让多个套件集体变红）
    const safe = async (label, sql, params) => {
      try { await pool.query(sql, params) } catch (e) {
        process.exitCode = 1
        console.error(`[清理失败] ${label}: ${e.message}`)
      }
    }
    // 只删本轮 INSERT 的行，按 id 精确删——不用 (warehouse_id, print_type) 条件删：
    // 共享库若有并发任务在此刻替换了同一 (warehouse, print_type) 绑定，按条件删会删到别人的行。
    for (const bindingId of cleanup.printerBindings) {
      await safe('printer_bindings', 'DELETE FROM printer_bindings WHERE id=?', [bindingId])
    }
    for (const transferId of cleanup.transferIds) {
      await safe('transfer_order_events', 'DELETE FROM transfer_order_events WHERE transfer_order_id=?', [transferId])
      await safe('transfer_order_items', 'DELETE FROM transfer_order_items WHERE order_id=?', [transferId])
      await safe('transfer_orders', 'DELETE FROM transfer_orders WHERE id=?', [transferId])
    }
    for (const srTaskId of cleanup.srTaskIds) {
      await safe('return_task_items', 'DELETE FROM return_task_items WHERE task_id=?', [srTaskId])
      await safe('return_tasks', 'DELETE FROM return_tasks WHERE id=?', [srTaskId])
    }
    for (const srId of cleanup.srIds) {
      await safe('return_events', "DELETE FROM return_order_events WHERE return_id=? AND return_type='sale'", [srId])
      await safe('sale_return_items', 'DELETE FROM sale_return_items WHERE return_id=?', [srId])
      await safe('sale_returns', 'DELETE FROM sale_returns WHERE id=?', [srId])
    }
    for (const taskId of cleanup.taskIds) {
      await safe('print_jobs', "DELETE FROM print_jobs WHERE ref_type='package' AND ref_id IN (SELECT id FROM packages WHERE warehouse_task_id=?)", [taskId])
      await safe('package_items', 'DELETE FROM package_items WHERE package_id IN (SELECT id FROM packages WHERE warehouse_task_id=?)', [taskId])
      await safe('packages', 'DELETE FROM packages WHERE warehouse_task_id=?', [taskId])
      await safe('warehouse_task_items', 'DELETE FROM warehouse_task_items WHERE task_id=?', [taskId])
      await safe('warehouse_tasks', 'DELETE FROM warehouse_tasks WHERE id=?', [taskId])
    }
    for (const saleId of cleanup.saleIds) {
      await safe('stock_reservations', "DELETE FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=?", [saleId])
      await safe('payment_records', 'DELETE FROM payment_records WHERE type=2 AND order_id=?', [saleId])
      await safe('sale_order_items', 'DELETE FROM sale_order_items WHERE order_id=?', [saleId])
      await safe('sale_orders', 'DELETE FROM sale_orders WHERE id=?', [saleId])
    }
    for (const pid of cleanup.productIds) {
      await safe('inventory_containers', 'DELETE FROM inventory_containers WHERE product_id=?', [pid])
      await safe('inventory_stock', 'DELETE FROM inventory_stock WHERE product_id=?', [pid])
      await safe('product_items', 'DELETE FROM product_items WHERE id=?', [pid])
    }
    if (cleanup.otherLocation) await safe('warehouse_locations', 'DELETE FROM warehouse_locations WHERE id=?', [cleanup.otherLocation])
    if (cleanup.otherWarehouse) await safe('inventory_warehouses', 'DELETE FROM inventory_warehouses WHERE id=?', [cleanup.otherWarehouse])
    await ctx.close()
    // 全局单例池（backend/src/config/db）自己收尾：app/service 查询过一次就会留住事件循环
    // （mysql2 socket 不 unref），断言全绿、退出码已定，进程却吊着不退。
    // 2026-09-26 实测：本套件断言跑完后挂住，被人工终止。
    // smokeTestKit.close() 只管它自建的池；两个池分开关，谁都不会被关两次。
    await require('../backend/src/config/db').pool.end()
    const summary = log.summary()
    if (summary.failed > 0) process.exitCode = 1
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
