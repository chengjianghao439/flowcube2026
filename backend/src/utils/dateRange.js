'use strict'

const AppError = require('./AppError')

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

/** 校验日期本身，不改变各业务的默认起止日和 DATE / DATETIME 查询口径。 */
function normalizeDateRange(startDate, endDate, errorCode, defaults = {}) {
  const start = normalizeYmd(startDate, errorCode) ?? defaults.startDate ?? null
  const end = normalizeYmd(endDate, errorCode) ?? defaults.endDate ?? null
  if (start && end && start > end) {
    throw new AppError('开始日期不能晚于结束日期', 400, errorCode)
  }
  return { start, end }
}

module.exports = { normalizeDateRange }
