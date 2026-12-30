const { beginManualStockRequest } = require('./manual-stock-request')
const { pool } = require('../../config/db')
const { scopeFilter, assertInScope, transferScopeFilter } = require('../../utils/warehouseScope')
const { filterInboundPurchaseRows, filterContainerInboundSources } = require('../inbound-tasks/inbound-purchase-visibility')
const AppError = require('../../utils/AppError')
const { MOVE_TYPE, MOVE_TYPE_LABEL, writeInventoryLog } = require('../../engine/inventoryEngine')
const { adjustContainerStock, SOURCE_TYPE } = require('../../engine/containerEngine')
const { getInventoryDisplayProjectionSql, displayAvailableQty } = require('./inventoryProjection')
const { normalizePagination } = require('../../utils/pagination')
const { getExpectedStock } = require('../../utils/expectedStock')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { assertQtyPrecisionWith } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）

// 写入始终使用库存引擎的当前读。此处仅用于需要多次读取的展示或校验。
function inventorySnapshot(read) {
  return require('../../utils/readSnapshot').withReadSnapshot(pool, read)
}

// ─── 库存查询 ─────────────────────────────────────────────────────────────────

/**
 * 展示型库存列表：
 * - quantity 基于容器事实层汇总
 * - reserved 读取 inventory_stock 的 projection 字段
 * - 不应用于关键业务判定
 */
async function getStockSnapshotForDisplay({ page=1, pageSize=20, keyword='', warehouseId=null, productIds=null, scopeWarehouseIds=null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const dimension = (productIds ? ' AND product_id IN (?)' : '')
    + (warehouseId ? ' AND warehouse_id = ?' : '') + scope.sql
  const params = [...(productIds ? [productIds] : []), ...(warehouseId ? [warehouseId] : []), ...scope.params]
  const filters = [...params, ...params, like, like]

  // 两个来源先分别收紧仓库与商品范围，容器只扫描一次。quantity 只来自 ACTIVE 实物，
  // 预占和库存行 ID 只来自缓存，缺任一来源时仍保留另一侧有量的维度。
  const from = `FROM (
       SELECT product_id, warehouse_id, MAX(stock_id) AS stock_id,
              SUM(active_qty) AS quantity, SUM(held_qty) AS reserved
       FROM (
         SELECT product_id, warehouse_id, id AS stock_id, 0 AS active_qty, reserved AS held_qty
         FROM inventory_stock WHERE 1=1${dimension}
         UNION ALL
         SELECT product_id, warehouse_id, NULL, remaining_qty, 0
         FROM inventory_containers
         WHERE status = 1 AND deleted_at IS NULL${dimension}
       ) facts
       GROUP BY product_id, warehouse_id
       HAVING SUM(active_qty) > 0 OR SUM(held_qty) > 0
     ) dims
     JOIN product_items p ON dims.product_id = p.id AND p.deleted_at IS NULL
     JOIN inventory_warehouses w ON dims.warehouse_id = w.id AND w.deleted_at IS NULL
     WHERE (p.code LIKE ? OR p.name LIKE ?)`

  async function readPage(conn) {
    const [rows] = await conn.query(
      `SELECT COALESCE(dims.stock_id, -((dims.product_id * 1000000) + dims.warehouse_id)) AS id,
              dims.quantity, dims.reserved, COUNT(*) OVER() AS total,
              p.id AS product_id, p.code AS product_code, p.name AS product_name, p.unit,
              p.article_number, p.spec, p.color,
              w.id AS warehouse_id, w.name AS warehouse_name
       ${from}
       ORDER BY p.name ASC, p.id ASC, w.id ASC LIMIT ? OFFSET ?`,
      [...filters, ps, offset],
    )
    if (rows.length || !offset) return { rows, total: Number(rows[0]?.total ?? 0) }
    // 末页之外没有窗口行携带总数，仅此时在同一个快照内补查。
    const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total ${from}`, filters)
    return { rows, total: Number(total) }
  }
  const { rows, total } = offset ? await inventorySnapshot(readPage) : await readPage(pool)

  return {
    list: rows.map(r => {
      const onHand   = Number(r.quantity)
      const reserved = Number(r.reserved)
      return {
        id: r.id,
        quantity:  onHand,
        reserved,
        available: displayAvailableQty(onHand, reserved),
        productId: r.product_id, productCode: r.product_code, productName: r.product_name, unit: r.unit,
        articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null,
        warehouseId: r.warehouse_id, warehouseName: r.warehouse_name,
      }
    }),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

async function getStock(params) {
  return getStockSnapshotForDisplay(params)
}

/**
 * 指定产品在所有启用仓库的可用库存（含库存量为 0 的仓库，CROSS JOIN 保证组合齐全）。
 * 用于「占用库存」分仓选择弹窗——按产品展示各仓可用量供用户挑选，非关键业务判定。
 */
async function getAvailabilityByProducts({ productIds, scopeWarehouseIds = null, includeExpected = false }, snapshot = null) {
  if (!productIds?.length) return []
  const read = conn => readAvailability(conn, productIds, scopeWarehouseIds, includeExpected)
  if (snapshot) return read(snapshot)
  return includeExpected ? inventorySnapshot(read) : read(pool)
}

async function readAvailability(conn, productIds, scopeWarehouseIds, includeExpected) {
  const scope = scopeFilter(scopeWarehouseIds, 'w.id')
  const containerScope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const [rows] = await conn.query(
    `SELECT p.id AS product_id, w.id AS warehouse_id, w.name AS warehouse_name,
            COALESCE(c.quantity, 0) AS quantity, COALESCE(s.reserved, 0) AS reserved,
            COALESCE(c.pickable_quantity, 0) AS pickable_quantity
     FROM product_items p
     CROSS JOIN inventory_warehouses w
     LEFT JOIN (
       SELECT product_id, warehouse_id, SUM(remaining_qty) AS quantity,
              SUM(CASE WHEN remaining_qty > 0 AND locked_by_task_id IS NULL THEN remaining_qty ELSE 0 END) AS pickable_quantity
       FROM inventory_containers
       WHERE status = 1 AND deleted_at IS NULL AND product_id IN (?) ${containerScope.sql}
       GROUP BY product_id, warehouse_id
     ) c ON c.product_id = p.id AND c.warehouse_id = w.id
     LEFT JOIN inventory_stock s ON s.product_id = p.id AND s.warehouse_id = w.id
     WHERE p.id IN (?) AND w.deleted_at IS NULL AND w.is_active = 1 ${scope.sql}`,
    [productIds, ...containerScope.params, productIds, ...scope.params],
  )

  // 销售占库预览：把「已提交采购单预计到货量」算进可用（ATP）。默认 false ⇒ 其它场景不引入。
  let expByPair = new Map()
  let boundByPair = new Map()
  const earliestExpectedByPair = new Map()
  if (includeExpected && rows.length) {
    const { beijingTodayYmd } = require('../../utils/backendTime')
    const pairs = rows.map(r => ({ productId: r.product_id, warehouseId: r.warehouse_id }))
    const exp = await getExpectedStock(conn, pairs)
    expByPair = exp.byPair
    boundByPair = exp.boundByPair
    for (const item of exp.items) {
      if (!(Number(item.burnable) > 0) || !item.expected_date) continue
      const key = `${Number(item.product_id)}:${Number(item.warehouse_id)}`
      const ymd = item.expected_date instanceof Date
        ? beijingTodayYmd(item.expected_date)
        : String(item.expected_date).slice(0, 10)
      if (/^\d{4}-\d{2}-\d{2}$/.test(ymd) && (!earliestExpectedByPair.has(key) || ymd < earliestExpectedByPair.get(key))) {
        earliestExpectedByPair.set(key, ymd)
      }
    }
  }

  const { roundQty } = require('../../utils/unitConversion')
  return rows.map(r => {
    const key = `${Number(r.product_id)}:${Number(r.warehouse_id)}`
    const quantity = Number(r.quantity)
    const reserved = Number(r.reserved)
    const expected = includeExpected ? (expByPair.get(key) ?? 0) : 0
    const boundExpected = includeExpected ? (boundByPair.get(key) ?? 0) : 0
    const physicalReserved = Math.max(0, roundQty(reserved - boundExpected))
    const physicalAvailable = Math.max(0, roundQty(quantity - physicalReserved))
    const expectedAvailable = includeExpected ? Math.max(0, roundQty(expected - boundExpected)) : 0
    return {
      productId: r.product_id,
      warehouseId: r.warehouse_id,
      warehouseName: r.warehouse_name,
      quantity,
      pickableQuantity: Number(r.pickable_quantity),
      reserved,
      expected,
      boundExpected,
      physicalAvailable,
      expectedAvailable,
      earliestExpectedDate: earliestExpectedByPair.get(key) ?? null,
      available: Math.max(0, roundQty(quantity + expected - reserved)),
    }
  })
}

// ─── 流水记录 ─────────────────────────────────────────────────────────────────

async function getLogs({ page=1, pageSize=20, type=null, productId=null, warehouseId=null, startDate=null, endDate=null, scopeWarehouseIds=null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conditions = ['1=1']
  const params = []
  if (type) { conditions.push('l.type=?'); params.push(type) }
  if (productId) { conditions.push('l.product_id=?'); params.push(productId) }
  if (warehouseId) { conditions.push('l.warehouse_id=?'); params.push(warehouseId) }
  // 日期用半开区间，与 /export/inventory-logs 同一口径（流水按天累积，列表默认带窗口以免取齐全表）
  if (startDate) { conditions.push('l.created_at >= ?'); params.push(`${String(startDate).slice(0, 10)} 00:00:00`) }
  if (endDate) { conditions.push('l.created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(String(endDate).slice(0, 10)) }
  const scope = scopeFilter(scopeWarehouseIds, 'l.warehouse_id')
  const where = conditions.join(' AND ') + scope.sql

  const [rows] = await pool.query(
    `SELECT l.*, p.code AS product_code, p.name AS product_name, p.unit,
            p.article_number, p.spec, p.color,
            w.name AS warehouse_name, s.name AS supplier_name
     FROM inventory_logs l
     JOIN product_items p ON l.product_id=p.id
     JOIN inventory_warehouses w ON l.warehouse_id=w.id
     LEFT JOIN supply_suppliers s ON l.supplier_id=s.id
     WHERE ${where} ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`,
    [...params, ...scope.params, ps, offset],
  )

  const [[{total}]] = await pool.query(
    `SELECT COUNT(*) AS total FROM inventory_logs l WHERE ${where}`, [...params, ...scope.params],
  )

  const TYPE_NAMES = { 1:'入库', 2:'出库', 3:'调整' }
  return {
    list: rows.map(r => ({
      id: r.id, type: r.type, typeName: TYPE_NAMES[r.type],
      productId: r.product_id, productCode: r.product_code, productName: r.product_name, unit: r.unit,
      articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null,
      warehouseId: r.warehouse_id, warehouseName: r.warehouse_name,
      supplierId: r.supplier_id, supplierName: r.supplier_name,
      quantity: Number(r.quantity), beforeQty: Number(r.before_qty), afterQty: Number(r.after_qty),
      unitPrice: r.unit_price ? Number(r.unit_price) : null,
      remark: r.remark, operatorId: r.operator_id, operatorName: r.operator_name,
      containerId: r.container_id ?? null,
      logSourceType: r.log_source_type ?? null,
      logSourceRefId: r.log_source_ref_id != null ? Number(r.log_source_ref_id) : null,
      createdAt: r.created_at,
    })),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

// ─── 入库 / 出库 / 调整 ───────────────────────────────────────────────────────
//
// type=1 手动入库  → 已关闭（须走入库任务 → 收货容器 → 上架）
// type=2 手动出库  → adjustContainerStock(-qty)，来源 manual + 操作人 ID
// type=3 库存调整  → 已关闭（须走盘点单，容器来源 stockcheck）
//
// 所有路径均通过 containerEngine 完成，inventory_stock 仅作缓存写入

async function changeStock({ type, productId, warehouseId, supplierId, quantity, unitPrice, remark, operator, requestKey = null, scopeWarehouseIds = null }) {
  if (type !== 2) throw new AppError(type === 1 ? '手动入库已关闭：请通过入库任务收货上架' : '库存调整已关闭：请通过盘点单处理', 403)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    assertInScope(scopeWarehouseIds, warehouseId, '出库仓库')
    const requestState = await beginManualStockRequest(conn, {
      requestKey, userId: operator?.userId ?? null,
      productId: Number(productId), warehouseId: Number(warehouseId), quantity: Number(quantity),
      supplierId: supplierId || null, unitPrice: unitPrice || null, remark: remark || null,
    })
    if (requestState.replay) {
      await conn.rollback()
      return requestState.responseData ?? null
    }

    const [[product]] = await conn.query(
      'SELECT id, name, unit, allow_decimal_qty FROM product_items WHERE id=? AND deleted_at IS NULL FOR SHARE', [productId],
    )
    if (!product) throw new AppError('商品不存在', 404)
    // 「只能整数」的商品不得按小数手工调整库存（迁移 254）
    assertQtyPrecisionWith(
      { name: product.name, allowDecimal: product.allow_decimal_qty == null ? true : Number(product.allow_decimal_qty) === 1 },
      quantity,
      '调整数量',
    )

    const [[warehouse]] = await conn.query(
      'SELECT id FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL AND is_active=1', [warehouseId],
    )
    if (!warehouse) throw new AppError('仓库不存在或已停用', 404)

    // 手动出库：FIFO 扣减容器（不足则抛出）
    const moveType = MOVE_TYPE.MANUAL_OUT
    const { before, after, primaryDeductContainerId, deducted } = await adjustContainerStock(conn, {
      productId, productName: product.name, warehouseId,
      qty: -quantity, unit: product.unit,
      sourceType: SOURCE_TYPE.MANUAL,
      sourceRefId: operator.userId,
      sourceRefType: 'manual',
      sourceRefNo: `OP${operator.userId}`,
      remark: remark || '手动出库',
    })
    if (Array.isArray(deducted) && deducted.some((d) => Number(d.remainingAfter) > 0)) {
      const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
      await enqueueQtyChangedContainerLabels({
        conn,
        warehouseId,
        createdBy: operator?.userId ?? null,
        containers: deducted
          .filter((d) => Number(d.remainingAfter) > 0)
          .map((d) => ({
            containerId: d.containerId,
            barcode: d.barcode,
            containerType: d.containerType,
            qty: d.remainingAfter,
            productName: product.name,
            requestPurpose: 'reprint',
            jobUniqueKey: `manual_out_${requestState?.id || Date.now()}_${d.containerId}_${d.remainingAfter}`,
          })),
      })
    }

    // 写库存变动日志
    await writeInventoryLog(conn, {
      moveType,
      type: 2,
      productId,
      warehouseId,
      supplierId: supplierId || null,
      quantity,
      beforeQty: before,
      afterQty: after,
      unitPrice: unitPrice || null,
      refType: 'manual',
      refId: operator.userId,
      refNo: `OP${operator.userId}`,
      containerId: primaryDeductContainerId,
      sourceType: SOURCE_TYPE.MANUAL,
      sourceRefId: operator.userId,
      remark: remark || null,
      operatorId: operator.userId,
      operatorName: operator.realName,
    })

    await completeOperationRequest(conn, requestState, {
      data: { beforeQty: before, afterQty: after },
      message: '出库成功',
      resourceType: 'inventory',
      resourceId: productId,
    })
    await conn.commit()
    try {
      require('../fulfillment/fulfillment.refresh').notifyFulfillment('stock', `${Number(productId)}:${Number(warehouseId)}`)
    } catch { /* 履约刷新不阻断已提交库存变动 */ }
    return { beforeQty: before, afterQty: after }
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }
}

// ─── 库存总览（含分类路径、汇总统计、分页） ───────────────────────────────────

async function getOverview({ page=1, pageSize=20, keyword='', warehouseId=null, categoryId=null, scopeWarehouseIds=null }) {
  const pagination = normalizePagination({ page, pageSize })
  return inventorySnapshot(conn => readOverview(conn, pagination, { keyword, warehouseId, categoryId, scopeWarehouseIds }))
}

async function readOverview(conn, { page: currentPage, pageSize: ps, offset }, { keyword, warehouseId, categoryId, scopeWarehouseIds }) {
  const { roundQty } = require('../../utils/unitConversion')
  const { getTransferInByPairs } = require('../../utils/supplyDemandProjection')
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  // 1. 加载所有分类，用于路径重建和后代展开
  const [catRows] = await conn.query(
    'SELECT id, name, parent_id, path FROM product_categories',
  )
  const catMap = Object.fromEntries(catRows.map(c => [c.id, c]))

  function buildCatPath(catId) {
    if (!catId || !catMap[catId]) return ''
    const parts = []
    let cur = catMap[catId]
    const visited = new Set()
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id)
      parts.unshift(cur.name)
      cur = cur.parent_id ? catMap[cur.parent_id] : null
    }
    return parts.join(' > ')
  }

  // 2. 展开 categoryId → 包含所有后代
  let catIds = null
  if (categoryId) {
    const ids = [categoryId]
    catRows.forEach(c => {
      if (c.path) {
        const ancestors = c.path.split('/').filter(Boolean).map(Number)
        if (ancestors.includes(Number(categoryId))) ids.push(c.id)
      }
    })
    catIds = [...new Set(ids)]
  }

  // 3. 构建 WHERE 条件
  const conditions = ['p.deleted_at IS NULL']
  const baseParams = []
  if (keyword) {
    conditions.push('(p.code LIKE ? OR p.name LIKE ?)')
    baseParams.push(`%${keyword}%`, `%${keyword}%`)
  }
  if (warehouseId) {
    conditions.push('ip.warehouse_id = ?')
    baseParams.push(warehouseId)
  }
  if (catIds) {
    conditions.push(`p.category_id IN (${catIds.map(() => '?').join(',')})`)
    baseParams.push(...catIds)
  }
  const scope = scopeFilter(scopeWarehouseIds, 'ip.warehouse_id')
  const where = conditions.join(' AND ') + scope.sql
  baseParams.push(...scope.params)

  // 4. 汇总统计（基于当前筛选条件，含仓库过滤）
  const [[statsRow]] = await conn.query(
    `SELECT
       COUNT(*) AS total,
       COUNT(DISTINCT ip.product_id)     AS total_skus,
       COALESCE(SUM(ip.quantity), 0)     AS total_on_hand,
       COALESCE(SUM(ip.reserved), 0)     AS total_reserved
     FROM ${inventoryDisplayProjectionSql} ip
     JOIN product_items p ON ip.product_id = p.id
     JOIN inventory_warehouses w ON ip.warehouse_id = w.id AND w.deleted_at IS NULL
     WHERE ${where}`,
    baseParams,
  )

  // 分单位统计来自同一条只读 SQL，不能由多批明细拼成一个假定同步的全局数量。
  // CAST AS BINARY 保留单位的精确身份，不按数据库默认不区分大小写的排序规则合并别名。
  // 首批携带全局统计，续批由现有 collectAllRecords 保留首批字段，避免重复聚合。
  const unitRows = currentPage === 1 ? (await conn.query(
    `SELECT MIN(p.unit) AS quantity_unit, COUNT(*) AS matched_rows,
       COALESCE(SUM(ip.quantity), 0) AS total_on_hand,
       COALESCE(SUM(ip.reserved), 0) AS total_reserved
     FROM ${inventoryDisplayProjectionSql} ip
     JOIN product_items p ON ip.product_id = p.id
     JOIN inventory_warehouses w ON ip.warehouse_id = w.id AND w.deleted_at IS NULL
     WHERE ${where}
     GROUP BY CAST(p.unit AS BINARY)`,
    baseParams,
  ))[0] : null

  // 5. 分页列表
  const [rows] = await conn.query(
    `SELECT
       -((ip.product_id * 1000000) + ip.warehouse_id) AS id,
       ip.quantity, ip.reserved,
       ip.updated_at,
       p.id AS product_id, p.code AS product_code, p.name AS product_name,
       p.unit, p.category_id, p.article_number, p.spec, p.color,
       w.id AS warehouse_id, w.name AS warehouse_name
     FROM ${inventoryDisplayProjectionSql} ip
     JOIN product_items p ON ip.product_id = p.id
     JOIN inventory_warehouses w ON ip.warehouse_id = w.id AND w.deleted_at IS NULL
     WHERE ${where}
     ORDER BY p.name ASC, w.name ASC, p.id ASC, w.id ASC LIMIT ? OFFSET ?`,
    [...baseParams, ps, offset],
  )

  // 只读取当前页需要的供给，和在库、预占共用一个时点。
  const pairs = rows.map(r => ({ productId: Number(r.product_id), warehouseId: Number(r.warehouse_id) }))
  const expected = pairs.length ? await getExpectedStock(conn, pairs, { includePendingApproval: true }) : null
  const transferInByPair = pairs.length ? await getTransferInByPairs(conn, pairs) : null
  const total = Number(statsRow.total)
  const totalOnHand   = Number(statsRow.total_on_hand)
  const totalReserved = Number(statsRow.total_reserved)

  return {
    stats: {
      totalSkus:      Number(statsRow.total_skus),
      totalOnHand,
      totalReserved,
      totalAvailable: displayAvailableQty(totalOnHand, totalReserved),
      ...(unitRows ? { quantitiesByUnit: {
        complete: true,
        matchedRows: unitRows.reduce((sum, row) => sum + Number(row.matched_rows), 0),
        groups: unitRows.map(row => ({
          unit: Buffer.isBuffer(row.quantity_unit) ? row.quantity_unit.toString('utf8')
            : typeof row.quantity_unit === 'string' ? row.quantity_unit : null,
          onHand: Number(row.total_on_hand), reserved: Number(row.total_reserved),
        })),
      } } : {}),
    },
    list: rows.map(r => {
      const onHand   = Number(r.quantity)
      const reserved = Number(r.reserved)
      const dimKey = `${Number(r.product_id)}:${Number(r.warehouse_id)}`
      const poInTransit = Number(expected.byPair.get(dimKey) || 0)
      const transferInTransit = Number(transferInByPair.get(dimKey) || 0)
      return {
        id:           r.id,
        productId:    r.product_id,
        productCode:  r.product_code,
        productName:  r.product_name,
        unit:         r.unit,
        inTransitQty: roundQty(poInTransit + transferInTransit),
        poInTransitQty: poInTransit,
        transferInTransitQty: transferInTransit,
        articleNumber: r.article_number || null,
        spec:         r.spec || null,
        color:        r.color || null,
        categoryId:   r.category_id || null,
        categoryPath: buildCatPath(r.category_id),
        warehouseId:  r.warehouse_id,
        warehouseName: r.warehouse_name,
        onHand,
        reserved,
        available:    displayAvailableQty(onHand, reserved),
        updatedAt:    r.updated_at,
      }
    }),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

// ─── 容器列表（只读，仅返回 ACTIVE 容器）────────────────────────────────────

async function getContainers({ productId, warehouseId, includeLegacy = false, scopeWarehouseIds = null }) {
  if (warehouseId) assertInScope(scopeWarehouseIds, warehouseId, '库存容器')
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const conditions = [
    'c.product_id = ?',
    'c.status = 1',            // ACTIVE only
    'c.deleted_at IS NULL',
  ]
  const params = [productId]

  if (!includeLegacy) {
    conditions.push('(c.is_legacy = 0 OR c.is_legacy IS NULL)')
  }

  if (warehouseId) {
    conditions.push('c.warehouse_id = ?')
    params.push(warehouseId)
  }

  const [rows] = await pool.query(
    `SELECT
       c.id, c.barcode,
       c.container_type, c.initial_qty, c.remaining_qty,
       c.source_type, c.source_ref_id,
       c.source_ref_type, c.source_ref_no, c.inbound_task_id,
       c.is_legacy,
       c.unit, c.remark,
       c.created_at,
       w.name AS warehouse_name,
       loc.code AS location_code
     FROM inventory_containers c
     JOIN inventory_warehouses w ON c.warehouse_id = w.id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     WHERE ${conditions.join(' AND ')}${scope.sql}
     ORDER BY c.created_at ASC, c.id ASC`,
    [...params, ...scope.params],
  )

  const visible = await filterContainerInboundSources(pool, scopeWarehouseIds, rows)
  return visible.map(r => ({
    id:           r.id,
    barcode:      r.barcode,
    initialQty:   Number(r.initial_qty),
    remainingQty: Number(r.remaining_qty),
    // 一件一码的个体容器（设计文档 13 §2.1）：库存容器且入库数量就是 1，条码即这件货的唯一身份
    individual:   Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
    sourceType:   r.source_type || null,
    sourceRefId:  r.source_ref_id != null ? Number(r.source_ref_id) : null,
    sourceRefType: r.source_ref_type || null,
    sourceRefNo:  r.source_ref_no  || null,
    isLegacy:     !!Number(r.is_legacy),
    unit:         r.unit           || null,
    remark:       r.remark         || null,
    warehouseName: r.warehouse_name,
    locationCode: r.location_code  || null,
    createdAt:    r.created_at,
  }))
}

/**
 * 单容器流水（只读）：容器从建到今的全部库存动作，按时间倒序。
 * 库存条码（I…）与散件盒（B…）通用——个体容器的追溯能力（原序列号追溯页，设计文档 13）
 * 就由这条时间线承接。
 */
async function getContainerLogs(containerId, scopeWarehouseIds = null) {
  const cid = Number(containerId)
  if (!Number.isFinite(cid) || cid <= 0) throw new AppError('库存条码无效', 400)
  // 容器调仓后仍按每笔原流水仓授权，不用当前容器仓冒充历史范围。
  const scope = scopeFilter(scopeWarehouseIds, 'il.warehouse_id')
  const [rows] = await pool.query(
    `SELECT il.quantity, il.move_type, il.type, il.created_at, il.remark,
            il.operator_name, il.ref_type, il.ref_no, pi.name AS product_name,
            il.log_source_type, il.log_source_ref_id
     FROM inventory_logs il
     LEFT JOIN product_items pi ON pi.id = il.product_id
     WHERE il.container_id = ?${scope.sql}
     ORDER BY il.created_at DESC, il.id DESC LIMIT 200`,
    [cid, ...scope.params],
  )
  return rows.map(r => ({
    qty: Number(r.quantity),
    type: Number(r.type),
    moveType: r.move_type != null ? Number(r.move_type) : null,
    moveTypeName: (r.move_type != null && MOVE_TYPE_LABEL[r.move_type]) || null,
    remark: r.remark,
    refType: r.ref_type || null,
    refNo: r.ref_no || null,
    operatorName: r.operator_name || null,
    productName: r.product_name,
    createdAt: r.created_at,
    // 来源贡献（批 A）：这条流水挂在哪个容器视角（container_id）以及它来自哪个容器。
    // **只有真实「容器转移」来源**（SOURCE_TYPE.CONTAINER_SPLIT = 'container_split'，
    // 见 engine/containerEngine.js）才把 log_source_ref_id 当来源容器 ID——其它来源
    // （如采购入库任务）的 log_source_ref_id 是单据 ID，不能冒充容器 ID。
    sourceContainerId: r.log_source_type === 'container_split' && r.log_source_ref_id != null
      ? Number(r.log_source_ref_id)
      : null,
    logSourceType: r.log_source_type || null,
  }))
}

// 旧入口用 IMP{文件ID}，期初用 INIT-{文件ID}-{仓ID}。仅拒绝已知格式的明确矛盾，
// 保留旧导入有文件 ID 但无号或自定义旧号的记录。
function isImportFile(row) {
  if (row.sourceRefType !== 'import' || /^INIT-[1-9]\d*-[1-9]\d*$/.test(row.sourceRefNo)) return false
  const match = /^IMP([1-9]\d*)$/.exec(row.sourceRefNo)
  return !match || match[1] === String(row.sourceRefId)
}

// 期初与旧导入的 ID 来自不同表。期初还须逐箱核对建标记录，不能复用同批其他箱的证明。
function traceDocumentKey(row) {
  if (row.sourceType === 'import' && !isImportFile(row)) return `import:box:${row.containerId}`
  return `${row.sourceType || 'unknown'}:${row.sourceRefId ?? 'null'}`
}

async function resolveStockInitDocuments(boxes, productId, scopeWarehouseIds, result) {
  const scope = scopeFilter(scopeWarehouseIds, 'b.warehouse_id')
  const batchIds = [...new Set(Array.from(boxes.values(), r => Number(r.sourceRefId)))]
  const [rows] = await pool.query(
    `SELECT b.id, b.batch_no, s.container_id, s.barcode
       FROM stock_init_batches b
       JOIN stock_init_items i ON i.batch_id = b.id AND i.product_id = ?
       JOIN stock_init_scans s ON s.batch_id = b.id AND s.item_id = i.id
      WHERE b.id IN (?) AND b.status = 3 AND b.deleted_at IS NULL
        AND s.container_id IN (?) AND s.entry_type = 'new_container' AND s.label_confirmed_at IS NOT NULL${scope.sql}`,
    [productId, batchIds, [...boxes.keys()], ...scope.params],
  )
  for (const r of rows) {
    const box = boxes.get(Number(r.container_id))
    if (!box || Number(box.sourceRefId) !== Number(r.id) || box.sourceRefNo !== r.batch_no || box.barcode !== r.barcode) continue
    result.set(traceDocumentKey(box), { kind: 'stock_init', id: r.id, no: r.batch_no })
  }
}

/**
 * 批量解析容器来源文档（避免 N+1 查询）
 */
async function resolveSourceDocumentsBatch(items, productId, scopeWarehouseIds) {
  const result = new Map()
  if (!items.length) return result

  const byType = new Map(), initBoxes = new Map()
  for (const item of items) {
    const { sourceType, sourceRefId, sourceRefType } = item
    const rid = Number(sourceRefId)
    if (!Number.isFinite(rid) || rid <= 0 || !sourceType) continue
    if (sourceType === 'import' && !isImportFile(item)) {
      if (sourceRefType === 'stock_init' && item.sourceRefNo) initBoxes.set(Number(item.containerId), item)
      continue
    }
    if (!byType.has(sourceType)) byType.set(sourceType, new Set())
    byType.get(sourceType).add(rid)
  }

  if (initBoxes.size) {
    try {
      await resolveStockInitDocuments(initBoxes, productId, scopeWarehouseIds, result)
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
  }

  const queries = {
    inbound_task: 'SELECT id, task_no, status, purchase_order_id, purchase_order_no, warehouse_name FROM inbound_tasks WHERE id IN (?) AND deleted_at IS NULL',
    stockcheck: 'SELECT id, check_no, status, warehouse_name FROM inventory_checks WHERE id IN (?) AND deleted_at IS NULL',
    transfer: 'SELECT id, order_no, status, from_warehouse_name, to_warehouse_name FROM transfer_orders WHERE id IN (?) AND deleted_at IS NULL',
    import: 'SELECT id, file_name, row_count, created_at FROM inventory_import_batches WHERE id IN (?)',
    manual: 'SELECT id, username, real_name FROM sys_users WHERE id IN (?)',
  }

  const rowMappers = {
    inbound_task: r => ({ kind: 'inbound_task', id: r.id, no: r.task_no, status: r.status, purchaseOrderNo: r.purchase_order_no, warehouseName: r.warehouse_name }),
    stockcheck: r => ({ kind: 'stockcheck', id: r.id, no: r.check_no, status: r.status, warehouseName: r.warehouse_name }),
    transfer: r => ({ kind: 'transfer', id: r.id, no: r.order_no, status: r.status, fromWarehouseName: r.from_warehouse_name, toWarehouseName: r.to_warehouse_name }),
    import: r => ({ kind: 'import', id: r.id, fileName: r.file_name, rowCount: r.row_count, createdAt: r.created_at }),
    manual: r => ({ kind: 'manual', operatorUserId: r.id, username: r.username, realName: r.real_name }),
  }

  for (const [sourceType, ids] of byType) {
    const sql = queries[sourceType]
    if (!sql) continue
    const scope = sourceType === 'transfer'
      ? transferScopeFilter(scopeWarehouseIds, 'from_warehouse_id', 'to_warehouse_id')
      : ['inbound_task', 'stockcheck'].includes(sourceType)
        ? scopeFilter(scopeWarehouseIds, 'warehouse_id')
        : { sql: '', params: [] }
    try {
      const idList = [...ids]
      const [rows] = await pool.query(sql + scope.sql, [idList, ...scope.params])
      const visible = sourceType === 'inbound_task' ? await filterInboundPurchaseRows(pool, scopeWarehouseIds, rows) : rows
      for (const r of visible) {
        const key = `${sourceType}:${r.id}`
        result.set(key, rowMappers[sourceType](r))
      }
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
  }

  // 处理 return 类型（需要同时查两张表）
  if (byType.has('return')) {
    const idList = [...byType.get('return')]
    try {
      const [srRows] = await pool.query('SELECT id, return_no, status, warehouse_id FROM sale_returns WHERE id IN (?) AND deleted_at IS NULL', [idList])
      const scopedIds = Array.isArray(scopeWarehouseIds) ? new Set(scopeWarehouseIds.map(Number)) : null
      // 保留既有销售来源优先级：隐藏外仓来源不等于可以把同ID采购退货冒充它。
      const matchedSaleIds = new Set(srRows.map(r => Number(r.id)))
      for (const r of srRows) {
        if (scopedIds && !scopedIds.has(Number(r.warehouse_id))) continue
        result.set(`return:${r.id}`, { kind: 'sale_return', id: r.id, no: r.return_no, status: r.status })
      }
      const remaining = idList.filter(id => !matchedSaleIds.has(Number(id)))
      if (remaining.length) {
        const [prRows] = await pool.query('SELECT id, return_no, status, warehouse_id FROM purchase_returns WHERE id IN (?) AND deleted_at IS NULL', [remaining])
        for (const r of prRows) {
          if (scopedIds && !scopedIds.has(Number(r.warehouse_id))) continue
          result.set(`return:${r.id}`, { kind: 'purchase_return', id: r.id, no: r.return_no, status: r.status })
        }
      }
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
  }

  return result
}

/**
 * 按商品聚合在库容器及来源（status=1），支持按容器/来源/单据过滤；默认排除 is_legacy
 */
async function traceByProductId(productId, {
  containerId = null,
  sourceType = null,
  sourceRefId = null,
  includeLegacy = false,
  scopeWarehouseIds = null,
} = {}) {
  const [[p]] = await pool.query(
    'SELECT id, code, name, unit, article_number, spec, color FROM product_items WHERE id=? AND deleted_at IS NULL',
    [productId],
  )
  if (!p) throw new AppError('商品不存在', 404)
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')

  const conditions = [
    'c.product_id = ?',
    'c.status = 1',
    'c.deleted_at IS NULL',
  ]
  const params = [productId]

  if (!includeLegacy) {
    conditions.push('(c.is_legacy = 0 OR c.is_legacy IS NULL)')
  }
  if (containerId) {
    conditions.push('c.id = ?')
    params.push(containerId)
  }
  if (sourceType) {
    conditions.push('c.source_type = ?')
    params.push(sourceType)
  }
  if (sourceRefId != null && sourceRefId !== '') {
    conditions.push('c.source_ref_id = ?')
    params.push(Number(sourceRefId))
  }

  const [raw] = await pool.query(
    `SELECT c.id AS containerId, c.barcode, c.inbound_task_id, c.source_type AS sourceType, c.source_ref_id AS sourceRefId,
            c.source_ref_no AS sourceRefNo, c.source_ref_type AS sourceRefType,
            c.warehouse_id AS warehouseId, w.name AS warehouseName,
            c.remaining_qty AS remainingQty, c.created_at AS createdAt,
            c.is_legacy AS isLegacy
     FROM inventory_containers c
     INNER JOIN inventory_warehouses w ON w.id = c.warehouse_id AND w.deleted_at IS NULL
     WHERE ${conditions.join(' AND ')}${scope.sql}
     ORDER BY c.warehouse_id ASC, c.created_at ASC, c.id ASC`,
    [...params, ...scope.params],
  )

  // 未指定来源时保留调入实物。按具体来源筛选时不可借被隐藏的 ID 命中，汇总与链路共用结果。
  const visible = await filterContainerInboundSources(pool, scopeWarehouseIds, raw)
  const rows = sourceRefId != null && sourceRefId !== '' ? visible.filter(r => r.sourceRefId != null) : visible
  const summaryMap = new Map()
  for (const r of rows) {
    const k = r.sourceType === 'import'
      ? JSON.stringify([r.sourceType, r.sourceRefType, r.sourceRefId, r.sourceRefNo])
      : traceDocumentKey(r)
    const prev = summaryMap.get(k) || {
      sourceType: r.sourceType,
      sourceRefId: r.sourceRefId,
      sourceRefNo: r.sourceRefNo,
      totalQty: 0,
      containerCount: 0,
    }
    prev.totalQty += Number(r.remainingQty)
    prev.containerCount += 1
    summaryMap.set(k, prev)
  }

  const chains = []
  const docMap = await resolveSourceDocumentsBatch(rows, productId, scopeWarehouseIds)
  for (const r of rows) {
    const doc = docMap.get(traceDocumentKey(r)) || null
    chains.push({
      container: {
        containerId: r.containerId,
        barcode: r.barcode,
        remainingQty: Number(r.remainingQty),
        createdAt: r.createdAt,
        warehouseId: r.warehouseId,
        warehouseName: r.warehouseName,
        isLegacy: !!Number(r.isLegacy),
      },
      source: {
        sourceType: r.sourceType,
        sourceRefId: r.sourceRefId != null ? Number(r.sourceRefId) : null,
        sourceRefNo: r.sourceRefNo,
        sourceRefType: r.sourceRefType,
      },
      document: doc,
    })
  }

  return {
    productId: p.id,
    productCode: p.code,
    productName: p.name,
    unit: p.unit,
    articleNumber: p.article_number || null,
    spec: p.spec || null,
    color: p.color || null,
    filters: { containerId, sourceType, sourceRefId, includeLegacy },
    summary: [...summaryMap.values()],
    chains,
    containers: rows.map(r => ({
      containerId: r.containerId,
      barcode: r.barcode,
      sourceType: r.sourceType,
      sourceRefId: r.sourceRefId != null ? Number(r.sourceRefId) : null,
      sourceRefNo: r.sourceRefNo,
      sourceRefType: r.sourceRefType,
      warehouseId: r.warehouseId,
      warehouseName: r.warehouseName,
      remainingQty: Number(r.remainingQty),
      createdAt: r.createdAt,
      isLegacy: !!Number(r.isLegacy),
    })),
  }
}

/**
 * 库存漂移全量对账基座：ACTIVE 容器 remaining_qty 合计 vs inventory_stock.quantity，
 * 双向覆盖（容器有量缺缓存、缓存有量无容器、两边都有但数量不等），
 * 附产品信息与单位成本价值列。checkStockConsistency（运维入口）与
 * reports.avgCostReconciliation（成本对账页面）共用，避免同一不变量两套 SQL。
 * 纯只读。scopeWarehouseIds 语义同 scopeFilter（null=不限仓）。
 */
async function findStockDrift({ productId = null, warehouseId = null, scopeWarehouseIds = null } = {}) {
  return inventorySnapshot(conn => readStockDrift(conn, { productId, warehouseId, scopeWarehouseIds }))
}

async function readStockDrift(conn, { productId, warehouseId, scopeWarehouseIds }) {
  const { productCents } = require('../../utils/cashMoney')
  // 差额可能为负。绝对值按数量与成本价相乘到分，再恢复方向。
  const valueOf = (qty, price) => {
    const cents = productCents(Math.abs(qty), Math.abs(price))
    return Number((qty < 0) !== (price < 0) ? -cents : cents) / 100
  }
  const [scC, scS] = [scopeFilter(scopeWarehouseIds, 'c.warehouse_id'), scopeFilter(scopeWarehouseIds, 's.warehouse_id')]
  const condC = ['c.status = 1', 'c.deleted_at IS NULL']
  const paramsC = []
  if (productId) { condC.push('c.product_id = ?'); paramsC.push(productId) }
  if (warehouseId) { condC.push('c.warehouse_id = ?'); paramsC.push(warehouseId) }

  // 容器主视角：有 ACTIVE 容器的商品×仓（含缓存为 0 或缺失的）
  const [cRows] = await conn.query(
    `SELECT c.product_id AS productId, c.warehouse_id AS warehouseId, MAX(w.name) AS warehouseName,
            SUM(c.remaining_qty) AS containerQty,
            COALESCE(s.quantity, 0) AS cacheQty
     FROM inventory_containers c
     LEFT JOIN inventory_stock s ON s.product_id = c.product_id AND s.warehouse_id = c.warehouse_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     WHERE ${condC.join(' AND ')}${scC.sql}
     GROUP BY c.product_id, c.warehouse_id`,
    [...paramsC, ...scC.params],
  )

  // 缓存主视角补查：无 ACTIVE 容器的非零缓存，负数同样核对。零总量的 ACTIVE 行由主查询覆盖。
  const condS = ['s.quantity <> 0']
  const paramsS = []
  if (productId) { condS.push('s.product_id = ?'); paramsS.push(productId) }
  if (warehouseId) { condS.push('s.warehouse_id = ?'); paramsS.push(warehouseId) }

  const [sRows] = await conn.query(
    `SELECT s.product_id AS productId, s.warehouse_id AS warehouseId, w.name AS warehouseName, s.quantity AS cacheQty
     FROM inventory_stock s
     LEFT JOIN inventory_warehouses w ON w.id = s.warehouse_id
     WHERE ${condS.join(' AND ')}${scS.sql}
       AND NOT EXISTS (
         SELECT 1 FROM inventory_containers c
         WHERE c.product_id = s.product_id AND c.warehouse_id = s.warehouse_id
           AND c.status = 1 AND c.deleted_at IS NULL
       )`,
    [...paramsS, ...scS.params],
  )

  const rows = new Map()
  for (const r of cRows) {
    rows.set(`${r.productId}-${r.warehouseId}`, { productId: Number(r.productId), warehouseId: Number(r.warehouseId), warehouseName: r.warehouseName ?? null, containerQty: Number(r.containerQty), cacheQty: Number(r.cacheQty), note: null })
  }
  for (const r of sRows) {
    const key = `${r.productId}-${r.warehouseId}`
    if (rows.has(key)) continue
    rows.set(key, { productId: Number(r.productId), warehouseId: Number(r.warehouseId), warehouseName: r.warehouseName ?? null, containerQty: 0, cacheQty: Number(r.cacheQty), note: '库存表有量但无在库容器汇总' })
  }

  let list = [...rows.values()].map(row => {
    const diffQty = Math.round((row.cacheQty - row.containerQty) * 1000) / 1000
    return { ...row, diffQty, drifted: Math.abs(row.cacheQty - row.containerQty) > 0.0001 }
  })

  // 产品信息与单位成本（批量取，避免 N+1）
  if (list.length) {
    const [pRows] = await conn.query(
      `SELECT id, code, name, unit, article_number, spec, color, COALESCE(NULLIF(avg_cost,0), NULLIF(cost_price,0), 0) AS unit_cost,
         CASE WHEN NULLIF(avg_cost,0) IS NOT NULL THEN 'avg_cost'
              WHEN NULLIF(cost_price,0) IS NOT NULL THEN 'cost_price'
              ELSE 'zero_fallback' END AS unit_cost_source
       FROM product_items WHERE id IN (?) AND deleted_at IS NULL`,
      [[...new Set(list.map(r => r.productId))]],
    )
    const pmap = new Map(pRows.map(r => [Number(r.id), r]))
    list = list.map(row => {
      const p = pmap.get(row.productId)
      const unitCost = p ? Number(p.unit_cost) : 0
      const cacheQty = row.cacheQty
      const containerQty = row.containerQty
      return {
        rowKey: `${row.productId}-${row.warehouseId}`,
        productId: row.productId,
        productCode: p ? p.code : '—',
        productName: p ? p.name : '—',
        unit: p ? p.unit : '',
        articleNumber: p ? (p.article_number || null) : null,
        spec: p ? (p.spec || null) : null,
        color: p ? (p.color || null) : null,
        warehouseId: row.warehouseId,
        warehouseName: row.warehouseName,
        unitCost,
        unitCostSource: p ? p.unit_cost_source : 'zero_fallback',
        cacheQty,
        containerQty,
        diffQty: row.diffQty,
        cacheValue: valueOf(cacheQty, unitCost),
        containerValue: valueOf(containerQty, unitCost),
        diffValue: valueOf(row.diffQty, unitCost),
        drifted: row.drifted,
        note: row.note,
      }
    })
    list.sort((a, b) => Math.abs(b.diffQty) - Math.abs(a.diffQty) || (a.productName < b.productName ? -1 : 1))
  }
  return { list }
}

/** 校验容器汇总（ACTIVE）与 inventory_stock.quantity 是否一致（运维入口） */
async function checkStockConsistency({ productId = null, warehouseId = null, limit = 500, scopeWarehouseIds = null } = {}) {
  if (warehouseId) assertInScope(scopeWarehouseIds, warehouseId, '库存校验')
  const { list } = await findStockDrift({ productId, warehouseId, scopeWarehouseIds })
  const driftRows = list.filter(r => r.drifted).map(r => ({
    productId: r.productId,
    warehouseId: r.warehouseId,
    containerQty: r.containerQty,
    stockQty: r.cacheQty,
    diff: r.diffQty,
    ...(r.note ? { note: r.note } : {}),
  }))
  const total = driftRows.length
  return {
    ok: total === 0,
    mismatchCount: total,
    checkedHint: '按 SKU+仓库 比对 ACTIVE 容器 remaining_qty 合计与 inventory_stock.quantity',
    mismatches: driftRows.slice(0, Math.min(Math.max(1, limit), 2000)),
  }
}

/**
 * 修复缓存漂移：仅对「存在漂移」的组合重算 inventory_stock.quantity（= syncStockFromContainers）。
 * 与 scripts/resync-inventory-stock.js 的区别：①不扫全表,只扫漂移组合(快、少锁)；
 * ②支持 scopeWarehouseIds 按数据权限限仓(非超管只修自己仓);③返回修复明细供页面展示。
 * 每个商品×仓维度独立事务：策略/维度锁后，同 conn 读容器与预占账并重算两缓存。
 * 发现时的候选只用于选维度和响应，不把旧汇总写入缓存；重复执行仍幂等。
 * 纯修复动作,不改容器事实(容器是唯一真相,这里只校准缓存)。
 */
async function resyncStock({ scopeWarehouseIds = null } = {}) {
  const { list } = await findStockDrift({ scopeWarehouseIds })
  const drifted = list.filter(r => r.drifted)
  return require('./inventory.resync').resyncDimensions(pool, drifted, scopeWarehouseIds)
}

async function getContainerByBarcode(barcode, scopeWarehouseIds = null) {
  const [[raw]] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.initial_qty, c.unit, c.status, c.inbound_task_id, c.transfer_order_id,
            c.source_type, c.source_ref_id, c.source_ref_type, c.source_ref_no, c.is_legacy,
            c.locked_by_task_id, p.allow_decimal_qty,
            p.code AS product_code, p.name AS product_name, p.barcode AS product_barcode, p.article_number, p.spec, p.color,
            w.name AS warehouse_name,
            loc.code AS location_code,
            lt.task_no AS locked_task_no
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
     WHERE c.barcode = ? AND c.deleted_at IS NULL
       AND (c.status IN (1, 4) OR (c.status = 2 AND (c.container_type = 2 OR c.barcode LIKE 'B%')))`,
    [barcode],
  )
  if (!raw) throw new AppError('该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码', 404, 'BARCODE_UNRECOGNIZED')
  assertInScope(scopeWarehouseIds, raw.warehouse_id, '库存条码')
  const [row] = await filterContainerInboundSources(pool, scopeWarehouseIds, [raw])
  return {
    containerId:   row.id,
    barcode:       row.barcode,
    productId:     row.product_id,
    productCode:   row.product_code,
    productName:   row.product_name,
    allowDecimalQty: row.allow_decimal_qty == null ? null : Number(row.allow_decimal_qty) === 1,
    productBarcode: row.product_barcode || null,
    articleNumber: row.article_number || null,
    spec:          row.spec || null,
    color:         row.color || null,
    warehouseId:   row.warehouse_id,
    warehouseName: row.warehouse_name,
    locationId:    row.location_id  || null,
    locationCode:  row.location_code || null,
    remainingQty:  Number(row.remaining_qty),
    unit:          row.unit,
    containerKind: Number(row.container_type) === 2 || /^B/i.test(String(row.barcode || '')) ? 'plastic_box' : 'inventory',
    containerStatus: Number(row.status) === 4 ? 'waiting_putaway' : Number(row.status) === 2 ? 'empty' : 'stored',
    // 一件一码的个体（库存容器且入库数量就是 1）：不可拆分/并货，PDA 拆分页扫码即拦
    individual:    Number(row.container_type) === 1 && Number(row.initial_qty) === 1,
    // 拣货锁定信息：供 PDA 拆分页在「扫码那一刻」就拦下已锁定容器（拆分须在拣货前完成，
    // 走到提交才被 splitContainer 409 拒绝已经太晚——拣货扫码没有撤销路径）。
    lockedByTaskId: row.locked_by_task_id != null ? Number(row.locked_by_task_id) : null,
    lockedByTaskNo: row.locked_task_no || null,
    inboundTaskId: row.inbound_task_id || null,
    transferOrderId: row.transfer_order_id != null ? Number(row.transfer_order_id) : null,
    sourceType:    row.source_type || null,
    sourceRefId:   row.source_ref_id != null ? Number(row.source_ref_id) : null,
    isLegacy:      !!Number(row.is_legacy),
  }
}

/**
 * PDA 只读库存查询（按条码）：命中容器则返回容器详情（含商品/仓库/库位/剩余量）。
 * 仅查 ACTIVE(1) 与待上架(4) 容器；按 scopeFilter 做仓库数据权限过滤，未命中抛 404。
 * 只读接口，不产生任何库存副作用。
 */
async function queryByBarcode(barcode, { scopeWarehouseIds = null } = {}) {
  const bc = String(barcode || '').trim()
  if (!bc) throw new AppError('条码不能为空', 400)
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.initial_qty, c.unit, c.status, c.inbound_task_id, c.transfer_order_id,
            c.remark,
            c.source_type, c.source_ref_id, c.source_ref_type, c.source_ref_no, c.is_legacy,
            c.locked_by_task_id,
            p.code AS product_code, p.name AS product_name, p.barcode AS product_barcode, p.article_number, p.spec, p.color,
            w.name AS warehouse_name,
            loc.code AS location_code,
            lt.task_no AS locked_task_no
     FROM inventory_containers c
     LEFT JOIN product_items p ON p.id = c.product_id
     LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
     WHERE c.barcode = ? AND c.deleted_at IS NULL
       AND (c.status IN (1, 4) OR (c.status = 2 AND (c.container_type = 2 OR c.barcode LIKE 'B%')))
       ${scope.sql}
     LIMIT 10`,
    [bc, ...scope.params],
  )
  if (!rows.length) throw new AppError('该条码无法识别（已拆箱、已出库或已作废），请核对并扫描最新有效条码', 404, 'INVENTORY_BARCODE_NOT_FOUND')
  const { loadProductBindingsMap } = require('../racks/rack-bindings.service')
  const bindingsMap = await loadProductBindingsMap(pool, rows.map(r => r.product_id), scopeWarehouseIds)
  const visible = await filterContainerInboundSources(pool, scopeWarehouseIds, rows)
  return visible.map(r => {
    const productBindings = (bindingsMap.get(Number(r.product_id)) || [])
      .filter(b => Number(b.warehouseId) === Number(r.warehouse_id))
      .map(b => ({
        id: b.id,
        rackId: b.rackId,
        rackCode: b.rackCode,
        rackName: b.rackName,
        locationId: b.locationId,
        locationCode: b.locationCode,
        isPrimary: b.isPrimary,
      }))
    return {
      containerId:   r.id,
      barcode:       r.barcode,
      productId:     r.product_id,
      productCode:   r.product_code,
      productName:   r.product_name,
      warehouseId:   r.warehouse_id,
      warehouseName: r.warehouse_name,
      locationId:    r.location_id  || null,
      locationCode:  r.location_code || null,
      remainingQty:  Number(r.remaining_qty),
      unit:          r.unit,
      containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
      containerStatus: Number(r.status) === 4 ? 'waiting_putaway' : Number(r.status) === 2 ? 'empty' : 'stored',
      inTransit:     Number(r.status) === 4 && r.transfer_order_id != null,
      individual:    Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
      lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
      lockedByTaskNo: r.locked_task_no || null,
      isLegacy:      !!Number(r.is_legacy),
      remark:        r.remark || null,
      productBindings,
    }
  })
}

/**
 * PDA 只读库位查货：扫描库位条码（R…）或库位编码，列出该库位全部在库 ACTIVE 库存条码与散件盒。
 * 受 scopeWarehouseIds（用户范围 ∩ 设备仓）约束，无副作用。
 */
async function queryByLocation(code, { scopeWarehouseIds = null } = {}) {
  const cleanCode = String(code || '').trim()
  if (!cleanCode) throw new AppError('库位条码或编码不能为空', 400)
  const { findByCode } = require('../locations/locations.service')
  const loc = await findByCode(cleanCode, scopeWarehouseIds)
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, c.location_id,
            c.remaining_qty, c.initial_qty, c.unit, c.status, c.remark, c.is_legacy,
            c.inbound_task_id, c.source_type, c.source_ref_type, c.source_ref_id, c.source_ref_no,
            c.locked_by_task_id,
            p.code AS product_code, p.name AS product_name, p.article_number, p.spec, p.color,
            w.name AS warehouse_name,
            lt.task_no AS locked_task_no
       FROM inventory_containers c
       LEFT JOIN product_items p ON p.id = c.product_id
       LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
       LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
      WHERE c.location_id = ? AND c.warehouse_id = ?
        AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL
      ORDER BY c.container_type DESC, p.code ASC, c.id ASC`,
    [loc.id, loc.warehouseId],
  )
  const visible = await filterContainerInboundSources(pool, scopeWarehouseIds, rows)
  const containers = visible.map(r => ({
    containerId: r.id,
    barcode: r.barcode,
    productId: r.product_id,
    productCode: r.product_code,
    productName: r.product_name,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name || loc.warehouseName || '',
    locationId: loc.id,
    locationCode: loc.code,
    remainingQty: Number(r.remaining_qty),
    unit: r.unit,
    containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
    containerStatus: 'stored',
    individual: Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
    lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
    lockedByTaskNo: r.locked_task_no || null,
    isLegacy: !!Number(r.is_legacy),
    remark: r.remark || null,
  }))
  const skuSet = new Set(containers.map(c => c.productId))
  const totalQty = Math.round(containers.reduce((s, c) => s + Number(c.remainingQty || 0), 0) * 100) / 100
  return {
    location: {
      id: loc.id,
      code: loc.code,
      barcode: loc.barcode || null,
      warehouseId: loc.warehouseId,
      warehouseName: loc.warehouseName || '',
      status: loc.status,
    },
    summary: {
      containerCount: containers.length,
      skuCount: skuSet.size,
      totalQty,
    },
    containers,
  }
}

/**
 * PDA 只读库存查询（按商品×仓库）：列出该商品在指定仓库的全部在库（ACTIVE）容器。
 * 复用 scopeFilter 过滤仓库数据权限；不提供任何写操作。
 */
async function queryByProduct({ productId, warehouseId, scopeWarehouseIds = null }) {
  const pid = Number(productId)
  if (!Number.isFinite(pid) || pid <= 0) throw new AppError('productId 无效', 400)
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const wh = warehouseId ? Number(warehouseId) : null
  const whCond = wh ? 'AND c.warehouse_id = ?' : ''
  const params = wh ? [pid, wh, ...scope.params] : [pid, ...scope.params]
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
            c.remaining_qty, c.initial_qty, c.unit,
            c.source_type, c.source_ref_id,
            c.locked_by_task_id,
            p.code AS product_code, p.name AS product_name, p.barcode AS product_barcode, p.article_number, p.spec, p.color,
            w.name AS warehouse_name,
            loc.code AS location_code,
            lt.task_no AS locked_task_no
     FROM inventory_containers c
     JOIN product_items p ON p.id = c.product_id
     JOIN inventory_warehouses w ON w.id = c.warehouse_id
     LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
     LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
     WHERE c.product_id = ? AND c.status = 1 AND c.deleted_at IS NULL
       AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
       ${whCond}
       ${scope.sql}
     ORDER BY c.warehouse_id ASC, c.id ASC`,
    params,
  )
  if (!rows.length) return []
  const first = rows[0]
  return {
    productId:     first.product_id,
    productCode:   first.product_code,
    productName:   first.product_name,
    unit:          first.unit,
    articleNumber: first.article_number || null,
    spec:          first.spec || null,
    color:         first.color || null,
    containers: rows.map(r => ({
      containerId:   r.id,
      barcode:       r.barcode,
      warehouseId:   r.warehouse_id,
      warehouseName: r.warehouse_name,
      locationCode:  r.location_code || null,
      remainingQty:  Number(r.remaining_qty),
      containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
      individual:    Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
      lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
      lockedByTaskNo: r.locked_task_no || null,
    })),
  }
}

/**
 * PDA 只读货架查货：扫描货架条码（H…/RCK…）或货架编码，
 * 返回该货架已绑定商品清单 + 该货架全部库位上的在库 ACTIVE 库存条码与散件盒。
 */
async function queryByRack(code, { scopeWarehouseIds = null, pdaWarehouseId = null } = {}) {
  const cleanCode = String(code || '').trim()
  if (!cleanCode) throw new AppError('货架条码或编码不能为空', 400)
  const { resolveTarget } = require('../racks/rack-bindings.service')
  const resolved = await resolveTarget(cleanCode, { scopeWarehouseIds, pdaWarehouseId })
  const rack = resolved.rack
  const [rows] = await pool.query(
    `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, c.location_id,
            c.remaining_qty, c.initial_qty, c.unit, c.status, c.remark, c.is_legacy,
            c.inbound_task_id, c.source_type, c.source_ref_type, c.source_ref_id, c.source_ref_no,
            c.locked_by_task_id,
            p.code AS product_code, p.name AS product_name, p.article_number, p.spec, p.color,
            w.name AS warehouse_name,
            loc.code AS location_code,
            lt.task_no AS locked_task_no
       FROM inventory_containers c
       JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
       LEFT JOIN product_items p ON p.id = c.product_id
       LEFT JOIN inventory_warehouses w ON w.id = c.warehouse_id
       LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
      WHERE c.warehouse_id = ? AND TRIM(loc.rack) = ?
        AND c.status = 1 AND c.remaining_qty > 0 AND c.deleted_at IS NULL
        AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
      ORDER BY loc.code ASC, c.container_type DESC, p.code ASC, c.id ASC
      LIMIT 200`,
    [resolved.warehouseId, String(rack.code || '').trim()],
  )
  // 此入口的账号范围和设备仓分开传递。resolveTarget 已核对交集，来源展示沿用该设备仓。
  const sourceScope = pdaWarehouseId == null ? scopeWarehouseIds : [Number(resolved.warehouseId)]
  const visible = await filterContainerInboundSources(pool, sourceScope, rows)
  const containers = visible.map(r => ({
    containerId: r.id,
    barcode: r.barcode,
    productId: r.product_id,
    productCode: r.product_code,
    productName: r.product_name,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name || resolved.warehouseName || '',
    locationId: r.location_id,
    locationCode: r.location_code || null,
    remainingQty: Number(r.remaining_qty),
    unit: r.unit,
    containerKind: Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
    containerStatus: 'stored',
    individual: Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
    lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
    lockedByTaskNo: r.locked_task_no || null,
    isLegacy: !!Number(r.is_legacy),
    remark: r.remark || null,
  }))
  const skuSet = new Set(containers.map(c => c.productId))
  const totalQty = Math.round(containers.reduce((s, c) => s + Number(c.remainingQty || 0), 0) * 100) / 100
  return {
    rack: {
      id: rack.id,
      code: rack.code,
      name: rack.name || '',
      barcode: rack.barcode || null,
      zone: rack.zone || '',
      warehouseId: resolved.warehouseId,
      warehouseName: resolved.warehouseName || '',
      activeLocationCount: rack.activeLocationCount,
    },
    summary: {
      containerCount: containers.length,
      skuCount: skuSet.size,
      totalQty,
      bindingCount: resolved.bindings.length,
    },
    bindings: resolved.bindings,
    containers,
  }
}

/**
 * PDA 只读库存查询（按商品关键词/条码找货）：
 * 以商品表为主体（支持 Pxxxxxx/商品条码/编码/货号/名称），即使库存为 0 仍返回商品及其本仓绑定货架/库位，
 * 并同时汇总本仓在库总量、可拣量、已锁定占用量及容器分布。
 * 复用 scopeFilter 过滤仓库数据权限；不提供任何写操作。
 */
async function queryByProductKeyword({ keyword, warehouseId = null, scopeWarehouseIds = null }) {
  const kw = String(keyword || '').trim()
  if (!kw) throw new AppError('请输入商品编码、名称、货号或扫描商品条码', 400)
  if (kw.length > 80) throw new AppError('搜索关键词过长', 400)

  const prdMatch = /^(?:P|PRD)(\d+)$/i.exec(kw)
  const prdId = prdMatch ? Number(prdMatch[1]) : null
  const like = `%${kw}%`
  const productCond = prdId
    ? '(p.id = ? OR p.code LIKE ? OR p.name LIKE ? OR p.article_number LIKE ? OR p.barcode LIKE ?)'
    : '(p.code LIKE ? OR p.name LIKE ? OR p.article_number LIKE ? OR p.barcode LIKE ?)'
  const productParams = prdId
    ? [prdId, like, like, like, like, prdId, kw, kw, kw]
    : [like, like, like, like, kw, kw, kw]
  const orderExact = prdId
    ? '(p.id = ?) DESC, (p.barcode = ?) DESC, (p.code = ?) DESC, (p.article_number = ?) DESC, p.code ASC'
    : '(p.barcode = ?) DESC, (p.code = ?) DESC, (p.article_number = ?) DESC, p.code ASC'

  const [products] = await pool.query(
    `SELECT p.id, p.code, p.name, p.barcode, p.unit, p.article_number, p.spec, p.color
       FROM product_items p
      WHERE p.deleted_at IS NULL
        AND ${productCond}
      ORDER BY ${orderExact}
      LIMIT 20`,
    productParams,
  )
  if (!products.length) return []

  const productIds = products.map(p => Number(p.id))
  const wh = warehouseId ? Number(warehouseId) : null
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const whCond = wh ? 'AND c.warehouse_id = ?' : ''
  const containerParams = wh ? [productIds, wh, ...scope.params] : [productIds, ...scope.params]

  const { loadProductBindingsMap } = require('../racks/rack-bindings.service')
  const [bindingsMap, [rows]] = await Promise.all([
    loadProductBindingsMap(pool, productIds, scopeWarehouseIds, wh),
    pool.query(
      `SELECT c.id, c.barcode, c.container_type, c.product_id, c.warehouse_id, loc.id AS location_id,
              c.remaining_qty, c.initial_qty, c.unit,
              c.locked_by_task_id,
              w.name AS warehouse_name,
              loc.code AS location_code,
              lt.task_no AS locked_task_no
       FROM inventory_containers c
       JOIN inventory_warehouses w ON w.id = c.warehouse_id
       LEFT JOIN warehouse_locations loc ON loc.id = c.location_id AND loc.warehouse_id = c.warehouse_id AND loc.deleted_at IS NULL
       LEFT JOIN warehouse_tasks lt ON lt.id = c.locked_by_task_id
       WHERE c.product_id IN (?) AND c.status = 1 AND c.deleted_at IS NULL
         AND (c.is_legacy = 0 OR c.is_legacy IS NULL)
         ${whCond}
         ${scope.sql}
       ORDER BY c.warehouse_id ASC, (loc.code IS NULL) ASC, loc.code ASC, c.id ASC
       LIMIT 200`,
      containerParams,
    ),
  ])

  const containersByProduct = new Map()
  for (const r of rows) {
    const pid = Number(r.product_id)
    const list = containersByProduct.get(pid) || []
    list.push({
      containerId:    r.id,
      barcode:        r.barcode,
      warehouseId:    r.warehouse_id,
      warehouseName:  r.warehouse_name,
      locationCode:   r.location_code || null,
      remainingQty:   Number(r.remaining_qty),
      containerKind:  Number(r.container_type) === 2 || /^B/i.test(String(r.barcode || '')) ? 'plastic_box' : 'inventory',
      individual:     Number(r.container_type) === 1 && Number(r.initial_qty) === 1,
      lockedByTaskId: r.locked_by_task_id != null ? Number(r.locked_by_task_id) : null,
      lockedByTaskNo: r.locked_task_no || null,
    })
    containersByProduct.set(pid, list)
  }

  return products.map(p => {
    const pid = Number(p.id)
    const containers = containersByProduct.get(pid) || []
    let totalQty = 0
    let availableQty = 0
    let lockedQty = 0
    for (const c of containers) {
      totalQty += c.remainingQty
      if (c.lockedByTaskId != null) lockedQty += c.remainingQty
      else availableQty += c.remainingQty
    }
    const bindings = (bindingsMap.get(pid) || []).map(b => ({
      id: b.id,
      warehouseId: b.warehouseId,
      warehouseName: b.warehouseName,
      rackId: b.rackId,
      rackCode: b.rackCode,
      rackName: b.rackName,
      rackBarcode: b.rackBarcode,
      locationId: b.locationId,
      locationCode: b.locationCode,
      isPrimary: b.isPrimary,
    }))
    return {
      productId:     pid,
      productCode:   p.code,
      productName:   p.name,
      productBarcode: p.barcode || null,
      unit:          p.unit || null,
      articleNumber: p.article_number || null,
      spec:          p.spec || null,
      color:         p.color || null,
      totalQty:      Math.round(totalQty * 100) / 100,
      availableQty:  Math.round(availableQty * 100) / 100,
      lockedQty:     Math.round(lockedQty * 100) / 100,
      bindings,
      containers,
    }
  })
}

/**
 * 上架操作：将容器绑定到指定库位
 * 仅更新 location_id，不触发库存数量变动
 *
 * @param {number} containerId
 * @param {number} locationId
 * @returns {{ containerId, barcode, locationCode }}
 */
async function assignContainerLocation(containerId, locationId, scopeWarehouseIds = null, pdaWarehouseId = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()

    // 校验容器存在且状态有效（status=1 ACTIVE）。
    // warehouse_id 必须一并取出：库存容器是唯一事实源，写入口必须做仓库数据权限校验
    // （2026-09-18 审计 P0-2），同时用于校验目标库位与容器同仓。
    const [[container]] = await conn.query(
      'SELECT id, barcode, status, warehouse_id, locked_by_task_id FROM inventory_containers WHERE id=? AND deleted_at IS NULL FOR UPDATE',
      [containerId],
    )
    if (!container) throw new AppError('库存条码不存在', 404)
    assertInScope(scopeWarehouseIds, container.warehouse_id, '库存容器')
    if (pdaWarehouseId != null && Number(container.warehouse_id) !== Number(pdaWarehouseId)) {
      throw new AppError('设备绑定仓库与库存条码所在仓库不一致，无法移动库位', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    if (Number(container.status) === 4) {
      throw new AppError('待上架库存条码请使用「入库任务」上架接口绑定库位', 400)
    }
    if (Number(container.status) !== 1) throw new AppError('库存条码已清空或作废，无法移动库位', 400)
    if (container.locked_by_task_id != null) {
      throw new AppError('该库存条码已被拣货任务锁定，无法移动库位', 400, 'CONTAINER_LOCKED')
    }

    // 校验库位存在且启用，且必须与容器同仓：跨仓库位会让容器带着「别仓库位」在册，
    // 之后的拣货路由、盘点与追溯都会按这个错误位置取数（静默数据错误）。
    const [[location]] = await conn.query(
      'SELECT id, code, warehouse_id, status FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR SHARE',
      [locationId],
    )
    if (!location) throw new AppError('库位不存在', 404)
    if (Number(location.status) !== 1) throw new AppError(`库位 ${location.code} 已停用，无法上架`, 400)
    if (Number(location.warehouse_id) !== Number(container.warehouse_id)) {
      throw new AppError('目标库位不属于该库存条码所在仓库，无法移动库位', 400)
    }

    await conn.query(
      'UPDATE inventory_containers SET location_id=? WHERE id=?',
      [locationId, containerId],
    )

    await conn.commit()

    return {
      containerId: container.id,
      barcode:     container.barcode,
      locationCode: location.code,
    }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * PDA 按商品条码或商品编码查找商品（供移库双扫核验商品条码使用）
 */
async function getProductByBarcode(barcode) {
  const code = String(barcode || '').trim()
  if (!code) throw new AppError('请扫描商品条码', 400)
  const row = await require('../products/products.scan').findProductForScan(pool, code)
  if (!row) {
    throw new AppError('未找到对应的商品条码，请核对商品标签后重试', 404, 'PRODUCT_BARCODE_NOT_FOUND')
  }
  return {
    productId: Number(row.id),
    productCode: row.code,
    productName: row.name,
    productBarcode: row.barcode || null,
    unit: row.unit || '',
    articleNumber: row.article_number || null,
    spec: row.spec || null,
    color: row.color || null,
  }
}

/**
 * PDA 批量同仓移库：单事务内按 id 升序锁齐全部在库条码，统一校验仓库范围、商品一致与目标库位同仓后一次更新。
 * 仅调整 location_id，不改变库存数量。
 */
async function assignContainersLocationBatch(
  containerIds,
  locationId,
  { scopeWarehouseIds = null, pdaWarehouseId = null, productId = null, requestKey = null, userId = null } = {},
) {
  const uniqueIds = [...new Set((Array.isArray(containerIds) ? containerIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
    .sort((a, b) => a - b)
  if (!uniqueIds.length) throw new AppError('请至少扫描 1 个库存条码', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [rows] = await conn.query(
      `SELECT id, barcode, product_id, status, warehouse_id, locked_by_task_id, location_id
         FROM inventory_containers
        WHERE id IN (?) AND deleted_at IS NULL
        ORDER BY id ASC
        FOR UPDATE`,
      [uniqueIds],
    )
    if (rows.length !== uniqueIds.length) {
      throw new AppError('存在未识别或已删除的库存条码，请刷新后重试', 404, 'BARCODE_UNRECOGNIZED')
    }

    const warehouseIds = new Set()
    for (const c of rows) {
      assertInScope(scopeWarehouseIds, c.warehouse_id, '库存条码')
      if (pdaWarehouseId != null && Number(c.warehouse_id) !== Number(pdaWarehouseId)) {
        throw new AppError('设备绑定仓库与库存条码所在仓库不一致，无法移动库位', 403, 'PDA_WAREHOUSE_MISMATCH')
      }
      warehouseIds.add(Number(c.warehouse_id))
    }
    if (warehouseIds.size !== 1) {
      throw new AppError('跨仓库的库存条码不可合并到同一次移库', 400, 'MOVE_WAREHOUSE_MISMATCH')
    }
    const [warehouseId] = warehouseIds

    // 幂等回放前已完成仓库范围与设备仓复核，避免范围撤销后同键重放泄露库存回执
    const reqState = await beginResourceOperationRequest(conn, {
      requestKey,
      action: 'inventory.batch-move',
      resourceId: Number(locationId),
      userId,
    })
    if (reqState.replay) {
      await require('./inventory.case-receipt').assertReplay(conn, reqState, scopeWarehouseIds, {
        requestedAction: 'inventory.batch-move.' + locationId, pdaWarehouseId, sourceIds: uniqueIds,
      })
      // 原仓、设备与来源集合通过后，明确填写的商品也须与已锁定的原箱相符。
      if (productId != null && rows.some(c => Number(c.product_id) !== Number(productId))) {
        throw new AppError('商品与原移库条码不符，请查询原请求结果并核对实物，勿重复操作', 409, 'REQUEST_BODY_CONFLICT')
      }
      await conn.rollback()
      return reqState.responseData
    }

    for (const c of rows) {
      if (Number(c.status) === 4) {
        throw new AppError(`库存条码 ${c.barcode} 尚未上架，请使用「扫码上架」绑定库位`, 400)
      }
      if (Number(c.status) !== 1) {
        throw new AppError(`库存条码 ${c.barcode} 已清空或作废，无法移动库位`, 400)
      }
      if (c.locked_by_task_id != null) {
        throw new AppError(`库存条码 ${c.barcode} 已被拣货任务锁定，无法移动库位`, 400, 'CONTAINER_LOCKED')
      }
      if (productId != null && Number(c.product_id) !== Number(productId)) {
        throw new AppError(`库存条码 ${c.barcode} 与已核验商品不一致，无法同批移库`, 400, 'MOVE_PRODUCT_MISMATCH')
      }
    }

    const [[location]] = await conn.query(
      'SELECT id, code, warehouse_id, status FROM warehouse_locations WHERE id=? AND deleted_at IS NULL FOR SHARE',
      [locationId],
    )
    if (!location) throw new AppError('目标库位不存在', 404)
    if (Number(location.status) !== 1) throw new AppError(`库位 ${location.code} 已停用，无法移入`, 400)
    if (Number(location.warehouse_id) !== Number(warehouseId)) {
      throw new AppError('目标库位不属于库存条码所在仓库，无法移动库位', 400)
    }

    await conn.query(
      'UPDATE inventory_containers SET location_id = ? WHERE id IN (?)',
      [locationId, uniqueIds],
    )
    const result = {
      warehouseId: Number(warehouseId),
      locationId: Number(location.id),
      locationCode: location.code,
      movedCount: rows.length,
      containers: rows.map(c => ({
        containerId: Number(c.id),
        barcode: c.barcode,
        fromLocationId: c.location_id != null ? Number(c.location_id) : null,
      })),
    }
    await completeOperationRequest(conn, reqState, {
      data: result,
      message: '移库成功',
      resourceType: 'location',
      resourceId: Number(location.id),
    })
    await conn.commit()

    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * 同仓容器拆分（散件）：单容器扣减并生成新散件盒条码（B），可选打印新标签
 */
async function splitContainerOp(...args) {
  return require('./inventory.split').splitContainerOp(...args)
}

/**
 * 同仓一大箱拆成多个小/中箱（I → 多 I，不依赖散件盒）
 */
async function splitContainerToCasesOp(...args) {
  return require('./inventory.split').splitContainerToCasesOp(...args)
}

/**
 * 同仓多箱合并整件（多 I → 1 I，不依赖散件盒）
 */
async function mergeContainersToCasesOp(...args) {
  return require('./inventory.split').mergeContainersToCasesOp(...args)
}

async function listPendingConfirmContainersOp(...args) {
  return require('./inventory.split').listPendingConfirmContainersOp(...args)
}

async function confirmSplitContainerOp(...args) {
  return require('./inventory.split').confirmSplitContainerOp(...args)
}

// ─── 补货策略与补货建议（文档 01）──────────────────────────────────────────────
// 只读展示口径：走 inventory_stock 缓存投影（getInventoryDisplayProjectionSql），
// 不用于关键业务判定；补货基准按仓取 COALESCE(本仓行, warehouse_id=0 默认行, 0)。

/**
 * 补货建议复用采购净需求：ACTIVE 实物、预计采购、未发销售与单据覆盖；目标库存已含安全库存。
 */
async function getReplenishment(options) {
  const { page, pageSize, offset } = normalizePagination(options)
  const mode = options?.mode === 'unified' ? 'unified' : 'replenishment'
  const { list, params } = await require('./inventory.procurement').getSupplyRows({ ...options, mode })
  return { list: list.slice(offset, offset + pageSize), pagination: { page, pageSize, total: list.length }, params }
}

/** 读某商品的全部补货策略行（含 warehouse_id=0 通用默认），供策略维护界面用 */
async function getStockPolicies({ productId, scopeWarehouseIds = null }) {
  const pid = Number(productId)
  if (!Number.isInteger(pid) || pid <= 0) throw new AppError('productId 无效', 400)
  const [rows] = await pool.query(
    `SELECT sp.product_id, sp.warehouse_id, sp.safety_stock, sp.reorder_point, sp.target_stock,
            w.name AS warehouse_name
     FROM product_stock_policies sp
     LEFT JOIN inventory_warehouses w ON w.id = sp.warehouse_id
     WHERE sp.product_id = ?
       AND (? = 0 OR sp.warehouse_id = 0 OR sp.warehouse_id IN (?))
     ORDER BY sp.warehouse_id ASC`,
    [pid, Array.isArray(scopeWarehouseIds) ? 1 : 0, Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length ? scopeWarehouseIds : [0]],
  )
  return rows.map(r => ({
    productId: r.product_id,
    warehouseId: r.warehouse_id,
    warehouseName: Number(r.warehouse_id) === 0 ? '通用默认' : (r.warehouse_name || null),
    safetyStock: Number(r.safety_stock),
    reorderPoint: Number(r.reorder_point),
    targetStock: r.target_stock == null ? null : Number(r.target_stock),
  }))
}

/**
 * 批量 upsert 补货策略。items: [{ productId, warehouseId, safetyStock, reorderPoint, targetStock }]。
 * warehouseId=0 表示通用默认；全零且无目标视为清除该行（回落默认/无策略）。
 */
async function saveStockPolicies(items, scopeWarehouseIds) {
  if (!Array.isArray(items) || !items.length) return { saved: 0, deleted: 0 }
  if (scopeWarehouseIds !== null && (!Array.isArray(scopeWarehouseIds) || scopeWarehouseIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new AppError('当前仓库授权无效，请重新登录后重试', 403, 'WAREHOUSE_SCOPE_REQUIRED')
  }
  const { assertQtyScale, assertQtyPrecision } = require('../../utils/qtyPrecision')
  let saved = 0, deleted = 0
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const normalized = items.map(it => {
      const productId = Number(it.productId)
      const warehouseId = Number(it.warehouseId ?? 0)
      if (!Number.isInteger(productId) || productId <= 0) throw new AppError('productId 无效', 400)
      if (!Number.isInteger(warehouseId) || warehouseId < 0) throw new AppError('warehouseId 无效', 400)
      // 全局默认影响所有仓，须当前认证范围明确为不限仓；整批先授权再取数量锁/写入。
      if (warehouseId === 0 && scopeWarehouseIds !== null) {
        throw new AppError('仅不限仓账号可修改全局默认策略', 403, 'GLOBAL_POLICY_SCOPE_DENIED')
      }
      if (warehouseId > 0) assertInScope(scopeWarehouseIds, warehouseId, '补货策略')
      assertQtyScale(it.safetyStock ?? 0, '安全库存')
      assertQtyScale(it.reorderPoint ?? 0, '补货点')
      if (it.targetStock != null && it.targetStock !== '') assertQtyScale(it.targetStock, '目标库存')
      const safety = Number(it.safetyStock ?? 0)
      const reorder = Number(it.reorderPoint ?? 0)
      const target = it.targetStock == null || it.targetStock === '' ? null : Number(it.targetStock)
      if ([safety, reorder].some(v => !Number.isFinite(v) || v < 0) || (target != null && (!Number.isFinite(target) || target < 0))) {
        throw new AppError('安全库存/补货点/目标库存必须为非负数', 400)
      }
      return { productId, warehouseId, safety, reorder, target }
    })
    await assertQtyPrecision(conn, normalized.flatMap(row => [
      { productId: row.productId, qty: row.safety, label: '安全库存' },
      { productId: row.productId, qty: row.reorder, label: '补货点' },
      ...(row.target == null ? [] : [{ productId: row.productId, qty: row.target, label: '目标库存' }]),
    ]))
    for (const { productId, warehouseId, safety, reorder, target } of normalized) {
      if (safety === 0 && reorder === 0 && target == null) {
        const [r] = await conn.query('DELETE FROM product_stock_policies WHERE product_id=? AND warehouse_id=?', [productId, warehouseId])
        deleted += r.affectedRows
        continue
      }
      await conn.query(
        `INSERT INTO product_stock_policies (product_id, warehouse_id, safety_stock, reorder_point, target_stock)
         VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE safety_stock=VALUES(safety_stock), reorder_point=VALUES(reorder_point), target_stock=VALUES(target_stock)`,
        [productId, warehouseId, safety, reorder, target],
      )
      saved += 1
    }
    await conn.commit()
    return { saved, deleted }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = {
  getStock,
  getReplenishment,
  getStockPolicies,
  saveStockPolicies,
  getAvailabilityByProducts,
  getLogs,
  changeStock,
  getOverview,
  getContainers,
  getContainerLogs,
  traceByProductId,
  checkStockConsistency,
  findStockDrift,
  resyncStock,
  getContainerByBarcode,
  getProductByBarcode,
  queryByBarcode,
  queryByLocation,
  queryByRack,
  queryByProduct,
  queryByProductKeyword,
  assignContainerLocation,
  assignContainersLocationBatch,
  splitContainerOp,
  splitContainerToCasesOp,
  mergeContainersToCasesOp,
  listPendingConfirmContainersOp,
  confirmSplitContainerOp,
}
