'use strict'

const AppError = require('../../utils/AppError')

const PRINT_MODES = Object.freeze(['driver', 'zpl_raw', 'tspl_raw'])
const DEFAULT_PRINT_MODE = 'driver'

const PRINT_MODE_LABELS = Object.freeze({
  driver: '系统驱动（通用）',
  zpl_raw: 'ZPL 直打',
  tspl_raw: 'TSPL 直打',
})

function isValidPrintMode(raw) {
  return typeof raw === 'string' && PRINT_MODES.includes(raw)
}

function normalizePrintMode(raw, { fallback = DEFAULT_PRINT_MODE, strict = false } = {}) {
  if (raw == null || raw === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (PRINT_MODES.includes(value)) return value
  if (strict) {
    throw new AppError('打印模式只能是 driver(系统驱动通用)、zpl_raw(ZPL直打) 或 tspl_raw(TSPL直打)', 400, 'INVALID_PRINT_MODE')
  }
  return fallback
}

function printModeLabel(mode) {
  return PRINT_MODE_LABELS[normalizePrintMode(mode)] || PRINT_MODE_LABELS[DEFAULT_PRINT_MODE]
}

module.exports = {
  PRINT_MODES,
  DEFAULT_PRINT_MODE,
  PRINT_MODE_LABELS,
  isValidPrintMode,
  normalizePrintMode,
  printModeLabel,
}
