'use strict'
/**
 * 采购跨月分批入库的分期凭证投影：
 * - 单月入库的采购单保持既有 buildPurchaseSettle 空期间根（source_period=''），零存量扰动；
 * - 当某采购单在首次生成应付所在月份(basePeriod)之后的月份仍有新的已审上架批次时，
 *   将 basePeriod 及之前的上架金额保留在原根凭证（不改写已结账首月），
 *   把每个后续月份(period > basePeriod)的新增已审上架金额拆分为独立的期间凭证
 *   (source_type='purchase_settle', source_id=poId, source_period=YYYYMM)，
 *   彻底解决「首月结账后，次月第二批到货永远无法落账」的问题。
 */
const { SOURCE_TYPES, DIR } = require('../../constants/voucherSource')
const { beijingTodayYmd } = require('../../utils/backendTime')
const purchaseCash = require('../purchase/purchase.cash-money')
const cash = require('../../utils/cashMoney')
const { decimalUnits } = require('./voucher-sale-money')

const round2 = n => Math.round((Number(n) || 0) * 100) / 100
const toYmd = v => (v instanceof Date ? beijingTodayYmd(v) : String(v || '').slice(0, 10))
const toPeriod = ymd => ymd.replaceAll('-', '').slice(0, 6)

/**
 * 扫描所有跨月分批上架的采购单，返回：
 * - splitPoIds: Set<number>（存在 period > basePeriod 批次的 PO）
 * - baseOverrides: Map<number, number>（这些 PO 在 basePeriod 及之前的毛额）
 * - extraSpecs: Array<VoucherSpec>（各后续月份的增量期间凭证规格）
 */
async function buildCrossPeriodPurchaseSpecs(conn, taxByPO = new Map()) {
  const [rows] = await conn.query(`
    SELECT pr.order_id AS poId, pr.order_no, pr.created_at AS base_date,
           po.supplier_id, po.supplier_name, po.cash_basis, po.tax_included, po.tax_rate,
           it.id AS task_id, COALESCE(it.audited_at, it.updated_at) AS settled_at,
           iti.purchase_item_id AS item_id, iti.putaway_qty AS qty, poi.unit_price
      FROM payment_records pr
      JOIN purchase_orders po ON po.id = pr.order_id
      JOIN inbound_task_items iti ON iti.purchase_order_id = pr.order_id
      JOIN inbound_tasks it ON it.id = iti.task_id
      JOIN purchase_order_items poi ON poi.id = iti.purchase_item_id
     WHERE pr.type = 1 AND pr.order_id IS NOT NULL
       AND it.deleted_at IS NULL AND it.status <> 5 AND it.audit_status = 1
       AND poi.order_id = iti.purchase_order_id AND poi.product_id = iti.product_id
     ORDER BY pr.order_id, settled_at ASC, it.id ASC, iti.id ASC
  `)

  const byPo = new Map()
  for (const r of rows) {
    const poId = Number(r.poId)
    if (!byPo.has(poId)) {
      byPo.set(poId, {
        poId,
        orderNo: r.order_no,
        supplierId: r.supplier_id ? Number(r.supplier_id) : null,
        supplierName: r.supplier_name || null,
        basePeriod: toPeriod(toYmd(r.base_date)),
        cashBasis: r.cash_basis || null,
        taxIncluded: Number(r.tax_included || 0) === 1,
        taxRate: Number(r.tax_rate || 0),
        lines: [],
      })
    }
    const settledYmd = toYmd(r.settled_at)
    byPo.get(poId).lines.push({
      itemId: Number(r.item_id),
      qty: r.qty,
      unitPrice: Number(r.unit_price || 0),
      settledYmd,
      period: toPeriod(settledYmd),
    })
  }

  const splitPoIds = new Set()
  const baseOverrides = new Map()
  const baseTaxOverrides = new Map()
  const extraSpecs = []

  const calcPeriodTax = (po, deltaGross, totalTax, taxConsumed) => {
    // 含税采购单按每期实收毛额精确拆税（不含税入 1405，未认证税额入 222104 待认证进项税额）；
    // 未标记含税的历史单据沿用已认证进项发票税额直接入 222101。
    if (po.taxIncluded && po.taxRate > 0) {
      return {
        tax: Math.min(deltaGross, round2(deltaGross - deltaGross / (1 + po.taxRate))),
        taxCode: '222104',
        taxSummary: '待认证进项税额',
      }
    }
    return {
      tax: Math.min(round2(totalTax - taxConsumed), deltaGross),
      taxCode: '222101',
      taxSummary: '进项税额',
    }
  }

  for (const po of byPo.values()) {
    const laterPeriods = [...new Set(po.lines.filter(l => l.period > po.basePeriod).map(l => l.period))].sort()
    if (!laterPeriods.length) continue
    splitPoIds.add(po.poId)

    // 按期间分桶：<= basePeriod 归首期根，每个 laterPeriod 独立归属当期
    const buckets = [po.basePeriod, ...laterPeriods]
    const totalTax = round2(taxByPO.get(po.poId) || 0)

    if (po.cashBasis) {
      // 新分位现金投影：按时间累计 cashTarget 后逐期取差，消除多期尾差
      const basis = purchaseCash.parseBasis(po.cashBasis)
      const cumQty = new Map(basis.snapshot.items.map(i => [Number(i.id), 0n]))
      let prevCents = 0n
      let taxConsumed = 0
      for (const period of buckets) {
        const periodLines = period === po.basePeriod
          ? po.lines.filter(l => l.period <= po.basePeriod)
          : po.lines.filter(l => l.period === period)
        for (const l of periodLines) {
          cumQty.set(l.itemId, (cumQty.get(l.itemId) || 0n) + decimalUnits(l.qty, 2))
        }
        const vector = Array.from(cumQty, ([id, value]) => ({
          id,
          quantity: `${value / 100n}.${String(value % 100n).padStart(2, '0')}`,
        }))
        const nextCents = purchaseCash.cashTarget(basis.snapshot, vector)
        const deltaGross = cash.cashNumber(nextCents > prevCents ? nextCents - prevCents : 0n)
        prevCents = nextCents
        const { tax: periodTax, taxCode, taxSummary } = calcPeriodTax(po, deltaGross, totalTax, taxConsumed)
        taxConsumed = round2(taxConsumed + periodTax)
        if (period === po.basePeriod) {
          baseOverrides.set(po.poId, deltaGross)
          baseTaxOverrides.set(po.poId, { tax: periodTax, taxCode, taxSummary })
        } else if (deltaGross > 0) {
          const latestDate = periodLines.map(l => l.settledYmd).sort().pop()
          const noTax = round2(deltaGross - periodTax)
          const legs = [{ code: '1405', direction: DIR.DEBIT, amount: noTax, summary: '采购分批入库' }]
          if (periodTax > 0) legs.push({ code: taxCode, direction: DIR.DEBIT, amount: periodTax, summary: taxSummary })
          legs.push({
            code: '2202', direction: DIR.CREDIT, amount: deltaGross,
            auxType: 1, auxId: po.supplierId, auxName: po.supplierName, summary: '应付账款',
          })
          extraSpecs.push({
            sourceType: SOURCE_TYPES.PURCHASE_SETTLE,
            sourceId: po.poId,
            sourcePeriod: period,
            sourceNo: po.orderNo,
            voucherDate: latestDate,
            summary: `采购分批入库结算应付 ${po.orderNo || ''} (${period})`.trim(),
            legs,
          })
        }
      }
    } else {
      let taxConsumed = 0
      for (const period of buckets) {
        const periodLines = period === po.basePeriod
          ? po.lines.filter(l => l.period <= po.basePeriod)
          : po.lines.filter(l => l.period === period)
        const deltaGross = round2(periodLines.reduce((s, l) => s + Number(l.qty) * l.unitPrice, 0))
        const { tax: periodTax, taxCode, taxSummary } = calcPeriodTax(po, deltaGross, totalTax, taxConsumed)
        taxConsumed = round2(taxConsumed + periodTax)
        if (period === po.basePeriod) {
          baseOverrides.set(po.poId, deltaGross)
          baseTaxOverrides.set(po.poId, { tax: periodTax, taxCode, taxSummary })
        } else if (deltaGross > 0) {
          const latestDate = periodLines.map(l => l.settledYmd).sort().pop()
          const noTax = round2(deltaGross - periodTax)
          const legs = [{ code: '1405', direction: DIR.DEBIT, amount: noTax, summary: '采购分批入库' }]
          if (periodTax > 0) legs.push({ code: taxCode, direction: DIR.DEBIT, amount: periodTax, summary: taxSummary })
          legs.push({
            code: '2202', direction: DIR.CREDIT, amount: deltaGross,
            auxType: 1, auxId: po.supplierId, auxName: po.supplierName, summary: '应付账款',
          })
          extraSpecs.push({
            sourceType: SOURCE_TYPES.PURCHASE_SETTLE,
            sourceId: po.poId,
            sourcePeriod: period,
            sourceNo: po.orderNo,
            voucherDate: latestDate,
            summary: `采购分批入库结算应付 ${po.orderNo || ''} (${period})`.trim(),
            legs,
          })
        }
      }
    }
  }

  return { splitPoIds, baseOverrides, baseTaxOverrides, extraSpecs }
}

function applyCrossPeriodPurchaseSpecs(basePurchaseSpecs = [], crossPeriod = null, taxByPO = new Map()) {
  if (!crossPeriod) return basePurchaseSpecs
  const splitPoIds = crossPeriod.splitPoIds || new Set()
  const baseOverrides = crossPeriod.baseOverrides || new Map()
  const baseTaxOverrides = crossPeriod.baseTaxOverrides || new Map()
  const extraSpecs = Array.isArray(crossPeriod.extraSpecs) ? crossPeriod.extraSpecs : []
  const adjustedBase = basePurchaseSpecs.map(spec => {
    const poId = Number(spec.sourceId)
    if (!splitPoIds.has(poId)) return spec
    const baseGross = baseOverrides.get(poId) ?? 0
    const rawTaxOverride = baseTaxOverrides.get(poId)
    const taxObj = rawTaxOverride && typeof rawTaxOverride === 'object'
      ? rawTaxOverride
      : { tax: rawTaxOverride ?? (taxByPO.get(poId) || 0), taxCode: '222101', taxSummary: '进项税额' }
    const tax = Math.min(round2(taxObj.tax || 0), baseGross)
    const noTax = round2(baseGross - tax)
    const apLeg = spec.legs.find(l => l.code === '2202')
    const legs = baseGross > 0
      ? [
        { code: '1405', direction: DIR.DEBIT, amount: noTax, summary: '采购入库' },
        ...(tax > 0 ? [{ code: taxObj.taxCode, direction: DIR.DEBIT, amount: tax, summary: taxObj.taxSummary }] : []),
        { code: '2202', direction: DIR.CREDIT, amount: baseGross, auxType: 1, auxId: apLeg?.auxId ?? null, auxName: apLeg?.auxName ?? null, summary: '应付账款' },
      ]
      : []
    return { ...spec, legs }
  })
  return [...adjustedBase, ...extraSpecs]
}

module.exports = { buildCrossPeriodPurchaseSpecs, applyCrossPeriodPurchaseSpecs }
