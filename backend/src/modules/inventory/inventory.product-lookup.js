'use strict'

const AppError = require('../../utils/AppError')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { loadProductBindingsMap } = require('../racks/rack-bindings.service')
const { containerPage, MAX_CONTAINERS } = require('./inventory.lookup-params')

const PRODUCT_LIMIT = 20

async function matchingProducts(db, { productId, keyword }) {
  if (productId != null) {
    if (!Number.isSafeInteger(productId) || productId <= 0) throw new AppError('商品编号无效', 400)
    const [rows] = await db.query(`SELECT p.id, p.code, p.name, p.barcode, p.unit, p.article_number, p.spec, p.color FROM product_items p WHERE p.deleted_at IS NULL AND p.id=?`, [productId])
    return rows
  }
  const kw = String(keyword || '').trim()
  if (!kw) throw new AppError('请输入商品编码、名称、货号或扫描商品条码', 400)
  if (kw.length > 80) throw new AppError('搜索关键词过长', 400)
  const codeId = Number(/^(?:P|PRD)(\d+)$/i.exec(kw)?.[1])
  const id = Number.isSafeInteger(codeId) && codeId > 0 ? codeId : null
  const like = '%' + kw.replace(/[!%_]/g, '!$&') + '%'
  const [rows] = await db.query(
    `SELECT p.id, p.code, p.name, p.barcode, p.unit, p.article_number, p.spec, p.color FROM product_items p WHERE p.deleted_at IS NULL
        AND (p.id = ? OR p.code LIKE ? ESCAPE '!' OR p.name LIKE ? ESCAPE '!'
             OR p.article_number LIKE ? ESCAPE '!' OR p.barcode LIKE ? ESCAPE '!')
      ORDER BY (p.id = ?) DESC, (p.barcode = ?) DESC, (p.code = ?) DESC, (p.article_number = ?) DESC, p.code ASC, p.id ASC
      LIMIT ?`,
    [id, like, like, like, like, id, kw, kw, kw, PRODUCT_LIMIT + 1],
  )
  return rows
}

function containerFilter(warehouseId, scopeWarehouseIds) {
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  return {
    sql: `c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL
          AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
          ${warehouseId == null ? '' : 'AND c.warehouse_id = ?'}${scope.sql}`,
    params: [...(warehouseId == null ? [] : [warehouseId]), ...scope.params],
  }
}

function invalidTotals() {
  return new AppError('商品汇总与库存明细不符，请刷新后核对', 409, 'INVENTORY_LOOKUP_MISMATCH')
}

// MySQL 先按 DECIMAL 汇总。仅在 API 边界转成两位数量，不能把异常值当作无库存。
function quantity(raw) {
  const value = Number(raw)
  const scale = Math.round(value * 100)
  if (raw == null || !Number.isSafeInteger(scale) || value < 0 || scale / 100 !== value) throw invalidTotals()
  return value
}

async function readTotals(db, ids, filter) {
  const [rows] = await db.query(
    `SELECT c.product_id, COUNT(*) AS container_count, SUM(c.remaining_qty) AS total_qty,
            SUM(CASE WHEN c.locked_by_task_id IS NULL THEN c.remaining_qty ELSE 0 END) AS available_qty,
            SUM(CASE WHEN c.locked_by_task_id IS NOT NULL THEN c.remaining_qty ELSE 0 END) AS locked_qty
       FROM inventory_containers c JOIN inventory_warehouses w ON w.id = c.warehouse_id
      WHERE c.product_id IN (?) AND ${filter.sql} GROUP BY c.product_id`,
    [ids, ...filter.params],
  )
  return new Map(rows.map(row => {
    const count = Number(row.container_count)
    const totalQty = quantity(row.total_qty), availableQty = quantity(row.available_qty), lockedQty = quantity(row.locked_qty)
    if (!Number.isSafeInteger(count) || count <= 0 ||
        Math.round(totalQty * 100) !== Math.round(availableQty * 100) + Math.round(lockedQty * 100)) throw invalidTotals()
    return [Number(row.product_id), { count, totalQty, availableQty, lockedQty }]
  }))
}

// 每种商品各取得一页的编号。每次最多 20 段固定 SQL，值全部绑定，一次往返。
// 先限制编号范围再查箱码、锁定任务和仓库名称，某一商品的大量存货不会挤掉其他商品。
async function readDetails(db, filter, totals, page, pageSize) {
  const result = new Map()
  const offset = (page - 1) * pageSize
  const ids = [...totals.keys()].filter(id => totals.get(id).count > offset)
  if (!ids.length) return result
  const part = `SELECT c.id AS cid
        FROM inventory_containers c JOIN inventory_warehouses w ON w.id = c.warehouse_id
        LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
       WHERE c.product_id = ? AND ${filter.sql}
       ORDER BY c.warehouse_id, (loc.code IS NULL), loc.code, c.id
       LIMIT ? OFFSET ?`
  const pages = ids.length === 1 ? part : ids.map(() => `(${part})`).join(' UNION ALL ')
  const [rows] = await db.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, c.remaining_qty, c.initial_qty,
            c.locked_by_task_id IS NOT NULL AS is_locked, lt.id AS locked_by_task_id, lt.task_no AS locked_task_no,
            w.name AS warehouse_name, loc.code AS location_code
       FROM inventory_containers c JOIN inventory_warehouses w ON w.id = c.warehouse_id
       JOIN (${pages}) picked ON picked.cid = c.id
       LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
       LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id AND lt.warehouse_id = c.warehouse_id
      ORDER BY c.product_id, c.warehouse_id, (loc.code IS NULL), loc.code, c.id`,
    ids.flatMap(id => [id, ...filter.params, pageSize, offset]),
  )
  for (const r of rows) {
    const pid = Number(r.product_id)
    if (!totals.has(pid)) throw invalidTotals()
    if (!result.has(pid)) result.set(pid, [])
    result.get(pid).push({
      containerId: r.id, barcode: r.barcode, warehouseId: r.warehouse_id, warehouseName: r.warehouse_name,
      locationCode: r.location_code || null, remainingQty: quantity(r.remaining_qty),
      containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
      individual: Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
      locked: !!Number(r.is_locked), lockedByTaskId: r.locked_by_task_id == null ? null : Number(r.locked_by_task_id),
      lockedByTaskNo: r.locked_task_no || null,
    })
  }
  return result
}

function bindingSummary(b) {
  return {
    id: b.id, warehouseId: b.warehouseId, warehouseName: b.warehouseName,
    rackId: b.rackId, rackCode: b.rackCode, rackName: b.rackName, rackBarcode: b.rackBarcode,
    locationId: b.locationId, locationCode: b.locationCode, isPrimary: b.isPrimary,
  }
}

async function productGroups(db, params) {
  const { warehouseId = null, scopeWarehouseIds = null } = params
  assertInScope(scopeWarehouseIds, warehouseId, '库存')
  const paging = containerPage(params)
  const matches = await matchingProducts(db, params)
  if (!matches.length) return []
  const products = matches.slice(0, PRODUCT_LIMIT)
  const ids = products.map(p => Number(p.id))
  const page = paging.page
  const pageSize = Math.min(paging.pageSize, Math.floor(MAX_CONTAINERS / ids.length))
  const filter = containerFilter(warehouseId, scopeWarehouseIds)
  const totals = await readTotals(db, ids, filter)
  const details = await readDetails(db, filter, totals, page, pageSize)
  const bindings = await loadProductBindingsMap(db, ids, scopeWarehouseIds, warehouseId)
  return products.map(p => {
    const productId = Number(p.id)
    const summary = totals.get(productId)
    const total = summary?.count ?? 0
    const containers = details.get(productId) || []
    if (containers.length !== Math.max(0, Math.min(pageSize, total - (page - 1) * pageSize))) throw invalidTotals()
    return {
      productId, productCode: p.code, productName: p.name, productBarcode: p.barcode || null,
      unit: p.unit || null, articleNumber: p.article_number || null, spec: p.spec || null, color: p.color || null,
      totalQty: summary?.totalQty ?? 0, availableQty: summary?.availableQty ?? 0, lockedQty: summary?.lockedQty ?? 0,
      hasMoreProducts: matches.length > PRODUCT_LIMIT,
      bindings: (bindings.get(productId) || []).map(bindingSummary),
      containerPage: { page, pageSize, total }, containers,
    }
  })
}

module.exports = { productGroups }
