/**
 * 上架推荐库位（定向上架：商品绑定货架/库位优先 → 同商品聚集 → 空库位，偏离二次确认留痕）
 *
 * 推荐优先级：
 *  1. 商品在本仓的绑定货架/库位（product_rack_bindings，主位优先）：
 *     - 绑定细化到具体启用库位 → 直接推荐该库位（bound_primary_location / bound_backup_location）
 *     - 绑定到整组启用货架 → 展开该货架下启用库位（同商品在库库位 → 空库位 → 其余库位）
 *  2. 若无有效绑定可用库位，退回同商品已有 ACTIVE 容器库位（same_product）
 *  3. 若仍无，退回该仓空库位（empty_location）
 *
 * PDA 扫到非推荐库位时前端二次确认后照常上架，并在 putaway 事件里记录偏离
 * （putaway.js 的 deviatedFromSuggestion）。
 */
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { successResponse } = require('../../utils/response')
const { CONTAINER_STATUS } = require('../../engine/containerEngine')
const { BINDING_TARGET_JOINS } = require('../racks/rack-binding-target')
const { withReadSnapshot } = require('../../utils/readSnapshot')
const { effectiveWarehouseScope } = require('../../utils/warehouseScope')
const { ensureInboundTaskExists, assertTaskCanPutaway, assertPutawayOwnership } = require('./inbound-tasks.status')

const SUGGEST_LIMIT = 5

async function loadBoundSuggestions(conn, productId, warehouseId) {
  const [bindings] = await conn.query(
    `SELECT b.id, b.rack_id, b.location_id, b.is_primary,
            r.code AS rack_code, r.name AS rack_name, r.status AS rack_status,
            l.code AS location_code, l.status AS location_status
       FROM product_rack_bindings b
       ${BINDING_TARGET_JOINS}
      WHERE b.warehouse_id = ? AND b.product_id = ? AND b.deleted_at IS NULL
        AND r.status = 1
      ORDER BY b.is_primary DESC, b.id ASC`,
    [warehouseId, productId],
  )
  if (!bindings.length) {
    return { suggestions: [], boundRacks: [], strategy: null }
  }

  const boundRacks = bindings.map(b => ({
    bindingId: Number(b.id),
    rackId: Number(b.rack_id),
    rackCode: b.rack_code,
    rackName: b.rack_name || '',
    locationId: b.location_id != null && Number(b.location_status) === 1 ? Number(b.location_id) : null,
    locationCode: b.location_id != null && Number(b.location_status) === 1 ? b.location_code : null,
    isPrimary: Number(b.is_primary) === 1,
  }))

  // 收集整架绑定（location_id IS NULL）需要展开的货架编码，一次性批量查库
  const wholeRackCodes = [...new Set(
    bindings
      .filter(b => b.location_id == null)
      .map(b => String(b.rack_code || '').trim())
      .filter(Boolean),
  )]

  const locationsByRackCode = new Map()
  if (wholeRackCodes.length) {
    const [rackLocs] = await conn.query(
      `SELECT l.id AS locationId, l.code AS locationCode, TRIM(l.rack) AS rackCode,
              COALESCE(SUM(CASE WHEN c.id IS NOT NULL AND c.product_id = ? THEN 1 ELSE 0 END), 0) AS sameProductCount,
              COALESCE(SUM(CASE WHEN c.id IS NOT NULL THEN 1 ELSE 0 END), 0) AS totalActiveCount
         FROM warehouse_locations l
         LEFT JOIN inventory_containers c
           ON c.location_id = l.id AND c.warehouse_id = l.warehouse_id
          AND c.status = ? AND c.deleted_at IS NULL
        WHERE l.warehouse_id = ? AND l.deleted_at IS NULL AND l.status = 1
          AND TRIM(l.rack) IN (?)
        GROUP BY l.id, l.code, TRIM(l.rack)
        ORDER BY sameProductCount DESC, (totalActiveCount = 0) DESC, l.code ASC`,
      [productId, CONTAINER_STATUS.ACTIVE, warehouseId, wholeRackCodes],
    )
    for (const row of rackLocs) {
      const key = String(row.rackCode || '').trim()
      const list = locationsByRackCode.get(key) || []
      list.push(row)
      locationsByRackCode.set(key, list)
    }
  }

  // 批量统计直接绑定库位的同商品容器数
  const directLocIds = [...new Set(
    bindings
      .filter(b => b.location_id != null && Number(b.location_status) === 1)
      .map(b => Number(b.location_id)),
  )]
  const directCountMap = new Map()
  if (directLocIds.length) {
    const [cntRows] = await conn.query(
      `SELECT location_id AS locationId, COUNT(id) AS cnt
         FROM inventory_containers
        WHERE warehouse_id = ? AND product_id = ? AND status = ? AND deleted_at IS NULL
          AND location_id IN (?)
        GROUP BY location_id`,
      [warehouseId, productId, CONTAINER_STATUS.ACTIVE, directLocIds],
    )
    for (const row of cntRows) {
      directCountMap.set(Number(row.locationId), Number(row.cnt))
    }
  }

  const seenLocationIds = new Set()
  const suggestions = []

  for (const b of bindings) {
    if (suggestions.length >= SUGGEST_LIMIT) break
    const isPrimary = Number(b.is_primary) === 1
    if (b.location_id != null) {
      if (Number(b.location_status) !== 1 || !b.location_code) continue
      const lid = Number(b.location_id)
      if (seenLocationIds.has(lid)) continue
      seenLocationIds.add(lid)
      suggestions.push({
        locationId: lid,
        locationCode: b.location_code,
        containerCount: directCountMap.get(lid) ?? 0,
        source: isPrimary ? 'bound_primary_location' : 'bound_backup_location',
        rackCode: b.rack_code,
        isPrimary,
      })
      continue
    }

    const candidates = locationsByRackCode.get(String(b.rack_code || '').trim()) || []
    for (const loc of candidates) {
      if (suggestions.length >= SUGGEST_LIMIT) break
      const lid = Number(loc.locationId)
      if (seenLocationIds.has(lid)) continue
      seenLocationIds.add(lid)
      suggestions.push({
        locationId: lid,
        locationCode: loc.locationCode,
        containerCount: Number(loc.sameProductCount || 0),
        source: isPrimary ? 'bound_primary_rack' : 'bound_backup_rack',
        rackCode: b.rack_code,
        isPrimary,
      })
    }
  }

  if (!suggestions.length) {
    return { suggestions: [], boundRacks, strategy: null }
  }
  const firstSource = suggestions[0].source
  const strategy = firstSource.endsWith('_location') ? 'bound_location' : 'bound_rack'
  return { suggestions, boundRacks, strategy }
}

async function getPutawaySuggestion(taskId, containerId, scopeWarehouseIds = null) {
  const cid = Number(containerId)
  if (!Number.isSafeInteger(cid) || cid <= 0) throw new AppError('库存条码无效', 400)
  return withReadSnapshot(pool, conn => readPutawaySuggestion(conn, taskId, cid, scopeWarehouseIds))
}

async function readPutawaySuggestion(conn, taskId, cid, scopeWarehouseIds) {
  const task = await ensureInboundTaskExists(conn, taskId, scopeWarehouseIds)

  const [[container]] = await conn.query(
    `SELECT id, inbound_task_id, product_id, warehouse_id, status, transfer_order_id
     FROM inventory_containers WHERE id=? AND deleted_at IS NULL`,
    [cid],
  )
  if (!container) throw new AppError('库存条码不存在', 404)
  assertPutawayOwnership(container, taskId, task.warehouse_id, scopeWarehouseIds)
  assertTaskCanPutaway(task)
  if (Number(container.status) !== CONTAINER_STATUS.PENDING_PUTAWAY) {
    throw new AppError('库存条码须为待上架状态', 400)
  }

  // 1) 优先命中商品在本仓的绑定货架/库位（零库存也能精准指路）
  const bound = await loadBoundSuggestions(conn, container.product_id, container.warehouse_id)
  if (bound.suggestions.length) {
    return {
      strategy: bound.strategy,
      suggestions: bound.suggestions,
      boundRacks: bound.boundRacks,
    }
  }

  // 2) 同商品已落位库位（按容器数降序）
  const [sameProductLocs] = await conn.query(
    `SELECT l.id AS locationId, l.code AS locationCode, COUNT(c.id) AS containerCount
     FROM inventory_containers c
     JOIN warehouse_locations l ON l.id = c.location_id AND l.warehouse_id = c.warehouse_id AND l.deleted_at IS NULL AND l.status = 1
     WHERE c.product_id=? AND c.warehouse_id=? AND c.status=? AND c.deleted_at IS NULL
       AND c.location_id IS NOT NULL
     GROUP BY l.id, l.code
     ORDER BY containerCount DESC, l.code ASC
     LIMIT ?`,
    [container.product_id, container.warehouse_id, CONTAINER_STATUS.ACTIVE, SUGGEST_LIMIT],
  )

  if (sameProductLocs.length) {
    return {
      strategy: 'same_product',
      suggestions: sameProductLocs.map(r => ({
        locationId: Number(r.locationId),
        locationCode: r.locationCode,
        containerCount: Number(r.containerCount),
        source: 'same_product',
        rackCode: null,
        isPrimary: false,
      })),
      boundRacks: bound.boundRacks,
    }
  }

  // 3) 空库位（该仓启用库位中当前无 ACTIVE 容器挂靠的）
  const [emptyLocs] = await conn.query(
    `SELECT l.id AS locationId, l.code AS locationCode
     FROM warehouse_locations l
     WHERE l.warehouse_id=? AND l.deleted_at IS NULL AND l.status = 1
       AND NOT EXISTS (
         SELECT 1 FROM inventory_containers c
         WHERE c.location_id = l.id AND c.warehouse_id = l.warehouse_id AND c.status=? AND c.deleted_at IS NULL
       )
     ORDER BY l.code ASC
     LIMIT ?`,
    [container.warehouse_id, CONTAINER_STATUS.ACTIVE, SUGGEST_LIMIT],
  )

  return {
    strategy: 'empty_location',
    suggestions: emptyLocs.map(r => ({
      locationId: Number(r.locationId),
      locationCode: r.locationCode,
      containerCount: 0,
      source: 'empty_location',
      rackCode: null,
      isPrimary: false,
    })),
    boundRacks: bound.boundRacks,
  }
}

const putawaySuggestionHandler = async (req, res, next) => {
  try {
    const scope = effectiveWarehouseScope(req.user?.warehouseIds ?? null, req.pda?.warehouseId ?? null)
    const data = await getPutawaySuggestion(+req.params.id, +req.query.containerId, scope)
    return successResponse(res, data, '查询成功')
  } catch (e) { next(e) }
}

module.exports = { getPutawaySuggestion, putawaySuggestionHandler }
