'use strict'

const AppError = require('../../utils/AppError')
const { queryId, queryText } = require('../../utils/warehouseMasterParams')

function includeLegacy(query) {
  const raw = queryText(query, 'includeLegacy', '历史条码选项')
  if (query.includeLegacy === undefined || raw === '0' || raw === 'false') return false
  if (raw === '1' || raw === 'true') return true
  throw new AppError('历史条码选项无效', 400, 'INVALID_FILTER')
}

function requiredProduct(query) {
  const productId = queryId(query, 'productId', '商品编号')
  if (!productId) throw new AppError('缺少 productId', 400, 'INVALID_ID')
  return productId
}

function containerFilters(query) {
  return {
    productId: requiredProduct(query),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    includeLegacy: includeLegacy(query),
  }
}

function traceFilters(query) {
  const sourceType = queryText(query, 'sourceType', '来源类型').trim()
  if (query.sourceType !== undefined && !sourceType) throw new AppError('来源类型无效', 400, 'INVALID_FILTER')
  return {
    containerId: queryId(query, 'containerId', '容器编号'),
    sourceType: sourceType || null,
    sourceRefId: queryId(query, 'sourceRefId', '来源编号'),
    includeLegacy: includeLegacy(query),
  }
}

function consistencyFilters(query) {
  return {
    productId: queryId(query, 'productId', '商品编号'),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    limit: queryId(query, 'limit', '返回条数') ?? 500,
  }
}

function stockListFilters(query) {
  const raw = queryText(query, 'productIds', '商品编号')
  let productIds = null
  if (query.productIds !== undefined) {
    const tokens = raw.split(',')
    if (tokens.length > 100 || !tokens.every(t => /^[1-9]\d*$/.test(t) && Number.isSafeInteger(Number(t)))) {
      throw new AppError('商品编号必须为 1 至 100 个正整数', 400, 'INVALID_ID')
    }
    productIds = [...new Set(tokens.map(Number))]
  }
  return {
    productIds,
    keyword: queryText(query, 'keyword', '关键词'),
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
  }
}

module.exports = { requiredProduct, containerFilters, traceFilters, consistencyFilters, stockListFilters }
