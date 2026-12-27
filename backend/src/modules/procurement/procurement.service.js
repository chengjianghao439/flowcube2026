const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { scopeFilter, assertInScope } = require('../../utils/warehouseScope')
const { lockStatusRow, compareAndSetStatus } = require('../../utils/statusTransition')
const { assertStatusAction } = require('../../constants/documentStatusRules')
const { beginOperationRequest, beginCreationOperationRequest, completeOperationRequest } = require('../../utils/operationRequest')
const { generateMasterCode } = require('../../utils/codeGenerator')
const { getProcurementPlan } = require('../inventory/inventory.procurement')
const purchaseService = require('../purchase/purchase.service')
const { purchaseEntryQuote } = require('../purchase/purchase.price-history')
const { lockPlanning, roundPurchase } = require('./procurement.planning')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { getPolicy } = require('./procurement.policies')
const { normalizePagination } = require('../../utils/pagination')
const { assertQtyScale, assertQtyPrecision } = require('../../utils/qtyPrecision')

const PLAN_STATUS = { DRAFT: 1, PARTIAL: 2, DONE: 3, VOID: 4 }
const PLAN_STATUS_NAME = { 1: '草稿', 2: '部分转采购', 3: '已完成', 4: '已作废' }
const ITEM_STATUS = { PENDING: 1, CONVERTED: 2, IGNORED: 3 }
const ITEM_STATUS_NAME = { 1: '待处理', 2: '已转采购', 3: '已忽略' }

function fmtPlan(r) {
  return {
    id: Number(r.id), code: r.code, name: r.name || null,
    horizonDays: Number(r.horizon_days), forecastMethod: r.forecast_method, forecastWindow: Number(r.forecast_window),
    defaultLeadTime: Number(r.default_lead_time),
    status: Number(r.status), statusName: PLAN_STATUS_NAME[Number(r.status)] || '',
    itemCount: Number(r.visible_item_count ?? r.item_count),
    operatorId: Number(r.operator_id), operatorName: r.operator_name || null,
    remark: r.remark || null, createdAt: r.created_at, updatedAt: r.updated_at,
  }
}

function visibleSupplySnapshot(raw, warehouses) {
  const snapshot = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!snapshot) return null
  if (!warehouses || snapshot.transferCandidates == null) return snapshot
  // 候选来源仓是按制单人当时的范围保存的，不能直接交给今天的查看人。
  const candidates = Array.isArray(snapshot.transferCandidates) ? snapshot.transferCandidates : []
  return { ...snapshot, transferCandidates: candidates.filter(c => warehouses.has(Number(c?.warehouseId))) }
}

function fmtItem(r, warehouses) {
  return {
    id: Number(r.id), planId: Number(r.plan_id),
    productId: Number(r.product_id), productCode: r.product_code, productName: r.product_name, unit: r.unit,
    articleNumber: r.article_number || null, spec: r.spec || null, color: r.color || null,
    warehouseId: Number(r.warehouse_id), warehouseName: r.warehouse_name,
    supplierId: r.supplier_id != null ? Number(r.supplier_id) : null, supplierName: r.supplier_name || null,
    adu: Number(r.adu), forecastDemand: Number(r.forecast_demand), safetyStock: Number(r.safety_stock),
    available: Number(r.available), inTransit: Number(r.in_transit), leadTimeDays: Number(r.lead_time_days),
    suggestedQty: Number(r.suggested_qty), adjustedQty: Number(r.adjusted_qty),
    expectedArrival: r.expected_arrival instanceof Date ? beijingTodayYmd(r.expected_arrival) : r.expected_arrival, status: Number(r.status), statusName: ITEM_STATUS_NAME[Number(r.status)] || '',
    supplySnapshot: visibleSupplySnapshot(r.supply_snapshot, warehouses),
    purchaseOrderId: r.visible_purchase_id != null ? Number(r.visible_purchase_id) : null,
    purchaseOrderNo: r.purchase_order_no || null,
  }
}

/**
 * 生成采购计划（文档 11 单据化）。复用 MVP 只读计算 getProcurementPlan 得出建议行，整批快照落库为单据。
 * 同事务规划锁后读取共享净需求；活跃计划与采购草稿参与覆盖，跨请求键也不重复生成。
 */
async function generatePlan({ window = 30, horizon = 30, warehouseId = null, name = null, defaultLeadTime = 7, forecastMethod = 'sma', remark = null, operator, requestKey, scopeWarehouseIds = null }) {
  // 目标仓若指定，须在数据权限内
  if (warehouseId) assertInScope(scopeWarehouseIds, warehouseId, '仓库')
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockPlanning(conn)
    const requestState = await beginCreationOperationRequest(conn, { requestKey, action: 'procurement.plan.generate', userId: operator?.userId ?? null, payload: { window, horizon, warehouseId, name, defaultLeadTime, forecastMethod, remark } })
    if (requestState.replay) {
      await require('./procurement.generate-receipt').assertGenerateReplay(conn, requestState, scopeWarehouseIds)
      await conn.rollback()
      return requestState.responseData
    }

    const { list, params } = await getProcurementPlan({ window, horizon, warehouseId, defaultLeadTime, scopeWarehouseIds, forecastMethod, includeCovered: false }, conn)
    if (!list.length) throw new AppError('当前需求已由库存、在途采购或已有计划覆盖，无需重复生成', 409)

    await assertQtyPrecision(conn, list.map(item => ({productId:item.productId,qty:item.suggestedQty,label:'计算后的采购计划数量'})))
    // 供应商来自需求快照。锁完商品后一次性复核原编号，避免生成时挂到已删除的档案。
    const supplierIds = [...new Set(list.map(item => item.supplierId).filter(id => id != null))].sort((a, b) => a - b)
    if (supplierIds.length) {
      const [suppliers] = await conn.query(
        'SELECT id FROM supply_suppliers WHERE id IN (?) AND deleted_at IS NULL ORDER BY id FOR SHARE',
        [supplierIds],
      )
      if (suppliers.length !== supplierIds.length) throw new AppError('供应商不存在，请刷新后重新生成采购计划', 404)
    }
    const code = await generateMasterCode(conn, 'PLAN', 'procurement_plans')
    const [r] = await conn.query(
      `INSERT INTO procurement_plans (code, name, horizon_days, forecast_method, forecast_window, default_lead_time, status, item_count, operator_id, operator_name, remark)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [code, name || null, params.horizon, params.forecastMethod, params.window, params.defaultLeadTime, PLAN_STATUS.DRAFT, list.length, operator.userId, operator.realName || null, remark || null],
    )
    const planId = r.insertId
    // 批量写入（2026-09-18）：此前每行 3 次往返（INSERT 明细 → UPDATE 补快照 → INSERT 预测），
    // 行数 = 待补货 SKU 数，一次生成可能有上百行。改为两条 `VALUES ?` 批量插入，往返降为 2 次；
    // supply_snapshot 直接在 INSERT 里带上，省掉「插入后再 UPDATE」那一轮。
    // 说明：这是全仓第一处 `VALUES ?` 批量插入（mysql2 把二维数组展开成多组值），
    // 已实测 MySQL 8.0.46 + mysql2 可用；**空数组会 ER_PARSE_ERROR**，所以必须先判长度。
    if (list.length) {
      await conn.query(
        `INSERT INTO procurement_plan_items
           (plan_id, product_id, warehouse_id, product_code, product_name, unit, warehouse_name, supplier_id, supplier_name,
            adu, forecast_demand, safety_stock, available, in_transit, lead_time_days, suggested_qty, adjusted_qty, expected_arrival, status, supply_snapshot)
         VALUES ?`,
        [list.map(it => [planId, it.productId, it.warehouseId, it.productCode, it.productName, it.unit, it.warehouseName, it.supplierId, it.supplierName,
          it.adu, it.forecastDemand, it.safetyStock, it.available, it.inTransit, it.leadTimeDays, it.suggestedQty, it.suggestedQty, it.expectedArrival, ITEM_STATUS.PENDING, JSON.stringify(it)])],
      )
      // 需求预测明细快照（文档11 Phase3）：每次生成落一份，供未来准确度评估（actual_sold 后回填）
      await conn.query(
        `INSERT INTO demand_forecasts (plan_id, warehouse_id, product_id, forecast_method, window_days, horizon_days, adu, forecast_demand)
         VALUES ?`,
        [list.map(it => [planId, it.warehouseId, it.productId, params.forecastMethod, params.window, params.horizon, it.adu, it.forecastDemand])],
      )
      // 采销需求溯源（procurement_demand_links）：记录触发本批计划行的在手未发销售单，转采购单后可双向溯源
      const [insertedItems] = await conn.query(
        'SELECT id, product_id, warehouse_id FROM procurement_plan_items WHERE plan_id = ? ORDER BY id',
        [planId],
      )
      const itemMap = new Map(insertedItems.map(row => [`${Number(row.product_id)}:${Number(row.warehouse_id)}`, Number(row.id)]))
      const dims = insertedItems.map(row => [Number(row.product_id), Number(row.warehouse_id)])
      if (dims.length) {
        const tuple = dims.map(() => '(?,?)').join(',')
        const [saleDemandRows] = await conn.query(
          `SELECT soi.order_id, soi.id AS item_id, soi.product_id, COALESCE(soi.warehouse_id, so.warehouse_id) AS warehouse_id,
                  GREATEST(0, soi.quantity - soi.shipped_qty) AS open_qty
             FROM sale_order_items soi
             JOIN sale_orders so ON so.id = soi.order_id
            WHERE so.deleted_at IS NULL AND so.status IN (1, 2, 3, 6) AND soi.quantity > soi.shipped_qty
              AND (soi.product_id, COALESCE(soi.warehouse_id, so.warehouse_id)) IN (${tuple})`,
          dims.flat(),
        )
        const demandLinkRows = saleDemandRows
          .map(sr => {
            const planItemId = itemMap.get(`${Number(sr.product_id)}:${Number(sr.warehouse_id)}`)
            if (!planItemId) return null
            return [planId, planItemId, null, Number(sr.order_id), Number(sr.item_id), Number(sr.product_id), Number(sr.warehouse_id), Number(sr.open_qty)]
          })
          .filter(Boolean)
        if (demandLinkRows.length) {
          await conn.query(
            `INSERT INTO procurement_demand_links
               (plan_id, plan_item_id, purchase_order_id, sale_order_id, sale_order_item_id, product_id, warehouse_id, demand_qty)
             VALUES ?`,
            [demandLinkRows],
          )
        }
      }
    }
    const result = { id: planId, code, itemCount: list.length }
    await completeOperationRequest(conn, requestState, { data: result, message: '采购计划已生成', resourceType: 'procurement_plan', resourceId: planId })
    await conn.commit()
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 计划头列表：只列在数据权限内（有≥1行落在 scope 仓库）的计划，分页 + 关键字。 */
async function listPlans({ page = 1, pageSize = 20, keyword = '', status = null, scopeWarehouseIds = null }) {
  const conds = ['pp.deleted_at IS NULL']
  const params = []
  if (keyword) { conds.push('(pp.code LIKE ? OR pp.name LIKE ?)'); params.push(`%${keyword}%`, `%${keyword}%`) }
  if (status != null) { conds.push('pp.status = ?'); params.push(Number(status)) }
  // 数据权限：限定为「至少有一行明细落在 scope 仓库」的计划（计划头本身跨仓，无单一仓库列）
  const scope = scopeFilter(scopeWarehouseIds, 'ppi.warehouse_id')
  if (scope.sql) {
    conds.push(`EXISTS (SELECT 1 FROM procurement_plan_items ppi WHERE ppi.plan_id = pp.id${scope.sql})`)
    params.push(...scope.params)
  }
  const where = conds.join(' AND ')
  const { page: p, pageSize: ps, offset } = normalizePagination({ page, pageSize })
  const visibleCount = scope.sql
    ? `, (SELECT COUNT(*) FROM procurement_plan_items ppi WHERE ppi.plan_id=pp.id${scope.sql}) AS visible_item_count`
    : ''
  const [rows] = await pool.query(
    `SELECT pp.*${visibleCount} FROM procurement_plans pp WHERE ${where} ORDER BY pp.id DESC LIMIT ? OFFSET ?`,
    [...scope.params, ...params, ps, offset],
  )
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM procurement_plans pp WHERE ${where}`, params)
  return { list: rows.map(fmtPlan), pagination: { page: p, pageSize: ps, total: Number(total) } }
}

async function getPlan(id, scopeWarehouseIds = null, { canSale = false } = {}) {
  const [[plan]] = await pool.query('SELECT * FROM procurement_plans WHERE id = ? AND deleted_at IS NULL', [id])
  if (!plan) throw new AppError('采购计划不存在', 404)
  // 明细按数据权限过滤（跨仓计划里，限权用户只看自己仓的行）
  const scope = scopeFilter(scopeWarehouseIds, 'ppi.warehouse_id')
  const warehouses = Array.isArray(scopeWarehouseIds) ? new Set(scopeWarehouseIds.map(Number)) : null
  const purchaseScope = scopeFilter(scopeWarehouseIds, 'po.warehouse_id')
  const [items] = await pool.query(
    `SELECT ppi.*, po.id AS visible_purchase_id, po.order_no AS purchase_order_no, p.article_number, p.spec, p.color, pol.entry_unit AS policy_entry_unit, COALESCE(pol.pack_multiple,0) AS policy_pack, COALESCE(pol.minimum_order_qty,0) AS policy_minimum, COALESCE(CASE WHEN pol.entry_unit=p.unit THEN 1 ELSE pu.conversion_rate END,1) AS policy_rate
       FROM procurement_plan_items ppi
       JOIN product_items p ON p.id = ppi.product_id
       LEFT JOIN purchase_orders po ON po.id = ppi.purchase_order_id AND po.deleted_at IS NULL${purchaseScope.sql}
       LEFT JOIN supplier_product_purchase_policies pol ON pol.product_id=ppi.product_id AND pol.supplier_id=ppi.supplier_id
       LEFT JOIN product_units pu ON pu.product_id=ppi.product_id AND pu.unit_name=pol.entry_unit
      WHERE ppi.plan_id = ?${scope.sql} ORDER BY ppi.suggested_qty DESC, ppi.id`,
    [...purchaseScope.params, id, ...scope.params],
  )
  if (!items.length && scopeWarehouseIds !== null) throw new AppError('无权查看该采购计划', 403)
  const itemIds = items.map(i => Number(i.id))
  const demandLinksByItem = new Map()
  if (canSale && itemIds.length) {
    const { saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
    const soScope = saleDocumentScopeFilter(scopeWarehouseIds, 'so.id')
    const [linkRows] = await pool.query(
      `SELECT l.plan_item_id, l.sale_order_id, SUM(l.demand_qty) AS demand_qty, so.order_no, so.customer_name, so.status
         FROM procurement_demand_links l
         JOIN sale_orders so ON so.id = l.sale_order_id AND so.deleted_at IS NULL
        WHERE l.plan_item_id IN (?)${soScope.sql}
        GROUP BY l.plan_item_id, l.sale_order_id, so.order_no, so.customer_name, so.status
        ORDER BY l.sale_order_id DESC`,
      [itemIds, ...soScope.params],
    )
    for (const lr of linkRows) {
      const key = Number(lr.plan_item_id)
      if (!demandLinksByItem.has(key)) demandLinksByItem.set(key, [])
      demandLinksByItem.get(key).push({
        saleOrderId: Number(lr.sale_order_id),
        orderNo: lr.order_no,
        customerName: lr.customer_name,
        status: Number(lr.status),
        demandQty: Number(lr.demand_qty),
      })
    }
  }
  const { list: live } = await getProcurementPlan({ window: plan.forecast_window, horizon: plan.horizon_days, defaultLeadTime: plan.default_lead_time, forecastMethod: plan.forecast_method, scopeWarehouseIds, excludePlanItemIds: items.filter(i => Number(i.status) === 1).map(i => Number(i.id)), includeAll: true })
  const liveMap = new Map(live.map(r => [r.id, r]))
  return { ...fmtPlan({ ...plan, visible_item_count: items.length }), items: items.map(r => {
    const current = liveMap.get(`${r.product_id}-${r.warehouse_id}`)
    const packMultiple = Number(r.policy_pack) * Number(r.policy_rate), minimumOrderQty = Number(r.policy_minimum) * Number(r.policy_rate)
    const suggestedQty = roundPurchase(current?.netRequirement || 0, packMultiple, minimumOrderQty)
    return { ...fmtItem(r, warehouses), demandSales: demandLinksByItem.get(Number(r.id)) || [], currentSupply: current ? { ...current, supplierId: r.supplier_id, supplierName: r.supplier_name, entryUnit: r.policy_entry_unit || r.unit, conversionRate: Number(r.policy_rate), packMultiple, minimumOrderQty, suggestedQty, excessQty: Math.round((suggestedQty - current.netRequirement) * 100) / 100 } : null }
  }) }
}

/** 改一行：调整量 / 补选供应商 / 忽略。仅草稿或部分转采购态可改；已转采购的行不可再改。 */
async function updatePlanItem(planId, itemId, { adjustedQty, supplierId, ignore }, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockPlanning(conn)
    const plan = await lockStatusRow(conn, { table: 'procurement_plans', id: planId, columns: 'id, code, status, forecast_window, horizon_days, forecast_method, default_lead_time', entityName: '采购计划' })
    assertStatusAction('procurementPlan', 'edit', plan.status)
    const [[item]] = await conn.query('SELECT * FROM procurement_plan_items WHERE id = ? AND plan_id = ? FOR UPDATE', [itemId, planId])
    if (!item) throw new AppError('计划明细不存在', 404)
    assertInScope(scopeWarehouseIds, item.warehouse_id, '计划明细')
    if (Number(item.status) === ITEM_STATUS.CONVERTED) throw new AppError('该行已转采购，不能再修改', 400)

    const sets = []
    const params = []
    if (adjustedQty != null) {
      assertQtyScale(adjustedQty, '调整数量')
      const q = Number(adjustedQty)
      if (!Number.isFinite(q) || q < 0) throw new AppError('调整数量不能为负', 400)
      await assertQtyPrecision(conn, [{ productId: item.product_id, qty: q, label: '调整数量' }])
      sets.push('adjusted_qty = ?'); params.push(q)
    }
    if (supplierId !== undefined) {
      const defaultLead = Math.max(0, Number(plan.default_lead_time ?? 7))
      const addDaysYmd = (days) => {
        const d = new Date(`${beijingTodayYmd()}T00:00:00+08:00`)
        d.setDate(d.getDate() + days)
        return beijingTodayYmd(d)
      }
      if (supplierId === null) {
        sets.push('supplier_id = NULL, supplier_name = NULL, lead_time_days = ?, expected_arrival = ?')
        params.push(defaultLead, addDaysYmd(defaultLead))
      } else {
        const [[sup]] = await conn.query('SELECT id, name, is_active, lead_time_days FROM supply_suppliers WHERE id = ? AND deleted_at IS NULL FOR SHARE', [Number(supplierId)])
        if (!sup) throw new AppError('供应商不存在', 404)
        if (!sup.is_active) throw new AppError('该供应商已停用', 400)
        const nextLead = Number(sup.lead_time_days) > 0 ? Number(sup.lead_time_days) : defaultLead
        sets.push('supplier_id = ?, supplier_name = ?, lead_time_days = ?, expected_arrival = ?')
        params.push(sup.id, sup.name, nextLead, addDaysYmd(nextLead))
      }
    }
    if (ignore != null) { sets.push('status = ?'); params.push(ignore ? ITEM_STATUS.IGNORED : ITEM_STATUS.PENDING) }
    if (!sets.length) throw new AppError('没有要修改的字段', 400)
    await conn.query(`UPDATE procurement_plan_items SET ${sets.join(', ')} WHERE id = ?`, [...params, itemId])
    const [[updated]] = await conn.query('SELECT * FROM procurement_plan_items WHERE id=?', [itemId])
    if (Number(updated.status) === ITEM_STATUS.PENDING && Number(updated.adjusted_qty) > 0) {
      await validatePlanSupply(conn, plan, [updated], scopeWarehouseIds, supplierId !== undefined && adjustedQty == null)
    }
    if (ignore != null) {
      const [[counts]] = await conn.query(
        `SELECT SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS pending_cnt,
                SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS converted_cnt
           FROM procurement_plan_items WHERE plan_id = ?`,
        [ITEM_STATUS.PENDING, ITEM_STATUS.CONVERTED, planId],
      )
      const pendingCnt = Number(counts?.pending_cnt || 0)
      const convertedCnt = Number(counts?.converted_cnt || 0)
      const nextStatus = pendingCnt === 0 && convertedCnt > 0
        ? PLAN_STATUS.DONE
        : convertedCnt > 0
          ? PLAN_STATUS.PARTIAL
          : PLAN_STATUS.DRAFT
      if (nextStatus !== Number(plan.status)) {
        await compareAndSetStatus(conn, { table: 'procurement_plans', id: planId, fromStatus: plan.status, toStatus: nextStatus, entityName: '采购计划' })
      }
    }
    await conn.commit()
    return getPlan(planId, scopeWarehouseIds)
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/**
 * 转采购（文档 11 · 5.4）：勾选待处理行，按 (供应商, 仓库) 分组，每组生成一张采购单草稿(status=1，需人工确认)。
 * 绝不自动提交采购单。事务内：锁计划头 → 逐行校验(待处理/在scope/已选供应商) → 建草稿 → CAS 回写行 → 收口计划状态。
 */
async function convert(planId, { itemIds, target = 'purchase', operator, requestKey, scopeWarehouseIds = null }) {
  if (target !== 'purchase') throw new AppError('只支持转采购单草稿', 400)
  const ids = [...new Set((itemIds || []).map(Number).filter(n => n > 0))]
  if (!ids.length) throw new AppError('请至少勾选一行转采购', 400)

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockPlanning(conn)
    const requestState = await beginOperationRequest(conn, { requestKey, action: `procurement.plan.convert.${planId}`, userId: operator?.userId ?? null })
    if (requestState.replay) {
      const [[receipt]] = await conn.query('SELECT resource_type,resource_id FROM operation_requests WHERE id=? FOR SHARE', [requestState.id])
      const intent = require('./procurement.convert-receipt')
      const proofIds = await intent.assertConvertResult(conn, { resourceType: receipt?.resource_type, resourceId: receipt?.resource_id, data: requestState.responseData }, scopeWarehouseIds, { planId, lock: true })
      const result = intent.bindConvertResult(requestState.responseData, proofIds, intent.convertFingerprint(planId, ids, target))
      await conn.rollback()
      return result
    }

    const plan = await lockStatusRow(conn, { table: 'procurement_plans', id: planId, columns: 'id, code, status, forecast_window, horizon_days, forecast_method, default_lead_time', entityName: '采购计划' })
    assertStatusAction('procurementPlan', 'convert', plan.status)

    const [items] = await conn.query(
      `SELECT * FROM procurement_plan_items WHERE plan_id = ? AND id IN (${ids.map(() => '?').join(',')}) FOR UPDATE`,
      [planId, ...ids],
    )
    if (items.length !== ids.length) throw new AppError('部分明细不存在，请刷新后重试', 400)
    for (const it of items) {
      assertInScope(scopeWarehouseIds, it.warehouse_id, '计划明细')
      if (Number(it.status) !== ITEM_STATUS.PENDING) throw new AppError(`${it.product_name} 不是待处理状态，无法转采购`, 400)
      if (!it.supplier_id) throw new AppError(`${it.product_name} 尚未选择供应商，请先在明细里补选`, 400)
      if (Number(it.adjusted_qty) <= 0) throw new AppError(`${it.product_name} 采购量为 0，请先调整或忽略该行`, 400)
    }

    await validatePlanSupply(conn, plan, items, scopeWarehouseIds)

    // 按 (供应商, 仓库) 分组，每组一张采购单草稿
    const groups = new Map()
    for (const it of items) {
      const key = `${it.supplier_id}:${it.warehouse_id}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(it)
    }

    const createdOrders = []
    for (const [key, groupItems] of groups) {
      const [supplierId, warehouseId] = key.split(':').map(Number)
      const first = groupItems[0]
      const groupProductIds = [...new Set(groupItems.map(it => Number(it.product_id)))]
      const historyScope = scopeFilter(scopeWarehouseIds, 'po2.warehouse_id')
      // 先按可见仓筛选，再在每个商品内取最近有效采购基本单价。无历史时回退到成本价，
      // 避免转出 0 元草稿误提交绕过审批，同时保留供应商包装单位体验。
      const [historyRows] = await conn.query(
        `SELECT poi.product_id, poi.unit_price, poi.unit
           FROM (
             SELECT poi2.product_id, poi2.unit_price, poi2.unit,
                    ROW_NUMBER() OVER (PARTITION BY poi2.product_id ORDER BY po2.created_at DESC, po2.id DESC, poi2.id DESC) AS rn
               FROM purchase_order_items poi2
               JOIN purchase_orders po2 ON po2.id = poi2.order_id
               JOIN product_items catalog ON catalog.id = poi2.product_id AND catalog.deleted_at IS NULL
              WHERE po2.deleted_at IS NULL AND po2.supplier_id = ? AND po2.status IN (2, 3)
                AND poi2.product_id IN (?) AND poi2.unit_price > 0 AND poi2.quantity > 0${historyScope.sql}
                AND CHAR_LENGTH(poi2.unit) > 0
                AND poi2.unit NOT REGEXP '^[[:space:]]|[[:space:]]$'
                AND CAST(poi2.unit AS BINARY) = CAST(catalog.unit AS BINARY)
                AND CASE WHEN poi2.entry_unit IS NULL OR CHAR_LENGTH(poi2.entry_unit) = 0
                           OR CAST(poi2.entry_unit AS BINARY) = CAST(poi2.unit AS BINARY)
                      THEN COALESCE(poi2.conversion_rate, 1) = 1
                           AND (poi2.entry_qty IS NULL OR poi2.entry_qty = poi2.quantity)
                      ELSE poi2.entry_unit NOT REGEXP '^[[:space:]]|[[:space:]]$'
                           AND poi2.conversion_rate > 1 AND poi2.conversion_rate = FLOOR(poi2.conversion_rate)
                           AND poi2.entry_qty > 0 AND poi2.entry_qty * poi2.conversion_rate = poi2.quantity
                    END
           ) poi
          WHERE poi.rn = 1`,
        [supplierId, groupProductIds, ...historyScope.params],
      )
      const [productRows] = await conn.query(
        'SELECT id, cost_price, allow_decimal_qty FROM product_items WHERE id IN (?)',
        [groupProductIds],
      )
      const [policyRows] = await conn.query(
        `SELECT pol.product_id, pol.entry_unit, pu.conversion_rate
           FROM supplier_product_purchase_policies pol
           LEFT JOIN product_units pu ON pu.product_id = pol.product_id AND pu.unit_name = pol.entry_unit
          WHERE pol.supplier_id = ? AND pol.product_id IN (?)`,
        [supplierId, groupProductIds],
      )
      const histPriceMap = new Map(historyRows.map(r => [Number(r.product_id), r]))
      const prodMap = new Map(productRows.map(r => [Number(r.id), r]))
      const policyMap = new Map(policyRows.map(r => [Number(r.product_id), r]))

      // 同组预计到货日取最晚非空交期，避免只看首行
      const arrivals = groupItems
        .map(it => (it.expected_arrival instanceof Date ? beijingTodayYmd(it.expected_arrival) : it.expected_arrival))
        .filter(Boolean)
        .sort()
      const expectedDate = arrivals.length ? arrivals[arrivals.length - 1] : null

      const poItems = groupItems.map((it) => {
        const pid = Number(it.product_id)
        const prod = prodMap.get(pid)
        const hist = histPriceMap.get(pid)
        const fallback = Number(prod?.cost_price) > 0 ? prod.cost_price : 0
        const basePrice = hist && hist.unit === it.unit ? hist.unit_price : fallback
        const pol = policyMap.get(pid)
        const baseQty = Number(it.adjusted_qty)
        let entryUnit = it.unit
        let qty = baseQty
        let unitPrice = Number(basePrice)
        if (pol?.entry_unit && pol.entry_unit !== it.unit && Number(pol.conversion_rate) > 0) {
          const rate = Number(pol.conversion_rate)
          const rawEntryQty = baseQty / rate
          const roundedEntryQty = Math.round(rawEntryQty * 100) / 100
          const allowDecimal = prod?.allow_decimal_qty == null ? false : Number(prod.allow_decimal_qty) === 1
          const validScale = allowDecimal ? true : Number.isInteger(roundedEntryQty)
          if (roundedEntryQty > 0 && validScale && Math.abs(roundedEntryQty * rate - baseQty) < 1e-6) {
            entryUnit = pol.entry_unit
            qty = roundedEntryQty
            unitPrice = purchaseEntryQuote(basePrice, pol.conversion_rate)
          }
        }
        return {
          productId: pid,
          productCode: it.product_code,
          productName: it.product_name,
          unit: it.unit,
          entryUnit,
          articleNumber: it.article_number || null,
          spec: it.spec || null,
          color: it.color || null,
          quantity: qty,
          unitPrice,
        }
      })

      const po = await purchaseService.createWithinTransaction(conn, {
        supplierId, supplierName: first.supplier_name,
        warehouseId, warehouseName: first.warehouse_name, expectedDate,
        sourcePlanId: Number(plan.id),
        remark: `由采购计划 ${plan.code || plan.id} 转入`,
        items: poItems,
        operator, scopeWarehouseIds,
      })
      for (const it of groupItems) {
        await conn.query('UPDATE procurement_plan_items SET status = ?, purchase_order_id = ? WHERE id = ?', [ITEM_STATUS.CONVERTED, po.id, it.id])
      }
      const groupItemIds = groupItems.map(it => Number(it.id))
      if (groupItemIds.length) {
        await conn.query(
          'UPDATE procurement_demand_links SET purchase_order_id = ? WHERE plan_item_id IN (?)',
          [po.id, groupItemIds],
        )
      }
      createdOrders.push({ purchaseOrderId: po.id, orderNo: po.orderNo, supplierId, warehouseId, itemCount: groupItems.length })
    }

    // 收口计划状态：全部（非忽略）行都已转 → 已完成(3)，否则 部分转采购(2)
    const [[{ pending }]] = await conn.query(
      'SELECT COUNT(*) AS pending FROM procurement_plan_items WHERE plan_id = ? AND status = ?',
      [planId, ITEM_STATUS.PENDING],
    )
    const nextStatus = Number(pending) === 0 ? PLAN_STATUS.DONE : PLAN_STATUS.PARTIAL
    await compareAndSetStatus(conn, { table: 'procurement_plans', id: planId, fromStatus: plan.status, toStatus: nextStatus, entityName: '采购计划' })

    const result = { planId, planStatus: nextStatus, createdOrders, ...(requestState.enabled ? { requestFingerprint: require('./procurement.convert-receipt').convertFingerprint(planId, ids, target) } : {}) }
    await completeOperationRequest(conn, requestState, { data: result, message: `已生成 ${createdOrders.length} 张采购单草稿`, resourceType: 'procurement_plan', resourceId: planId })
    await conn.commit()
    try {
      const { notifyFulfillment } = require('../fulfillment/fulfillment.refresh')
      for (const ord of createdOrders) notifyFulfillment('purchase', ord.purchaseOrderId)
    } catch { /* 履约刷新不阻断已提交的计划转单 */ }
    return result
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

/** 作废计划（草稿/部分转采购态可作废；已转采购的行不回滚，仅计划头置作废）。 */
async function cancel(planId, scopeWarehouseIds = null) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await lockPlanning(conn)
    const plan = await lockStatusRow(conn, { table: 'procurement_plans', id: planId, columns: 'id, code, status, forecast_window, horizon_days, forecast_method, default_lead_time', entityName: '采购计划' })
    // 作废仅需计划头级校验；明细跨仓，limited 用户能否作废由是否看得到该计划兜底（此处放行 scope=null 情形）
    if (scopeWarehouseIds) {
      const [warehouses] = await conn.query('SELECT DISTINCT warehouse_id FROM procurement_plan_items WHERE plan_id=?', [planId])
      if (!warehouses.length) throw new AppError('没有可作废的明细', 400)
      for (const row of warehouses) assertInScope(scopeWarehouseIds, row.warehouse_id, '计划明细')
    }
    const rule = assertStatusAction('procurementPlan', 'cancel', plan.status)
    await compareAndSetStatus(conn, { table: 'procurement_plans', id: planId, fromStatus: plan.status, toStatus: rule.to, entityName: '采购计划' })
    await conn.commit()
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

async function validatePlanSupply(conn, plan, items, scopeWarehouseIds, alignQuantity = false) {
  const { list } = await getProcurementPlan({ window: plan.forecast_window, horizon: plan.horizon_days, defaultLeadTime: plan.default_lead_time, forecastMethod: plan.forecast_method, scopeWarehouseIds, excludePlanItemIds: items.map(i => Number(i.id)), includeAll: true }, conn)
  const supply = new Map(list.map(r => [r.id, r]))
  for (const item of items) {
    const row = supply.get(`${item.product_id}-${item.warehouse_id}`)
    const policy = await getPolicy(item.product_id, item.supplier_id, conn)
    const maximum = roundPurchase(row?.netRequirement || 0, policy.packMultiple * policy.conversionRate, policy.minimumOrderQty * policy.conversionRate)
    if (alignQuantity) {
      item.adjusted_qty = roundPurchase(Math.min(Number(item.adjusted_qty), row?.netRequirement || 0), policy.packMultiple * policy.conversionRate, policy.minimumOrderQty * policy.conversionRate)
      await conn.query('UPDATE procurement_plan_items SET adjusted_qty=? WHERE id=?', [item.adjusted_qty, item.id])
    }
    if (Number(item.adjusted_qty) > maximum + 0.00001) throw new AppError(`「${item.product_name}」最新供给已变化，当前最多需采购 ${maximum}，请调整数量或忽略该行`, 409, 'PROCUREMENT_COVERAGE_CHANGED')
    const rounded = roundPurchase(Number(item.adjusted_qty), policy.packMultiple * policy.conversionRate, policy.minimumOrderQty * policy.conversionRate)
    if (Math.abs(rounded - Number(item.adjusted_qty)) > 0.00001) throw new AppError(`「${item.product_name}」采购量须满足包装与起订量，建议 ${rounded}`, 400, 'PURCHASE_PACKAGING_INVALID')
  }
}

module.exports = { generatePlan, listPlans, getPlan, updatePlanItem, convert, cancel }
