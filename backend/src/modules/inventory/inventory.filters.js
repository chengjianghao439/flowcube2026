'use strict'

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

module.exports = { stockFilters, logFilters, displayWhere }
