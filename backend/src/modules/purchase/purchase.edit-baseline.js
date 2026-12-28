'use strict'

const { createHash } = require('node:crypto')
const AppError = require('../../utils/AppError')

// 只核对草稿本身。收货进度、应付摘要和价格提示可能独立刷新，不是本次编辑的输入。
const headFields = ['id', 'status', 'supplier_id', 'supplier_name', 'warehouse_id', 'warehouse_name',
  'expected_date', 'tax_included', 'tax_rate', 'total_amount', 'remark']
const itemFields = ['id', 'product_id', 'product_code', 'product_name', 'unit', 'entry_unit',
  'article_number', 'spec', 'color', 'quantity', 'entry_qty', 'conversion_rate', 'unit_price', 'amount', 'remark']

function values(row, fields) {
  return fields.map(field => row[field] ?? null)
}

function editFingerprint(head, items) {
  // 保存会重建明细。即使两次修改在同一秒、金额相同，也要识别原行已被替换。
  const lines = [...items].sort((a, b) => Number(a.id) - Number(b.id)).map(row => values(row, itemFields))
  return createHash('sha256').update(JSON.stringify([values(head, headFields), lines])).digest('hex')
}

function assertEditBaseline(head, items, expectedEditFingerprint) {
  if (expectedEditFingerprint === undefined) return // 旧客户端未传版本
  if (expectedEditFingerprint !== editFingerprint(head, items)) {
    throw new AppError('采购单已更新，本次未保存。请保留输入并重新核对最新草稿。', 409, 'PURCHASE_EDIT_BASELINE_CONFLICT')
  }
}

module.exports = { editHeadColumns: headFields.join(', '), editFingerprint, assertEditBaseline }
