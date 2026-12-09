const { commitFulfillment, captureDimensions } = require('../fulfillment/fulfillment.refresh')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const { SOURCE_TYPE, getAvailableStockForDecision, syncStockFromContainers, CONTAINER_STATUS, lockStockDimension } = require('../../engine/containerEngine')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { transferScopeFilter, assertTransferInScope, assertInScope } = require('../../utils/warehouseScope')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { TRANSFER_EVENT, record: recordTransferEvent } = require('./transfer-events.service')
const { getRequestId } = require('../../utils/requestContext')
const { beginCreationOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { beginTransferRequest } = require('./transfer-requests')
const { normalizePagination } = require('../../utils/pagination')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）
const STATUS = { 1:'草稿', 2:'待出库', 3:'在途', 4:'已完成', 5:'已取消' }

const fmt = r => ({ id:r.id, orderNo:r.order_no, fromWarehouseId:r.from_warehouse_id, fromWarehouseName:r.from_warehouse_name, toWarehouseId:r.to_warehouse_id, toWarehouseName:r.to_warehouse_name, status:r.status, statusName:r.closed_reason === 'force_close' ? '异常了结' : STATUS[r.status], closedReason:r.closed_reason ?? null, remark:r.remark, submittedAt:r.submitted_at, submittedByName:r.submitted_by_name, operatorId:r.operator_id, operatorName:r.operator_name, createdAt:r.created_at })

const fmtItem = r => ({ id:r.id, productId:r.product_id, productCode:r.product_code, productName:r.product_name, unit:r.unit, articleNumber:r.article_number, spec:r.spec, color:r.color, quantity:Number(r.quantity), deductedQty:Number(r.deducted_qty||0), receivedQty:Number(r.received_qty||0), remark:r.remark })

const genNo = conn => generateDailyCode(conn, 'TR', 'transfer_orders', 'order_no')

function assertDifferentWarehouses(fromWarehouseId, toWarehouseId) {
  if (Number(fromWarehouseId) === Number(toWarehouseId)) {
    throw new AppError('调出仓库和调入仓库不能相同', 400)
  }
}

async function assertTransferAvailability(conn, order) {
  if (!order.items?.length) throw new AppError('调拨单无明细', 400)

  const merged = new Map()
  for (const item of order.items) {
    const key = `${order.fromWarehouseId}:${item.productId}`
    const prev = merged.get(key)
    if (prev) {
      prev.quantity += Number(item.quantity)
    } else {
      merged.set(key, {
        productId: item.productId,
        productName: item.productName,
        quantity: Number(item.quantity),
      })
    }
  }

  // Batch policy mutexes precede every stock/container lock. Distinct source
  // dimensions use the same product/warehouse order as reserve/ship; input row
  // order remains below for the existing availability check and error text.
  const dimensions = [...merged.values()].map(item => ({
    productId: Number(item.productId), warehouseId: Number(order.fromWarehouseId),
  })).sort((a, b) => a.productId - b.productId || a.warehouseId - b.warehouseId)
  await assertQtyPrecision(conn, dimensions.map(({ productId }) => ({ productId, qty: 0, label: '数量策略' })))
  for (const { productId, warehouseId } of dimensions) {
    await lockStockDimension(conn, productId, warehouseId)
  }

  for (const item of merged.values()) {
    const { available } = await getAvailableStockForDecision(conn, {
      productId: item.productId,
      warehouseId: order.fromWarehouseId,
      lock: true,
    })
    if (available < item.quantity) {
      throw new AppError(
        `调拨库存不足：${item.productName} 可用 ${available}，申请 ${item.quantity}`,
        400,
      )
    }
  }
}

async function findAll({ page=1, pageSize=20, keyword='', status=null, productId=null, warehouseId=null, operatorId=null, startDate=null, endDate=null, remark=null, scopeWarehouseIds=null }) {
  const { pageSize: ps, offset } = normalizePagination({ page, pageSize }), like=`%${keyword}%`
  const params=[like,like,like]
  let whereExtra=''
  if (Array.isArray(status)) {
    const statuses = [...new Set(status.map(Number).filter(n => Number.isInteger(n) && n > 0))]
    if (statuses.length === 1) { whereExtra += ' AND status=?'; params.push(statuses[0]) }
    else if (statuses.length > 1) { whereExtra += ' AND status IN (?)'; params.push(statuses) }
  } else if (typeof status === 'string' && status.includes(',')) {
    const statuses = [...new Set(status.split(',').map(v => Number(v.trim())).filter(n => Number.isInteger(n) && n > 0))]
    if (statuses.length === 1) { whereExtra += ' AND status=?'; params.push(statuses[0]) }
    else if (statuses.length > 1) { whereExtra += ' AND status IN (?)'; params.push(statuses) }
  } else if (status) {
    const numStatus = Number(status)
    if (Number.isInteger(numStatus) && numStatus > 0) { whereExtra += ' AND status=?'; params.push(numStatus) }
  }
  if (productId) {
    whereExtra += ' AND EXISTS (SELECT 1 FROM transfer_order_items toi WHERE toi.order_id = transfer_orders.id AND toi.product_id = ?)'
    params.push(productId)
  }
  if (warehouseId) { whereExtra += ' AND (from_warehouse_id=? OR to_warehouse_id=?)'; params.push(warehouseId, warehouseId) }
  if (operatorId) { whereExtra += ' AND operator_id=?'; params.push(operatorId) }
  if (startDate) { whereExtra += ' AND created_at>=?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { whereExtra += ' AND created_at<DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  if (remark) { whereExtra += ' AND remark LIKE ?'; params.push(`%${remark}%`) }
  // 调拨天然跨仓：源仓或目标仓任一在 scope 内即可见，否则发货方看不到自己发出的单子
  const scope = transferScopeFilter(scopeWarehouseIds, 'from_warehouse_id', 'to_warehouse_id')
  if (scope.sql) { whereExtra += scope.sql; params.push(...scope.params) }
  const where = `deleted_at IS NULL AND (order_no LIKE ? OR from_warehouse_name LIKE ? OR to_warehouse_name LIKE ?) ${whereExtra}`
  const [rows]=await pool.query(`SELECT * FROM transfer_orders WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,[...params,ps,offset])
  const [[{total}]]=await pool.query(`SELECT COUNT(*) AS total FROM transfer_orders WHERE ${where}`,params)
  // 只批量读取当前授权分页内的明细；PDA 在途单需逐行判断剩余出库计划。
  const itemsByOrder = new Map(rows.map(row => [Number(row.id), []]))
  if (rows.length) {
    const [items] = await pool.query('SELECT * FROM transfer_order_items WHERE order_id IN (?) ORDER BY order_id, id', [rows.map(row => row.id)])
    for (const item of items) itemsByOrder.get(Number(item.order_id)).push(fmtItem(item))
  }
  return { list:rows.map(row => ({ ...fmt(row), items:itemsByOrder.get(Number(row.id)) })), pagination:{page,pageSize:ps,total} }
}

async function findById(id, scopeWarehouseIds = null) {
  const [rows]=await pool.query('SELECT * FROM transfer_orders WHERE id=? AND deleted_at IS NULL',[id])
  if(!rows[0]) throw new AppError('调拨单不存在',404)
  assertTransferInScope(scopeWarehouseIds, rows[0].from_warehouse_id, rows[0].to_warehouse_id)
  const order=fmt(rows[0])
  const [items]=await pool.query('SELECT * FROM transfer_order_items WHERE order_id=? ORDER BY id',[id])
  order.items=items.map(fmtItem)
  return order
}

async function create({ fromWarehouseId, fromWarehouseName, toWarehouseId, toWarehouseName, remark, items, operator, scopeWarehouseIds = null, requestKey = null }) {
  assertDifferentWarehouses(fromWarehouseId, toWarehouseId)
  assertTransferInScope(scopeWarehouseIds, fromWarehouseId, toWarehouseId)
  const conn=await pool.getConnection()
  try {
    await conn.beginTransaction()
    const requestState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'transfer.create',
      userId: operator?.userId ?? null,
      payload: { fromWarehouseId, toWarehouseId, remark: remark || null, items },
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }
    const orderNo=await genNo(conn)
    const [r]=await conn.query(`INSERT INTO transfer_orders (order_no,from_warehouse_id,from_warehouse_name,to_warehouse_id,to_warehouse_name,remark,operator_id,operator_name) VALUES (?,?,?,?,?,?,?,?)`,[orderNo,fromWarehouseId,fromWarehouseName,toWarehouseId,toWarehouseName,remark||null,operator.userId,operator.realName])
    // 批量插入（2026-09-18）：同一明细表在循环里逐行 INSERT，改为一次 `VALUES ?`；
    // 空数组会 ER_PARSE_ERROR，故先判长度（约定见 AGENTS.md 第 5 节）。
    // 「只能整数」的商品不得按小数调拨（迁移 254）
    await assertQtyPrecision(conn, items.map((item, index) => ({
      productId: item.productId, qty: item.quantity, label: `第 ${index + 1} 行数量`,
    })))
    if (items.length) await conn.query(
      `INSERT INTO transfer_order_items (order_id,product_id,product_code,product_name,unit,article_number,spec,color,quantity,remark) VALUES ?`,
      [items.map(item => [r.insertId, item.productId, item.productCode, item.productName, item.unit,
        item.articleNumber || null, item.spec || null, item.color || null, item.quantity, item.remark || null])],
    )
    await recordTransferEvent(conn, {
      transferOrderId: r.insertId,
      orderNo,
      eventType: TRANSFER_EVENT.CREATED,
      title: '调拨单已创建',
      description: `调出仓 ${fromWarehouseName} -> 调入仓 ${toWarehouseName}`,
      operatorId: operator.userId,
      operatorName: operator.realName,
      requestId: getRequestId(),
      payload: {
        fromWarehouseId,
        toWarehouseId,
        lineCount: items.length,
        totalQty: items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      },
    })
    const result = { id: r.insertId, orderNo }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '创建成功',
      resourceType: 'transfer_order',
      resourceId: r.insertId,
    })
    await commitFulfillment(conn, 'transfer', r.insertId)
    return result
  } catch(e){ await conn.rollback(); throw e } finally { conn.release() }
}

// operator 由 controller 一并传入但改单这里不写操作人（调拨单没有 updated_by 列，
// 操作留痕走 operation_logs），保留在签名里与 create/confirm 保持一致。
async function update(id, { fromWarehouseId, fromWarehouseName, toWarehouseId, toWarehouseName, remark, items, operator: _operator, scopeWarehouseIds = null }) {
  assertDifferentWarehouses(fromWarehouseId, toWarehouseId)
  const conn=await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'transfer_orders', id, columns: 'id, status, from_warehouse_id, to_warehouse_id', entityName: '调拨单' })
    assertTransferInScope(scopeWarehouseIds, row.from_warehouse_id, row.to_warehouse_id)
    // 改单同样受限：改完之后源仓/目标仓至少有一端仍要在自己的 scope 内
    assertTransferInScope(scopeWarehouseIds, fromWarehouseId, toWarehouseId)
    assertStatusAction('transfer', 'edit', row.status)
    const previousDimensions = await captureDimensions(conn, 'transfer', id)
    await conn.query(`UPDATE transfer_orders SET from_warehouse_id=?, from_warehouse_name=?, to_warehouse_id=?, to_warehouse_name=?, remark=? WHERE id=?`,[fromWarehouseId,fromWarehouseName,toWarehouseId,toWarehouseName,remark||null,id])
    await conn.query('DELETE FROM transfer_order_items WHERE order_id=?', [id])
    // 批量插入（2026-09-18）：同一明细表在循环里逐行 INSERT，改为一次 `VALUES ?`；
    // 空数组会 ER_PARSE_ERROR，故先判长度（约定见 AGENTS.md 第 5 节）。
    // 「只能整数」的商品不得按小数调拨（迁移 254）
    await assertQtyPrecision(conn, items.map((item, index) => ({
      productId: item.productId, qty: item.quantity, label: `第 ${index + 1} 行数量`,
    })))
    if (items.length) await conn.query(
      `INSERT INTO transfer_order_items (order_id,product_id,product_code,product_name,unit,article_number,spec,color,quantity,remark) VALUES ?`,
      [items.map(item => [id, item.productId, item.productCode, item.productName, item.unit,
        item.articleNumber || null, item.spec || null, item.color || null, item.quantity, item.remark || null])],
    )
    await commitFulfillment(conn, 'transfer', id, previousDimensions)
  } catch(e){ await conn.rollback(); throw e } finally { conn.release() }
  return findById(id)
}

async function confirm(id, operator = null, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'transfer_orders', id, entityName: '调拨单' })
    assertTransferInScope(scopeWarehouseIds, orderRow.from_warehouse_id, orderRow.to_warehouse_id)
    const rule = assertStatusAction('transfer', 'confirm', orderRow.status)
    assertDifferentWarehouses(orderRow.from_warehouse_id, orderRow.to_warehouse_id)
    const [itemRows] = await conn.query('SELECT * FROM transfer_order_items WHERE order_id=? ORDER BY id', [id])
    const o = {
      fromWarehouseId: Number(orderRow.from_warehouse_id),
      items: itemRows.map(r => ({
        productId: r.product_id,
        productName: r.product_name,
        quantity: Number(r.quantity),
      })),
    }
    await assertTransferAvailability(conn, o)
    await compareAndSetStatus(conn, {
      table: 'transfer_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '调拨单',
    })
    // 确认即派发到 PDA：记录派发元数据，调出仓 PDA 可扫码出库
    await conn.query(
      'UPDATE transfer_orders SET submitted_at = NOW(), submitted_by = ?, submitted_by_name = ? WHERE id = ?',
      [operator?.userId ?? null, operator?.realName ?? null, id],
    )
    await recordTransferEvent(conn, {
      transferOrderId: Number(orderRow.id),
      orderNo: orderRow.order_no,
      eventType: TRANSFER_EVENT.CONFIRMED,
      title: '调拨单已确认并派发',
      description: '已派发到 PDA，等待调出仓扫码出库',
      operatorId: operator?.userId ?? null,
      operatorName: operator?.realName ?? null,
      requestId: getRequestId(),
      payload: {
        fromWarehouseId: Number(orderRow.from_warehouse_id),
        toWarehouseId: Number(orderRow.to_warehouse_id),
        lineCount: itemRows.length,
        totalQty: itemRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0),
      },
    })
    await commitFulfillment(conn, 'transfer', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// 同一商品可以分多行；按明细 ID 分配本次整箱数量，兼容已有重复商品行。
// 在单头锁内执行，以百分之一为整数单位（系统最小库存精度 0.01），避免跨行浮点累加丢量。
async function allocateTransferQuantity(conn, orderId, productId, qty, direction) {
  const [items] = await conn.query(
    'SELECT id, quantity, deducted_qty, received_qty FROM transfer_order_items WHERE order_id=? AND product_id=? ORDER BY id FOR UPDATE',
    [orderId, productId],
  )
  if (!items.length) throw new AppError('该商品不在本调拨单明细内', 400)
  const units = value => Math.round(Number(value) * 100)
  let remaining = units(qty)
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new AppError('库存条码的剩余数量无效，无法调拨', 409)
  const capacities = items.map(item => {
    const planned = units(item.quantity), shipped = units(item.deducted_qty), received = units(item.received_qty)
    if (received < 0 || shipped < received || planned < shipped) throw new AppError('调拨明细数量不一致，请先核对单据', 409)
    return { id: item.id, units: direction === 'out' ? planned - shipped : shipped - received }
  })
  const available = capacities.reduce((sum, item) => sum + item.units, 0)
  if (remaining > available) {
    throw new AppError(`该库存条码 ${qty} 件超出调拨单剩余可${direction === 'out' ? '调' : '收'}量 ${available / 100} 件，无法整箱扫码；请核对库存条码与单据`, 409)
  }
  const allocations = []
  for (const item of capacities) {
    const taken = Math.min(remaining, item.units)
    if (taken > 0) allocations.push({ id: item.id, qty: taken / 100 })
    remaining -= taken
    if (!remaining) break
  }
  return allocations
}

// 调出仓 PDA 扫码出库：整容器移到调入仓设 PENDING_PUTAWAY（在途，暂不计入调入仓），调出仓库存立即减。
async function scanOut(id, { containerBarcode }, operator, requestKey, scopeWarehouseIds = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'transfer_orders', id, entityName: '调拨单' })
    assertInScope(scopeWarehouseIds, orderRow.from_warehouse_id, '调拨源仓')
    // 设备绑定仓拦截（对齐 putaway/warehouse-tasks 范式）：扫出必须由源仓设备执行
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(orderRow.from_warehouse_id)) {
      throw new AppError('设备绑定仓库与调拨源仓不一致，无法扫出', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    const requestState = await beginTransferRequest(conn, { requestKey, action: 'transfer.scanOut', transferId: id, userId: operator?.userId ?? null })
    if (requestState.replay) { await conn.rollback(); return requestState.responseData }

    assertStatusAction('transfer', 'scanOut', orderRow.status)
    assertDifferentWarehouses(orderRow.from_warehouse_id, orderRow.to_warehouse_id)
    const fromWh = Number(orderRow.from_warehouse_id)
    const toWh = Number(orderRow.to_warehouse_id)

    const barcode = String(containerBarcode || '').trim()
    // 先无锁读出容器所属商品，用于在锁容器前先取源仓维度锁——保证 stock→容器 的统一加锁
    // 顺序（与 putaway/出库一致），否则后面的 getAvailableStockForDecision(lock) 会先锁 stock、
    // 而此处已先锁了容器，与并发上架/出库 ABBA 死锁。
    const { isInvalidatedOldContainer, UNRECOGNIZED_BARCODE_MESSAGE } = require('../../engine/containerEngine')
    const isOldInvalid = (row) => typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(row)
    const unrecognizedMsg = UNRECOGNIZED_BARCODE_MESSAGE || '条码无法识别（已拆箱、已出库或已作废），请核实实物'
    const [[cPeek]] = await conn.query(
      'SELECT product_id, barcode, status, container_type FROM inventory_containers WHERE barcode = ? AND deleted_at IS NULL',
      [barcode],
    )
    if (!cPeek || isOldInvalid(cPeek)) throw new AppError(unrecognizedMsg, 404, 'BARCODE_UNRECOGNIZED')
    await lockStockDimension(conn, cPeek.product_id, fromWh)

    const [[c]] = await conn.query(
      'SELECT * FROM inventory_containers WHERE barcode = ? AND deleted_at IS NULL FOR UPDATE',
      [barcode],
    )
    if (!c || isOldInvalid(c)) throw new AppError(unrecognizedMsg, 404, 'BARCODE_UNRECOGNIZED')
    if (Number(c.container_type) === 2 || /^B/i.test(String(c.barcode || ''))) {
      throw new AppError(
        '散件盒不可直接跨仓调拨，请先在「拆合与散件盒 → 盒还原整件」还原为整件条码后再调拨',
        400,
        'TRANSFER_PLASTIC_BOX_FORBIDDEN',
      )
    }
    if (Number(c.warehouse_id) !== fromWh) throw new AppError('该库存条码不在本调拨单的调出仓库', 400)
    if (Number(c.status) !== CONTAINER_STATUS.ACTIVE) throw new AppError('该库存条码不是「在库」状态，无法调拨出库', 400)
    if (c.locked_by_task_id) throw new AppError('该库存条码已被其他任务锁定', 409)
    if (c.transfer_order_id) throw new AppError('该库存条码已在其他调拨在途中', 409)

    // 商品名取自主档 product_items.name。容器表没有这一列，此前 `SELECT *` 下的 c.product_name
    // 恒为 undefined，事件描述与 scan-out 回执里的商品名一直是空的（PDA 提示显示成「✓ 已出库  ×1」）。
    // 也不用 transfer_order_items.product_name：那是建单请求体直接写入的显示名，服务端没有归一化，
    // 不可信。这里用普通读、不并入上面的 FOR UPDATE —— 并入会让 product_items 行也进入锁定范围，
    // 破坏本文件多处死锁事故注释所依据的「只锁维度行 + 容器行」锁序；名称是展示信息，快照读足够。
    const [[prod]] = await conn.query(
      'SELECT name FROM product_items WHERE id = ? AND deleted_at IS NULL',
      [c.product_id],
    )
    const productName = prod?.name ?? null

    const qty = Number(c.remaining_qty)
    await assertQtyPrecision(conn, [{ productId: c.product_id, qty, label: '调拨条码数量' }])
    const allocations = await allocateTransferQuantity(conn, id, c.product_id, qty, 'out')
    // 复检源仓可用量（available = ACTIVE 容器合计 − reserved）≥ 本容器搬出量。
    // confirm 时校验过一次，但 confirm→scanOut 之间可能新增销售占库（reserve 只加 reserved、
    // 不锁容器），若把已被占库(未拣)的容器整箱调走，会使源仓 available 变负、reserved 无货可拣
    // （违反库存不变量#4）。此处 c 尚未移动、仍是 ACTIVE，故 available 已包含本容器。
    const { available } = await getAvailableStockForDecision(conn, {
      productId: c.product_id, warehouseId: fromWh, lock: true,
    })
    if (available < qty) {
      throw new AppError(
        `该库存条码 ${qty} 件中有货已被销售占用，源仓当前可用仅 ${available}，无法整箱调出；请先处理占用或改调其他库存条码`,
        409,
      )
    }
    // 整容器移动到调入仓，标记在途（PENDING_PUTAWAY 不计入调入仓可用库存）
    await conn.query(
      'UPDATE inventory_containers SET warehouse_id = ?, status = ?, location_id = NULL, transfer_order_id = ?, has_transfer_history = 1 WHERE id = ?',
      [toWh, CONTAINER_STATUS.PENDING_PUTAWAY, id, c.id],
    )
    const fromAfter = await syncStockFromContainers(conn, c.product_id, fromWh)
    const fromBefore = fromAfter + qty

    await writeInventoryLog(conn, {
      moveType: MOVE_TYPE.TRANSFER_OUT,
      type: 2,
      productId: c.product_id,
      warehouseId: fromWh,
      quantity: qty,
      beforeQty: fromBefore,
      afterQty: fromAfter,
      refType: 'transfer',
      refId: id,
      refNo: orderRow.order_no,
      containerId: c.id,
      sourceType: SOURCE_TYPE.TRANSFER,
      sourceRefId: id,
      remark: `调拨出 ${orderRow.order_no} 容器#${c.barcode}`,
      operatorId: operator?.userId ?? null,
      operatorName: operator?.realName ?? null,
    })
    for (const item of allocations) {
      await conn.query('UPDATE transfer_order_items SET deducted_qty = deducted_qty + ? WHERE id = ?', [item.qty, item.id])
    }

    if (Number(orderRow.status) === 2) {
      await compareAndSetStatus(conn, { table: 'transfer_orders', id, fromStatus: 2, toStatus: 3, entityName: '调拨单' })
    }
    await recordTransferEvent(conn, {
      transferOrderId: id, orderNo: orderRow.order_no, eventType: TRANSFER_EVENT.SCAN_OUT,
      title: '调出仓扫码出库', description: `容器#${c.barcode} ${productName || ''} ×${qty}`,
      operatorId: operator?.userId ?? null, operatorName: operator?.realName ?? null,
      requestId: getRequestId(), payload: { containerId: c.id, barcode: c.barcode, productId: c.product_id, qty },
    })

    const result = { transferId: Number(id), containerBarcode: c.barcode, productId: c.product_id, productName, qty }
    await completeOperationRequest(conn, requestState, { data: result, message: '出库成功', resourceType: 'transfer_order', resourceId: Number(id) })
    await commitFulfillment(conn, 'transfer', id)
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

// 调入仓 PDA 扫码入库上架：在途容器翻 ACTIVE + 落库位，调入仓库存立即增；全部收齐则完成。
async function scanIn(id, { containerBarcode, locationId }, operator, requestKey, scopeWarehouseIds = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'transfer_orders', id, entityName: '调拨单' })
    assertInScope(scopeWarehouseIds, orderRow.to_warehouse_id, '调拨目标仓')
    // 设备绑定仓拦截（对齐 putaway/warehouse-tasks 范式）：扫入必须由目标仓设备执行
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(orderRow.to_warehouse_id)) {
      throw new AppError('设备绑定仓库与调拨目标仓不一致，无法扫入', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    const requestState = await beginTransferRequest(conn, { requestKey, action: 'transfer.scanIn', transferId: id, userId: operator?.userId ?? null })
    if (requestState.replay) { await conn.rollback(); return requestState.responseData }

    assertStatusAction('transfer', 'scanIn', orderRow.status)
    const toWh = Number(orderRow.to_warehouse_id)

    // 先按 (商品, 目标仓) 取维度锁，再锁容器——顺序与 scanOut/上架/收货一致（先 lockStockDimension
    // 后单容器）。此前这里先锁容器、再在 syncStockFromContainers 里汇总锁 ACTIVE 范围，与上架的
    // 「先 stock 后容器」相反，且 scanIn 把 status 4→1 迁移会触发插入意向锁与间隙锁冲突，成环死锁
    // （审计 2026-08-30）。product_id/warehouse_id 是容器不可变字段，无锁预读安全。
    const { isInvalidatedOldContainer, UNRECOGNIZED_BARCODE_MESSAGE } = require('../../engine/containerEngine')
    const isOldInvalid = (row) => typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(row)
    const unrecognizedMsg = UNRECOGNIZED_BARCODE_MESSAGE || '条码无法识别（已拆箱、已出库或已作废），请核实实物'
    const [[cRef]] = await conn.query(
      'SELECT product_id, warehouse_id, barcode, status, container_type FROM inventory_containers WHERE barcode = ? AND deleted_at IS NULL',
      [String(containerBarcode || '').trim()],
    )
    if (!cRef || isOldInvalid(cRef)) throw new AppError(unrecognizedMsg, 404, 'BARCODE_UNRECOGNIZED')
    await lockStockDimension(conn, cRef.product_id, toWh)

    const [[c]] = await conn.query(
      'SELECT * FROM inventory_containers WHERE barcode = ? AND deleted_at IS NULL FOR UPDATE',
      [String(containerBarcode || '').trim()],
    )
    if (!c || isOldInvalid(c)) throw new AppError(unrecognizedMsg, 404, 'BARCODE_UNRECOGNIZED')
    if (Number(c.transfer_order_id) !== Number(id) || Number(c.status) !== CONTAINER_STATUS.PENDING_PUTAWAY) {
      throw new AppError('该库存条码不是本调拨单的在途库存条码', 400)
    }

    const [[loc]] = await conn.query(
      'SELECT id, warehouse_id, status FROM warehouse_locations WHERE id = ? AND deleted_at IS NULL AND status = 1 FOR UPDATE',
      [locationId],
    )
    if (!loc) throw new AppError('库位不存在或已停用', 404)
    if (Number(loc.warehouse_id) !== toWh) throw new AppError('库位与调入仓库不一致', 400)

    // 同 scanOut：商品名取自主档 product_items.name（容器表无此列，`SELECT *` 下恒为 undefined），
    // 普通读、不并入上面的 FOR UPDATE，避免把 product_items 行拉进锁定范围。
    const [[prod]] = await conn.query(
      'SELECT name FROM product_items WHERE id = ? AND deleted_at IS NULL',
      [c.product_id],
    )
    const productName = prod?.name ?? null

    const qty = Number(c.remaining_qty)
    await assertQtyPrecision(conn, [{ productId: c.product_id, qty, label: '调拨条码数量' }])
    const allocations = await allocateTransferQuantity(conn, id, c.product_id, qty, 'in')
    await conn.query(
      'UPDATE inventory_containers SET status = ?, location_id = ?, transfer_order_id = NULL, has_transfer_history = 1 WHERE id = ?',
      [CONTAINER_STATUS.ACTIVE, locationId, c.id],
    )
    const toAfter = await syncStockFromContainers(conn, c.product_id, toWh)
    const toBefore = toAfter - qty

    await writeInventoryLog(conn, {
      moveType: MOVE_TYPE.TRANSFER_IN,
      type: 1,
      productId: c.product_id,
      warehouseId: toWh,
      quantity: qty,
      beforeQty: toBefore,
      afterQty: toAfter,
      refType: 'transfer',
      refId: id,
      refNo: orderRow.order_no,
      containerId: c.id,
      sourceType: SOURCE_TYPE.TRANSFER,
      sourceRefId: id,
      remark: `调拨入 ${orderRow.order_no} 容器#${c.barcode}`,
      operatorId: operator?.userId ?? null,
      operatorName: operator?.realName ?? null,
    })
    for (const item of allocations) {
      await conn.query('UPDATE transfer_order_items SET received_qty = received_qty + ? WHERE id = ?', [item.qty, item.id])
    }

    await recordTransferEvent(conn, {
      transferOrderId: id, orderNo: orderRow.order_no, eventType: TRANSFER_EVENT.SCAN_IN,
      title: '调入仓扫码入库', description: `容器#${c.barcode} ${productName || ''} ×${qty} → 库位#${loc.id}`,
      operatorId: operator?.userId ?? null, operatorName: operator?.realName ?? null,
      requestId: getRequestId(), payload: { containerId: c.id, barcode: c.barcode, productId: c.product_id, qty, locationId: Number(locationId) },
    })

    // 完成要求逐行计划、已出、已收相等，且没有剩余在途容器。
    const [[{ pending }]] = await conn.query(
      'SELECT COUNT(*) AS pending FROM inventory_containers WHERE transfer_order_id = ? AND status = ? AND deleted_at IS NULL',
      [id, CONTAINER_STATUS.PENDING_PUTAWAY],
    )
    let completed = false
    const [planRows] = await conn.query(
      'SELECT quantity, deducted_qty, received_qty FROM transfer_order_items WHERE order_id=? ORDER BY id FOR UPDATE', [id],
    )
    const planComplete = planRows.length > 0 && planRows.every(row =>
      Number(row.quantity) === Number(row.deducted_qty) && Number(row.quantity) === Number(row.received_qty))
    if (Number(pending) === 0 && planComplete) {
      await compareAndSetStatus(conn, { table: 'transfer_orders', id, fromStatus: 3, toStatus: 4, entityName: '调拨单' })
      completed = true
      await recordTransferEvent(conn, {
        transferOrderId: id, orderNo: orderRow.order_no, eventType: TRANSFER_EVENT.COMPLETED,
        title: '调拨单已完成', description: '全部计划数量已出库并入库上架，在途容器已收齐',
        operatorId: operator?.userId ?? null, operatorName: operator?.realName ?? null, requestId: getRequestId(),
      })
    }

    const result = { transferId: Number(id), containerBarcode: c.barcode, productId: c.product_id, productName, qty, completed }
    await completeOperationRequest(conn, requestState, { data: result, message: completed ? '调拨完成' : '入库成功', resourceType: 'transfer_order', resourceId: Number(id) })
    await commitFulfillment(conn, 'transfer', id)
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function cancel(id, operator = null, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'transfer_orders', id, columns: 'id, order_no, status, from_warehouse_id, to_warehouse_id', entityName: '调拨单' })
    assertTransferInScope(scopeWarehouseIds, orderRow.from_warehouse_id, orderRow.to_warehouse_id)
    const rule = assertStatusAction('transfer', 'cancel', orderRow.status)
    await compareAndSetStatus(conn, {
      table: 'transfer_orders',
      id,
      fromStatus: rule.from,
      toStatus: rule.to,
      entityName: '调拨单',
    })
    await recordTransferEvent(conn, {
      transferOrderId: Number(orderRow.id),
      orderNo: orderRow.order_no,
      eventType: TRANSFER_EVENT.CANCELLED,
      title: '调拨单已取消',
      description: '调拨单已取消，未执行库存移动',
      operatorId: operator?.userId ?? null,
      operatorName: operator?.realName ?? null,
      requestId: getRequestId(),
    })
    await commitFulfillment(conn, 'transfer', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 在途异常了结（运输丢失/无法找到等）：状态机层面「在途(3)」明确禁止 cancel，注释称
 * "请通过盘点处理差异"，但盘点只统计 ACTIVE 容器，在途容器是 PENDING_PUTAWAY 且绑定
 * transfer_order_id，源仓/目的仓的盘点都覆盖不到——货物一旦运输途中出问题，调拨单和容器
 * 会永久卡在"在途"，没有任何配套的收尾路径。
 *
 * 这里补一个范围很小、需要管理员权限的应急收尾动作：把该调拨单下仍在途的容器作废(VOID)，
 * 调拨单本身复用状态4「已完成」（未新增状态码，避免牵动状态机定义/前端展示/报表等大范围
 * 改动），但在事件记录里明确标注"异常了结"及必填原因，与正常 scanIn 完成的语义区分开、留痕
 * 可查。作废的数量不做任何库存增补——scanOut 时已从源仓扣减，货物按实际运输损耗处理，不会
 * 凭空回到源仓也不会凭空出现在目的仓。
 */
async function forceCloseInTransit(id, operator, { reason } = {}, scopeWarehouseIds = null) {
  if (!reason || !String(reason).trim()) {
    throw new AppError('必须填写异常了结原因', 400)
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const orderRow = await lockStatusRow(conn, { table: 'transfer_orders', id, columns: 'id, order_no, status, from_warehouse_id, to_warehouse_id', entityName: '调拨单' })
    assertTransferInScope(scopeWarehouseIds, orderRow.from_warehouse_id, orderRow.to_warehouse_id)
    if (Number(orderRow.status) !== 3) {
      throw new AppError('只有"在途"状态的调拨单才能异常了结', 409)
    }
    const [containers] = await conn.query(
      'SELECT id, barcode, product_id, remaining_qty FROM inventory_containers WHERE transfer_order_id=? AND status=? AND deleted_at IS NULL FOR UPDATE',
      [id, CONTAINER_STATUS.PENDING_PUTAWAY],
    )
    const [lines] = await conn.query(
      'SELECT id, quantity, deducted_qty, received_qty FROM transfer_order_items WHERE order_id=? ORDER BY id FOR UPDATE', [id],
    )
    const shortLines = lines.filter(line => Number(line.deducted_qty) < Number(line.quantity))
    if (!containers.length && (!shortLines.length || !lines.every(line => Number(line.deducted_qty) === Number(line.received_qty)))) {
      throw new AppError('无可核销的在途库存或已收齐的短发行，请核对调拨明细', 409)
    }
    if (containers.length) await conn.query(
      'UPDATE inventory_containers SET status = ?, transfer_order_id = NULL, has_transfer_history = 1 WHERE id IN (?)',
      [CONTAINER_STATUS.VOID, containers.map(c => c.id)],
    )
    await compareAndSetStatus(conn, {
      table: 'transfer_orders', id, fromStatus: 3, toStatus: 4, entityName: '调拨单',
      extraSet: { closed_reason: 'force_close' },
    })
    await recordTransferEvent(conn, {
      transferOrderId: Number(id),
      orderNo: orderRow.order_no,
      eventType: TRANSFER_EVENT.COMPLETED,
      title: containers.length ? '调拨单异常了结（运输损耗核销）' : '调拨单短发结案',
      description: containers.length
        ? `原因：${reason}；核销在途容器 ${containers.length} 个：${containers.map(c => `${c.barcode}×${c.remaining_qty}`).join('、')}`
        : `原因：${reason}；${shortLines.length} 条明细仍有未发数量，已发数量均已入库`,
      operatorId: operator?.userId ?? null,
      operatorName: operator?.realName ?? null,
      requestId: getRequestId(),
      payload: {
        reason,
        shortLines: shortLines.map(line => ({ itemId: line.id, planned: Number(line.quantity), shipped: Number(line.deducted_qty) })),
        voidedContainers: containers.map(c => ({ id: c.id, barcode: c.barcode, productId: c.product_id, qty: Number(c.remaining_qty) })),
      },
    })
    await commitFulfillment(conn, 'transfer', id)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { findAll, findById, create, update, confirm, scanOut, scanIn, cancel, forceCloseInTransit }
