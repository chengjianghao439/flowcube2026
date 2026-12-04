const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { assertInScope } = require('../../utils/warehouseScope')
const { roundQty } = require('../../utils/unitConversion')
const { WT_STATUS } = require('../../constants/warehouseTaskStatus')
const { safeJsonParse } = require('../../utils/safeJsonParse')

const WB_STATUS_VOID = 5
const SENDER_SETTING_KEYS = ['company_name', 'company_contact', 'company_phone', 'company_address']
const CN_BATCH_NUMS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

function formatBatchLabel(batchNo) {
  const n = Number(batchNo)
  if (!Number.isInteger(n) || n <= 0) return `第${batchNo}批`
  if (n <= 10) return `第${CN_BATCH_NUMS[n]}批`
  if (n < 20) return `第十${CN_BATCH_NUMS[n - 10]}批`
  if (n < 100) {
    const tens = Math.floor(n / 10)
    const ones = n % 10
    return `第${CN_BATCH_NUMS[tens]}十${ones ? CN_BATCH_NUMS[ones] : ''}批`
  }
  return `第${n}批`
}

function parseTrackingNumbers(raw) {
  if (!raw) return []
  let parsed = raw
  if (typeof raw === 'string') {
    try { parsed = safeJsonParse(raw, 'waybill.tracking_numbers') } catch { return [] }
  }
  if (!Array.isArray(parsed)) return []
  return parsed.map(v => String(v || '').trim()).filter(Boolean)
}

function parseShipmentJson(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      const parsed = safeJsonParse(raw, 'waybill.shipment_json')
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  return {}
}

function summarizeByUnit(items, qtyKey = 'qty') {
  const byUnit = new Map()
  for (const item of items) {
    const qty = roundQty(item[qtyKey])
    if (!(qty > 0)) continue
    const unit = item.unit || '件'
    byUnit.set(unit, roundQty((byUnit.get(unit) || 0) + qty))
  }
  return Array.from(byUnit.entries()).map(([unit, qty]) => ({ unit, qty }))
}

function uniqueStrings(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    const v = String(item || '').trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/**
 * 读取已出库销售订单的「发货清单（装箱单）」：
 * - 仅纳入已出库（warehouse_tasks.status = 7）任务下已完成（packages.status = 2）的箱子；
 * - 按出库时间顺序为各已出库任务编排批次号（第一批、第二批…）；
 * - 同箱同商品因 label_container_id 产生的多行 package_items 自动按 (package_id, product_id) 合并求和；
 * - 汇总订单剩余未发货明细（orderedQty - shippedQty > 0），供收货人核对后续待补发商品；
 * - 严格校验整单仓库范围，且不返回任何价格/成本/订单金额字段。
 */
async function getPackingList(saleOrderId, { taskId = null, scopeWarehouseIds = null } = {}) {
  const orderId = Number(saleOrderId)
  if (!Number.isInteger(orderId) || orderId <= 0) {
    throw new AppError('销售单编号无效', 400, 'INVALID_SALE_ORDER_ID')
  }

  let requestedTaskId = null
  if (taskId !== null && taskId !== undefined && String(taskId).trim() !== '') {
    const parsedTaskId = Number(taskId)
    if (!Number.isInteger(parsedTaskId) || parsedTaskId <= 0) {
      throw new AppError('出库任务编号无效', 400, 'SALE_PACKING_LIST_INVALID_TASK_ID')
    }
    requestedTaskId = parsedTaskId
  }

  const [orderRows] = await pool.query(
    `SELECT so.id, so.order_no, so.status, so.customer_id, so.customer_name,
            so.warehouse_id, so.warehouse_name, so.sale_date, so.created_at,
            so.carrier_id, so.carrier, c.name AS carrier_name,
            so.receiver_name, so.receiver_phone, so.receiver_address,
            so.remark, so.commercial_model
     FROM sale_orders so
     LEFT JOIN carriers c ON c.id = so.carrier_id AND c.deleted_at IS NULL
     WHERE so.id = ? AND so.deleted_at IS NULL
     LIMIT 1`,
    [orderId],
  )
  const so = orderRows[0]
  if (!so) {
    throw new AppError('销售单不存在', 404, 'SALE_ORDER_NOT_FOUND')
  }

  const [taskRows] = await pool.query(
    `SELECT id, task_no, warehouse_id, warehouse_name, status, shipped_at
     FROM warehouse_tasks
     WHERE sale_order_id = ? AND deleted_at IS NULL
     ORDER BY (shipped_at IS NULL) ASC, shipped_at ASC, id ASC`,
    [orderId],
  )

  // 指定单批 taskId 时，只校验该批次对应仓库权限（支持多仓销售单的分仓仓管打印本仓装箱单）；
  // 未指定 taskId（整单装箱单）时，维持整单全部仓库范围校验。
  if (requestedTaskId !== null) {
    const targetTask = taskRows.find(t => Number(t.id) === requestedTaskId)
    if (targetTask) {
      assertInScope(scopeWarehouseIds, targetTask.warehouse_id, '销售单')
    } else {
      assertInScope(scopeWarehouseIds, so.warehouse_id, '销售单')
    }
  } else {
    assertInScope(scopeWarehouseIds, so.warehouse_id, '销售单')
    for (const t of taskRows) {
      assertInScope(scopeWarehouseIds, t.warehouse_id, '销售单')
    }
  }

  // 读取全部销售单明细：既用于整单仓库范围校验，也用于计算「未发货明细」
  const [orderItemRows] = await pool.query(
    `SELECT product_id, product_code, product_name, article_number, spec, color, unit,
            quantity, COALESCE(shipped_qty, 0) AS shipped_qty,
            COALESCE(warehouse_id, ?) AS warehouse_id
     FROM sale_order_items
     WHERE order_id = ?
     ORDER BY id ASC`,
    [so.warehouse_id, orderId],
  )
  if (requestedTaskId === null) {
    for (const row of orderItemRows) {
      assertInScope(scopeWarehouseIds, row.warehouse_id, '销售单')
    }
  }

  // 待出库（已完成封箱，status=6）与已出库（status=7）均支持打印发货清单/装箱单，
  // 便于封箱后、交接物流前随箱放入纸质装箱单；未完成打包（status<=5）仍拒绝。
  // 限仓用户指定单仓 taskId 时，过滤掉未授权仓库的批次与明细，避免跨仓信息泄漏。
  const allowedWhSet = Array.isArray(scopeWarehouseIds) ? new Set(scopeWarehouseIds.map(Number)) : null
  const visibleTaskRows = (requestedTaskId !== null && allowedWhSet)
    ? taskRows.filter(t => allowedWhSet.has(Number(t.warehouse_id)))
    : taskRows
  const visibleOrderItemRows = (requestedTaskId !== null && allowedWhSet)
    ? orderItemRows.filter(r => allowedWhSet.has(Number(r.warehouse_id)))
    : orderItemRows
  const shippedTaskRows = visibleTaskRows.filter(t => [WT_STATUS.SHIPPING, WT_STATUS.SHIPPED].includes(Number(t.status)))
  if (!shippedTaskRows.length) {
    throw new AppError('订单尚未完成打包出库，暂无法生成发货清单', 409, 'SALE_PACKING_LIST_NOT_SHIPPED')
  }

  const allShippedTaskIds = shippedTaskRows.map(t => Number(t.id))
  const [allShippedPkgRows] = await pool.query(
    `SELECT id, warehouse_task_id, barcode, status, remark, created_at, updated_at
     FROM packages
     WHERE warehouse_task_id IN (?) AND status = 2
     ORDER BY warehouse_task_id ASC, id ASC`,
    [allShippedTaskIds],
  )

  const boxCountByTaskId = new Map()
  for (const pkg of allShippedPkgRows) {
    const tid = Number(pkg.warehouse_task_id)
    boxCountByTaskId.set(tid, (boxCountByTaskId.get(tid) || 0) + 1)
  }

  const shippedTasks = shippedTaskRows.map((t, idx) => {
    const batchNo = idx + 1
    return {
      taskId: Number(t.id),
      taskNo: t.task_no,
      batchNo,
      batchLabel: formatBatchLabel(batchNo),
      warehouseId: t.warehouse_id != null ? Number(t.warehouse_id) : null,
      warehouseName: t.warehouse_name || '',
      status: Number(t.status),
      shippedAt: t.shipped_at || null,
      boxCount: boxCountByTaskId.get(Number(t.id)) || 0,
    }
  })

  let selectedTasks = shippedTasks
  if (requestedTaskId !== null) {
    const matched = shippedTasks.find(t => t.taskId === requestedTaskId)
    if (!matched) {
      throw new AppError('指定的已出库任务不存在或不属于该销售单', 404, 'SALE_PACKING_LIST_TASK_NOT_FOUND')
    }
    selectedTasks = [matched]
  }

  const selectedTaskIds = selectedTasks.map(t => t.taskId)
  const selectedTaskIdSet = new Set(selectedTaskIds)
  const taskMap = new Map(selectedTasks.map(t => [t.taskId, t]))
  const taskOrderIndex = new Map(selectedTasks.map((t, idx) => [t.taskId, idx]))

  const selectedPkgRows = allShippedPkgRows
    .filter(p => selectedTaskIdSet.has(Number(p.warehouse_task_id)))
    .sort((a, b) => {
      const ta = taskOrderIndex.get(Number(a.warehouse_task_id)) ?? 999
      const tb = taskOrderIndex.get(Number(b.warehouse_task_id)) ?? 999
      if (ta !== tb) return ta - tb
      return Number(a.id) - Number(b.id)
    })

  const pkgIds = selectedPkgRows.map(p => Number(p.id))
  const [rawItemRows] = pkgIds.length
    ? await pool.query(
        `SELECT pi.package_id, pi.product_id, pi.product_code, pi.product_name,
                pi.article_number, pi.spec, pi.color, pi.unit, pi.qty
         FROM package_items pi
         WHERE pi.package_id IN (?)
         ORDER BY pi.id ASC`,
        [pkgIds],
      )
    : [[]]

  const [waybillRows] = await pool.query(
    `SELECT id, warehouse_task_id, package_id, package_barcode,
            carrier_name, tracking_no, tracking_numbers, shipment_json, status
     FROM logistics_waybills
     WHERE sale_order_id = ? AND warehouse_task_id IN (?) AND status != ?
     ORDER BY id ASC`,
    [orderId, selectedTaskIds, WB_STATUS_VOID],
  )

  const [settingRows] = await pool.query(
    'SELECT key_name, value FROM sys_settings WHERE key_name IN (?)',
    [SENDER_SETTING_KEYS],
  )
  const settingMap = Object.fromEntries(settingRows.map(r => [r.key_name, (r.value || '').trim()]))

  // 按箱索引运单信息（优先匹配 package_id；直连整批母子单 package_id=NULL 时按 shipment_json.packages 映射；
  // 仅纯任务级无箱归属运单写入 taskFallbackWaybillsByTaskId 作为箱级回退池，防止单箱运单污染同任务其他无单箱）
  const waybillsByPkgId = new Map()
  const taskFallbackWaybillsByTaskId = new Map()
  const waybillsByTaskId = new Map()
  const orderCarrierCandidates = [so.carrier_name, so.carrier]
  const orderTrackingNos = []
  for (const wb of waybillRows) {
    const tracks = uniqueStrings([wb.tracking_no, ...parseTrackingNumbers(wb.tracking_numbers)])
    orderTrackingNos.push(...tracks)
    if (wb.carrier_name) orderCarrierCandidates.push(wb.carrier_name)
    const wbInfo = { carrierName: wb.carrier_name || null, trackingNos: tracks }
    let mappedToPackage = false
    if (wb.package_id != null) {
      const pid = Number(wb.package_id)
      const list = waybillsByPkgId.get(pid) || []
      list.push(wbInfo)
      waybillsByPkgId.set(pid, list)
      mappedToPackage = true
    } else if (wb.shipment_json) {
      const parsedShipment = parseShipmentJson(wb.shipment_json)
      const batchPkgs = Array.isArray(parsedShipment?.packages) ? parsedShipment.packages : []
      batchPkgs.forEach((bp, idx) => {
        const pid = Number(bp?.id)
        if (!Number.isFinite(pid) || pid <= 0) return
        const mappedTracks = tracks.length === batchPkgs.length && tracks[idx] ? [tracks[idx]] : tracks
        const list = waybillsByPkgId.get(pid) || []
        list.push({ carrierName: wb.carrier_name || null, trackingNos: mappedTracks })
        waybillsByPkgId.set(pid, list)
        mappedToPackage = true
      })
    }
    if (wb.warehouse_task_id != null) {
      const tid = Number(wb.warehouse_task_id)
      const allList = waybillsByTaskId.get(tid) || []
      allList.push(wbInfo)
      waybillsByTaskId.set(tid, allList)
      if (!mappedToPackage) {
        const fbList = taskFallbackWaybillsByTaskId.get(tid) || []
        fbList.push(wbInfo)
        taskFallbackWaybillsByTaskId.set(tid, fbList)
      }
    }
  }

  // 按 (package_id, product_id) 合并同一箱中因 label_container_id 拆分的重复明细行
  const itemsByPkgId = new Map()
  for (const row of rawItemRows) {
    const pid = Number(row.package_id)
    const prodId = Number(row.product_id)
    const qty = roundQty(row.qty)
    if (!(qty > 0)) continue
    let prodMap = itemsByPkgId.get(pid)
    if (!prodMap) {
      prodMap = new Map()
      itemsByPkgId.set(pid, prodMap)
    }
    const existing = prodMap.get(prodId)
    if (existing) {
      existing.qty = roundQty(existing.qty + qty)
    } else {
      prodMap.set(prodId, {
        productId: prodId,
        productCode: row.product_code || '',
        productName: row.product_name || '',
        articleNumber: row.article_number || null,
        spec: row.spec || null,
        color: row.color || null,
        unit: row.unit || '件',
        qty,
      })
    }
  }

  const totalBoxes = selectedPkgRows.length
  const skuSummaryMap = new Map()
  const allMergedItems = []
  const batchBoxSeq = new Map()

  const packages = selectedPkgRows.map((pkg, idx) => {
    const pid = Number(pkg.id)
    const tid = Number(pkg.warehouse_task_id)
    const task = taskMap.get(tid)
    const boxNo = idx + 1
    const boxNoInBatch = (batchBoxSeq.get(tid) || 0) + 1
    batchBoxSeq.set(tid, boxNoInBatch)

    const mergedItems = Array.from(itemsByPkgId.get(pid)?.values() || []).filter(i => i.qty > 0)
    allMergedItems.push(...mergedItems)

    const pkgWbs = waybillsByPkgId.get(pid) || []
    const fallbackTaskWbs = pkgWbs.length ? pkgWbs : (taskFallbackWaybillsByTaskId.get(tid) || [])
    const boxCarrier = uniqueStrings([
      ...pkgWbs.map(w => w.carrierName),
      ...fallbackTaskWbs.map(w => w.carrierName),
      so.carrier_name,
      so.carrier,
    ])[0] || null
    const boxTrackingNos = uniqueStrings(
      (pkgWbs.length ? pkgWbs : fallbackTaskWbs).flatMap(w => w.trackingNos),
    )

    for (const item of mergedItems) {
      let agg = skuSummaryMap.get(item.productId)
      if (!agg) {
        agg = {
          productId: item.productId,
          productCode: item.productCode,
          productName: item.productName,
          articleNumber: item.articleNumber,
          spec: item.spec,
          color: item.color,
          unit: item.unit,
          totalQty: 0,
          boxes: [],
        }
        skuSummaryMap.set(item.productId, agg)
      }
      agg.totalQty = roundQty(agg.totalQty + item.qty)
      agg.boxes.push({
        boxNo,
        batchNo: task?.batchNo || 1,
        batchLabel: task?.batchLabel || '第一批',
        barcode: pkg.barcode,
        qty: item.qty,
      })
    }

    return {
      id: pid,
      boxNo,
      totalBoxes,
      boxNoInBatch,
      batchTotalBoxes: task?.boxCount || 1,
      batchNo: task?.batchNo || 1,
      batchLabel: task?.batchLabel || '第一批',
      barcode: pkg.barcode,
      warehouseTaskId: tid,
      taskNo: task?.taskNo || '',
      warehouseName: task?.warehouseName || '',
      shippedAt: task?.shippedAt || null,
      remark: pkg.remark || null,
      carrierName: boxCarrier,
      trackingNos: boxTrackingNos,
      skuCount: mergedItems.length,
      qtyByUnit: summarizeByUnit(mergedItems),
      items: mergedItems,
    }
  })

  // 按批次聚合，便于预览、打印与 Excel 清晰展示「第一批」「第二批」分节标题
  const batches = selectedTasks.map(task => {
    const batchBoxes = packages.filter(p => p.warehouseTaskId === task.taskId)
    const batchItems = batchBoxes.flatMap(p => p.items)
    const batchWaybills = waybillsByTaskId.get(task.taskId) || []
    return {
      taskId: task.taskId,
      taskNo: task.taskNo,
      batchNo: task.batchNo,
      batchLabel: task.batchLabel,
      warehouseName: task.warehouseName,
      shippedAt: task.shippedAt,
      boxCount: batchBoxes.length,
      qtyByUnit: summarizeByUnit(batchItems),
      trackingNos: uniqueStrings([
        ...batchBoxes.flatMap(p => p.trackingNos),
        ...batchWaybills.flatMap(w => w.trackingNos),
      ]),
    }
  })

  // 聚合订单未发货明细：已出库(status=7)由 shipped_qty 统计，待出库(status=6)已封箱的货按本批实际装箱量扣除，
  // 避免刚封箱准备随箱打印装箱单时把同一批货同时列为「未发货」。
  const pendingShipPackedByProduct = new Map()
  for (const pkg of packages) {
    const task = taskMap.get(pkg.warehouseTaskId)
    if (task && Number(task.status) === WT_STATUS.SHIPPING) {
      for (const item of pkg.items) {
        pendingShipPackedByProduct.set(
          item.productId,
          roundQty((pendingShipPackedByProduct.get(item.productId) || 0) + item.qty),
        )
      }
    }
  }
  const unshippedMap = new Map()
  for (const row of visibleOrderItemRows) {
    const prodId = Number(row.product_id)
    const orderedQty = roundQty(row.quantity)
    const shippedQty = roundQty(row.shipped_qty)
    if (!(orderedQty > 0)) continue
    const existing = unshippedMap.get(prodId)
    if (existing) {
      existing.orderedQty = roundQty(existing.orderedQty + orderedQty)
      existing.shippedQty = roundQty(existing.shippedQty + shippedQty)
    } else {
      unshippedMap.set(prodId, {
        productId: prodId,
        productCode: row.product_code || '',
        productName: row.product_name || '',
        articleNumber: row.article_number || null,
        spec: row.spec || null,
        color: row.color || null,
        unit: row.unit || '件',
        orderedQty,
        shippedQty,
      })
    }
  }
  const unshippedItems = Array.from(unshippedMap.values())
    .map(item => {
      const pendingPacked = pendingShipPackedByProduct.get(item.productId) || 0
      return {
        ...item,
        unshippedQty: roundQty(Math.max(0, item.orderedQty - item.shippedQty - pendingPacked)),
      }
    })
    .filter(item => item.unshippedQty > 0)

  const skuSummary = Array.from(skuSummaryMap.values())
  const hasUnshippedActiveTask = visibleTaskRows.some(
    t => ![WT_STATUS.SHIPPING, WT_STATUS.SHIPPED, WT_STATUS.CANCELLED].includes(Number(t.status)),
  )
  const isPartialShipment = (Number(so.status) !== 4 && unshippedItems.length > 0)
    || hasUnshippedActiveTask
    || unshippedItems.length > 0
    || (requestedTaskId !== null && shippedTasks.length > 1)
  const isMultiBatch = shippedTasks.length > 1 || isPartialShipment

  const latestShippedAt = selectedTasks
    .map(t => t.shippedAt)
    .filter(Boolean)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())
    .slice(-1)[0] || null

  const currentBatchLabel = selectedTasks.length === 1
    ? selectedTasks[0].batchLabel
    : `${selectedTasks[0].batchLabel}～${selectedTasks[selectedTasks.length - 1].batchLabel}（共 ${selectedTasks.length} 批）`

  return {
    order: {
      id: Number(so.id),
      orderNo: so.order_no,
      status: Number(so.status),
      customerName: so.customer_name || '',
      saleDate: so.sale_date || so.created_at || null,
      shippedAt: latestShippedAt,
      warehouseName: uniqueStrings(selectedTasks.map(t => t.warehouseName)).join('、') || so.warehouse_name || '',
      receiverName: so.receiver_name || '',
      receiverPhone: so.receiver_phone || '',
      receiverAddress: so.receiver_address || '',
      carrierName: uniqueStrings(orderCarrierCandidates)[0] || '',
      trackingNos: uniqueStrings(orderTrackingNos),
      remark: so.remark || '',
      commercialModel: so.commercial_model || null,
      isPartialShipment,
      isMultiBatch,
      currentBatchLabel,
    },
    sender: {
      companyName: settingMap.company_name || '',
      contact: settingMap.company_contact || '',
      phone: settingMap.company_phone || '',
      address: settingMap.company_address || '',
    },
    shippedTasks,
    batches,
    selectedTaskId: requestedTaskId,
    packages,
    skuSummary,
    unshippedItems,
    summary: {
      totalBoxes,
      totalSkuCount: skuSummary.length,
      qtyByUnit: summarizeByUnit(allMergedItems),
      shippedTaskCount: shippedTasks.length,
      selectedTaskCount: selectedTasks.length,
      unshippedSkuCount: unshippedItems.length,
      unshippedQtyByUnit: summarizeByUnit(unshippedItems, 'unshippedQty'),
    },
    emptyReason: totalBoxes === 0 ? 'NO_PACKAGE_RECORDS' : null,
  }
}

module.exports = { getPackingList, formatBatchLabel }
