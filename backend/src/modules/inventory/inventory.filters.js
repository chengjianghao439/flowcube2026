'use strict'

const AppError = require('../../utils/AppError')
const { queryId, queryText } = require('../../utils/warehouseMasterParams')
const { normalizeDateRange } = require('../../utils/dateRange')
const { scopeFilter } = require('../../utils/warehouseScope')

function stockFilters(query) {
  return {
    keyword: queryText(query, 'keyword', '关键词').trim(),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    productId: queryId(query, 'productId', '商品编号'),
    categoryId: queryId(query, 'categoryId', '分类编号'),
  }
}

function agingFilters(query) {
  const mode = queryText(query, 'readMode', '读取方式')
  const id = queryText(query, 'snapshotId', '结果编号')
  if ((query.readMode !== undefined && mode !== 'snapshot') ||
    (query.snapshotId !== undefined && (mode !== 'snapshot' || !id.trim()))) {
    throw new AppError('存放明细读取参数无效', 400, 'INVALID_FILTER')
  }
  return {
    ...(mode === 'snapshot' ? {
      readMode: mode, snapshotId: id || null,
      page: queryId(query, 'page', '页码') ?? 1,
      pageSize: queryId(query, 'pageSize', '每页条数') ?? 20,
    } : {}),
    keyword: queryText(query, 'keyword', '关键词').trim(),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    staleDays: queryId(query, 'staleDays', '滞销天数') ?? 90,
  }
}

function logFilters(query) {
  const { start, end } = normalizeDateRange(
    queryText(query, 'startDate', '开始日期'), queryText(query, 'endDate', '结束日期'), 'INVALID_DATE_RANGE',
  )
  return {
    type: queryId(query, 'type', '流水类型'),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    productId: queryId(query, 'productId', '商品编号'),
    startDate: start,
    endDate: end,
  }
}

// 总览与库存表共用展示投影 ip 和商品 p。分类路径和库存须在同一个读取时点取得。
function displayWhere({ keyword, warehouseId, categoryId, productId, scopeWarehouseIds }, catRows) {
  // 分类路径包含整段祖先编号，不能按前缀相似性匹配。
  let catIds = null
  if (categoryId) {
    const ids = [categoryId]
    catRows.forEach(c => {
      if (c.path) {
        const ancestors = c.path.split('/').filter(Boolean).map(Number)
        if (ancestors.includes(Number(categoryId))) ids.push(c.id)
      }
    })
    catIds = [...new Set(ids)]
  }

  const conditions = ['p.deleted_at IS NULL']
  const baseParams = []
  if (keyword) {
    conditions.push('(p.code LIKE ? OR p.name LIKE ?)')
    baseParams.push(`%${keyword}%`, `%${keyword}%`)
  }
  if (productId) {
    conditions.push('ip.product_id = ?')
    baseParams.push(productId)
  }
  if (warehouseId) {
    conditions.push('ip.warehouse_id = ?')
    baseParams.push(warehouseId)
  }
  if (catIds) {
    conditions.push(`p.category_id IN (${catIds.map(() => '?').join(',')})`)
    baseParams.push(...catIds)
  }
  const scope = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const where = conditions.join(' AND ') + scope.sql
  baseParams.push(...scope.params)
  return { where, baseParams }
}

// 按原流水仓授权。缺档时保留原始编号，左连接主档不会丢行或扩大范围，总数无须访问主档。
function logQuery({ type, productId, warehouseId, startDate, endDate, scopeWarehouseIds }) {
  const scope = scopeFilter(scopeWarehouseIds, 'l.warehouse_id')
  let where = '1=1' + scope.sql
  const params = [...scope.params]
  if (type) { where += ' AND l.type = ?'; params.push(Number(type)) }
  if (productId) { where += ' AND l.product_id = ?'; params.push(Number(productId)) }
  if (warehouseId) { where += ' AND l.warehouse_id = ?'; params.push(Number(warehouseId)) }
  if (startDate) { where += ' AND l.created_at >= ?'; params.push(`${startDate} 00:00:00`) }
  if (endDate) { where += ' AND l.created_at < DATE_ADD(?, INTERVAL 1 DAY)'; params.push(endDate) }
  return {
    from: `FROM inventory_logs l
           LEFT JOIN product_items p ON l.product_id=p.id
           LEFT JOIN inventory_warehouses w ON l.warehouse_id=w.id`,
    where,
    params,
  }
}

const LOG_NAMES = { 1: '入库', 2: '出库', 3: '调整' }

function logIdentity(row) {
  return {
    typeName: LOG_NAMES[row.type] ?? '其他',
    productCode: row.product_code ?? '#' + row.product_id,
    productName: row.product_name ?? '商品档案缺失',
    warehouseName: row.warehouse_name ?? '仓库档案缺失 #' + row.warehouse_id,
  }
}

module.exports = { stockFilters, agingFilters, logFilters, displayWhere, logQuery, logIdentity }
