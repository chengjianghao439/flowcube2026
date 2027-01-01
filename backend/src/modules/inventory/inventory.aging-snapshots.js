'use strict'

const AppError = require('../../utils/AppError')
const { createSnapshotCache } = require('./inventory.snapshot-cache')

// 与桌面列表的有界取齐上限相同。公开分页仍最多 500 行。缓存中只保存可展示的前 5000 行。
const DISPLAY_LIMIT = 5000
const CHUNK_SIZE = 500
const restart = () => new AppError('存放明细已失效，请刷新后重新查询', 409, 'INVENTORY_AGING_SNAPSHOT_RESTART')
const tooLarge = () => new AppError('存放明细过多，请缩小查询范围', 413, 'INVENTORY_AGING_SNAPSHOT_TOO_LARGE')
const invalid = () => new AppError('存放明细不完整，请刷新后重新查询', 500, 'INVENTORY_AGING_SNAPSHOT_INVALID')

function bindingOf({ userId, device, scopeWarehouseIds, pageSize, keyword, warehouseId, staleDays }) {
  if (!Number.isSafeInteger(userId) || userId < 1) throw new AppError('请先登录后重试', 401)
  if (scopeWarehouseIds !== null && !Array.isArray(scopeWarehouseIds)) throw restart()
  const scope = scopeWarehouseIds === null ? null : [...new Set(scopeWarehouseIds.map(Number))].sort((a, b) => a - b)
  const pda = device ? [device.deviceId, device.sessionId, device.warehouseId] : null
  if ([...(scope ?? []), ...(pda ?? [])].some(id => !Number.isSafeInteger(id) || id <= 0)) throw restart()
  return JSON.stringify({ userId, pda, scope, pageSize, keyword, warehouseId, staleDays })
}

function checkResult({ list, pagination }, { warehouseId, scopeWarehouseIds }) {
  if (!Number.isSafeInteger(pagination?.total) || pagination.total < 0 ||
    !Array.isArray(list) || list.length !== Math.min(DISPLAY_LIMIT, pagination.total)) throw invalid()
  const scope = scopeWarehouseIds == null ? null : new Set(scopeWarehouseIds.map(Number))
  const seen = new Set()
  for (const row of list) {
    const wh = Number(row?.warehouseId), product = Number(row?.productId)
    if (!Number.isSafeInteger(wh) || wh < 1 || !Number.isSafeInteger(product) || product < 1) throw invalid()
    if ((scope && !scope.has(wh)) || (warehouseId != null && wh !== warehouseId) ||
      row.id !== `${product}-${wh}` || seen.has(row.id)) throw invalid()
    seen.add(row.id)
  }
}

function createAgingSnapshots(options = {}) {
  const cache = createSnapshotCache({ maxPerActor: 2, ...options }, { restart, tooLarge })
  const builders = new Map()
  const maxBuilders = options.maxBuilders ?? 3
  let building = 0

  // 每次续读重新比对会话、范围和筛选，只解析涉及的一个或两个分块。
  function resume({ page, pageSize, snapshotId }, binding) {
    const offset = (page - 1) * pageSize
    const { parts, rows, expiresAt } = cache.read(snapshotId)
    const { owner, metadata } = JSON.parse(parts[0].toString())
    if (owner !== binding || !Number.isSafeInteger(offset) || offset < 0 || offset >= rows) throw restart()
    const index = Math.floor(offset / CHUNK_SIZE) + 1
    const start = offset % CHUNK_SIZE
    const list = JSON.parse(parts[index].toString()).slice(start, start + pageSize)
    if (list.length < pageSize && parts[index + 1]) {
      list.push(...JSON.parse(parts[index + 1].toString()).slice(0, pageSize - list.length))
    }
    return { ...metadata, list, snapshotId, snapshotExpiresAt: expiresAt, pagination: { page, pageSize, total: metadata.pagination.total } }
  }

  async function getPage(query, load) {
    const { userId, page, pageSize, snapshotId } = query
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > CHUNK_SIZE) {
      throw new AppError('分页参数无效', 400)
    }
    const owner = bindingOf(query)
    if (snapshotId != null) return resume(query, owner)
    if (page !== 1) throw restart()
    if (building >= maxBuilders || (builders.get(userId) || 0) >= 2) {
      throw new AppError('正在加载存放明细，请稍后重试', 503, 'INVENTORY_AGING_SNAPSHOT_BUSY')
    }
    building++
    builders.set(userId, (builders.get(userId) || 0) + 1)
    try {
      const result = await load(DISPLAY_LIMIT)
      checkResult(result, query)
      const { list, ...metadata } = result
      const pagination = { page, pageSize, total: metadata.pagination.total }
      if (list.length <= pageSize) return { ...metadata, pagination, list }
      const parts = [Buffer.from(JSON.stringify({ owner, metadata }))]
      for (let i = 0; i < list.length; i += CHUNK_SIZE) {
        parts.push(Buffer.from(JSON.stringify(list.slice(i, i + CHUNK_SIZE))))
      }
      const saved = cache.save(parts, list.length, userId)
      return { ...metadata, list: list.slice(0, pageSize), pagination,
        snapshotId: saved.snapshotId, snapshotExpiresAt: saved.expiresAt }
    } finally {
      building--
      const remaining = builders.get(userId) - 1
      if (remaining) builders.set(userId, remaining)
      else builders.delete(userId)
    }
  }
  return { getPage }
}

module.exports = { createAgingSnapshots }
