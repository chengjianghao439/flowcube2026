const handlingGuards = require('../disposal/disposal.handling.target-guards')
const { planTaskDeductions } = require('./warehouse-tasks.shipment-picks')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const { commitFulfillment } = require('../fulfillment/fulfillment.refresh')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { moveStock, MOVE_TYPE } = require('../../engine/inventoryEngine')
const { unlockContainersByTask } = require('../../engine/containerEngine')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { isValidTransition, assertWarehouseTaskAction } = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('./warehouse-task-events.service')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { assertCreditWithinLimit } = require('../sale/sale.credit')
const { assertTaskDirectWaybillClosure } = require('../logistics/logistics.direct-closure')
const { resolveShipStrategy, assertShipSourceIdentity } = require('./strategies/ship-strategies')
const {
  logSideEffectFailure,
  assertTaskPickScanClosure,
  assertSaleReturnReverseClosure,
  assertTaskCheckScanClosure,
  assertTaskPackagingClosure,
  assertTaskPackagePrintClosure,
  assertTaskShipPhotoClosure,
  assertTaskReturnBoxVerificationClosure,
  assertTaskScope,
} = require('./warehouse-tasks.helpers')
const { findById } = require('./warehouse-tasks.query')
const { peekPurchaseReturn, lockPurchaseReturn, readPurchaseReturnSources } = require('../returns/returns.purchase-lock')

/**
 * 调用方持有事务。仓库扣库存和更新任务，销售与退货命令回写各自单据。
 * 仓库出库回执最后写入，仍由公开 ship 入口提交。
 */
async function shipWithinTransaction(conn, id, operator, saleData, { requestKey, scopeWarehouseIds = null, pdaWarehouseId = null, taskIdentity, purchaseReturnIdentity } = {}) {
  const saleOrderId = saleData?.saleOrderId ?? null
  let { warehouseId, items, totalAmount } = saleData || {}
  // The wrapper's early identity check is repeated for direct internal callers;
  // original PO/PR/WT locks and locked task-scope checks remain below.
  if (purchaseReturnIdentity) assertTaskScope(purchaseReturnIdentity, { scopeWarehouseIds, pdaWarehouseId })
  const lockedPurchaseReturn = purchaseReturnIdentity
    ? await lockPurchaseReturn(conn, purchaseReturnIdentity, scopeWarehouseIds, { cashProof: true }) : null

  // 加锁顺序统一为「先销售单、后仓库任务」，与 sale.cancel / requestAdjustment(SO→WT) 一致，
  // 避免 ship(原 WT→SO) 与它们并发同一订单+任务时 ABBA 死锁（审计 P2）。这里只「加锁」拿 SO 快照，
  // SO 的状态校验（已取消/已完成）仍放到 WT 前置校验（拣货退回中/改单中）之后，保持既有错误优先级
  // 不变。只有销售出库有关联销售单；采购退货任务 getShipContext 返回 saleOrderId=null，不锁 SO。
  let saleRow = null
  if (saleOrderId) {
    saleRow = await lockStatusRow(conn, {
      table: 'sale_orders',
      id: saleOrderId,
      columns: 'id, status, order_no, customer_id, total_amount, discount_amount, cash_policy, commercial_model, commercial_revision, warehouse_id, disposal_handling_link_id',
      entityName: '销售单',
    })
  }

  const taskRow = await lockStatusRow(conn, {
    table: 'warehouse_tasks',
    id,
    // sale_order_id 必须取出来：下面的返货出库守卫靠它判断"任务是否被挂上了销售单"。
    // 少了这一列时值是 undefined，而 `undefined != null` 为 false，守卫会**静默失效**——
    // 一旦有人手改了数据，返货就会掉进销售出库分支重算应收（客户被多收一次钱）。
    columns: 'id, task_no, task_type, status, return_id, sale_order_id, cancel_requested_at, adjustment_requested_at, shortage_reported_at, warehouse_id',
    entityName: '仓库任务',
  })
  // 出库是最重的库存动作：限仓用户只能出本仓任务；PDA 设备绑定仓库必须与任务仓库一致
  assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
  assertShipSourceIdentity({ taskRow, taskIdentity, saleRow, lockedPurchaseReturn })
  const handlingLink = saleRow ? await handlingGuards.readLink(conn, saleRow, 'sale_order', scopeWarehouseIds) : null
  if (handlingLink) handlingGuards.assertWarehouse(handlingLink, taskRow.warehouse_id)
  if (taskRow.cancel_requested_at) {
    throw new AppError('该任务正在拣货退回中，不可出库', 409)
  }
  if (taskRow.adjustment_requested_at) {
    throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
  }
  const requestState = await beginResourceOperationRequest(conn, {
    requestKey,
    action: 'warehouse.ship',
    userId: operator?.userId ?? null,
    resourceType: 'warehouse_task',
    resourceId: id,
  })
  if (requestState.replay) {
    return requestState.responseData
  }

  const rule = assertWarehouseTaskAction('ship', taskRow.status)
  // 保留 PO→PR→WT 锁序，等任务锁和成功重放检查后才读历史来源，不在等待 WT 前建立快照。
  if (lockedPurchaseReturn?.po) await readPurchaseReturnSources(conn, lockedPurchaseReturn.po.id)
  if (!isValidTransition(taskRow.status, rule.toStatus)) throw new AppError(`非法状态迁移：${taskRow.status} → ${rule.toStatus}`, 400)
  const strategy = resolveShipStrategy(taskRow, saleRow)
  if (handlingLink) {
    const current = await handlingGuards.saleShipContext(conn, saleRow, taskRow, handlingLink)
    warehouseId = current.warehouseId
    items = current.items
    totalAmount = current.totalAmount
  }
  let commercialShipment = null
  if (strategy.isCommercialKit) {
    if (Number(taskRow.sale_order_id)!==Number(saleRow.id)) throw new AppError('商业出库任务归属不符',409,'SALE_COMMERCIAL_SOURCE_INVALID')
    commercialShipment = await require('../sale/sale.commercial-money').prepareShipment(conn,taskRow,saleRow)
    items = commercialShipment.items
    warehouseId = Number(taskRow.warehouse_id)
  }

  if (strategy.isPurchaseReturn) {
    const context = await getLockedPurchaseReturnShipContext(conn, taskRow, lockedPurchaseReturn)
    warehouseId = context.warehouseId
    items = context.items
    totalAmount = context.totalAmount
  }

  {
    const [shipmentRows] = await conn.query('SELECT id,product_id,product_name,picked_qty,sale_return_item_id,allow_decimal_qty_snapshot FROM warehouse_task_items WHERE task_id=? ORDER BY id FOR UPDATE', [id])
    if (!strategy.isPurchaseReturn && !commercialShipment && !handlingLink) {
      items = await getLockedSaleShipItems(conn, taskRow, shipmentRows)
      warehouseId = Number(taskRow.warehouse_id)
      totalAmount = saleRow ? Number(saleRow.total_amount) : items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0)
    }
    // 采购退货出库后续需重校 product_items.avg_cost，须在任何 product_items FOR SHARE（含 assertQtyPrecision）
    // 及 inventory_stock 锁之前按 product_id 升序取商品 X 锁，彻底避免并发采退出库 S→X 锁升级死锁。
    if (strategy.needsProductXLockBeforePrecision) {
      const uniquePids = [...new Set([
        ...items.map(it => Number(it.productId)),
        ...shipmentRows.map(it => Number(it.product_id)),
      ].filter(Boolean))].sort((a, b) => a - b)
      if (uniquePids.length) {
        await conn.query('SELECT id FROM product_items WHERE id IN (?) ORDER BY id FOR UPDATE', [uniquePids])
      }
    }
    await assertQtyPrecision(conn, shipmentRows.map(item => ({ productId: item.product_id,
      productName: item.product_name, qty: item.picked_qty, label: '实际出库数量' })))
  }
  const pickScans = await assertTaskPickScanClosure(conn, id, { shipment: true })
  if (strategy.requiresSaleReturnReverseClosure) {
    await assertSaleReturnReverseClosure(conn, id)
  }
  if (strategy.requiresCheckPackPrintWaybillClosure) {
    await assertTaskCheckScanClosure(conn, id)
    await assertTaskPackagingClosure(conn, id, { requireShipVerified: true })
    await assertTaskPackagePrintClosure(conn, id)
    await assertTaskDirectWaybillClosure(conn, id)
  }
  if (strategy.isReturnOut) {
    await assertTaskReturnBoxVerificationClosure(conn, id)
  }
  if (typeof assertTaskShipPhotoClosure === 'function') {
    await assertTaskShipPhotoClosure(conn, id)
  }

  // SO 状态校验：放在任务级前置校验之后，保持「拣货退回中/改单中」优先报错的既有契约；
  // saleRow 已在函数开头 FOR UPDATE 锁定（销售出库才有；采购退货 saleOrderId=null）。
  if (saleRow) {
    if (Number(saleRow.status) === 5) {
      throw new AppError(`关联销售单 ${saleRow.order_no} 已取消，无法继续出库`, 400)
    }
    if (Number(saleRow.status) === 4) {
      throw new AppError(`关联销售单 ${saleRow.order_no} 已完成出库，请勿重复操作`, 400)
    }
  }

  // Ordinary net basis/source lock must precede every stock/container lock.
  const ordinaryReturnContext = saleRow && !strategy.isCommercialKit
    ? await require('../sale/sale.ordinary-return-money').prepareShipment(conn, saleRow) : null

  // 授信硬拦截已前移至「销售单发送库房（sale.service.ship）」之前执行；
  // 订单进入库房并完成拣货、打包、贴单后，PDA 出库确认不再因授信卡死月台。

  // 与占库侧（sale.service.reserveStock）保持同一加锁顺序：moveStock 会对
  // inventory_stock 行加 FOR UPDATE，多个任务并发出库时若商品顺序不一致会互相等待成死锁。
  const shipOrder = planTaskDeductions(items, pickScans)
  for (const item of shipOrder) {
    await moveStock(conn, {
      moveType: MOVE_TYPE.TASK_OUT,
      productId: item.productId,
      productName: item.productName,
      warehouseId,
      qty: item.quantity,
      unitPrice: item.unitPrice,
      refType: 'warehouse_task',
      refId: taskRow.id,
      refNo: taskRow.task_no,
      reservationRefType: strategy.reservationRefType,
      reservationRefId: strategy.reservationRefId,
      operatorId: operator.userId,
      operatorName: operator.realName,
      lockedByTaskId: id,
      pickedContainers: item.pickedContainers,
    })
  }

  if (!strategy.isReturnOut && saleOrderId && !commercialShipment) {
    const { recordShippedWarehouseTask } = require('../sale/sale.shipment-command')
    await recordShippedWarehouseTask(conn, saleOrderId, {
      taskId: Number(id),
      taskNo: taskRow.task_no,
      ordinaryReturnContext,
    })
  }

  // 采购退货出库完成：同步退货单状态 + 冲减应付账款
  if (strategy.isPurchaseReturn && taskRow.return_id) {
    const { syncPurchaseReturnShipped } = require('../returns/returns.shipment-command')
    await syncPurchaseReturnShipped(conn, Number(taskRow.return_id), {
      taskId: Number(id),
      taskNo: taskRow.task_no,
      operator,
      lockedPurchaseReturn,
    })
  }

  // 销售退货返货出库完成：把退货任务收口、必要时把退货单转为已取消（零应收改动）。
  if (strategy.isSaleReturnReverse && taskRow.return_id) {
    const { syncSaleReturnReversedWithinTransaction } = require('../returns/returns.shipment-command')
    await syncSaleReturnReversedWithinTransaction(conn, Number(taskRow.return_id), {
      taskId: Number(id),
      taskNo: taskRow.task_no,
    })
  }

  const shippedAt = new Date()
  await compareAndSetStatus(conn, {
    table: 'warehouse_tasks',
    id,
    fromStatus: taskRow.status,
    toStatus: rule.toStatus,
    entityName: '仓库任务',
    extraSet: {
      shipped_at: shippedAt,
    },
  })

  await unlockContainersByTask(conn, id)

  if (strategy.shouldUpdateSaleCostSnapshot) {
    await require('../sale/sale.shipment-command').snapshotShippedCosts(conn, saleOrderId, warehouseId, items, { taskId: Number(id) })
  }

  if (commercialShipment) {
    await require('../sale/sale.commercial-money').confirmShipment(conn,commercialShipment)
    await require('../sale/sale.shipment-command').recordShippedWarehouseTask(conn,saleOrderId,{taskId:Number(id),taskNo:taskRow.task_no})
  }

  try {
    await recordEvent(conn, {
      taskId: id, taskNo: taskRow.task_no,
      eventType: WT_EVENT.SHIP_DONE,
      fromStatus: taskRow.status,
      toStatus: rule.toStatus,
      operatorId: operator.userId,
      operatorName: operator.realName,
      detail: {
        saleOrderId,
        totalAmount,
        itemCount: items.length,
        isPurchaseReturn: strategy.isPurchaseReturn,
        isSaleReturnReverse: strategy.isSaleReturnReverse,
      },
    })
  } catch (eventErr) {
    logSideEffectFailure('仓库任务事件写入失败：出库完成事件', eventErr, {
      taskId: id,
      taskNo: taskRow.task_no,
      eventType: WT_EVENT.SHIP_DONE,
      saleOrderId,
    })
  }

  const payload = { taskId: id, status: rule.toStatus, shippedAt: shippedAt.toISOString() }
  await completeOperationRequest(conn, requestState, {
    data: payload,
    message: '出库成功',
    resourceType: 'warehouse_task',
    resourceId: id,
  })
  return payload
}

async function ship(id, operator, saleData, { requestKey, scopeWarehouseIds = null, pdaWarehouseId = null, hideCreditAmounts = false } = {}) {
  const conn = await pool.getConnection()
  try {
    // begin前仅定位身份并早核范围；事务内WT锁前不能普通peek建立旧RR快照。
    const [[taskIdentity]] = await conn.query('SELECT id, task_type, return_id, sale_order_id, warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL', [id])
    if (!taskIdentity) throw new AppError('仓库任务不存在', 404)
    assertTaskScope(taskIdentity, { scopeWarehouseIds, pdaWarehouseId })
    const purchaseReturnIdentity = taskIdentity.task_type === 'purchase_return'
      ? await peekPurchaseReturn(conn, taskIdentity.return_id) : null
    if (purchaseReturnIdentity) {
      // 原PR范围仍在锁后重核，早检不能替代准确PO/PR门。
      assertTaskScope({ warehouse_id: purchaseReturnIdentity.warehouse_id }, { scopeWarehouseIds, pdaWarehouseId })
    } else if (!saleData) saleData = { saleOrderId: taskIdentity.sale_order_id }
    if (taskIdentity.task_type !== 'purchase_return' && Number(saleData?.saleOrderId || 0) !== Number(taskIdentity.sale_order_id || 0)) {
      throw new AppError('出库预检与任务销售来源不一致，请刷新后核对', 409, 'SALE_SHIP_SOURCE_CHANGED')
    }
    await conn.beginTransaction()
    const payload = await shipWithinTransaction(conn, id, operator, purchaseReturnIdentity ? null : saleData, { requestKey, scopeWarehouseIds, pdaWarehouseId, hideCreditAmounts, taskIdentity, purchaseReturnIdentity })
    await commitFulfillment(conn, 'warehouse', id)
    return payload
  } catch (e) { await conn.rollback(); throw e }
  finally { conn.release() }
}

async function getLockedSaleShipItems(conn, task, rows) {
  if (!rows.length) throw new AppError('任务无出库明细', 400)
  const reverse = task.task_type === 'sale_return_out'
  const [prices] = reverse
    ? await conn.query('SELECT id, product_id, unit_price FROM sale_return_items WHERE return_id=? ORDER BY id FOR SHARE', [task.return_id])
    : await conn.query('SELECT product_id, unit_price FROM sale_order_items WHERE order_id=? AND warehouse_id=? ORDER BY id FOR SHARE',
      [task.sale_order_id,task.warehouse_id])
  const byKey = new Map()
  for (const row of prices) {
    const key = Number(reverse ? row.id : row.product_id)
    if (byKey.has(key)) throw new AppError('出库明细关联多条销售行，请核对原销售单',409)
    byKey.set(key, row)
  }
  return rows.map(row => {
    const price = byKey.get(Number(reverse ? row.sale_return_item_id : row.product_id))
    if (Number(row.picked_qty) && (!price || Number(price.product_id) !== Number(row.product_id))) {
      throw new AppError('出库任务缺少对应的原单明细，请核对',409,reverse ? 'SALE_RETURN_ITEM_LINK_MISSING' : 'SALE_SHIP_SOURCE_CHANGED')
    }
    return { taskItemId:Number(row.id), productId:Number(row.product_id), productName:row.product_name, quantity:Number(row.picked_qty),
      unitPrice:price?.unit_price == null ? null : Number(price.unit_price) }
  })
}

async function getLockedPurchaseReturnShipContext(conn, taskRow, lockedReturn) {
  const [rows] = await conn.query(
    'SELECT id, purchase_return_item_id, product_id, product_name, picked_qty, required_qty FROM warehouse_task_items WHERE task_id=? ORDER BY id FOR UPDATE', [taskRow.id],
  )
  if (!rows.length) throw new AppError('任务无出库明细', 400)
  const used = new Set()
  const items = rows.map(row => {
    const matches = row.purchase_return_item_id == null
      ? lockedReturn.items.filter(item => Number(item.product_id) === Number(row.product_id))
      : lockedReturn.items.filter(item => Number(item.id) === Number(row.purchase_return_item_id))
    const source = matches.length === 1 ? matches[0] : null
    if (!source || Number(source.product_id) !== Number(row.product_id) || used.has(Number(source.id))
      || Number(row.required_qty) !== Number(source.quantity) || Number(row.picked_qty) !== Number(source.quantity)) {
      throw new AppError('采购退货任务明细关联或数量不一致，请核对原行后重建任务', 409, 'PURCHASE_RETURN_ITEM_LINK_MISSING')
    }
    used.add(Number(source.id))
    return { taskItemId: Number(row.id), productId: Number(row.product_id), productName: row.product_name, quantity: Number(row.picked_qty), unitPrice: Number(source.unit_price) }
  })
  if (used.size !== lockedReturn.items.length) throw new AppError('采购退货任务未覆盖完整原明细，请核对', 409, 'PURCHASE_RETURN_ITEM_LINK_MISSING')
  return { warehouseId: Number(taskRow.warehouse_id), items, totalAmount: items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0) }
}

/**
 * 出库明细的重复放大防线。
 *
 * getShipContext 的结果会被 shipWithinTransaction 逐条 moveStock，所以它的行数必须
 * 严格等于 warehouse_task_items 的行数。一旦 LEFT JOIN 因关联键不唯一而放大，
 * 同一批货会被扣减多次且全程无报错（审计 P0-5）。宁可拒绝出库，也不能静默多扣库存。
 */
async function assertNoShipItemFanout(taskId, joinedCount) {
  const [[{ taskItemCount }]] = await pool.query(
    'SELECT COUNT(*) AS taskItemCount FROM warehouse_task_items WHERE task_id = ?',
    [taskId],
  )
  if (joinedCount !== Number(taskItemCount)) {
    throw new AppError(
      `出库明细异常：任务有 ${taskItemCount} 条商品明细，关联单据后得到 ${joinedCount} 条，` +
      '可能存在重复商品行，已阻止出库以免重复扣减库存，请联系管理员核查',
      409,
    )
  }
}

async function getShipContext(taskId) {
  const task = await findById(taskId)

  if (task.taskType === 'purchase_return') {
    // 行级关联（迁移 247，2026-09-18 审计 P1-18）：出库必须按「任务明细行 → 退货明细行」精确取单价。
    // 原先按 `pri.return_id = ? AND pri.product_id = wti.product_id` 关联：同一退货单里同商品有两行时
    // LEFT JOIN 放大成 2 行，assertNoShipItemFanout 抛 409 → 出库被**永久卡死**（库存与应付永不冲减）。
    // 现在的关联键 wti.purchase_return_item_id 唯一，不会放大。
    // 历史任务没有该列（迁移前建的）时，只在该商品于本退货单内**唯一**的情况下回退到 product_id 关联；
    // 同商品多行的历史任务保持无法解析，由下面显式报错要求人工核对——绝不用「随便挑一行」蒙过去。
    const [wmsItems] = await pool.query(
      `SELECT wti.product_id, wti.product_name, wti.picked_qty,
              COALESCE(pri.unit_price, legacy.unit_price) AS unit_price,
              (pri.id IS NULL AND legacy.unit_price IS NULL AND wti.picked_qty <> 0) AS link_missing
         FROM warehouse_task_items wti
         LEFT JOIN purchase_return_items pri ON pri.id = wti.purchase_return_item_id
         LEFT JOIN (
           SELECT product_id, MIN(unit_price) AS unit_price, COUNT(*) AS line_count
             FROM purchase_return_items
            WHERE return_id = ?
            GROUP BY product_id
         ) legacy
           ON wti.purchase_return_item_id IS NULL
          AND legacy.product_id = wti.product_id
          AND legacy.line_count = 1
        WHERE wti.task_id = ?`,
      [task.returnId, taskId],
    )
    if (!wmsItems.length) throw new AppError('任务无出库明细', 400)
    await assertNoShipItemFanout(taskId, wmsItems.length)
    if (wmsItems.some(i => Number(i.link_missing) === 1)) {
      throw new AppError(
        '该退货任务缺少行级关联（多为迁移 247 之前创建的历史任务，且该商品在退货单内有多行），'
        + '无法确定各行的退货单价。请核对该退货单明细后重建任务，或联系管理员处理。',
        409,
        'PURCHASE_RETURN_ITEM_LINK_MISSING',
      )
    }
    return {
      saleOrderId: null,
      warehouseId: task.warehouseId,
      totalAmount: wmsItems.reduce((sum, i) => sum + Number(i.picked_qty) * Number(i.unit_price || 0), 0),
      customerName: null,
      items: wmsItems.map(i => ({
        productId: i.product_id,
        productName: i.product_name,
        quantity: Number(i.picked_qty),
        unitPrice: i.unit_price != null ? Number(i.unit_price) : null,
      })),
    }
  }

  if (task.taskType === 'sale_return_out') {
    // 返货出库（任务 1 第二期）：sale_order_id 恒为 NULL，不能走下面的销售单分支
    // （那会以「关联销售单不存在」404 把返货卡死），也不能碰任何应收。
    //
    // 单价按行级关联（迁移 262 的 sale_return_item_id）从 sale_return_items 取，理由同采购退货：
    // 按 (return_id, product_id) 关联时同一退货单内同商品多行会 JOIN 放大，assertNoShipItemFanout
    // 抛 409 把出库永久卡死。该类型是本次新增，不存在"迁移前的历史任务"，故没有 legacy 回退分支；
    // 缺关联只可能是数据被改过，直接拒绝并要求人工核查，绝不"随便挑一行"蒙过去。
    const [wmsItems] = await pool.query(
      `SELECT wti.product_id, wti.product_name, wti.picked_qty,
              sri.unit_price,
              (wti.sale_return_item_id IS NULL AND wti.picked_qty <> 0) AS link_missing
         FROM warehouse_task_items wti
         LEFT JOIN sale_return_items sri ON sri.id = wti.sale_return_item_id
        WHERE wti.task_id = ?`,
      [taskId],
    )
    if (!wmsItems.length) throw new AppError('任务无出库明细', 400)
    await assertNoShipItemFanout(taskId, wmsItems.length)
    if (wmsItems.some(i => Number(i.link_missing) === 1)) {
      throw new AppError(
        '返货出库任务缺少退货明细行关联，无法确定退货单价，请联系管理员核查后重建任务',
        409,
        'SALE_RETURN_ITEM_LINK_MISSING',
      )
    }
    return {
      saleOrderId: null,
      warehouseId: task.warehouseId,
      totalAmount: wmsItems.reduce((sum, i) => sum + Number(i.picked_qty) * Number(i.unit_price || 0), 0),
      // 返货的对手方是退货单上的客户，但出库不写任何单据/账款，ship 不需要客户名
      customerName: null,
      items: wmsItems.map(i => ({
        productId: i.product_id,
        productName: i.product_name,
        quantity: Number(i.picked_qty),
        unitPrice: i.unit_price != null ? Number(i.unit_price) : null,
      })),
    }
  }

  const [[saleOrder]] = await pool.query(
    'SELECT id, order_no, status, warehouse_id, total_amount, customer_name FROM sale_orders WHERE id=?',
    [task.saleOrderId],
  )
  if (!saleOrder) throw new AppError('关联销售单不存在', 404)

  // JOIN 必须带仓库维度：sale_order_items 自迁移 123 起是「行级发货仓库」模型，同一商品
  // 从多个仓库发货会产生多行且 product_id 相同（分仓订单的正常用法，不是脏数据）。
  // 只按 product_id 关联时，一行 warehouse_task_items 会匹配出 N 行，下游对同一批货
  // 调用 N 次 moveStock，库存被扣 N 倍。取本任务自己的仓库，与 syncShipped 回写
  // shipped_qty 的定位口径保持一致（审计 P0-5）。
  const [wmsItems] = await pool.query(
    `SELECT wti.product_id, wti.product_name, wti.picked_qty, soi.unit_price
     FROM warehouse_task_items wti
     LEFT JOIN sale_order_items soi
       ON soi.order_id = ? AND soi.product_id = wti.product_id AND soi.warehouse_id = ?
     WHERE wti.task_id = ?`,
    [saleOrder.id, task.warehouseId, taskId],
  )
  if (!wmsItems.length) throw new AppError('任务无出库明细', 400)
  await assertNoShipItemFanout(taskId, wmsItems.length)

  return {
    saleOrderId: saleOrder.id,
    orderNo: saleOrder.order_no,
    // 分仓：从任务自己的仓库扣库存，不再用整单头仓库
    warehouseId: task.warehouseId,
    totalAmount: Number(saleOrder.total_amount),
    customerName: saleOrder.customer_name,
    items: wmsItems.map(i => ({
      productId: i.product_id,
      productName: i.product_name,
      quantity: Number(i.picked_qty),
      unitPrice: i.unit_price != null ? Number(i.unit_price) : null,
    })),
  }
}

/**
 * 退货出库（采购退货 / 销售退货返货）逐箱实物条码核对（幂等持久化）：
 * 每次扫码核对校验条码属于本任务锁定的容器，并落库到 warehouse_task_return_verifications。
 */
async function verifyReturnBarcode(taskId, { barcode }, operator, { scopeWarehouseIds = null, pdaWarehouseId = null, deviceId = null } = {}) {
  const cleanCode = String(barcode || '').trim().toUpperCase()
  if (!cleanCode) throw new AppError('请扫描实物条码', 400, 'RETURN_BARCODE_REQUIRED')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'warehouse_tasks',
      id: taskId,
      columns: 'id, task_no, task_type, status, warehouse_id, cancel_requested_at, adjustment_requested_at',
      entityName: '仓库任务',
    })
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
    if (taskRow.task_type !== 'purchase_return' && taskRow.task_type !== 'sale_return_out') {
      throw new AppError('仅退货出库任务支持逐箱实物核对', 400, 'NOT_RETURN_OUT_TASK')
    }
    if (taskRow.cancel_requested_at) {
      throw new AppError('该退货任务正在取消退回中，不可核对出库', 409)
    }
    if (taskRow.adjustment_requested_at) {
      throw new AppError('该退货任务改单挂起中，请先完成改单确认', 409)
    }
    if (Number(taskRow.status) !== 6) {
      throw new AppError('仅待出库状态的退货任务可核对实物条码', 409, 'TASK_NOT_SHIPPING')
    }

    const [lockedRows] = await conn.query(
      `SELECT id, barcode
         FROM inventory_containers
        WHERE locked_by_task_id = ? AND deleted_at IS NULL
        ORDER BY id ASC
        FOR SHARE`,
      [taskId],
    )
    const hit = lockedRows.find(r => String(r.barcode || '').trim().toUpperCase() === cleanCode)
    if (!hit) {
      throw new AppError(`条码 ${String(barcode || '').trim()} 不属于本退货任务，请核对实物后重扫`, 400, 'RETURN_BARCODE_MISMATCH')
    }

    await conn.query(
      `INSERT IGNORE INTO warehouse_task_return_verifications
         (task_id, container_id, barcode, device_id, verified_by, verified_by_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [taskId, Number(hit.id), hit.barcode, deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null],
    )

    const [verifiedRows] = await conn.query(
      `SELECT barcode
         FROM warehouse_task_return_verifications
        WHERE task_id = ?
        ORDER BY id ASC`,
      [taskId],
    )
    const lockedBarcodes = lockedRows.map(r => String(r.barcode)).filter(Boolean)
    const verifiedBarcodes = verifiedRows.map(r => String(r.barcode)).filter(Boolean)
    const verifiedSet = new Set(verifiedBarcodes.map(b => b.toUpperCase()))
    const allVerified = lockedBarcodes.every(b => verifiedSet.has(b.toUpperCase()))
    await conn.commit()
    return {
      taskId: Number(taskId),
      containerId: Number(hit.id),
      barcode: hit.barcode,
      lockedBarcodes,
      verifiedBarcodes,
      verifiedCount: verifiedBarcodes.length,
      totalCount: lockedBarcodes.length,
      allVerified,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  ship,
  shipWithinTransaction,
  getShipContext,
  assertCreditWithinLimit,
  verifyReturnBarcode,
}
