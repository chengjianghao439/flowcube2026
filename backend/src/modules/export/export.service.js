const { pool } = require('../../config/db')
const { collectExportRows, collectSnapshotExportRows, assertExportLimit, EXPORT_MAX_ROWS } = require('../../utils/exportRows')
const { beijingTodayYmd } = require('../../utils/backendTime')
const reportsService = require('../reports/reports.service')
const { ymd, normalizeExportDateTime } = require('../../utils/excelExport')
const paymentsService = require('../payments/payments.service')
const receiptsService = require('../payments/payment-receipts.service')
const statementsService = require('../payments/reconciliation-statements.service')
const { scopeFilter, transferScopeFilter } = require('../../utils/warehouseScope')
const { inboundPurchaseFilter, filterInboundPurchaseRows } = require('../inbound-tasks/inbound-purchase-visibility')
const agingService = require('../payments/payment-aging.service')
const creditOverridesService = require('../credit-overrides/credit-overrides.service')
const logisticsService = require('../logistics/logistics.service')
const suppliersService = require('../suppliers/suppliers.service')
const customersService = require('../customers/customers.service')
// ── 拆分后的领域导出子模块（按需懒加载，既保持统一出口又避免无关子模块在测试/启动期提前拉起依赖） ──
const lazyExport = (modPath, fnName) => (...args) => require(modPath)[fnName](...args)

function buildDateStamp() {
  // 北京时间的 YYYYMMDD（文件名日期戳；此前 toLocaleDateString 依赖宿主区域设置）
  return beijingTodayYmd().replace(/-/g, '')
}

// 所有导出采用明确上限，超过时拒绝并提示，不返回看似完整的截断文件。
function buildExportPayload({ filenamePrefix, sheetName, columns, rows }) {
  assertExportLimit(Array.isArray(rows) ? rows.length : 0)
  return {
    filename: `${filenamePrefix}_${buildDateStamp()}`,
    sheetName,
    columns: columns.map(column => ['customer_name', 'supplier_name', 'party_name', 'partyName', 'receiver_address'].includes(column.key)
      ? { ...column, wrapText: true } : column),
    rows,
  }
}

async function getPurchaseExportPayload(query) {
  const { startDate, endDate, status, productId, keyword, supplierId, warehouseId, remark, operator, operatorId, overdueOnly, scopeWarehouseIds } = query
  let sql = `SELECT o.order_no,o.supplier_name,o.warehouse_name,
    CASE o.status WHEN 1 THEN '草稿' WHEN 2 THEN '已确认' WHEN 3 THEN '已收货' WHEN 4 THEN '已取消' WHEN 5 THEN '待审批' END AS status_name,
    o.total_amount,o.expected_date,o.operator_name,DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS created_at,o.remark
    FROM purchase_orders o WHERE o.deleted_at IS NULL`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 'o.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (keyword) {
    sql += ' AND o.order_no LIKE ?'
    params.push(`%${keyword}%`)
  }
  if (remark) { sql += ' AND o.remark LIKE ?'; params.push(`%${remark}%`) }
  if (Number(operatorId)) { sql += ' AND o.operator_id = ?'; params.push(Number(operatorId)) }
  else if (operator) { sql += ' AND o.operator_name LIKE ?'; params.push(`%${operator}%`) }
  if (status) { sql += ' AND o.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM purchase_order_items poi WHERE poi.order_id = o.id AND poi.product_id = ?)'
    params.push(+productId)
  }
  if (supplierId) { sql += ' AND o.supplier_id=?'; params.push(+supplierId) }
  if (warehouseId) { sql += ' AND o.warehouse_id=?'; params.push(+warehouseId) }
  if (overdueOnly === 'true') {
    sql += ' AND o.status IN (1,2) AND o.expected_date IS NOT NULL AND o.expected_date < CURDATE()'
  }
  if (startDate) { sql += ' AND o.created_at >= ?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND o.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY o.created_at DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  return buildExportPayload({
    filenamePrefix: '采购单列表',
    sheetName: '采购单',
    columns: [
      { header: '单号', key: 'order_no', width: 22 },
      { header: '供应商', key: 'supplier_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '金额', key: 'total_amount', width: 14 },
      { header: '预计到货', key: 'expected_date', width: 14 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

function saleExportRows(rows) {
  const { viewFrozenAmounts } = require('../sale/sale.frozen-amounts')
  const { moneyUnits, moneyText } = require('../../utils/decimalMoney')
  const { cashNumber, roundCashCents } = require('../../utils/cashMoney')
  return rows.map(({ discount_amount, _frozenAmount, ...columns }) => {
    const { frozenNetAmount } = viewFrozenAmounts({ _frozenAmount })
    if (frozenNetAmount != null) return { ...columns, net_amount: frozenNetAmount }
    // 旧单可能保存四位金额，只对新增展示列在相减后一次取分，不修改原金额或账款。
    const units = moneyUnits(columns.total_amount) - moneyUnits(discount_amount ?? 0)
    return { ...columns, net_amount: units > 0n ? cashNumber(roundCashCents(moneyText(units))) : 0 }
  })
}

async function getSaleExportPayload(query) {
  const { startDate, endDate, status, productId, keyword, customerId, warehouseId, remark, operatorId, scopeWarehouseIds } = query
  const { frozenAmountJoin, frozenAmountColumns } = require('../sale/sale.frozen-amounts')
  const { pendingWhere, orderSql } = require('../sale/sale.list-order').saleListOrder(query.focus, 'o')
  let sql = `SELECT o.order_no,o.customer_name,o.warehouse_name,
    CASE o.status WHEN 1 THEN '草稿' WHEN 2 THEN '已占库' WHEN 3 THEN '执行中' WHEN 4 THEN '已出库' WHEN 5 THEN '已取消' WHEN 6 THEN '部分占库' END AS status_name,
    o.total_amount,o.sale_date,o.operator_name,DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS created_at,o.remark,
    o.discount_amount,${frozenAmountColumns('o')}
    FROM sale_orders o ${frozenAmountJoin('o')} WHERE o.deleted_at IS NULL`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 'o.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length) {
    sql += ' AND NOT EXISTS (SELECT 1 FROM sale_order_items si WHERE si.order_id=o.id AND si.warehouse_id NOT IN (?))'
    params.push(scopeWarehouseIds)
  }
  sql += pendingWhere
  if (keyword) {
    const like = `%${keyword}%`
    sql += ' AND (o.order_no LIKE ? OR o.customer_name LIKE ?)'
    params.push(like, like)
  }
  if (remark) { sql += ' AND o.remark LIKE ?'; params.push(`%${remark}%`) }
  if (Number(operatorId)) { sql += ' AND o.operator_id = ?'; params.push(Number(operatorId)) }
  if (status) { sql += ' AND o.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM sale_order_items soi WHERE soi.order_id = o.id AND soi.product_id = ?)'
    params.push(+productId)
  }
  if (customerId) { sql += ' AND o.customer_id=?'; params.push(+customerId) }
  if (warehouseId) { sql += ' AND o.warehouse_id=?'; params.push(+warehouseId) }
  if (startDate) { sql += ' AND o.created_at >= ?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND o.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ` ORDER BY ${orderSql} LIMIT 10001`
  const [rows] = await pool.query(sql, params)
  assertExportLimit(rows.length)
  return buildExportPayload({
    filenamePrefix: '销售单列表',
    sheetName: '销售单',
    columns: [
      { header: '单号', key: 'order_no', width: 22 },
      { header: '客户', key: 'customer_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '金额', key: 'total_amount', width: 14 },
      { header: '销售日期', key: 'sale_date', width: 14 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
      { header: '折后金额', key: 'net_amount', width: 14 },
    ],
    rows: saleExportRows(rows),
  })
}

async function getReconciliationExportPayload(query) {
  // 导出必须与对账页同口径（2026-09-18 审计 P1）：
  // ① 此前只透传 type/startDate/endDate/keyword/status，**丢掉了页面上的 settlementTypes /
  //    往来方 / 单号 / 金额区间 / 到期日区间**，于是「全部账款」导出会混入现结账款，
  //    与页面上看到的不一致；
  // ② 此前不传 page/pageSize，落到 fetchReconciliationRows 的默认 pageSize=20，
  //    静默只导出前 20 行（页面显示「共 N 条」，导出却只有 20 行）。
  // 现在透传全部筛选与授权范围，复用有界分页收齐；超过导出总上限直接拒绝。
  const authorizedQuery = {
    type: query.type || '1',
    startDate: query.startDate || null,
    endDate: query.endDate || null,
    keyword: query.keyword || '',
    orderNo: query.orderNo || '',
    partyName: query.partyName || '',
    status: query.status || null,
    settlementTypes: query.settlementTypes || null,
    minAmount: query.minAmount || '',
    maxAmount: query.maxAmount || '',
    dueStart: query.dueStart || '',
    dueEnd: query.dueEnd || '',
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  }
  const businessDate = beijingTodayYmd()
  const data = await collectSnapshotExportRows(pool,
    (options, conn) => reportsService.reconciliationReport(options, conn, businessDate), authorizedQuery)
  data.type = Number(authorizedQuery.type) === 2 ? 2 : 1
  const sheetName = data.type === 1 ? '供应商对账单' : '客户对账单'
  return {
    filename: `${sheetName}_${buildDateStamp()}`,
    sheetName,
    columns: [
      { header: '单据类型', key: 'statementName', width: 14 },
      { header: '关联单号', key: 'orderNo', width: 22 },
      { header: '往来方', key: 'partyName', width: 20, wrapText: true },
      { header: '源单号', key: 'sourceOrderNo', width: 22 },
      { header: '收货单号', key: 'receiptTaskNo', width: 22 },
      { header: '总金额', key: 'totalAmount', width: 14 },
      { header: '已付/已收', key: 'paidAmount', width: 14 },
      { header: '余额', key: 'balance', width: 14 },
      { header: '状态', key: 'statusName', width: 10 },
      { header: '到期日', key: 'dueDate', width: 14 },
      { header: '创建时间', key: 'createdAt', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows: data.list.map((row) => ({
      statementName: row.statementName,
      orderNo: row.orderNo,
      partyName: row.partyName,
      sourceOrderNo: row.sourceOrderNo,
      receiptTaskNo: row.receiptTaskNo || '',
      totalAmount: row.totalAmount,
      paidAmount: row.paidAmount,
      balance: row.balance,
      statusName: row.statusName,
      dueDate: row.dueDate || '',
      createdAt: row.createdAt,
      remark: row.remark || '',
    })),
  }
}

async function getInboundTasksExportPayload(query) {
  const { keyword, status, productId, warehouseId, operatorId, startDate, endDate, remark, supplierId, scopeWarehouseIds } = query
  let sql = `SELECT
    t.task_no,
    t.purchase_order_id,
    t.purchase_order_no,
    t.supplier_name,
    t.warehouse_name,
    CASE t.status WHEN 1 THEN '待收货' WHEN 2 THEN '收货中' WHEN 3 THEN '待上架' WHEN 4 THEN '已完成' WHEN 5 THEN '已取消' END AS status_name,
    t.operator_name,
    DATE_FORMAT(t.created_at,'%Y-%m-%d %H:%i') AS created_at,
    t.remark
    FROM inbound_tasks t
    WHERE t.deleted_at IS NULL`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 't.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  const purchase = inboundPurchaseFilter({ keyword, supplierId, scopeWarehouseIds })
  if (purchase.conds.length) sql += ' AND ' + purchase.conds.join(' AND ')
  params.push(...purchase.params)
  if (remark) { sql += ' AND t.remark LIKE ?'; params.push(`%${remark}%`) }
  if (status) { sql += ' AND t.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM inbound_task_items iti WHERE iti.task_id = t.id AND iti.product_id = ?)'
    params.push(+productId)
  }
  if (warehouseId) { sql += ' AND t.warehouse_id=?'; params.push(+warehouseId) }
  if (operatorId) { sql += ' AND t.operator_id=?'; params.push(+operatorId) }
  if (startDate) { sql += ' AND t.created_at>=?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND t.created_at<DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY t.created_at DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  if (rows.length > EXPORT_MAX_ROWS) assertExportLimit(rows.length)
  return buildExportPayload({
    filenamePrefix: '收货订单',
    sheetName: '收货订单',
    columns: [
      { header: '任务单号', key: 'task_no', width: 22 },
      { header: '关联采购', key: 'purchase_order_no', width: 18 },
      { header: '供应商', key: 'supplier_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '操作人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows: await filterInboundPurchaseRows(pool, scopeWarehouseIds, rows),
  })
}

async function getStockExportPayload(scopeOrQuery = null) {
  const isQueryObj = scopeOrQuery && !Array.isArray(scopeOrQuery) && typeof scopeOrQuery === 'object'
  const scopeWarehouseIds = isQueryObj ? (scopeOrQuery.scopeWarehouseIds ?? null) : scopeOrQuery
  const productId = isQueryObj && Number(scopeOrQuery.productId) > 0 ? Number(scopeOrQuery.productId) : null
  const warehouseId = isQueryObj && Number(scopeOrQuery.warehouseId) > 0 ? Number(scopeOrQuery.warehouseId) : null
  const categoryId = isQueryObj && Number(scopeOrQuery.categoryId) > 0 ? Number(scopeOrQuery.categoryId) : null
  const keyword = isQueryObj ? String(scopeOrQuery.keyword || '').trim() : ''
  const sc = scopeFilter(scopeWarehouseIds, 's.warehouse_id')
  let extraSql = ''
  const params = [...sc.params]
  if (productId) { extraSql += ' AND s.product_id = ?'; params.push(productId) }
  if (warehouseId) { extraSql += ' AND s.warehouse_id = ?'; params.push(warehouseId) }
  if (categoryId) { extraSql += ' AND p.category_id = ?'; params.push(categoryId) }
  if (keyword) { extraSql += ' AND (p.code LIKE ? OR p.name LIKE ?)'; params.push(`%${keyword}%`, `%${keyword}%`) }
  const [rows] = await pool.query(
    `SELECT p.code,p.name,c.name AS category_name,p.unit,w.name AS warehouse_name,
      s.quantity,COALESCE(NULLIF(p.cost_price, 0), p.sale_price, 0) AS cost_price,ROUND(s.quantity * COALESCE(NULLIF(p.cost_price, 0), p.sale_price, 0),4) AS value
     FROM inventory_stock s
     JOIN product_items p ON s.product_id=p.id
     JOIN inventory_warehouses w ON s.warehouse_id=w.id
     LEFT JOIN product_categories c ON p.category_id=c.id
     WHERE p.deleted_at IS NULL AND w.deleted_at IS NULL${sc.sql}${extraSql}
     ORDER BY w.name,p.code
     LIMIT ?`,
    [...params, EXPORT_MAX_ROWS + 1],
  )
  return buildExportPayload({
    filenamePrefix: '当前库存',
    sheetName: '库存',
    columns: [
      { header: '商品编码', key: 'code', width: 16 },
      { header: '商品名称', key: 'name', width: 22 },
      { header: '分类', key: 'category_name', width: 14 },
      { header: '单位', key: 'unit', width: 8 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '库存数量', key: 'quantity', width: 12 },
      { header: '成本单价', key: 'cost_price', width: 12 },
      { header: '库存价值', key: 'value', width: 14 },
    ],
    rows,
  })
}

async function getInventoryLogsExportPayload(query) {
  const { startDate, endDate, type, productId, warehouseId, scopeWarehouseIds } = query
  let sql = `SELECT DATE_FORMAT(l.created_at,'%Y-%m-%d %H:%i') AS time,
    CASE l.type WHEN 1 THEN '入库' WHEN 2 THEN '出库' WHEN 3 THEN '盘点调整' ELSE '其他' END AS type_name,
    p.code AS product_code,p.name AS product_name,w.name AS warehouse_name,
    l.quantity,l.before_qty,l.after_qty,l.unit_price,l.remark,l.operator_name
    FROM inventory_logs l
    JOIN product_items p ON l.product_id=p.id
    JOIN inventory_warehouses w ON l.warehouse_id=w.id
    WHERE 1=1`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 'l.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (Number(type)) { sql += ' AND l.type = ?'; params.push(Number(type)) }
  if (Number(productId)) { sql += ' AND l.product_id = ?'; params.push(Number(productId)) }
  if (Number(warehouseId)) { sql += ' AND l.warehouse_id = ?'; params.push(Number(warehouseId)) }
  if (startDate) { sql += ' AND l.created_at >= ?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND l.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY l.created_at DESC, l.id DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  return buildExportPayload({
    filenamePrefix: '库存流水',
    sheetName: '流水',
    columns: [
      { header: '时间', key: 'time', width: 20 },
      { header: '类型', key: 'type_name', width: 10 },
      { header: '商品编码', key: 'product_code', width: 14 },
      { header: '商品名称', key: 'product_name', width: 22 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '变动数量', key: 'quantity', width: 12 },
      { header: '变动前', key: 'before_qty', width: 10 },
      { header: '变动后', key: 'after_qty', width: 10 },
      { header: '单价', key: 'unit_price', width: 10 },
      { header: '备注', key: 'remark', width: 24 },
      { header: '操作人', key: 'operator_name', width: 12 },
    ],
    rows,
  })
}

async function getTransferExportPayload(query = {}) {
  const { keyword, status, productId, warehouseId, operatorId, startDate, endDate, remark, scopeWarehouseIds } = query
  let sql = `SELECT o.order_no,o.from_warehouse_name,o.to_warehouse_name,
      CASE o.status WHEN 1 THEN '草稿' WHEN 2 THEN '待出库' WHEN 3 THEN '在途' WHEN 4 THEN '已完成' WHEN 5 THEN '已取消' END AS status_name,
      o.remark,o.operator_name,DATE_FORMAT(o.created_at,'%Y-%m-%d %H:%i') AS created_at
     FROM transfer_orders o WHERE o.deleted_at IS NULL`
  const params = []
  const sc = transferScopeFilter(scopeWarehouseIds, 'o.from_warehouse_id', 'o.to_warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (keyword) {
    sql += ' AND (o.order_no LIKE ? OR o.from_warehouse_name LIKE ? OR o.to_warehouse_name LIKE ?)'
    params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`)
  }
  if (remark) { sql += ' AND o.remark LIKE ?'; params.push(`%${remark}%`) }
  if (status) { sql += ' AND o.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM transfer_order_items toi WHERE toi.order_id = o.id AND toi.product_id = ?)'
    params.push(+productId)
  }
  if (warehouseId) { sql += ' AND (o.from_warehouse_id=? OR o.to_warehouse_id=?)'; params.push(+warehouseId, +warehouseId) }
  if (operatorId) { sql += ' AND o.operator_id=?'; params.push(+operatorId) }
  if (startDate) { sql += ' AND o.created_at >= ?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND o.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY o.created_at DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  return buildExportPayload({
    filenamePrefix: '调拨单',
    sheetName: '调拨单',
    columns: [
      { header: '单号', key: 'order_no', width: 22 },
      { header: '调出仓库', key: 'from_warehouse_name', width: 18 },
      { header: '调入仓库', key: 'to_warehouse_name', width: 18 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

async function getPurchaseReturnsExportPayload(query = {}) {
  const { keyword, status, productId, supplierId, warehouseId, operatorId, startDate, endDate, remark, scopeWarehouseIds } = query
  let sql = `SELECT r.return_no,r.supplier_name,r.warehouse_name,r.purchase_order_no,
      CASE r.status WHEN 1 THEN '草稿' WHEN 2 THEN '已确认' WHEN 3 THEN '已执行' WHEN 4 THEN '已取消' END AS status_name,
      r.total_amount,r.operator_name,DATE_FORMAT(r.created_at,'%Y-%m-%d %H:%i') AS created_at,r.remark
     FROM purchase_returns r WHERE r.deleted_at IS NULL`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 'r.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (keyword) {
    sql += ' AND (r.return_no LIKE ? OR r.supplier_name LIKE ? OR r.purchase_order_no LIKE ?)'
    params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`)
  }
  if (remark) { sql += ' AND r.remark LIKE ?'; params.push(`%${remark}%`) }
  if (status) { sql += ' AND r.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM purchase_return_items pri WHERE pri.return_id = r.id AND pri.product_id = ?)'
    params.push(+productId)
  }
  if (supplierId) { sql += ' AND r.supplier_id=?'; params.push(+supplierId) }
  if (warehouseId) { sql += ' AND r.warehouse_id=?'; params.push(+warehouseId) }
  if (operatorId) { sql += ' AND r.operator_id=?'; params.push(+operatorId) }
  if (startDate) { sql += ' AND r.created_at>=?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND r.created_at<DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY r.created_at DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  return buildExportPayload({
    filenamePrefix: '采购退货单',
    sheetName: '采购退货',
    columns: [
      { header: '退货单号', key: 'return_no', width: 22 },
      { header: '供应商', key: 'supplier_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '关联采购单', key: 'purchase_order_no', width: 20 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '金额', key: 'total_amount', width: 14 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

async function getSaleReturnsExportPayload(query = {}) {
  const { keyword, status, productId, customerId, warehouseId, operatorId, startDate, endDate, remark, scopeWarehouseIds } = query
  let sql = `SELECT r.return_no,r.customer_name,r.warehouse_name,r.sale_order_no,
      CASE r.status WHEN 1 THEN '草稿' WHEN 2 THEN '已确认' WHEN 3 THEN '已执行' WHEN 4 THEN '已取消' END AS status_name,
      r.total_amount,r.operator_name,DATE_FORMAT(r.created_at,'%Y-%m-%d %H:%i') AS created_at,r.remark
     FROM sale_returns r WHERE r.deleted_at IS NULL`
  const params = []
  const sc = scopeFilter(scopeWarehouseIds, 'r.warehouse_id')
  sql += sc.sql
  params.push(...sc.params)
  if (keyword) {
    sql += ' AND (r.return_no LIKE ? OR r.customer_name LIKE ? OR r.sale_order_no LIKE ?)'
    params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`)
  }
  if (remark) { sql += ' AND r.remark LIKE ?'; params.push(`%${remark}%`) }
  if (status) { sql += ' AND r.status=?'; params.push(+status) }
  if (productId) {
    sql += ' AND EXISTS (SELECT 1 FROM sale_return_items sri WHERE sri.return_id = r.id AND sri.product_id = ?)'
    params.push(+productId)
  }
  if (customerId) { sql += ' AND r.customer_id=?'; params.push(+customerId) }
  if (warehouseId) { sql += ' AND r.warehouse_id=?'; params.push(+warehouseId) }
  if (operatorId) { sql += ' AND r.operator_id=?'; params.push(+operatorId) }
  if (startDate) { sql += ' AND r.created_at>=?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { sql += ' AND r.created_at<DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  sql += ' ORDER BY r.created_at DESC LIMIT 10001'
  const [rows] = await pool.query(sql, params)
  return buildExportPayload({
    filenamePrefix: '销售退货单',
    sheetName: '销售退货',
    columns: [
      { header: '退货单号', key: 'return_no', width: 22 },
      { header: '客户', key: 'customer_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '关联销售单', key: 'sale_order_no', width: 20 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '金额', key: 'total_amount', width: 14 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

// ── 账款 / 核销 / 对账单导出 ──────────────────────────────────────────────────

/** 账款列表：按页面范围（现结或月结）导出，列与页面一致 */
async function getPaymentsExportPayload(query) {
  const data = await collectSnapshotExportRows(pool, paymentsService.findAll, {
    type: query.type || '',
    status: query.status || '',
    keyword: query.keyword || '',
    settlementTypes: query.settlementTypes || null,
    orderNo: query.orderNo || '', partyName: query.partyName || '',
    partyId: query.partyId ?? null,
    confirmStatus: query.confirmStatus ?? '',
    startDate: query.startDate || '', endDate: query.endDate || '',
    dueStart: query.dueStart || '', dueEnd: query.dueEnd || '',
    minAmount: query.minAmount ?? '', maxAmount: query.maxAmount ?? '',
  })
  const isPayable = Number(query.type) === 1
  const sheetName = isPayable ? '应付账款' : '应收账款'
  return {
    filename: `${sheetName}_${buildDateStamp()}`,
    sheetName,
    columns: [
      { header: '关联单号', key: 'orderNo', width: 22 },
      { header: isPayable ? '供应商' : '客户', key: 'partyName', width: 20, wrapText: true },
      { header: '总金额', key: 'totalAmount', width: 14 },
      { header: isPayable ? '已付金额' : '已收金额', key: 'paidAmount', width: 14 },
      { header: '余额', key: 'balance', width: 14 },
      { header: '状态', key: 'statusName', width: 10 },
      { header: '结算确认', key: 'confirmText', width: 12 },
      { header: '到期日', key: 'dueDate', width: 14 },
      { header: '创建时间', key: 'createdAt', width: 20 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows: data.list.map(r => ({
      orderNo: r.orderNo,
      partyName: r.partyName,
      totalAmount: r.totalAmount,
      paidAmount: r.paidAmount,
      balance: r.balance,
      statusName: r.statusName,
      confirmText: isPayable ? (r.confirmStatus === 0 ? '待确认' : '已确认') : '',
      dueDate: ymd(r.dueDate),
      createdAt: r.createdAt,
      remark: r.remark || '',
    })),
  }
}

/** 收付款单（汇款）列表 */
async function getPaymentReceiptsExportPayload(query) {
  // 导出必须与页面同口径：透明传导 findAll 支持的每一个筛选（2026-09-27 修复）。此前只传
  // type/status/keyword，页面上按单号/往来方/日期/金额区间筛选后导出会拿到未过滤的全量。
  const data = await collectExportRows(receiptsService.findAll, {
    type: query.type || '',
    status: query.status || '',
    keyword: query.keyword || '',
    receiptNo: query.receiptNo || '',
    partyId: query.partyId || '',
    partyName: query.partyName || '',
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    minAmount: query.minAmount ?? '',
    maxAmount: query.maxAmount ?? '',
  })
  const isPayable = Number(query.type) === 1
  const sheetName = isPayable ? '付款单' : '收款单'
  return {
    filename: `${sheetName}_${buildDateStamp()}`,
    sheetName,
    columns: [
      { header: '单号', key: 'receiptNo', width: 22 },
      { header: isPayable ? '供应商' : '客户', key: 'partyName', width: 20, wrapText: true },
      { header: `${isPayable ? '付款' : '收款'}金额`, key: 'amount', width: 14 },
      { header: '已核销', key: 'settledAmount', width: 14 },
      { header: '未核销', key: 'balance', width: 14 },
      { header: '状态', key: 'statusName', width: 10 },
      { header: '日期', key: 'paymentDate', width: 14 },
      { header: '方式', key: 'method', width: 10 },
      { header: '经办人', key: 'operatorName', width: 12 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows: data.list.map(r => ({
      receiptNo: r.receiptNo,
      partyName: r.partyName,
      amount: r.amount,
      settledAmount: r.settledAmount,
      balance: r.balance,
      statusName: r.statusName,
      paymentDate: ymd(r.paymentDate),
      method: r.method || '',
      operatorName: r.operatorName || '',
      remark: r.remark || '',
    })),
  }
}

/**
 * 可选 ID 筛选的规范化：空串/null/undefined 一律视为「未传」。
 * findAll 对 customerId/partyId 判 `!= null` 后 Number()，空串会变成 0 并抛
 * 400「编号无效」——清除筛选后前端常发出 `customerId=`，透传前必须规范掉。
 */
function optionalFilterId(value) {
  return value === '' || value == null ? null : value
}

/** 对账单列表（不含明细，明细走单张导出） */
async function getStatementsExportPayload(query) {
  // 导出必须与页面同口径：透传 findAll 支持的全部筛选（2026-09-27 修复）。此前只传
  // type/status/keyword，页面上按往来方/单号/日期/金额区间筛选后导出会拿到未过滤的全量，
  // 把其他往来方的账款一并交出——同一文件里的 getPaymentsExportPayload 在 2026-09-18 审计
  // 已修过同类问题，本案是同根因的漏网实例。
  const data = await collectSnapshotExportRows(pool, statementsService.findAll, {
    type: query.type || '',
    status: query.status || '',
    keyword: query.keyword || '',
    statementNo: query.statementNo || '',
    partyName: query.partyName || '',
    customerId: optionalFilterId(query.customerId),
    partyId: optionalFilterId(query.partyId),
    recordId: optionalFilterId(query.recordId),
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    minAmount: query.minAmount ?? '',
    maxAmount: query.maxAmount ?? '',
  })
  const isPayable = Number(query.type) === 1
  const sheetName = isPayable ? '供应商对账单' : '客户对账单'
  return {
    filename: `${sheetName}汇总_${buildDateStamp()}`,
    sheetName,
    columns: [
      { header: '对账单号', key: 'statementNo', width: 22 },
      { header: isPayable ? '供应商' : '客户', key: 'partyName', width: 20, wrapText: true },
      { header: '对账期间', key: 'period', width: 24 },
      { header: '笔数', key: 'itemCount', width: 8 },
      { header: '汇总金额', key: 'totalAmount', width: 14 },
      { header: '已核销', key: 'settledAmount', width: 14 },
      { header: '未核销', key: 'balance', width: 14 },
      { header: '状态', key: 'statusName', width: 10 },
      { header: '确认人', key: 'confirmedByName', width: 12 },
      { header: '创建时间', key: 'createdAt', width: 20 },
    ],
    rows: data.list.map(r => ({
      statementNo: r.statementNo,
      partyName: r.partyName,
      period: `${ymd(r.periodStart) || '—'} ~ ${ymd(r.periodEnd) || '—'}`,
      itemCount: r.itemCount ?? 0,
      totalAmount: r.totalAmount,
      settledAmount: r.settledAmount,
      balance: r.balance,
      statusName: r.statusName,
      confirmedByName: r.confirmedByName || '',
      createdAt: r.createdAt,
    })),
  }
}

/**
 * 单张对账单明细：正式单据格式（抬头 + 明细 + 合计 + 签章栏），可直接发给往来方核对。
 * 返回 meta/items 交给 exportStatementXlsx 渲染，不走通用的「列+行」表格。
 */
async function getStatementDetailExportPayload(id) {
  const st = await statementsService.findById(id, { forExport: true })
  const isPayable = Number(st.type) === 1
  return {
    meta: {
      title: isPayable ? '供应商对账单' : '客户对账单',
      partyLabel: isPayable ? '供应商' : '客户',
      statementNo: st.statementNo,
      partyName: st.partyName,
      periodStart: st.periodStart,
      periodEnd: st.periodEnd,
      remark: st.remark || '',
    },
    items: st.items,
  }
}

/**
 * 应收/应付账龄导出：复用 payment-aging.service 的分桶口径（as-of 今天，
 * 未结清且 balance>0，跨结算方式汇总）。应收/应付各一页 + Top 往来方两页。
 */
async function getAgingExportPayload() {
  const data = await agingService.aging({ topLimit: 50 })
  const bucketRows = (side, direction) => side.buckets.map(b => ({
    direction,
    bucket: b.label,
    count: b.count,
    amount: (Number(b.amount) || 0).toFixed(2),
  }))
  const partyRows = (side, direction) => side.topParties.map(p => ({
    direction,
    partyName: p.partyName,
    count: p.count,
    amount: (Number(p.amount) || 0).toFixed(2),
    overdueAmount: (Number(p.overdueAmount) || 0).toFixed(2),
    maxOverdueDays: p.maxOverdueDays,
  }))
  return {
    filename: `账龄分析_${buildDateStamp()}`,
    sheets: [
      {
        sheetName: '账龄分桶',
        columns: [
          { header: '方向', key: 'direction', width: 10 },
          { header: '账龄区间', key: 'bucket', width: 16 },
          { header: '笔数', key: 'count', width: 10 },
          { header: '敞口金额', key: 'amount', width: 16 },
        ],
        rows: [
          ...bucketRows(data.receivable, '应收'),
          ...bucketRows(data.payable, '应付'),
        ],
      },
      {
        sheetName: '应收Top往来方',
        columns: [
          { header: '往来方', key: 'partyName', width: 20, wrapText: true },
          { header: '笔数', key: 'count', width: 10 },
          { header: '敞口金额', key: 'amount', width: 16 },
          { header: '逾期金额', key: 'overdueAmount', width: 16 },
          { header: '最长逾期(天)', key: 'maxOverdueDays', width: 14 },
        ],
        rows: partyRows(data.receivable, '应收'),
      },
      {
        sheetName: '应付Top往来方',
        columns: [
          { header: '往来方', key: 'partyName', width: 20, wrapText: true },
          { header: '笔数', key: 'count', width: 10 },
          { header: '敞口金额', key: 'amount', width: 16 },
          { header: '逾期金额', key: 'overdueAmount', width: 16 },
          { header: '最长逾期(天)', key: 'maxOverdueDays', width: 14 },
        ],
        rows: partyRows(data.payable, '应付'),
      },
    ],
  }
}

// ── 后加实体导出（v0.4.79 批量补齐）───────────────────────────────────────────

/**
 * 资金流水（全部账户或指定账户）。
 *
 * 直接写 SQL 而非复用 findTransactions：后者经 normalizePagination 把 pageSize 夹到 500，
 * 导出要的是 EXPORT_MAX_ROWS(10000) 上限（由 buildExportPayload 统一截断 + 告警）。
 * 筛选条件与列表页保持同口径——happened_at 是 DATE 列，起止日期用闭区间。
 */
async function getFinanceTransactionsExportPayload(query = {}) {
  const { accountId, bizType, direction, startDate, endDate, keyword } = query
  let sql = `SELECT DATE_FORMAT(t.happened_at,'%Y-%m-%d') AS happened_at, a.name AS account_name,
      CASE t.biz_type WHEN 1 THEN '收款' WHEN 2 THEN '付款' WHEN 3 THEN '费用报销'
                      WHEN 4 THEN '余额调整' WHEN 5 THEN '退货退款' WHEN 6 THEN '供应商退款' ELSE '其他' END AS biz_type_name,
      t.direction, t.amount, t.balance_after, t.biz_no, t.party_name, t.operator_name, t.remark
    FROM finance_account_transactions t
    JOIN finance_accounts a ON a.id = t.account_id
    WHERE 1=1`
  const params = []
  if (accountId) { sql += ' AND t.account_id=?'; params.push(Number(accountId)) }
  if (bizType) { sql += ' AND t.biz_type=?'; params.push(Number(bizType)) }
  if (direction) { sql += ' AND t.direction=?'; params.push(Number(direction)) }
  if (startDate) { sql += ' AND t.happened_at>=?'; params.push(startDate) }
  if (endDate) { sql += ' AND t.happened_at<=?'; params.push(endDate) }
  const kw = String(keyword || '').trim()
  if (kw) { sql += ' AND (t.biz_no LIKE ? OR t.party_name LIKE ?)'; params.push(`%${kw}%`, `%${kw}%`) }
  sql += ' ORDER BY t.happened_at DESC, t.id DESC LIMIT ?'
  params.push(EXPORT_MAX_ROWS + 1) // +1 让 buildExportPayload 能识别出「超限」并告警

  const [list] = await pool.query(sql, params)
  const rows = list.map(t => ({
    happened_at: t.happened_at,
    account_name: t.account_name,
    biz_type_name: t.biz_type_name,
    in_amount: Number(t.direction) === 1 ? Number(t.amount) : '',
    out_amount: Number(t.direction) === 2 ? Number(t.amount) : '',
    balance_after: Number(t.balance_after),
    biz_no: t.biz_no || '—',
    party_name: t.party_name || '—',
    operator_name: t.operator_name || '—',
    remark: t.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '资金流水',
    sheetName: '资金流水',
    columns: [
      { header: '日期', key: 'happened_at', width: 14 },
      { header: '账户', key: 'account_name', width: 20 },
      { header: '类型', key: 'biz_type_name', width: 12 },
      { header: '收入', key: 'in_amount', width: 14 },
      { header: '支出', key: 'out_amount', width: 14 },
      { header: '余额', key: 'balance_after', width: 14 },
      { header: '关联单号', key: 'biz_no', width: 22 },
      { header: '往来方', key: 'party_name', width: 20 },
      { header: '操作人', key: 'operator_name', width: 12 },
      { header: '备注', key: 'remark', width: 30 },
    ],
    rows,
  })
}

/** 授信预警申请 */
async function getCreditOverridesExportPayload(query = {}) {
  const { list } = await collectExportRows(creditOverridesService.findAll, {
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
    status: query.status || '',
    keyword: query.keyword || '',
    saleOrderId: query.saleOrderId || '',
    startDate: query.startDate || '',
    endDate: query.endDate || '',
  })
  const rows = list.map(c => ({
    override_no: c.overrideNo,
    sale_order_no: c.saleOrderNo || '—',
    customer_name: c.customerName || '—',
    credit_limit: c.creditLimit != null ? c.creditLimit : '',
    used_credit: c.usedCredit != null ? c.usedCredit : '',
    this_amount: c.thisAmount != null ? c.thisAmount : '',
    over_amount: c.overAmount != null ? c.overAmount : '',
    reason: c.reason || '',
    applicant_name: c.applicantName || '—',
    status_name: c.statusName,
    reject_reason: c.rejectReason || '',
    created_at: normalizeExportDateTime(c.createdAt),
  }))
  return buildExportPayload({
    filenamePrefix: '授信预警列表',
    sheetName: '授信预警',
    columns: [
      { header: '申请单号', key: 'override_no', width: 20 },
      { header: '销售单', key: 'sale_order_no', width: 18 },
      { header: '客户', key: 'customer_name', width: 20 },
      { header: '授信额度', key: 'credit_limit', width: 14 },
      { header: '已用额度', key: 'used_credit', width: 14 },
      { header: '本单金额', key: 'this_amount', width: 14 },
      { header: '超额金额', key: 'over_amount', width: 14 },
      { header: '原因', key: 'reason', width: 24 },
      { header: '申请人', key: 'applicant_name', width: 12 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '驳回原因', key: 'reject_reason', width: 20 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** 供应商 */
async function getSuppliersExportPayload(query = {}) {
  const { list } = await collectExportRows(suppliersService.findAll, { keyword: query.keyword || '' })
  const rows = list.map(s => ({
    code: s.code,
    name: s.name,
    contact: s.contact || '—',
    phone: s.phone || '—',
    email: s.email || '—',
    address: s.address || '—',
    settlement_type_name: s.settlementTypeName || '—',
    payment_terms_days: s.paymentTermsDays ?? '',
    lead_time_days: s.leadTimeDays ?? '',
    is_active: s.isActive ? '启用' : '停用',
    remark: s.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '供应商列表',
    sheetName: '供应商',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '名称', key: 'name', width: 24, wrapText: true },
      { header: '联系人', key: 'contact', width: 12, wrapText: true },
      { header: '电话', key: 'phone', width: 16, wrapText: true },
      { header: '邮箱', key: 'email', width: 24 },
      { header: '地址', key: 'address', width: 30, wrapText: true },
      { header: '结算方式', key: 'settlement_type_name', width: 12 },
      { header: '账期(天)', key: 'payment_terms_days', width: 10 },
      { header: '备货周期(天)', key: 'lead_time_days', width: 14 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 客户 */
async function getCustomersExportPayload(query = {}) {
  const { list } = await collectExportRows(customersService.findAll, { keyword: query.keyword || '' })
  const rows = list.map(c => ({
    code: c.code,
    name: c.name,
    contact: c.contact || '—',
    phone: c.phone || '—',
    email: c.email || '—',
    address: c.address || '—',
    settlement_type_name: c.settlementTypeName || '—',
    payment_terms_days: c.paymentTermsDays ?? '',
    credit_limit: c.creditLimit != null ? c.creditLimit : '',
    price_level: c.priceLevel || '—',
    is_active: c.isActive ? '启用' : '停用',
    remark: c.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '客户列表',
    sheetName: '客户',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '名称', key: 'name', width: 24, wrapText: true },
      { header: '联系人', key: 'contact', width: 12, wrapText: true },
      { header: '电话', key: 'phone', width: 16, wrapText: true },
      { header: '邮箱', key: 'email', width: 24 },
      { header: '地址', key: 'address', width: 30, wrapText: true },
      { header: '结算方式', key: 'settlement_type_name', width: 12 },
      { header: '账期(天)', key: 'payment_terms_days', width: 10 },
      { header: '授信额度', key: 'credit_limit', width: 14 },
      { header: '价格等级', key: 'price_level', width: 10 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 物流运单 */
async function getWaybillsExportPayload(query = {}) {
  const { list } = await collectExportRows(logisticsService.listWaybills, {
    keyword: query.keyword || '',
    status: query.status || null,
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    carrierId: query.carrierId || null,
    warehouseIds: query.scopeWarehouseIds ?? null,
  })
  const rows = list.map(w => ({
    waybill_no: w.waybillNo,
    sale_order_no: w.saleOrderNo || '—',
    warehouse_name: w.warehouseName || '—',
    carrier_name: w.carrierName || '—',
    tracking_no: w.trackingNo || '—',
    status_name: w.statusLabel,
    freight_type_name: w.freightTypeLabel || '—',
    est_freight: w.estFreight != null ? w.estFreight : '',
    receiver_name: w.receiverName || '—',
    receiver_phone: w.receiverPhone || '—',
    receiver_address: w.receiverAddress || '—',
    track_status: logisticsService.trackStatusLabel(w.trackStatus),
    error_message: w.errorMessage || '',
    created_at: normalizeExportDateTime(w.createdAt),
  }))
  return buildExportPayload({
    filenamePrefix: '物流运单列表',
    sheetName: '物流运单',
    columns: [
      { header: '运单号', key: 'waybill_no', width: 24 },
      { header: '销售单', key: 'sale_order_no', width: 18 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '承运商', key: 'carrier_name', width: 16 },
      { header: '物流单号', key: 'tracking_no', width: 20 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '运费方式', key: 'freight_type_name', width: 10 },
      { header: '预估运费', key: 'est_freight', width: 12 },
      { header: '收件人', key: 'receiver_name', width: 12 },
      { header: '收件电话', key: 'receiver_phone', width: 16 },
      { header: '收件地址', key: 'receiver_address', width: 30 },
      { header: '签收状态', key: 'track_status', width: 12 },
      { header: '错误信息', key: 'error_message', width: 24 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

module.exports = {
  getPurchaseExportPayload,
  getSaleExportPayload,
  getSaleTradeExportPayload: lazyExport('./export.analytics', 'getSaleTradeExportPayload'),
  getPurchaseTradeExportPayload: lazyExport('./export.analytics', 'getPurchaseTradeExportPayload'),
  getPurchasePriceTrendExportPayload: lazyExport('./export.analytics', 'getPurchasePriceTrendExportPayload'),
  getReconciliationExportPayload,
  getPaymentsExportPayload,
  getPaymentReceiptsExportPayload,
  getStatementsExportPayload,
  getStatementDetailExportPayload,
  getInboundTasksExportPayload,
  getStockExportPayload,
  getInventoryLogsExportPayload,
  getTransferExportPayload,
  getPurchaseReturnsExportPayload,
  getSaleReturnsExportPayload,
  getWaybillsExportPayload,
  getExpenseClaimsExportPayload: lazyExport('./export.finance-ops', 'getExpenseClaimsExportPayload'),
  getFinanceAccountsExportPayload: lazyExport('./export.finance-ops', 'getFinanceAccountsExportPayload'),
  getFinanceTransactionsExportPayload,
  getDisposalsExportPayload: lazyExport('./export.wms-ops', 'getDisposalsExportPayload'),
  getAbcExportPayload: lazyExport('./export.wms-ops', 'getAbcExportPayload'),
  getCreditOverridesExportPayload,
  getPickingWavesExportPayload: lazyExport('./export.wms-ops', 'getPickingWavesExportPayload'),
  getUsersExportPayload: lazyExport('./export.wms-ops', 'getUsersExportPayload'),
  getOplogsExportPayload: lazyExport('./export.wms-ops', 'getOplogsExportPayload'),
  getCarriersExportPayload: lazyExport('./export.wms-ops', 'getCarriersExportPayload'),
  getPlasticBoxesExportPayload: lazyExport('./export.wms-ops', 'getPlasticBoxesExportPayload'),
  getLocationsExportPayload: lazyExport('./export.wms-ops', 'getLocationsExportPayload'),
  getRacksExportPayload: lazyExport('./export.wms-ops', 'getRacksExportPayload'),
  getSortingBinsExportPayload: lazyExport('./export.wms-ops', 'getSortingBinsExportPayload'),
  getSuppliersExportPayload,
  getCustomersExportPayload,
  getProfitAnalysisExportPayload: lazyExport('./export.analytics', 'getProfitAnalysisExportPayload'),
  getProductsExportPayload: lazyExport('./export.wms-ops', 'getProductsExportPayload'),
  getStockcheckExportPayload: lazyExport('./export.wms-ops', 'getStockcheckExportPayload'),
  getWarehouseTasksExportPayload: lazyExport('./export.wms-ops', 'getWarehouseTasksExportPayload'),
  // 导出仅供契约测试断言「未知态不得伪报快照」（tests/report-cost-basis.smoke.test.js）
  costBasisText: lazyExport('./export.analytics', 'costBasisText'),
  getAgingExportPayload,
}
