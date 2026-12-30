'use strict'

const AppError = require('../../utils/AppError')
const { queryId, queryText } = require('../../utils/warehouseMasterParams')
const { normalizeDateRange } = require('../../utils/dateRange')
const { listPagination } = require('../../utils/pagination')

// 简单查询解析器保留字面量括号。普通列表和来源列表仍分别按各自分页契约校验原值。
function rejectBracketed(query, names) {
  const keys = Object.keys(query)
  if (names.some(name => keys.some(key => key.startsWith(name + '[')))) {
    throw new AppError('请使用单个筛选值', 400, 'INVALID_FILTER')
  }
}

function pagination(query, size) {
  rejectBracketed(query, ['page', 'pageSize'])
  return listPagination(query, size)
}

function baseFilters(query) {
  return {
    keyword: queryText(query, 'keyword', '关键词'),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
  }
}

function orderFilters(query, { disposal = false } = {}) {
  const status = queryId(query, 'status', '单据状态')
  if (status !== null && status > (disposal ? 6 : 4)) throw new AppError('单据状态无效', 400, 'INVALID_FILTER')
  const filters = { ...pagination(query, 20), ...baseFilters(query), status }
  if (!disposal) return filters
  const { start, end } = normalizeDateRange(
    queryText(query, 'startDate', '开始日期'), queryText(query, 'endDate', '结束日期'), 'INVALID_DATE_RANGE',
  )
  return { ...filters, startDate: start, endDate: end }
}

function suggestionFilters(query) {
  return {
    ...pagination(query, 50), ...baseFilters(query),
    staleDays: queryId(query, 'staleDays', '滞销天数') ?? 90,
  }
}

function checkSourceFilters(query) {
  rejectBracketed(query, ['page', 'pageSize', 'warehouseId', 'productId', 'handlingType'])
}

module.exports = { orderFilters, suggestionFilters, checkSourceFilters, pendingPage: query => pagination(query, 100) }
