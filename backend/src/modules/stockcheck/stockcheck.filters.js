'use strict'

const AppError = require('../../utils/AppError')

function textFilter(value, label) {
  if (value == null || value === '') return ''
  if (typeof value !== 'string') throw new AppError(label + '无效', 400, 'INVALID_FILTER')
  return value.trim()
}

function warehouseFilter(value, { global = false, required = false } = {}) {
  if (!required && (value == null || value === '')) return global ? 0 : null
  if (global && (value === '0' || value === 0)) return 0
  const id = typeof value === 'number' ? value : /^[1-9]\d*$/.test(textFilter(value, '仓库编号')) ? Number(value) : NaN
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('仓库编号无效', 400, 'INVALID_FILTER')
  return id
}

function abcFilter(value) {
  const cls = textFilter(value, '分档类别').toUpperCase()
  if (cls && !['A', 'B', 'C'].includes(cls)) throw new AppError('分档类别无效', 400, 'INVALID_FILTER')
  return cls
}

module.exports = { warehouseFilter, abcFilter, textFilter }
