'use strict'

const AppError = require('../../utils/AppError')

function normalizeYmd(v, errorCode) {
  if (v == null || (typeof v === 'string' && !v.trim())) return null
  const s = typeof v === 'string' ? v.trim() : ''
  const [year, month, day] = s.split('-').map(Number)
  if (!/^[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(s)
    || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new AppError('请使用有效的日期，格式为 YYYY-MM-DD', 400, errorCode)
  }
  return s
}

// 列名和错误类型只取内部固定值，日期总是绑定参数。
function createdRange(query, report) {
  const profit = report === 'profit'
  const column = profit ? 'so.created_at' : 'o.created_at'
  const errorCode = profit ? 'INVALID_PROFIT_DATE_RANGE' : 'INVALID_TRADE_DATE_RANGE'
  const clauses = [], params = []
  const start = normalizeYmd(query.startDate, errorCode)
  const end = normalizeYmd(query.endDate, errorCode)
  if (start && end && start > end) {
    throw new AppError('开始日期不能晚于结束日期', 400, errorCode)
  }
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
