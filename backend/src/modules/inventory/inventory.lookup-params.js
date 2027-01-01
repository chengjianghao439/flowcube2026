'use strict'

const AppError = require('../../utils/AppError')
const { queryId, queryText } = require('../../utils/warehouseMasterParams')

const MAX_CONTAINERS = 200

function containerPage(query) {
  const page = queryId(query, 'page', '页码') ?? 1
  const pageSize = queryId(query, 'pageSize', '每页条码数') ?? MAX_CONTAINERS
  if (pageSize > MAX_CONTAINERS || !Number.isSafeInteger(page * pageSize)) {
    throw new AppError('库存条码明细分页超出范围', 400, 'INVALID_FILTER')
  }
  return { page, pageSize }
}

function productLookup(query) {
  const productId = queryId(query, 'productId', '商品编号')
  const warehouseId = queryId(query, 'warehouseId', '仓库编号')
  const keyword = queryText(query, 'keyword', '商品关键词').trim()
  if (!!productId === !!keyword) throw new AppError('请指定商品编号或关键词中的一项', 400, 'INVALID_FILTER')
  const paging = containerPage(query)
  if (!productId && paging.page !== 1) throw new AppError('请按商品编号翻页', 400, 'INVALID_FILTER')
  return { productId, warehouseId, keyword, ...paging }
}

function placeLookup(query) {
  const code = queryText(query, 'code', '条码或编码').trim()
  if (!code) throw new AppError('请输入条码或编码', 400, 'INVALID_FILTER')
  return { code, paging: containerPage(query) }
}

module.exports = { productLookup, placeLookup, containerPage, MAX_CONTAINERS }
