const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { appendChangeAudit, assertChangeRequest, bindChangeRequest, normalizeReason } = require('../document-activity/document-change-audit')
const { beginOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { loadPriceRates, computeTierPrices } = require('../../utils/priceLevels')
const { getInventoryDisplayProjectionSql } = require('../inventory/inventoryProjection')
const { normalizePagination } = require('../../utils/pagination')
const { withExportSnapshot, assertExportLimit, EXPORT_MAX_ROWS } = require('../../utils/exportRows')
const { assertInScope, scopeFilter } = require('../../utils/warehouseScope')
const { getExpectedStock } = require('../../utils/expectedStock')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { assertQtyScale, assertQtyPrecision } = require('../../utils/qtyPrecision')
const { productSearch } = require('./productSearch')

async function ensureCategoryExists(categoryId) {
  if (!categoryId) throw new AppError('请选择商品分类', 400)
  const [[row]] = await pool.query('SELECT id FROM product_categories WHERE id=? AND deleted_at IS NULL AND status=1', [categoryId])
  if (!row) throw new AppError('商品分类不存在或已停用', 400)
}

// 路由要求选择供应商，内部无供应商的旧调用仍可保留空值。
async function lockNewSupplier(conn, supplierId, previousId = null) {
  if (supplierId == null || supplierId === '' || (previousId != null && Number(previousId) === Number(supplierId))) return
  const [[supplier]] = await conn.query('SELECT id FROM supply_suppliers WHERE id=? AND deleted_at IS NULL FOR SHARE', [supplierId])
  if (!supplier) throw new AppError('供应商不存在', 404)
}

async function ensureBarcodeUnique(barcode, currentId = null) {
  if (!barcode || !String(barcode).trim()) return null
  const normalized = String(barcode).trim()
  const [rows] = currentId
    ? await pool.query('SELECT id FROM product_items WHERE barcode=? AND deleted_at IS NULL AND id<>? LIMIT 1', [normalized, currentId])
    : await pool.query('SELECT id FROM product_items WHERE barcode=? AND deleted_at IS NULL LIMIT 1', [normalized])
  if (rows[0]) throw new AppError('产品条码已存在，请勿重复', 400)
  return normalized
}

function assertDefaultStockPolicyWriteScope({ safetyStock, reorderPoint }, scopeWarehouseIds) {
  // 两项均未填写时原 helper 不写策略；显式 0 会删除默认，仍须全局写授权。
  if ([safetyStock, reorderPoint].every(value => value == null || value === '')) return
  if (scopeWarehouseIds !== null) throw new AppError('仅不限仓账号可修改全局默认策略', 403, 'GLOBAL_POLICY_SCOPE_DENIED')
}

/** upsert 商品的「通用默认」补货策略（product_stock_policies.warehouse_id=0）；都为 0/空则删除该默认行。db 可传事务连接。 */
async function upsertDefaultStockPolicy(db, productId, { safetyStock, reorderPoint }, scopeWarehouseIds) {
  assertDefaultStockPolicyWriteScope({ safetyStock, reorderPoint }, scopeWarehouseIds)
  for (const [qty, label] of [[safetyStock, '安全库存'], [reorderPoint, '补货点']]) {
    if (qty == null || qty === '') continue
    assertQtyScale(qty, label)
    if (Number(qty) < 0) throw new AppError(`${label}不能为负`, 400)
  }
  const safety  = safetyStock  == null || safetyStock  === '' ? null : Number(safetyStock)
  const reorder = reorderPoint == null || reorderPoint === '' ? null : Number(reorderPoint)
  if (safety == null && reorder == null) return   // 未提交这两个字段：不动策略
  const s = Number.isFinite(safety)  && safety  > 0 ? safety  : 0
  const r = Number.isFinite(reorder) && reorder > 0 ? reorder : 0
  await assertQtyPrecision(db, [
    { productId, qty: s, label: '安全库存' },
    { productId, qty: r, label: '补货点' },
  ])
  if (s === 0 && r === 0) {
    await db.query('DELETE FROM product_stock_policies WHERE product_id=? AND warehouse_id=0', [productId])
    return
  }
  await db.query(
    `INSERT INTO product_stock_policies (product_id, warehouse_id, safety_stock, reorder_point)
     VALUES (?, 0, ?, ?)
     ON DUPLICATE KEY UPDATE safety_stock=VALUES(safety_stock), reorder_point=VALUES(reorder_point)`,
    [productId, s, r],
  )
}

/**
 * 校验并归一化商品计量单位（文档 03）。纯函数、不碰 DB。baseUnitName 即 product_items.unit（基本单位，率恒 1）；
 * auxUnits 为辅助单位数组 [{unitName, conversionRate}]。返回完整单位列表（基本单位在前）供落库。
 * 硬约束：辅助单位名非空且≠基本单位、彼此不重；换算率为 >1 的正整数（Phase 1 默认只允许整数率，见文档 §11-3）。
 */
function validateUnits(baseUnitName, auxUnits) {
  const base = String(baseUnitName || '').trim()
  if (!base) throw new AppError('基本单位不能为空', 400)
  const out = [{ unitName: base, conversionRate: 1, isBase: 1, sortOrder: 0 }]
  const seen = new Set([base])
  const list = Array.isArray(auxUnits) ? auxUnits : []
  list.forEach((u, i) => {
    const name = String(u?.unitName || '').trim()
    const rate = Number(u?.conversionRate)
    if (!name) throw new AppError('辅助单位名不能为空', 400)
    if (name === base) throw new AppError(`辅助单位「${name}」不能与基本单位同名`, 400)
    if (seen.has(name)) throw new AppError(`辅助单位「${name}」重复`, 400)
    if (!Number.isInteger(rate) || rate <= 1) throw new AppError(`辅助单位「${name}」的换算率必须是大于 1 的整数`, 400)
    seen.add(name)
    out.push({ unitName: name, conversionRate: rate, isBase: 0, sortOrder: i + 1 })
  })
  return out
}

/** 整仓覆盖式写入某商品的单位列表（先删后插；单位配置是可重算数据，文档单据自带 conversion_rate 快照不受影响）。db 传事务连接。 */
async function replaceProductUnits(db, productId, normalizedUnits) {
  await db.query('DELETE FROM product_units WHERE product_id=?', [productId])
  for (const u of normalizedUnits) {
    await db.query(
      'INSERT INTO product_units (product_id, unit_name, conversion_rate, is_base, sort_order) VALUES (?,?,?,?,?)',
      [productId, u.unitName, u.conversionRate, u.isBase, u.sortOrder],
    )
  }
}

/** 读某商品的单位列表（基本单位在前），供 findById 回显与前端换算 */
async function loadProductUnits(productId) {
  const [rows] = await pool.query(
    'SELECT unit_name, conversion_rate, is_base FROM product_units WHERE product_id=? ORDER BY is_base DESC, sort_order ASC, id ASC',
    [productId],
  )
  return rows.map(r => ({ unitName: r.unit_name, conversionRate: Number(r.conversion_rate), isBase: Number(r.is_base) === 1 }))
}

async function validateProductPayload({ name, categoryId, barcode, costPrice, currentId = null }) {
  if (!String(name || '').trim()) throw new AppError('商品名称不能为空', 400)
  await ensureCategoryExists(categoryId)
  const normalizedBarcode = await ensureBarcodeUnique(barcode, currentId)
  const normalizedCost = Number(costPrice)
  if (!Number.isFinite(normalizedCost) || normalizedCost <= 0) throw new AppError('进价必须大于 0', 400)
  return { normalizedBarcode, normalizedCost }
}

// ─── 商品选择中心（Finder）────────────────────────────────────────────────────

/**
 * 商品选择中心专用分页查询
 * - 支持关键字（编码 / 名称 / 条码 / 供应商型号 / 型号 / 颜色）
 * - 支持分类过滤（自动包含所有子孙分类）
 * - 可选传入 warehouseId 以联查该仓库当前展示用可用库存（容器汇总 + reserved projection）
 * - 自动构建完整分类路径（一级 > 二级 > 三级 > 四级）
 */
async function findForFinder({ page = 1, pageSize = 20, keyword = '', categoryId = null, warehouseId = null, scopeWarehouseIds = null }) {
  // 商品选择器会按 warehouseId 返回该仓的可用库存；warehouseId 由前端传入，
  // 若不校验范围，限仓用户只要换一个 warehouseId 就能枚举任意仓库的可用量
  // （2026-09-18 审计 P2）。传 null 表示不限仓，与既有约定一致。
  assertInScope(scopeWarehouseIds, warehouseId, '仓库')
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
  // 1. 先取所有分类，用于路径拼接 + 子孙 ID 展开
  const [catRows] = await pool.query(
    'SELECT id, name, parent_id, path FROM product_categories WHERE deleted_at IS NULL'
  )
  const catMap = Object.fromEntries(catRows.map(c => [c.id, c]))

  function buildPath(catId) {
    if (!catId || !catMap[catId]) return null
    const cat = catMap[catId]
    const ancestorIds = cat.path ? cat.path.split('/').filter(Boolean).map(Number) : []
    return [...ancestorIds.map(id => catMap[id]?.name).filter(Boolean), cat.name].join(' > ')
  }

  // 2. 展开分类 ID（含子孙）
  let catIds = null
  if (categoryId) {
    const ids = [categoryId]
    catRows.forEach(c => {
      if (!c.path) return
      if (c.path.split('/').filter(Boolean).map(Number).includes(categoryId)) ids.push(c.id)
    })
    catIds = [...new Set(ids)]
  }

  // 3. 动态构建 WHERE 条件
  const conditions = ['p.deleted_at IS NULL', 'p.is_active = 1']
  const queryParams = []
  const search = productSearch(keyword, 'p')

  if (search.keyword) {
    conditions.push(search.where)
    queryParams.push(...search.whereParams)
  }
  if (catIds) {
    conditions.push(`p.category_id IN (${catIds.map(() => '?').join(',')})`)
    queryParams.push(...catIds)
  }
  const where = `WHERE ${conditions.join(' AND ')}`

  // 4. 库存联查（可选）
  const stockJoin = warehouseId
    ? `LEFT JOIN ${inventoryDisplayProjectionSql} s ON p.id = s.product_id AND s.warehouse_id = ?`
    : ''
  const stockCol = warehouseId
    ? 'GREATEST(0, COALESCE(s.quantity, 0) - COALESCE(s.reserved, 0))'
    : '0'
  const stockParams = warehouseId ? [warehouseId] : []

  const [rows] = await pool.query(
    `SELECT p.id, p.code, p.sku_code, p.article_number, p.name, p.category_id, p.supplier_id, p.unit, p.sale_price, p.sale_price_a, p.sale_price_b, p.sale_price_c, p.sale_price_d, p.cost_price, p.spec, p.color, p.barcode, p.allow_decimal_qty,
            c.name AS category_name, sup.name AS supplier_name, ${stockCol} AS stock${search.select}
     FROM product_items p
     LEFT JOIN product_categories c ON p.category_id = c.id AND c.deleted_at IS NULL
     LEFT JOIN supply_suppliers sup ON p.supplier_id = sup.id
     ${stockJoin}
     ${where}
     ORDER BY ${search.keyword ? 'search_rank ASC, ' : ''}p.name ASC, p.id ASC LIMIT ? OFFSET ?`,
    [...search.selectParams, ...stockParams, ...queryParams, ps, offset],
  )

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM product_items p
     LEFT JOIN product_categories c ON p.category_id = c.id AND c.deleted_at IS NULL
     ${stockJoin}
     ${where}`,
    [...stockParams, ...queryParams],
  )

  let expectedMap = new Map()
  let earliestDateMap = new Map()
  if (warehouseId && rows.length) {
    const exp = await getExpectedStock(pool, rows.map(r => ({ productId: Number(r.id), warehouseId: Number(warehouseId) })))
    expectedMap = exp.byPair
    for (const item of exp.supplyItems) {
      if (!item.expectedDate) continue
      const key = `${item.productId}:${item.warehouseId}`
      const ymd = item.expectedDate instanceof Date ? beijingTodayYmd(item.expectedDate) : String(item.expectedDate).slice(0, 10)
      const prev = earliestDateMap.get(key)
      if (!prev || ymd < prev) earliestDateMap.set(key, ymd)
    }
  }

  return {
    list: rows.map(r => {
      const key = warehouseId ? `${Number(r.id)}:${Number(warehouseId)}` : null
      return {
        id: r.id, code: r.code, name: r.name, barcode: r.barcode || null,
        ...(search.keyword ? { searchMatch: r.search_match || '' } : {}),
        skuCode: r.sku_code || null, articleNumber: r.article_number || null,
        categoryId:   r.category_id   || null,
        categoryName: r.category_name || null,
        categoryPath: buildPath(r.category_id),
        supplierId: r.supplier_id || null, supplierName: r.supplier_name || null,
        unit: r.unit, spec: r.spec || null, color: r.color || null,
        salePrice: r.sale_price_a != null ? Number(r.sale_price_a) : (r.sale_price != null ? Number(r.sale_price) : null),
        salePriceA: r.sale_price_a != null ? Number(r.sale_price_a) : (r.sale_price != null ? Number(r.sale_price) : null),
        salePriceB: r.sale_price_b != null ? Number(r.sale_price_b) : null,
        salePriceC: r.sale_price_c != null ? Number(r.sale_price_c) : null,
        salePriceD: r.sale_price_d != null ? Number(r.sale_price_d) : null,
        costPrice: r.cost_price != null ? Number(r.cost_price) : null,
        // 商品选择器据此标出「只能整数」的商品（迁移 254）
        allowDecimalQty: r.allow_decimal_qty == null ? true : Number(r.allow_decimal_qty) === 1,
        stock: Number(r.stock),
        inTransitQty: key ? Number(expectedMap.get(key) || 0) : 0,
        earliestExpectedDate: key ? (earliestDateMap.get(key) || null) : null,
      }
    }),
    pagination: { page: currentPage, pageSize: ps, total },
  }
}

// ─── 商品 ────────────────────────────────────────────────────────────────────

function fmtProduct(row) {
  return {
    id: row.id, code: row.code, name: row.name,
    skuCode: row.sku_code || null, articleNumber: row.article_number || null,
    categoryId: row.category_id, categoryName: row.category_name||null,
    supplierId: row.supplier_id || null, supplierName: row.supplier_name || null,
    unit: row.unit, spec: row.spec, color: row.color || null, barcode: row.barcode,
    costPrice: row.cost_price != null ? Number(row.cost_price) : null,
    avgCost: row.avg_cost != null ? Number(row.avg_cost) : null,
    salePrice: row.sale_price_a != null ? Number(row.sale_price_a) : (row.sale_price != null ? Number(row.sale_price) : null),
    salePriceA: row.sale_price_a != null ? Number(row.sale_price_a) : (row.sale_price != null ? Number(row.sale_price) : null),
    salePriceB: row.sale_price_b != null ? Number(row.sale_price_b) : null,
    salePriceC: row.sale_price_c != null ? Number(row.sale_price_c) : null,
    salePriceD: row.sale_price_d != null ? Number(row.sale_price_d) : null,
    // 迁移 254：默认允许小数；只有显式关掉开关的商品才要求整数数量
    allowDecimalQty: row.allow_decimal_qty == null ? true : Number(row.allow_decimal_qty) === 1,
    safetyStock: row.safety_stock != null ? Number(row.safety_stock) : null,
    reorderPoint: row.reorder_point != null ? Number(row.reorder_point) : null,
    remark: row.remark, isActive: !!row.is_active, createdAt: row.created_at,
    // 编辑乐观锁（迁移 264）：编辑页必须原样回传，过期即 409
    revision: Number(row.revision ?? 1),
  }
}

/**
 * 批量取商品的数量小数策略（迁移 254），供前端数量输入框联动 step。
 * 与 allow_decimal_qty 同口径：NULL 视作允许。商品不存在则不出现在结果里，
 * 前端按「允许」兜底——查询失败不该让用户填不了数量。
 */
async function findQtyPolicies(ids) {
  const list = [...new Set((ids || []).map(Number).filter(Number.isInteger))]
  if (!list.length) return []
  const [rows] = await pool.query(
    'SELECT id, allow_decimal_qty FROM product_items WHERE id IN (?) AND deleted_at IS NULL',
    [list],
  )
  return rows.map((row) => ({
    id: Number(row.id),
    allowDecimal: row.allow_decimal_qty == null ? true : Number(row.allow_decimal_qty) === 1,
  }))
}

async function assertProductDeletable(id) {
  const checks = [
    ['sale_order_items', 'SELECT 1 FROM sale_order_items WHERE product_id=? LIMIT 1'],
    ['purchase_order_items', 'SELECT 1 FROM purchase_order_items WHERE product_id=? LIMIT 1'],
    ['warehouse_task_items', 'SELECT 1 FROM warehouse_task_items WHERE product_id=? LIMIT 1'],
    ['inbound_task_items', 'SELECT 1 FROM inbound_task_items WHERE product_id=? LIMIT 1'],
    ['inventory_check_items', 'SELECT 1 FROM inventory_check_items WHERE product_id=? LIMIT 1'],
    ['purchase_return_items', 'SELECT 1 FROM purchase_return_items WHERE product_id=? LIMIT 1'],
    ['sale_return_items', 'SELECT 1 FROM sale_return_items WHERE product_id=? LIMIT 1'],
    ['package_items', 'SELECT 1 FROM package_items WHERE product_id=? LIMIT 1'],
    ['inventory_containers', 'SELECT 1 FROM inventory_containers WHERE product_id=? LIMIT 1'],
    ['inventory_stock', 'SELECT 1 FROM inventory_stock WHERE product_id=? LIMIT 1'],
    ['inventory_logs', 'SELECT 1 FROM inventory_logs WHERE product_id=? LIMIT 1'],
    ['scan_logs', 'SELECT 1 FROM scan_logs WHERE product_id=? LIMIT 1'],
    ['price_change_requests', 'SELECT 1 FROM price_change_requests WHERE product_id=? LIMIT 1'],
    ['demand_forecasts', 'SELECT 1 FROM demand_forecasts WHERE product_id=? LIMIT 1'],
    ['product_price_history', 'SELECT 1 FROM product_price_history WHERE product_id=? LIMIT 1'],
  ]
  for (const [, sql] of checks) {
    const [rows] = await pool.query(sql, [id])
    if (rows[0]) {
      throw new AppError('商品已被业务单据、库存或任务引用，禁止删除；请改为停用', 409)
    }
  }
}

function productListQuery({ keyword, categoryId, status, supplierId, minPrice, maxPrice }) {
  const conds = ['p.deleted_at IS NULL']
  const params = []
  const search = productSearch(keyword, 'p')
  if (search.keyword) {
    conds.push(search.where)
    params.push(...search.whereParams)
  }
  if (categoryId) { conds.push('p.category_id = ?'); params.push(categoryId) }
  // 启用状态（is_active）：'1' 启用 / '0' 停用
  if (status === '1' || status === '0') { conds.push('p.is_active = ?'); params.push(status) }
  if (supplierId) { conds.push('p.supplier_id = ?'); params.push(supplierId) }
  const priceExpr = 'COALESCE(p.sale_price_a, p.sale_price)'
  if (minPrice != null && minPrice !== '') { conds.push(`${priceExpr} >= ?`); params.push(Number(minPrice)) }
  if (maxPrice != null && maxPrice !== '') { conds.push(`${priceExpr} <= ?`); params.push(Number(maxPrice)) }
  const where = conds.join(' AND ')
  const source = `FROM product_items p LEFT JOIN product_categories c ON p.category_id=c.id
     LEFT JOIN supply_suppliers s ON p.supplier_id=s.id
     WHERE ${where} ORDER BY ${search.keyword ? 'search_rank ASC, ' : ''}p.created_at DESC, p.id DESC`
  return { search, params, where, source }
}

async function findAll({ page=1, pageSize=20, keyword='', categoryId=null, status='', supplierId=null, minPrice=null, maxPrice=null } = {}) {
  // clamp：防止 pageSize=99999 全表拉取（此前手写 offset 无上限）
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const { search, params, where, source } = productListQuery({ keyword, categoryId, status, supplierId, minPrice, maxPrice })
  const [rows] = await pool.query(
    `SELECT p.*, c.name AS category_name, s.name AS supplier_name${search.select}
     ${source} LIMIT ? OFFSET ?`,
    [...search.selectParams, ...params, ps, offset],
  )

  const [[{total}]] = await pool.query(
    `SELECT COUNT(*) AS total FROM product_items p WHERE ${where}`,
    params,
  )
  const list = rows.map(row => ({ ...fmtProduct(row), ...(search.keyword ? { searchMatch: row.search_match || '' } : {}) }))
  // 批量带出计量单位（文档03 Phase1 只读展示），一次查询避免 N+1
  if (list.length) {
    const ids = list.map(p => p.id)
    const [uRows] = await pool.query(
      `SELECT product_id, unit_name, conversion_rate, is_base FROM product_units
       WHERE product_id IN (${ids.map(() => '?').join(',')}) ORDER BY is_base DESC, sort_order ASC, id ASC`,
      ids,
    )
    const byProduct = {}
    for (const u of uRows) (byProduct[u.product_id] ||= []).push({ unitName: u.unit_name, conversionRate: Number(u.conversion_rate), isBase: Number(u.is_base) === 1 })
    list.forEach(p => { p.units = byProduct[p.id] || [] })
  }
  return { list, pagination: { page: currentPage, pageSize: ps, total } }
}

// 导出只取主单位与表格所需字段。计数和明细共用只读快照，超限时不读取明细。
async function findForExport(query = {}) {
  const { search, params, where, source } = productListQuery(query)
  const limit = EXPORT_MAX_ROWS + 1
  const records = await withExportSnapshot(pool, async conn => {
    const [[count]] = await conn.query(
      `SELECT COUNT(*) AS total FROM (SELECT p.id FROM product_items p WHERE ${where} LIMIT ?) AS bounded`,
      [...params, limit],
    )
    const total = Number(count?.total)
    assertExportLimit(total)
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new AppError('导出期间数据发生变化，请重新导出', 409, 'EXPORT_DATA_CHANGED')
    }
    const [rows] = await conn.query(
      `SELECT p.id, p.code, p.sku_code, p.name, p.unit, p.article_number, p.spec, p.color, p.barcode,
              p.cost_price, p.sale_price, p.sale_price_a, p.sale_price_b, p.sale_price_c, p.sale_price_d,
              p.is_active, p.remark, c.name AS category_name, s.name AS supplier_name${search.select}
         ${source} LIMIT ?`,
      [...search.selectParams, ...params, limit],
    )
    assertExportLimit(rows.length)
    if (rows.length !== total || new Set(rows.map(row => String(row.id))).size !== total) {
      throw new AppError('导出期间数据发生变化，请重新导出', 409, 'EXPORT_DATA_CHANGED')
    }
    return rows
  })
  return records.map(fmtProduct)
}

async function findAllActive() {
  const [rows] = await pool.query(
    'SELECT id,code,name,unit,spec FROM product_items WHERE deleted_at IS NULL AND is_active=1 ORDER BY name ASC',
  )
  return rows
}

async function findById(id) {
  const [rows] = await pool.query(
    `SELECT p.*, c.name AS category_name, s.name AS supplier_name,
            sp.safety_stock, sp.reorder_point
     FROM product_items p
     LEFT JOIN product_categories c ON p.category_id=c.id
     LEFT JOIN supply_suppliers s ON p.supplier_id=s.id
     LEFT JOIN product_stock_policies sp ON sp.product_id=p.id AND sp.warehouse_id=0
     WHERE p.id=? AND p.deleted_at IS NULL`, [id],
  )
  if (!rows[0]) throw new AppError('商品不存在',404)
  const product = fmtProduct(rows[0])
  // §18 可见性修复（2026-09-27）：**只读**暴露标签使用的原始 `product_items.sale_price`。
  // 与既有 `salePrice`（= 价格A）**并存**且不改变后者含义。
  // 写入面的准确表述（勿简写成"只由审批写"）：**新建时按价格A初始化**（见 create），
  // **普通商品编辑不再写它**（见 update 的方案三止血），**改价审批**（price-change 的 `sale` 类型）
  // 可把它调整成与 A 不同的值。仅详情返回，列表/Finder 契约不变；**不提供任何写入入口**。
  product.labelSalePrice = rows[0].sale_price != null ? Number(rows[0].sale_price) : null
  product.units = await loadProductUnits(id)   // 计量单位列表（基本单位在前），供表单回显与前端换算展示
  return product
}

async function create({ name, categoryId, supplierId, unit, spec, color, barcode, costPrice, remark, skuCode, articleNumber, salePriceA, salePriceB, salePriceC, salePriceD, safetyStock, reorderPoint, units, allowDecimalQty }, { scopeWarehouseIds } = {}) {
  assertDefaultStockPolicyWriteScope({ safetyStock, reorderPoint }, scopeWarehouseIds)
  const { normalizedBarcode, normalizedCost } = await validateProductPayload({ name, categoryId, barcode, costPrice })
  const normalizedUnits = validateUnits(unit, units)   // 纯校验，任何非法输入在建单前就抛错
  const generatedArticle = articleNumber || null   // 供应商型号（供应商给的型号，人工填；缺失即 NULL，不再随机生成）
  const rates = await loadPriceRates(pool)
  const auto = computeTierPrices(normalizedCost, rates)
  const spA = salePriceA != null ? Number(salePriceA) : auto.salePriceA
  const spB = salePriceB != null ? Number(salePriceB) : auto.salePriceB
  const spC = salePriceC != null ? Number(salePriceC) : auto.salePriceC
  const spD = salePriceD != null ? Number(salePriceD) : auto.salePriceD
  const sp = spA // 售价默认取价格A
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockNewSupplier(conn, supplierId)
    // 编码/条码用「全局最大 +1」生成，本身带并发窗口（两个事务能读到同一个 MAX）。
    // 数据库级的兜底是迁移 252 加的活跃编码唯一键 `uk_product_items_code_active`；
    // 真正的撞号在这里换号重试一次，而不是把「数据已存在，请勿重复提交」这种与真实原因
    // 无关的报错甩给用户（2026-09-18 审计 [16]）。取号也从事务外挪进事务内，顺序更合理。
    let code = null
    let generatedSku = null
    let generatedBarcode = null
    let insertId = null
    for (let attempt = 0; attempt < 2 && insertId == null; attempt++) {
      code = await generateMasterCode(conn, 'P', 'product_items')
      generatedSku = skuCode || await generateMasterCode(conn, 'SKU', 'product_items', 'sku_code')
      generatedBarcode = normalizedBarcode || await generateMasterCode(conn, 'BC', 'product_items', 'barcode')
      try {
        const [r] = await conn.query(
          `INSERT INTO product_items (code,sku_code,article_number,name,category_id,supplier_id,unit,spec,color,barcode,cost_price,sale_price,sale_price_a,sale_price_b,sale_price_c,sale_price_d,remark,allow_decimal_qty)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [code, generatedSku, generatedArticle, String(name).trim(), categoryId||null, supplierId, unit, spec, color, generatedBarcode, normalizedCost, sp, spA, spB, spC, spD, remark||null, allowDecimalQty === true ? 1 : 0],
        )
        insertId = r.insertId
      } catch (e) {
        // 只有编码/条码撞号才值得换号重试；用户显式传入 sku_code/barcode 造成的重复
        // 在第二次尝试里会同样失败，如实抛出。
        if (e.code !== 'ER_DUP_ENTRY' || attempt > 0) throw e
      }
    }
    await replaceProductUnits(conn, insertId, normalizedUnits)
    await upsertDefaultStockPolicy(conn, insertId, { safetyStock, reorderPoint }, scopeWarehouseIds)
    await conn.commit()
    return { id: insertId, code, skuCode: generatedSku, articleNumber: generatedArticle }
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function update(id, { name, categoryId, supplierId, unit, spec, color, barcode, costPrice, remark, isActive, articleNumber, salePriceA, salePriceB, salePriceC, salePriceD, safetyStock, reorderPoint, units, allowDecimalQty, revision, changeReason }, operator = null, requestKey = null, { scopeWarehouseIds } = {}) {
  assertDefaultStockPolicyWriteScope({ safetyStock, reorderPoint }, scopeWarehouseIds)
  normalizeReason(changeReason)
  const intent = arguments[1]
  // 事务外的校验与派生（不依赖商品当前行的价格快照，放在事务外以缩短持锁时间）
  const { normalizedBarcode, normalizedCost } = await validateProductPayload({ name, categoryId, barcode, costPrice, currentId: id })
  const normalizedUnits = validateUnits(unit, units)
  const rates = await loadPriceRates(pool)
  const auto = computeTierPrices(normalizedCost, rates)
  const spA = salePriceA != null ? Number(salePriceA) : auto.salePriceA
  const spB = salePriceB != null ? Number(salePriceB) : auto.salePriceB
  const spC = salePriceC != null ? Number(salePriceC) : auto.salePriceC
  const spD = salePriceD != null ? Number(salePriceD) : auto.salePriceD
  // 注意：这里**不再**把 `sale_price` 同步为 A（2026-09-27 §18 方案三 · 受控止血）。
  // `sale_price`（“销售价”，被标签变量 price 与库存估值回退使用）与 `sale_price_a`（等级 A）
  // 是两套存储契约；而改价审批的 `sale` 类型写的正是 `sale_price`。此前无条件 `sale_price = spA`，
  // 会让**任意一次普通商品编辑把已批准的销售价静默抹回 A**（已复现的数据丢失）。
  // 新建时仍按 A 初始化（见 create）——本处只保证编辑不再覆写它。
  const conn = await pool.getConnection()
  try {
    // All quantity writers take a current shared product lock. The exclusive
    // lock below waits for them. RC conflict reads then see their committed
    // facts without locking document/stock rows in a reverse lock order.
    if (allowDecimalQty === false) await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    // **当前值必须在事务内、加行锁读**（2026-09-27 收口，与审批侧 applyApprovedPrice 同范式）：
    // 旧价与「未传字段的继承」都要基于**写入瞬间**的真实值。此前用事务外的 findById 快照，
    // 并发两次手工改价会各自以同一个旧价写历史（旧价链断裂），继承字段也会沿用陈旧值；
    // 行锁同时把「手工改价」与「审批通过改价」串行化（两者锁同一商品行）。
    const [[current]] = await conn.query(
      `SELECT id, code, name, supplier_id, cost_price, sale_price, sale_price_a, sale_price_b, sale_price_c, sale_price_d, allow_decimal_qty, revision
         FROM product_items WHERE id=? AND deleted_at IS NULL FOR UPDATE`, [id],
    )
    if (!current) throw new AppError('商品不存在', 404)
    const action = `product.update.${Number(id)}`
    const requestFingerprint = await assertChangeRequest(conn, { requestKey, action, userId: operator?.userId, payload: intent })
    const requestState = await beginOperationRequest(conn, { requestKey, action, userId: operator?.userId })
    await bindChangeRequest(conn, requestState, requestFingerprint)
    if (requestState.replay) { if (operator) operator.changeAuditHandled = true; await conn.rollback(); return requestState.responseData }
    // **乐观锁**（2026-09-27，迁移 264）：编辑页必须回传它读取时看到的 `revision`。
    // 此前本函数无差别写 `cost_price` 与 `sale_price_a/b/c/d`，而表单**全量回传**打开时的旧值 ⇒
    // 别处刚生效的价格变更（含改价审批 cost/a/b/c/d）会被一次普通编辑**静默回退**（隔离库实测：
    // 审批后 cost 150→100、A 200→100）。这是**版本冲突校验**，不是请求键幂等。
    // 注意 `Number(null) === 0`：先判 null/undefined，再判整数，否则"没传"会被当成 0。
    // 注意：本函数第二参**已解构**，作用域里没有 `d`——必须用解构出来的 `revision` 本身。
    if (revision == null || !Number.isInteger(Number(revision))) {
      // 文案要点：**先复制草稿再刷新/更新**（刷新会重新加载页面，未复制的输入会丢）。
      // 只说明"缺少编辑版本信息"，不武断断言"版本过旧"——也可能是调用方漏传字段。
      throw new AppError('缺少编辑版本信息，本次修改未保存。请先复制需要保留的内容；浏览器请刷新加载新版，桌面端请更新后重新编辑。', 400, 'PRODUCT_REVISION_REQUIRED')
    }
    const clientRev = Number(revision)
    if (clientRev !== Number(current.revision)) {
      throw new AppError('该商品已被他人修改，请刷新后重新编辑', 409, 'PRODUCT_VERSION_CONFLICT')
    }
    // 老客户端不带这个字段时保持原值（取**锁内**值），不能把「没传」当成「关闭小数」。
    // 注意 NULL 的既定语义是**默认允许小数**（迁移 254）——这里读的是裸列，
    // 不能写成 `Number(col) ? 1 : 0`（NULL 会被当成 0 而关掉小数，属回归）。
    await lockNewSupplier(conn, supplierId, current.supplier_id)
    const allowDecimalFlag = allowDecimalQty === undefined
      ? (current.allow_decimal_qty == null || Number(current.allow_decimal_qty) === 1 ? 1 : 0)
      : (allowDecimalQty ? 1 : 0)
    if (allowDecimalFlag === 0 && (current.allow_decimal_qty == null || Number(current.allow_decimal_qty) === 1)) {
      await require('./products.quantity-policy').assertCanDisableDecimals(conn, Number(id), { safetyStock, reorderPoint })
    }
    const [upd] = await conn.query(
      `UPDATE product_items SET name=?,category_id=?,supplier_id=?,unit=?,spec=?,color=?,barcode=?,cost_price=?,sale_price_a=?,sale_price_b=?,sale_price_c=?,sale_price_d=?,remark=?,is_active=?,article_number=?,allow_decimal_qty=?, revision = revision + 1
       WHERE id=? AND revision=? AND deleted_at IS NULL`,
      [String(name).trim(), categoryId||null, supplierId, unit, spec, color, normalizedBarcode, normalizedCost, spA, spB, spC, spD, remark||null, isActive?1:0, articleNumber||null, allowDecimalFlag, id, clientRev],
    )
    // **affectedRows 是 CAS 的落地检查**：UPDATE 带 `AND revision = ?`，行锁 + 上面的 JS 预检之后
    // 版本不符**理论上不可达**，但 SQL 才是真正防线（前端预检只是给出更友好的 409）。
    // 同事务已持有 `FOR UPDATE` 行锁 ⇒ 并发的 softDelete 要么先于锁读完成（上面直接 404）、要么
    // 等本事务提交后才生效，故这里 affectedRows≠1 只可能落在**版本**上。
    if (upd.affectedRows !== 1) {
      throw new AppError('该商品已被他人修改，请刷新后重新编辑', 409, 'PRODUCT_VERSION_CONFLICT')
    }
    await replaceProductUnits(conn, id, normalizedUnits)
    await upsertDefaultStockPolicy(conn, id, { safetyStock, reorderPoint }, scopeWarehouseIds)
    // 价格变更历史（2026-08-22 功能：价格体系落地）——凡有价格列变化的写历史，可追溯。
    // 旧价一律取上面**锁内**读到的当前值，保证同一 price_type 的历史是连贯的（old = 上一条 new）。
    // **不再包含 `sale`**：本函数已不修改 `sale_price`（方案三 · 止血管住覆写），
    // 若仍按 `[current.sale_price, spA]` 写历史，在两者不同值时就会记一条“sale 变成 A”的
    // **虚假变更**（实际分文未动）。`sale_price` 的变更由改价审批（change_source='approval'）记录。
    // Read final DECIMAL values while retaining the product lock; input precision is not a second price fact.
    const [[finalPrice]] = await conn.query('SELECT cost_price,sale_price_a,sale_price_b,sale_price_c,sale_price_d FROM product_items WHERE id=?', [id])
    const priceFields = [
      ['a', current.sale_price_a, finalPrice.sale_price_a],
      ['b', current.sale_price_b, finalPrice.sale_price_b],
      ['c', current.sale_price_c, finalPrice.sale_price_c],
      ['d', current.sale_price_d, finalPrice.sale_price_d],
      ['cost', current.cost_price, finalPrice.cost_price],
    ]
    const changedPrices = priceFields.flatMap(([type,oldP,newP]) => {
      const oldV = oldP != null ? Number(oldP) : null, newV = newP != null ? Number(newP) : null
      return oldV === newV ? [] : [[id,current.code,current.name,type,oldV,newV,'manual',operator?.userId || null,operator?.realName || operator?.username || null,normalizeReason(changeReason)?.slice(0,255) || null]]
    })
    let priceHistoryIds = []
    if (changedPrices.length) {
      const [created] = await conn.query('INSERT INTO product_price_history (product_id,product_code,product_name,price_type,old_price,new_price,change_source,operator_id,operator_name,remark) VALUES ?', [changedPrices])
      // The product row remains locked: all supported price writers serialize on it. Do not assume an auto-increment step of 1.
      const [history] = await conn.query("SELECT id,price_type FROM product_price_history WHERE product_id=? AND id>=? AND change_source='manual' ORDER BY id", [id,created.insertId])
      if (history.length !== changedPrices.length || new Set(history.map(row => row.price_type)).size !== changedPrices.length || history.some(row => !changedPrices.some(change => change[3] === row.price_type))) throw new AppError('本次价格历史关联不完整，修改已回滚',500,'PRODUCT_PRICE_HISTORY_LINK_INVALID')
      priceHistoryIds = history.map(row => Number(row.id))
    }
    if (operator) operator.changeAuditHandled = true
    if (priceHistoryIds.length) await appendChangeAudit(conn, { documentType: 'product', documentId: id, title: '修改商品价格', operator, reason: changeReason, kind: 'price_history_refs', requestState, context: { phase: 'product_price_update', productId: id, requestFingerprint, priceHistoryIds } })
    await completeOperationRequest(conn, requestState, { data: null, message: '更新成功', resourceType: 'product', resourceId: id })
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function softDelete(id) {
  await findById(id)
  await assertProductDeletable(id)
  await pool.query('UPDATE product_items SET deleted_at=NOW() WHERE id=? AND deleted_at IS NULL',[id])
}

async function enqueueLabel(id, { createdBy = null, scopeWarehouseIds = null } = {}) {
  await findById(id)
  const printJobs = require('../print-jobs/print-jobs.service')
  // 不传 jobUniqueKey：由打印域按「对象 + 时间窗」默认分桶去重（见 print-jobs.label-command）
  return printJobs.enqueueProductLabelJob({
    productId: id,
    createdBy,
    scopeWarehouseIds,
  })
}

/** 商品 360° 采销与库存总览：严格按仓库范围与各模块 VIEW 权限隔离，无权段返回空数组。 */
async function getSupplyOverview(id, { scopeWarehouseIds = null, canPurchase = false, canSale = false, canInventory = false } = {}) {
  const product = await findById(id)
  const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
  const { getExtraSupplyDemandByPairs } = require('../../utils/supplyDemandProjection')
  const whScope = scopeFilter(scopeWarehouseIds, 'w.id')
  const [whRows] = await pool.query(
    `SELECT w.id, w.name FROM inventory_warehouses w WHERE w.deleted_at IS NULL AND w.is_active = 1${whScope.sql} ORDER BY w.id ASC`,
    whScope.params,
  )
  const pairs = whRows.map(w => ({ productId: Number(id), warehouseId: Number(w.id) }))
  let stockRows = []
  let expected = { byPair: new Map(), boundByPair: new Map() }
  let extra = { transferInByPair: new Map(), returnPendingByPair: new Map(), prDemandByPair: new Map(), transferOutDemandByPair: new Map() }
  if (pairs.length && (canInventory || canPurchase || canSale)) {
    const inventoryDisplayProjectionSql = getInventoryDisplayProjectionSql()
    const [stRes, expRes, extraRes] = await Promise.all([
      canInventory
        ? pool.query(
          `SELECT ip.warehouse_id, ip.quantity, ip.reserved FROM ${inventoryDisplayProjectionSql} ip WHERE ip.product_id = ? AND ip.warehouse_id IN (?)`,
          [id, whRows.map(w => Number(w.id))],
        )
        : Promise.resolve([[]]),
      (canInventory || canPurchase) ? getExpectedStock(pool, pairs, { includePendingApproval: true }) : Promise.resolve({ byPair: new Map(), boundByPair: new Map() }),
      (canInventory || canPurchase) ? getExtraSupplyDemandByPairs(pool, pairs) : Promise.resolve(extra),
    ])
    stockRows = stRes[0]
    expected = expRes
    extra = extraRes
  }

  let saleDemandRows = []
  let pendingSales = []
  if (canSale && whRows.length) {
    const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
    const whIds = whRows.map(w => Number(w.id))
    const [[demRows], [soRows]] = await Promise.all([
      pool.query(
        `SELECT COALESCE(soi.warehouse_id, so.warehouse_id) AS warehouse_id,
                COALESCE(SUM(GREATEST(0, soi.quantity - soi.shipped_qty)), 0) AS demand_qty
           FROM sale_order_items soi
           JOIN sale_orders so ON so.id = soi.order_id AND so.deleted_at IS NULL AND so.status IN (1, 2, 3, 6)
          WHERE soi.product_id = ? AND COALESCE(soi.warehouse_id, so.warehouse_id) IN (?)${soScope.sql}
          GROUP BY COALESCE(soi.warehouse_id, so.warehouse_id)`,
        [id, whIds, ...soScope.params],
      ),
      pool.query(
        `SELECT so.id, so.order_no, so.customer_name, so.status,
                COALESCE(soi.warehouse_id, so.warehouse_id) AS warehouse_id,
                COALESCE(soi.warehouse_name, so.warehouse_name) AS warehouse_name,
                soi.quantity, soi.reserved_qty, soi.shipped_qty, soi.unit_price,
                COALESCE(dc.promised_date, dh.promised_date) AS promised_date, so.created_at
           FROM sale_order_items soi
           JOIN sale_orders so ON so.id = soi.order_id AND so.deleted_at IS NULL AND so.status IN (1, 2, 3, 6)
           LEFT JOIN order_delivery_commitments dc ON dc.document_type='sale' AND dc.document_id=so.id AND dc.item_id=soi.id
           LEFT JOIN order_delivery_commitments dh ON dh.document_type='sale' AND dh.document_id=so.id AND dh.item_id=0
          WHERE soi.product_id = ? AND soi.quantity > soi.shipped_qty AND COALESCE(soi.warehouse_id, so.warehouse_id) IN (?)${soScope.sql}
          ORDER BY COALESCE(dc.promised_date, dh.promised_date) IS NULL, COALESCE(dc.promised_date, dh.promised_date) ASC, so.id DESC
          LIMIT 10`,
        [id, whIds, ...soScope.params],
      ),
    ])
    saleDemandRows = demRows
    pendingSales = soRows.map(r => ({
      id: Number(r.id),
      orderNo: r.order_no,
      customerName: r.customer_name,
      status: Number(r.status),
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name,
      quantity: Number(r.quantity),
      reservedQty: Number(r.reserved_qty || 0),
      shippedQty: Number(r.shipped_qty || 0),
      remainingQty: Math.max(0, Math.round((Number(r.quantity) - Number(r.shipped_qty || 0)) * 100) / 100),
      unitPrice: Number(r.unit_price || 0),
      promisedDate: r.promised_date ? (r.promised_date instanceof Date ? beijingTodayYmd(r.promised_date) : String(r.promised_date).slice(0, 10)) : null,
      createdAt: r.created_at,
    }))
  }

  let incomingPurchases = []
  if (canPurchase && whRows.length) {
    const poScope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
    const [poRows] = await pool.query(
      `SELECT po.id, po.order_no, po.supplier_name, po.warehouse_id, po.warehouse_name, po.status, po.expected_date,
              poi.quantity AS ordered_qty, poi.unit_price,
              COALESCE((
                SELECT SUM(iti.putaway_qty) FROM inbound_task_items iti JOIN inbound_tasks it ON it.id = iti.task_id
                 WHERE iti.purchase_item_id = poi.id AND it.deleted_at IS NULL AND it.status <> 5
              ), 0) AS putaway_qty,
              COALESCE((
                SELECT SUM(b.qty) FROM sale_order_expected_bindings b WHERE b.purchase_item_id = poi.id AND b.released_at IS NULL
              ), 0) AS bound_qty
         FROM purchase_order_items poi
         JOIN purchase_orders po ON po.id = poi.order_id AND po.deleted_at IS NULL AND po.status IN (2, 5)
        WHERE poi.product_id = ?${poScope.sql}
        HAVING ordered_qty > putaway_qty
        ORDER BY po.expected_date IS NULL, po.expected_date ASC, po.id DESC
        LIMIT 10`,
      [id, ...poScope.params],
    )
    incomingPurchases = poRows.map(r => ({
      id: Number(r.id),
      orderNo: r.order_no,
      supplierName: r.supplier_name,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name,
      status: Number(r.status),
      expectedDate: r.expected_date ? (r.expected_date instanceof Date ? beijingTodayYmd(r.expected_date) : String(r.expected_date).slice(0, 10)) : null,
      orderedQty: Number(r.ordered_qty),
      putawayQty: Number(r.putaway_qty || 0),
      openQty: Math.max(0, Math.round((Number(r.ordered_qty) - Number(r.putaway_qty || 0)) * 100) / 100),
      boundQty: Number(r.bound_qty || 0),
      unitPrice: Number(r.unit_price || 0),
    }))
  }

  const stockMap = new Map(stockRows.map(r => [Number(r.warehouse_id), { onHand: Number(r.quantity || 0), reserved: Number(r.reserved || 0) }]))
  const saleDemandMap = new Map(saleDemandRows.map(r => [Number(r.warehouse_id), Number(r.demand_qty || 0)]))
  const byWarehouse = whRows.map(w => {
    const wid = Number(w.id)
    const key = `${Number(id)}:${wid}`
    const st = stockMap.get(wid) || { onHand: 0, reserved: 0 }
    const poInTransit = (canInventory || canPurchase) ? Number(expected.byPair.get(key) || 0) : 0
    const transferInTransit = canInventory ? Number(extra.transferInByPair.get(key) || 0) : 0
    const returnPendingPutaway = canInventory ? Number(extra.returnPendingByPair.get(key) || 0) : 0
    const saleDemand = canSale ? (saleDemandMap.get(wid) || 0) : 0
    const purchaseReturnDemand = (canInventory || canPurchase) ? Number(extra.prDemandByPair.get(key) || 0) : 0
    return {
      warehouseId: wid,
      warehouseName: w.name,
      onHand: st.onHand,
      reserved: st.reserved,
      available: Math.max(0, Math.round((st.onHand - st.reserved) * 100) / 100),
      poInTransit,
      transferInTransit,
      returnPendingPutaway,
      inTransitTotal: Math.round((poInTransit + transferInTransit + returnPendingPutaway) * 100) / 100,
      saleDemand,
      purchaseReturnDemand,
    }
  }).filter(w => w.onHand > 0 || w.reserved > 0 || w.inTransitTotal > 0 || w.saleDemand > 0 || w.purchaseReturnDemand > 0)

  return {
    productId: Number(product.id),
    productCode: product.code,
    productName: product.name,
    unit: product.unit,
    costPrice: product.costPrice,
    avgCost: product.avgCost,
    permissions: { canInventory, canPurchase, canSale },
    byWarehouse,
    incomingPurchases,
    pendingSales,
  }
}

module.exports = {
  findQtyPolicies,
  findAll, findForExport, findAllActive, findById, create, update, softDelete,
  enqueueLabel,
  findForFinder,
  getSupplyOverview,
}
