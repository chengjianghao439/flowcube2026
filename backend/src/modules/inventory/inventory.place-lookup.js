'use strict'

const { filterContainerInboundSources } = require('../inbound-tasks/inbound-purchase-visibility')
const { quantity, invalidTotals } = require('./inventory.lookup-quantities')
const { containerPage } = require('./inventory.lookup-params')

// 库位查询可识别历史兼容条码，按货架找货仍只列正式条码。两个查询共用现仓和余量条件。
function placeFilter({ warehouseId, locationId, rackCode }) {
  const byLocation = locationId != null
  return {
    tables: `FROM inventory_containers c
          JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
          LEFT JOIN product_items p ON p.id = c.product_id`,
    where: `WHERE c.warehouse_id = ? AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL
           AND ${byLocation ? 'c.location_id = ?' : 'TRIM(loc.rack) = ? AND (c.is_legacy = 0 OR c.is_legacy IS NULL)'}`,
    params: [warehouseId, byLocation ? locationId : rackCode],
  }
}

async function readSummary(db, filter) {
  // 单位来自商品基本单位，一个商品只属于一个分组。HEX 使 M 和 m 在不区分大小写的库里也分开。
  const [rows] = await db.query(
    `SELECT MIN(NULLIF(TRIM(p.unit), '')) AS unit, COUNT(*) AS container_count,
            COUNT(DISTINCT c.product_id) AS sku_count, SUM(c.remaining_qty) AS total_qty
       ${filter.tables}
       ${filter.where}
      GROUP BY HEX(NULLIF(TRIM(p.unit), ''))
      ORDER BY HEX(NULLIF(TRIM(p.unit), ''))`,
    filter.params,
  )
  let containerCount = 0, skuCount = 0
  const unitTotals = rows.map(r => {
    const containers = Number(r.container_count), skus = Number(r.sku_count)
    if (!Number.isSafeInteger(containers) || !Number.isSafeInteger(skus) || skus <= 0 || containers < skus) throw invalidTotals()
    containerCount += containers
    skuCount += skus
    return { unit: r.unit || null, containerCount: containers, skuCount: skus, totalQty: r.unit ? quantity(r.total_qty) : null }
  })
  const totalQty = unitTotals.length > 1 ? null : unitTotals.length ? unitTotals[0].totalQty : 0
  return { containerCount, skuCount, totalQty, unitTotals }
}

function formatContainer(r) {
  return {
    containerId: r.id, barcode: r.barcode, productId: r.product_id,
    productCode: r.product_code, productName: r.product_name, articleNumber: r.article_number || null,
    spec: r.spec || null, color: r.color || null,
    warehouseId: r.warehouse_id, warehouseName: r.warehouse_name || '',
    locationId: r.location_id, locationCode: r.location_code || null,
    remainingQty: quantity(r.remaining_qty), unit: r.unit || null,
    containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
    containerStatus: 'stored', individual: Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
    locked: !!Number(r.is_locked), lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
    lockedByTaskNo: r.locked_task_no || null, isLegacy: !!Number(r.is_legacy), remark: r.remark || null,
  }
}

async function placeStock(db, place, scopeWarehouseIds, options) {
  const { page, pageSize } = containerPage(options)
  const filter = placeFilter(place)
  const summary = await readSummary(db, filter)
  const total = summary.containerCount
  const offset = (page - 1) * pageSize
  const result = { summary, containerPage: { page, pageSize, total }, containers: [] }
  if (offset >= total) return result
  const [rows] = await db.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.initial_qty, NULLIF(TRIM(p.unit), '') AS unit, c.status, c.remark, c.is_legacy,
            c.inbound_task_id, c.source_type, c.source_ref_type, c.source_ref_id, c.source_ref_no,
            c.locked_by_task_id IS NOT NULL AS is_locked, lt.id AS locked_by_task_id, lt.task_no AS locked_task_no,
            p.code AS product_code, p.name AS product_name, p.article_number, p.spec, p.color,
            w.name AS warehouse_name, loc.code AS location_code
       ${filter.tables}
       LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id AND lt.warehouse_id = c.warehouse_id
       LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
       ${filter.where}
      ORDER BY loc.code ASC, c.container_type DESC, p.code ASC, c.id ASC
      LIMIT ? OFFSET ?`,
    [...filter.params, pageSize, offset],
  )
  if (rows.length !== Math.min(pageSize, total - offset)) throw invalidTotals()
  const visible = await filterContainerInboundSources(db, scopeWarehouseIds, rows)
  result.containers = visible.map(formatContainer)
  return result
}

module.exports = { placeStock }
