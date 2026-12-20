const handlingGuards = require('./disposal.handling.target-guards')
/**
 * 呆滞库存处置单（P2-9）：建议 → 审批 → 处置。
 *
 * 状态机（documentStatusRules.inventoryDisposal）：1草稿 → 2待审批 → 3已批准 → 4已处置 / 5已驳回 / 6已取消。
 * 处置方式：1降价促销 2退货供应商 3报废。
 *
 * 建议来源：呆滞判定沿用 inventory.aging 的口径（某商品×某仓仍有在库，且最后一次出库距今 > staleDays，
 * 默认 90 天）。只读建议不做决策，由运营圈选生成处置单。
 *
 * 执行处置的库存语义（唯一库存事实源 = inventory_containers）：
 *   - 新独立单仅允许报废3；旧1/2保留历史，禁止直接扣库。报废走 adjustContainerStock(qty<0)
 *     FIFO 扣减容器 + syncStockFromContainers 刷新缓存，来源 disposal；
 *   - 报废是资产灭失，除扣库存外另落 disposal_scrapped 台账留痕（跨模块仍以容器与流水为账，台账只作审计）；
 *   - 处置一律走 ERP 端（决策权在运营，不在仓库现场），不建仓库任务、不走 PDA。
 */

const { pool } = require('../../config/db')
const { assertQtyPrecisionWith, assertQtyPrecision } = require('../../utils/qtyPrecision')  // 商品级数量精度开关（迁移 254）
const AppError = require('../../utils/AppError')
const { MOVE_TYPE, writeInventoryLog } = require('../../engine/inventoryEngine')
const { deductFromSpecificContainers, SOURCE_TYPE, lockStockDimension } = require('../../engine/containerEngine')
const { roundQty } = require('../../utils/unitConversion')
const { generateDailyCode } = require('../../utils/codeGenerator')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertStatusAction, DOCUMENT_STATUS_RULES } = require('../../constants/documentStatusRules')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { assertNotSelfApproval } = require('../../utils/selfApprove')
const { normalizePagination } = require('../../utils/pagination')
const { beginResourceOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { replayDisposal } = require('./disposal.receipt')
const { outboundScanIntent } = require('../warehouse-tasks/outbound-scan-intent')

const STATUS = DOCUMENT_STATUS_RULES.inventoryDisposal.statuses
const DISPOSE_TYPE_LABEL = { 1: '降价促销', 2: '退货供应商', 3: '报废' }

// 基本单位参考价：avg_cost → cost_price → sale_price，最后兜底0；不称成交价或纯成本。
const UNIT_VALUE_EXPR = 'COALESCE(NULLIF(p.avg_cost,0), NULLIF(p.cost_price,0), p.sale_price, 0)'
const VALUATION_BASIS_EXPR = `CASE WHEN NULLIF(p.avg_cost,0) IS NOT NULL THEN 'avg_cost'
  WHEN NULLIF(p.cost_price,0) IS NOT NULL THEN 'cost_price'
  WHEN p.sale_price IS NOT NULL THEN 'sale_price' ELSE 'none' END`
const VALUE_EXPR = `c.remaining_qty * ${UNIT_VALUE_EXPR}`

const genNo = conn => generateDailyCode(conn, 'DP', 'inventory_disposal_orders', 'disposal_no')

const fmtItem = r => ({
  id: r.id,
  productId: r.product_id,
  productCode: r.product_code,
  productName: r.product_name,
  unit: r.unit,
  articleNumber: r.article_number || null,
  spec: r.spec || null,
  color: r.color || null,
  quantity: Number(r.quantity),
  unitValue: Number(r.unit_value),
  value: Number(r.quantity) * Number(r.unit_value),
  disposeType: r.dispose_type,
  disposeTypeName: DISPOSE_TYPE_LABEL[r.dispose_type] || '未知',
  remark: r.remark,
})

const fmt = r => ({
  id: r.id,
  disposalNo: r.disposal_no,
  warehouseId: r.warehouse_id,
  warehouseName: r.warehouse_name,
  status: r.status,
  statusName: STATUS[r.status] || '未知',
  totalValue: Number(r.total_value),
  remark: r.remark,
  operatorId: r.operator_id,
  operatorName: r.operator_name,
  approvedBy: r.approved_by,
  approvedByName: r.approved_by_name,
  approvedAt: r.approved_at,
  rejectReason: r.reject_reason,
  disposedAt: r.disposed_at,
  createdAt: r.created_at,
})

/**
 * 呆滞建议（处置单数据源）：某商品×某仓仍有在库，且从未出库或最近出库距今超过 staleDays 个业务日历日。
 * 纯只读，不写、不 FOR UPDATE，接仓库数据权限。金额口径与库龄报表一致。
 */
async function getSuggestions({ page = 1, pageSize = 50, keyword = '', warehouseId = null, staleDays = 90, scopeWarehouseIds = null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const conds = ['c.status = 1', 'c.remaining_qty > 0', 'c.deleted_at IS NULL', 'p.deleted_at IS NULL']
  const params = []
  if (keyword) { conds.push('(p.code LIKE ? OR p.name LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`) }
  if (warehouseId) { conds.push('c.warehouse_id = ?'); params.push(warehouseId) }
  const scope = scopeFilter(scopeWarehouseIds, 'c.warehouse_id')
  const where = conds.join(' AND ') + scope.sql
  const whereParams = [...params, ...scope.params]

  const [rows] = await pool.query(
    `SELECT c.product_id, p.code AS product_code, p.name AS product_name, p.unit, p.avg_cost,
            p.article_number, p.spec, p.color,
            c.warehouse_id, w.name AS warehouse_name,
            SUM(c.remaining_qty) - COALESCE(MAX(st.reserved), 0) AS total_qty,
            MAX(${UNIT_VALUE_EXPR}) AS unit_value,
            SUM(c.remaining_qty) AS on_hand_qty,
            COALESCE(MAX(st.reserved), 0) AS reserved_qty,
            MAX(${VALUATION_BASIS_EXPR}) AS valuation_basis,
            SUM(${VALUE_EXPR}) AS total_value,
            MAX(lo.last_outbound_at) AS last_outbound_at
     FROM inventory_containers c
     JOIN product_items p        ON p.id = c.product_id AND p.deleted_at IS NULL
     JOIN inventory_warehouses w ON w.id = c.warehouse_id AND w.deleted_at IS NULL
     LEFT JOIN inventory_stock st ON st.product_id = c.product_id AND st.warehouse_id = c.warehouse_id
     LEFT JOIN (SELECT product_id, warehouse_id, MAX(created_at) AS last_outbound_at
                FROM inventory_logs WHERE type = 2 GROUP BY product_id, warehouse_id) lo
            ON lo.product_id = c.product_id AND lo.warehouse_id = c.warehouse_id
     WHERE ${where}
     GROUP BY c.product_id, p.code, p.name, p.unit, p.avg_cost, c.warehouse_id, w.name
     HAVING (SUM(c.remaining_qty) - COALESCE(MAX(st.reserved), 0)) > 0
        AND (MAX(lo.last_outbound_at) IS NULL OR DATEDIFF(NOW(), MAX(lo.last_outbound_at)) > ?)
     ORDER BY total_value DESC, c.product_id ASC, c.warehouse_id ASC LIMIT ? OFFSET ?`,
    [...whereParams, staleDays, ps, offset],
  )

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM (
       SELECT 1
       FROM inventory_containers c
       JOIN product_items p        ON p.id = c.product_id AND p.deleted_at IS NULL
       JOIN inventory_warehouses w ON w.id = c.warehouse_id AND w.deleted_at IS NULL
       LEFT JOIN inventory_stock st ON st.product_id = c.product_id AND st.warehouse_id = c.warehouse_id
       LEFT JOIN (SELECT product_id, warehouse_id, MAX(created_at) AS last_outbound_at
                  FROM inventory_logs WHERE type = 2 GROUP BY product_id, warehouse_id) lo
              ON lo.product_id = c.product_id AND lo.warehouse_id = c.warehouse_id
       WHERE ${where}
       GROUP BY c.product_id, c.warehouse_id
       HAVING (SUM(c.remaining_qty) - COALESCE(MAX(st.reserved), 0)) > 0
          AND (MAX(lo.last_outbound_at) IS NULL OR DATEDIFF(NOW(), MAX(lo.last_outbound_at)) > ?)
     ) t`,
    [...whereParams, staleDays],
  )

  const list = rows.map(r => ({
    productId: r.product_id,
    productCode: r.product_code,
    productName: r.product_name,
    unit: r.unit,
    articleNumber: r.article_number || null,
    spec: r.spec || null,
    color: r.color || null,
    warehouseId: r.warehouse_id,
    warehouseName: r.warehouse_name,
    totalQty: Number(r.total_qty),
    onHandQty: Number(r.on_hand_qty),
    reservedQty: Number(r.reserved_qty),
    valuationBasis: r.valuation_basis,
    unitValue: Number(r.unit_value),
    totalValue: Number(r.total_value),
    lastOutboundAt: r.last_outbound_at,
    avgCost: Number(r.avg_cost || 0),
  }))
  return { list, pagination: { page: currentPage, pageSize: ps, total }, staleDays: Number(staleDays) }
}

// 调用方从已核仓库范围的报废来源取得 productId，不接受用户另传商品或价格。
async function getScrapValuation(productId) {
  const [[product]] = await pool.query(
    `SELECT ${UNIT_VALUE_EXPR} AS unit_value, ${VALUATION_BASIS_EXPR} AS valuation_basis
       FROM product_items p WHERE p.id = ? AND p.deleted_at IS NULL AND p.is_active = 1`,
    [productId],
  )
  return product ? { unitValue: Number(product.unit_value), basis: product.valuation_basis } : null
}

async function findAll({ page = 1, pageSize = 20, keyword = '', status = null, warehouseId = null, startDate = '', endDate = '', scopeWarehouseIds = null }) {
  const { page: currentPage, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const like = `%${keyword}%`
  const scope = scopeFilter(scopeWarehouseIds, 'warehouse_id')
  const conds = ['deleted_at IS NULL']
  const params = []
  if (status) { conds.push('status = ?'); params.push(status) }
  if (warehouseId) { conds.push('warehouse_id = ?'); params.push(warehouseId) }
  if (startDate) { conds.push('created_at >= ?'); params.push(`${startDate} 00:00:00`) }
  if (endDate) { conds.push('created_at <= ?'); params.push(`${endDate} 23:59:59`) }
  conds.push('(disposal_no LIKE ? OR warehouse_name LIKE ?)')
  params.push(like, like)
  if (scope.sql) { conds.push(scope.sql.replace(/^ AND\s*/, '')); params.push(...scope.params) }
  const where = conds.join(' AND ')

  const [rows] = await pool.query(
    `SELECT * FROM inventory_disposal_orders WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM inventory_disposal_orders WHERE ${where}`,
    params,
  )
  return { list: rows.map(fmt), pagination: { page: currentPage, pageSize: ps, total } }
}

async function findById(id, scopeWarehouseIds = null) {
  const [rows] = await pool.query('SELECT * FROM inventory_disposal_orders WHERE id=? AND deleted_at IS NULL', [id])
  if (!rows[0]) throw new AppError('处置单不存在', 404)
  assertInScope(scopeWarehouseIds, rows[0].warehouse_id, '处置单')
  const disposal = fmt(rows[0])
  const [items] = await pool.query(
    `SELECT idi.*, p.article_number, p.spec, p.color
       FROM inventory_disposal_items idi
       JOIN product_items p ON p.id = idi.product_id
      WHERE idi.disposal_id=? ORDER BY idi.id ASC`, [id],
  )
  disposal.items = items.map(fmtItem)
  return disposal
}

/** 校验明细：商品存在、数量>0、处置方式合法、数量不超过当前可用库存 */
function assertValidItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw new AppError('至少添加一条处置明细', 400)
  const seen = new Set()
  for (const it of items) {
    const productId = Number(it?.productId)
    const quantity = Number(it?.quantity)
    const disposeType = Number(it?.disposeType)
    if (!Number.isInteger(productId) || productId <= 0) throw new AppError('明细商品无效', 400)
    const key = `${productId}`
    if (seen.has(key)) throw new AppError('同一商品只能添加一条处置明细', 400)
    seen.add(key)
    if (!Number.isFinite(quantity) || quantity <= 0) throw new AppError('处置数量必须大于 0', 400)
    if (disposeType !== 3) throw new AppError('新独立处理单仅支持报废；促销与退供应商请走正常业务入口', 400, 'DISPOSAL_SCRAP_ONLY')
  }
}

/** 分类只能使用锁头后的完整当前明细，不JOIN主档或按旧软删字段丢行。 */
async function lockScrapItems(conn, id) {
  const [items] = await conn.query('SELECT * FROM inventory_disposal_items WHERE disposal_id=? ORDER BY id ASC FOR UPDATE', [id])
  if (!items.length || items.some(item => Number(item.dispose_type) !== 3)) {
    throw new AppError('本单含旧处理方式或明细异常，不能提交、批准或直接扣库；草稿/待审可沿原取消、驳回，已批准旧单须签认核对', 409, 'DISPOSAL_SCRAP_ONLY')
  }
  return items
}

/** 新建报废草稿。保存本次基本单位参考价快照，不把销售参考价称成本或成交价。 */
async function create({ warehouseId, remark, items, operator, scopeWarehouseIds = null, requestKey, disposalSource, disposalSourceAuthorized = false }) {
  assertInScope(scopeWarehouseIds, warehouseId, '处置单')
  assertValidItems(items)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const handling = disposalSource !== undefined ? require('./disposal.handling.targets') : null
    const handlingContext = handling ? await handling.prepare(conn, { reference: disposalSource, type: 'inventory_disposal', authorized: disposalSourceAuthorized,
      payload: { warehouseId, remark, items, disposalSource }, requestKey, operator, scopeWarehouseIds }) : null
    if (handlingContext?.response) { await conn.rollback(); return handlingContext.response }
    const [[warehouse]] = await conn.query(
      'SELECT id, name FROM inventory_warehouses WHERE id=? AND deleted_at IS NULL AND is_active=1', [warehouseId],
    )
    if (!warehouse) throw new AppError('仓库不存在或已停用', 404)

    // 本次参考单价：avg_cost 优先，回落 cost_price / sale_price。
    const productIds = [...new Set(items.map(i => Number(i.productId)))]
    const [products] = await conn.query(
      `SELECT id, code, name, unit, allow_decimal_qty,
              ${UNIT_VALUE_EXPR} AS unit_value
         FROM product_items p
        WHERE id IN (${productIds.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY id FOR SHARE`,
      productIds,
    )
    const productMap = new Map(products.map(p => [Number(p.id), p]))
    for (const it of items) {
      if (!productMap.has(Number(it.productId))) throw new AppError('明细中存在无效或已删除的商品', 400)
    }

    if (handling) await handling.validateItems(conn, handlingContext, items.map(item => ({ ...item, unit: productMap.get(Number(item.productId)).unit })), warehouseId)
    const disposalNo = await genNo(conn)
    const [r] = await conn.query(
      `INSERT INTO inventory_disposal_orders
         (disposal_no, warehouse_id, warehouse_name, status, total_value, remark, operator_id, operator_name)
       VALUES (?,?,?,?,?,?,?,?)`,
      [disposalNo, warehouseId, warehouse.name, 1, 0, remark || null, operator.userId, operator.realName],
    )
    const disposalId = r.insertId
    let totalValue = 0
    const itemRows = []
    for (const it of items) {
      const p = productMap.get(Number(it.productId))
      const unitValue = Number(p.unit_value)
      const quantity = Number(it.quantity)
      // 「只能整数」的商品不得按小数录入处置数量（迁移 254）
      assertQtyPrecisionWith(
        { name: p.name, allowDecimal: p.allow_decimal_qty == null ? true : Number(p.allow_decimal_qty) === 1 },
        quantity,
        '处置数量',
      )
      totalValue += unitValue * quantity
      itemRows.push([disposalId, p.id, p.code, p.name, p.unit, quantity, unitValue, Number(it.disposeType), it.remark || null])
    }
    if (itemRows.length) {
      await conn.query(
        `INSERT INTO inventory_disposal_items
           (disposal_id, product_id, product_code, product_name, unit, quantity, unit_value, dispose_type, remark)
         VALUES ?`,
        [itemRows],
      )
    }
    await conn.query(
      'UPDATE inventory_disposal_orders SET total_value=? WHERE id=?', [totalValue, disposalId],
    )
    const result = { id: disposalId, disposalNo }
    if (handling) await handling.complete(conn, handlingContext, result)
    await conn.commit()
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 编辑草稿：整单替换明细（同盘点单 updateItems 语义）。提交后不可编辑 */
async function update(id, { warehouseId, remark, items }, scopeWarehouseIds = null) {
  assertValidItems(items)
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, warehouse_id, status, disposal_handling_link_id', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    const handlingLink = await handlingGuards.readLink(conn, row, 'inventory_disposal', scopeWarehouseIds)
    handlingGuards.assertEditable(handlingLink)
    assertStatusAction('inventoryDisposal', 'edit', row.status)
    await lockScrapItems(conn, id)
    if (Number(row.warehouse_id) !== Number(warehouseId)) throw new AppError('处置单仓库不可修改', 400)

    const productIds = [...new Set(items.map(i => Number(i.productId)))]
    const [products] = await conn.query(
      `SELECT id, code, name, unit, allow_decimal_qty,
              ${UNIT_VALUE_EXPR} AS unit_value
         FROM product_items p
        WHERE id IN (${productIds.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY id FOR SHARE`,
      productIds,
    )
    const productMap = new Map(products.map(p => [Number(p.id), p]))
    for (const it of items) {
      if (!productMap.has(Number(it.productId))) throw new AppError('明细中存在无效或已删除的商品', 400)
    }

    await conn.query('DELETE FROM inventory_disposal_items WHERE disposal_id=?', [id])
    let totalValue = 0
    const itemRows = []
    for (const it of items) {
      const p = productMap.get(Number(it.productId))
      const unitValue = Number(p.unit_value)
      const quantity = Number(it.quantity)
      // 「只能整数」的商品不得按小数录入处置数量（迁移 254）
      assertQtyPrecisionWith(
        { name: p.name, allowDecimal: p.allow_decimal_qty == null ? true : Number(p.allow_decimal_qty) === 1 },
        quantity,
        '处置数量',
      )
      totalValue += unitValue * quantity
      itemRows.push([id, p.id, p.code, p.name, p.unit, quantity, unitValue, Number(it.disposeType), it.remark || null])
    }
    if (itemRows.length) {
      await conn.query(
        `INSERT INTO inventory_disposal_items
           (disposal_id, product_id, product_code, product_name, unit, quantity, unit_value, dispose_type, remark)
         VALUES ?`,
        [itemRows],
      )
    }
    await conn.query(
      'UPDATE inventory_disposal_orders SET remark=?, total_value=? WHERE id=?',
      [remark || null, totalValue, id],
    )
    await conn.commit()
    return { id }
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 提交审批：草稿 → 待审批 */
async function submit(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, status, warehouse_id', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    const rule = assertStatusAction('inventoryDisposal', 'submit', row.status)
    await lockScrapItems(conn, id)
    await compareAndSetStatus(conn, {
      table: 'inventory_disposal_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '处置单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 审批通过：待审批 → 已批准 */
async function approve(id, operator, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, status, warehouse_id, operator_id', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    // 自行审批闸门（2026-09-18 审计 P2）：approve 是库存注销的唯一闸门，原先只做状态流转，
    // 持 create+approve+execute 的账号可单人完成「建单→提交→批准→执行」全流程，内控形同虚设。
    // 走统一 selfApprove（超管或显式开启 allow_self_approve 的账号可自批）。
    await assertNotSelfApproval(row.operator_id, operator?.userId, '不能审批自己提交的处置单，请由他人审批')
    const rule = assertStatusAction('inventoryDisposal', 'approve', row.status)
    await lockScrapItems(conn, id)
    await compareAndSetStatus(conn, {
      table: 'inventory_disposal_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '处置单',
    })
    await conn.query(
      'UPDATE inventory_disposal_orders SET approved_by=?, approved_by_name=?, approved_at=NOW() WHERE id=?',
      [operator.userId, operator.realName, id],
    )
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/** 驳回：待审批 → 已驳回 */
async function reject(id, { reason, operator }, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, status, warehouse_id, operator_id', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    // 驳回同样属于审批动作，一并与 approve 同闸门（否则可自建单→自驳回绕过留痕口径）
    await assertNotSelfApproval(row.operator_id, operator?.userId, '不能驳回自己提交的处置单，请由他人审批')
    const rule = assertStatusAction('inventoryDisposal', 'reject', row.status)
    await compareAndSetStatus(conn, {
      table: 'inventory_disposal_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '处置单',
    })
    await conn.query(
      'UPDATE inventory_disposal_orders SET reject_reason=?, approved_by=?, approved_by_name=?, approved_at=NOW() WHERE id=?',
      [reason || null, operator.userId, operator.realName, id],
    )
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/**
 * PDA 报废出库待办：仅返回已批准（status=3）、未转换旧单且全部明细均为报废(3)的本仓处置单（含明细）。
 */
async function listPendingForPda({ page = 1, pageSize = 100, scopeWarehouseIds = null } = {}) {
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize: Math.min(Math.max(Number(pageSize) || 100, 1), 200) })
  const scope = scopeFilter(scopeWarehouseIds, 'o.warehouse_id')
  const where = `o.deleted_at IS NULL AND o.status = 3${scope.sql}
    AND NOT EXISTS (SELECT 1 FROM inventory_disposal_conversions c WHERE c.original_disposal_id = o.id)
    AND EXISTS (SELECT 1 FROM inventory_disposal_items i WHERE i.disposal_id = o.id)
    AND NOT EXISTS (SELECT 1 FROM inventory_disposal_items i WHERE i.disposal_id = o.id AND i.dispose_type <> 3)`
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM inventory_disposal_orders o WHERE ${where}`, scope.params)
  const [rows] = await pool.query(
    `SELECT o.* FROM inventory_disposal_orders o WHERE ${where} ORDER BY o.approved_at ASC, o.id ASC LIMIT ? OFFSET ?`,
    [...scope.params, ps, offset],
  )
  const ids = rows.map(r => Number(r.id))
  const itemsByDisposal = new Map()
  if (ids.length) {
    const [itemRows] = await pool.query(
      'SELECT id, disposal_id, product_id, product_code, product_name, unit, quantity, dispose_type, remark FROM inventory_disposal_items WHERE disposal_id IN (?) ORDER BY id ASC',
      [ids],
    )
    for (const r of itemRows) {
      const did = Number(r.disposal_id)
      const arr = itemsByDisposal.get(did) || []
      arr.push({
        id: Number(r.id),
        disposalId: did,
        productId: Number(r.product_id),
        productCode: r.product_code || '',
        productName: r.product_name || '',
        unit: r.unit || '',
        quantity: Number(r.quantity),
        disposeType: Number(r.dispose_type),
        remark: r.remark || null,
      })
      itemsByDisposal.set(did, arr)
    }
  }
  return {
    list: rows.map(r => ({
      id: Number(r.id),
      disposalNo: r.disposal_no,
      warehouseId: Number(r.warehouse_id),
      warehouseName: r.warehouse_name || '',
      status: Number(r.status),
      statusName: STATUS[r.status] || String(r.status),
      remark: r.remark || null,
      approvedAt: r.approved_at || null,
      createdAt: r.created_at,
      items: itemsByDisposal.get(Number(r.id)) || [],
    })),
    total: Number(total),
    page: p,
    pageSize: ps,
  }
}

/**
 * 执行处置（仅限 PDA）：已批准 → 已处置。按 PDA 实扫来源箱码精准扣减容器 + 刷新缓存 + 写流水；
 * 报废行额外落 disposal_scrapped 台账与 inventory_disposal_scans 扫码留痕。整单一个事务，任一行失败整单回滚。
 */
async function dispose(id, operator, scopeWarehouseIds = null, requestKey = null, { scans = null, pdaWarehouseId = null, deviceId = null } = {}) {
  if (typeof requestKey !== 'string' || !requestKey.trim()) throw new AppError('报废执行必须携带原请求键', 400, 'REQUEST_KEY_REQUIRED')
  if (!Array.isArray(scans) || !scans.length) throw new AppError('报废出库必须由 PDA 逐箱扫描来源库存条码', 400, 'DISPOSAL_SCANS_REQUIRED')
  const conn = await pool.getConnection()
  let request, commitStarted = false
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, warehouse_id, warehouse_name, disposal_no, status', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    if (pdaWarehouseId != null && Number(pdaWarehouseId) !== Number(row.warehouse_id)) {
      throw new AppError('当前 PDA 设备绑定仓库与处置单仓库不一致，禁止跨仓报废', 403, 'PDA_WAREHOUSE_MISMATCH')
    }
    request = await beginResourceOperationRequest(conn, {
      requestKey, action: 'disposal.dispose', userId: operator.userId, resourceType: 'inventory_disposal',
      resourceId: id, intent: outboundScanIntent(scans),
    })
    if (request.replay) {
      const result = await replayDisposal(conn, request, id, scopeWarehouseIds)
      commitStarted = true
      await conn.commit()
      return result
    }
    const [[conversion]] = await conn.query('SELECT id FROM inventory_disposal_conversions WHERE original_disposal_id=? FOR SHARE', [id])
    if (conversion) throw new AppError('旧整单已签认处理来源，不可再独立执行，请沿各来源原业务处理', 409, 'DISPOSAL_ALREADY_CONVERTED')
    const rule = assertStatusAction('inventoryDisposal', 'dispose', row.status)
    const items = await lockScrapItems(conn, id)
    await assertQtyPrecision(conn, items.map(item => ({ productId: item.product_id, qty: item.quantity, label: '报废数量' })))

    const { assertQtyScale } = require('../../utils/qtyPrecision')
    const itemMap = new Map(items.map(it => [Number(it.id), it]))
    const scansByItem = new Map()
    const scanPrecisionChecks = []
    for (const s of scans) {
      const itemId = Number(s.itemId)
      const item = itemMap.get(itemId)
      if (!item) throw new AppError(`报废明细 #${itemId} 不属于本处置单`, 400)
      const rawQty = Number(s.qty)
      assertQtyScale(rawQty, '扫码报废数量')
      if (!(rawQty > 0)) throw new AppError('扫码报废数量必须大于 0', 400)
      scanPrecisionChecks.push({ productId: Number(item.product_id), qty: rawQty, label: '扫码报废数量' })
      const list = scansByItem.get(itemId) || []
      list.push({ containerId: Number(s.containerId), qty: roundQty(rawQty) })
      scansByItem.set(itemId, list)
    }
    await assertQtyPrecision(conn, scanPrecisionChecks)
    for (const item of items) {
      const itemScans = scansByItem.get(Number(item.id)) || []
      const scannedSum = roundQty(itemScans.reduce((acc, s) => acc + s.qty, 0))
      const expected = roundQty(Number(item.quantity))
      if (Math.abs(scannedSum - expected) > 1e-6) {
        throw new AppError(`商品「${item.product_name}」扫码报废数量 ${scannedSum} 与审批数量 ${expected} 不一致`, 400, 'DISPOSAL_SCAN_QTY_MISMATCH')
      }
    }

    // 统一加锁顺序：先按 product_id 升序取 inventory_stock 维度锁，再做容器扣减（与盘点提交同序，
    // 防止与出库/上架的「先 stock 后容器」顺序相反造成 ABBA 死锁，见 containerEngine.lockStockDimension 注释）。
    const lockProductIds = [...new Set(items.map(i => Number(i.product_id)))].sort((a, b) => a - b)
    for (const productId of lockProductIds) {
      await lockStockDimension(conn, productId, Number(row.warehouse_id))
    }

    // 读取报废执行时刻的纯不含税单位成本快照（永不回落 sale_price，专供会计 1901/1405 报废凭证使用）
    const [costRows] = lockProductIds.length
      ? await conn.query(
        `SELECT id, COALESCE(NULLIF(avg_cost, 0), NULLIF(cost_price, 0), 0) AS pure_unit_cost
           FROM product_items WHERE id IN (?) FOR SHARE`,
        [lockProductIds],
      )
      : [[]]
    const pureCostMap = new Map(costRows.map(r => [Number(r.id), Number(r.pure_unit_cost || 0)]))

    let disposedValue = 0
    const ledgerRows = []
    const scanInsertRows = []
    const printJobIds = []
    for (const item of items) {
      const { product_id, product_name, quantity, unit, unit_value, dispose_type } = item
      const unitCostSnapshot = pureCostMap.get(Number(product_id)) ?? 0
      const itemScans = scansByItem.get(Number(item.id)) || []
      const beforeAfter = await deductFromSpecificContainers(conn, {
        productId: product_id,
        productName: product_name,
        warehouseId: Number(row.warehouse_id),
        allocations: itemScans,
        respectReserved: true,
      })
      for (const d of beforeAfter.deducted) {
        scanInsertRows.push([
          id, Number(item.id), d.containerId, d.barcode, d.taken, d.remainingAfter,
          deviceId ?? null, operator?.userId ?? null, operator?.realName ?? null,
        ])
      }
      if (Array.isArray(beforeAfter.deducted) && beforeAfter.deducted.some((d) => Number(d.remainingAfter) > 0)) {
        const { enqueueQtyChangedContainerLabels } = require('../print-jobs/print-jobs.service')
        const printRes = await enqueueQtyChangedContainerLabels({
          conn,
          warehouseId: Number(row.warehouse_id),
          createdBy: operator?.userId ?? null,
          containers: beforeAfter.deducted
            .filter((d) => Number(d.remainingAfter) > 0)
            .map((d) => ({
              containerId: d.containerId,
              barcode: d.barcode,
              containerType: d.containerType,
              qty: d.remainingAfter,
              productName: product_name,
              requestPurpose: 'reprint',
              jobUniqueKey: `disposal_deduct_${id}_${d.containerId}`,
            })),
        })
        const createdPrintIds = Array.isArray(printRes?.printJobIds) ? printRes.printJobIds : (Array.isArray(printRes?.jobIds) ? printRes.jobIds : [])
        if (createdPrintIds.length) printJobIds.push(...createdPrintIds)
      }

      ledgerRows.push([id, row.disposal_no, product_id, item.product_code, product_name, unit,
        quantity, unit_value, unitCostSnapshot, Number(row.warehouse_id), row.warehouse_name,
        `${row.disposal_no} 报废`, operator.userId, operator.realName])

      disposedValue += Number(quantity) * Number(unit_value)

      // 写库存变动日志（与盘点盘亏同口径，type=2 出库方向）
      await writeInventoryLog(conn, {
        moveType: MOVE_TYPE.DISPOSAL,
        type: 2,
        productId: product_id,
        warehouseId: Number(row.warehouse_id),
        quantity: Number(quantity),
        beforeQty: beforeAfter.before,
        afterQty: beforeAfter.after,
        unitPrice: unitCostSnapshot,
        refType: 'disposal',
        refId: id,
        refNo: row.disposal_no,
        containerId: beforeAfter.primaryDeductContainerId,
        sourceType: SOURCE_TYPE.DISPOSAL,
        sourceRefId: id,
        remark: `${DISPOSE_TYPE_LABEL[dispose_type]} ${row.disposal_no}`,
        operatorId: operator.userId,
        operatorName: operator.realName,
      })
    }

    if (scanInsertRows.length) await conn.query(
      `INSERT INTO inventory_disposal_scans
       (disposal_id, disposal_item_id, container_id, barcode, qty, remaining_after, device_id, scanned_by, scanned_by_name) VALUES ?`,
      [scanInsertRows],
    )
    if (ledgerRows.length) await conn.query(
      `INSERT INTO disposal_scrapped
       (disposal_id, disposal_no, product_id, product_code, product_name, unit, quantity, unit_value, unit_cost_snapshot,
        warehouse_id, warehouse_name, remark, scrapped_by, scrapped_by_name) VALUES ?`, [ledgerRows])
    await compareAndSetStatus(conn, {
      table: 'inventory_disposal_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '处置单',
    })
    await conn.query(
      'UPDATE inventory_disposal_orders SET disposed_at=NOW() WHERE id=?', [id],
    )
    const result = { id, disposalNo: row.disposal_no, disposedValue, printJobIds }
    await completeOperationRequest(conn, request, { data: result, message: '报废完成', resourceType: 'inventory_disposal', resourceId: id })
    commitStarted = true
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const pid of lockProductIds) {
        notifyFulfillment('stock', `${pid}:${Number(row.warehouse_id)}`)
      }
    } catch { /* 履约刷新不阻断已提交的报废回执 */ }
    return result
  } catch (e) {
    let rolledBack = false
    try { await conn.rollback(); rolledBack = true } catch { /* 提交/回滚未知时保留原请求，不声称未执行 */ }
    if (rolledBack && request?.enabled && !request.replay && !commitStarted && e?.statusCode >= 400 && e.statusCode < 500) e.data = { ...e.data, disposalNotExecuted: true }
    throw e
  } finally {
    conn.release()
  }
}

/** 取消：草稿/待审批 → 已取消 */
async function cancel(id, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const row = await lockStatusRow(conn, { table: 'inventory_disposal_orders', id, columns: 'id, status, warehouse_id', entityName: '处置单' })
    assertInScope(scopeWarehouseIds, row.warehouse_id, '处置单')
    const rule = assertStatusAction('inventoryDisposal', 'cancel', row.status)
    await compareAndSetStatus(conn, {
      table: 'inventory_disposal_orders', id, fromStatus: rule.from, toStatus: rule.to, entityName: '处置单',
    })
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

module.exports = { getSuggestions, getScrapValuation, findAll, listPendingForPda, findById, create, update, submit, approve, reject, dispose, cancel }
