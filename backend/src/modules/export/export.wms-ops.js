'use strict'

const { collectExportRows, EXPORT_MAX_ROWS } = require('../../utils/exportRows')
const logisticsService = require('../logistics/logistics.service')
const disposalService = require('../disposal/disposal.service')
const stockcheckCycleService = require('../stockcheck/stockcheck.cycle')
const pickingWavesService = require('../picking-waves/picking-waves.service')
const oplogsService = require('../oplogs/oplogs.service')
const usersService = require('../users/users.service')
const carriersService = require('../carriers/carriers.service')
const plasticBoxesService = require('../plastic-boxes/plastic-boxes.service')
const locationsService = require('../locations/locations.service')
const racksService = require('../racks/racks.service')
const sortingBinsService = require('../sorting-bins/sorting-bins.service')
const productsService = require('../products/products.service')
const stockcheckService = require('../stockcheck/stockcheck.service')
const warehouseTasksQuery = require('../warehouse-tasks/warehouse-tasks.query')
const { buildExportPayload } = require('./export.format')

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
    created_at: w.createdAt ? String(w.createdAt).slice(0, 16) : '',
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

/** 呆滞处置单 */
async function getDisposalsExportPayload(query = {}) {
  const { list } = await collectExportRows(disposalService.findAll, {
    keyword: query.keyword || '',
    status: query.status || null,
    warehouseId: query.warehouseId || null,
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  })
  const rows = list.map(d => ({
    disposal_no: d.disposalNo,
    warehouse_name: d.warehouseName || '—',
    status_name: d.statusName || '—',
    total_value: d.totalValue != null ? d.totalValue : '',
    operator_name: d.operatorName || '—',
    approved_by_name: d.approvedByName || '—',
    approved_at: d.approvedAt ? String(d.approvedAt).slice(0, 16) : '',
    reject_reason: d.rejectReason || '',
    disposed_at: d.disposedAt ? String(d.disposedAt).slice(0, 16) : '',
    remark: d.remark || '',
    created_at: d.createdAt ? String(d.createdAt).slice(0, 16) : '',
  }))
  return buildExportPayload({
    filenamePrefix: '呆滞处置列表',
    sheetName: '呆滞处置',
    columns: [
      { header: '处置单号', key: 'disposal_no', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '处置金额', key: 'total_value', width: 14 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '审批人', key: 'approved_by_name', width: 12 },
      { header: '审批时间', key: 'approved_at', width: 18 },
      { header: '驳回原因', key: 'reject_reason', width: 20 },
      { header: '处置时间', key: 'disposed_at', width: 18 },
      { header: '备注', key: 'remark', width: 24 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** ABC 分类结果 */
async function getAbcExportPayload(query = {}) {
  const list = await stockcheckCycleService.listAbc({
    warehouseId: query.warehouseId || null,
    abcClass: query.abcClass || null,
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  })
  const rows = list.map(a => ({
    warehouse_name: a.warehouseName,
    product_code: a.productCode,
    product_name: a.productName,
    abc_class: a.abcClass,
    metric_type_name: a.metricType === 'sold_value' ? '销售额' : a.metricType === 'sold_qty' ? '销量' : a.metricType || '—',
    metric_value: a.metricValue,
    cumulative_pct: a.cumulativePct,
    window_days: a.windowDays,
    computed_at: a.computedAt ? String(a.computedAt).slice(0, 16) : '',
  }))
  return buildExportPayload({
    filenamePrefix: 'ABC分类结果',
    sheetName: 'ABC分类',
    columns: [
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '商品编码', key: 'product_code', width: 16 },
      { header: '商品名称', key: 'product_name', width: 24 },
      { header: 'ABC分类', key: 'abc_class', width: 10 },
      { header: '指标类型', key: 'metric_type_name', width: 10 },
      { header: '指标值', key: 'metric_value', width: 14 },
      { header: '累计占比(%)', key: 'cumulative_pct', width: 12 },
      { header: '窗口天数', key: 'window_days', width: 10 },
      { header: '计算时间', key: 'computed_at', width: 18 },
    ],
    rows,
  })
}

/** 波次拣货 */
async function getPickingWavesExportPayload(query = {}) {
  const { list } = await collectExportRows(pickingWavesService.findAll, {
    keyword: query.keyword || '',
    status: query.status || null,
    warehouseId: query.warehouseId || null,
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    scopeWarehouseIds: query.scopeWarehouseIds ?? null,
  })
  const rows = list.map(w => ({
    wave_no: w.waveNo,
    warehouse_name: w.warehouseName || '—',
    status_name: w.statusName || '—',
    priority_name: w.priority === 1 ? '紧急' : w.priority === 2 ? '普通' : w.priority === 3 ? '低' : '—',
    task_count: w.taskCount ?? '',
    operator_name: w.operatorName || '—',
    remark: w.remark || '',
    created_at: w.createdAt ? String(w.createdAt).slice(0, 16) : '',
  }))
  return buildExportPayload({
    filenamePrefix: '波次列表',
    sheetName: '波次拣货',
    columns: [
      { header: '波次号', key: 'wave_no', width: 18 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '优先级', key: 'priority_name', width: 8 },
      { header: '任务数', key: 'task_count', width: 8 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '备注', key: 'remark', width: 24 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** 用户 */
async function getUsersExportPayload(query = {}) {
  const { list } = await collectExportRows(usersService.findAll, { keyword: query.keyword || '', hideDevelopment: query.hideDevelopment === '1' })
  const rows = list.map(u => ({
    username: u.username,
    real_name: u.realName || '—',
    role_name: u.roleName || '—',
    department_name: u.departmentName || '—',
    is_active: u.isActive ? '启用' : '停用',
    created_at: u.createdAt ? String(u.createdAt).slice(0, 16) : '',
  }))
  return buildExportPayload({
    filenamePrefix: '用户列表',
    sheetName: '用户',
    columns: [
      { header: '账号', key: 'username', width: 16 },
      { header: '姓名', key: 'real_name', width: 16 },
      { header: '角色', key: 'role_name', width: 16 },
      { header: '部门', key: 'department_name', width: 16 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** 操作日志 */
async function getOplogsExportPayload(query = {}) {
  const { list } = await collectExportRows(oplogsService.findAll, {
    keyword: query.keyword || '',
    module: query.module || '',
    startDate: query.startDate || '',
    endDate: query.endDate || '',
    hideDevelopment: query.hideDevelopment === '1',
    hidePrintPolling: query.hidePrintPolling === '1',
  })
  const rows = list.map(o => ({
    user_name: o.userName || '—',
    method: o.method || '',
    path: o.path || '',
    module: o.module || '',
    status_code: o.statusCode ?? '',
    ip: o.ip || '',
    created_at: o.createdAt ? String(o.createdAt).slice(0, 19) : '',
  }))
  return buildExportPayload({
    filenamePrefix: '操作日志',
    sheetName: '操作日志',
    columns: [
      { header: '操作人', key: 'user_name', width: 16 },
      { header: '方法', key: 'method', width: 10 },
      { header: '路径', key: 'path', width: 36 },
      { header: '模块', key: 'module', width: 16 },
      { header: '状态码', key: 'status_code', width: 10 },
      { header: 'IP', key: 'ip', width: 16 },
      { header: '时间', key: 'created_at', width: 20 },
    ],
    rows,
  })
}

/** 承运商 */
async function getCarriersExportPayload() {
  const { list } = await collectExportRows(carriersService.findAll, {})
  const rows = list.map(c => ({
    code: c.code,
    name: c.name,
    type: c.type || 'express',
    contact: c.contact || '—',
    phone: c.phone || '—',
    platform_carrier: c.platformCarrier || '—',
    is_active: c.isActive ? '启用' : '停用',
    remark: c.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '承运商列表',
    sheetName: '承运商',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '名称', key: 'name', width: 20 },
      { header: '类型', key: 'type', width: 10 },
      { header: '联系人', key: 'contact', width: 12 },
      { header: '电话', key: 'phone', width: 16 },
      { header: '电子面单平台', key: 'platform_carrier', width: 16 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 塑料盒 */
async function getPlasticBoxesExportPayload(query = {}) {
  const { list } = await collectExportRows(plasticBoxesService.findAll, { keyword: query.keyword || '', warehouseId: query.warehouseId, scopeWarehouseIds: query.scopeWarehouseIds })
  const rows = list.map(b => ({
    barcode: b.barcode,
    product_name: b.productName || '—',
    product_code: b.productCode || '—',
    warehouse_name: b.warehouseName || '—',
    location_name: b.locationName || '—',
    remaining_qty: b.remainingQty ?? '',
    status_name: Number(b.status) === 1 ? '在库' : '空置',
    unit: b.unit || '',
    created_at: b.createdAt ? String(b.createdAt).slice(0, 16) : '',
  }))
  return buildExportPayload({
    filenamePrefix: '塑料盒列表',
    sheetName: '塑料盒',
    columns: [
      { header: '盒条码', key: 'barcode', width: 18 },
      { header: '商品', key: 'product_name', width: 24 },
      { header: '商品编码', key: 'product_code', width: 16 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '库位', key: 'location_name', width: 16 },
      { header: '余量', key: 'remaining_qty', width: 10 },
      { header: '状态', key: 'status_name', width: 8 },
      { header: '单位', key: 'unit', width: 8 },
      { header: '创建时间', key: 'created_at', width: 18 },
    ],
    rows,
  })
}

/** 库位 / 货架 / 分拣格 */
async function getLocationsExportPayload(query = {}) {
  const { list } = await collectExportRows(locationsService.findAll, query)
  const rows = list.map(l => ({
    code: l.code,
    barcode: l.barcode || '—',
    name: l.name || '—',
    warehouse_name: l.warehouseName || '—',
    zone: l.zone || '—',
    aisle: l.aisle || '—',
    rack: l.rack || '—',
    level: l.level != null ? l.level : '',
    position: l.position != null ? l.position : '',
    is_active: Number(l.status) === 1 ? '启用' : '停用',
    remark: l.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '库位列表',
    sheetName: '库位',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '条码', key: 'barcode', width: 18 },
      { header: '名称', key: 'name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '库区', key: 'zone', width: 12 },
      { header: '巷道', key: 'aisle', width: 12 },
      { header: '货架', key: 'rack', width: 12 },
      { header: '层', key: 'level', width: 8 },
      { header: '位', key: 'position', width: 8 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

async function getRacksExportPayload(query = {}) {
  const { list } = await collectExportRows(racksService.findAll, query)
  const rows = list.map(r => ({
    code: r.code,
    barcode: r.barcode || '—',
    name: r.name || '—',
    warehouse_name: r.warehouseName || '—',
    zone: r.zone || '—',
    max_levels: r.maxLevels ?? '',
    max_positions: r.maxPositions ?? '',
    is_active: Number(r.status) === 1 ? '启用' : '停用',
    remark: r.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '货架列表',
    sheetName: '货架',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '条码', key: 'barcode', width: 18 },
      { header: '名称', key: 'name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '库区', key: 'zone', width: 12 },
      { header: '层数', key: 'max_levels', width: 8 },
      { header: '位数', key: 'max_positions', width: 8 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

async function getSortingBinsExportPayload(query = {}) {
  const list = await sortingBinsService.findAllWarehouses({ ...query, exportLimit: EXPORT_MAX_ROWS + 1 })
  const rows = list.map(b => ({
    code: b.code,
    warehouse_name: b.warehouseName || '—',
    customer_name: b.customerName || '—',
    capacity: b.capacity ?? '',
    is_active: b.statusName,
    remark: b.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '分拣格列表',
    sheetName: '分拣格',
    columns: [
      { header: '编码', key: 'code', width: 16 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '客户', key: 'customer_name', width: 20 },
      { header: '容量', key: 'capacity', width: 10 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 商品档案导出 */
async function getProductsExportPayload(query = {}) {
  const { list } = await collectExportRows(productsService.findAll, query)
  const rows = list.map((p) => ({
    code: p.code || '',
    sku_code: p.skuCode || '',
    name: p.name || '',
    category_name: p.categoryName || '—',
    supplier_name: p.supplierName || '—',
    unit: p.unit || '',
    article_number: p.articleNumber || '',
    spec: p.spec || '',
    color: p.color || '',
    barcode: p.barcode || '',
    cost_price: p.costPrice ?? '',
    sale_price_a: p.salePriceA ?? '',
    sale_price_b: p.salePriceB ?? '',
    sale_price_c: p.salePriceC ?? '',
    sale_price_d: p.salePriceD ?? '',
    is_active: p.isActive ? '启用' : '停用',
    remark: p.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '商品档案',
    sheetName: '商品档案',
    columns: [
      { header: '商品编码', key: 'code', width: 16 },
      { header: 'SKU 编码', key: 'sku_code', width: 16 },
      { header: '商品名称', key: 'name', width: 26 },
      { header: '分类', key: 'category_name', width: 18 },
      { header: '供应商', key: 'supplier_name', width: 18 },
      { header: '单位', key: 'unit', width: 8 },
      { header: '供应商型号', key: 'article_number', width: 16 },
      { header: '型号', key: 'spec', width: 14 },
      { header: '颜色', key: 'color', width: 10 },
      { header: '条码', key: 'barcode', width: 18 },
      { header: '进价', key: 'cost_price', width: 12 },
      { header: '销售价A', key: 'sale_price_a', width: 12 },
      { header: '销售价B', key: 'sale_price_b', width: 12 },
      { header: '销售价C', key: 'sale_price_c', width: 12 },
      { header: '销售价D', key: 'sale_price_d', width: 12 },
      { header: '状态', key: 'is_active', width: 8 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 盘点单列表导出 */
async function getStockcheckExportPayload(query = {}) {
  const { list } = await collectExportRows(stockcheckService.findAll, query)
  const rows = list.map((c) => ({
    check_no: c.checkNo || '',
    warehouse_name: c.warehouseName || '',
    check_type: Number(c.checkType) === 2 ? `分批盘点${c.scopeValue ? `·${c.scopeValue}` : ''}` : '全盘',
    status_name: c.statusName || '',
    operator_name: c.operatorName || '',
    created_at: c.createdAt ? String(c.createdAt).slice(0, 16) : '',
    remark: c.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '盘点单列表',
    sheetName: '盘点单',
    columns: [
      { header: '盘点单号', key: 'check_no', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '盘点类型', key: 'check_type', width: 14 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '经办人', key: 'operator_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 18 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

/** 出库任务列表导出 */
async function getWarehouseTasksExportPayload(query = {}) {
  const { list } = await collectExportRows(warehouseTasksQuery.findAll, query)
  const rows = list.map((t) => ({
    task_no: t.taskNo || '',
    sale_order_no: t.saleOrderNo || '',
    customer_name: t.customerName || '',
    warehouse_name: t.warehouseName || '',
    status_name: t.statusName || '',
    priority_name: t.priorityName || '',
    assignee_name: t.assigneeName || '',
    created_at: t.createdAt ? String(t.createdAt).slice(0, 16) : '',
    remark: t.remark || '',
  }))
  return buildExportPayload({
    filenamePrefix: '出库任务列表',
    sheetName: '出库任务',
    columns: [
      { header: '任务单号', key: 'task_no', width: 20 },
      { header: '销售单号', key: 'sale_order_no', width: 20 },
      { header: '客户', key: 'customer_name', width: 20 },
      { header: '仓库', key: 'warehouse_name', width: 16 },
      { header: '状态', key: 'status_name', width: 10 },
      { header: '优先级', key: 'priority_name', width: 10 },
      { header: '执行人', key: 'assignee_name', width: 12 },
      { header: '创建时间', key: 'created_at', width: 18 },
      { header: '备注', key: 'remark', width: 24 },
    ],
    rows,
  })
}

module.exports = {
  getWaybillsExportPayload,
  getDisposalsExportPayload,
  getAbcExportPayload,
  getPickingWavesExportPayload,
  getUsersExportPayload,
  getOplogsExportPayload,
  getCarriersExportPayload,
  getPlasticBoxesExportPayload,
  getLocationsExportPayload,
  getRacksExportPayload,
  getSortingBinsExportPayload,
  getProductsExportPayload,
  getStockcheckExportPayload,
  getWarehouseTasksExportPayload,
}
