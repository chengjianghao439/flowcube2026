const { roundQty } = require('../../utils/unitConversion')
const { assertQtyPrecision } = require('../../utils/qtyPrecision')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { createContainer, syncStockFromContainers, lockStockDimension, SOURCE_TYPE, CONTAINER_STATUS } = require('../../engine/containerEngine')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { assertInScope } = require('../../utils/warehouseScope')
const { findExactProductForScan } = require('../products/products.scan')
const { queueReturnLabels } = require('./return-tasks.labels')
const { receiveIntent, checkIntent, putawayIntent } = require('./return-tasks.intent')

const PENDING_QA = 5
const REJECTED = CONTAINER_STATUS.REJECTED

const { RT_STATUS } = require('../../constants/returnTaskStatus')
const RT_STATUS_NAME = { 1: '待收货', 2: '收货中', 3: '待质检', 4: '待上架', 5: '已完成', 6: '已取消', 7: '反向处理中' }

/**
 * PDA 设备绑定仓库与退货任务仓库一致性校验（与收货上架 inbound putaway 同口径）：
 * 绑定 A 仓的设备不得对 B 仓退货任务收货/质检/上架（这些都是写操作，会在别仓建容器/质检/入库）。
 * 退货仓库作业必须有设备仓库，未绑定设备不能退化为不限仓。
 */
function assertPdaWarehouse(pdaWarehouseId, taskWarehouseId) {
  if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法执行退货作业', 403, 'PDA_WAREHOUSE_REQUIRED')
  if (Number(pdaWarehouseId) !== Number(taskWarehouseId)) {
    throw new AppError('当前设备绑定仓库与该退货任务所属仓库不一致，无法操作', 403)
  }
}

async function genTaskNo(conn) {
  return generateDailyCode(conn, 'RT', 'return_tasks', 'task_no')
}

const RT_TRANSITIONS = {
  [RT_STATUS.PENDING_RECEIVE]: [RT_STATUS.RECEIVING, RT_STATUS.CANCELLED],
  [RT_STATUS.RECEIVING]: [RT_STATUS.PENDING_CHECK, RT_STATUS.CANCELLED],
  [RT_STATUS.PENDING_CHECK]: [RT_STATUS.PENDING_PUTAWAY, RT_STATUS.CANCELLED],
  [RT_STATUS.PENDING_PUTAWAY]: [RT_STATUS.COMPLETED, RT_STATUS.CANCELLED, RT_STATUS.REVERSING],
  [RT_STATUS.COMPLETED]: [],
  [RT_STATUS.CANCELLED]: [],
  // 反向处理中只能走向已取消：货已被返货出库单取走，任务不可能再"正常完成"
  [RT_STATUS.REVERSING]: [RT_STATUS.CANCELLED],
}

function isValidTransition(from, to) {
  return (RT_TRANSITIONS[from] || []).includes(to)
}

// ─── 查询 PDA 待处理退货任务 ──────────────────────────────────────────
/** PDA 队列只能读取设备仓且须通过当前用户范围校验。 */
async function findPdaTasks(warehouseId, scopeWarehouseIds = null) {
  assertPdaWarehouse(warehouseId, warehouseId)
  assertInScope(scopeWarehouseIds, warehouseId, '退货任务')
  const conds = ['rt.deleted_at IS NULL', 'rt.submitted_at IS NOT NULL', 'rt.status IN (1, 2, 3, 4)']
  const params = []
  if (warehouseId) {
    conds.push('rt.warehouse_id = ?')
    params.push(warehouseId)
  }
  const [rows] = await pool.query(
    `SELECT rt.*,
            MAX(sr.remark) AS return_remark,
            COUNT(rti.id) AS item_count,
            MIN(rti.product_name) AS first_product_name,
            COALESCE(SUM(rti.expected_qty), 0) AS total_expected,
            COALESCE(SUM(rti.received_qty), 0) AS total_received,
            COALESCE(SUM(rti.checked_qty), 0) AS total_checked,
            COALESCE(SUM(rti.rejected_qty), 0) AS total_rejected,
            COALESCE(SUM(rti.putaway_qty), 0) AS total_putaway
       FROM return_tasks rt
       LEFT JOIN sale_returns sr ON sr.id = rt.return_id AND rt.return_type = 'sale'
       LEFT JOIN return_task_items rti ON rti.task_id = rt.id
      WHERE ${conds.join(' AND ')}
      GROUP BY rt.id
      ORDER BY rt.created_at DESC`,
    params,
  )
  return rows.map((row) => ({
    ...fmt(row),
    remark: row.return_remark || null,
    itemCount: Number(row.item_count || 0),
    firstProductName: row.first_product_name || null,
    totalExpected: roundQty(Number(row.total_expected || 0)),
    totalReceived: roundQty(Number(row.total_received || 0)),
    totalChecked: roundQty(Number(row.total_checked || 0)),
    totalRejected: roundQty(Number(row.total_rejected || 0)),
    totalPutaway: roundQty(Number(row.total_putaway || 0)),
  }))
}

async function findById(id, scopeWarehouseIds = null) {
  const [[row]] = await pool.query(
    'SELECT * FROM return_tasks WHERE id = ? AND deleted_at IS NULL',
    [id],
  )
  if (!row) throw new AppError('退货任务不存在', 404)
  assertInScope(scopeWarehouseIds, row.warehouse_id, '退货任务')
  const [items] = await pool.query(
    `SELECT rti.*, p.barcode AS product_barcode, p.article_number, p.spec, p.color,
            pu.unit_name AS box_unit, pu.conversion_rate AS box_rate
       FROM return_task_items rti
       JOIN product_items p ON p.id = rti.product_id
       LEFT JOIN product_units pu ON pu.id = (
         SELECT pu2.id FROM product_units pu2
          WHERE pu2.product_id = rti.product_id AND pu2.is_base = 0 AND pu2.is_active = 1
          ORDER BY pu2.sort_order, pu2.id LIMIT 1)
      WHERE rti.task_id = ? ORDER BY rti.id`,
    [id],
  )
  const [rejectedContainers] = await pool.query(
    `SELECT c.id, c.barcode, c.remaining_qty, c.product_id, p.name AS product_name
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     WHERE c.source_ref_type = 'sale_return' AND c.source_ref_id = ? AND c.status = ?
       AND c.warehouse_id = ? AND c.transfer_order_id IS NULL AND c.deleted_at IS NULL
     ORDER BY c.id`,
    [id, REJECTED, row.warehouse_id],
  )
  const [pendingPutawayContainers] = await pool.query(
    `SELECT c.id, c.barcode, c.remaining_qty, c.product_id, p.name AS product_name
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     WHERE c.source_ref_type = 'sale_return' AND c.source_ref_id = ? AND c.status = ?
       AND c.warehouse_id = ? AND c.transfer_order_id IS NULL
       AND c.deleted_at IS NULL AND c.remaining_qty > 0
     ORDER BY c.id`,
    [id, CONTAINER_STATUS.PENDING_PUTAWAY, row.warehouse_id],
  )
  const [awaitingPrintRows] = await pool.query(
    `SELECT j.id
       FROM print_jobs j
       INNER JOIN inventory_containers c
         ON j.ref_type = 'inventory_container'
        AND j.ref_id = c.id
      WHERE c.source_ref_type = 'sale_return'
        AND c.source_ref_id = ?
        AND c.warehouse_id = ? AND c.transfer_order_id IS NULL
        AND c.deleted_at IS NULL
        AND j.warehouse_id = c.warehouse_id
        AND j.status = 4
      ORDER BY j.id ASC`,
    [id, row.warehouse_id],
  )
  return {
    ...fmt(row),
    items: items.map(fmtItem),
    awaitingPrintJobIds: awaitingPrintRows.map(r => Number(r.id)),
    pendingPutawayContainers: pendingPutawayContainers.map(r => ({
      id: Number(r.id), barcode: r.barcode, qty: Number(r.remaining_qty),
      productId: Number(r.product_id), productName: r.product_name,
    })),
    rejectedContainers: rejectedContainers.map(r => ({
      id: Number(r.id), barcode: r.barcode, qty: Number(r.remaining_qty),
      productId: Number(r.product_id), productName: r.product_name,
    })),
  }
}

// ─── 创建（由 confirmSR 调用）─────────────────────────────────────────
async function create(conn, { returnId, returnNo, returnType, warehouseId, warehouseName, partyName, items }) {
  await assertQtyPrecision(conn, items.map(item => ({productId:item.productId,qty:item.quantity,label:'退货任务数量'})))
  const taskNo = await genTaskNo(conn)
  const [r] = await conn.query(
    `INSERT INTO return_tasks (task_no, return_type, return_id, return_no, warehouse_id, warehouse_name, party_name, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [taskNo, returnType, returnId, returnNo, warehouseId, warehouseName, partyName],
  )
  for (const item of items) {
    await conn.query(
      `INSERT INTO return_task_items (task_id, return_item_id, product_id, product_code, product_name, unit, expected_qty)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [r.insertId, item.returnItemId || null, item.productId, item.productCode, item.productName, item.unit, item.quantity],
    )
  }
  return { taskId: r.insertId, taskNo }
}

// ─── 提交到 PDA ──────────────────────────────────────────────────────
async function submitWithinTransaction(conn, id, operator, scopeWarehouseIds = null) {
  const row = await lockStatusRow(conn, {
    table: 'return_tasks', id,
    columns: 'id, task_no, status, submitted_at, warehouse_id',
    entityName: '退货任务',
  })
  assertInScope(scopeWarehouseIds, row.warehouse_id, '退货任务')
  if (Number(row.status) !== RT_STATUS.PENDING_RECEIVE) throw new AppError('只有待收货状态可以提交到 PDA', 400)
  if (row.submitted_at) throw new AppError('任务已提交，无需重复提交', 400)
  await conn.query(
    'UPDATE return_tasks SET submitted_at = NOW(), submitted_by = ?, submitted_by_name = ? WHERE id = ?',
    [operator.userId, operator.realName, id],
  )
}

async function submit(id, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await submitWithinTransaction(conn, id, operator, scopeWarehouseIds)
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
  return findById(id, scopeWarehouseIds)
}

// 同秒可能连续作业多批，按本次实际生成的容器记录批次，不用时间戳猜测新批次的边界。
async function recordReturnSubmission(conn, task, submission, containers, userId) {
  const { RETURN_EVENT, record } = require('../returns/return-events.service')
  const { getRequestId } = require('../../utils/requestContext')
  const receiving = submission.packageCount != null
  await record(conn, {
    returnType: 'sale',
    returnId: task.return_id,
    returnNo: task.return_no,
    eventType: receiving ? RETURN_EVENT.RECEIVE_RECORDED : RETURN_EVENT.CHECK_RECORDED,
    title: receiving ? '退货收货已登记' : '退货质检已登记',
    description: receiving
      ? `${task.task_no} 收货 ${submission.packageCount} 箱，共 ${submission.totalQty}`
      : `${task.task_no} 质检合格 ${submission.passedQty}，不合格 ${submission.rejectedQty}`,
    operatorId: userId,
    requestId: getRequestId(),
    payload: { ...submission, containerIds: containers.map(c => Number(c.containerId)) },
  })
}

// 30 秒内同任务同商品，收货比总量和箱数，质检分别比合格与不合格的数量和箱数。
// 仓库范围检查可能已建立旧快照，等到任务锁后必须当前读，才能看见另一设备刚提交的批次。
async function detectDuplicateReturnSubmit(conn, task, submission) {
  const { taskId, productId } = submission
  const receiving = submission.packageCount != null
  const statuses = receiving ? [PENDING_QA] : [CONTAINER_STATUS.PENDING_PUTAWAY, REJECTED]
  const [recent] = await conn.query(
    `SELECT id, status, initial_qty, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS seconds_ago, created_at
       FROM inventory_containers
      WHERE source_ref_type = 'sale_return' AND source_ref_id = ? AND product_id = ?
        AND status IN (?) AND deleted_at IS NULL AND transfer_order_id IS NULL
        AND created_at >= DATE_SUB(NOW(), INTERVAL 30 SECOND)
      ORDER BY created_at DESC, id DESC FOR SHARE`,
    [taskId, productId, statuses],
  )
  if (!recent.length) return null

  const { RETURN_EVENT } = require('../returns/return-events.service')
  const [events] = await conn.query(
    `SELECT payload_json, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS seconds_ago
       FROM return_order_events
      WHERE return_type = 'sale' AND return_id = ? AND event_type = ?
        AND created_at >= DATE_SUB(NOW(), INTERVAL 30 SECOND)
      ORDER BY id DESC FOR SHARE`,
    [task.return_id, receiving ? RETURN_EVENT.RECEIVE_RECORDED : RETURN_EVENT.CHECK_RECORDED],
  )
  const recordedIds = new Set()
  for (const event of events) {
    const previous = typeof event.payload_json === 'string' ? JSON.parse(event.payload_json) : event.payload_json
    if (Number(previous?.taskId) !== Number(taskId) || Number(previous.productId) !== Number(productId)) continue
    if (!Array.isArray(previous.containerIds)) continue
    if (Object.keys(submission).every(key => Number(previous[key]) === Number(submission[key]))) {
      return { secondsAgo: Math.max(1, Number(event.seconds_ago)), packages: previous.containerIds.length }
    }
    for (const id of previous.containerIds) recordedIds.add(Number(id))
  }

  // 老版本没有批次事件，保留其最近同一时间戳的聚合规则，不把新批次混入旧箱。
  const legacy = recent.filter(r => !recordedIds.has(Number(r.id)))
  if (!legacy.length) return null
  const latestTs = new Date(legacy[0].created_at).getTime()
  const batch = legacy.filter(r => Math.abs(new Date(r.created_at).getTime() - latestTs) <= 1000)
  const same = (rows, count, qty) => rows.length === count
    && rows.reduce((sum, r) => sum + Math.round(Number(r.initial_qty) * 100), 0) === Math.round(qty * 100)
  const matches = receiving
    ? same(batch, submission.packageCount, submission.totalQty)
    : same(batch.filter(r => Number(r.status) === CONTAINER_STATUS.PENDING_PUTAWAY), submission.passedCount, submission.passedQty)
      && same(batch.filter(r => Number(r.status) === REJECTED), submission.rejectedCount, submission.rejectedQty)
  return matches ? { secondsAgo: Math.max(1, Number(legacy[0].seconds_ago)), packages: batch.length } : null
}

// ─── PDA 收货（仅点收实收数量，不提前打印标签；待质检合格分箱时再统一打标）────────
async function receive(conn, taskId, { productId, qty = null, packages = null, confirmDuplicate = false, requestKey, userId, pdaWarehouseId = null, scopeWarehouseIds = null }) {
  await assertTaskMoneyScope(conn,taskId,scopeWarehouseIds,pdaWarehouseId)
  await require('../sale/sale.ordinary-return-money').lockReturn(conn,{taskId})
  const taskRow = await lockStatusRow(conn, {
    table: 'return_tasks', id: taskId,
    columns: 'id, task_no, status, return_id, return_no, warehouse_id',
    entityName: '退货任务',
  })
  assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '退货任务')
  assertPdaWarehouse(pdaWarehouseId, taskRow.warehouse_id)
  const effectivePackages = Array.isArray(packages) && packages.length > 0
    ? packages
    : (qty != null ? [{ qty }] : [])
  const requestState = requestKey
    ? await beginResourceOperationRequest(conn, {
      requestKey, action: 'return.receive', userId,
      intent: receiveIntent(productId, effectivePackages),
      resourceType: 'return_task', resourceId: taskId,
    })
    : { enabled: false }
  if (requestState.replay) return requestState.responseData

  if (![1, 2].includes(Number(taskRow.status))) {
    throw new AppError('当前状态不允许收货', 400)
  }

  const [taskItems] = await conn.query(
    'SELECT * FROM return_task_items WHERE task_id = ? AND product_id = ? ORDER BY id FOR UPDATE',
    [taskId, productId],
  )
  if (!taskItems.length) throw new AppError('该商品不在退货任务中', 400)

  if (!effectivePackages.length) throw new AppError('请填写收货数量', 400)

  await assertQtyPrecision(conn, effectivePackages.map((pkg, i) => ({
    productId,
    qty: pkg.qty,
    label: effectivePackages.length > 1 ? `第 ${i + 1} 箱退货收货数量` : '退货收货数量',
  })))
  if (Number(taskRow.status) === 1) {
    await compareAndSetStatus(conn, {
      table: 'return_tasks', id: taskId,
      fromStatus: 1, toStatus: 2, entityName: '退货任务',
    })
  }
  const totalQty = effectivePackages.reduce((s, p) => roundQty(s + Number(p.qty)), 0)
  if (!(totalQty > 0)) throw new AppError('收货数量必须大于 0', 400)
  const submission = { taskId, productId, totalQty, packageCount: effectivePackages.length }
  if (!confirmDuplicate && Number(taskRow.status) === RT_STATUS.RECEIVING) {
    const dup = await detectDuplicateReturnSubmit(conn, taskRow, submission)
    if (dup) {
      throw new AppError(
        `${dup.secondsAgo} 秒前刚登记过相同的退货收货（共 ${totalQty}），疑似重复提交；若确实是另一批实物，请再次提交确认`,
        409,
        'DUPLICATE_SCAN_CONFIRM_REQUIRED',
        { productId, totalQty, packages: dup.packages, secondsAgo: dup.secondsAgo },
      )
    }
  }
  let remaining = totalQty
  const containers = []

  for (const item of taskItems) {
    if (remaining <= 0) break
    const cap = roundQty(Number(item.expected_qty) - Number(item.received_qty))
    if (cap <= 0) continue
    const take = Math.min(remaining, cap)
    await conn.query(
      'UPDATE return_task_items SET received_qty = received_qty + ? WHERE id = ?',
      [take, item.id],
    )
    remaining = roundQty(remaining - take)
  }
  if (remaining > 0) throw new AppError(`收货数量超出应退数量，超出 ${Number(remaining.toFixed(2))}`, 409)

  // 记录待质检池（status=PENDING_QA），供质检守恒扣减与取消作废使用；此阶段不打印标签
  const [[product]] = await conn.query(
    'SELECT code, name, unit FROM product_items WHERE id = ? AND deleted_at IS NULL',
    [productId],
  )
  for (const pkg of effectivePackages) {
    const { containerId: createdContainerId, barcode: newBarcode } = await createContainer(conn, {
      productId,
      productName: product?.name || taskItems[0].product_name,
      warehouseId: Number(taskRow.warehouse_id),
      initialQty: Number(pkg.qty),
      unit: product?.unit || taskItems[0].unit,
      sourceType: SOURCE_TYPE.RETURN,
      sourceRefType: 'sale_return',
      sourceRefId: taskId,
      sourceRefNo: taskRow.task_no,
      containerStatus: PENDING_QA,
      barcodePrefix: 'I',
      remark: `销售退货收货 ${taskRow.task_no}`,
    })
    containers.push({ containerId: createdContainerId, barcode: newBarcode, qty: Number(pkg.qty), status: PENDING_QA })
  }

  await recordReturnSubmission(conn, taskRow, submission, containers, userId)

  // 全部收货完成 → 待质检
  const [currentReceived] = await conn.query(
    'SELECT id,expected_qty,received_qty FROM return_task_items WHERE task_id=? ORDER BY id FOR UPDATE',
    [taskId],
  )
  const stillRemaining=currentReceived.reduce((sum,i)=>sum+Math.round(Number(i.expected_qty)*100)-Math.round(Number(i.received_qty)*100),0) / 100
  if (Number(stillRemaining) <= 0) {
    await compareAndSetStatus(conn, {
      table: 'return_tasks', id: taskId,
      fromStatus: 2, toStatus: 3, entityName: '退货任务',
    })
  }

  const payload = {
    taskId,
    receivedQty: totalQty,
    containers,
    printJobIds: [],
    noPrinterCount: 0,
    status: Number(stillRemaining) <= 0 ? 3 : 2,
  }
  if (requestState.enabled) {
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: `已收货 ${totalQty}`,
      resourceType: 'return_task',
      resourceId: taskId,
    })
  }
  return payload
}

// ─── PDA 质检确认（按合格品分箱建码并打印最终上架标签）──────────────────────
/**
 * 按 productId 从该退货任务下的 PENDING_QA 待质检池扣减本次质检总量（passed + rejected），
 * 再严格按 passedPackages 逐箱生成「待上架(PENDING_PUTAWAY)」容器（每箱 1 个新 I 码），
 * 不合格量单独生成 1 个「不合格(REJECTED)」容器；未检余量继续留在 PENDING_QA，始终守恒。
 */
async function allocateQaContainers(conn, { taskId, taskNo, productId, passedQty, passedPackages = null, rejectedQty }) {
  const passed = roundQty(Number(passedQty) || 0)
  const rejected = roundQty(Number(rejectedQty) || 0)
  const consumeTotal = roundQty(passed + rejected)
  if (consumeTotal <= 0) return { containers: [], printableContainers: [] }

  const effectivePassedPackages = Array.isArray(passedPackages) && passedPackages.length > 0
    ? passedPackages.map(p => ({ qty: roundQty(Number(p.qty)) }))
    : (passed > 0 ? [{ qty: passed }] : [])

  const [qaContainers] = await conn.query(
    `SELECT id, barcode, product_id, warehouse_id, location_id, unit,
            remaining_qty
     FROM inventory_containers
     WHERE source_ref_type = 'sale_return' AND source_ref_id = ? AND status = ? AND product_id = ?
       AND deleted_at IS NULL AND remaining_qty > 0
     ORDER BY id
     FOR UPDATE`,
    [taskId, PENDING_QA, productId],
  )

  const totalQaCents = qaContainers.reduce((s, c) => s + Math.round(Number(c.remaining_qty) * 100), 0)
  if (totalQaCents < Math.round(consumeTotal * 100)) {
    throw new AppError('质检数量超出待质检库存条码的可用数量', 409)
  }

  let toConsume = consumeTotal
  const baseRef = qaContainers[0]
  for (const c of qaContainers) {
    if (toConsume <= 0) break
    const rem = roundQty(Number(c.remaining_qty))
    if (rem <= 0) continue
    const take = Math.min(toConsume, rem)
    const left = roundQty(rem - take)
    if (left <= 0) {
      await conn.query(
        'UPDATE inventory_containers SET remaining_qty = 0, status = ? WHERE id = ?',
        [CONTAINER_STATUS.VOID, c.id],
      )
    } else {
      await conn.query(
        'UPDATE inventory_containers SET remaining_qty = ?, status = ? WHERE id = ?',
        [left, PENDING_QA, c.id],
      )
    }
    toConsume = roundQty(toConsume - take)
  }

  const putawayContainers = []
  for (const pkg of effectivePassedPackages) {
    const created = await createContainer(conn, {
      productId: baseRef.product_id,
      warehouseId: baseRef.warehouse_id,
      initialQty: pkg.qty,
      unit: baseRef.unit,
      sourceType: SOURCE_TYPE.RETURN,
      sourceRefType: 'sale_return',
      sourceRefId: taskId,
      sourceRefNo: taskNo,
      containerStatus: CONTAINER_STATUS.PENDING_PUTAWAY,
      barcodePrefix: 'I',
      remark: `退货质检合格分箱 ${taskNo}`,
    })
    putawayContainers.push({
      containerId: Number(created.containerId),
      barcode: created.barcode,
      qty: pkg.qty,
      status: CONTAINER_STATUS.PENDING_PUTAWAY,
    })
  }

  const rejectedContainers = []
  if (rejected > 0) {
    const created = await createContainer(conn, {
      productId: baseRef.product_id,
      warehouseId: baseRef.warehouse_id,
      initialQty: rejected,
      unit: baseRef.unit,
      sourceType: SOURCE_TYPE.RETURN,
      sourceRefType: 'sale_return',
      sourceRefId: taskId,
      sourceRefNo: taskNo,
      containerStatus: REJECTED,
      barcodePrefix: 'I',
      remark: `退货质检不合格 ${taskNo}`,
    })
    rejectedContainers.push({
      containerId: Number(created.containerId),
      barcode: created.barcode,
      qty: rejected,
      status: REJECTED,
    })
  }

  return {
    containers: [...putawayContainers, ...rejectedContainers],
    printableContainers: putawayContainers,
  }
}

/**
 * 待上架量归零（不合格部分永不计入）时把任务从「待上架」推进到「已完成」并同步退货单。
 * check() 和 putaway() 都可能是"最后一次让任务归零"的那个动作（比如某条明细整行都不合格，
 * 从没有容器进入过待上架状态，putaway() 根本不会被调用），所以两处都要收口检查。
 */
async function tryFinishReturnTaskPutaway(conn, taskId, taskNo, returnId, ordinaryReturnContext=null,commercialReturnContext=null) {
  // Lock complete current RTI facts, not an aggregate over a pre-wait RR snapshot.
  // DECIMAL quantities remain hundredths; integer subtraction cannot leave a floating tail.
  const [currentItems] = await conn.query(
    'SELECT id,checked_qty,rejected_qty,putaway_qty FROM return_task_items WHERE task_id=? ORDER BY id FOR UPDATE',
    [taskId],
  )
  const remaining=currentItems.reduce((sum,i)=>sum+Math.round(Number(i.checked_qty)*100)-Math.round(Number(i.rejected_qty)*100)-Math.round(Number(i.putaway_qty)*100),0) / 100
  if (Number(remaining) > 0) return false

  await compareAndSetStatus(conn, {
    table: 'return_tasks', id: taskId,
    fromStatus: 4, toStatus: 5, entityName: '退货任务',
  })
  if (returnId) {
    const returnSvc = require('../returns/returns-sale.service')
    await returnSvc.syncSaleReturnCompleted(conn, Number(returnId), { taskId, taskNo, ordinaryReturnContext,commercialReturnContext })
  }
  return true
}

async function assertTaskMoneyScope(conn,taskId,scope,pda){
  const [[task]]=await conn.query('SELECT warehouse_id FROM return_tasks WHERE id=? AND deleted_at IS NULL',[taskId])
  if(!task)throw new AppError('退货任务不存在',404)
  assertInScope(scope,task.warehouse_id,'退货任务')
  assertPdaWarehouse(pda,task.warehouse_id)
}

// 全部不合格的质检和最终上架都会回写退货单。与取消同序，先锁退货单，再锁任务。
// 普通净额、套单各自先锁财务来源和退货单。无源或兼容旧单没有上述依据，补锁本单主键。
async function lockReturnForCompletion(conn, taskId) {
  const ordinaryReturnContext = await require('../sale/sale.ordinary-return-money').lockReturn(conn, { taskId })
  const commercialReturnContext = await require('../sale/sale.commercial-returns').lockExecution(conn, taskId)
  if (!ordinaryReturnContext && commercialReturnContext === false) {
    const [[ref]] = await conn.query(
      "SELECT return_id FROM return_tasks WHERE id = ? AND return_type = 'sale' AND deleted_at IS NULL",
      [taskId],
    )
    if (ref?.return_id) await conn.query('SELECT id FROM sale_returns WHERE id = ? FOR UPDATE', [ref.return_id])
  }
  return { ordinaryReturnContext, commercialReturnContext }
}

async function check(conn, taskId, { productId, passedQty = null, passedPackages = null, rejectedQty = 0, confirmDuplicate = false, requestKey, userId, pdaWarehouseId = null, scopeWarehouseIds = null }) {
  await assertTaskMoneyScope(conn,taskId,scopeWarehouseIds,pdaWarehouseId)
  const { ordinaryReturnContext, commercialReturnContext } = await lockReturnForCompletion(conn, taskId)
  const taskRow = await lockStatusRow(conn, {
    table: 'return_tasks', id: taskId,
    // return_id 必须取：整行全部不合格时，本 check() 是唯一让任务归零的动作（putaway 永不被
    // 调用），下面 tryFinishReturnTaskPutaway 靠 taskRow.return_id 触发 syncSaleReturnCompleted。
    // 漏取会让 return_id=undefined → 跳过退货单收口 → return_tasks 已完成而 sale_returns 永卡已确认。
    columns: 'id, task_no, status, return_id, return_no, warehouse_id',
    entityName: '退货任务',
  })
  assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '退货任务')
  assertPdaWarehouse(pdaWarehouseId, taskRow.warehouse_id)
  const requestState = requestKey
    ? await beginResourceOperationRequest(conn, {
      requestKey, action: 'return.check', userId,
      intent: checkIntent({ productId, passedPackages, passedQty, rejectedQty }),
      resourceType: 'return_task', resourceId: taskId,
    })
    : { enabled: false }
  if (requestState.replay) return requestState.responseData

  if (Number(taskRow.status) !== 3) {
    throw new AppError('只有待质检状态可以质检确认', 400)
  }

  const hasPassedPackages = Array.isArray(passedPackages) && passedPackages.length > 0
  let passed = 0
  if (hasPassedPackages) {
    await assertQtyPrecision(conn, [
      ...passedPackages.map((pkg, i) => ({ productId, qty: pkg.qty, label: `第 ${i + 1} 箱合格数量` })),
      { productId, qty: rejectedQty, label: '不合格数量' },
    ])
    passed = passedPackages.reduce((sum, pkg) => roundQty(sum + Number(pkg.qty)), 0)
    if (passedQty != null && Math.abs(roundQty(Number(passedQty)) - passed) > 1e-6) {
      throw new AppError('合格数量与分箱合计不一致', 400)
    }
  } else {
    await assertQtyPrecision(conn, [
      { productId, qty: passedQty ?? 0, label: '合格数量' },
      { productId, qty: rejectedQty, label: '不合格数量' },
    ])
    passed = roundQty(Number(passedQty) || 0)
  }
  const rejected = roundQty(Number(rejectedQty) || 0)
  if (passed < 0 || rejected < 0) throw new AppError('质检数量不能为负数', 400)
  if (passed <= 0 && rejected <= 0) throw new AppError('质检数量必须大于 0', 400)
  const submission = {
    taskId, productId, passedQty: passed, rejectedQty: rejected,
    passedCount: hasPassedPackages ? passedPackages.length : (passed > 0 ? 1 : 0),
    rejectedCount: rejected > 0 ? 1 : 0,
  }
  if (!confirmDuplicate) {
    const dup = await detectDuplicateReturnSubmit(conn, taskRow, submission)
    if (dup) {
      throw new AppError(
        `${dup.secondsAgo} 秒前刚提交过相同的退货质检（共 ${roundQty(passed + rejected)}），疑似重复提交；若确实是另一批实物，请再次提交确认`,
        409,
        'DUPLICATE_SCAN_CONFIRM_REQUIRED',
        { productId, totalQty: roundQty(passed + rejected), packages: dup.packages, secondsAgo: dup.secondsAgo },
      )
    }
  }

  // 按 FIFO 分配质检数量到明细行：checked_qty = 已质检处理量（合格+不合格），rejected_qty 单独记录不合格量
  const [items] = await conn.query(
    'SELECT * FROM return_task_items WHERE task_id = ? AND product_id = ? ORDER BY id FOR UPDATE',
    [taskId, productId],
  )
  let remaining = roundQty(passed + rejected)
  let rejRemaining = rejected
  for (const item of items) {
    if (remaining <= 0) break
    const cap = roundQty(Number(item.received_qty) - Number(item.checked_qty))
    if (cap <= 0) continue
    const take = Math.min(remaining, cap)
    const rejTake = Math.min(rejRemaining, take)
    await conn.query(
      'UPDATE return_task_items SET checked_qty = checked_qty + ?, rejected_qty = rejected_qty + ? WHERE id = ?',
      [take, rejTake, item.id],
    )
    remaining = roundQty(remaining - take)
    rejRemaining = roundQty(rejRemaining - rejTake)
  }
  if (remaining > 0) throw new AppError('质检数量超出已收货数量', 409)

  // 质检确认 → 按合格分箱生成待上架容器，不合格单独归档；仅对合格上架箱入队打印标签
  const { containers, printableContainers } = await allocateQaContainers(conn, {
    taskId,
    taskNo: taskRow.task_no,
    productId,
    passedQty: passed,
    passedPackages: hasPassedPackages ? passedPackages : null,
    rejectedQty: rejected,
  })

  await recordReturnSubmission(conn, taskRow, submission, containers, userId)

  // 全部质检完成 → 待上架
  const [currentChecked] = await conn.query(
    'SELECT id,received_qty,checked_qty FROM return_task_items WHERE task_id=? ORDER BY id FOR UPDATE',
    [taskId],
  )
  const stillRemaining=currentChecked.reduce((sum,i)=>sum+Math.round(Number(i.received_qty)*100)-Math.round(Number(i.checked_qty)*100),0) / 100
  let finalStatus = Number(taskRow.status)
  if (Number(stillRemaining) <= 0) {
    await compareAndSetStatus(conn, {
      table: 'return_tasks', id: taskId,
      fromStatus: 3, toStatus: 4, entityName: '退货任务',
    })
    finalStatus = 4
    // 质检刚完成就顺带检查是否已经不需要任何物理上架（比如整行全部不合格，永远不会有容器进入待上架）
    const finished = await tryFinishReturnTaskPutaway(conn, taskId, taskRow.task_no, taskRow.return_id,ordinaryReturnContext,commercialReturnContext)
    if (finished) finalStatus = 5
  }

  const printing = printableContainers.length > 0
    ? await queueReturnLabels(conn, {
      taskId,
      warehouseId: Number(taskRow.warehouse_id),
      productName: items[0]?.product_name || '退货商品',
      containers: printableContainers,
      userId,
      phase: 'check',
    })
    : { printJobIds: [], noPrinterCount: 0 }
  const payload = { taskId, status: finalStatus, containers, ...printing }
  if (requestState.enabled) {
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: rejected > 0 ? `质检确认 合格${passed} 不合格${rejected}` : `质检确认 ${passed}`,
      resourceType: 'return_task',
      resourceId: taskId,
    })
  }
  return payload
}

// ─── PDA 上架 ────────────────────────────────────────────────────────
// 调拨沿用原退货来源，且在途和待上架都使用状态 4。仅凭退货来源和状态无法判定作业归属。
function assertReturnPutawayContainer(container, warehouseId) {
  if (Number(container.warehouse_id) !== Number(warehouseId)) throw new AppError('库存条码和退货任务不在同一仓库', 400)
  if (container.transfer_order_id != null) throw new AppError('该库存条码正在调拨中，请在调拨任务中办理调入', 409, 'RETURN_CONTAINER_IN_TRANSFER')
  if (Number(container.status) !== CONTAINER_STATUS.PENDING_PUTAWAY) throw new AppError('库存条码不是待上架状态', 400)
}

async function putaway(conn, taskId, { containerId, locationId, deviatedFromSuggestion = false, suggestedLocationCode = null, requestKey, userId, pdaWarehouseId = null, scopeWarehouseIds = null }) {
  await assertTaskMoneyScope(conn,taskId,scopeWarehouseIds,pdaWarehouseId)
  const { ordinaryReturnContext, commercialReturnContext } = await lockReturnForCompletion(conn, taskId)
  const taskRow = await lockStatusRow(conn, {
    table: 'return_tasks', id: taskId,
    columns: 'id, task_no, status, return_id, warehouse_id',
    entityName: '退货任务',
  })
  if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法扫码上架', 403)
  assertInScope(scopeWarehouseIds, taskRow.warehouse_id, '退货任务')
  assertPdaWarehouse(pdaWarehouseId, taskRow.warehouse_id)
  const requestState = requestKey
    ? await beginResourceOperationRequest(conn, {
      requestKey, action: 'return.putaway', userId,
      intent: putawayIntent({ containerId, locationId, deviatedFromSuggestion, suggestedLocationCode }),
      resourceType: 'return_task', resourceId: taskId,
    })
    : { enabled: false }
  if (requestState.replay) return requestState.responseData

  if (Number(taskRow.status) !== 4) {
    throw new AppError('只有待上架状态可以执行上架', 400)
  }

  // 先确定容器所属「商品+仓库」维度并取维度锁，再做单容器加锁读——顺序不能反。
  // 上架最后一步 syncStockFromContainers 会汇总该维度全部在库容器刷新缓存；若先锁住自己
  // 这只容器再去请求汇总范围锁，就与标准上架/出库（先锁 inventory_stock 维度、后锁容器）
  // 的顺序相反，并发上架同一商品会 ABBA 死锁（详见 containerEngine.lockStockDimension，
  // 与 inbound-tasks.putaway.js 的处理一致）。预读只用于确定锁维度，调拨会改变仓库，
  // 锁后必须复核商品、仓库以及当前是否归调拨任务处理。
  const [[cRef]] = await conn.query(
    `SELECT product_id, warehouse_id, status, transfer_order_id FROM inventory_containers
     WHERE id = ? AND source_ref_type = 'sale_return' AND source_ref_id = ? AND deleted_at IS NULL`,
    [containerId, taskId],
  )
  if (!cRef) throw new AppError('库存条码不存在', 404)
  assertReturnPutawayContainer(cRef, taskRow.warehouse_id)
  // 与 inbound-tasks.putaway.js 同锁序：先取商品 X 锁，再锁库存维度，避免并发重算 avg_cost 时 S-to-X 升级成环
  await conn.query('SELECT id FROM product_items WHERE id = ? FOR UPDATE', [cRef.product_id])
  await lockStockDimension(conn, cRef.product_id, cRef.warehouse_id)

  // 验证容器
  const [[container]] = await conn.query(
    `SELECT * FROM inventory_containers
     WHERE id = ? AND source_ref_type = 'sale_return' AND source_ref_id = ? AND deleted_at IS NULL
     FOR UPDATE`,
    [containerId, taskId],
  )
  if (!container) throw new AppError('库存条码不存在', 404)
  assertReturnPutawayContainer(container, taskRow.warehouse_id)
  if (Number(container.product_id) !== Number(cRef.product_id)) throw new AppError('库存条码的商品已变更，请重新扫码', 409)

  // 验证库位
  const [[location]] = await conn.query(
    'SELECT * FROM warehouse_locations WHERE id = ? AND status = 1 AND deleted_at IS NULL FOR SHARE',
    [locationId],
  )
  if (!location) throw new AppError('库位不存在或已停用', 404)
  if (Number(location.warehouse_id) !== Number(container.warehouse_id)) {
    throw new AppError('库位和库存条码不在同一仓库', 400)
  }

  // 容器上架
  await conn.query(
    `UPDATE inventory_containers
     SET status = 1, location_id = ?
     WHERE id = ? AND source_ref_type = 'sale_return' AND source_ref_id = ?`,
    [locationId, containerId, taskId],
  )
  const afterQty = await syncStockFromContainers(conn, container.product_id, container.warehouse_id)
  const qty = Number(container.remaining_qty)
  const beforeQty = roundQty(Number(afterQty) - qty)

  // 销售退货合格上架按原销售出库不含税成本快照（soi.cost_snapshot）回算移动加权均价 avg_cost 并落账日志单价
  const { recalcAvgCostOnInbound } = require('../../utils/costBasis')
  let returnUnitCost = null
  const [[prodRow]] = await conn.query(
    'SELECT avg_cost, cost_price FROM product_items WHERE id = ? FOR UPDATE',
    [container.product_id],
  )
  const [[costRef]] = await conn.query(
    `SELECT COALESCE(
              SUM(CASE WHEN soi.cost_snapshot > 0 THEN GREATEST(0, COALESCE(rti.checked_qty, sri.quantity, 1)) * soi.cost_snapshot ELSE 0 END)
              / NULLIF(SUM(CASE WHEN soi.cost_snapshot > 0 THEN GREATEST(0, COALESCE(rti.checked_qty, sri.quantity, 1)) ELSE 0 END), 0),
              0
            ) AS snap_cost
       FROM return_task_items rti
       JOIN sale_return_items sri ON sri.id = rti.return_item_id
       LEFT JOIN sale_order_items soi ON soi.id = sri.sale_item_id
      WHERE rti.task_id = ? AND rti.product_id = ?`,
    [taskId, container.product_id],
  )
  const snapCost = Number(costRef?.snap_cost || 0)
  const fallbackCost = Number(prodRow?.avg_cost || 0) || Number(prodRow?.cost_price || 0)
  if (snapCost > 0) returnUnitCost = Math.round(snapCost * 10000) / 10000
  else if (fallbackCost > 0) returnUnitCost = Math.round(fallbackCost * 10000) / 10000
  if (prodRow && returnUnitCost != null && returnUnitCost > 0) {
    const [[{ globalQty }]] = await conn.query(
      `SELECT COALESCE(SUM(remaining_qty), 0) AS globalQty
         FROM inventory_containers
        WHERE product_id = ? AND status = 1 AND deleted_at IS NULL
        FOR UPDATE`,
      [container.product_id],
    )
    const prevGlobalQty = Math.max(0, Number(globalQty || 0) - qty)
    const nextAvg = recalcAvgCostOnInbound({
      prevQty: prevGlobalQty,
      oldAvgCost: Number(prodRow.avg_cost || 0) || Number(prodRow.cost_price || 0),
      addQty: qty,
      addUnitCost: returnUnitCost,
    })
    await conn.query('UPDATE product_items SET avg_cost = ? WHERE id = ?', [nextAvg, container.product_id])
  }

  const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
  await writeInventoryLog(conn, {
    moveType: MOVE_TYPE.SALE_RET,
    type: 1,
    productId: container.product_id,
    warehouseId: container.warehouse_id,
    supplierId: null,
    quantity: qty,
    beforeQty,
    afterQty: Number(afterQty),
    unitPrice: returnUnitCost,
    refType: 'return_task',
    refId: taskId,
    refNo: taskRow.task_no,
    containerId,
    sourceType: SOURCE_TYPE.RETURN,
    sourceRefId: taskId,
    remark: `退货上架 ${taskRow.task_no} 条码#${container.barcode}${deviatedFromSuggestion && suggestedLocationCode ? `（偏离推荐库位 ${suggestedLocationCode} → ${location.code}）` : ''}`,
    operatorId: userId || null,
    operatorName: null,
  })

  // 分配上架数量
  const [items] = await conn.query(
    'SELECT * FROM return_task_items WHERE task_id = ? AND product_id = ? ORDER BY id FOR UPDATE',
    [taskId, container.product_id],
  )
  let remaining = Number(container.remaining_qty)
  for (const item of items) {
    if (remaining <= 0) break
    // checked_qty 里含 rejected_qty（不合格部分永远不会走上架），可上架量须先扣除
    const cap = Number(item.checked_qty) - Number(item.rejected_qty) - Number(item.putaway_qty)
    if (cap <= 0) continue
    const take = Math.min(remaining, cap)
    await conn.query(
      'UPDATE return_task_items SET putaway_qty = putaway_qty + ? WHERE id = ?',
      [take, item.id],
    )
    remaining = roundQty(remaining - take)
  }

  // 全部上架完成 → 退货入仓完成（不合格部分不计入待上架量，否则任务永远无法完成）
  const finished = await tryFinishReturnTaskPutaway(conn, taskId, taskRow.task_no, taskRow.return_id,ordinaryReturnContext,commercialReturnContext)

  const payload = { taskId, containerId, locationId, productId: Number(container.product_id), warehouseId: Number(container.warehouse_id), status: finished ? 5 : 4 }
  if (requestState.enabled) {
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '上架成功',
      resourceType: 'return_task',
      resourceId: taskId,
    })
  }
  return payload
}

// ─── 取消 ────────────────────────────────────────────────────────────
// 仅作废本仓本任务尚未入库的箱及其待打印任务，不能把调拨在途箱当成退货待上架。
async function voidUnpostedReturnContainers(conn, taskIds, warehouseId) {
  if (!taskIds.length) return
  const [containers] = await conn.query(
    `SELECT id FROM inventory_containers
       WHERE source_ref_type = 'sale_return' AND source_ref_id IN (?)
         AND warehouse_id = ? AND transfer_order_id IS NULL AND deleted_at IS NULL
         AND status IN (?, ?, ?)
       ORDER BY id FOR UPDATE`,
    [taskIds, warehouseId, PENDING_QA, CONTAINER_STATUS.PENDING_PUTAWAY, REJECTED],
  )
  if (!containers.length) return
  const ids = containers.map(c => Number(c.id))
  await conn.query('UPDATE inventory_containers SET status = ? WHERE id IN (?)', [CONTAINER_STATUS.VOID, ids])
  const { voidPendingPrintJobsForContainers } = require('../print-jobs/print-jobs.dispatch')
  await voidPendingPrintJobsForContainers(conn, ids)
}

/** options.conn 传入时复用调用方已开启的事务（供 returns.service.cancelSR 联动取消调用），否则自管事务。 */
async function cancel(id, operator, options = {}) {
  const manageConn = !options.conn
  const conn = options.conn || await pool.getConnection()
  try {
    if (manageConn) await conn.beginTransaction()
    const taskRow = await lockStatusRow(conn, {
      table: 'return_tasks', id,
      columns: 'id, task_no, status, warehouse_id, return_type',
      entityName: '退货任务',
    })
    // 数据范围：ERP 直连取消要校验任务所属仓库；cancelSR 联动取消传 {conn} 不带 scope，
    // 因其在 returns 侧已 assertInScope，此处放行（scopeWarehouseIds 为 null 即不校验）。
    assertInScope(options.scopeWarehouseIds ?? null, taskRow.warehouse_id, '退货任务')
    // 独立入口禁止绕过销售退货单直接取消退货任务或取消「返货中(REVERSING)」任务，
    // 否则上游退货单状态与已生成的返货出库单会脱节（仅 returns.service.cancelSR 同事务联动放行）。
    if (manageConn) {
      if (Number(taskRow.status) === RT_STATUS.REVERSING) {
        throw new AppError('返货中的退货任务不可直接取消，请在销售退货单中取消', 409, 'RETURN_TASK_REVERSING_CANCEL_FORBIDDEN')
      }
      if (taskRow.return_type === 'sale') {
        throw new AppError('销售退货任务需通过销售退货单联动取消，不可单独取消', 409, 'SALE_RETURN_CANCEL_REQUIRED')
      }
    }
    if (!isValidTransition(Number(taskRow.status), RT_STATUS.CANCELLED)) {
      throw new AppError('当前状态不允许取消', 400)
    }
    await voidUnpostedReturnContainers(conn, [id], taskRow.warehouse_id)
    await compareAndSetStatus(conn, {
      table: 'return_tasks', id,
      fromStatus: Number(taskRow.status),
      toStatus: RT_STATUS.CANCELLED,
      entityName: '退货任务',
    })
    if (manageConn) await conn.commit()
  } catch (e) {
    if (manageConn) await conn.rollback()
    throw e
  } finally {
    if (manageConn) conn.release()
  }
}

// ─── 格式化 ──────────────────────────────────────────────────────────
function fmt(row) {
  return {
    id: Number(row.id),
    taskNo: row.task_no,
    returnType: row.return_type,
    returnId: Number(row.return_id),
    returnNo: row.return_no,
    warehouseId: Number(row.warehouse_id),
    warehouseName: row.warehouse_name,
    partyName: row.party_name,
    status: Number(row.status),
    statusName: RT_STATUS_NAME[Number(row.status)] || '',
    submittedAt: row.submitted_at || null,
    createdAt: row.created_at,
  }
}

function fmtItem(row) {
  return {
    id: Number(row.id),
    productId: Number(row.product_id),
    productCode: row.product_code,
    productBarcode: row.product_barcode || null,
    productName: row.product_name,
    unit: row.unit,
    articleNumber: row.article_number || null,
    spec: row.spec || null,
    color: row.color || null,
    boxUnit: row.box_unit || null,
    boxRate: row.box_rate != null ? Number(row.box_rate) : null,
    expectedQty: Number(row.expected_qty),
    receivedQty: Number(row.received_qty),
    checkedQty: Number(row.checked_qty),
    rejectedQty: Number(row.rejected_qty),
    putawayQty: Number(row.putaway_qty),
  }
}

// 收货和质检仅能选择本单商品。精确标签在单外时不得改按本单货号或旧编号选货。
async function findProductForTask(taskId, barcode, phase, { pdaWarehouseId = null, scopeWarehouseIds = null } = {}) {
  const [[task]] = await pool.query(
    'SELECT id, warehouse_id, return_type, submitted_at, status FROM return_tasks WHERE id = ? AND deleted_at IS NULL',
    [taskId],
  )
  if (!task) throw new AppError('退货任务不存在', 404)
  assertInScope(scopeWarehouseIds, task.warehouse_id, '退货任务')
  assertPdaWarehouse(pdaWarehouseId, task.warehouse_id)
  const ready = phase === 'receive'
    ? [RT_STATUS.PENDING_RECEIVE, RT_STATUS.RECEIVING].includes(Number(task.status))
    : phase === 'check' && Number(task.status) === RT_STATUS.PENDING_CHECK
  if (!task.submitted_at || task.return_type !== 'sale' || !ready) {
    throw new AppError('退货任务已变化，请刷新后核对当前环节', 409, 'RETURN_TASK_PHASE_CHANGED')
  }

  const code = String(barcode).trim()
  const exact = await findExactProductForScan(pool, code)
  const [items] = await pool.query(
    `SELECT DISTINCT i.product_id, i.product_code, p.article_number
       FROM return_task_items i
       JOIN product_items p ON p.id = i.product_id AND p.deleted_at IS NULL
       JOIN return_tasks t ON t.id = i.task_id AND t.deleted_at IS NULL
      WHERE i.task_id = ? AND t.warehouse_id = ? AND t.status = ? AND t.submitted_at IS NOT NULL`,
    [taskId, task.warehouse_id, task.status],
  )
  const belongs = id => items.some(row => Number(row.product_id) === id)
  const unknown = () => new AppError('这件货不在本退货单，请核对条码或点选商品', 404, 'RETURN_PRODUCT_NOT_FOUND')
  if (exact && !belongs(Number(exact.id))) throw unknown()
  const upper = code.toUpperCase()
  const matches = value => value && String(value).trim().toUpperCase() === upper
  const candidates = new Set(items.filter(row => matches(row.product_code)).map(row => Number(row.product_id)))
  if (exact) candidates.add(Number(exact.id))
  if (!candidates.size) {
    for (const row of items) if (matches(row.article_number)) candidates.add(Number(row.product_id))
  }
  if (!candidates.size) {
    const legacy = /^(?:P|PRD)?(\d+)$/i.exec(code)
    if (legacy && Number.isSafeInteger(Number(legacy[1])) && belongs(Number(legacy[1]))) candidates.add(Number(legacy[1]))
  }
  if (!candidates.size) throw unknown()
  if (candidates.size > 1) throw new AppError('该标签对应多个商品，请核对后点选商品', 409, 'PRODUCT_BARCODE_AMBIGUOUS')
  return { taskId, phase, productId: [...candidates][0] }
}

/** 扫码查询只读校验；真正写入仍在 putaway 的事务内重新核对归属与状态。 */
async function findPutawayTask(taskId, { pdaWarehouseId = null, scopeWarehouseIds = null } = {}) {
  const [[task]] = await pool.query(
    'SELECT id, status, warehouse_id FROM return_tasks WHERE id = ? AND deleted_at IS NULL',
    [taskId],
  )
  if (!task) throw new AppError('退货任务不存在', 404)
  assertInScope(scopeWarehouseIds, task.warehouse_id, '退货任务')
  if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法扫码上架', 403)
  assertPdaWarehouse(pdaWarehouseId, task.warehouse_id)
  if (Number(task.status) !== RT_STATUS.PENDING_PUTAWAY) throw new AppError('只有待上架状态可以执行上架', 400)
  return task
}

async function findPutawayContainer(taskId, barcode, access = {}) {
  const { isInvalidatedOldContainer, UNRECOGNIZED_BARCODE_MESSAGE } = require('../../engine/containerEngine')
  const isInvalidOld = typeof isInvalidatedOldContainer === 'function' ? isInvalidatedOldContainer : () => false
  const unrecognizedMsg = UNRECOGNIZED_BARCODE_MESSAGE || '该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码'
  const task = await findPutawayTask(taskId, access)
  const [[container]] = await pool.query(
    'SELECT id, barcode, container_type, warehouse_id, status, source_ref_type, source_ref_id, transfer_order_id FROM inventory_containers WHERE UPPER(barcode) = UPPER(?) AND deleted_at IS NULL LIMIT 1',
    [String(barcode).trim()],
  )
  if (!container || isInvalidOld(container)) {
    throw new AppError(unrecognizedMsg, 404, 'BARCODE_UNRECOGNIZED')
  }
  if (container.source_ref_type !== 'sale_return' || Number(container.source_ref_id) !== Number(task.id)) {
    throw new AppError('库存条码不属于当前退货任务', 400)
  }
  assertReturnPutawayContainer(container, task.warehouse_id)
  return { containerId: Number(container.id), barcode: container.barcode, taskId: Number(task.id), warehouseId: Number(container.warehouse_id), status: Number(container.status) }
}

async function findPutawayLocation(taskId, barcode, access = {}) {
  const task = await findPutawayTask(taskId, access)
  const { findByCode } = require('../locations/locations.service')
  const location = await findByCode(String(barcode).trim(), [Number(task.warehouse_id)])
  if (Number(location.warehouseId) !== Number(task.warehouse_id)) throw new AppError('库位和退货任务不在同一仓库', 400)
  return { id: Number(location.id), code: location.code, warehouseId: Number(location.warehouseId), status: Number(location.status) }
}

/** 退货上架推荐库位（同品聚集优先，无在库同品时推荐本仓空库位） */
async function getPutawaySuggestion(taskId, containerId, access = {}) {
  const cid = Number(containerId)
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new AppError('库存条码无效', 400)
  const [[task]] = await pool.query(
    'SELECT id, status, warehouse_id FROM return_tasks WHERE id = ? AND deleted_at IS NULL',
    [taskId],
  )
  if (!task) throw new AppError('退货任务不存在', 404)
  assertInScope(access.scopeWarehouseIds, task.warehouse_id, '退货任务')
  if (access.pdaWarehouseId != null) assertPdaWarehouse(access.pdaWarehouseId, task.warehouse_id)

  const [[container]] = await pool.query(
    `SELECT id, product_id, warehouse_id, status, source_ref_type, source_ref_id, transfer_order_id
       FROM inventory_containers
      WHERE id = ? AND deleted_at IS NULL`,
    [cid],
  )
  if (!container) throw new AppError('库存条码不存在', 404)
  if (container.source_ref_type !== 'sale_return' || Number(container.source_ref_id) !== Number(task.id)) {
    throw new AppError('库存条码不属于当前退货任务', 400)
  }
  assertReturnPutawayContainer(container, task.warehouse_id)

  const SUGGEST_LIMIT = 5
  const [sameProductLocs] = await pool.query(
    `SELECT l.id AS locationId, l.code AS locationCode, COUNT(c.id) AS containerCount
       FROM inventory_containers c
       JOIN warehouse_locations l ON l.id = c.location_id AND l.deleted_at IS NULL AND l.status = 1
      WHERE c.product_id = ? AND c.warehouse_id = ? AND c.status = ? AND c.deleted_at IS NULL
        AND c.location_id IS NOT NULL AND c.remaining_qty > 0
      GROUP BY l.id, l.code
      ORDER BY containerCount DESC, l.code ASC
      LIMIT ?`,
    [container.product_id, container.warehouse_id, CONTAINER_STATUS.ACTIVE, SUGGEST_LIMIT],
  )
  if (sameProductLocs.length) {
    return {
      strategy: 'same_product',
      suggestions: sameProductLocs.map(r => ({
        locationId: Number(r.locationId),
        locationCode: r.locationCode,
        containerCount: Number(r.containerCount),
      })),
    }
  }
  const [emptyLocs] = await pool.query(
    `SELECT l.id AS locationId, l.code AS locationCode
       FROM warehouse_locations l
      WHERE l.warehouse_id = ? AND l.deleted_at IS NULL AND l.status = 1
        AND NOT EXISTS (
          SELECT 1 FROM inventory_containers c
           WHERE c.location_id = l.id AND c.status = ? AND c.deleted_at IS NULL AND c.remaining_qty > 0
        )
      ORDER BY l.code ASC
      LIMIT ?`,
    [container.warehouse_id, CONTAINER_STATUS.ACTIVE, SUGGEST_LIMIT],
  )
  return {
    strategy: 'empty_location',
    suggestions: emptyLocs.map(r => ({
      locationId: Number(r.locationId),
      locationCode: r.locationCode,
      containerCount: 0,
    })),
  }
}

module.exports = {
  RT_STATUS, RT_STATUS_NAME, isValidTransition, voidUnpostedReturnContainers,
  findProductForTask, findPutawayContainer, findPutawayLocation, getPutawaySuggestion,
  findPdaTasks, findById, create, submit, submitWithinTransaction, receive, check, putaway, cancel,
}
