const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertQtyPrecision, assertQtyScale } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { normalizePagination } = require('../../utils/pagination')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginCreationOperationRequest, beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { outboundScanIntent } = require('../warehouse-tasks/outbound-scan-intent')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const { deductFromSpecificContainers, getStockProjection, lockStockDimension, SOURCE_TYPE } = require('../../engine/containerEngine')

const STATUS_NAME = { 1: '草稿', 2: '待出库', 3: '已完成', 4: '已取消' }
const REASON_LABELS = {
  sample: '样品领用',
  internal_use: '内部领用',
  damage: '损耗核销',
  other: '其他出库',
}

function fmtOrder(r, items = [], scans = []) {
  return {
    id: Number(r.id),
    orderNo: r.order_no,
    warehouseId: Number(r.warehouse_id),
    warehouseName: r.warehouse_name || '',
    reasonType: r.reason_type || 'other',
    reasonLabel: REASON_LABELS[r.reason_type] || '其他出库',
    remark: r.remark || null,
    status: Number(r.status),
    statusName: STATUS_NAME[r.status] || String(r.status),
    createdBy: r.created_by != null ? Number(r.created_by) : null,
    createdByName: r.created_by_name || null,
    submittedAt: r.submitted_at || null,
    executedBy: r.executed_by != null ? Number(r.executed_by) : null,
    executedByName: r.executed_by_name || null,
    executedAt: r.executed_at || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    items,
    scans,
  }
}

async function loadItemsAndScans(connOrPool, orderIds) {
  const itemsByOrder = new Map()
  const scansByOrder = new Map()
  if (!orderIds.length) return { itemsByOrder, scansByOrder }
  const [itemRows] = await connOrPool.query(
    `SELECT id, order_id, product_id, product_code, product_name, unit,
            required_qty, executed_qty, supplier_id, unit_price, remark
       FROM stock_outbound_order_items
      WHERE order_id IN (?)
      ORDER BY id ASC`,
    [orderIds],
  )
  for (const r of itemRows) {
    const oid = Number(r.order_id)
    const arr = itemsByOrder.get(oid) || []
    arr.push({
      id: Number(r.id),
      orderId: oid,
      productId: Number(r.product_id),
      productCode: r.product_code || '',
      productName: r.product_name || '',
      unit: r.unit || '',
      requiredQty: Number(r.required_qty),
      executedQty: Number(r.executed_qty || 0),
      supplierId: r.supplier_id != null ? Number(r.supplier_id) : null,
      unitPrice: r.unit_price != null ? Number(r.unit_price) : null,
      remark: r.remark || null,
    })
    itemsByOrder.set(oid, arr)
  }
  const [scanRows] = await connOrPool.query(
    `SELECT id, order_id, item_id, container_id, barcode, deducted_qty, remaining_after,
            device_id, scanned_by, scanned_by_name, scanned_at
       FROM stock_outbound_order_scans
      WHERE order_id IN (?)
      ORDER BY id ASC`,
    [orderIds],
  )
  for (const r of scanRows) {
    const oid = Number(r.order_id)
    const arr = scansByOrder.get(oid) || []
    arr.push({
      id: Number(r.id),
      itemId: Number(r.item_id),
      containerId: Number(r.container_id),
      barcode: r.barcode,
      deductedQty: Number(r.deducted_qty),
      remainingAfter: Number(r.remaining_after),
      scannedByName: r.scanned_by_name || null,
      scannedAt: r.scanned_at,
    })
    scansByOrder.set(oid, arr)
  }
  return { itemsByOrder, scansByOrder }
}

async function findAll({ page = 1, pageSize = 20, status = null, warehouseId = null, keyword = '', scopeWarehouseIds = null } = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  let where = `deleted_at IS NULL${scope.sql}`
  const params = [...scope.params]
  if (status != null && status !== '') { where += ' AND status = ?'; params.push(Number(status)) }
  if (warehouseId) { where += ' AND warehouse_id = ?'; params.push(Number(warehouseId)) }
  const kw = String(keyword || '').trim()
  if (kw) {
    const like = `%${kw}%`
    where += ' AND (order_no LIKE ? OR warehouse_name LIKE ? OR remark LIKE ?)'
    params.push(like, like, like)
  }
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM stock_outbound_orders WHERE ${where}`, params)
  const [rows] = await pool.query(
    `SELECT * FROM stock_outbound_orders WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const orderIds = rows.map(r => Number(r.id))
  const { itemsByOrder, scansByOrder } = await loadItemsAndScans(pool, orderIds)
  return {
    list: rows.map(r => fmtOrder(r, itemsByOrder.get(Number(r.id)) || [], scansByOrder.get(Number(r.id)) || [])),
    total: Number(total),
    page: p,
    pageSize: ps,
  }
}

async function listPendingForPda({ scopeWarehouseIds = null, page = 1, pageSize = 100 } = {}) {
  return findAll({ status: 2, page, pageSize: Math.min(Math.max(Number(pageSize) || 100, 1), 200), scopeWarehouseIds })
}

async function findById(id, scopeWarehouseIds = null) {
  const [[row]] = await pool.query('SELECT * FROM stock_outbound_orders WHERE id = ? AND deleted_at IS NULL', [id])
  if (!row) throw new AppError('其他出库申请单不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '其他出库申请单')
  const { itemsByOrder, scansByOrder } = await loadItemsAndScans(pool, [Number(row.id)])
  return fmtOrder(row, itemsByOrder.get(Number(row.id)) || [], scansByOrder.get(Number(row.id)) || [])
}

// 历史创建动作没有请求指纹。只比对首次成功的内容，不因后续下发、执行或取消而改变重试判定。
function matchesOriginalApplication(data, payload) {
  if (!Array.isArray(data?.items) || data.items.length !== payload.items.length) return false
  if (Number(data.warehouseId) !== payload.warehouseId || data.reasonType !== payload.reasonType
    || Number(data.status) !== (payload.submit ? 2 : 1) || (data.remark ?? null) !== payload.remark) return false
  return payload.items.every((item, i) => {
    const original = data.items[i]
    return !!original && Number(original.productId) === item.productId && Number(original.requiredQty) === item.quantity
      && (original.supplierId == null ? null : Number(original.supplierId)) === item.supplierId
      && (original.unitPrice == null ? null : Number(original.unitPrice)) === item.unitPrice
      && (original.remark ?? null) === item.remark
  })
}

async function create({ warehouseId, reasonType = 'other', remark = null, items = [], submit = true, operator, scopeWarehouseIds = null, requestKey = null }) {
  assertInScope(scopeWarehouseIds, warehouseId, '出库仓库')
  if (!Array.isArray(items) || !items.length) throw new AppError('请至少添加一条出库商品明细', 400)
  for (const item of items) {
    const rawQty = Number(item.quantity)
    assertQtyScale(rawQty, '申请出库数量')
    if (!(rawQty > 0)) throw new AppError('申请出库数量必须大于 0', 400)
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const payload = {
      warehouseId: Number(warehouseId),
      reasonType: REASON_LABELS[reasonType] ? reasonType : 'other',
      remark: remark || null,
      submit: Boolean(submit),
      items: items.map(i => ({
        productId: Number(i.productId),
        quantity: Number(i.quantity),
        supplierId: i.supplierId ? Number(i.supplierId) : null,
        unitPrice: i.unitPrice != null ? Number(i.unitPrice) : null,
        remark: i.remark || null,
      })),
    }
    const requestState = await beginCreationOperationRequest(conn, {
      requestKey,
      action: 'stock_outbound.create',
      userId: operator?.userId ?? null,
      payload,
    })
    if (requestState.replay) {
      const receipt = await require('../../utils/creationReplay').readCreationBinding(conn, requestState)
      const { assertWorkReceipt, invalid } = require('../warehouse-tasks/warehouse-work-receipt')
      await assertWorkReceipt(
        conn, { ...receipt, status: 'success' }, scopeWarehouseIds,
        { matchedAction: requestState.action, replayWarehouseId: warehouseId },
      )
      if (requestState.action === 'stock_outbound.create' && !matchesOriginalApplication(receipt.data, payload)) throw invalid()
      await conn.rollback()
      return requestState.responseData
    }
    const [[wh]] = await conn.query(
      'SELECT id, name FROM inventory_warehouses WHERE id = ? AND deleted_at IS NULL AND is_active = 1 FOR SHARE',
      [warehouseId],
    )
    if (!wh) throw new AppError('出库仓库不存在或已停用', 404)

    const pids = [...new Set(items.map(i => Number(i.productId)))].sort((a, b) => a - b)
    const [prodRows] = await conn.query(
      'SELECT id, code, name, unit FROM product_items WHERE id IN (?) AND deleted_at IS NULL FOR SHARE',
      [pids],
    )
    const prodMap = new Map(prodRows.map(p => [Number(p.id), p]))
    await assertQtyPrecision(conn, items.map(i => ({ productId: Number(i.productId), qty: Number(i.quantity), label: '申请出库数量' })))
    const normalizedItems = items.map(item => {
      const prod = prodMap.get(Number(item.productId))
      if (!prod) throw new AppError(`商品 #${item.productId} 不存在`, 404)
      const q = roundQty(Number(item.quantity))
      if (!(q > 0)) throw new AppError(`商品「${prod.name}」出库数量必须大于 0`, 400)
      return {
        productId: Number(prod.id),
        productCode: prod.code || '',
        productName: prod.name || '',
        unit: prod.unit || '',
        requiredQty: q,
        supplierId: item.supplierId ? Number(item.supplierId) : null,
        unitPrice: item.unitPrice != null ? Number(item.unitPrice) : null,
        remark: item.remark || null,
      }
    })

    // 下发前只做只读可用量预检（不改容器，不预占现货）
    if (submit) {
      const qtyByProduct = new Map()
      for (const it of normalizedItems) {
        qtyByProduct.set(it.productId, roundQty((qtyByProduct.get(it.productId) || 0) + it.requiredQty))
      }
      for (const [pid, reqQty] of qtyByProduct.entries()) {
        const { available } = await getStockProjection(conn, { productId: pid, warehouseId: Number(warehouseId) })
        if (available + 1e-9 < reqQty) {
          const prod = prodMap.get(pid)
          throw new AppError(`商品「${prod?.name || pid}」当前可用库存 ${available} 不足申请量 ${reqQty}`, 400)
        }
      }
    }

    const orderNo = await generateDailyCode(conn, 'QTCK', 'stock_outbound_orders', 'order_no')
    const initialStatus = submit ? 2 : 1
    const [res] = await conn.query(
      `INSERT INTO stock_outbound_orders
         (order_no, warehouse_id, warehouse_name, reason_type, remark, status, created_by, created_by_name, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderNo,
        Number(warehouseId),
        wh.name || '',
        REASON_LABELS[reasonType] ? reasonType : 'other',
        remark || null,
        initialStatus,
        operator?.userId ?? null,
        operator?.realName ?? null,
        submit ? new Date() : null,
      ],
    )
    const orderId = Number(res.insertId)
    const itemValues = normalizedItems.map(it => [
      orderId, it.productId, it.productCode, it.productName, it.unit,
      it.requiredQty, 0, it.supplierId, it.unitPrice, it.remark,
    ])
    if (itemValues.length) {
      await conn.query(
        `INSERT INTO stock_outbound_order_items
           (order_id, product_id, product_code, product_name, unit, required_qty, executed_qty, supplier_id, unit_price, remark)
         VALUES ?`,
        [itemValues],
      )
    }
    const result = {
      id: orderId,
      orderNo,
      warehouseId: Number(warehouseId),
      warehouseName: wh.name || '',
      reasonType: REASON_LABELS[reasonType] ? reasonType : 'other',
      reasonLabel: REASON_LABELS[reasonType] || '其他出库',
      remark: remark || null,
      status: initialStatus,
      statusName: STATUS_NAME[initialStatus] || String(initialStatus),
      items: normalizedItems.map(it => ({
        orderId,
        productId: it.productId,
        productCode: it.productCode,
        productName: it.productName,
        unit: it.unit,
        requiredQty: it.requiredQty,
        executedQty: 0,
        supplierId: it.supplierId,
        unitPrice: it.unitPrice,
        remark: it.remark,
      })),
    }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: submit ? '已提交至 PDA 待出库' : '草稿已保存',
      resourceType: 'stock_outbound_order',
      resourceId: orderId,
    })
    await conn.commit()
    return findById(orderId, scopeWarehouseIds)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function submitOrder(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, {
      table: 'stock_outbound_orders', id,
      columns: 'id, order_no, warehouse_id, status',
      entityName: '其他出库申请单',
    })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '其他出库申请单')
    if (Number(row.status) !== 1) throw new AppError('只有草稿状态的其他出库申请单可提交下发', 409)
    const [items] = await conn.query('SELECT product_id, product_name, required_qty FROM stock_outbound_order_items WHERE order_id = ? ORDER BY id', [id])
    if (!items.length) throw new AppError('申请单无商品明细', 400)
    await assertQtyPrecision(conn, items.map(i => ({ productId: i.product_id, qty: i.required_qty, label: '申请出库数量' })))
    await compareAndSetStatus(conn, {
      table: 'stock_outbound_orders', id, fromStatus: 1, toStatus: 2, entityName: '其他出库申请单',
      extraSet: { submitted_at: new Date() },
    })
    await conn.commit()
    return findById(id, scopeWarehouseIds)
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function cancelOrder(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, {
      table: 'stock_outbound_orders', id,
      columns: 'id, warehouse_id, status',
      entityName: '其他出库申请单',
    })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '其他出库申请单')
    if (![1, 2].includes(Number(row.status))) {
      throw new AppError('已完成或已取消的其他出库申请单不能取消', 409)
    }
    await compareAndSetStatus(conn, {
      table: 'stock_outbound_orders', id, fromStatus: [1, 2], toStatus: 4, entityName: '其他出库申请单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * PDA 执行其他出库：按实扫来源箱码精准扣减容器，不走盲目 FIFO。
 */
async function executeByPda(id, { scans, operator, requestKey, scopeWarehouseIds = null, pdaWarehouseId = null, deviceId = null }) {
  if (typeof requestKey !== 'string' || !requestKey.trim()) {
    throw new AppError('其他出库执行必须携带稳定请求键', 400, 'REQUEST_KEY_REQUIRED')
  }
  if (!Array.isArray(scans) || !scans.length) {
    throw new AppError('请逐箱扫描要出库的来源条码', 400, 'SCANS_REQUIRED')
  }
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, {
      table: 'stock_outbound_orders', id,
      columns: 'id, order_no, warehouse_id, warehouse_name, reason_type, remark, status',
      entityName: '其他出库申请单',
    })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '其他出库申请单')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(row.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与该出库单仓库不一致，禁止跨仓执行', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'stock_outbound.execute',
      userId: operator?.userId ?? null,
      resourceType: 'stock_outbound_order',
      resourceId: id,
      intent: outboundScanIntent(scans),
    })
    if (requestState.replay) {
      await conn.commit()
      return requestState.responseData
    }
    if (Number(row.status) !== 2) {
      throw new AppError(Number(row.status) === 3 ? '该其他出库单已完成' : '只有待出库状态的其他出库单可以扫码执行', 409)
    }

    const [items] = await conn.query(
      'SELECT * FROM stock_outbound_order_items WHERE order_id = ? ORDER BY id ASC FOR UPDATE',
      [id],
    )
    if (!items.length) throw new AppError('其他出库单无商品明细', 400)
    const itemMap = new Map(items.map(it => [Number(it.id), it]))

    const scansByItem = new Map()
    const scanPrecisionChecks = []
    for (const s of scans) {
      const itemId = Number(s.itemId)
      const item = itemMap.get(itemId)
      if (!item) throw new AppError(`出库明细 #${itemId} 不属于本单`, 400)
      const rawQty = Number(s.qty)
      assertQtyScale(rawQty, '扫码出库数量')
      if (!(rawQty > 0)) throw new AppError('扫码出库数量必须大于 0', 400)
      scanPrecisionChecks.push({ productId: Number(item.product_id), qty: rawQty, label: '扫码出库数量' })
      const list = scansByItem.get(itemId) || []
      list.push({ containerId: Number(s.containerId), qty: roundQty(rawQty) })
      scansByItem.set(itemId, list)
    }
    await assertQtyPrecision(conn, scanPrecisionChecks)
    for (const item of items) {
      const itemScans = scansByItem.get(Number(item.id)) || []
      const sum = roundQty(itemScans.reduce((acc, s) => acc + s.qty, 0))
      const reqQty = roundQty(Number(item.required_qty))
      if (Math.abs(sum - reqQty) > 1e-6) {
        throw new AppError(`商品「${item.product_name}」扫码数量 ${sum} 与申请量 ${reqQty} 不一致，请核对后再确认`, 400, 'SCAN_QTY_MISMATCH')
      }
    }

    // 统一加锁顺序：按 product_id 升序先锁 inventory_stock 维度
    const lockProductIds = [...new Set(items.map(it => Number(it.product_id)))].sort((a, b) => a - b)
    for (const pid of lockProductIds) {
      await lockStockDimension(conn, pid, Number(row.warehouse_id))
    }

    const scanInsertRows = []
    // 同一箱可对应多行。实扣按行留痕，标签只用整单扣完后的余量。
    const reprintTargets = new Map()
    for (const item of items) {
      const itemScans = scansByItem.get(Number(item.id)) || []
      const { before, after, primaryDeductContainerId, deducted } = await deductFromSpecificContainers(conn, {
        productId: Number(item.product_id),
        productName: item.product_name,
        warehouseId: Number(row.warehouse_id),
        allocations: itemScans,
        respectReserved: true,
      })
      for (const d of deducted) {
        scanInsertRows.push([
          id, Number(item.id), d.containerId, d.barcode, d.taken, d.remainingAfter,
          deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
        ])
        if (Number(d.remainingAfter) > 0) {
          reprintTargets.set(d.containerId, {
            containerId: d.containerId,
            barcode: d.barcode,
            containerType: d.containerType,
            qty: d.remainingAfter,
            productName: item.product_name,
            requestPurpose: 'reprint',
            jobUniqueKey: `stock_outbound_${id}_${item.id}_${d.containerId}_${d.remainingAfter}`,
          })
        } else {
          reprintTargets.delete(d.containerId)
        }
      }
      await conn.query(
        'UPDATE stock_outbound_order_items SET executed_qty = ? WHERE id = ?',
        [roundQty(Number(item.required_qty)), item.id],
      )
      await writeInventoryLog(conn, {
        moveType: MOVE_TYPE.MANUAL_OUT,
        type: 2,
        productId: Number(item.product_id),
        warehouseId: Number(row.warehouse_id),
        supplierId: item.supplier_id || null,
        quantity: roundQty(Number(item.required_qty)),
        beforeQty: before,
        afterQty: after,
        unitPrice: item.unit_price != null ? Number(item.unit_price) : null,
        refType: 'stock_outbound',
        refId: id,
        refNo: row.order_no,
        containerId: primaryDeductContainerId,
        sourceType: SOURCE_TYPE.MANUAL,
        sourceRefId: id,
        remark: `${REASON_LABELS[row.reason_type] || '其他出库'} ${row.order_no}${row.remark ? `：${row.remark}` : ''}`,
        operatorId: operator?.userId ?? null,
        operatorName: operator?.realName ?? null,
      })
    }

    if (scanInsertRows.length) {
      await conn.query(
        `INSERT INTO stock_outbound_order_scans
           (order_id, item_id, container_id, barcode, deducted_qty, remaining_after, device_id, scanned_by, scanned_by_name)
         VALUES ?`,
        [scanInsertRows],
      )
    }
    let printJobIds = []
    if (reprintTargets.size) {
      const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
      const printRes = await enqueueQtyChangedContainerLabels({
        conn,
        warehouseId: Number(row.warehouse_id),
        createdBy: operator?.userId ?? null,
        containers: [...reprintTargets.values()],
      })
      const createdPrintIds = Array.isArray(printRes?.printJobIds) ? printRes.printJobIds : (Array.isArray(printRes?.jobIds) ? printRes.jobIds : [])
      if (createdPrintIds.length) printJobIds = createdPrintIds
    }

    await compareAndSetStatus(conn, {
      table: 'stock_outbound_orders',
      id,
      fromStatus: 2,
      toStatus: 3,
      entityName: '其他出库申请单',
      extraSet: {
        executed_by: operator?.userId ?? null,
        executed_by_name: operator?.realName ?? null,
        executed_at: new Date(),
        device_id: deviceId ?? null,
      },
    })

    const result = { id: Number(id), orderNo: row.order_no, status: 3, printJobIds }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '其他出库已完成',
      resourceType: 'stock_outbound_order',
      resourceId: id,
    })
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const pid of lockProductIds) {
        notifyFulfillment('stock', `${pid}:${Number(row.warehouse_id)}`)
      }
    } catch { /* 履约刷新不阻断已提交出库 */ }
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  findAll,
  listPendingForPda,
  findById,
  create,
  submitOrder,
  cancelOrder,
  executeByPda,
}
