'use strict'

const { normalizeDateRange } = require('../../utils/dateRange')

// 列名和错误类型只取内部固定值，日期总是绑定参数。
function createdRange(query, report) {
  const profit = report === 'profit'
  const column = profit ? 'so.created_at' : 'o.created_at'
  const errorCode = profit ? 'INVALID_PROFIT_DATE_RANGE' : 'INVALID_TRADE_DATE_RANGE'
  const clauses = [], params = []
  const { start, end } = normalizeDateRange(query.startDate, query.endDate, errorCode)
  if (start) {
    clauses.push(column + ' >= ?')
    params.push(`${start} 00:00:00`)
  }
  // MySQL 日期上界不能再加一天。
  if (end === '9999-12-31') {
    clauses.push(column + ' <= ?')
    params.push('9999-12-31 23:59:59.999999')
  } else if (end) {
    clauses.push(column + ' < DATE_ADD(?, INTERVAL 1 DAY)')
    params.push(end)
  }
  return { clauses, params }
}

module.exports = { createdRange }
