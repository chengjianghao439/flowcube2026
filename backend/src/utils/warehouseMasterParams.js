'use strict'

const AppError = require('./AppError')
const { effectiveWarehouseScope } = require('./warehouseScope')

function masterScope(req) {
  return effectiveWarehouseScope(req.user?.warehouseIds, req.pda?.warehouseId)
}

// Express 的简单解析器把同名参数读成数组，把 field[] 和 field[0] 保留为另一个键。
// 仅缺省表示不筛选，不能让含糊的条件退化为无条件查询。
function singleValue(query, key, label) {
  if (Object.keys(query).some(name => name.startsWith(key + '['))) {
    throw new AppError(label + '只能指定一次', 400, 'INVALID_FILTER')
  }
  return query[key]
}

function positiveId(raw, label) {
  const id = typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw) : raw
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError(label + '无效', 400, 'INVALID_ID')
  return id
}

function queryId(query, key, label) {
  const value = singleValue(query, key, label)
  return value === undefined ? null : positiveId(value, label)
}

function queryText(query, key, label) {
  const value = singleValue(query, key, label)
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new AppError(label + '无效', 400, 'INVALID_FILTER')
  return value
}

function rackFilters(query) {
  return {
    warehouseId: queryId(query, 'warehouseId', '仓库编号'),
    keyword: queryText(query, 'keyword', '关键词'),
    zone: queryText(query, 'zone', '区域'),
  }
}

function locationFilters(query) {
  const status = queryText(query, 'status', '库位状态')
  if (status && !['1', '2'].includes(status)) throw new AppError('库位状态无效', 400, 'INVALID_FILTER')
  return { ...rackFilters(query), status, codeOrZone: queryText(query, 'codeOrZone', '库位编码或库区').trim() }
}

function locationListQuery(req) {
  const query = req.query
  const count = queryText(query, 'includeContainerCount', '在库条码统计')
  if (count && count !== '1' && count !== '0') throw new AppError('在库条码统计参数无效', 400, 'INVALID_FILTER')
  const { hasPermission } = require('../middleware/auth')
  const { PERMISSIONS } = require('../constants/permissions')
  return {
    ...locationFilters(query),
    scopeWarehouseIds: masterScope(req),
    includeContainerCount: count === '1' && hasPermission(req, PERMISSIONS.INVENTORY_VIEW),
  }
}

function locationBody(body) {
  return { ...body, warehouseId: positiveId(body?.warehouseId, '仓库编号') }
}

function rackBody(body, { create = false } = {}) {
  const data = { ...body }
  if (create || data.warehouseId !== undefined) data.warehouseId = positiveId(data.warehouseId, '仓库编号')
  if (data.areaId != null) data.areaId = positiveId(data.areaId, '区域编号')
  return data
}

module.exports = { masterScope, queryId, queryText, rackFilters, locationListQuery, locationBody, rackBody }
