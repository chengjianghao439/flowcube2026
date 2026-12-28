/**
 * 发票管理 Service（文档 10 · Phase 3 · 设计 §4.5）
 * 进项/销项发票池 + 认证/抵扣/红冲台账。发票与业务单弱关联（source 可空可后补），
 * 开票配额读取采购/销售账款基准，发票录入不改变原单金额。
 */
const { pool } = require('../../config/db')
const AppError = require('../../utils/AppError')
const { beijingTodayYmd } = require('../../utils/backendTime')
const { cashCents, cashNumber, cashText } = require('../../utils/cashMoney')
const logger = require('../../utils/logger')

const { withTransaction } = require('../../utils/tx')
const { assertSaleDocumentInScope, saleDocumentScopeFilter } = require('../../utils/saleDocumentScope')
const { assertInScope } = require('../../utils/warehouseScope')
const { assertSqlIdentifier } = require('../../utils/sqlIdentifier')
const { invoiceVisibility, readInvoice, forbid } = require('./accounting.invoice-scope')
const getOperationRequest = () => require('../../utils/operationRequest')

async function assertValidCompanyAndLock(conn, cid) {
  const [[comp]] = await conn.query('SELECT id FROM acct_companies WHERE id = ? FOR UPDATE', [cid])
  if (!comp) throw new AppError('所选账套不存在', 400, 'COMPANY_NOT_FOUND')
}

// 创建和编辑可先读回执、查重或合并明细，再等订单锁。锁后额度必须看到等待期间已提交的开票。
// 只对下一笔事务生效，不修改连接池或数据库的默认隔离级别。
async function beginInvoiceWrite(conn, cid) {
  await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
  await conn.beginTransaction()
  await assertValidCompanyAndLock(conn, cid)
}

// 订单头在调用处已 FOR UPDATE。采购沿用已锁头仓，销售还必须检查全部明细仓。
async function assertOrderInScope(conn, sourceType, order, ids) {
  if (!Array.isArray(ids)) return
  if (!ids.length || order.warehouse_id == null) forbid()
  if (sourceType === 'purchase_order') assertInScope(ids, order.warehouse_id, '采购单发票')
  else if (sourceType === 'sale_order') {
    await assertSaleDocumentInScope(conn, ids, order.id, { entityName: '销售单发票', currentRead: true })
  } else forbid()
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000
const optionalText = (value) => String(value ?? '').trim() || null

// 发票日期序列化：DB 读出的 Date 对象 → 'YYYY-MM-DD'（String(Date) 会得到 'Sun Aug 09 2026...'，
// 直接 slice 出非法日期）；前端传的字符串原样返回
const fmtDate = (d) => {
  if (!d) return null
  if (d instanceof Date) return beijingTodayYmd(d)
  return String(d).slice(0, 10)
}

// 进项:1待认证 2已认证 3已抵扣；销项:1已开具 2已红冲
const STATUS_NAME = {
  1: { 1: '待认证', 2: '已认证', 3: '已抵扣', 4: '已红冲' },
  2: { 1: '已开具', 2: '已红冲' },
}
// 允许的状态流转：type → { action: [from | from[], to] }
const TRANSITIONS = {
  1: { certify: [1, 2], deduct: [2, 3], redFlush: [[1, 2, 3], 4] }, // 进项：认证、抵扣、红冲/转出（轻量模式允许未认证直接红冲）
  2: { redFlush: [1, 2] },                                           // 销项：红冲
}

function fmt(row) {
  const type = row.invoice_type
  return {
    id: row.id,
    invoiceType: type,
    invoiceTypeName: type === 1 ? '进项' : '销项',
    invoiceCode: row.invoice_code ?? null,
    invoiceNo: row.invoice_no ?? null,
    partyName: row.party_name,
    partyTaxNo: row.party_tax_no ?? null,
    amountNoTax: Number(row.amount_no_tax),
    taxRate: Number(row.tax_rate),
    taxAmount: Number(row.tax_amount),
    amountWithTax: Number(row.amount_with_tax),
    invoiceDate: row.invoice_date,
    status: row.status,
    statusName: (STATUS_NAME[type] && STATUS_NAME[type][row.status]) || String(row.status),
    sourceType: row.source_type ?? null,
    sourceId: row.source_id ?? null,
    sourceNo: row.source_no ?? null,
    remark: row.remark ?? null,
    operatorName: row.operator_name ?? null,
    createdAt: row.created_at,
    // 编辑乐观锁：客户端必须原样回传它读取时看到的这个值（迁移 263）
    revision: Number(row.revision ?? 1),
  }
}

function invoiceQueryDate(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null
  const date = typeof value === 'string' ? value.trim() : ''
  const [year, month, day] = date.split('-').map(Number)
  if (!/^[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(date)
    || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new AppError('请使用有效的开票日期，格式为 YYYY-MM-DD', 400, 'INVALID_INVOICE_DATE_RANGE')
  }
  return date
}

async function listInvoices({ invoiceType, status, keyword, startDate, endDate, page = 1, pageSize = 20, scopeWarehouseIds = null } = {}, companyId = 1) {
  // 账套过滤（2026-09-18 审计 P1）：写入端与税额汇总(loadTaxMaps)都严格按 company_id 过滤，
  // 查询/编辑/红冲/删除此前却完全不过滤 —— 属单边过滤：A 账套能看到并改写 B 账套的发票。
  const p = Math.max(1, Number(page) || 1)
  const ps = Math.min(200, Math.max(1, Number(pageSize) || 20))
  const start = invoiceQueryDate(startDate)
  const end = invoiceQueryDate(endDate)
  if (start && end && start > end) {
    throw new AppError('开票起始日期不得晚于结束日期', 400, 'INVALID_INVOICE_DATE_RANGE')
  }
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) {
    return { list: [], pagination: { page: p, pageSize: ps, total: 0 } }
  }
  const where = ['deleted_at IS NULL', 'company_id = ?']
  const params = [Number(companyId) || 1]
  if (invoiceType) { where.push('invoice_type = ?'); params.push(Number(invoiceType)) }
  if (status)      { where.push('status = ?'); params.push(Number(status)) }
  if (keyword)     { where.push('(invoice_no LIKE ? OR party_name LIKE ? OR source_no LIKE ?)'); const k = `%${keyword}%`; params.push(k, k, k) }
  // 开票日期为 DATE，按北京业务日含首尾，保留红冲发票与原有状态过滤。
  if (start) { where.push('invoice_date >= ?'); params.push(start) }
  if (end) { where.push('invoice_date <= ?'); params.push(end) }
  const scope = invoiceVisibility(scopeWarehouseIds)
  where.push(scope.sql)
  params.push(...scope.params)
  const whereSql = where.join(' AND ')
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) total FROM fin_invoices WHERE ${whereSql}`, params)
  const [rows] = await pool.query(
    `SELECT * FROM fin_invoices WHERE ${whereSql} ORDER BY invoice_date DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, ps, (p - 1) * ps])
  return { list: rows.map(fmt), pagination: { page: p, pageSize: ps, total: Number(total) } }
}

async function getInvoice(id, companyId = 1, { scopeWarehouseIds = null } = {}) {
  const { row, allocations } = await readInvoice(pool, id, companyId, scopeWarehouseIds)
  return { ...fmt(row), allocations }
}

/**
 * 开票量校验（P2-5 防多开票）：发票关联业务单（sourceNo）时，累计已开票价税合计
 * 不得超过该单的应收/应付基准（payment_records.total_amount——出库/收货后按实发/实收
 * 量重算的权威口径，而非订单原始总额）。
 *
 * **两件事必须分开**（2026-09-27）：本函数既反查**订单身份**、又做**配额硬校验**，二者不同步：
 *   · **配额硬校验** 只在「该单已产生账款基准（`payment_records.total_amount > 0`）」时做；
 *     无基准（未出库/未结算）时跳过校验（`quotaChecked=false`）。
 *   · **订单身份** 只要单号能查到单据就回报（`sourceId`），**不受有无基准影响**——
 *     「先开票后发货」是合法场景，此时身份已确定；若因无基准而返回 null，调用方会把这
 *     类发票的 `source_id`/`source_type` 置空，之后也不会自动回连，税额永远进不了凭证。
 * 查不到单据（期初/无单发票）时返回 null。已红冲（销项 status=2）的发票是冲销，不计入已开票合计。
 *
 * @param {object} d        - 本次录入/编辑的发票载荷
 * @param {number} d.invoiceType - 1进项 2销项
 * @param {number} d.amountWithTax - 本次价税合计
 * @param {string} [d.sourceNo]    - 关联单号（弱关联，可空）
 * @param {number} [excludeId]     - 编辑时排除自身，避免自算
 * @returns {Promise<{base: number, issued: number, sourceId: number, quotaChecked: boolean}|null>}
 *   `null` = 按该单号查不到业务单；与「查到但无基准」（`base=0, quotaChecked=false`）不同。
 */
async function assertInvoiceQuota(d, excludeId = null, conn = pool, { scopeWarehouseIds = null, allocatedByOrder = null } = {}) {
  // 非订单类进项专票（费用报销/物流运费）不查采销订单表配额
  if (Number(d.invoiceType) === 1 && ['expense', 'freight'].includes(d.sourceType)) {
    return null
  }
  const sourceNo = String(d.sourceNo ?? '').trim()
  const sourceId = d.sourceId != null && Number(d.sourceId) > 0 ? Number(d.sourceId) : null
  if (!sourceNo && !sourceId) return null
  const type = Number(d.invoiceType)
  const table = type === 2 ? 'sale_orders' : 'purchase_orders'
  const recType = type === 2 ? 2 : 1
  const label = type === 2 ? '销售' : '采购'

  // 1. 反查订单行并加锁（并发防超开票：FOR UPDATE 让同单并发开票串行化，审计 E.4 修复）。
  //    **两条入口都支持**，且都走同一套配额校验：
  //      · 按单号（事实源）——弱关联只存单号字符串，这里补查；
  //      · 按显式 id（`invoiceSchema` 既有用法）——按发票类型限定表、同样加锁与校验，
  //        避免历史上「只给 id 不给单号」直接绕过额度校验的缺口。
  //    同时给两者时必须互相匹配。单号查不到且也没有 id 时返回 null（保留既有「期初/无单
  //    发票可留单号快照」的行为）。
  const partyCol = type === 2 ? 'customer_name' : 'supplier_name'
  let order = null
  if (sourceNo) {
    const [[byNo]] = await conn.query(
      `SELECT id, order_no, warehouse_id, status, ${partyCol} AS party_name FROM ${table} WHERE order_no = ? AND deleted_at IS NULL FOR UPDATE`,
      [sourceNo],
    )
    // 单号与 id 同时给出时，二者必须**互相印证**：单号查不到也算冲突，不能「按 id 兜底」
    // 再把落库单号悄悄换成真实单号——那样会把用户打错的单号吞掉。
    if (!byNo && sourceId != null) {
      throw new AppError(
        `关联单号 ${sourceNo} 未查到对应${label}单，与传入的关联单据 id=${sourceId} 不匹配`,
        400, 'INVOICE_SOURCE_ID_CONFLICT',
      )
    }
    if (byNo && sourceId != null && Number(byNo.id) !== sourceId) {
      throw new AppError(
        `传入的关联单据（${sourceId}）与单号 ${sourceNo} 反查到的单据（${byNo.id}）不一致`,
        400, 'INVOICE_SOURCE_ID_CONFLICT',
      )
    }
    order = byNo || null
  }
  if (!order && sourceId != null) {
    const [[byId]] = await conn.query(
      `SELECT id, order_no, warehouse_id, status, ${partyCol} AS party_name FROM ${table} WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
      [sourceId],
    )
    if (!byId) {
      throw new AppError(`关联单据不存在（${label}单 id=${sourceId}）`, 400, 'INVOICE_SOURCE_NOT_FOUND')
    }
    order = byId
  }
  if (!order) return null

  if (Array.isArray(scopeWarehouseIds)) {
    await assertOrderInScope(conn, SOURCE_TYPE_OF[type], order, scopeWarehouseIds)
  }

  const cancelledStatus = type === 2 ? 5 : 4
  if (Number(order.status) === cancelledStatus) {
    throw new AppError(
      `关联${label}单 ${order.order_no} 已取消，不允许继续录入发票`,
      400,
      'INVOICE_ORDER_CANCELLED',
    )
  }

  const inputParty = String(d.partyName ?? '').trim()
  const orderParty = String(order.party_name ?? '').trim()
  if (inputParty && orderParty && inputParty !== orderParty) {
    throw new AppError(
      `发票往来方「${inputParty}」与关联${label}单 ${order.order_no} 的${type === 2 ? '客户' : '供应商'}「${orderParty}」不一致，请核对`,
      400,
      'INVOICE_PARTY_MISMATCH',
    )
  }

  // 2. 该单的权威应收/应付基准（payment_records 是出库/收货后重算的唯一事实源；此表无 deleted_at）
  const [[pr]] = await conn.query(
    'SELECT total_amount FROM payment_records WHERE type = ? AND order_id = ? LIMIT 1 FOR SHARE',
    [recType, order.id],
  )
  // 尚无账款记录（未出库/未结算）⇒ 跳过配额校验、保留订单身份（「先开票后发货」合法场景）；
  // 若已有账款记录但 total_amount <= 0（例如全额退货冲减归零）⇒ 严禁跳过配额，必须按基准 0 拦截超开。
  if (!pr) return { base: 0, issued: 0, sourceId: order.id, sourceNo: order.order_no, quotaChecked: false }
  const base = Number(pr.total_amount)

  // 3. 已开票合计（销项剔除红冲 status=2；编辑时排除自身；进项剔除删除）。
  //    同时按 source_id 与权威 order.order_no 匹配（禁止把空字符串 input sourceNo 拼进 OR 条件）。
  const excludeSql = excludeId ? 'AND id <> ?' : ''
  const matchedNo = String(order.order_no || '').trim()
  const matchClause = matchedNo ? 'AND (source_id = ? OR source_no = ?)' : 'AND source_id = ?'
  const params = matchedNo
    ? (excludeId ? [type, order.id, matchedNo, excludeId] : [type, order.id, matchedNo])
    : (excludeId ? [type, order.id, excludeId] : [type, order.id])
  const [[{ issuedSum }]] = await conn.query(
    `SELECT COALESCE(SUM(amount_with_tax), 0) AS issuedSum
       FROM fin_invoices
      WHERE invoice_type = ? AND deleted_at IS NULL
        AND (source_type IS NULL OR source_type NOT IN ('expense', 'freight'))
        ${matchClause}
        AND NOT ((invoice_type = 2 AND status = 2) OR (invoice_type = 1 AND status = 4))
        AND NOT EXISTS (SELECT 1 FROM fin_invoice_allocations a2 WHERE a2.invoice_id = fin_invoices.id)
        ${excludeSql}`,
    params,
  )
  const allocExcludeSql = excludeId ? 'AND fi.id <> ?' : ''
  const allocMatch = matchedNo ? 'AND (a.source_id = ? OR a.source_no = ?)' : 'AND a.source_id = ?'
  const allocParams = matchedNo
    ? (excludeId ? [type, SOURCE_TYPE_OF[type], order.id, matchedNo, excludeId] : [type, SOURCE_TYPE_OF[type], order.id, matchedNo])
    : (excludeId ? [type, SOURCE_TYPE_OF[type], order.id, excludeId] : [type, SOURCE_TYPE_OF[type], order.id])
  const [[allocRow]] = await conn.query(
    `SELECT COALESCE(SUM(a.allocated_amount), 0) AS allocSum
       FROM fin_invoice_allocations a
       JOIN fin_invoices fi ON fi.id = a.invoice_id
      WHERE fi.invoice_type = ? AND fi.deleted_at IS NULL
        AND NOT ((fi.invoice_type = 2 AND fi.status = 2) OR (fi.invoice_type = 1 AND fi.status = 4))
        AND a.source_type = ?
        ${allocMatch}
        ${allocExcludeSql}`,
    allocParams,
  )
  const issued = round2(Number(issuedSum) + Number(allocRow?.allocSum || 0))
  // 同票分摊可以同时按单号和 ID 引用同一订单。使用反查出的真实 ID 累计本票金额。
  const incoming = (allocatedByOrder?.get(order.id) || 0n) + cashCents(round2(d.amountWithTax))
  allocatedByOrder?.set(order.id, incoming)
  if (incoming > 0n && cashCents(issued) + incoming > cashCents(round2(base))) {
    throw new AppError(
      `该单累计已开票 ${issued.toFixed(2)} + 本次 ${cashText(incoming)} 超过${type === 2 ? '应收' : '应付'}基准 ${base.toFixed(2)}，请核对是否多开票`,
      400, 'INVOICE_OVER_QUOTA',
    )
  }
  return { base, issued, sourceId: order.id, sourceNo: order.order_no, quotaChecked: true }
}

/** 发票类型 → 关联业务的 `source_type`（迁移 182 + 迁移 319 费用/运费进项扩展） */
const SOURCE_TYPE_OF = { 1: 'purchase_order', 2: 'sale_order' }
const ALLOWED_SOURCE_TYPES = {
  1: ['purchase_order', 'expense', 'freight'],
  2: ['sale_order'],
}

function assertExplicitTypeMatches(invoiceType, explicitType) {
  if (explicitType == null) return
  const allowed = ALLOWED_SOURCE_TYPES[Number(invoiceType)]
  if (!allowed) throw new AppError('发票类型非法（1进项 2销项）', 400)
  if (!allowed.includes(explicitType)) {
    throw new AppError(
      `关联业务类型与发票类型不符：${Number(invoiceType) === 2 ? '销项' : '进项'}发票只能关联 ${allowed.join('/')}`,
      400, 'INVOICE_SOURCE_TYPE_MISMATCH',
    )
  }
}

function resolveSource(invoiceType, { quota, fallbackSourceNo = null, explicitType = null, explicitId = null }) {
  const expectedType = SOURCE_TYPE_OF[Number(invoiceType)]
  if (!expectedType) throw new AppError('发票类型非法（1进项 2销项）', 400)
  assertExplicitTypeMatches(invoiceType, explicitType)
  if (Number(invoiceType) === 1 && ['expense', 'freight'].includes(explicitType)) {
    return { sourceType: explicitType, sourceId: explicitId ? Number(explicitId) : null, sourceNo: fallbackSourceNo }
  }
  const reversedId = quota && Number.isFinite(Number(quota.sourceId)) ? Number(quota.sourceId) : null

  if (reversedId) {
    if (explicitId != null && Number(explicitId) !== reversedId) {
      throw new AppError(
        `传入的关联单据（${explicitId}）与反查到的单据（${reversedId}）不一致`,
        400, 'INVOICE_SOURCE_ID_CONFLICT',
      )
    }
    return { sourceType: expectedType, sourceId: reversedId, sourceNo: quota.sourceNo || fallbackSourceNo }
  }

  if (explicitType != null) {
    throw new AppError(
      '只提供了关联业务类型，但既没有「关联单号」也没有关联单据 id，无法建立关联；请补充单号或 id',
      400, 'INVOICE_SOURCE_INCOMPLETE',
    )
  }

  return { sourceType: null, sourceId: null, sourceNo: fallbackSourceNo }
}

function validatePayload(d) {
  const type = Number(d.invoiceType)
  if (type !== 1 && type !== 2) throw new AppError('发票类型非法（1进项 2销项）', 400)
  const noTax = round2(d.amountNoTax)
  const tax = round2(d.taxAmount)
  const withTax = round2(d.amountWithTax)
  if (withTax === 0) throw new AppError('价税合计不能为 0', 400)
  if (withTax > 0 && (noTax < 0 || tax < 0)) throw new AppError('蓝字发票不含税额与税额不能为负数', 400)
  if (withTax < 0 && (noTax > 0 || tax > 0)) throw new AppError('红字负数发票不含税额与税额不能为正数', 400)
  if (round2(noTax + tax) !== withTax) throw new AppError(`价税合计校验失败：不含税 ${noTax} + 税额 ${tax} ≠ 价税合计 ${withTax}`, 400, 'INVOICE_AMOUNT_MISMATCH')
  const no = optionalText(d.invoiceNo)
  const party = String(d.partyName ?? '').trim()
  if (!party) throw new AppError('对方单位不能为空', 400)
  if (!d.invoiceDate) throw new AppError('开票日期不能为空', 400)
  return { type, noTax, tax, withTax, no, party }
}

async function resolveAndCheckAllocations(conn, { invoiceType, partyName, amountWithTax, allocations, excludeId = null, scopeWarehouseIds = null }) {
  if (!Array.isArray(allocations) || !allocations.length) return []
  // 逐行按实际落库值相加，不能容忍一分差额或先汇总后舍入。
  const sum = allocations.reduce((s, a) => s + cashCents(round2(a.allocatedAmount)), 0n)
  if (sum !== cashCents(round2(amountWithTax))) {
    throw new AppError(`多单分摊合计 ${cashText(sum)} 与发票价税合计 ${round2(amountWithTax).toFixed(2)} 不一致`, 400, 'INVOICE_ALLOCATION_SUM_MISMATCH')
  }
  // 按确定性顺序 (sourceType, sourceId, sourceNo) 排序加锁，防止多单分摊并发交叉顺序触发 AB-BA 死锁
  const ordered = allocations
    .map((a, idx) => ({ a, idx, st: a.sourceType || SOURCE_TYPE_OF[invoiceType] }))
    .sort((x, y) => (
      String(x.st || '').localeCompare(String(y.st || ''))
      || (Number(x.a.sourceId || 0) - Number(y.a.sourceId || 0))
      || String(x.a.sourceNo || '').localeCompare(String(y.a.sourceNo || ''))
      || (x.idx - y.idx)
    ))
  const resolved = new Array(allocations.length)
  const allocatedByOrder = new Map()
  for (const { a, idx, st } of ordered) {
    assertExplicitTypeMatches(invoiceType, st)
    const allocAmt = round2(a.allocatedAmount)
    if (allocAmt === 0) throw new AppError('单据分摊金额不能为 0', 400)
    if (st === 'purchase_order' || st === 'sale_order') {
      const q = await assertInvoiceQuota(
        { invoiceType, partyName, amountWithTax: allocAmt, sourceType: st, sourceId: a.sourceId, sourceNo: a.sourceNo },
        excludeId,
        conn,
        { scopeWarehouseIds, allocatedByOrder },
      )
      if (!q?.sourceId) throw new AppError('分摊单据不存在，请核对关联单号或编号', 400, 'INVOICE_SOURCE_NOT_FOUND')
      resolved[idx] = {
        sourceType: st,
        sourceId: q.sourceId,
        sourceNo: q?.sourceNo || (a.sourceNo ? String(a.sourceNo).trim() : null),
        allocatedAmount: allocAmt,
      }
    } else {
      if (!a.sourceId) throw new AppError('费用或运费分摊必须提供关联单据编号', 400, 'INVOICE_SOURCE_INCOMPLETE')
      resolved[idx] = {
        sourceType: st,
        sourceId: Number(a.sourceId),
        sourceNo: a.sourceNo ? String(a.sourceNo).trim() : null,
        allocatedAmount: allocAmt,
      }
    }
  }
  return resolved
}

// 分摊是事实来源。兼容只传明细、回传相同抬头两种表单，避免悄悄覆盖相互矛盾的输入。
function sourceFromAllocations(rows, supplied) {
  const { sourceType, sourceId, sourceNo } = rows[0]
  const source = rows.length === 1
    ? { sourceType, sourceId, sourceNo }
    : { sourceType, sourceId: null, sourceNo: rows.map(a => a.sourceNo).filter(Boolean).join(',').slice(0, 40) || null }
  const providedNo = optionalText(supplied.sourceNo)
  if ((supplied.sourceType != null && supplied.sourceType !== source.sourceType)
      || (supplied.sourceId != null && Number(supplied.sourceId) !== Number(source.sourceId))
      || (providedNo && providedNo !== source.sourceNo)) {
    throw new AppError('发票抬头关联单据与分摊明细不一致，请核对', 400, 'INVOICE_ALLOCATION_SOURCE_CONFLICT')
  }
  return source
}

function sourceForEdit(cur, changes) {
  // 改类型时不能继承不同业务表的单号或 ID。界面只改关联单号时，仍按原约定重查或清空。
  const typeChanged = changes.sourceType !== undefined && changes.sourceType !== cur.sourceType
  const numberChanged = changes.sourceNo !== undefined && optionalText(changes.sourceNo) !== cur.sourceNo
  const idChanged = changes.sourceId !== undefined && changes.sourceId !== cur.sourceId
  const keepKind = !typeChanged && !numberChanged && ['expense', 'freight'].includes(cur.sourceType)
  const sourceType = keepKind ? cur.sourceType : changes.sourceType ?? null
  const sourceId = changes.sourceId !== undefined ? changes.sourceId
    : typeChanged || numberChanged ? null : cur.sourceId
  const sourceNo = changes.sourceNo !== undefined ? optionalText(changes.sourceNo)
    : typeChanged || (idChanged && !(keepKind && cur.sourceId == null)) ? null : cur.sourceNo
  return { sourceType, sourceId, sourceNo }
}

function invoiceIntent(d, v, base) {
  return {
    ...base, partyTaxNo: optionalText(d.partyTaxNo), taxRate: round4(d.taxRate),
    amountNoTax: v.noTax, taxAmount: v.tax, remark: d.remark || null,
    sourceType: d.sourceType ?? null, sourceId: d.sourceId ?? null, sourceNo: optionalText(d.sourceNo),
    allocations: (d.allocations ?? []).map(a => ({
      sourceType: a.sourceType ?? SOURCE_TYPE_OF[v.type], sourceId: a.sourceId ?? null,
      sourceNo: optionalText(a.sourceNo), allocatedAmount: round2(a.allocatedAmount),
    })),
  }
}

function requestMismatch() {
  throw new AppError('发票处理结果与本次操作不一致，请核对原单', 409, 'INVOICE_REQUEST_MISMATCH')
}

async function beginInvoiceCreate(conn, { requestKey, userId, base, d, v, scopeWarehouseIds }) {
  const requests = getOperationRequest()
  const action = 'invoice.create'
  if (!requestKey) return { enabled: false }
  // 原版指纹未包含来源、税率与分摊。先探测旧键，不能因扩充指纹在升级后重复开票。
  const oldAction = action + '.' + requests.creationFingerprint(base)
  const [[prior]] = await conn.query(
    'SELECT id FROM operation_requests WHERE user_id <=> ? AND request_key=? AND action=?',
    [userId, String(requestKey).trim(), oldAction],
  )
  const op = await requests.beginCreationOperationRequest(conn, {
    action, requestKey, userId, payload: prior ? base : invoiceIntent(d, v, base),
  })
  if (op.replay) {
    const { row, allocations } = await readInvoice(conn, op.responseData?.id, base.cid, scopeWarehouseIds, { receipt: true })
    if (prior || op.action === action) {
      const same = (src, saved) => (src.sourceId == null || Number(src.sourceId) === Number(saved.sourceId)) &&
        (!optionalText(src.sourceNo) || optionalText(src.sourceNo) === saved.sourceNo) &&
        (src.sourceType == null || src.sourceType === saved.sourceType)
      const original = fmt(row)
      const noSource = d.sourceId == null && d.sourceType == null && !optionalText(d.sourceNo) && !d.allocations?.length
      // 旧键缺失的部分只能和可见原票核实。若原票已经被编辑而无法确认，要求人工核对。
      if (original.invoiceType !== v.type || original.invoiceNo !== v.no || original.invoiceCode !== base.invoiceCode ||
          original.partyName !== v.party || original.partyTaxNo !== optionalText(d.partyTaxNo) ||
          fmtDate(original.invoiceDate) !== base.invoiceDate || original.amountWithTax !== v.withTax ||
          original.amountNoTax !== v.noTax || original.taxAmount !== v.tax || original.taxRate !== round4(d.taxRate) ||
          (original.remark || null) !== (d.remark || null) || !same(d, original) ||
          (noSource && (original.sourceType != null || original.sourceId != null || original.sourceNo)) ||
          allocations.length !== (d.allocations?.length ?? 0) ||
          allocations.some((a, i) => !same(d.allocations[i], a) || round2(d.allocations[i].allocatedAmount) !== a.allocatedAmount)) {
        requestMismatch()
      }
    }
  }
  return op
}

async function createInvoice(d, operator, companyId = 1, { scopeWarehouseIds = null, requestKey = null } = {}) {
  const v = validatePayload(d)
  const cid = Number(companyId) || 1
  const code = optionalText(d.invoiceCode)
  const taxNo = optionalText(d.partyTaxNo)
  const conn = await pool.getConnection()
  try {
    if (Array.isArray(scopeWarehouseIds) && !scopeWarehouseIds.length) forbid()
    await beginInvoiceWrite(conn, cid)
    const opReq = getOperationRequest()
    const op = await beginInvoiceCreate(conn, {
      requestKey, userId: operator?.userId ?? null, d, v, scopeWarehouseIds,
      base: { cid, invoiceType: v.type, invoiceCode: code, invoiceNo: v.no, partyName: v.party,
        amountWithTax: v.withTax, invoiceDate: fmtDate(d.invoiceDate) },
    })
    if (op.replay) {
      await conn.commit()
      return op.responseData
    }
    // 并发防超开票（2026-08-21 审计 E.4 修复）：锁单据行 FOR UPDATE 让并发
    // 开票串行化——否则两个请求同时读到 issued=100 各自放行，累计突破上限。
    // assertInvoiceQuota 内先锁目标单据行再读累计，与 INSERT 同一事务。
    // 先挡「显式 sourceType 与发票类型不符」——纯输入错误，须在配额校验之前报出，
    // 否则会被「超配额」抢先掩盖成另一个原因（见 assertExplicitTypeMatches 注释）。
    assertExplicitTypeMatches(v.type, d.sourceType ?? null)
    await assertNoCodeLessDuplicate(conn, cid, {
      type: v.type, code, no: v.no, party: v.party, taxNo, date: d.invoiceDate,
    })
    const resolvedAllocs = await resolveAndCheckAllocations(conn, {
      invoiceType: v.type, partyName: v.party, amountWithTax: v.withTax, allocations: d.allocations, excludeId: null, scopeWarehouseIds,
    })
    let source
    if (resolvedAllocs.length) {
      source = sourceFromAllocations(resolvedAllocs, d)
    } else {
      const quota = await assertInvoiceQuota({ ...d, invoiceType: v.type, amountWithTax: v.withTax }, null, conn, { scopeWarehouseIds })
      source = resolveSource(v.type, {
        quota,
        fallbackSourceNo: d.sourceNo || null,
        explicitType: d.sourceType ?? null,
        explicitId: d.sourceId ?? null,
      })
    }
    const [r] = await conn.query(
      `INSERT INTO fin_invoices
         (invoice_type, invoice_code, invoice_no, party_name, party_tax_no,
          amount_no_tax, tax_rate, tax_amount, amount_with_tax, invoice_date, status,
          source_type, source_id, source_no, remark, operator_id, operator_name, company_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      [v.type, code, v.no, v.party, taxNo,
       v.noTax, round4(d.taxRate), v.tax, v.withTax, fmtDate(d.invoiceDate),
       source.sourceType, source.sourceId, source.sourceNo, d.remark || null,
       operator?.userId || null, operator?.username || null, cid])
    if (resolvedAllocs.length) {
      await conn.query(
        'INSERT INTO fin_invoice_allocations (invoice_id, source_type, source_id, source_no, allocated_amount) VALUES ?',
        [resolvedAllocs.map(a => [r.insertId, a.sourceType, a.sourceId, a.sourceNo, a.allocatedAmount])],
      )
    }
    const result = { id: r.insertId }
    await opReq.completeOperationRequest(conn, op, {
      data: result,
      resourceType: 'fin_invoice',
      resourceId: r.insertId,
    })
    await conn.commit()
    logger.info(`录入${v.type === 1 ? '进项' : '销项'}发票 ${v.no} 价税${v.withTax} 账套${cid}`, { id: r.insertId, operatorId: operator?.userId }, 'accounting')
    return result
  } catch (e) {
    await conn.rollback()
    if (e.code === 'ER_DUP_ENTRY') throw new AppError(`发票 ${d.invoiceCode || ''} ${v.no} 已存在`, 400, 'INVOICE_DUP')
    throw e
  } finally {
    conn.release()
  }
}

// NULL 代码不受原唯一索引保护。账套锁将同一方向的查重与写入串行化。
// 双方均有税号时以税号为准，任一方缺税号时比较往来单位名称。
async function assertNoCodeLessDuplicate(conn, cid, { type, code, no, party, taxNo, date, excludeId = 0 }) {
  if (code || !no) return
  const [[duplicate]] = await conn.query(
    `SELECT id FROM fin_invoices
      WHERE company_id = ? AND invoice_type = ? AND invoice_no = ? AND invoice_date = ?
        AND (invoice_code IS NULL OR TRIM(invoice_code) = '') AND deleted_at IS NULL AND id <> ?
        AND CASE WHEN ? IS NOT NULL AND NULLIF(TRIM(party_tax_no), '') IS NOT NULL
                 THEN TRIM(party_tax_no) = ? ELSE TRIM(party_name) = ? END
      LIMIT 1`,
    [cid, type, no, fmtDate(date), excludeId, taxNo, taxNo, party],
  )
  if (duplicate) {
    const message = type === 1
      ? '同一供应商、开票日期和票号的无代码进项发票已存在，请核对原票'
      : '同一客户、开票日期和票号的无代码销项发票已存在，请核对原票'
    throw new AppError(message, 400, 'INVOICE_DUP')
  }
}

async function updateInvoice(id, d, operator, companyId = 1, { scopeWarehouseIds = null } = {}) {
  const cid = Number(companyId) || 1
  // 事务外读只用于「未提供字段」的合并与载荷校验；**状态与版本一律以锁内读到的为准**（见下）。
  const cur = await getInvoice(id, cid, { scopeWarehouseIds })
  const v = validatePayload({ ...cur, ...d })
  const code = optionalText(d.invoiceCode === undefined ? cur.invoiceCode : d.invoiceCode)
  const taxNo = optionalText(d.partyTaxNo === undefined ? cur.partyTaxNo : d.partyTaxNo)
  const date = fmtDate(d.invoiceDate ?? cur.invoiceDate)
  const conn = await pool.getConnection()
  try {
    // 锁序为账套、发票、订单。即使传入的是刷新后的版本号，也不能合并锁前已过期的值。
    await beginInvoiceWrite(conn, cid)
    const { row: locked } = await readInvoice(conn, id, cid, scopeWarehouseIds, { lock: true })
    if (Number(locked.status) !== 1) throw new AppError('仅待认证/已开具状态的发票可编辑', 400, 'INVOICE_LOCKED')
    // **乐观锁**（2026-09-27）：客户端必须回传它读取时看到的 `revision`。
    // 注意这与 status 是**两件事**，不要混称——status 只说明「这张票当前可编辑」，
    // `revision` 才说明「你手里那份是不是最新的」；没有它，两个并发编辑会互相**静默覆盖**
    // （隔离库实测 8/8 轮两次都 200、最终只留其一）。
    // 注意 `Number(null) === 0`：必须先判 null/undefined 再判整数，否则「没传」会被当成 0 ⇒ 误报 409。
    if (d.revision == null || !Number.isInteger(Number(d.revision))) {
      // 与商品侧同根因对齐（文案一致）：**先复制草稿再刷新/更新**；不武断断言"版本过旧"。
      throw new AppError('缺少编辑版本信息，本次修改未保存。请先复制需要保留的内容；浏览器请刷新加载新版，桌面端请更新后重新编辑。', 400, 'INVOICE_REVISION_REQUIRED')
    }
    const clientRev = Number(d.revision)
    if (clientRev !== Number(locked.revision) || cur.revision !== clientRev) {
      throw new AppError('这张发票已被其他人修改，请刷新后重新编辑', 409, 'INVOICE_CONCURRENT_MODIFIED')
    }
    // 发票类型不可修改（UPDATE 语句也不含 invoice_type 列）：若客户端传了不同的类型，
    // 明确拒绝。否则会按**另一类**去反查订单（销项查 purchase_orders / 反之），把关联写错，
    // 而单据上的 invoice_type 仍是原值——正是最难查的那类错账。
    if (d.invoiceType != null && Number(d.invoiceType) !== Number(cur.invoiceType)) {
      throw new AppError('发票类型不可修改', 400, 'INVOICE_TYPE_IMMUTABLE')
    }
    // 历史销项可能已重复。修改查重字段时排除本票重查，保留原身份时仍可补备注等。
    const identityChanged = code !== optionalText(locked.invoice_code) || v.no !== optionalText(locked.invoice_no)
      || v.party !== optionalText(locked.party_name) || taxNo !== optionalText(locked.party_tax_no)
      || date !== fmtDate(locked.invoice_date)
    if (cur.invoiceType === 1 || identityChanged) {
      await assertNoCodeLessDuplicate(conn, cid, {
        type: cur.invoiceType, code, no: v.no, party: v.party, taxNo, date, excludeId: Number(id),
      })
    }
    const next = sourceForEdit(cur, d)
    const hasAllocations = Array.isArray(d.allocations)
    if (!hasAllocations && cur.allocations.length && (next.sourceNo !== cur.sourceNo
        || (d.sourceId !== undefined && d.sourceId !== cur.sourceId)
        || (d.sourceType !== undefined && d.sourceType !== cur.sourceType))) {
      throw new AppError('这张发票已有分摊明细，修改关联单据时请同时更新分摊', 400, 'INVOICE_ALLOCATION_SOURCE_CONFLICT')
    }
    const resolvedAllocs = await resolveAndCheckAllocations(conn, {
      invoiceType: cur.invoiceType, partyName: v.party, amountWithTax: v.withTax,
      allocations: hasAllocations ? d.allocations : cur.allocations, excludeId: Number(id), scopeWarehouseIds,
    })
    let source
    if (resolvedAllocs.length) {
      source = sourceFromAllocations(resolvedAllocs, d)
    } else {
      const quota = await assertInvoiceQuota(
        {
          ...cur, ...d,
          invoiceType: cur.invoiceType,
          ...next,
          amountWithTax: v.withTax,
        },
        id,
        conn,
        { scopeWarehouseIds },
      )
      source = resolveSource(cur.invoiceType, {
        quota,
        fallbackSourceNo: next.sourceNo,
        explicitType: next.sourceType,
        explicitId: next.sourceId,
      })
    }
    const [r] = await conn.query(
      `UPDATE fin_invoices SET invoice_code=?, invoice_no=?, party_name=?, party_tax_no=?,
         amount_no_tax=?, tax_rate=?, tax_amount=?, amount_with_tax=?, invoice_date=?,
         source_type=?, source_id=?, source_no=?, remark=?, revision = revision + 1
       WHERE id=? AND status=1 AND revision=? AND company_id=? AND deleted_at IS NULL`,
      [code, v.no, v.party, taxNo,
       v.noTax, round4(d.taxRate ?? cur.taxRate), v.tax, v.withTax, date,
       source.sourceType, source.sourceId, source.sourceNo, d.remark ?? cur.remark,
       Number(id), clientRev, cid])
    if (r.affectedRows !== 1) {
      throw new AppError('这张发票已被其他人修改，请刷新后重新编辑', 409, 'INVOICE_CONCURRENT_MODIFIED')
    }
    if (hasAllocations) {
      await conn.query('DELETE FROM fin_invoice_allocations WHERE invoice_id = ?', [Number(id)])
      if (resolvedAllocs.length) {
        await conn.query(
          'INSERT INTO fin_invoice_allocations (invoice_id, source_type, source_id, source_no, allocated_amount) VALUES ?',
          [resolvedAllocs.map(a => [Number(id), a.sourceType, a.sourceId, a.sourceNo, a.allocatedAmount])],
        )
      }
    }
    await conn.commit()
    logger.info(`更新发票 [id=${id}]`, { operatorId: operator?.userId }, 'accounting')
  } catch (e) {
    await conn.rollback()
    if (e.code === 'ER_DUP_ENTRY') throw new AppError('发票代码+号码与已有发票重复', 400, 'INVOICE_DUP')
    throw e
  } finally {
    conn.release()
  }
}

async function changeStatus(id, action, operator, companyId = 1, { scopeWarehouseIds = null, requestKey = null } = {}) {
  const cid = Number(companyId) || 1
  const conn = await pool.getConnection()
  try {
    await beginInvoiceWrite(conn, cid)
    const { row } = await readInvoice(conn, id, cid, scopeWarehouseIds, { lock: true })
    const cur = fmt(row)
    const rule = TRANSITIONS[cur.invoiceType]?.[action]
    if (!Array.isArray(rule)) throw new AppError('该发票不支持此操作', 400, 'INVOICE_ACTION_INVALID')
    const [from, to] = rule
    const opReq = getOperationRequest()
    const op = await opReq.beginResourceOperationRequest(conn, {
      requestKey, action: 'invoice.status', resourceType: 'fin_invoice',
      resourceId: Number(id), userId: operator?.userId ?? null,
    })
    if (op.replay) {
      if (Number(op.responseData?.status) !== to) requestMismatch()
      await conn.commit()
      return op.responseData
    }
    const allowedFrom = Array.isArray(from) ? from : [from]
    if (!allowedFrom.includes(cur.status)) throw new AppError(`当前状态「${cur.statusName}」不可执行此操作`, 400, 'INVOICE_STATUS_INVALID')
    if (cur.invoiceType === 1 && action !== 'redFlush') {
      await assertNoCodeLessDuplicate(conn, cid, {
        type: cur.invoiceType, code: optionalText(cur.invoiceCode), no: cur.invoiceNo,
        party: cur.partyName, taxNo: optionalText(cur.partyTaxNo), date: cur.invoiceDate, excludeId: Number(id),
      })
    }
    const [r] = await conn.query(
      'UPDATE fin_invoices SET status=? WHERE id=? AND status=? AND company_id=? AND deleted_at IS NULL',
      [to, Number(id), cur.status, cid],
    )
    if (r.affectedRows !== 1) throw new AppError('状态已变化，请刷新重试', 409)
    const result = { status: to }
    await opReq.completeOperationRequest(conn, op, {
      data: result,
      resourceType: 'fin_invoice',
      resourceId: Number(id),
    })
    await conn.commit()
    logger.info(`发票 ${cur.invoiceNo || id} ${action} ${cur.status}→${to}`, { operatorId: operator?.userId }, 'accounting')
    return result
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

async function removeInvoice(id, operator, companyId = 1, { scopeWarehouseIds = null } = {}) {
  const cid = Number(companyId) || 1
  const cur = await withTransaction(async conn => {
    await assertValidCompanyAndLock(conn, cid)
    const { row } = await readInvoice(conn, id, cid, scopeWarehouseIds, { lock: true })
    const invoice = fmt(row)
    if (invoice.status !== 1) {
      throw new AppError(`当前状态「${invoice.statusName}」的发票不可删除`, 400, 'INVOICE_DELETE_LOCKED')
    }
    const [r] = await conn.query(
      'UPDATE fin_invoices SET deleted_at=NOW() WHERE id=? AND status=1 AND company_id=? AND deleted_at IS NULL',
      [Number(id), cid],
    )
    if (r.affectedRows !== 1) throw new AppError('发票状态已变化，请刷新重试', 409, 'INVOICE_STATUS_CHANGED')
    return invoice
  })
  logger.info(`删除发票 ${cur.invoiceNo}`, { operatorId: operator?.userId }, 'accounting')
}

/**
 * 采购/销售订单维度开票/收票跟踪工作台：
 *   - 默认按「资金账户勾选了 require_invoice=1（如对公基本户）」自动识别需要开票/收票的订单；
 *   - 混收混付时（如 ¥6,000 走公户 + ¥4,000 走现金），待开票基准取走指定账户的实收/实付净额（¥6,000），
 *     同时展示订单总额供对照；
 *   - 勾选 includeUnpaid=1（先票后款）时列出全部未取消订单，未走指定账户的按订单净额作为应开票参考基准；
 *   - 已登记过发票的订单即使未收付款也始终留在列表中，不丢失跟踪记录。
 */
async function getOrderInvoiceTracking({
  direction = 'sale',
  status = '',
  includeUnpaid = false,
  accountId = null,
  keyword = '',
  startDate = '',
  endDate = '',
  page = 1,
  pageSize = 20,
  scopeWarehouseIds = null,
} = {}, companyId = 1) {
  const dir = direction === 'purchase' ? 'purchase' : 'sale'
  const isSale = dir === 'sale'
  const cid = Number(companyId) || 1
  const invoiceType = isSale ? 2 : 1
  const sourceType = isSale ? 'sale_order' : 'purchase_order'
  const p = Math.max(1, Number(page) || 1)
  const ps = Math.min(200, Math.max(1, Number(pageSize) || 20))
  const incUnpaid = includeUnpaid === true || includeUnpaid === '1' || includeUnpaid === 'true'
  const filterAcctId = accountId != null && accountId !== '' && Number(accountId) > 0 ? Number(accountId) : null

  const [acctRows] = await pool.query(
    `SELECT id, code, name, type, account_no
       FROM finance_accounts
      WHERE company_id=? AND deleted_at IS NULL AND is_active = 1 AND require_invoice = 1
      ORDER BY sort_order ASC, id ASC`, [cid],
  )
  const invoiceAccounts = acctRows.map(a => ({
    id: Number(a.id),
    code: a.code,
    name: a.name,
    type: Number(a.type),
    accountNo: a.account_no || null,
  }))

  const emptySummary = {
    targetTotal: 0, invoicedTotal: 0, remainingTotal: 0,
    unbilledCount: 0, partialCount: 0, billedCount: 0, exemptCount: 0, totalCount: 0,
  }
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length === 0) {
    return { direction: dir, invoiceAccounts, summary: emptySummary, list: [], pagination: { page: p, pageSize: ps, total: 0 } }
  }

  const orderConds = ['o.deleted_at IS NULL', isSale ? 'o.status <> 5' : 'o.status <> 4']
  const orderParams = []
  if (Array.isArray(scopeWarehouseIds) && scopeWarehouseIds.length > 0) {
    if (isSale) {
      const scope = saleDocumentScopeFilter(scopeWarehouseIds, 'o.id')
      orderConds.push(`(1=1${scope.sql})`)
      orderParams.push(...scope.params)
    } else {
      orderConds.push('o.warehouse_id IN (?)')
      orderParams.push(scopeWarehouseIds)
    }
  }
  if (startDate) {
    orderConds.push('o.created_at >= ?')
    orderParams.push(`${String(startDate).slice(0, 10)} 00:00:00`)
  }
  if (endDate) {
    orderConds.push('o.created_at < DATE_ADD(?, INTERVAL 1 DAY)')
    orderParams.push(String(endDate).slice(0, 10))
  }
  const kw = String(keyword || '').trim()

  const orderSql = isSale
    ? `SELECT o.id, o.order_no, o.customer_id AS party_id, o.customer_name AS party_name,
              o.warehouse_id, o.warehouse_name, o.status AS order_status,
              GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.discount_amount, 0)) AS order_net_total,
              0 AS tax_included, 0 AS tax_rate,
              COALESCE(o.invoice_exempt, 0) AS invoice_exempt, o.created_at,
              pr.id AS payment_record_id, pr.total_amount AS pr_total, pr.paid_amount AS pr_paid
         FROM sale_orders o
         LEFT JOIN payment_records pr ON pr.type = 2 AND pr.order_id = o.id
        WHERE ${orderConds.join(' AND ')}
        ORDER BY o.created_at DESC, o.id DESC`
    : `SELECT o.id, o.order_no, o.supplier_id AS party_id, o.supplier_name AS party_name,
              o.warehouse_id, o.warehouse_name, o.status AS order_status,
              COALESCE(o.total_amount, 0) AS order_net_total,
              COALESCE(o.tax_included, 0) AS tax_included, COALESCE(o.tax_rate, 0) AS tax_rate,
              COALESCE(o.invoice_exempt, 0) AS invoice_exempt, o.created_at,
              pr.id AS payment_record_id, pr.total_amount AS pr_total, pr.paid_amount AS pr_paid
         FROM purchase_orders o
         LEFT JOIN payment_records pr ON pr.type = 1 AND pr.order_id = o.id
        WHERE ${orderConds.join(' AND ')}
        ORDER BY o.created_at DESC, o.id DESC`

  const [orders] = await pool.query(orderSql, orderParams)
  if (!orders.length) {
    return { direction: dir, invoiceAccounts, summary: emptySummary, list: [], pagination: { page: p, pageSize: ps, total: 0 } }
  }

  const orderIds = orders.map(o => Number(o.id))
  const orderNos = orders.map(o => o.order_no).filter(Boolean)
  const recordIds = orders.map(o => o.payment_record_id).filter(Boolean).map(Number)

  // 1) 汇总每张订单经由「开票/收票指定账户」实收/实付净额（支持直付、月结核销、预收预付核销与退款冲减）
  const payByRecord = new Map()
  if (recordIds.length) {
    const acctFilterSql = filterAcctId ? 'AND fa.id = ?' : ''
    // 客户退款另有一条负分录，供应商退款只有资金入账。两者均按完成单与对应资金流水
    // 归入实际退款账户，一张单只冲减一次。退款业务 ID 可能与退预收款的 ID 相同，必须核对单号。
    const refunds = isSale
      ? `SELECT r.payment_record_id, r.account_id, -r.amount, NULL
           FROM refund_orders r
           JOIN payment_records p ON p.id=r.payment_record_id AND p.type=2 AND p.order_id=r.sale_order_id
          WHERE r.payment_record_id IN (?) AND r.status=3 AND r.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM finance_account_transactions t
              WHERE t.biz_type=5 AND t.direction=2 AND t.biz_id=r.id AND t.biz_no=r.refund_no
                AND t.account_id=r.account_id AND t.amount=r.amount)`
      : `SELECT r.payment_record_id, r.income_account_id, -r.amount, NULL
           FROM supplier_refund_orders r
           JOIN payment_records p ON p.id=r.payment_record_id AND p.type=1 AND p.order_id=r.purchase_order_id
           JOIN finance_account_transactions t ON t.id=r.fund_transaction_id AND t.biz_type=6 AND t.direction=1
            AND t.biz_id=r.id AND t.biz_no=r.refund_no AND t.account_id=r.income_account_id AND t.amount=r.amount
          WHERE r.payment_record_id IN (?) AND r.status=3`
    const payParams = [recordIds, recordIds, cid]
    if (filterAcctId) payParams.push(filterAcctId)
    const [payRows] = await pool.query(
      `SELECT pe.record_id,
              COALESCE(SUM(pe.amount), 0) AS designated_net,
              GROUP_CONCAT(DISTINCT fa.name ORDER BY fa.id SEPARATOR '、') AS account_names,
              MAX(CASE WHEN pe.amount > 0 THEN pe.payment_date ELSE NULL END) AS last_pay_date
         FROM (
           SELECT e.record_id, COALESCE(e.account_id, rc.account_id) AS account_id, e.amount, e.payment_date
             FROM payment_entries e
             LEFT JOIN payment_receipts rc ON rc.id = e.receipt_id AND rc.deleted_at IS NULL
            WHERE e.record_id IN (?) AND (e.amount >= 0 OR COALESCE(e.method, '') <> 'refund')
           UNION ALL ${refunds}
         ) pe
         JOIN finance_accounts fa ON fa.id = pe.account_id
          AND fa.company_id=? AND fa.deleted_at IS NULL AND fa.require_invoice = 1 ${acctFilterSql}
        GROUP BY pe.record_id`,
      payParams,
    )
    for (const r of payRows) {
      payByRecord.set(Number(r.record_id), {
        designatedPaid: Math.max(0, round2(r.designated_net)),
        accountNames: r.account_names || '',
        lastPayDate: r.last_pay_date ? fmtDate(r.last_pay_date) : null,
      })
    }
  }

  // 2) 汇总每张订单已登记有效发票金额与发票号（单单直挂 + 多单分摊不重复计算）
  const invByOrderId = new Map()
  const orderIdByNo = new Map(orders.map(o => [String(o.order_no), Number(o.id)]))
  const numbers = orderNos.length ? orderNos : ['__NONE__']
  // 直挂和分摊在同一语句快照内读取，避免编辑切换来源的瞬间少算或重算。
  // 跨仓合开只保留本单已分摊的金额以免误导再开，不能披露无权查看的整票号码。
  const scope = invoiceVisibility(scopeWarehouseIds, 'fi')
  const [invoiceRows] = await pool.query(
    `SELECT fi.source_id, fi.source_no, fi.amount_with_tax AS amount, fi.invoice_no, fi.id AS invoice_id
       FROM fin_invoices fi
      WHERE fi.company_id = ? AND fi.invoice_type = ? AND fi.deleted_at IS NULL
        AND (fi.source_type IS NULL OR fi.source_type NOT IN ('expense', 'freight'))
        AND NOT ((fi.invoice_type = 2 AND fi.status = 2) OR (fi.invoice_type = 1 AND fi.status = 4))
        AND NOT EXISTS (SELECT 1 FROM fin_invoice_allocations a2 WHERE a2.invoice_id = fi.id)
        AND (fi.source_id IN (?) OR fi.source_no IN (?))
      UNION ALL
     SELECT a.source_id, a.source_no, a.allocated_amount, CASE WHEN ${scope.sql} THEN fi.invoice_no END, fi.id
       FROM fin_invoice_allocations a
       JOIN fin_invoices fi ON fi.id = a.invoice_id
      WHERE fi.company_id = ? AND fi.invoice_type = ? AND fi.deleted_at IS NULL
        AND NOT ((fi.invoice_type = 2 AND fi.status = 2) OR (fi.invoice_type = 1 AND fi.status = 4))
        AND a.source_type = ?
        AND (a.source_id IN (?) OR a.source_no IN (?))`,
    [cid, invoiceType, orderIds, numbers, ...scope.params, cid, invoiceType, sourceType, orderIds, numbers],
  )
  for (const r of invoiceRows) {
    const oid = r.source_id ? Number(r.source_id) : orderIdByNo.get(String(r.source_no || ''))
    if (!oid) continue
    const inv = invByOrderId.get(oid) || { cents: 0n, ids: new Set(), nos: new Set() }
    inv.cents += cashCents(r.amount)
    inv.ids.add(r.invoice_id)
    if (r.invoice_no) inv.nos.add(r.invoice_no)
    invByOrderId.set(oid, inv)
  }

  // 3) 拼装订单开票视图并按业务口径过滤
  const kwLower = kw.toLowerCase()
  const enriched = []
  for (const o of orders) {
    const oid = Number(o.id)
    const pay = o.payment_record_id ? payByRecord.get(Number(o.payment_record_id)) : null
    const designatedPaid = pay ? pay.designatedPaid : 0
    const inv = invByOrderId.get(oid)
    const invoicedAmount = inv ? cashNumber(inv.cents) : 0
    const orderTotal = round2(o.pr_total != null ? Number(o.pr_total) : Number(o.order_net_total))
    const paidTotal = round2(o.pr_paid != null ? Number(o.pr_paid) : 0)
    const exempt = Number(o.invoice_exempt) === 1

    // 默认仅跟踪「走了指定开票账户的订单」及「已经登记过发票的订单」；
    // 若用户指定具体账户则仅看走了该账户的订单；若勾选 includeUnpaid（先票后款）则全部展示。
    if (filterAcctId) {
      if (designatedPaid <= 0) continue
    } else if (!incUnpaid) {
      if (designatedPaid <= 0 && invoicedAmount <= 0) continue
    }

    // 应开/应收票金额基准：走了指定账户按指定账户实收/实付金额；未走指定账户（先票后款）按订单净总额
    const targetAmount = designatedPaid > 0 ? designatedPaid : orderTotal
    const remainingAmount = exempt ? 0 : Math.max(0, round2(targetAmount - invoicedAmount))
    let invoiceStatus = 'unbilled'
    if (exempt) invoiceStatus = 'exempt'
    else if (invoicedAmount <= 0) invoiceStatus = 'unbilled'
    else if (invoicedAmount + 0.005 < targetAmount) invoiceStatus = 'partial'
    else invoiceStatus = 'billed'

    const invoiceNos = inv ? [...inv.nos] : []
    const invoiceNosText = invoiceNos.join('、')
    if (kwLower) {
      const hay = `${o.order_no || ''} ${o.party_name || ''} ${invoiceNosText} ${pay?.accountNames || ''}`.toLowerCase()
      if (!hay.includes(kwLower)) continue
    }

    enriched.push({
      orderId: oid,
      orderNo: o.order_no,
      direction: dir,
      sourceType,
      partyId: o.party_id != null ? Number(o.party_id) : null,
      partyName: o.party_name || '',
      warehouseId: o.warehouse_id != null ? Number(o.warehouse_id) : null,
      warehouseName: o.warehouse_name || '',
      orderDate: fmtDate(o.created_at),
      lastPayDate: pay?.lastPayDate || null,
      orderTotal,
      paidTotal,
      designatedPaid,
      accountNames: pay?.accountNames || '',
      targetAmount,
      invoicedAmount,
      remainingAmount,
      invoiceCount: inv?.ids.size ?? 0,
      invoiceNos,
      invoiceStatus,
      invoiceExempt: exempt,
      taxIncluded: Number(o.tax_included) === 1,
      taxRate: Number(o.tax_rate || 0),
    })
  }

  const summary = { ...emptySummary }
  for (const r of enriched) {
    summary.totalCount += 1
    if (r.invoiceStatus === 'exempt') {
      summary.exemptCount += 1
      continue
    }
    summary.targetTotal = round2(summary.targetTotal + r.targetAmount)
    summary.invoicedTotal = round2(summary.invoicedTotal + r.invoicedAmount)
    summary.remainingTotal = round2(summary.remainingTotal + r.remainingAmount)
    if (r.invoiceStatus === 'unbilled') summary.unbilledCount += 1
    else if (r.invoiceStatus === 'partial') summary.partialCount += 1
    else if (r.invoiceStatus === 'billed') summary.billedCount += 1
  }

  const filtered = status ? enriched.filter(r => r.invoiceStatus === status) : enriched
  const total = filtered.length
  const list = filtered.slice((p - 1) * ps, p * ps)
  return {
    direction: dir,
    invoiceAccounts,
    summary,
    list,
    pagination: { page: p, pageSize: ps, total },
  }
}

async function setOrderInvoiceExempt({ direction, orderId, exempt, scopeWarehouseIds = null }, operator) {
  const dir = direction === 'purchase' ? 'purchase' : 'sale'
  const oid = Number(orderId)
  if (!Number.isSafeInteger(oid) || oid <= 0) throw new AppError('订单 ID 无效', 400)
  const table = dir === 'purchase' ? 'purchase_orders' : 'sale_orders'
  const label = dir === 'purchase' ? '采购单' : '销售单'
  const row = await withTransaction(async conn => {
    assertSqlIdentifier(table, 'invoice exemption order')
    const [[order]] = await conn.query(`SELECT id, order_no, warehouse_id FROM ${table} WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [oid])
    if (!order) throw new AppError(`${label}不存在`, 404)
    await assertOrderInScope(conn, dir === 'purchase' ? 'purchase_order' : 'sale_order', order, scopeWarehouseIds)
    await conn.query(`UPDATE ${table} SET invoice_exempt = ? WHERE id = ? AND deleted_at IS NULL`, [exempt ? 1 : 0, oid])
    return order
  })
  logger.info(`${label} ${row.order_no} 开票豁免=${exempt ? 1 : 0}`, { operatorId: operator?.userId }, 'accounting')
  return { direction: dir, orderId: oid, invoiceExempt: Boolean(exempt) }
}

module.exports = {
  listInvoices, getInvoice, createInvoice, updateInvoice, changeStatus, removeInvoice,
  assertInvoiceQuota, getOrderInvoiceTracking, setOrderInvoiceExempt,
}
