/**
 * 会计凭证生成引擎（文档 10 · Phase 1 · 设计 §5）
 *
 * 架构原则（硬约束，见 §5.1/§11）：
 *  - 凭证是业务事实的**投影**：本引擎**只读业务事实表、只写 acct_***，绝不 UPDATE payment_records /
 *    inventory_stock / finance_accounts / 采购销售单等任何业务表。
 *  - **全量重算 + 幂等**：按 UNIQUE(company_id, source_type, source_id, source_period) upsert。同一业务事件反复生成不新增；
 *    采购结算、销售及损益和年度结转金额变化追加反冲/新版本，归零或来源消失也显式反冲；其它来源沿用 upsert。
 *    source_hash 未变则跳过；采购/销售来源人工冲销后停止自动恢复。
 *  - **借贷平衡**：每张凭证入库前 assert（借合计 === 贷合计），不平抛错不入库。
 *  - 不塞进任何结算事务；由用户在凭证页点「生成本期凭证」或（将来）定时任务触发，走独立事务。
 *
 * 毛额口径（关键，避免退货双减，见设计 §10 勾稽）：
 *  - 采购结算(1)用**毛额** SUM(putaway×采购价)（未扣退货），采购退货(7)单独一张冲 → 净额=payment_records(type=1)。
 *  - 销售收入(2)用**毛额** SUM(shipped×售价)，销售退货(8)单独冲 → 净额=payment_records(type=2)。
 *  - 销售成本(3)用**毛额** SUM(shipped×cost_snapshot)，销售退货(8)冲回成本。
 *
 * 事实来源与口径依据均在 constants/voucherSource.js §5.2 与两次调用链调研中确认。
 */

const crypto = require('crypto')
const AppError = require('../../utils/AppError')
const logger = require('../../utils/logger')
const { SOURCE_TYPES, DIR, OPERATING_FUND_COMPANY_ID, fundAccountCode } = require('../../constants/voucherSource')
const { SALE_TYPES, loadSaleShipmentFacts, projectSaleShipments, reconcileSalePeriods } = require('./voucher-sale-periods')
const { lockAccountingCompany } = require('./accounting.period-lock')
const { reviseSourceVoucher } = require('./voucher-source-revisions')
const { normalizeSaleLegs, saleBalance } = require('./voucher-sale-money')
const { beijingTodayYmd } = require('../../utils/backendTime')

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

/** mysql2 的 DATE/DATETIME 返回 Date 对象或字符串，按北京时间统一成 'YYYY-MM-DD' */
function toDateStr(v) {
  if (!v) {
    throw new AppError('凭证缺少业务发生日期', 500, 'ACCT_VOUCHER_NO_DATE')
  }
  if (v instanceof Date) return beijingTodayYmd(v)
  return String(v).slice(0, 10)
}
const periodOf = (dateStr) => dateStr.slice(0, 4) + dateStr.slice(5, 7)

// ─── 科目解析 ────────────────────────────────────────────────────────────────

async function loadAccountMap(conn, companyId = 1) {
  const [rows] = await conn.query(
    'SELECT id, code, name, is_leaf FROM acct_accounts WHERE company_id = ? AND deleted_at IS NULL',
    [Number(companyId) || 1],
  )
  const map = new Map()
  for (const r of rows) {
    map.set(r.code, {
      id: r.id,
      name: r.name,
      isLeaf: r.is_leaf === undefined ? true : Boolean(Number(r.is_leaf)),
    })
  }
  return map
}
function resolveAccount(map, code) {
  const a = map.get(code)
  if (!a) throw new AppError(`凭证映射所需科目 ${code} 不存在（请勿删除预置科目）`, 500, 'ACCT_MAPPING_MISSING_ACCOUNT')
  if (a.isLeaf === false) throw new AppError(`凭证映射所需科目 ${code} 已非明细科目，无法直接入账`, 500, 'ACCT_MAPPING_NON_LEAF_ACCOUNT')
  return a
}

// ─── 平衡与指纹 ──────────────────────────────────────────────────────────────

function assertBalanced(legs) {
  const debit = round2(legs.filter(l => l.direction === DIR.DEBIT).reduce((s, l) => s + l.amount, 0))
  const credit = round2(legs.filter(l => l.direction === DIR.CREDIT).reduce((s, l) => s + l.amount, 0))
  if (debit !== credit) {
    throw new AppError(`凭证借贷不平：借 ${debit} ≠ 贷 ${credit}`, 500, 'ACCT_VOUCHER_UNBALANCED')
  }
  return { debit, credit }
}
function hashSpec(voucherDate, legs) {
  const payload = JSON.stringify({
    d: voucherDate,
    legs: legs.map(l => [l.code, l.direction, l.amount, l.auxId ?? null, l.auxName ?? null]),
  })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

// ─── 凭证号序列分配（按期间 记-YYYYMM-序号） ─────────────────────────────────

async function makeSeqAllocator(conn, companyId = 1) {
  const cid = Number(companyId) || 1
  const cache = new Map()
  return async (period) => {
    if (!cache.has(period)) {
      const [[row]] = await conn.query(
        `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(voucher_no,'-',-1) AS UNSIGNED)), 0) AS mx
           FROM acct_vouchers WHERE period = ? AND company_id = ? FOR UPDATE`,
        [period, cid],
      )
      cache.set(period, Number(row.mx) || 0)
    }
    const next = cache.get(period) + 1
    cache.set(period, next)
    return next
  }
}

// ─── upsert 单张凭证 ─────────────────────────────────────────────────────────

async function insertEntries(conn, voucherId, legs, accountMap) {
  if (!legs.length) return
  const rows = legs.map((l, idx) => {
    const acct = resolveAccount(accountMap, l.code)
    return [
      voucherId, idx + 1, acct.id, l.code, acct.name, l.direction, l.amount, l.summary || null,
      l.auxType || 0, l.auxId || null, l.auxName || null,
    ]
  })
  await conn.query(
    `INSERT INTO acct_voucher_entries
       (voucher_id, line_no, account_id, account_code, account_name, direction, amount, summary, aux_type, aux_id, aux_name)
     VALUES ?`,
    [rows],
  )
}

async function upsertVoucher(conn, spec, accountMap, allocSeq, createdBy, companyId = 1) {
  const cid = Number(companyId) || 1
  const isSale = SALE_TYPES.includes(spec.sourceType)
  const revisable = isSale || [SOURCE_TYPES.PURCHASE_SETTLE,SOURCE_TYPES.PERIOD_CLOSE,SOURCE_TYPES.PERIOD_CLOSE_Y].includes(spec.sourceType)
  const isExactMoney = isSale || spec.sourceType === SOURCE_TYPES.SUPPLIER_REFUND_IN
  const legs = isExactMoney ? normalizeSaleLegs(spec.legs) : spec.legs
    .map(l => ({ ...l, amount: round2(l.amount) }))
    .filter(l => l.amount > 0)
  if (!legs.length && !revisable) return { skipped: true, reason: 'empty' }
  const { debit, credit } = isExactMoney ? saleBalance(legs) : assertBalanced(legs)
  const voucherDate = toDateStr(spec.voucherDate)
  const period = periodOf(voucherDate)
  const hash = hashSpec(voucherDate, legs)
  // 固定资产、工资等也直接调用此入口，不能只在凭证页面服务层保护结账边界。
  const { assertPeriodOpen } = require('./accounting.period.service')
  await assertPeriodOpen(conn, period, cid)

  const [[existing]] = await conn.query(
    'SELECT id, voucher_no, source_hash, status, period FROM acct_vouchers WHERE company_id = ? AND source_type = ? AND source_id = ? AND source_period = ? FOR UPDATE',
    [cid, spec.sourceType, spec.sourceId, spec.sourcePeriod || ''],
  )

  if (existing && revisable) {
    return reviseSourceVoucher(conn, { root: existing, spec, legs, voucherDate, period, hash, debit, credit,
      accountMap, allocSeq, createdBy, companyId: cid, insertEntries })
  }
  if (legs.length === 0) return { skipped: true, reason: 'empty' }

  if (existing) {
    // 已冲销(3)的凭证不再被自动重算覆盖（保留冲销痕迹）；正常凭证 hash 未变则跳过
    if (existing.status === 3) return { skipped: true, reason: 'reversed', id: existing.id }
    if (existing.source_hash === hash) return { skipped: true, reason: 'unchanged', id: existing.id }
    if (existing.period !== period) await assertPeriodOpen(conn, existing.period, cid)
    await conn.query(
      `UPDATE acct_vouchers
          SET voucher_date = ?, period = ?, source_no = ?, summary = ?,
              total_debit = ?, total_credit = ?, source_hash = ?, status = 1
        WHERE id = ?`,
      [voucherDate, period, spec.sourceNo || null, spec.summary || null, debit, credit, hash, existing.id],
    )
    await conn.query('DELETE FROM acct_voucher_entries WHERE voucher_id = ?', [existing.id])
    await insertEntries(conn, existing.id, legs, accountMap)
    return { updated: true, id: existing.id }
  }

  const seq = await allocSeq(period)
  const voucherNo = `记-${period}-${String(seq).padStart(4, '0')}`
  const [r] = await conn.query(
    `INSERT INTO acct_vouchers
       (company_id, voucher_no, voucher_date, period, source_type, source_id, source_period, source_no, summary,
        total_debit, total_credit, status, source_hash, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [cid, voucherNo, voucherDate, period, spec.sourceType, spec.sourceId, spec.sourcePeriod || '', spec.sourceNo || null,
     spec.summary || null, debit, credit, hash, createdBy || null],
  )
  await insertEntries(conn, r.insertId, legs, accountMap)
  return { created: true, id: r.insertId }
}

// ─── 事件 → 凭证规格 builders（只读业务事实） ────────────────────────────────

/**
 * 事件1：采购入库结算应付。新分位单按原POI预算投影已审上架量；旧单保留原量价毛额。
 * 有进项发票（Phase3 价税分离，§5.3）：借 库存商品(不含税) + 借 进项税额222101(发票税额) / 贷 应付账款(毛额含税)。
 * 应付方(2202)恒为毛额 → 与 payment_records 勾稽口径不变；税额从 1405 里拆出，库存按不含税更准。
 * taxByPO: Map<poId, 进项税额合计>。税额 clamp 至不超过毛额，避免不含税为负。
 */
async function buildPurchaseSettle(conn, taxByPO, { orderIds = null } = {}) {
  // 期末核对仅检查本期来源及本期凭证锚点；普通全量生成保留原合同。
  if (orderIds !== null && (!Array.isArray(orderIds) || orderIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new AppError('采购凭证来源范围无效', 400)
  }
  if (orderIds !== null && orderIds.length === 0) return []
  const orderFilter = orderIds === null ? '' : ' AND pr.order_id IN (?)'
  const [rows] = await conn.query(`
    SELECT pr.order_id AS poId, pr.order_no, pr.created_at AS vdate,
           po.supplier_id, po.supplier_name, po.warehouse_id, po.total_amount AS order_total, po.cash_basis,
           po.tax_included, po.tax_rate,
           COALESCE((
             SELECT SUM(iti.putaway_qty * poi.unit_price)
               FROM inbound_tasks it
               JOIN inbound_task_items iti ON iti.task_id = it.id
               JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
              WHERE iti.purchase_order_id = pr.order_id AND it.deleted_at IS NULL
                AND it.status <> 5 AND it.audit_status = 1
                -- 来源一致性（2026-09-18 审计 [35]）：明细行必须确实属于本采购单且同一商品。
                -- 少了这两条，来源错位的行会静默不参与求和 → 毛额被算成 0，再被自动红冲刷掉
                -- 账面应付，而 payment_records 上的账款还在（两边对不上）。
                AND poi.order_id = iti.purchase_order_id AND poi.product_id = iti.product_id
           ), 0) AS gross
      FROM payment_records pr
      JOIN purchase_orders po ON po.id = pr.order_id
     WHERE pr.type = 1 AND pr.order_id IS NOT NULL${orderFilter}`, orderIds === null ? [] : [orderIds])
  // 生成凭证前先证明来源完整（与结算侧 recomputePurchasePayable 同一套校验，这里是同一份实现）：
  // 历史脏单（purchase_item_id 为空/指向别的单/别的商品）**必须报业务错误**，不能产出 0 金额凭证——
  // 0 金额会走到 upsertVoucher 的 PURCHASE_SETTLE 分支触发自动红冲，账面应付被写掉。
  // 放在 rows.map 之前：既在「已有凭证」判定之前，也在「无既有凭证则跳过」之前。
  const { assertPurchaseSettlementSources } = require('../inbound-tasks/inbound-purchase-source')
  for (const r of rows) await assertPurchaseSettlementSources(conn, Number(r.poId))
  const cashRows = rows.filter(row => row.cash_basis != null)
  const cashGrossByPO = new Map()
  if (cashRows.length) {
    const purchaseCash = require('../purchase/purchase.cash-money')
    const cash = require('../../utils/cashMoney')
    const { decimalUnits } = require('./voucher-sale-money')
    const ids = cashRows.map(row => Number(row.poId))
    // Two batched readonly fact sets. Never project gross from the AP net cache:
    // executed PR has its own voucher and must not be subtracted a second time.
    const [sourceItems] = await conn.query(
      `SELECT id, order_id, product_id, unit, quantity, unit_price, amount
         FROM purchase_order_items WHERE order_id IN (?) ORDER BY order_id, id`, [ids],
    )
    const [receipts] = await conn.query(
      `SELECT iti.purchase_order_id AS orderId, iti.purchase_item_id AS itemId,
              iti.product_id AS productId, it.warehouse_id AS warehouseId, iti.putaway_qty AS quantity
         FROM inbound_task_items iti JOIN inbound_tasks it ON it.id=iti.task_id
        WHERE iti.purchase_order_id IN (?) AND it.deleted_at IS NULL
          AND it.status<>5 AND it.audit_status=1
        ORDER BY iti.purchase_order_id, iti.purchase_item_id, iti.id`, [ids],
    )
    const originalsByPO = new Map(ids.map(id => [id, new Map()]))
    const receiptsByPO = new Map(ids.map(id => [id, []]))
    for (const item of sourceItems) {
      const originals = originalsByPO.get(Number(item.order_id))
      if (!originals || originals.has(Number(item.id))) purchaseCash.review('凭证原采购明细来源重复或越界')
      originals.set(Number(item.id), item)
    }
    for (const receipt of receipts) {
      const actual = receiptsByPO.get(Number(receipt.orderId))
      if (!actual) purchaseCash.review('凭证已审核收货来源越界')
      actual.push(receipt)
    }
    for (const row of cashRows) {
      const basis = purchaseCash.parseBasis(row.cash_basis)
      const originals = originalsByPO.get(Number(row.poId))
      if (Number(basis.snapshot.orderId) !== Number(row.poId)
        || Number(basis.snapshot.supplierId) !== Number(row.supplier_id)
        || Number(basis.snapshot.warehouseId) !== Number(row.warehouse_id)
        || basis.gross !== cash.storedCashCents(row.order_total, '原采购合计')
        || originals.size !== basis.snapshot.items.length) purchaseCash.review('凭证原采购身份或预算已变化')
      const quantities = new Map()
      for (const original of basis.snapshot.items) {
        const source = originals.get(Number(original.id))
        if (!source || Number(source.product_id) !== Number(original.productId) || source.unit !== original.unit
          || decimalUnits(source.quantity, 2) !== decimalUnits(original.quantity, 2)
          || decimalUnits(source.unit_price, 8) !== decimalUnits(original.unitPrice, 8)
          || cash.storedCashCents(source.amount, '原采购行金额') !== basis.budgets.get(Number(original.id))) {
          purchaseCash.review('凭证原采购行量价或分预算已变化')
        }
        quantities.set(Number(original.id), 0n)
      }
      for (const receipt of receiptsByPO.get(Number(row.poId))) {
        const source = originals.get(Number(receipt.itemId))
        if (!source || Number(receipt.productId) !== Number(source.product_id)
          || Number(receipt.warehouseId) !== Number(row.warehouse_id)) purchaseCash.review('凭证实收来源或仓库不一致')
        quantities.set(Number(source.id), quantities.get(Number(source.id)) + decimalUnits(receipt.quantity, 2))
      }
      const vector = Array.from(quantities, ([id, value]) => ({ id, quantity: `${value / 100n}.${String(value % 100n).padStart(2, '0')}` }))
      cashGrossByPO.set(Number(row.poId), cash.cashNumber(purchaseCash.cashTarget(basis.snapshot, vector)))
    }
  }
  return rows.map(r => {
    const gross = cashGrossByPO.has(Number(r.poId)) ? cashGrossByPO.get(Number(r.poId)) : round2(r.gross)
    const invoiceTax = round2(taxByPO.get(Number(r.poId)) || 0)
    const rate = Number(r.tax_rate || 0)
    const isTaxIncludedPo = Number(r.tax_included || 0) === 1 && rate > 0
    // 明确标记含税的采购单按税率对实收毛额拆税：不含税入 1405，未认证税额入 222104 待认证进项税额；
    // 进项发票认证时再由 INPUT_VAT_CERTIFY 凭证借 222101 / 贷 222104，严防未认证提前抵扣增值税。
    // 未标记含税的历史单据沿用已认证进项发票税额直接入 222101。
    const derivedTax = isTaxIncludedPo
      ? round2(gross - gross / (1 + rate))
      : invoiceTax
    const tax = Math.min(derivedTax, gross)
    const noTax = round2(gross - tax)
    const legs = [{ code: '1405', direction: DIR.DEBIT, amount: noTax, summary: '采购入库' }]
    if (tax > 0) {
      legs.push({
        code: isTaxIncludedPo ? '222104' : '222101',
        direction: DIR.DEBIT,
        amount: tax,
        summary: isTaxIncludedPo ? '待认证进项税额' : '进项税额',
      })
    }
    legs.push({ code: '2202', direction: DIR.CREDIT, amount: gross, auxType: 1, auxId: r.supplier_id || null, auxName: r.supplier_name || null, summary: '应付账款' })
    return { sourceType: SOURCE_TYPES.PURCHASE_SETTLE, sourceId: r.poId, sourceNo: r.order_no, voucherDate: r.vdate,
      summary: `采购入库结算应付 ${r.order_no || ''}`.trim(), legs }
  })
}

/**
 * 事件2：销售出库确认收入。无发票：借 应收账款1122〔客户〕 / 贷 主营业务收入6001，毛额=SUM(shipped×售价)。
 * 有销项发票（§5.3）：借 应收账款(毛额含税) / 贷 主营业务收入(不含税) + 贷 销项税额222102(发票税额)。
 * 应收方(1122)为已发原值扣分摊折扣后的净额，退货独立冲回；税额从收入里拆出。taxBySO: Map<soId, 销项税额合计>（不含已红冲）。
 */
async function buildSaleRevenue(conn, taxBySO = new Map()) {
  return projectSaleShipments(await loadSaleShipmentFacts(conn), taxBySO).filter(s => s.sourceType === SOURCE_TYPES.SALE_REVENUE)
}

/** 按实际出库期间结转首次固化的销售行成本快照。 */
async function buildSaleCogs(conn) {
  return projectSaleShipments(await loadSaleShipmentFacts(conn)).filter(s => s.sourceType === SOURCE_TYPES.SALE_COGS)
}

/**
 * 事件4/5/6：收款/付款/费用报销。以 finance_account_transactions（资金进出唯一事实源）为驱动，
 * 一笔资金流水只投影到资金账户所属账套。现金/银行由 finance_accounts.type 决定。
 *   收款(biz_type=1)：借 银行/现金 / 贷 应收账款〔客户〕
 *   付款(biz_type=2)：借 应付账款〔供应商〕 / 贷 银行/现金
 *   报销(biz_type=3)：借 管理费用6602（费用类别→科目映射暂缺，统一落管理费用）/ 贷 银行/现金
 *   退款(biz_type=5)：借 应收账款〔客户〕 / 贷 银行/现金（2026-08-21 审计修复：
 *     此前退款写 OUT 流水减余额但凭证体系无分录，资金账实不勾稽）
 *   余额调整(biz_type=4)：不生成凭证（无对应会计事件）
 */
async function buildFundVouchers(conn, companyId = OPERATING_FUND_COMPANY_ID) {
  const [rows] = await conn.query(`
    SELECT t.id AS txnId, t.biz_type, t.biz_id, t.biz_no, t.direction, t.amount, t.party_name,
           t.happened_at AS vdate, t.voucher_date_override AS vdate_override,
           t.counterpart_account_code, t.transfer_pair_id, t.remark,
           fa.type AS acctType
      FROM finance_account_transactions t
      JOIN finance_accounts fa ON fa.id = t.account_id
     WHERE t.biz_type IN (1, 2, 3, 5, 7, 10) AND fa.company_id = ?`, [companyId])

  // 费用报销按费用类别映射科目（未配置 account_code 时回退 6602，保证存量兼容）
  const expenseBizIds = [...new Set(rows.filter(r => Number(r.biz_type) === 3 && r.biz_id != null).map(r => Number(r.biz_id)))]
  const expenseLegsByClaim = new Map()
  if (expenseBizIds.length) {
    const [claimRows] = await conn.query(`
      SELECT eci.claim_id, COALESCE(NULLIF(TRIM(ec.account_code), ''), '6602') AS acct_code,
             COALESCE(SUM(eci.amount), 0) AS amt
        FROM expense_claim_items eci
        LEFT JOIN expense_categories ec ON ec.id = eci.category_id
       WHERE eci.claim_id IN (?)
       GROUP BY eci.claim_id, COALESCE(NULLIF(TRIM(ec.account_code), ''), '6602')`,
      [expenseBizIds],
    )
    for (const cr of claimRows) {
      const cid = Number(cr.claim_id)
      const list = expenseLegsByClaim.get(cid) || []
      const amt = round2(cr.amt)
      if (amt > 0) list.push({ code: String(cr.acct_code), amount: amt })
      expenseLegsByClaim.set(cid, list)
    }
  }

  // 内部互转（biz_type=7）：只按转出流水（direction=2）配对生成 1 张凭证，避免转入转出双计
  const transferPairIds = [...new Set(rows.filter(r => Number(r.biz_type) === 7 && Number(r.direction) === 2 && r.transfer_pair_id != null).map(r => Number(r.transfer_pair_id)))]
  const transferDestByPair = new Map()
  if (transferPairIds.length) {
    const [pairRows] = await conn.query(`
      SELECT t.id, fa.type AS acctType, fa.name AS acctName
        FROM finance_account_transactions t
        JOIN finance_accounts fa ON fa.id = t.account_id
       WHERE t.id IN (?)`,
      [transferPairIds],
    )
    for (const pr of pairRows) transferDestByPair.set(Number(pr.id), pr)
  }

  const specs = []
  for (const r of rows) {
    const amount = round2(r.amount)
    if (amount <= 0) continue
    const fundCode = fundAccountCode(r.acctType)
    const voucherDate = r.vdate_override || r.vdate
    const backfillTag = r.vdate_override ? '（跨期补录）' : ''
    const bizType = Number(r.biz_type)
    if (bizType === 1) {
      specs.push({
        sourceType: SOURCE_TYPES.RECEIPT_IN, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `收款核销 ${r.party_name || ''}`.trim() + backfillTag,
        legs: [
          { code: fundCode, direction: DIR.DEBIT, amount, summary: '收款' },
          { code: '1122', direction: DIR.CREDIT, amount, auxType: 1, auxName: r.party_name || null, summary: '应收账款' },
        ],
      })
    } else if (bizType === 2) {
      specs.push({
        sourceType: SOURCE_TYPES.PAYMENT_OUT, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `付款核销 ${r.party_name || ''}`.trim() + backfillTag,
        legs: [
          { code: '2202', direction: DIR.DEBIT, amount, auxType: 1, auxName: r.party_name || null, summary: '应付账款' },
          { code: fundCode, direction: DIR.CREDIT, amount, summary: '付款' },
        ],
      })
    } else if (bizType === 3) {
      const catLegs = r.biz_id != null ? expenseLegsByClaim.get(Number(r.biz_id)) : null
      const debitSum = catLegs ? round2(catLegs.reduce((s, x) => s + x.amount, 0)) : 0
      const debitLegs = catLegs && catLegs.length && debitSum === amount
        ? catLegs.map(x => ({ code: x.code, direction: DIR.DEBIT, amount: x.amount, summary: '费用报销' }))
        : [{ code: '6602', direction: DIR.DEBIT, amount, summary: '管理费用' }]
      specs.push({
        sourceType: SOURCE_TYPES.EXPENSE_PAY, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `费用报销付款 ${r.party_name || ''}`.trim() + backfillTag,
        legs: [
          ...debitLegs,
          { code: fundCode, direction: DIR.CREDIT, amount, summary: '付款' },
        ],
      })
    } else if (bizType === 5) {
      // 退款出账：钱退回客户，冲减应收账款——与收款凭证对称
      specs.push({
        sourceType: SOURCE_TYPES.REFUND_PAY, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `退款 ${r.party_name || ''}`.trim() + backfillTag,
        legs: [
          { code: '1122', direction: DIR.DEBIT, amount, auxType: 1, auxName: r.party_name || null, summary: '应收账款' },
          { code: fundCode, direction: DIR.CREDIT, amount, summary: '退款' },
        ],
      })
    } else if (bizType === 7 && Number(r.direction) === 2) {
      const dest = r.transfer_pair_id != null ? transferDestByPair.get(Number(r.transfer_pair_id)) : null
      const destCode = dest ? fundAccountCode(dest.acctType) : fundCode
      specs.push({
        sourceType: SOURCE_TYPES.FUND_TRANSFER, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `内部资金互转 ${r.remark || ''}`.trim() + backfillTag,
        legs: [
          { code: destCode, direction: DIR.DEBIT, amount, summary: '内部转入' },
          { code: fundCode, direction: DIR.CREDIT, amount, summary: '内部转出' },
        ],
      })
    } else if (bizType === 10 && r.counterpart_account_code) {
      const cp = String(r.counterpart_account_code).trim()
      const isIn = Number(r.direction) === 1
      specs.push({
        sourceType: SOURCE_TYPES.FUND_OTHER, sourceId: r.txnId, sourceNo: r.biz_no, voucherDate,
        summary: `${r.remark || (isIn ? '其他资金收入' : '其他资金支出')}${backfillTag}`,
        legs: isIn
          ? [
            { code: fundCode, direction: DIR.DEBIT, amount, summary: '资金收入' },
            { code: cp, direction: DIR.CREDIT, amount, summary: r.remark || '对方科目' },
          ]
          : [
            { code: cp, direction: DIR.DEBIT, amount, summary: r.remark || '对方科目' },
            { code: fundCode, direction: DIR.CREDIT, amount, summary: '资金支出' },
          ],
      })
    }
  }
  return specs
}

/**
 * 事件7：采购退货出库冲应付。仅关联原采购单的退货冲减 2202，无源退货不改应付故不单边冲 2202。
 * 进项税额转出（不含税成本口径）：若原采购单有已认证/抵扣进项发票（taxByPO）或标记含税（po.tax_included=1 且 tax_rate>0），
 * 则按退货占比（或税率反算）冲回 222101 进项税额，贷方 1405 库存商品仅冲不含税净额；无税时全额冲 1405。
 */
async function buildPurchaseReturn(conn, taxByPO = new Map()) {
  const [rows] = await conn.query(`
    SELECT pr.id, pr.return_no, pr.purchase_order_id, pr.supplier_id, pr.supplier_name, pr.total_amount,
           COALESCE(pr.executed_at, pr.updated_at) AS vdate,
           po.total_amount AS po_total_amount, po.tax_included AS po_tax_included, po.tax_rate AS po_tax_rate
      FROM purchase_returns pr
      LEFT JOIN purchase_orders po ON po.id = pr.purchase_order_id
     WHERE pr.status = 3 AND pr.deleted_at IS NULL AND pr.purchase_order_id IS NOT NULL`)
  const specs = []
  for (const r of rows) {
    const total = round2(r.total_amount)
    if (total <= 0) continue
    let taxRev = 0
    const poTax = Number(taxByPO?.get?.(Number(r.purchase_order_id)) || 0)
    const poTotal = Number(r.po_total_amount || 0)
    const poRate = Number(r.po_tax_rate || 0)
    const isTaxIncludedPo = Number(r.po_tax_included || 0) === 1 && poRate > 0
    // 与 buildPurchaseSettle 严格对称：含税单按税率拆税，已认证进项冲 222101，未认证冲 222104；
    // 未标含税的历史单按原单已认证进项票占比冲 222101。
    if (isTaxIncludedPo) {
      taxRev = Math.min(total, round2(total - total / (1 + poRate)))
    } else if (poTax > 0 && poTotal > 0) {
      taxRev = Math.min(total, round2(poTax * (total / poTotal)))
    }
    const taxCode = isTaxIncludedPo && poTax <= 0 ? '222104' : '222101'
    const taxSummary = taxCode === '222104' ? '待认证进项税额转出' : '进项税额转出'
    const netInventory = round2(total - taxRev)
    const legs = [
      { code: '2202', direction: DIR.DEBIT, amount: total, auxType: 1, auxId: r.supplier_id || null, auxName: r.supplier_name || null, summary: '冲减应付' },
    ]
    if (netInventory > 0) {
      legs.push({ code: '1405', direction: DIR.CREDIT, amount: netInventory, summary: '退货出库' })
    }
    if (taxRev > 0) {
      legs.push({ code: taxCode, direction: DIR.CREDIT, amount: taxRev, summary: taxSummary })
    }
    specs.push({
      sourceType: SOURCE_TYPES.PURCHASE_RETURN,
      sourceId: r.id,
      sourceNo: r.return_no,
      voucherDate: r.vdate,
      summary: `采购退货冲应付 ${r.return_no || ''}`.trim(),
      legs,
    })
  }
  return specs
}

/**
 * 事件8：销售退货入库冲收入与成本。一张凭证 4 分录：
 *   借 主营业务收入6001（冲）+ 借 库存商品1405（退回入库）
 *   贷 应收账款1122〔客户〕 + 贷 主营业务成本6401（冲）
 * 仅关联原销售单的退货冲减应收；优先实际净额回执，旧关联单按合格量 × 退货单价。
 * 成本冲回额 = SUM((合格入库量)×原出库 cost_snapshot)（**只反转当初已确认的成本**，见下方注释）。
 */
async function buildSaleReturn(conn, taxBySO = new Map()) {
  const commercialAmounts=await require('./voucher-sale-returns').loadCommercialReturnVoucherAmounts(conn)
  const ordinaryAmounts=await require('../sale/sale.ordinary-return-money').voucherAmounts(conn)
  const [rows] = await conn.query(`
    SELECT sr.id, sr.sale_order_id, sr.return_no, sr.customer_id, sr.customer_name,
           COALESCE(sr.executed_at, sr.updated_at) AS vdate,
           COALESCE(so.total_amount - COALESCE(so.discount_amount, 0), 0) AS soNetTotal,
           COALESCE(SUM(CASE WHEN sri.dispatch_component_id IS NOT NULL THEN cri.financial_amount ELSE (rti.checked_qty - rti.rejected_qty) * sri.unit_price END), 0) AS arAmount,
           COALESCE(SUM((rti.checked_qty - rti.rejected_qty) * COALESCE(soi.cost_snapshot, 0)), 0) AS cogsBack
      FROM sale_returns sr
      LEFT JOIN sale_orders so ON so.id = sr.sale_order_id
      JOIN return_tasks rt ON rt.return_id = sr.id AND rt.return_type = 'sale' AND rt.deleted_at IS NULL
      JOIN return_task_items rti ON rti.task_id = rt.id
      JOIN sale_return_items sri ON sri.id = rti.return_item_id
      LEFT JOIN sale_commercial_refund_receipts cri ON cri.return_item_id=sri.id
      LEFT JOIN sale_order_items soi ON soi.id = sri.sale_item_id AND soi.order_id = sr.sale_order_id
     WHERE sr.status = 3 AND sr.deleted_at IS NULL
     GROUP BY sr.id, sr.sale_order_id, sr.return_no, sr.customer_id, sr.customer_name, COALESCE(sr.executed_at, sr.updated_at), so.total_amount, so.discount_amount`)
  const [[{missing}]]=await conn.query(`SELECT COUNT(*) AS missing FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.return_id LEFT JOIN sale_commercial_refund_receipts r ON r.return_item_id=sri.id WHERE sr.status=3 AND sr.deleted_at IS NULL AND sri.dispatch_component_id IS NOT NULL AND r.id IS NULL`)
  if(Number(missing))throw new AppError('已执行成套退货缺少来源退款记录',409,'SALE_COMMERCIAL_SOURCE_INVALID')
  const specs = []
  for (const r of rows) {
    // 无原单的退货只执行仓库业务，没有可冲回的原销售应收或出库成本。
    if (r.sale_order_id == null) continue
    const ar = commercialAmounts.has(Number(r.id)) ? Number(commercialAmounts.get(Number(r.id)))
      : ordinaryAmounts.has(Number(r.id)) ? Number(ordinaryAmounts.get(Number(r.id))) : round2(r.arAmount)
    const cogs = round2(r.cogsBack)
    if (ar <= 0 && cogs <= 0) continue
    const legs = []
    if (ar > 0) {
      // 原销售单有未红冲销项税额时，按退货占比同步冲减 222102 销项税额，避免多缴增值税
      const soTax = Number(taxBySO?.get?.(Number(r.sale_order_id)) || 0)
      const soNetTotal = Number(r.soNetTotal || 0)
      const taxRev = soTax > 0 && soNetTotal > 0 ? Math.min(ar, round2(soTax * (ar / soNetTotal))) : 0
      const revRev = round2(ar - taxRev)
      if (revRev > 0) legs.push({ code: '6001', direction: DIR.DEBIT, amount: revRev, summary: '冲减收入' })
      if (taxRev > 0) legs.push({ code: '222102', direction: DIR.DEBIT, amount: taxRev, summary: '销项税额冲减' })
      legs.push({ code: '1122', direction: DIR.CREDIT, amount: ar, auxType: 1, auxId: r.customer_id || null, auxName: r.customer_name || null, summary: '冲减应收' })
    }
    if (cogs > 0) {
      legs.push({ code: '1405', direction: DIR.DEBIT, amount: cogs, summary: '退货入库' })
      legs.push({ code: '6401', direction: DIR.CREDIT, amount: cogs, summary: '冲回成本' })
    }
    specs.push({
      sourceType: SOURCE_TYPES.SALE_RETURN, sourceId: r.id, sourceNo: r.return_no, voucherDate: r.vdate,
      summary: `${ar > 0 ? '销售退货冲收入与成本' : '销售退货冲回成本'} ${r.return_no || ''}`.trim(), legs,
    })
  }
  return specs
}

/**
 * 事件9：盘盈/盘亏。盘盈 借 库存商品1405 / 贷 待处理财产损溢1901；盘亏 借1901 / 贷1405。
 * 金额 = |diff_qty| × COALESCE(avg_cost, cost_price)（源系统不存成本，引擎自算，按商品口径）。
 * 一张盘点单可同时有盈有亏，合并为一张凭证的两对分录。
 */
async function buildStockCheck(conn) {
  const [rows] = await conn.query(`
    SELECT ic.id, ic.check_no, ic.updated_at AS vdate,
           COALESCE(SUM(CASE WHEN ici.diff_qty > 0 THEN ici.diff_qty * COALESCE(ici.unit_cost_snapshot, NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0) ELSE 0 END), 0) AS gain,
           COALESCE(SUM(CASE WHEN ici.diff_qty < 0 THEN -ici.diff_qty * COALESCE(ici.unit_cost_snapshot, NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0) ELSE 0 END), 0) AS loss
      FROM inventory_checks ic
      JOIN inventory_check_items ici ON ici.check_id = ic.id
      JOIN product_items p ON p.id = ici.product_id
     WHERE ic.status = 2 AND ic.deleted_at IS NULL
     GROUP BY ic.id, ic.check_no, ic.updated_at`)
  const specs = []
  for (const r of rows) {
    const gain = round2(r.gain)
    const loss = round2(r.loss)
    if (gain <= 0 && loss <= 0) continue
    const legs = []
    if (gain > 0) {
      legs.push({ code: '1405', direction: DIR.DEBIT, amount: gain, summary: '盘盈入账' })
      legs.push({ code: '1901', direction: DIR.CREDIT, amount: gain, summary: '盘盈' })
    }
    if (loss > 0) {
      legs.push({ code: '1901', direction: DIR.DEBIT, amount: loss, summary: '盘亏' })
      legs.push({ code: '1405', direction: DIR.CREDIT, amount: loss, summary: '盘亏出账' })
    }
    specs.push({
      sourceType: SOURCE_TYPES.STOCK_CHECK, sourceId: r.id, sourceNo: r.check_no, voucherDate: r.vdate,
      summary: `盘点盈亏 ${r.check_no || ''}`.trim(), legs,
    })
  }
  return specs
}

/**
 * 事件10：库存报废核销。按报废台账纯不含税成本快照（disposal_scrapped.unit_cost_snapshot，
 * 历史空快照回退有效成本，永不取售价）借 1901 待处理财产损溢 / 贷 1405 库存商品。
 */
async function buildInventoryDisposal(conn) {
  const [rows] = await conn.query(`
    SELECT o.id, o.disposal_no, COALESCE(o.disposed_at, o.updated_at) AS vdate,
           COALESCE(SUM(ds.quantity * COALESCE(ds.unit_cost_snapshot, NULLIF(p.avg_cost, 0), NULLIF(p.cost_price, 0), 0)), 0) AS loss
      FROM inventory_disposal_orders o
      JOIN disposal_scrapped ds ON ds.disposal_id = o.id
      JOIN product_items p ON p.id = ds.product_id
     WHERE o.status = 4 AND o.deleted_at IS NULL
     GROUP BY o.id, o.disposal_no, COALESCE(o.disposed_at, o.updated_at)`)
  const specs = []
  for (const r of rows) {
    const loss = round2(r.loss)
    if (loss <= 0) continue
    specs.push({
      sourceType: SOURCE_TYPES.INVENTORY_DISPOSAL,
      sourceId: r.id,
      sourceNo: r.disposal_no,
      voucherDate: r.vdate,
      summary: `库存报废核销 ${r.disposal_no || ''}`.trim(),
      legs: [
        { code: '1901', direction: DIR.DEBIT, amount: loss, summary: '存货报废损失' },
        { code: '1405', direction: DIR.CREDIT, amount: loss, summary: '报废冲减库存商品' },
      ],
    })
  }
  return specs
}

// ─── 生成入口 ────────────────────────────────────────────────────────────────

/**
 * 全量生成/重算凭证。在调用方开启的事务连接上执行（引擎不自开事务）。
 * @param {*} conn 事务连接
 * @param {{period?: string, createdBy?: number, closedPeriods?: Set<string>}} opts period='YYYYMM' 只生成该期间(按 voucher_date)；省略=全部。closedPeriods=已结账期间集合，命中跳过（账面已锁定）。
 * @returns {{created,updated,unchanged,reversed,empty,skippedClosed,total}}
 */
/**
 * 加载价税分离所需的发票税额（Phase3）。进项按 PO 合计（全部非删除发票），
 * 销项按 SO 合计（排除已红冲 status=2）。无 fin_invoices 表（迁移未到）时返回空 Map，不影响生成。
 */
async function loadTaxMaps(conn, companyId = 1, closedPeriods = null) {
  const cid = Number(companyId) || 1
  const empty = { taxByPO: new Map(), taxBySO: new Map(), crossPeriodSaleInvoices: [] }
  try {
    // 严格按 company_id 隔离，并合并单单直连（source_id）与汇总发票分摊明细（fin_invoice_allocations）
    const [poRows] = await conn.query(`
      SELECT f.source_id AS id, COALESCE(SUM(f.tax_amount),0) tax FROM fin_invoices f
       WHERE f.invoice_type=1 AND f.source_type='purchase_order' AND f.source_id IS NOT NULL
         AND f.status IN (2, 3) AND f.deleted_at IS NULL
         AND f.company_id = ?
       GROUP BY f.source_id`,
      [cid],
    )
    const taxByPO = new Map(poRows.map(r => [Number(r.id), Number(r.tax)]))
    try {
      const [poAlloc] = await conn.query(`
        SELECT a.source_id AS id,
               COALESCE(SUM(ROUND(CASE WHEN f.amount_with_tax <> 0 THEN f.tax_amount * a.allocated_amount / f.amount_with_tax ELSE 0 END, 2)), 0) AS tax
          FROM fin_invoice_allocations a
          JOIN fin_invoices f ON f.id = a.invoice_id
         WHERE f.invoice_type=1 AND a.source_type='purchase_order'
           AND f.status IN (2, 3) AND f.deleted_at IS NULL AND f.company_id = ?
           AND NOT (f.source_type='purchase_order' AND f.source_id=a.source_id)
         GROUP BY a.source_id`,
        [cid],
      )
      for (const r of poAlloc) {
        const id = Number(r.id)
        taxByPO.set(id, round2((taxByPO.get(id) || 0) + Number(r.tax || 0)))
      }
    } catch (e) {
      if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e
    }

    const [soInvRows] = await conn.query(`
      SELECT f.id AS invoiceId, f.invoice_no, f.source_id AS soId, f.tax_amount AS tax,
             f.invoice_date,
             (SELECT DATE_FORMAT(MIN(wt.shipped_at), '%Y%m')
                FROM warehouse_tasks wt
               WHERE wt.sale_order_id = f.source_id AND wt.task_type = 'sale_out'
                 AND wt.status = 7 AND wt.deleted_at IS NULL) AS firstShipPeriod
        FROM fin_invoices f
       WHERE f.invoice_type=2 AND f.source_type='sale_order' AND f.source_id IS NOT NULL
         AND f.status<>2 AND f.deleted_at IS NULL
         AND f.company_id = ?`,
      [cid],
    )
    const closed = closedPeriods instanceof Set ? closedPeriods : new Set()
    const taxBySO = new Map()
    const crossPeriodSaleInvoices = []
    for (const r of soInvRows) {
      const soId = Number(r.soId)
      const invDate = toDateStr(r.invoice_date)
      const invPeriod = periodOf(invDate)
      const tax = round2(r.tax)
      // 若出库首期已结账且发票开票在后续期间，绝不回溯修改已结账月份的 SALE_REVENUE，
      // 改为在开票当期生成独立的 INVOICE_TAX_ADJUST 税额调整凭证
      if (r.firstShipPeriod && invPeriod > r.firstShipPeriod && closed.has(r.firstShipPeriod)) {
        crossPeriodSaleInvoices.push({
          invoiceId: Number(r.invoiceId),
          invoiceNo: r.invoice_no,
          voucherDate: invDate,
          taxAmount: tax,
        })
      } else {
        taxBySO.set(soId, round2((taxBySO.get(soId) || 0) + tax))
      }
    }
    try {
      const [soAlloc] = await conn.query(`
        SELECT a.source_id AS soId, f.id AS invoiceId, f.invoice_no, f.invoice_date,
               ROUND(CASE WHEN f.amount_with_tax <> 0 THEN f.tax_amount * a.allocated_amount / f.amount_with_tax ELSE 0 END, 2) AS tax,
               (SELECT DATE_FORMAT(MIN(wt.shipped_at), '%Y%m')
                  FROM warehouse_tasks wt
                 WHERE wt.sale_order_id = a.source_id AND wt.task_type = 'sale_out'
                   AND wt.status = 7 AND wt.deleted_at IS NULL) AS firstShipPeriod
          FROM fin_invoice_allocations a
          JOIN fin_invoices f ON f.id = a.invoice_id
         WHERE f.invoice_type=2 AND a.source_type='sale_order'
           AND f.status<>2 AND f.deleted_at IS NULL AND f.company_id = ?
           AND NOT (f.source_type='sale_order' AND f.source_id=a.source_id)`,
        [cid],
      )
      for (const r of soAlloc) {
        const soId = Number(r.soId)
        const invDate = toDateStr(r.invoice_date)
        const invPeriod = periodOf(invDate)
        const tax = round2(r.tax)
        if (r.firstShipPeriod && invPeriod > r.firstShipPeriod && closed.has(r.firstShipPeriod)) {
          crossPeriodSaleInvoices.push({
            invoiceId: Number(r.invoiceId),
            invoiceNo: r.invoice_no,
            voucherDate: invDate,
            taxAmount: tax,
          })
        } else {
          taxBySO.set(soId, round2((taxBySO.get(soId) || 0) + tax))
        }
      }
    } catch (e) {
      if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e
    }
    return { taxByPO, taxBySO, crossPeriodSaleInvoices }
  } catch (e) {
    if (e && e.code === 'ER_NO_SUCH_TABLE') return empty
    throw e
  }
}

/**
 * 进项发票认证转抵扣凭证（INPUT_VAT_CERTIFY）：
 * 针对已认证/已抵扣的进项票（invoice_type=1, status IN (2,3)）：
 * - 关联含税采购单（po.tax_included=1）：采购入库已挂 222104 待认证进项税额，
 *   认证当期（COALESCE(certified_at, invoice_date)）借 222101 进项税额 / 贷 222104 待认证进项税额；
 * - 关联费用/运费等独立进项票：借 222101 / 贷对应费用科目（运费 6601，其他费用 6602）。
 * （未标含税的历史采购单已由 buildPurchaseSettle 直接入 222101，此处自动跳过不重复入账。）
 */
async function buildInputVatCertify(conn, companyId = 1) {
  const cid = Number(companyId) || 1
  try {
    const [rows] = await conn.query(`
      SELECT f.id, f.invoice_no, f.tax_amount, f.source_type, f.source_id,
             COALESCE(f.certified_at, f.invoice_date) AS vdate,
             po.tax_included AS po_tax_included, po.tax_rate AS po_tax_rate,
             EXISTS(
               SELECT 1 FROM fin_invoice_allocations a
                 JOIN purchase_orders po2 ON po2.id = a.source_id
                WHERE a.invoice_id = f.id AND a.source_type = 'purchase_order'
                  AND po2.tax_included = 1 AND po2.tax_rate > 0
             ) AS has_tax_included_alloc
        FROM fin_invoices f
        LEFT JOIN purchase_orders po ON f.source_type = 'purchase_order' AND po.id = f.source_id
       WHERE f.company_id = ? AND f.invoice_type = 1 AND f.status IN (2, 3) AND f.deleted_at IS NULL`,
      [cid],
    )
    const specs = []
    for (const r of rows) {
      const tax = round2(r.tax_amount)
      if (tax === 0) continue
      const isTaxIncludedPo = (r.source_type === 'purchase_order' && Number(r.po_tax_included || 0) === 1 && Number(r.po_tax_rate || 0) > 0)
        || Number(r.has_tax_included_alloc || 0) === 1
      const isNonPoExpense = r.source_type === 'expense_claim' || r.source_type === 'freight_settlement'
      if (!isTaxIncludedPo && !isNonPoExpense) continue
      const creditCode = isTaxIncludedPo ? '222104' : (r.source_type === 'freight_settlement' ? '6601' : '6602')
      const absTax = Math.abs(tax)
      const legs = tax > 0
        ? [
          { code: '222101', direction: DIR.DEBIT, amount: absTax, summary: '进项税额认证抵扣' },
          { code: creditCode, direction: DIR.CREDIT, amount: absTax, summary: isTaxIncludedPo ? '结转待认证进项税额' : '进项税额抵扣冲费用' },
        ]
        : [
          { code: creditCode, direction: DIR.DEBIT, amount: absTax, summary: isTaxIncludedPo ? '红字冲回待认证进项' : '红字进项调整' },
          { code: '222101', direction: DIR.CREDIT, amount: absTax, summary: '红字进项税额转出' },
        ]
      specs.push({
        sourceType: SOURCE_TYPES.INPUT_VAT_CERTIFY,
        sourceId: Number(r.id),
        sourceNo: r.invoice_no,
        voucherDate: r.vdate,
        summary: `进项发票认证转抵扣 ${r.invoice_no || ''}`.trim(),
        legs,
      })
    }
    return specs
  } catch (e) {
    if (e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR')) return []
    throw e
  }
}

/** 跨月补开销项发票税额调整凭证（INVOICE_TAX_ADJUST）：不修改已结账月收入，在开票月借 6001 / 贷 222102 */
function buildInvoiceTaxAdjust(crossPeriodSaleInvoices = []) {
  const byInv = new Map()
  for (const item of crossPeriodSaleInvoices) {
    const id = Number(item.invoiceId)
    const cur = byInv.get(id) || { invoiceId: id, invoiceNo: item.invoiceNo, voucherDate: item.voucherDate, taxAmount: 0 }
    cur.taxAmount = round2(cur.taxAmount + Number(item.taxAmount || 0))
    byInv.set(id, cur)
  }
  const specs = []
  for (const inv of byInv.values()) {
    if (inv.taxAmount === 0) continue
    const absTax = Math.abs(inv.taxAmount)
    specs.push({
      sourceType: SOURCE_TYPES.INVOICE_TAX_ADJUST,
      sourceId: inv.invoiceId,
      sourceNo: inv.invoiceNo,
      voucherDate: inv.voucherDate,
      summary: `跨期销项发票税额调整 ${inv.invoiceNo || ''}`.trim(),
      legs: inv.taxAmount > 0
        ? [
          { code: '6001', direction: DIR.DEBIT, amount: absTax, summary: '跨期开票价税分离调整' },
          { code: '222102', direction: DIR.CREDIT, amount: absTax, summary: '销项税额' },
        ]
        : [
          { code: '222102', direction: DIR.DEBIT, amount: absTax, summary: '红字销项税额冲减' },
          { code: '6001', direction: DIR.CREDIT, amount: absTax, summary: '红字发票价税调整' },
        ],
    })
  }
  return specs
}

/** 结账只读校验销售投影完整性（Option A：仅经营主账套 company_id=1 拥有单租户进销存来源）。 */
async function assertSalePeriodCurrent(conn, period, companyId = 1) {
  const cid = Number(companyId) || 1
  if (cid !== OPERATING_FUND_COMPANY_ID) return
  await lockAccountingCompany(conn, cid)
  const [closedRows] = await conn.query('SELECT period FROM acct_periods WHERE company_id=? AND status=2 FOR UPDATE', [cid])
  const { taxBySO } = await loadTaxMaps(conn, cid, new Set(closedRows.map(r => r.period)))
  const facts = await loadSaleShipmentFacts(conn)
  await reconcileSalePeriods(conn, projectSaleShipments(facts, taxBySO), {
    companyId: cid, requireCurrentPeriod: period, orderIds: new Set(facts.orders.map(o => Number(o.soId))),
  })
}

/** 结账只读校验当期有源采购退货凭证完整性：未生成或金额/日期已陈旧则拒绝结账。 */
async function assertPurchaseReturnPeriodCurrent(conn, period, companyId = 1) {
  const cid = Number(companyId) || 1
  if (cid !== OPERATING_FUND_COMPANY_ID) return
  const { taxByPO } = await loadTaxMaps(conn, cid)
  const specs = (await buildPurchaseReturn(conn, taxByPO)).filter(spec => periodOf(toDateStr(spec.voucherDate)) === period)
  if (!specs.length) return
  const sourceIds = specs.map(s => Number(s.sourceId))
  const [booked] = await conn.query(
    `SELECT id, source_id, period, status, source_hash
       FROM acct_vouchers
      WHERE company_id = ? AND source_type = ? AND source_id IN (?) AND source_period = ''
      FOR UPDATE`,
    [cid, SOURCE_TYPES.PURCHASE_RETURN, sourceIds],
  )
  const bySourceId = new Map(booked.map(v => [Number(v.source_id), v]))
  for (const spec of specs) {
    const voucher = bySourceId.get(Number(spec.sourceId))
    const normalizedLegs = spec.legs.map(l => ({ ...l, amount: round2(l.amount) })).filter(l => l.amount > 0)
    const expectedHash = hashSpec(toDateStr(spec.voucherDate), normalizedLegs)
    // 人工冲销(status=3)视为会计已显式处置，不阻断结账；未生成、错期或陈旧均拒绝结账
    if (!voucher) {
      throw new AppError(
        `期间 ${period} 的采购退货 ${spec.sourceNo || `#${spec.sourceId}`} 尚未生成会计凭证，请先生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.PURCHASE_RETURN, sourceId: Number(spec.sourceId), reason: '采购退货凭证未生成' },
      )
    }
    if (Number(voucher.status) === 3) continue
    if (voucher.period !== period || ![1, 2].includes(Number(voucher.status)) || voucher.source_hash !== expectedHash) {
      throw new AppError(
        `期间 ${period} 的采购退货 ${spec.sourceNo || `#${spec.sourceId}`} 凭证已陈旧或期间不符，请先重新生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.PURCHASE_RETURN, sourceId: Number(spec.sourceId), reason: '采购退货凭证已陈旧或期间不符' },
      )
    }
  }
}

/** 结账只读校验当期有源销售退货凭证完整性：未生成或金额/日期已陈旧则拒绝结账。 */
async function assertSaleReturnPeriodCurrent(conn, period, companyId = 1) {
  const cid = Number(companyId) || 1
  if (cid !== OPERATING_FUND_COMPANY_ID) return
  const [closedRows] = await conn.query('SELECT period FROM acct_periods WHERE company_id=? AND status=2 FOR UPDATE', [cid])
  const { taxBySO } = await loadTaxMaps(conn, cid, new Set(closedRows.map(r => r.period)))
  const specs = (await buildSaleReturn(conn, taxBySO)).filter(spec => periodOf(toDateStr(spec.voucherDate)) === period)
  if (!specs.length) return
  const sourceIds = specs.map(s => Number(s.sourceId))
  const [booked] = await conn.query(
    `SELECT id, source_id, period, status, source_hash
       FROM acct_vouchers
      WHERE company_id = ? AND source_type = ? AND source_id IN (?) AND source_period = ''
      FOR UPDATE`,
    [cid, SOURCE_TYPES.SALE_RETURN, sourceIds],
  )
  const bySourceId = new Map(booked.map(v => [Number(v.source_id), v]))
  for (const spec of specs) {
    const voucher = bySourceId.get(Number(spec.sourceId))
    const normalizedLegs = spec.legs.map(l => ({ ...l, amount: round2(l.amount) })).filter(l => l.amount > 0)
    const expectedHash = hashSpec(toDateStr(spec.voucherDate), normalizedLegs)
    // 人工冲销(status=3)视为会计已显式处置，不阻断结账；未生成、错期或陈旧均拒绝结账
    if (!voucher) {
      throw new AppError(
        `期间 ${period} 的销售退货 ${spec.sourceNo || `#${spec.sourceId}`} 尚未生成会计凭证，请先生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.SALE_RETURN, sourceId: Number(spec.sourceId), reason: '销售退货凭证未生成' },
      )
    }
    if (Number(voucher.status) === 3) continue
    if (voucher.period !== period || ![1, 2].includes(Number(voucher.status)) || voucher.source_hash !== expectedHash) {
      throw new AppError(
        `期间 ${period} 的销售退货 ${spec.sourceNo || `#${spec.sourceId}`} 凭证已陈旧或期间不符，请先重新生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.SALE_RETURN, sourceId: Number(spec.sourceId), reason: '销售退货凭证已陈旧或期间不符' },
      )
    }
  }
}

/** 结账只读校验当期库存报废凭证完整性：未生成或金额/日期已陈旧则拒绝结账。 */
async function assertInventoryDisposalPeriodCurrent(conn, period, companyId = 1) {
  const cid = Number(companyId) || 1
  if (cid !== OPERATING_FUND_COMPANY_ID) return
  const specs = (await buildInventoryDisposal(conn)).filter(spec => periodOf(toDateStr(spec.voucherDate)) === period)
  if (!specs.length) return
  const sourceIds = specs.map(s => Number(s.sourceId))
  const [booked] = await conn.query(
    `SELECT id, source_id, period, status, source_hash
       FROM acct_vouchers
      WHERE company_id = ? AND source_type = ? AND source_id IN (?) AND source_period = ''
      FOR UPDATE`,
    [cid, SOURCE_TYPES.INVENTORY_DISPOSAL, sourceIds],
  )
  const bySourceId = new Map(booked.map(v => [Number(v.source_id), v]))
  for (const spec of specs) {
    const voucher = bySourceId.get(Number(spec.sourceId))
    const normalizedLegs = spec.legs.map(l => ({ ...l, amount: round2(l.amount) })).filter(l => l.amount > 0)
    const expectedHash = hashSpec(toDateStr(spec.voucherDate), normalizedLegs)
    if (!voucher) {
      throw new AppError(
        `期间 ${period} 的库存报废 ${spec.sourceNo || `#${spec.sourceId}`} 尚未生成会计凭证，请先生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.INVENTORY_DISPOSAL, sourceId: Number(spec.sourceId), reason: '库存报废凭证未生成' },
      )
    }
    if (Number(voucher.status) === 3) continue
    if (voucher.period !== period || ![1, 2].includes(Number(voucher.status)) || voucher.source_hash !== expectedHash) {
      throw new AppError(
        `期间 ${period} 的库存报废 ${spec.sourceNo || `#${spec.sourceId}`} 凭证已陈旧或期间不符，请先重新生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.INVENTORY_DISPOSAL, sourceId: Number(spec.sourceId), reason: '库存报废凭证已陈旧或期间不符' },
      )
    }
  }
}

/** 结账只读校验当期盘点盈亏凭证完整性：未生成或金额/日期已陈旧则拒绝结账。 */
async function assertStockCheckPeriodCurrent(conn, period, companyId = 1) {
  const cid = Number(companyId) || 1
  if (cid !== OPERATING_FUND_COMPANY_ID) return
  const specs = (await buildStockCheck(conn)).filter(spec => periodOf(toDateStr(spec.voucherDate)) === period)
  if (!specs.length) return
  const sourceIds = specs.map(s => Number(s.sourceId))
  const [booked] = await conn.query(
    `SELECT id, source_id, period, status, source_hash
       FROM acct_vouchers
      WHERE company_id = ? AND source_type = ? AND source_id IN (?) AND source_period = ''
      FOR UPDATE`,
    [cid, SOURCE_TYPES.STOCK_CHECK, sourceIds],
  )
  const bySourceId = new Map(booked.map(v => [Number(v.source_id), v]))
  for (const spec of specs) {
    const voucher = bySourceId.get(Number(spec.sourceId))
    const normalizedLegs = spec.legs.map(l => ({ ...l, amount: round2(l.amount) })).filter(l => l.amount > 0)
    const expectedHash = hashSpec(toDateStr(spec.voucherDate), normalizedLegs)
    if (!voucher) {
      throw new AppError(
        `期间 ${period} 的盘点单 ${spec.sourceNo || `#${spec.sourceId}`} 尚未生成会计凭证，请先生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.STOCK_CHECK, sourceId: Number(spec.sourceId), reason: '盘点盈亏凭证未生成' },
      )
    }
    if (Number(voucher.status) === 3) continue
    if (voucher.period !== period || ![1, 2].includes(Number(voucher.status)) || voucher.source_hash !== expectedHash) {
      throw new AppError(
        `期间 ${period} 的盘点单 ${spec.sourceNo || `#${spec.sourceId}`} 凭证已陈旧或期间不符，请先重新生成本期业务凭证再结账`,
        409,
        'ACCT_BUSINESS_VOUCHER_REQUIRED',
        { period, sourceType: SOURCE_TYPES.STOCK_CHECK, sourceId: Number(spec.sourceId), reason: '盘点盈亏凭证已陈旧或期间不符' },
      )
    }
  }
}

async function buildUnbilledPayable(conn) {
  const [rows] = await conn.query(`
    SELECT pr.id, pr.order_no, pr.party_name, pr.total_amount,
           COALESCE(pr.business_date, pr.created_at) AS vdate,
           pr.debit_account_code,
           EXISTS (SELECT 1 FROM logistics_freight_settlements fs WHERE fs.payment_record_id = pr.id) AS is_freight
      FROM payment_records pr
     WHERE pr.type = 1 AND pr.order_id IS NULL AND pr.debit_account_code IS NOT NULL`)
  return rows.map(r => {
    const amount = round2(r.total_amount)
    if (amount <= 0) return null
    const isFreight = Number(r.is_freight) === 1
    return {
      sourceType: isFreight ? SOURCE_TYPES.FREIGHT_SETTLE : SOURCE_TYPES.MANUAL_PAYABLE,
      sourceId: Number(r.id),
      sourceNo: r.order_no || null,
      voucherDate: r.vdate,
      summary: `${isFreight ? '运费结算应付' : '手工应付'} ${r.party_name || ''}`.trim(),
      legs: [
        { code: String(r.debit_account_code), direction: DIR.DEBIT, amount, summary: isFreight ? '销售费用-运费' : '费用' },
        { code: '2202', direction: DIR.CREDIT, amount, auxType: 1, auxName: r.party_name || null, summary: '应付账款' },
      ],
    }
  }).filter(Boolean)
}

/** 非单据手工应收（type=2, order_id IS NULL, credit_account_code IS NOT NULL）：借 1122 / 贷 对方科目 */
async function buildUnbilledReceivable(conn) {
  try {
    const [rows] = await conn.query(`
      SELECT pr.id, pr.order_no, pr.party_name, pr.total_amount,
             COALESCE(pr.business_date, pr.created_at) AS vdate,
             pr.credit_account_code
        FROM payment_records pr
       WHERE pr.type = 2 AND pr.order_id IS NULL AND pr.credit_account_code IS NOT NULL`)
    return rows.map(r => {
      const amount = round2(r.total_amount)
      if (amount <= 0) return null
      return {
        sourceType: SOURCE_TYPES.MANUAL_RECEIVABLE,
        sourceId: Number(r.id),
        sourceNo: r.order_no || null,
        voucherDate: r.vdate,
        summary: `手工应收 ${r.party_name || ''}`.trim(),
        legs: [
          { code: '1122', direction: DIR.DEBIT, amount, auxType: 1, auxName: r.party_name || null, summary: '应收账款' },
          { code: String(r.credit_account_code), direction: DIR.CREDIT, amount, summary: '对方科目' },
        ],
      }
    }).filter(Boolean)
  } catch (e) {
    if (e && e.code === 'ER_BAD_FIELD_ERROR') return []
    throw e
  }
}

/** 应收/应付调整凭证（坏账核销 6701 / 折让抹零 6603 / 营业外收入 6301 等，来源 payment_adjustments） */
async function buildPaymentAdjustments(conn) {
  try {
    const [rows] = await conn.query(`
      SELECT id, adjust_no, party_type, party_id, party_name, adjust_type, amount, account_code,
             business_date AS vdate, reason
        FROM payment_adjustments
       WHERE status = 1`)
    const specs = []
    for (const r of rows) {
      const amount = round2(r.amount)
      if (amount <= 0) continue
      const isReceivable = Number(r.party_type) === 2
      const acctCode = String(r.account_code || (r.adjust_type === 'bad_debt' ? '6701' : '6603'))
      const legs = isReceivable
        ? [
          { code: acctCode, direction: DIR.DEBIT, amount, summary: r.reason || '应收调整/核销' },
          { code: '1122', direction: DIR.CREDIT, amount, auxType: 1, auxId: r.party_id || null, auxName: r.party_name || null, summary: '冲减应收账款' },
        ]
        : [
          { code: '2202', direction: DIR.DEBIT, amount, auxType: 1, auxId: r.party_id || null, auxName: r.party_name || null, summary: '冲减应付账款' },
          { code: acctCode, direction: DIR.CREDIT, amount, summary: r.reason || '应付调整/核销' },
        ]
      specs.push({
        sourceType: SOURCE_TYPES.PAYMENT_ADJUSTMENT,
        sourceId: Number(r.id),
        sourceNo: r.adjust_no,
        voucherDate: r.vdate,
        summary: `往来调整(${r.adjust_type}) ${r.party_name || ''}`.trim(),
        legs,
      })
    }
    return specs
  } catch (e) {
    if (e && e.code === 'ER_NO_SUCH_TABLE') return []
    throw e
  }
}

async function generateVouchers(conn, { period = null, createdBy = null, closedPeriods = null, companyId = 1 } = {}) {
  const cid = Number(companyId) || 1
  await lockAccountingCompany(conn, cid)
  const [closedRows] = await conn.query('SELECT period FROM acct_periods WHERE company_id=? AND status=2 FOR UPDATE', [cid])
  const allClosed = new Set([...(closedPeriods || []), ...closedRows.map(r => r.period)])
  const accountMap = await loadAccountMap(conn, cid)
  const allocSeq = await makeSeqAllocator(conn, cid)
  const { taxByPO, taxBySO, crossPeriodSaleInvoices } = await loadTaxMaps(conn, cid, allClosed)

  const isOperatingBook = cid === OPERATING_FUND_COMPANY_ID
  let specs = [
    ...await buildFundVouchers(conn, cid),
    ...(await require('./voucher-supplier-refunds').loadSources(conn, { companyId: cid })).map(source => source.spec),
    ...await buildInputVatCertify(conn, cid),
    ...buildInvoiceTaxAdjust(crossPeriodSaleInvoices),
  ]

  // Option A 多主体隔离：单租户采购/销售/仓储/往来业务事实仅投影至经营主账套(company_id=1)，
  // 子账套绝不克隆主账套进销存凭证，从源头杜绝集团合并报表重复计账。
  if (isOperatingBook) {
    const saleFacts = await loadSaleShipmentFacts(conn)
    const saleSpecs = await reconcileSalePeriods(conn, projectSaleShipments(saleFacts, taxBySO), {
      companyId: cid, closedPeriods: allClosed, orderIds: new Set(saleFacts.orders.map(o => Number(o.soId))),
    })
    const basePurchaseSpecs = await buildPurchaseSettle(conn, taxByPO)
    const crossPeriodMod = require('./voucher-purchase-periods')
    const crossPeriodPurchase = await crossPeriodMod.buildCrossPeriodPurchaseSpecs(conn, taxByPO)
    const purchaseSpecs = crossPeriodMod.applyCrossPeriodPurchaseSpecs
      ? crossPeriodMod.applyCrossPeriodPurchaseSpecs(basePurchaseSpecs, crossPeriodPurchase, taxByPO)
      : [...basePurchaseSpecs, ...(crossPeriodPurchase.extraSpecs || [])]
    specs = [
      ...purchaseSpecs,
      ...saleSpecs,
      ...specs,
      ...await buildPurchaseReturn(conn, taxByPO),
      ...await buildSaleReturn(conn, taxBySO),
      ...await buildStockCheck(conn),
      ...await buildInventoryDisposal(conn),
      ...await buildUnbilledPayable(conn),
      ...await buildUnbilledReceivable(conn),
      ...await buildPaymentAdjustments(conn),
    ]
    // 消失的采购来源也要进入重算（含跨期期间根）。根保留唯一业务锚点，后续修订 source_id 为空。
    const purchaseRootKeys = new Set(
      specs
        .filter(s => s.sourceType === SOURCE_TYPES.PURCHASE_SETTLE)
        .map(s => `${Number(s.sourceId)}:${String(s.sourcePeriod || '')}`),
    )
    const [roots] = await conn.query(
      'SELECT source_id,source_period,source_no,voucher_date FROM acct_vouchers WHERE company_id=? AND source_type=? AND source_id IS NOT NULL',
      [cid, SOURCE_TYPES.PURCHASE_SETTLE],
    )
    for (const root of roots) {
      const sp = String(root.source_period || '')
      if (!purchaseRootKeys.has(`${Number(root.source_id)}:${sp}`)) {
        specs.push({
          sourceType: SOURCE_TYPES.PURCHASE_SETTLE,
          sourceId: root.source_id,
          ...(sp ? { sourcePeriod: sp } : {}),
          sourceNo: root.source_no,
          voucherDate: root.voucher_date,
          legs: [],
        })
      }
    }
  }
  const stats = { created: 0, updated: 0, unchanged: 0, reversed: 0, empty: 0, skippedClosed: 0, skippedNoDate: 0, total: 0 }
  for (const spec of specs) {
    let dateStr
    // toDateStr 对「缺少业务发生日期」是**有意 fail-loud** 的（ACCT_VOUCHER_NO_DATE）。这里不能退回静默 continue：
    // 静默跳过的后果是这条业务凭证凭空消失，而且连 stats.total 都不增加、日志里看不出任何异常——
    // 2026-09-18 审计发现该错误码因此从未被任何人看到（只有抛出点、没有消费方也没有测试）。
    // 保留「跳过单条、不整批失败」的既有行为，但必须计数 + 逐条告警，让漏记可被发现。
    try {
      dateStr = toDateStr(spec.voucherDate)
    } catch {
      stats.skippedNoDate += 1
      logger.warn(`跳过缺少业务发生日期的凭证：sourceType=${spec.sourceType} sourceId=${spec.sourceId} sourceNo=${spec.sourceNo || '-'}`,
        { period: period || 'ALL', companyId: cid }, 'accounting')
      continue
    }
    if (period && periodOf(dateStr) !== period) continue
    stats.total += 1
    if ((closedPeriods && closedPeriods.has(periodOf(dateStr)))
      || (SALE_TYPES.includes(spec.sourceType) && allClosed.has(periodOf(dateStr)))) {
      stats.skippedClosed += 1
      // 跳过已结账期间是**有意的**（账面已封），但不能静默——与上面「缺业务日期」那处同理：
      // 静默跳过会让「钱动了/货动了、凭证没有」只在 stats 里留一个数字，日志里毫无线索，
      // 事后查账时无法判断某一笔到底是漏生成还是本就无需生成。
      // 资金侧三个入口（付款登记/核销/退款）已在 2026-09-26 一致性审查任务 7 加了期间闸门，
      // 正常不再走到这里；一旦命中，说明存在绕过闸门的写入路径或结账与写入的竞态。
      logger.warn(`跳过已结账期间的凭证：sourceType=${spec.sourceType} sourceId=${spec.sourceId} sourceNo=${spec.sourceNo || '-'} bizPeriod=${periodOf(dateStr)}`,
        { scanPeriod: period || 'ALL', companyId: cid }, 'accounting')
      continue
    }
    let res
    try {
      res = await upsertVoucher(conn, spec, accountMap, allocSeq, createdBy, cid)
    } catch (e) {
      if (!period && e.code === 'ACCT_PERIOD_CLOSED') {
        stats.skippedClosed += 1
        // 与上面的分支同一理由：这条是在写凭证时才发现期间已封（预读的 closedPeriods 没盖到），
        // 恰恰是「检查与写入之间被结账」的竞态信号，更需要留下痕迹。
        logger.warn(`写凭证时发现期间已结账，跳过：sourceType=${spec.sourceType} sourceId=${spec.sourceId} sourceNo=${spec.sourceNo || '-'} bizPeriod=${periodOf(dateStr)}`,
          { companyId: cid }, 'accounting')
        continue
      }
      throw e
    }
    if (res.created) stats.created += 1
    else if (res.updated) stats.updated += 1
    else if (res.reason === 'unchanged') stats.unchanged += 1
    else if (res.reason === 'reversed') stats.reversed += 1
    else stats.empty += 1
  }
  logger.info(`生成凭证 period=${period || 'ALL'} company=${cid} ${JSON.stringify(stats)}`, { createdBy }, 'accounting')
  return stats
}

module.exports = {
  generateVouchers,
  assertSalePeriodCurrent,
  assertPurchaseReturnPeriodCurrent,
  assertSaleReturnPeriodCurrent,
  assertInventoryDisposalPeriodCurrent,
  assertStockCheckPeriodCurrent,
  // 导出内部件供测试、对账与期末结转复用
  loadAccountMap,
  assertBalanced,
  round2,
  toDateStr,
  upsertVoucher,
  hashSpec,
  makeSeqAllocator,
  buildSaleRevenue,
  // [36] 成本结转与销售退货冲回必须严格对称，两个构造器导出供回归直接断言
  buildSaleCogs,
  buildSaleReturn,
  buildPurchaseReturn,
  buildStockCheck,
  buildInventoryDisposal,
  // [35] 采购结算凭证的来源完整性闸门，导出供回归直接断言
  buildPurchaseSettle,
  buildCrossPeriodPurchaseSpecs: (conn, taxByPO) => require('./voucher-purchase-periods').buildCrossPeriodPurchaseSpecs(conn, taxByPO),
  applyCrossPeriodPurchaseSpecs: (baseSpecs, crossPeriod, taxByPO) => require('./voucher-purchase-periods').applyCrossPeriodPurchaseSpecs(baseSpecs, crossPeriod, taxByPO),
  // 期末完整性核对复用原资金/税额投影，只读，不另建金额口径。
  buildFundVouchers,
  buildInputVatCertify,
  buildInvoiceTaxAdjust,
  loadTaxMaps,
  // [任务3b] 非单据应付/应收与往来调整凭证来源
  buildUnbilledPayable,
  buildUnbilledReceivable,
  buildPaymentAdjustments,
}
