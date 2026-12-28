const { pool } = require('../../config/db')
const { getInboundPrintDispatchReasonLabel } = require('../inbound-tasks/inbound-tasks.status')
const { deriveInboundBarcodeStatus, deriveGenericBarcodeStatus } = require('../print-jobs/print-jobs.status')
const { getInboundClosureThresholds } = require('../../utils/inboundThresholds')
const { MOVE_TYPE } = require('../../engine/inventoryEngine')
const { scopeFilter } = require('../../utils/warehouseScope')
const difference = (a, b) => (Math.round(Number(a || 0) * 100) - Math.round(Number(b || 0) * 100)) / 100
const identity = [['productCode', '编码'], ['articleNumber', '供应商型号'], ['spec', '型号'], ['productName', '名称'], ['color', '颜色'], ['unit', '单位']]
const productSql = 'i.product_code AS productCode,i.product_name AS productName,i.unit,p.article_number AS articleNumber,p.spec,p.color'
function section(group, title, columns, rows, description) {
  return { group, title, columns: columns.map(([key, label]) => ({ key, label, format: /At$|Time$/.test(key) ? 'date' : undefined })), rows, description }
}
async function containerSections(condition, params, taskStatus, scopeWarehouseIds) {
  const current = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const jobs = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const printers = scopeFilter(scopeWarehouseIds, 'pr.warehouse_id')
  // 来源单能证明初始数量，不能证明用户能看调拨后的现存实物。
  const [containers] = await pool.query(
    `SELECT c.id,c.barcode,p.code AS productCode,p.name AS productName,c.unit,
      p.article_number AS articleNumber,p.spec,p.color,c.initial_qty AS initialQty,c.remaining_qty AS remainingQty,
      c.status,l.code AS locationCode,c.created_at AS createdAt,c.transfer_order_id,
      CASE WHEN c.deleted_at IS NULL${current.sql} THEN 1 ELSE 0 END AS current_visible
     FROM inventory_containers c LEFT JOIN product_items p ON p.id=c.product_id
     LEFT JOIN warehouse_locations l ON l.id=c.location_id AND l.warehouse_id=c.warehouse_id AND l.deleted_at IS NULL
     WHERE ${condition} ORDER BY c.id`, [...current.params, ...params])
  const states = { 1: '在库', 2: '已用尽', 3: '已作废', 4: '待上架', 5: '待质检', 6: '不合格隔离' }
  const rows = containers.map(({ current_visible, transfer_order_id, ...row }) => {
    if (!Number(current_visible)) return { ...row, remainingQty: null, status: null, locationCode: null, state: '历史记录' }
    return { ...row, state: transfer_order_id != null ? '调拨在途' : states[row.status] || '未知' }
  })
  const thresholds = await getInboundClosureThresholds()
  // 历史打印归任务发生仓。即使箱子又调回来，也不能借原单读出他仓打印或已改仓的设备信息。
  const [prints] = await pool.query(
    `SELECT j.id,c.barcode,j.status AS print_status,j.updated_at AS print_updated_at,pr.id AS printer_id,
      CASE WHEN j.printer_id IS NULL OR pr.id IS NOT NULL THEN j.error_message END AS error_message,
      pr.name AS printerName,j.created_at AS createdAt,j.updated_at AS updatedAt,j.dispatch_reason AS reason
     FROM inventory_containers c LEFT JOIN print_jobs j ON j.ref_type='inventory_container' AND j.ref_id=c.id${jobs.sql}
     LEFT JOIN printers pr ON pr.id=j.printer_id${printers.sql}
     WHERE ${condition} AND (j.id IS NOT NULL OR (c.deleted_at IS NULL${current.sql})) ORDER BY c.id,j.id DESC`,
    [...jobs.params, ...printers.params, ...params, ...current.params])
  return [
    section('containers', '容器与库位', [['barcode', '条码'], ...identity, ['initialQty', '初始数量'], ['remainingQty', '当前余量'], ['state', '容器状态'], ['locationCode', '当前库位']], rows, '初始数量来自原办理记录。当前余量和库位仅显示有权查看的现存容器。'),
    section('print', '条码打印记录', [['barcode', '条码'], ['id', '打印任务'], ['state', '打印状态'], ['printerName', '打印机'], ['reason', '派发原因'], ['createdAt', '创建时间'], ['updatedAt', '更新时间'], ['error_message', '异常说明']], prints.map(p => ({ ...p, reason: p.reason ? getInboundPrintDispatchReasonLabel(p.reason) : null, state: deriveInboundBarcodeStatus({ ...p, inbound_task_status: taskStatus }, thresholds).printStateLabel }))),
  ]
}
async function warehouseTaskSections(taskIds, scopeWarehouseIds, authorizedAuditIds) {
  if (!taskIds.length) return { sections: [], events: [] }
  const [rows] = await pool.query(
    `SELECT i.id,${productSql.replace(/p\.article_number|p\.spec|p\.color/g, field => field.replace('p.', 'i.'))},t.task_no AS taskNo,t.status AS taskStatus,
      i.required_qty AS requiredQty,i.picked_qty AS pickedQty
     FROM warehouse_task_items i JOIN warehouse_tasks t ON t.id=i.task_id
     LEFT JOIN product_items p ON p.id=i.product_id WHERE t.id IN (?) ORDER BY t.id,i.id`, [taskIds])
  const [scans] = await pool.query(
    `SELECT s.id,s.barcode,s.qty,s.operator_name AS operatorName,s.scanned_at AS scannedAt,s.location_code AS locationCode,
      t.task_no AS taskNo,p.code AS productCode,p.name AS productName,p.unit,p.article_number AS articleNumber,p.spec,p.color
     FROM scan_logs s JOIN warehouse_tasks t ON t.id=s.task_id LEFT JOIN product_items p ON p.id=s.product_id
     WHERE s.task_id IN (?) ORDER BY s.id DESC`, [taskIds])
  const [shipments] = await pool.query(
    `SELECT l.id,l.ref_no AS taskNo,p.code AS productCode,p.name AS productName,p.unit,p.article_number AS articleNumber,p.spec,p.color,
      ABS(l.quantity) AS shippedQty,l.operator_name AS operatorName,l.created_at AS shippedAt
     FROM inventory_logs l LEFT JOIN product_items p ON p.id=l.product_id
     WHERE l.ref_type='warehouse_task' AND l.ref_id IN (?) AND l.move_type=? ORDER BY l.id DESC`, [taskIds, MOVE_TYPE.TASK_OUT])
  const [events] = await pool.query('SELECT * FROM warehouse_task_events WHERE task_id IN (?) ORDER BY id DESC', [taskIds])
  const handoff = await require('../warehouse-tasks/warehouse-tasks.handoff').readTaskHandoffs(pool, taskIds, events, scopeWarehouseIds, authorizedAuditIds)
  const titles = { TASK_CREATED: '创建仓库任务', PICKING_STARTED: '开始拣货', PICKING_DONE: '拣货完成', SORT_PROGRESS: '分拣操作', SORT_DONE: '分拣完成', CHECK_PROGRESS: '复核操作', CHECK_DONE: '复核完成', PACK_PROGRESS: '装箱操作', PACK_DONE: '打包完成', SHIP_DONE: '确认出库', TASK_CANCELLED: '取消仓库任务', SORTING_BIN_ASSIGNED: '分配分拣格', SORTING_BIN_RELEASED: '释放分拣格', CANCEL_REQUESTED: '申请取消', CANCEL_RETURN_SCAN: '取消归还扫码', CANCEL_RETURN_BOX_SCAN: '取消归还整箱', CANCEL_FINALIZED: '取消归还完成', ADJUSTMENT_REQUESTED: '申请改单', ADJUSTMENT_REOPENED: '重新打开改单', ADJUSTMENT_RETURN_SCAN: '改单归还扫码', ADJUSTMENT_VOID_SCAN: '改单作废扫码', ADJUSTMENT_FINALIZED: '改单完成', SHORTAGE_REPORTED: '上报缺货', SHORTAGE_RESOLVED: '处理缺货' }
  const states = { 1: '待拣货', 2: '拣货中', 3: '待分拣', 4: '待复核', 5: '待打包', 6: '待出库', 7: '已出库', 8: '已取消' }
  return {
    sections: [section('progress', '实际出库记录', [['taskNo', '仓库任务'], ...identity, ['shippedQty', '出库数量'], ['operatorName', '操作人'], ['shippedAt', '出库时间']], shipments), section('progress', '仓库任务执行', [['taskNo', '仓库任务'], ...identity, ['requiredQty', '任务数量'], ['pickedQty', '已拣数量'], ['state', '任务状态']], rows.map(r => ({ ...r, state: states[r.taskStatus] || '未知' }))),
      section('scan', '扫码取货明细', [['taskNo', '仓库任务'], ...identity, ['barcode', '条码'], ['qty', '扫码数量'], ['locationCode', '库位'], ['operatorName', '操作人'], ['scannedAt', '时间']], scans),
      ...(handoff.rows.length ? [section('log','仓库交接', [['taskNo','仓库任务'],['kind','事项'],['adjustmentNo','改单编号'],['reason','原因'],['requestedByName','申请人'],['requestedAt','申请时间'],['phase','阶段'],['completedAt','完成时间'],['packagesRemaining','待拆箱'],['containersRemaining','待归还']], handoff.rows.map(r=>({...r,reason:r.reason || '未记录',requestedByName:r.requestedBy?.name || '未记录',phase:({pending:'待仓库确认',completed:'已完成',unknown:'未记录'})[r.phase]})), '沿原任务扫码与确认进度展示；申请取消或改单不代表实物已归还。')] : []),
      ...(handoff.confirmations.length ? [section('log','仓库确认记录', [['taskNo','仓库任务'],['handoffKind','事项'],['adjustmentNo','改单编号'],['kind','确认事项'],['barcode','条码'],['qty','数量'],['confirmedByName','确认人'],['confirmedAt','确认时间']], handoff.confirmations.map(c=>({...c,kind:c.kind==='package_void'?'拆箱':'归还',confirmedByName:c.confirmedBy?.name || '未记录'})))] : [])],
    events: events.map(e => ({ id: `warehouse-${e.id}`, title: titles[e.event_type] || '仓库作业记录', description: e.task_no, createdByName: e.operator_name, createdAt: e.created_at, source: '仓库业务事件' })),
  }
}
async function packageSections(taskIds, scopeWarehouseIds) {
  if (!taskIds.length) return []
  const jobs = scopeFilter(scopeWarehouseIds, 'j.warehouse_id')
  const printers = scopeFilter(scopeWarehouseIds, 'pr.warehouse_id')
  const [rows] = await pool.query(
    `SELECT p.id,p.barcode,p.status AS packageStatus,t.task_no AS taskNo,j.id AS jobId,j.status AS print_status,j.updated_at AS print_updated_at,pr.id AS printer_id,j.package_label_invalidated_at,
      CASE WHEN j.printer_id IS NULL OR pr.id IS NOT NULL THEN j.error_message END AS error_message,
      pr.name AS printerName,j.created_at AS createdAt,j.updated_at AS updatedAt
     FROM packages p JOIN warehouse_tasks t ON t.id=p.warehouse_task_id
     LEFT JOIN print_jobs j ON j.ref_type='package' AND j.ref_id=p.id AND (j.job_type='package_label' OR j.job_type IS NULL)${jobs.sql}
     LEFT JOIN printers pr ON pr.id=j.printer_id${printers.sql}
     WHERE p.warehouse_task_id IN (?) ORDER BY p.id,j.id DESC`, [...jobs.params, ...printers.params, taskIds])
  const [items] = await pool.query(
    `SELECT i.id,p.barcode,p.status AS packageStatus,i.product_code AS productCode,i.product_name AS productName,i.unit,
      i.article_number AS articleNumber,i.spec,i.color,i.qty FROM package_items i JOIN packages p ON p.id=i.package_id
     WHERE p.warehouse_task_id IN (?) ORDER BY p.id,i.id`, [taskIds])
  const withPackageState = r => ({ ...r, packageState: ({ 1: '打包中', 2: '已完成', 3: '已取消' })[r.packageStatus] || '未知' })
  return [section('print', '逐箱商品明细', [['barcode', '包裹条码'], ['packageState', '包裹状态'], ...identity, ['qty', '装箱数量']], items.map(withPackageState)), section('print', '装箱与箱贴打印', [['taskNo', '仓库任务'], ['barcode', '包裹条码'], ['packageState', '包裹状态'], ['jobId', '打印任务'], ['state', '打印状态'], ['printerName', '打印机'], ['createdAt', '任务创建'], ['updatedAt', '任务更新'], ['error_message', '异常说明']], rows.map(r => ({ ...withPackageState(r), state: deriveGenericBarcodeStatus(r).printStateLabel + (r.package_label_invalidated_at ? '（箱贴已失效）' : '') })))]
}
async function buildProgress(type, id, doc, user) {
  const sections = []
  const events = []
  const items = doc.items || []
  let taskIds = []
  let returnTasks = []
  if (['purchase-return','sale','wave'].includes(type)) {
    if (type === 'purchase-return') {
      const scope = scopeFilter(user?.warehouseIds, 'warehouse_id')
      const [tasks] = await pool.query(
        "SELECT id,task_no FROM warehouse_tasks WHERE task_type='purchase_return' AND return_id=? AND deleted_at IS NULL" + scope.sql + ' ORDER BY id',
        [id, ...scope.params],
      )
      returnTasks = tasks
      taskIds = tasks.map(task => Number(task.id))
    } else taskIds = (doc.tasks || []).map(task=>Number(task.taskId))
    // Authorize before every task summary, body, scan, package or related operation is projected.
    if (taskIds.length && type !== 'purchase-return' && !doc.activityTaskAccessChecked) {
      const scope = scopeFilter(user?.warehouseIds ?? null,'wt.warehouse_id')
      const [visible] = await pool.query(`SELECT wt.id FROM warehouse_tasks wt WHERE wt.id IN (?) AND wt.deleted_at IS NULL${scope.sql}`, [taskIds,...scope.params])
      taskIds = visible.map(task=>Number(task.id))
    }
  }
  if (type === 'purchase') {
    const scope = scopeFilter(user?.warehouseIds, 't.warehouse_id')
    const [counts] = await pool.query(
      `SELECT i.purchase_item_id AS id,SUM(i.received_qty) AS receivedQty,SUM(i.putaway_qty) AS putawayQty
       FROM inbound_task_items i JOIN inbound_tasks t ON t.id=i.task_id
       WHERE i.purchase_order_id=? AND t.status<>5 AND t.deleted_at IS NULL${scope.sql} GROUP BY i.purchase_item_id`, [id, ...scope.params])
    const byId = new Map(counts.map(r => [Number(r.id), r]))
    sections.push(section('progress', '逐商品收货与上架', [...identity, ['quantity', '采购数量'], ['receivedQty', '已收数量'], ['remainingQty', '未收数量'], ['overQty', '超收数量'], ['putawayQty', '已上架数量']], items.map(i => {
      const c = byId.get(Number(i.id)) || {}
      return { ...i, receivedQty: Number(c.receivedQty || 0), putawayQty: Number(c.putawayQty || 0), remainingQty: Math.max(0, difference(i.quantity, c.receivedQty)), overQty: Math.max(0, difference(c.receivedQty, i.quantity)) }
    }), '未收数量为采购与实收差额；已关闭的剩余数量不再等待收货。'))
    sections.push(section('progress', '关联收货订单', [['taskNo', '收货单号'], ['state', '当前状态']], (doc.inboundTasks || []).map(t => ({ ...t, state: t.receiptStatus?.label || ({ 1: '待收货', 2: '收货中', 3: '待上架', 4: '已完成', 5: '已取消' })[t.status] }))))
  }
  if (type === 'inbound') {
    // 活动按收货权限开放，不能把详情中按采购权限单独处理的价格或来源字段随行透传。
    const columns = [...identity, ['orderedQty', '应到数量'], ['receivedQty', '已收数量'], ['putawayQty', '已上架数量'], ['waitingQty', '未上架数量']]
    const rows = items.map(item => ({
      ...Object.fromEntries(identity.map(([key]) => [key, item[key]])),
      orderedQty: item.orderedQty, receivedQty: item.receivedQty, putawayQty: item.putawayQty,
      waitingQty: Math.max(0, difference(item.receivedQty, item.putawayQty)),
    }))
    sections.push(section('progress', '收货 → 上架', columns, rows))
    sections.push(...await containerSections('c.inbound_task_id=?', [id], doc.status, user?.warehouseIds))
  }
  if (type === 'sale-return') {
    const scope = scopeFilter(user?.warehouseIds, 'warehouse_id')
    const [tasks] = await pool.query(
      "SELECT id,task_no FROM return_tasks WHERE return_type='sale' AND return_id=? AND deleted_at IS NULL" + scope.sql + ' ORDER BY id',
      [id, ...scope.params],
    )
    returnTasks = tasks
    taskIds = tasks.map(t => Number(t.id))
    if (taskIds.length) {
      const [rows] = await pool.query(
        `SELECT i.id,${productSql},t.task_no AS taskNo,t.status AS taskStatus,i.expected_qty AS expectedQty,i.received_qty AS receivedQty,
          i.checked_qty AS checkedQty,i.rejected_qty AS rejectedQty,i.putaway_qty AS putawayQty
         FROM return_task_items i JOIN return_tasks t ON t.id=i.task_id LEFT JOIN product_items p ON p.id=i.product_id
         WHERE i.task_id IN (?) ORDER BY t.id,i.id`, [taskIds])
      sections.push(section('progress', '收货 → 质检 → 上架', [['taskNo', '退货任务'], ['taskState', '任务状态'], ...identity, ['expectedQty', '应退数量'], ['receivedQty', '已收数量'], ['passedQty', '质检合格'], ['rejectedQty', '拒收数量'], ['uncheckedQty', '待检数量'], ['putawayQty', '已上架数量']], rows.map(r => ({ ...r, taskState: ({ 1: '待收货', 2: '收货中', 3: '待质检', 4: '待上架', 5: '已完成', 6: '已取消' })[r.taskStatus] || '未知', passedQty: difference(r.checkedQty, r.rejectedQty), uncheckedQty: difference(r.receivedQty, r.checkedQty) }))))
      sections.push(...await containerSections("c.source_ref_type='sale_return' AND c.source_ref_id IN (?)", [taskIds], undefined, user?.warehouseIds))
    }
  }
  if (type === 'wave') {
    const visibleIds = new Set(taskIds)
    const visibleTasks = (doc.tasks || []).filter(task=>visibleIds.has(Number(task.taskId)))
    sections.push(section('progress', '批次概况', [['taskCount', '任务数'], ['operatorName', '责任人'], ['statusName', '批次状态']], [{ taskCount: visibleTasks.length, operatorName: doc.operatorName, statusName: doc.statusName }]))
    sections.push(section('progress', '关联销售订单', [['taskNo', '仓库任务'], ['saleOrderNo', '销售单号'], ['customerName', '客户']], visibleTasks))
  }
  if (['purchase-return', 'sale', 'wave'].includes(type)) {
    const taskData = await warehouseTaskSections(taskIds, user?.warehouseIds ?? null, doc.activityAuditIds)
    sections.push(...taskData.sections)
    events.push(...taskData.events)
    if (type !== 'purchase-return') sections.push(...await packageSections(taskIds, user?.warehouseIds))
  }
  if (type === 'transfer') {
    // 旧版 force_close 可能含运输损耗。现行短发结案已收齐所有发出数量，未发计划不计损耗。
    const forceClosed = doc.closedReason === 'force_close'
    const lossClosed = doc.closedReason === 'discrepancy_closed'
      || (forceClosed && items.some(item => difference(item.deductedQty, item.receivedQty) > 0))
    const columns = [...identity, ['quantity', '计划数量'], ['deductedQty', '已调出'], ['inTransitQty', '在途数量'], ['receivedQty', '已调入']]
    if (lossClosed) columns.push(['transportLossQty', '运输损耗'])
    const progressRows = items.map(item => {
      const notReceived = Math.max(0, difference(item.deductedQty, item.receivedQty))
      return {
        ...item,
        inTransitQty: Number(doc.status) === 3 && !forceClosed && !lossClosed ? notReceived : 0,
        transportLossQty: lossClosed ? notReceived : 0,
      }
    })
    sections.push(section('progress', '调出 → 在途 → 调入', columns, progressRows,
      lossClosed ? '已调出但未调入的货物已按运输损耗核销。'
        : forceClosed ? '已发货物全部收齐，剩余未发计划已短发结案。' : undefined))
    const [scans] = await pool.query("SELECT id,title,payload_json,created_by_name AS operatorName,created_at AS scannedAt FROM transfer_order_events WHERE transfer_order_id=? AND event_type IN ('TRANSFER_SCAN_OUT','TRANSFER_SCAN_IN') ORDER BY id DESC", [id])
    sections.push(section('scan', '调出与调入扫码记录', [['title', '操作'], ['barcode', '容器条码'], ['qty', '数量'], ['locationId', '调入库位 ID'], ['operatorName', '操作人'], ['scannedAt', '时间']], scans.map(r => {
      let payload = r.payload_json
      if (typeof payload === 'string') { try { payload = JSON.parse(payload) } catch { payload = {} } }
      return { id: r.id, title: r.title, barcode: payload?.barcode, qty: payload?.qty, locationId: payload?.locationId, operatorName: r.operatorName, scannedAt: r.scannedAt }
    })))
  }
  if (type === 'stockcheck') sections.push(section('progress', '盘点完成情况', [...identity, ['bookQty', '账面数量'], ['actualQty', '实盘数量'], ['diffQty', '差异数量'], ['state', '录入状态']], items.map(i => ({ ...i, state: i.actualQty == null ? '未盘点' : '已录入' }))))
  if (type === 'stockcheck') {
    const [scans] = await pool.query(
      `SELECT s.id,s.barcode,s.counted_qty AS countedQty,s.scanned_by_name AS operatorName,s.created_at AS scannedAt,
        i.product_code AS productCode,i.product_name AS productName,i.unit FROM inventory_check_item_containers s
       JOIN inventory_check_items i ON i.id=s.check_item_id WHERE i.check_id=? ORDER BY s.id DESC`, [id])
    sections.push(section('scan', '盘点扫码明细', [['productCode', '编码'], ['productName', '名称'], ['unit', '单位'], ['barcode', '条码'], ['countedQty', '实盘数量'], ['operatorName', '操作人'], ['scannedAt', '时间']], scans))
    events.push(...scans.map(r => ({ id: `stockcheck-scan-${r.id}`, title: '扫码盘点', description: `${r.barcode} · ${r.countedQty} ${r.unit}`, createdByName: r.operatorName, createdAt: r.scannedAt, source: '盘点扫码记录' })))
  }
  if (type === 'disposal') sections.push(section('progress', '处置执行', [...identity, ['quantity', '计划处置数量'], ['disposeTypeName', '处置方式'], ['state', '执行状态'], ['disposedAt', '处置时间']], items.map(i => ({ ...i, state: doc.statusName, disposedAt: doc.disposedAt }))))
  if (type === 'plan') sections.push(section('progress', '采购转单进度', [...identity, ['warehouseName', '仓库'], ['adjustedQty', '采购数量'], ['statusName', '转单状态'], ['purchaseOrderId', '关联采购单 ID']], items))
  const bizType = { credit: 'sale_credit_override', price: 'product_price' }[type]
  if (bizType) {
    const [tasks] = await pool.query(
      `SELECT t.id,t.step_order AS stepOrder,t.status,t.approver_name AS approverName,t.action_at AS actionAt,t.comment,
        a.id AS instanceId,a.status AS instanceStatus FROM approval_instances a
       JOIN approval_instance_tasks t ON t.instance_id=a.id WHERE a.biz_type=? AND a.biz_id=? ORDER BY a.id DESC,t.step_order`, [bizType, id])
    const rows = tasks.map(t => ({ ...t, state: t.instanceStatus === 4 && t.status === 3 ? '已撤销' : ({ 1: '待审批', 2: '已通过', 3: '已驳回' })[t.status] || '未知' }))
    sections.push(section('progress', '审批节点', [['instanceId', '审批流程'], ['stepOrder', '级别'], ['state', '节点状态'], ['approverName', '审批人'], ['actionAt', '操作时间'], ['comment', '意见']], rows))
    events.push(...rows.filter(t => t.actionAt).map(t => ({ id: `approval-${t.id}`, title: `第 ${t.stepOrder} 级审批：${t.state}`, description: t.comment, createdAt: t.actionAt, createdByName: t.approverName, source: '审批记录' })))
  }
  // Only stored timestamps appear here; state numbers do not manufacture elapsed steps.
  const milestones = [['submittedAt', '提交', 'applicantName'], ['approvedAt', '审批通过', 'approvedByName'], ['paidAt', '付款', 'paidByName'], ['disposedAt', '执行处置', 'disposedByName'], ['confirmedAt', '确认退款', 'confirmedByName'], ['refundedAt', '执行退款', 'refundedByName']]
  const saved = milestones.filter(([key]) => doc[key]).map(([key, title, actor]) => ({ title, happenedAt: doc[key], operatorName: doc[actor] || null }))
  events.push(...saved.map((r, index) => ({ id: `milestone-${index}`, title: r.title, createdAt: r.happenedAt, createdByName: r.operatorName, source: '单据处理信息' })))
  if (saved.length) sections.push(section('progress', '已记录的处理节点', [['title', '事项'], ['happenedAt', '时间'], ['operatorName', '操作人']], saved))
  if (doc.rejectReason) sections.push(section('progress', '处理意见', [['reason', '驳回原因']], [{ reason: doc.rejectReason }]))
  if (type === 'logistics') {
    const tracks = await require('../logistics/logistics.service').getTrackEvents(id, { warehouseIds: user.warehouseIds ?? null })
    sections.push(section('progress', '物流轨迹', [['eventTime', '时间'], ['description', '轨迹说明'], ['location', '位置']], tracks))
  }
  return { sections, events, taskIds, returnTasks }
}
module.exports = { buildProgress, difference }
