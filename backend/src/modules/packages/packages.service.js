const crypto = require('crypto')
const { assertTaskShipmentQuantity } = require('../sale/sale.shipping-quantity')
const { assertQtyScale } = require('../../utils/qtyPrecision')
const { roundQty } = require('../../utils/unitConversion')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const printJobs = require('../print-jobs/print-jobs.service')
const { assertBoundWarehouseInScope } = require('../../utils/warehouseScope')
const { assertTaskScope } = require('../warehouse-tasks/warehouse-tasks.helpers')
const { assertPrintLabelReceiptConsistent, CREATE_PACKAGE_ACTION } = require('./packages.receipt-guard')

const { WT_STATUS, WT_STATUS_NAME } = require('../../constants/warehouseTaskStatus')
const { WT_EVENT, record: recordEvent } = require('../warehouse-tasks/warehouse-task-events.service')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { buildPackagePrintSummary } = require('../../utils/printSummary')
const logisticsSvc = require('../logistics/logistics.service')
const { queryTaskDirectWaybillSummary } = require('../logistics/logistics.direct-closure')

// ─── 查询任务下所有箱子（含明细）────────────────────────────────────────────
async function listByTask(taskId, scopeWarehouseIds = null) {
  const [[task]] = await pool.query('SELECT id, warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL', [taskId])
  if (!task) throw new AppError('任务不存在', 404)
  assertBoundWarehouseInScope(scopeWarehouseIds, task.warehouse_id, '仓库任务')
  const [pkgs] = await pool.query(
    `SELECT p.id, p.barcode, p.status, p.remark, p.created_at, p.ship_verified_at
     FROM packages p
     WHERE p.warehouse_task_id = ?
     ORDER BY p.created_at ASC`,
    [taskId],
  )
  if (!pkgs.length) return []

  const ids = pkgs.map(p => p.id)
  const [items] = await pool.query(
    `SELECT pi.package_id, pi.id, pi.product_id, pi.product_code,
            pi.product_name, pi.unit, pi.qty, pi.label_container_id,
            lc.barcode AS label_barcode
     FROM package_items pi
     LEFT JOIN inventory_containers lc ON lc.id = pi.label_container_id
     WHERE pi.package_id IN (${ids.map(() => '?').join(',')})`,
    ids,
  )

  const itemMap = {}
  items.forEach(i => {
    if (!itemMap[i.package_id]) itemMap[i.package_id] = []
    itemMap[i.package_id].push({
      id: i.id,
      productId:   i.product_id,
      productCode: i.product_code,
      productName: i.product_name,
      unit:        i.unit,
      qty:         Number(i.qty),
      // 来源取货标签：NULL 表示按商品码装的旧 SKU 份额。同一商品可能多行（旧 SKU 一行 +
      // 各取货标签各一行），所以界面必须按行展示来源，不能按商品合并成"种"。
      labelContainerId: i.label_container_id != null ? Number(i.label_container_id) : null,
      labelBarcode:     i.label_barcode || null,
    })
  })

  // 箱贴打印状态：PDA 打包页要能看出「为什么完成打包被拦」。此前打印未完成只在
  // 服务端校验里报错，页面什么都不显示，操作员只能反复点「完成打包并进入待出库」
  // （2026-09-17 验收 ISSUE-003）。
  const { statusKey, printStateLabel } = require('../print-jobs/print-jobs.status')
  const [jobs] = await pool.query(
    `SELECT j.id AS job_id, j.ref_id, j.status, j.error_message
       FROM print_jobs j
       INNER JOIN (
         SELECT ref_id, MAX(id) AS max_id
           FROM print_jobs
          WHERE ref_type = 'package' AND ref_id IN (${ids.map(() => '?').join(',')})
          GROUP BY ref_id
       ) latest ON latest.max_id = j.id`,
    ids,
  )
  const jobMap = {}
  jobs.forEach(j => {
    jobMap[j.ref_id] = {
      jobId: Number(j.job_id),
      key: statusKey(j.status),
      label: printStateLabel(j.status),
      errorMessage: j.error_message || null,
    }
  })

  return pkgs.map(p => ({
    id:        p.id,
    barcode:   p.barcode,
    status:    p.status,
    statusName: p.status === 3 ? '已取消' : p.status === 2 ? '已完成' : '打包中',
    remark:    p.remark  || null,
    createdAt: p.created_at,
    shipVerifiedAt: p.ship_verified_at || null,
    items:     itemMap[p.id] || [],
    // 没有打印任务 = 还没生成箱贴任务（例如刚装箱、还没点「打印箱贴」）
    printStatus: jobMap[p.id] || { key: 'no_job', label: '未生成箱贴', errorMessage: null },
  }))
}

// ─── 创建新物流条码（L + 6位 ID）───────────────────────────────────────────────
async function createPackage(taskId, remark = null, scopeWarehouseIds = null, pdaWarehouseId = null, { requestKey, userId } = {}) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[task]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [taskId],
    )
    if (!task) throw new AppError('任务不存在', 404)
    if (pdaWarehouseId == null) throw new AppError('设备尚未绑定仓库，无法创建箱子', 403, 'PDA_WAREHOUSE_REQUIRED')
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })
    const requestState = requestKey ? await beginResourceOperationRequest(conn, {
      requestKey, action: CREATE_PACKAGE_ACTION, userId,
      resourceType: 'warehouse_task', resourceId: taskId,
    }) : null
    if (requestState?.replay) {
      await conn.commit()
      return requestState.responseData
    }
    if (task.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，禁止继续打包操作', 409)
    }
    if (task.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成再继续打包', 409)
    }
    if (Number(task.status) !== WT_STATUS.PACKING) {
      throw new AppError('仅「待打包」任务可创建装箱', 400)
    }

    // 使用每请求唯一临时占位条码，避免并发建箱在 uk_barcode('TMP') 上全局串行争锁
    const tmpBarcode = `T${crypto.randomBytes(8).toString('hex')}`
    const [result] = await conn.query(
      'INSERT INTO packages (barcode, warehouse_task_id, remark) VALUES (?, ?, ?)',
      [tmpBarcode, taskId, remark],
    )
    const newId  = result.insertId
    const barcode = `L${String(newId).padStart(6, '0')}`
    await conn.query('UPDATE packages SET barcode=? WHERE id=?', [barcode, newId])
    const data = { id: newId, barcode, warehouseTaskId: taskId, status: 1, items: [] }
    if (requestState) {
      await completeOperationRequest(conn, requestState, {
        data, message: '箱子已创建', resourceType: 'warehouse_task', resourceId: taskId,
      })
    }
    await conn.commit()
    return data
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

const QTY_SCALE = 100

function toQtyUnits(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return NaN
  return Math.round(n * QTY_SCALE)
}

function fromQtyUnits(units) {
  return Number((Number(units) / QTY_SCALE).toFixed(2))
}

function throwOverpacked({ taskId, product, requestedUnits, packedUnits, limitUnits, requiredUnits, checkedUnits }) {
  const remainingUnits = Math.max(0, limitUnits - packedUnits)
  throw new AppError(
    `${product.name} 超出可装箱数量，最多还能装 ${fromQtyUnits(remainingUnits)} ${product.unit}`,
    409,
    'PACKAGE_ITEM_OVERPACKED',
    {
      taskId: Number(taskId),
      productId: Number(product.id),
      productCode: product.code,
      requestedQty: fromQtyUnits(requestedUnits),
      packedQty: fromQtyUnits(packedUnits),
      packableQty: fromQtyUnits(limitUnits),
      remainingQty: fromQtyUnits(remainingUnits),
      requiredQty: fromQtyUnits(requiredUnits),
      checkedQty: fromQtyUnits(checkedUnits),
    },
  )
}

// ─── 向箱子添加商品（商品码路径 / 取货标签路径）────────────────────────────────
// 两条路径共用同一个 `package_items` 表与同一个 `(package_id, product_id, label_container_id)`
// 粒度：`label_container_id IS NULL` 表示按**商品码**装的旧 SKU 份额，非空表示来自某张取货标签。
// 统计一律**按该粒度分行**——只按商品累计会让旧 SKU 与标签互相吞掉份额。
// 入参用 **`labelBarcode`**（条码字符串）而不是 id：`I` 码的条码是**独立序号**，
// 与 `inventory_containers.id` 并不相等，PDA 端只能拿到扫到的字符串。
async function addItem(packageId, { productCode, labelBarcode, qty }, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const hasLabel = labelBarcode != null && String(labelBarcode).trim() !== ''
  if (hasLabel && productCode) throw new AppError('取货标签与商品条码只能二选一', 400)
  if (!hasLabel && !productCode) throw new AppError('必须提供商品条码或取货标签', 400)
  if (qty != null) assertQtyScale(qty, '装箱数量')

  const conn = await pool.getConnection()
  try {
    // 在事务外定位箱子，锁住所属任务与箱后复核。
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
    if (!peek) throw new AppError('箱子不存在', 404)
    await conn.beginTransaction()

    const [[task]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!task) throw new AppError('任务不存在', 404)
    // 范围 / PDA 设备仓校验必须**先于**幂等 begin：否则重放会绕过越权校验拿到原回执
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })

    const [[pkg]] = await conn.query(
      'SELECT id, status, warehouse_task_id FROM packages WHERE id=? FOR UPDATE',
      [packageId],
    )
    if (!pkg) throw new AppError('箱子不存在', 404)
    // peek 只用来定锁序，锁到手后必须复查归属
    if (Number(pkg.warehouse_task_id) !== Number(task.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      // base action：helper 会**无条件**再拼 `.resourceId`（`scopedAction = base.resourceId`），
      // 所以这里传 `package.add`，由 resourceId 绑定到具体箱子
      action: 'package.add',
      userId: userId || null,
      resourceType: 'package',
      resourceId: packageId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    if (task.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，禁止继续打包操作', 409)
    }
    if (task.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }
    if (Number(task.status) !== WT_STATUS.PACKING) {
      throw new AppError('任务不在待打包状态，禁止装箱', 400)
    }

    if (Number(pkg.status) === 3) throw new AppError('该箱已作废，无法继续添加商品', 400)

    let product
    let targetLabelId = null
    let labelBarcodeForResult = null
    let isPickLabelContainer = false
    let labelRemainingForAuto = null
    let qtyUnits

    if (hasLabel) {
      const { isInvalidatedOldContainer, UNRECOGNIZED_BARCODE_MESSAGE } = require('../../engine/containerEngine')
      const [[c]] = await conn.query(
        'SELECT id, barcode, status, container_type, product_id, locked_by_task_id, warehouse_id FROM inventory_containers WHERE barcode=? AND deleted_at IS NULL',
        [String(labelBarcode).trim()],
      )
      if (!c || (typeof isInvalidatedOldContainer === 'function' && isInvalidatedOldContainer(c))) throw new AppError(UNRECOGNIZED_BARCODE_MESSAGE || '该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码', 404, 'BARCODE_UNRECOGNIZED')
      // 只有整件码（container_type=1）能按容器条码入箱；散件盒条码扫错了要明确拒绝
      if (Number(c.container_type) !== 1) {
        throw new AppError('该条码是散件盒条码，不是取货码；请扫取货码、整箱码或商品条码', 400, 'PACK_LABEL_NOT_INDIVIDUAL')
      }
      targetLabelId = Number(c.id)
      if (Number(c.locked_by_task_id) !== Number(task.id)) {
        throw new AppError('该取货标签未锁定于本任务，无法装箱', 409, 'PACK_LABEL_NOT_IN_TASK')
      }
      if (Number(c.warehouse_id) !== Number(task.warehouse_id)) {
        throw new AppError('取货标签所属仓库与任务不一致，无法装箱', 409, 'PACK_LABEL_WAREHOUSE_MISMATCH')
      }

      // 既支持散件盒取货标签（source_container_id 非空），也支持本任务直接拣货的普通整箱（source_container_id 为空），
      // 统一允许现场全程扫 I 码入箱；两类份额在下方分别受各自配额池约束，不会互吞。
      const [picks] = await conn.query(
        `SELECT sl.item_id, wti.product_id,
                MAX(CASE WHEN sl.source_container_id IS NOT NULL THEN 1 ELSE 0 END) AS is_pick_label
         FROM scan_logs sl
         JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
         WHERE sl.task_id = ? AND sl.container_id = ?
           AND COALESCE(sl.scan_purpose, 1) = 1
         GROUP BY sl.item_id, wti.product_id`,
        [task.id, targetLabelId],
      )
      if (picks.length !== 1) {
        throw new AppError('该条码在本任务下没有唯一的有效拣货记录，无法装箱', 409, 'PACK_LABEL_NO_PICK')
      }
      if (Number(picks[0].product_id) !== Number(c.product_id)) {
        throw new AppError('条码上的商品与该任务明细不一致', 409, 'PACK_LABEL_PRODUCT_MISMATCH')
      }
      isPickLabelContainer = Boolean(Number(picks[0].is_pick_label))

      const [[p]] = await conn.query(
        'SELECT id, code, name, unit, article_number, spec, color FROM product_items WHERE id=? AND deleted_at IS NULL',
        [picks[0].product_id],
      )
      if (!p) throw new AppError('取货标签对应商品不存在', 404)
      product = p
      labelBarcodeForResult = c.barcode

      // **真实复核量**：该容器在本任务的 CHECK 合计（未复核不得装箱）
      const [[chk]] = await conn.query(
        'SELECT COALESCE(SUM(qty), 0) AS s FROM scan_logs WHERE task_id=? AND container_id=? AND scan_purpose=2',
        [task.id, targetLabelId],
      )
      const checkedLabelQty = roundQty(Number(chk.s))
      if (checkedLabelQty <= 0) {
        throw new AppError('该条码尚未完成复核扫码，不能装箱', 409, 'PACK_LABEL_NOT_CHECKED')
      }

      // 该容器**已装箱**的量（作废箱不计）
      const [[packedLabel]] = await conn.query(
        `SELECT COALESCE(SUM(pi.qty), 0) AS s
         FROM package_items pi INNER JOIN packages p ON p.id = pi.package_id
         WHERE p.warehouse_task_id = ? AND pi.label_container_id = ? AND p.status != 3`,
        [task.id, targetLabelId],
      )
      const labelRemaining = roundQty(checkedLabelQty - Number(packedLabel.s))
      labelRemainingForAuto = labelRemaining

      // 默认**整份**（该容器的未装余量），不是 1；显式给量则不得超
      if (qty == null && labelRemaining <= 0) {
        throw new AppError(
          `该条码已无未装箱余量（已复核 ${checkedLabelQty}，已装 ${Number(packedLabel.s)}）`,
          409, 'PACK_LABEL_NO_REMAINING',
        )
      }
      qtyUnits = toQtyUnits(qty == null ? labelRemaining : qty)
      if (!Number.isFinite(qtyUnits) || qtyUnits <= 0) throw new AppError('数量必须大于 0', 400)
      // 精度校验要在**最终数量定下来之后**做（默认整份也走这里）：整数商品不能靠标签整份装进小数
      await assertTaskShipmentQuantity(conn, task.id, product.id, fromQtyUnits(qtyUnits), '装箱数量')
      if (qtyUnits > toQtyUnits(labelRemaining)) {
        throw new AppError(
          `装箱数量超过该条码的未装余量（已复核 ${checkedLabelQty}，已装 ${Number(packedLabel.s)}，最多可装 ${labelRemaining}）`,
          409, 'PACK_LABEL_OVER_REMAINING',
        )
      }
    } else {
      const [[p]] = await conn.query(
        'SELECT id, code, name, unit, article_number, spec, color FROM product_items WHERE code=? AND deleted_at IS NULL',
        [productCode],
      )
      if (!p) throw new AppError(`商品 ${productCode} 不存在`, 404)
      product = p
      await assertTaskShipmentQuantity(conn, task.id, product.id, qty, '装箱数量')
      qtyUnits = toQtyUnits(qty)
      if (!Number.isFinite(qtyUnits) || qtyUnits <= 0) throw new AppError('数量必须大于 0', 400)
    }

    // 用任务明细行作为同任务同商品的并发闸门；无论装入哪个箱子，同商品装箱都必须串行校验。
    const [taskItems] = await conn.query(
      `SELECT id, required_qty, checked_qty
       FROM warehouse_task_items
       WHERE task_id=? AND product_id=?
       FOR UPDATE`,
      [task.id, product.id],
    )
    if (!taskItems.length) throw new AppError(`商品 ${product.code} 不属于当前任务，禁止装箱`, 400)

    const requiredUnits = taskItems.reduce((sum, item) => sum + toQtyUnits(item.required_qty), 0)
    const checkedUnits = taskItems.reduce((sum, item) => sum + toQtyUnits(item.checked_qty ?? 0), 0)
    const limitUnits = Math.min(requiredUnits, checkedUnits)

    // 非取货标签池（旧商品码 + 直接扫普通整箱 I 码共用）的**份额上限**：
    // 已复核量里**不属于任何散件盒取货标签**的那部分。两种入口互计占用，既支持整箱扫 I 码、
    // 也兼容旧商品码，同时确保未装的散件盒取货标签份额绝不被吞、同一整箱绝不被双重装箱。
    if (!hasLabel || !isPickLabelContainer) {
      const [[labelChecked]] = await conn.query(
        `SELECT COALESCE(SUM(sl.qty), 0) AS s
         FROM scan_logs sl
         INNER JOIN warehouse_task_items wti ON wti.id = sl.item_id AND wti.task_id = sl.task_id
         WHERE sl.task_id = ? AND wti.product_id = ?
           AND sl.scan_purpose = 2
           AND sl.container_id IN (
             SELECT DISTINCT container_id FROM scan_logs
             WHERE task_id = ? AND COALESCE(scan_purpose,1) = 1 AND source_container_id IS NOT NULL
           )`,
        [task.id, product.id, task.id],
      )
      const legacyLimitUnits = Math.max(0, checkedUnits - toQtyUnits(labelChecked.s))
      const [[packedNonLabel]] = await conn.query(
        `SELECT COALESCE(SUM(pi.qty), 0) AS s
         FROM package_items pi INNER JOIN packages p ON p.id = pi.package_id
         WHERE p.warehouse_task_id = ? AND pi.product_id = ? AND p.status != 3
           AND (
             pi.label_container_id IS NULL
             OR pi.label_container_id NOT IN (
               SELECT DISTINCT container_id FROM scan_logs
               WHERE task_id = ? AND COALESCE(scan_purpose,1) = 1 AND source_container_id IS NOT NULL
             )
           )`,
        [task.id, product.id, task.id],
      )
      const nonLabelRemainingUnits = Math.max(0, legacyLimitUnits - toQtyUnits(packedNonLabel.s))
      // 普通整箱默认整份扫入时，若部分份额已先通过旧商品码装入，自动夹到非标签剩余份额（为 0 则拒）
      if (hasLabel && !isPickLabelContainer && qty == null && labelRemainingForAuto != null) {
        if (nonLabelRemainingUnits <= 0) {
          throw new AppError(
            `${product.name} 的整箱份额已全部装箱，请勿重复扫描`,
            409, 'PACK_LABEL_NO_REMAINING',
          )
        }
        qtyUnits = Math.min(qtyUnits, nonLabelRemainingUnits)
      }
      if (toQtyUnits(packedNonLabel.s) + qtyUnits > legacyLimitUnits) {
        throw new AppError(
          `${product.name} 超出旧商品码可装箱份额（已复核 ${fromQtyUnits(checkedUnits)}，取货标签已占 ${fromQtyUnits(toQtyUnits(labelChecked.s))}，最多可装 ${fromQtyUnits(legacyLimitUnits)}）`,
          409, 'PACKAGE_LEGACY_OVER_LIMIT',
        )
      }
    }

    const [packedRows] = await conn.query(
      `SELECT pi.id, pi.qty
       FROM package_items pi
       INNER JOIN packages p ON p.id = pi.package_id
       WHERE p.warehouse_task_id=? AND pi.product_id=? AND p.status != 3
       FOR UPDATE`,
      [task.id, product.id],
    )
    const packedUnits = packedRows.reduce((sum, row) => sum + toQtyUnits(row.qty), 0)
    if (packedUnits + qtyUnits > limitUnits) {
      throwOverpacked({
        taskId: task.id,
        product,
        requestedUnits: qtyUnits,
        packedUnits,
        limitUnits,
        requiredUnits,
        checkedUnits,
      })
    }

    // 已封箱的箱子补装明细：同事务退回「打包中(1)」并作废原箱贴（避免旧件数/清单箱贴直接出库）
    let reopened = false
    if (Number(pkg.status) === 2) {
      reopened = true
      await conn.query('UPDATE packages SET status=1, finished_at=NULL, ship_verified_at=NULL, ship_verified_by=NULL WHERE id=?', [packageId])
      await conn.query(
        `UPDATE print_jobs SET status = 3, error_message = ?, ack_token = NULL
         WHERE ref_type = 'package' AND ref_id = ? AND status IN (0, 1, 2, 4)`,
        ['箱内明细已变更，原箱贴已作废，请重新封箱并打印新箱贴', packageId],
      )
    }

    // 同箱同商品**同来源**才累加：旧 SKU 与各取货标签各自成行，互不覆盖。
    const labelCond = targetLabelId == null ? 'label_container_id IS NULL' : 'label_container_id = ?'
    const labelParams = targetLabelId == null ? [] : [targetLabelId]
    const [[existing]] = await conn.query(
      `SELECT id, qty FROM package_items WHERE package_id=? AND product_id=? AND ${labelCond} FOR UPDATE`,
      [packageId, product.id, ...labelParams],
    )

    let result
    if (existing) {
      const newQtyUnits = toQtyUnits(existing.qty) + qtyUnits
      const newQty = fromQtyUnits(newQtyUnits)
      await conn.query('UPDATE package_items SET qty=? WHERE id=?', [newQty, existing.id])
      result = {
        itemId:      existing.id,
        productId:   product.id,
        productCode: product.code,
        productName: product.name,
        unit:        product.unit,
        qty:         newQty,
        reopened,
        // 本次**增量**：`qty` 是该行的累计量，界面提示要区分「本次装了多少」与「累计多少」
        addedQty:    fromQtyUnits(qtyUnits),
        labelContainerId: targetLabelId,
        // 原条码也回给前端：它是**回执定位**用的稳定标识（列表/查询接口已有同名字段）
        labelBarcode: labelBarcodeForResult,
      }
    } else {
      const [ins] = await conn.query(
        `INSERT INTO package_items
           (package_id, label_container_id, product_id, product_code, product_name, unit, article_number, spec, color, qty)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [packageId, targetLabelId, product.id, product.code, product.name, product.unit, product.article_number || null, product.spec || null, product.color || null, fromQtyUnits(qtyUnits)],
      )
      result = {
        itemId:      ins.insertId,
        productId:   product.id,
        productCode: product.code,
        productName: product.name,
        unit:        product.unit,
        qty:         fromQtyUnits(qtyUnits),
        reopened,
        addedQty:    fromQtyUnits(qtyUnits),
        labelContainerId: targetLabelId,
        labelBarcode: labelBarcodeForResult,
      }
    }

    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '商品已加入箱子',
      resourceType: 'package',
      resourceId: packageId,
    })
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 从箱子移出商品（扫错/多扫纠正）────────────────────────────────────────────
async function removeItem(packageId, { itemId, qty }, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    // 在事务外定位箱子，锁住所属任务与箱后复核。
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
    if (!peek) throw new AppError('箱子不存在', 404)
    await conn.beginTransaction()

    const [[task]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!task) throw new AppError('任务不存在', 404)
    // 范围 / PDA 设备仓校验必须**先于**幂等 begin：否则重放会绕过越权校验拿到原回执（同 addItem）
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })

    const [[pkg]] = await conn.query(
      'SELECT id, status, warehouse_task_id FROM packages WHERE id=? FOR UPDATE',
      [packageId],
    )
    if (!pkg) throw new AppError('箱子不存在', 404)
    if (Number(pkg.warehouse_task_id) !== Number(task.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      // base action：helper 会**无条件**再拼 `.resourceId`，所以这里传 `package.remove-item`
      action: 'package.remove-item',
      userId: userId || null,
      resourceType: 'package',
      resourceId: packageId,
    })
    if (requestState.replay) {
      // **重放分支排在查明细之前**：整行移出会把 `package_items` 行删掉，之后再重放若还去查明细，
      // 就会用「该商品明细不存在」404 把**已经成功过**的操作挡回去，前端永远确认不了结果。
      await conn.rollback()
      return requestState.responseData
    }

    if (Number(pkg.status) === 3) throw new AppError('该箱已作废，无法移除商品', 400)
    if (task.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，禁止继续打包操作', 409)
    }
    if (task.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }
    if (Number(task.status) !== WT_STATUS.PACKING) {
      throw new AppError('任务不在待打包状态，禁止移除商品', 400)
    }

    const [[item]] = await conn.query(
      'SELECT id, product_id, product_code, product_name, unit, qty, label_container_id FROM package_items WHERE id=? AND package_id=? FOR UPDATE',
      [itemId, packageId],
    )
    if (!item) throw new AppError('该商品明细不存在', 404)

    if (qty != null) await assertTaskShipmentQuantity(conn, task.id, item.product_id, qty, '移除数量')
    const currentUnits = toQtyUnits(item.qty)
    const removeUnits = qty == null ? currentUnits : toQtyUnits(qty)
    if (!Number.isFinite(removeUnits) || removeUnits <= 0) throw new AppError('移除数量必须大于 0', 400)
    if (removeUnits > currentUnits) throw new AppError('移除数量不能超过箱内现有数量', 400)

    // 已封箱的箱子移出明细：同事务退回「打包中(1)」并作废原箱贴，强制重新封箱打印新箱贴
    let reopened = false
    if (Number(pkg.status) === 2) {
      reopened = true
      await conn.query('UPDATE packages SET status=1, finished_at=NULL, ship_verified_at=NULL, ship_verified_by=NULL WHERE id=?', [packageId])
      await conn.query(
        `UPDATE print_jobs SET status = 3, error_message = ?, ack_token = NULL
         WHERE ref_type = 'package' AND ref_id = ? AND status IN (0, 1, 2, 4)`,
        ['箱内明细已变更，原箱贴已作废，请重新封箱并打印新箱贴', packageId],
      )
    }

    let result
    if (removeUnits >= currentUnits) {
      await conn.query('DELETE FROM package_items WHERE id=?', [item.id])
      result = {
        itemId: item.id, productId: item.product_id, productCode: item.product_code,
        productName: item.product_name, unit: item.unit, removed: true, qty: 0,
        labelContainerId: item.label_container_id != null ? Number(item.label_container_id) : null,
        reopened,
      }
    } else {
      const newQty = fromQtyUnits(currentUnits - removeUnits)
      await conn.query('UPDATE package_items SET qty=? WHERE id=?', [newQty, item.id])
      result = {
        itemId: item.id, productId: item.product_id, productCode: item.product_code,
        productName: item.product_name, unit: item.unit, removed: false, qty: newQty,
        labelContainerId: item.label_container_id != null ? Number(item.label_container_id) : null,
        reopened,
      }
    }

    await completeOperationRequest(conn, requestState, {
      data: result,
      message: result.removed ? '商品已移出箱子' : '数量已调整',
      resourceType: 'package',
      resourceId: packageId,
    })
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 作废单箱（整箱装错重来，不影响任务下其它箱子）────────────────────────────────
async function voidPackage(packageId, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    // 在事务外定位箱子，锁住所属任务与箱后复核。
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
    if (!peek) throw new AppError('箱子不存在', 404)
    await conn.beginTransaction()

    const [[task]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!task) throw new AppError('任务不存在', 404)
    assertTaskScope(task, { scopeWarehouseIds, pdaWarehouseId })

    const [[pkg]] = await conn.query(
      'SELECT id, status, warehouse_task_id FROM packages WHERE id=? FOR UPDATE',
      [packageId],
    )
    if (!pkg) throw new AppError('箱子不存在', 404)
    if (Number(pkg.warehouse_task_id) !== Number(task.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      // base action：helper 会**无条件**再拼 `.resourceId`，所以这里传 `package.void`
      action: 'package.void',
      userId: userId || null,
      resourceType: 'package',
      resourceId: packageId,
    })
    if (requestState.replay) {
      // **重放分支排在状态检查之前**：作废是终态，重放时箱已经是「已作废」，
      // 若先跑状态检查就会用「无需重复操作」400 把**已经成功过**的作废挡回去。
      // 新键（非重放）对已作废箱仍然走下面的 400 拒绝——幂等只救**同一个操作**。
      await conn.rollback()
      return requestState.responseData
    }

    if (Number(pkg.status) === 3) throw new AppError('该箱已作废，无需重复操作', 400)
    if (task.cancel_requested_at) {
      throw new AppError('该任务正在拣货退回中，请通过「拣货退回」流程处理该箱子', 409)
    }
    if (task.adjustment_requested_at) {
      throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    }
    if (Number(task.status) !== WT_STATUS.PACKING) {
      throw new AppError('任务不在待打包状态，禁止作废箱子', 400)
    }

    await conn.query('UPDATE packages SET status=3 WHERE id=?', [packageId])
    if (Number(pkg.status) === 2) {
      await conn.query(
        `UPDATE print_jobs SET status = 3, error_message = ?, ack_token = NULL
         WHERE ref_type = 'package' AND ref_id = ? AND status IN (0, 1, 4)`,
        ['箱子已作废', packageId],
      )
      await conn.query(
        `UPDATE logistics_waybills SET status = 5, error_message = ?
         WHERE package_id = ? AND status IN (1, 4) AND direct_request IS NULL`,
        ['箱子已作废', packageId],
      )
    }

    const result = { id: packageId, warehouseTaskId: Number(pkg.warehouse_task_id), status: 3, statusName: '已取消' }
    await completeOperationRequest(conn, requestState, {
      data: result,
      message: '箱子已作废',
      resourceType: 'package',
      resourceId: packageId,
    })
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 作废已完成箱子（改单减量专用）───────────────────────────────────────────
// 与 voidPackage 的区别：voidPackage 只允许作废 status=1（打包中，尚未打印箱贴）的箱子，
// 且要求任务处于 PACKING 状态；本函数专门处理已完成（status=2，已打印箱贴）的箱子，
// 允许任务处于拣货中~待出库任一活跃阶段（改单可能发生在打包完成之后）。
// package_items 与 inventory_containers 无关联（装箱不影响容器库存数字，见
// warehouse-tasks.command.js 里取消逆向归还的同一说明），作废本身不需要任何数量回滚——
// 该商品的 packedUnits 统计口径本就是 `WHERE package.status != 3` 实时 SUM，作废后自动归零，
// 调用方（warehouse-tasks.adjust.js）负责后续把因此腾出的数量纳入分层处理。
async function voidCompletedPackage(conn, packageId, { operator, reason = '改单调整' } = {}) {
  // 统一锁序：始终先锁 warehouse_tasks、再锁 packages，与本模块其余写路径保持一致，避免 AB-BA 死锁
  const [[pkgRef]] = await conn.query(
    'SELECT warehouse_task_id FROM packages WHERE id=?',
    [packageId],
  )
  if (!pkgRef) throw new AppError('箱子不存在', 404)

  const [[task]] = await conn.query(
    'SELECT id, status FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
    [pkgRef.warehouse_task_id],
  )
  if (!task) throw new AppError('任务不存在', 404)

  const [[pkg]] = await conn.query(
    'SELECT id, status, warehouse_task_id, barcode FROM packages WHERE id=? FOR UPDATE',
    [packageId],
  )
  if (!pkg) throw new AppError('箱子不存在', 404)
  if (Number(pkg.warehouse_task_id) !== Number(task.id)) throw new AppError('箱子归属任务已变化', 409)
  if (Number(pkg.status) === 3) throw new AppError('该箱已作废，无需重复操作', 400)

  const [items] = await conn.query(
    'SELECT product_id, product_code, product_name, unit, qty FROM package_items WHERE package_id=?',
    [packageId],
  )

  await conn.query('UPDATE packages SET status=3 WHERE id=?', [packageId])

  // 已完成箱子大概率已经进入打印链，参照 warehouse-tasks.command.js 取消流程里的既有处理：
  // 未完成/未确认的打印任务作废，已完成的打印记录保留作审计，不回滚。
  await conn.query(
    `UPDATE print_jobs SET status = 3, error_message = ?, ack_token = NULL
     WHERE ref_type = 'package' AND ref_id = ? AND status IN (0, 1, 4)`,
    [reason, packageId],
  )
  // 同步作废该箱尚未向快递平台提交的物流运单，避免后台 worker 继续为已作废箱子取号
  await conn.query(
    `UPDATE logistics_waybills SET status = 5, error_message = ?
     WHERE package_id = ? AND status IN (1, 4) AND direct_request IS NULL`,
    [`箱子已作废：${reason}`, packageId],
  )

  return {
    id: Number(packageId),
    barcode: pkg.barcode,
    warehouseTaskId: Number(pkg.warehouse_task_id),
    status: 3,
    statusName: '已作废',
    items: items.map(i => ({
      productId: Number(i.product_id),
      productCode: i.product_code,
      productName: i.product_name,
      unit: i.unit,
      qty: Number(i.qty),
    })),
    operator: operator ? { userId: operator.userId ?? null, realName: operator.realName ?? null } : null,
  }
}

function packageLabelJobKey(packageId) {
  return `package_label:package:${Number(packageId)}`
}

async function findActivePackageLabelJob(exec, packageId) {
  const [[job]] = await exec.query(
    `SELECT id, status
     FROM print_jobs
     WHERE job_unique_key=? AND status IN (0, 1, 2, 4)
     ORDER BY id DESC LIMIT 1`,
    [packageLabelJobKey(packageId)],
  )
  return job || null
}

async function buildFinishedPackagePrintResult(exec, packageId, warehouseTaskId, job) {
  const [[{ remaining }]] = await exec.query(
    'SELECT COUNT(*) AS remaining FROM packages WHERE warehouse_task_id=? AND status=1',
    [warehouseTaskId],
  )
  // unprintable（无可用打印机，只留记录）不参与派发提示判断，否则会被说成「客户端未绑定」
  const dispatchHint = job?.id && !job.unprintable
    ? await printJobs.getDispatchHintForJob(job.printerCode, Number(job.id), exec)
    : null
  const isAwaiting = Number(job.status) === 4
  return {
    id: Number(packageId),
    warehouseTaskId: Number(warehouseTaskId),
    status: 2,
    statusName: '已完成',
    allPackagesDone: Number(remaining) === 0,
    printQueued: !isAwaiting,
    awaitingPrint: isAwaiting,
    printJobId: Number(job.id),
    printJobStatus: Number(job.status),
    printJob: {
      id: Number(job.id),
      jobType: job.jobType ?? 'package_label',
      status: Number(job.status),
      statusKey: job.statusKey ?? null,
      printStateLabel: job.printStateLabel ?? null,
      printerId: job.printerId ?? null,
      printerCode: job.printerCode ?? null,
      printerName: job.printerName ?? null,
      dispatchHint,
    },
  }
}

// ─── 完成箱子并保持打印链原子性 ────────────────────────────────────────────────
async function markPackageFinishedWithinTransaction(conn, packageId) {
  // 锁序同 addItem/removeItem/voidPackage：peek → 锁任务 → 锁箱 → 复查归属
  const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
  if (!peek) throw new AppError('箱子不存在', 404)

  const [[taskRow]] = await conn.query(
    'SELECT id, status, task_no, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id=? FOR UPDATE',
    [peek.warehouse_task_id],
  )
  if (!taskRow || Number(taskRow.status) !== WT_STATUS.PACKING) {
    throw new AppError('任务不在待打包状态，禁止完成装箱', 400)
  }
  if (taskRow.cancel_requested_at) {
    throw new AppError('该任务正在拣货退回中，禁止继续打包操作', 409)
  }
  if (taskRow.adjustment_requested_at) {
    throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
  }

  const [[pkg]] = await conn.query(
    'SELECT id, status, warehouse_task_id FROM packages WHERE id=? FOR UPDATE',
    [packageId],
  )
  if (!pkg) throw new AppError('箱子不存在', 404)
  if (Number(pkg.warehouse_task_id) !== Number(taskRow.id)) {
    throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
  }
  if (Number(pkg.status) === 3) throw new AppError('该箱已作废，无法完成打包', 400)
  const alreadyFinished = Number(pkg.status) === 2

  if (!alreadyFinished) {
    const [[{ cnt }]] = await conn.query(
      'SELECT COUNT(*) AS cnt FROM package_items WHERE package_id=?',
      [packageId],
    )
    if (cnt === 0) throw new AppError('箱子内没有商品，无法完成打包', 400)

    await conn.query('UPDATE packages SET status=2 WHERE id=?', [packageId])
  }

  const [[{ remaining }]] = await conn.query(
    'SELECT COUNT(*) AS remaining FROM packages WHERE warehouse_task_id=? AND status=1',
    [pkg.warehouse_task_id],
  )
  if (!alreadyFinished && remaining > 0) {
    try {
      await recordEvent(conn, {
        taskId: pkg.warehouse_task_id,
        taskNo: taskRow.task_no ?? '',
        eventType: WT_EVENT.PACK_PROGRESS,
        detail: { packageId, remaining },
      })
    } catch (_) {
      // 打包进度事件为 best-effort：记录失败不应阻断打包主流程，故静默忽略
    }
  }

  return {
    id: packageId,
    warehouseTaskId: Number(pkg.warehouse_task_id),
    status: 2,
    statusName: '已完成',
    allPackagesDone: Number(remaining) === 0,
  }
}

/**
 * 完成箱子（finish）。**幂等回执与业务在同一个 conn、同一个事务内**。
 *
 * 修前是两段：controller 用 **pool** 做 `beginResourceOperationRequest`（先于范围 / 设备仓校验），
 * service 的业务在**自己的事务**里 commit，controller 之后才 `completeOperationRequest` 写回执；
 * 且回执构建 `buildFinishedPackagePrintResult(pool, ...)` 发生在 **commit 之后**。
 * 这留下三处问题：① 重放绕过范围 / 设备仓校验；② 「业务已提交、回执未落」的窗口；
 * ③ 回执构建自身失败时业务已提交、调用方却拿不到结果。
 * 现在统一为：**锁任务 → 范围 / 设备仓校验 → 幂等 begin/replay → 业务 → 同事务内构建回执 → 落回执 → commit**。
 *
 * 锁序与 addItem/removeItem/voidPackage 一致：peek → 锁任务 → 锁箱 → 复查归属（task → package）。
 */
async function finishPackage(packageId, { requestKey, userId, createdBy, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const conn = await pool.getConnection()
  try {
    // 在事务外定位箱子，锁住所属任务与箱后复核。
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
    if (!peek) throw new AppError('箱子不存在', 404)
    await conn.beginTransaction()

    const [[taskRow]] = await conn.query(
      'SELECT id, status, warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!taskRow) throw new AppError('任务不存在', 404)
    // 范围 / PDA 设备仓校验必须**先于**幂等 begin：否则重放会绕过越权校验拿到原回执
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    // peek 是**无锁**读：期间箱可能已被移到别的任务。在幂等 begin / replay **之前**锁箱并复查归属，
    // 避免把**过时的、其实属于别的任务**的原回执（或原箱状态）当作本任务的完成结果回放出去。
    const [[pkgPeek]] = await conn.query(
      'SELECT warehouse_task_id FROM packages WHERE id=? FOR UPDATE',
      [packageId],
    )
    if (!pkgPeek) throw new AppError('箱子不存在', 404)
    if (Number(pkgPeek.warehouse_task_id) !== Number(taskRow.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      // base action：helper 会**无条件**再拼 `.resourceId`，所以这里传 `package.finish`
      action: 'package.finish',
      userId: userId || null,
      resourceType: 'package',
      resourceId: packageId,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData
    }

    // 已完成箱的「重复完成」捷径：保留既有语义 —— 无键（或新键）再次完成时返回既有结果，
    // **不重复入队**打印任务。注意这发生在**成功重放之后**，不会顶替原回执。
    const [[pkgNow]] = await conn.query('SELECT id, status FROM packages WHERE id=? FOR UPDATE', [packageId])
    if (Number(pkgNow?.status) === 2) {
      const existingJob = await findActivePackageLabelJob(conn, packageId)
      if (existingJob) {
        const shortcut = await buildFinishedPackagePrintResult(conn, packageId, peek.warehouse_task_id, existingJob)
        await completeOperationRequest(conn, requestState, {
          data: shortcut,
          message: '箱子已完成并已进入打印链',
          resourceType: 'package',
          resourceId: packageId,
        })
        await conn.commit()
        return shortcut
      }
    }

    const result = await markPackageFinishedWithinTransaction(conn, packageId)

    const job = await printJobs.enqueuePackageLabelJob({
      conn,
      packageId,
      createdBy: createdBy ?? null,
      requestPurpose: 'initial',
      jobUniqueKey: packageLabelJobKey(packageId),
      manualHold: true,
    })
    if (!job) {
      throw new AppError(
        '箱贴待打印记录创建失败，请检查箱子信息后重试',
        409,
        'PACKAGE_LABEL_JOB_NOT_QUEUED',
      )
    }

    // 电子面单（文档 06）：销售单已指定承运商时，在同一事务内写一条"待取号"运单记录。
    // 纯 DB INSERT、零 HTTP（真正取号由 scheduler 异步 worker 事务外完成），
    // uk_package 幂等；未指定承运商则返回 null 不建单，对打包主流程零影响。
    await logisticsSvc.createPendingWaybillTx(conn, { packageId, createdBy: createdBy ?? null })

    // 回执**在同一事务内**构建：打印任务是本事务刚 INSERT 的行，必须用同一个 conn 读，
    // 用 pool 会因为读不到未提交行而抛 `PRINT_JOB_NOT_FOUND` 404，把整个完成动作回滚。
    const payload = await buildFinishedPackagePrintResult(conn, packageId, result.warehouseTaskId, job)
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '箱子已完成并已进入打印链',
      resourceType: 'package',
      resourceId: packageId,
    })
    await conn.commit()
    return payload
  } catch (e) {
    await conn.rollback()
    // 失败即**整体回滚**：业务改动与 begin 写的 pending 行一并消失。**不**另开一条事务补失败回执：
    //   · 未通过范围 / 设备校验的请求不该留下任何回执行（否则等于给越权请求留痕）；
    //   · 瞬时故障（读 / 回执写入）之后，调用方**用原键重试必须能正常成功** ——
    //     补一条 failed 行会把这次重试永久挡成 409；
    //   · 与本模块其它关键操作（add / remove / void）一致：回滚即无行，不额外造回执。
    throw e
  } finally {
    conn.release()
  }
}

// ─── 按条码查询箱子（含任务信息 + 所有箱的明细）────────────────────────────────
async function getByBarcode(barcode, scopeWarehouseIds = null) {
  const [[pkg]] = await pool.query(
    `SELECT p.id, p.barcode, p.status, p.warehouse_task_id, p.ship_verified_at,
            wt.task_no, wt.customer_name, wt.warehouse_name, wt.warehouse_id,
            wt.status AS task_status, wt.priority AS task_priority,
            wt.cancel_requested_at, wt.adjustment_requested_at
     FROM packages p
     JOIN warehouse_tasks wt ON wt.id = p.warehouse_task_id
     WHERE p.barcode = ? AND wt.deleted_at IS NULL`,
    [barcode],
  )
  if (!pkg) throw new AppError('箱子不存在', 404)
  assertBoundWarehouseInScope(scopeWarehouseIds, pkg.warehouse_id, '仓库任务')
  const inboundThresholds = await getInboundClosureThresholds()

  // 返回该任务下所有箱子的明细（方便一次展示全订单）；打印汇总排除已作废箱子（status=3）
  const allPkgs = await listByTask(pkg.warehouse_task_id, scopeWarehouseIds)
  const activePkgs = allPkgs.filter(p => Number(p.status) !== 3)
  const allPkgIds = activePkgs.map(p => Number(p.id)).filter(n => Number.isFinite(n) && n > 0)
  const [printRows] = allPkgIds.length
    ? await pool.query(
        `SELECT
            j.id AS job_id,
            j.status,
            j.updated_at,
            j.error_message,
            pr.code AS printer_code,
            pr.name AS printer_name
         FROM packages p
         LEFT JOIN (
           SELECT j1.*
           FROM print_jobs j1
           INNER JOIN (
             SELECT ref_id, MAX(id) AS max_id
             FROM print_jobs
             WHERE ref_type = 'package' AND ref_id IN (${allPkgIds.map(() => '?').join(',')})
             GROUP BY ref_id
           ) latest ON latest.max_id = j1.id
         ) j ON j.ref_id = p.id AND j.ref_type = 'package'
         LEFT JOIN printers pr ON pr.id = j.printer_id
         WHERE p.warehouse_task_id = ? AND p.status <> 3`,
        [...allPkgIds, pkg.warehouse_task_id],
      )
    : [[]]
  const printSummary = buildPackagePrintSummary(printRows, activePkgs.length, {
    timeoutMinutes: inboundThresholds.printTimeoutMinutes,
  })
  const directWaybillSummary = await queryTaskDirectWaybillSummary(pool, pkg.warehouse_task_id)

  // 查询本任务关联的非直连/手动待打印电子面单（status=4），便于 PDA 出库页一键出纸
  let waybillPrintJobIds = []
  if (allPkgIds.length) {
    const [wbJobs] = await pool.query(
      `SELECT j.id
         FROM print_jobs j
         LEFT JOIN logistics_waybills lw ON j.ref_type = 'waybill' AND lw.id = j.ref_id
        WHERE j.status = 4
          AND (
            (j.ref_type = 'waybill' AND lw.package_id IN (?))
            OR (j.job_type = 'waybill' AND j.ref_type = 'package' AND j.ref_id IN (?))
          )
        ORDER BY j.id ASC`,
      [allPkgIds, allPkgIds],
    )
    waybillPrintJobIds = wbJobs.map(r => Number(r.id)).filter(n => Number.isSafeInteger(n) && n > 0)
  }

  const { listShipPhotosByTask } = require('../warehouse-tasks/warehouse-tasks.ship-photos')
  const shipPhotos = await listShipPhotosByTask(pool, pkg.warehouse_task_id)

  return {
    packageId:        pkg.id,
    barcode:          pkg.barcode,
    packageStatus:    pkg.status,
    packageStatusName: pkg.status === 3 ? '已取消' : pkg.status === 2 ? '已完成' : '打包中',
    shipVerifiedAt:   pkg.ship_verified_at || null,
    warehouseTaskId:  pkg.warehouse_task_id,
    taskNo:           pkg.task_no,
    priority:         Number(pkg.task_priority || 2),
    customerName:     pkg.customer_name,
    warehouseName:    pkg.warehouse_name,
    warehouseTaskStatus:     pkg.task_status,
    warehouseTaskStatusName: WT_STATUS_NAME[Number(pkg.task_status)] ?? null,
    taskStatus:       pkg.task_status,
    taskStatusName:   WT_STATUS_NAME[Number(pkg.task_status)] ?? null,
    cancelRequestedAt: pkg.cancel_requested_at || null,
    adjustmentPending: Boolean(pkg.adjustment_requested_at),
    printSummary,
    directWaybillSummary,
    waybillPrintJobIds,
    shipPhotos,
    packages:         allPkgs,
  }
}

// ─── PDA 出库逐箱扫码核对落库（跨设备/刷新续扫 + 后端出库强门控）─────────────────
async function verifyShipPackage(packageId, { userId = null, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const pid = Number(packageId)
  if (!Number.isInteger(pid) || pid <= 0) throw new AppError('箱子 ID 非法', 400)
  const conn = await pool.getConnection()
  try {
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id = ?', [pid])
    if (!peek) throw new AppError('箱子不存在', 404, 'PACKAGE_NOT_FOUND')
    await conn.beginTransaction()
    const [[taskRow]] = await conn.query(
      'SELECT id, status, warehouse_id, cancel_requested_at, adjustment_requested_at FROM warehouse_tasks WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!taskRow) throw new AppError('任务不存在', 404)
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })
    if (taskRow.cancel_requested_at) throw new AppError('该任务正在拣货退回中，禁止出库核对', 409)
    if (taskRow.adjustment_requested_at) throw new AppError('该任务有改单正在等待仓库确认，请先处理完成', 409)
    if (Number(taskRow.status) !== WT_STATUS.SHIPPING) {
      throw new AppError(`任务当前状态为「${WT_STATUS_NAME[Number(taskRow.status)] || taskRow.status}」，暂不能出库核对`, 400)
    }
    const [[pkg]] = await conn.query(
      'SELECT id, barcode, status, warehouse_task_id, ship_verified_at FROM packages WHERE id = ? FOR UPDATE',
      [pid],
    )
    if (!pkg) throw new AppError('箱子不存在', 404, 'PACKAGE_NOT_FOUND')
    if (Number(pkg.warehouse_task_id) !== Number(taskRow.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }
    if (Number(pkg.status) !== 2) {
      throw new AppError(Number(pkg.status) === 3 ? '该箱已作废，无法出库核对' : '该箱尚未封箱，无法出库核对', 400)
    }
    const now = pkg.ship_verified_at ? new Date(pkg.ship_verified_at) : new Date()
    if (!pkg.ship_verified_at) {
      await conn.query(
        'UPDATE packages SET ship_verified_at = ?, ship_verified_by = ? WHERE id = ?',
        [now, userId ?? null, pid],
      )
    }
    const [[counts]] = await conn.query(
      `SELECT COUNT(*) AS total_active,
              SUM(CASE WHEN ship_verified_at IS NOT NULL THEN 1 ELSE 0 END) AS verified_count
         FROM packages
        WHERE warehouse_task_id = ? AND status = 2`,
      [taskRow.id],
    )
    await conn.commit()
    const totalActiveCount = Number(counts?.total_active || 0)
    const verifiedCount = Number(counts?.verified_count || 0)
    return {
      packageId: pid,
      barcode: pkg.barcode,
      warehouseTaskId: Number(taskRow.id),
      shipVerifiedAt: now.toISOString(),
      verifiedCount,
      totalActiveCount,
      allVerified: totalActiveCount > 0 && verifiedCount >= totalActiveCount,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

// ─── 取消任务下所有未取消包裹 ────────────────────────────────────────────────
async function cancelByTaskId(conn, taskId) {
  const [result] = await conn.query(
    `UPDATE packages SET status = 3
     WHERE warehouse_task_id = ? AND status IN (1, 2)`,
    [taskId],
  )
  return result.affectedRows
}

/**
 * 补打箱贴（`package.print-label`）。
 *
 * 与 `finishPackage` 同口径，压在一处：
 *   · **范围 / 设备仓校验先于**幂等 begin/replay（否则越权重放能拿回原回执）；
 *   · 锁序 task → package，并在 begin 前**复核箱归属**（peek 无锁读期间箱可能被挪走）；
 *   · 幂等回执、入队、dispatchHint、complete **同一 conn 同一事务**，失败整体 rollback ——
 *     既不留下「队列已提交、回执未落」的半成功窗口，也不会用一条 PENDING 把原 key 永久挡住；
 *   · 缺箱在 begin **之前**明确 404：不留回执行、不留队列行，原 key 在故障消除后可直接重试。
 */
async function printPackageLabel(packageId, { requestKey, userId, scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  if (!Number.isInteger(packageId) || packageId <= 0) throw new AppError('箱子 ID 非法', 400)

  const conn = await pool.getConnection()
  try {
    // 在事务外定位箱子，锁住所属任务与箱后复核。
    const [[peek]] = await conn.query('SELECT warehouse_task_id FROM packages WHERE id=?', [packageId])
    if (!peek) throw new AppError('箱子不存在', 404, 'PACKAGE_NOT_FOUND')
    await conn.beginTransaction()

    const [[taskRow]] = await conn.query(
      'SELECT id, status, warehouse_id FROM warehouse_tasks WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [peek.warehouse_task_id],
    )
    if (!taskRow) throw new AppError('箱子所属任务不存在', 404, 'PACKAGE_TASK_NOT_FOUND')
    assertTaskScope(taskRow, { scopeWarehouseIds, pdaWarehouseId })

    const [[pkgRow]] = await conn.query('SELECT warehouse_task_id, status FROM packages WHERE id=? FOR UPDATE', [packageId])
    if (!pkgRow) throw new AppError('箱子不存在', 404, 'PACKAGE_NOT_FOUND')
    if (Number(pkgRow.warehouse_task_id) !== Number(taskRow.id)) {
      throw new AppError('箱子所属任务已变化，请刷新后重试', 409, 'PACKAGE_TASK_CHANGED')
    }

    const requestState = await beginResourceOperationRequest(conn, {
      requestKey,
      // base action：helper 会**无条件**再拼 `.resourceId`，传 scoped 会拼成两截
      action: 'package.print-label',
      userId: userId || null,
      resourceType: 'package',
      resourceId: packageId,
    })
    if (requestState.replay) {
      // 回放**之前**先做回执自洽校验（与查询入口共用同一个纯函数）：修复「同一 requestKey 跨箱」
      // 之前落库的成功回执，可能是「B 箱的资源 id + A 箱的 job」——照旧回放等于让 B 箱拿 A 的箱贴。
      assertPrintLabelReceiptConsistent('package.print-label', {
        status: 'success',
        data: requestState.responseData,
        resourceId: packageId,
      })
      await conn.rollback()
      return { replay: true, data: requestState.responseData, message: requestState.responseMessage }
    }
    if (Number(pkgRow.status) !== 2) {
      throw new AppError(
        Number(pkgRow.status) === 3 ? '已作废的箱子不能打印箱贴' : '箱子尚未完成封箱，请先完成装箱后再打印箱贴',
        400,
        'PACKAGE_NOT_FINISHED',
      )
    }

    // 若同箱已存在待手动打印（status=4）的箱贴任务，直接原地释放为 status=0，避免生成重复孤儿单。
    const [[heldJob]] = await conn.query(
      `SELECT j.id, j.job_type, j.ref_type, j.ref_id, j.ref_code, j.printer_id, j.content_type, j.content,
              pr.code AS printer_code, pr.name AS printer_name
         FROM print_jobs j
         LEFT JOIN printers pr ON pr.id = j.printer_id
        WHERE j.ref_type = 'package' AND j.ref_id = ? AND j.status = 4
        ORDER BY j.id DESC LIMIT 1 FOR UPDATE`,
      [packageId],
    )
    let job
    if (heldJob && heldJob.printer_id != null && heldJob.content) {
      await conn.query(
        'UPDATE print_jobs SET status = 0, error_message = NULL, updated_at = NOW() WHERE id = ? AND status = 4',
        [heldJob.id],
      )
      job = {
        id: Number(heldJob.id),
        jobType: heldJob.job_type,
        refType: heldJob.ref_type,
        refId: Number(heldJob.ref_id),
        refCode: heldJob.ref_code,
        status: 0,
        statusKey: 'pending',
        printerId: Number(heldJob.printer_id),
        printerCode: heldJob.printer_code ?? null,
        printerName: heldJob.printer_name ?? null,
        contentType: heldJob.content_type,
        content: heldJob.content,
        unprintable: false,
      }
    } else {
      job = await printJobs.enqueuePackageLabelJob({
        conn,
        packageId,
        createdBy: userId ?? null,
        // 幂等键绑「资源 ID + **完整** requestKey」：只带 key 时，同一 key 用到另一只箱上会命中
        // 前一只箱的活跃 job（createRecord 见同 key + 同仓 + 同 jobType 即原样返回），
        // 后一只箱根本没进队、调用方却拿到「已加入打印队列」和**别人的** job。
        // 不做截断——截断会引入隐式碰撞；确实超长时由 createRecord 明确 400 拒绝，事务整体回滚。
        requestPurpose: 'reprint',
        jobUniqueKey: requestKey ? `package_label:${packageId}:${requestKey}` : null,
      })
    }
    if (!job) throw new AppError('箱贴未进入打印链，请检查打印配置后重试', 409, 'PACKAGE_LABEL_NOT_ENQUEUED')

    if (job.unprintable) {
      // 没有可用打印机时后端仍留一条打印记录（箱贴始终有迹可查、之后可补打），
      // 但这不等于「已加入打印队列」——必须明确提示先去绑定打印机。
      const payload = { queued: false, job: null, noPrinter: true }
      await completeOperationRequest(conn, requestState, {
        data: payload,
        message: '未绑定可用打印机，已记录本次打印',
        resourceType: 'package',
        resourceId: packageId,
      })
      await conn.commit()
      return { data: payload, message: '未绑定可用打印机，已记录本次打印；请先绑定打印机，再到打印记录页补打' }
    }

    // dispatchHint 必须用**同一 conn**：否则读不到本事务刚插入的 job（findById 抛 404）
    const dispatchHint = await printJobs.getDispatchHintForJob(job.printerCode, job.id, conn)
    const payload = { queued: true, job: { ...job, dispatchHint } }
    await completeOperationRequest(conn, requestState, {
      data: payload,
      message: '已加入打印队列',
      resourceType: 'package',
      resourceId: packageId,
    })
    await conn.commit()
    return { data: payload, message: '已加入打印队列' }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  listByTask,
  createPackage,
  addItem,
  removeItem,
  voidPackage,
  voidCompletedPackage,
  finishPackage,
  printPackageLabel,
  getByBarcode,
  verifyShipPackage,
  cancelByTaskId,
}
