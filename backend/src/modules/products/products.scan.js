'use strict'

const AppError = require('../../utils/AppError')

// 系统商品标签印的是编码，P 开头的编码未必等于商品主键。
// 一行同时命中自身编码与条码仍只算一个商品，停用档案不能从歧义判断中消失。
async function findExactProductForScan(db, code) {
  const [matches] = await db.query(
    `SELECT id, code, name, barcode, unit, article_number, spec, color, is_active
       FROM product_items
      WHERE deleted_at IS NULL AND (barcode = ? OR code = ?)
      LIMIT 2`,
    [code, code],
  )
  if (matches.length > 1) {
    throw new AppError('该编码或条码对应多个商品，请核对商品档案后重试', 409, 'PRODUCT_BARCODE_AMBIGUOUS')
  }
  return matches[0] || null
}

async function findProductForScan(db, code, { allowBareId = false } = {}) {
  const exact = await findExactProductForScan(db, code)
  if (exact) return exact

  const legacy = /^(?:P|PRD)(\d+)$/i.exec(code) || (allowBareId && /^([1-9]\d*)$/.exec(code))
  if (!legacy || !Number.isSafeInteger(Number(legacy[1]))) return null
  const [[row]] = await db.query(
    `SELECT id, code, name, barcode, unit, article_number, spec, color, is_active
       FROM product_items WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    [Number(legacy[1])],
  )
  return row || null
}

module.exports = { findExactProductForScan, findProductForScan }
