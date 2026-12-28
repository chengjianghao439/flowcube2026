'use strict'

const { decimalUnits, halfUp } = require('../accounting/voucher-sale-money')

/**
 * 纯函数：往来对象习惯结构化提示提取 & 人工做单/草稿防错巡检核心（无数据库/环境变量依赖，便于单测）。
 */

function positiveInt(v) {
  const n = Number(v)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function fmtMoney(v) {
  const n = Number(v || 0)
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '¥0.00'
}

// 单价与成本保留原始精度，整单合计和包邮差额仍按分显示。
const unitPriceFormat = new Intl.NumberFormat('zh-CN', {
  useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 8,
})

function fmtUnitPrice(value) {
  const number = Number(value)
  return Number.isFinite(number) ? `¥${unitPriceFormat.format(number)}` : '—'
}

function fmtQty(v) {
  const n = Number(v || 0)
  if (!Number.isFinite(n)) return '0'
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '')
}

function extractStructuredHints(content) {
  const s = String(content || '')
  const out = {}
  const preferCarrier = /(?:只发|默认发|首选|偏好发|优先发|走)\s*([^\s，,。！？!;；、]{2,12}(?:快递|物流|速运|快运)?)/.exec(s)
  if (preferCarrier && !/货|单|仓|款|票/.test(preferCarrier[1])) {
    out.preferredCarrier = preferCarrier[1].trim()
  }
  const avoidCarrier = /(?:不发|不要发|别发|禁发|忌发)\s*([^\s，,。！？!;；、]{2,12}(?:快递|物流|速运|快运)?)/.exec(s)
  if (avoidCarrier && !/货|单|仓|款|票/.test(avoidCarrier[1])) {
    out.avoidCarrier = avoidCarrier[1].trim()
  }
  const freeShip = /满\s*(\d+(?:\.\d{1,2})?)\s*元?\s*(?:包邮|免运费|免邮)/.exec(s)
  if (freeShip) {
    const amount = Number(freeShip[1])
    if (Number.isFinite(amount) && amount > 0) out.minFreeShippingAmount = amount
  }
  const moq = /(?:起订量|最低起订|最少订)\s*[:：是为]?\s*(\d+(?:\.\d{1,2})?)/.exec(s)
  if (moq) {
    const qty = Number(moq[1])
    if (Number.isFinite(qty) && qty > 0) out.minOrderQty = qty
  }
  return Object.keys(out).length ? out : null
}

// 录入单位只描述本行，换算以商品档案为准。旧调用缺少单位时不能把箱价猜成件价。
function entryRate(item, meta) {
  const base = meta?.unit
  if (!base || base.trim() !== base || item.unit !== base) return null
  const entry = item.entryUnit ?? base
  if (!entry || typeof entry !== 'string' || entry.trim() !== entry) return null
  const choices = meta.units || []
  const matches = choices.filter(u => u.name === entry)
  const bases = choices.filter(u => u.base)
  if (bases.length && (bases.length !== 1 || bases[0].name !== base || bases[0].rate !== 1 || !bases[0].active)) return null
  if (matches.length > 1 || (matches.length && (!matches[0].active || matches[0].base !== (entry === base)))) return null
  const rate = entry === base ? 1 : matches[0]?.rate
  if (!Number.isSafeInteger(rate) || (entry !== base && rate <= 1)) return null
  if (item.conversionRate != null && Number(item.conversionRate) !== rate) return null
  return rate
}

function scaledPrice(value) {
  // 限制自由录入字符串的长度，不将无效值当作零价。
  if (!['string', 'number'].includes(typeof value) || String(value).length > 40) return null
  try {
    return decimalUnits(value, 8)
  } catch (err) {
    if (err.code === 'ACCT_SALE_DECIMAL_INVALID') return null
    throw err
  }
}

// 左侧为整包装录入价，右侧为基本价乘包装件数。只在显示百分比时舍入。
function priceDifference(item, reference) {
  const base = scaledPrice(reference)
  if (!base || !item.price || !item.rate) return null
  const expected = base * BigInt(item.rate)
  const delta = item.price - expected
  const absolute = delta < 0n ? -delta : delta
  return {
    lower: delta < 0n,
    deviates: absolute * 100n >= expected * 15n,
    percent: halfUp(absolute * 100n, expected),
  }
}

function comparisonPrice(item, label) {
  if (item.rate === 1) return label + fmtUnitPrice(item.unitPrice)
  return `${label}每${item.entryUnit} ${fmtUnitPrice(item.unitPrice)}，折合每${item.unit} ${fmtUnitPrice(item.unitPrice / item.rate)}`
}

function evaluateOrderHabits({ orderType, profile, warehouseId, carrier, items = [], productsMeta = new Map(), comparableById = new Map(), allowCostAlert = false }) {
  const isPurchase = orderType === 'purchase'
  const partyLabel = isPurchase ? '供应商' : '客户'
  const partyName = isPurchase ? (profile?.supplier?.name || '') : (profile?.customer?.name || '')
  const alerts = []
  const seenAlertKeys = new Set()

  const pushAlert = (alert) => {
    const key = `${alert.code}:${alert.productId ?? ''}:${alert.id}`
    if (seenAlertKeys.has(key)) return
    seenAlertKeys.add(key)
    const severity = alert.severity || alert.level || 'info'
    alerts.push({ ...alert, level: severity, severity })
  }

  const normalizedItems = (Array.isArray(items) ? items : [])
    .map((it, idx) => ({
      index: idx,
      kit: it?.kind === 'kit',
      unit: it?.unit,
      entryUnit: it?.entryUnit,
      conversionRate: it?.conversionRate,
      price: scaledPrice(it?.unitPrice),
      productId: positiveInt(it?.productId),
      productName: String(it?.productName || '').trim(),
      qty: Number(it?.quantity ?? it?.qty ?? 0),
      unitPrice: it?.unitPrice != null && it?.unitPrice !== '' ? Number(it.unitPrice) : null,
      warehouseId: positiveInt(it?.warehouseId),
    }))
    .filter(it => it.productId != null)

  // 1. 基础录入异常检测（允许同一商品多行重复录入，不报重复行警告；仅提示数量或单价为 0）
  const totalQtyByProduct = new Map()
  const uncertainQty = new Set()
  for (const item of normalizedItems) {
    const meta = productsMeta.get(item.productId)
    const name = item.productName || meta?.name || `商品#${item.productId}`
    item.rate = item.kit ? null : entryRate(item, meta)
    if (!item.kit && !item.rate) uncertainQty.add(item.productId)
    if (item.rate && Number.isFinite(item.qty) && item.qty > 0) {
      const quantity = Math.round(item.qty * 100) * item.rate
      totalQtyByProduct.set(item.productId, (totalQtyByProduct.get(item.productId) || 0) + quantity)
    }

    if (Number.isFinite(item.qty) && item.qty <= 0) {
      pushAlert({
        id: `zero-qty-${item.productId}-${item.index}`,
        code: 'ZERO_QTY_OR_PRICE',
        level: 'warning',
        productId: item.productId,
        lineIndex: item.index,
        title: `「${name}」数量为 0`,
        detail: '请核对录入数量，避免保存无效明细行。',
      })
    }
    if (!item.kit && item.unitPrice !== null && Number.isFinite(item.unitPrice) && item.unitPrice === 0) {
      pushAlert({
        id: `zero-price-${item.productId}-${item.index}`,
        code: 'ZERO_QTY_OR_PRICE',
        level: 'warning',
        productId: item.productId,
        lineIndex: item.index,
        title: `「${name}」单价为 ¥0.00`,
        detail: '若非赠品，请确认是否漏填单价。',
      })
    }
  }

  if (!profile) return { alerts, notes: [] }

  const topProducts = Array.isArray(profile.topProducts) ? profile.topProducts : []
  const topById = new Map(topProducts.map(p => [Number(p.productId), p]))
  const orderCount = Number(profile.summary?.orderCount || 0)
  const totalDraftAmount = normalizedItems.reduce((sum, it) => sum + (Number.isFinite(it.qty) && it.unitPrice != null && Number.isFinite(it.unitPrice) ? it.qty * it.unitPrice : 0), 0)

  // 2. 仓库与历史习惯不符（历史 >= 2 单且主仓占比 >= 70%）
  const selectedWarehouseId = positiveInt(warehouseId) || normalizedItems.find(i => i.warehouseId)?.warehouseId || null
  const primaryWh = Array.isArray(profile.warehouses) ? profile.warehouses[0] : null
  if (selectedWarehouseId && primaryWh && primaryWh.orderCount >= 2 && primaryWh.ratio >= 0.7 && Number(primaryWh.warehouseId) !== selectedWarehouseId) {
    pushAlert({
      id: `wh-${primaryWh.warehouseId}`,
      code: 'WAREHOUSE_DEVIATION',
      level: 'info',
      title: `当前仓库与${partyName}常用仓不同`,
      detail: `${partyName}历史 ${Math.round(primaryWh.ratio * 100)}%（${primaryWh.orderCount} 单）走「${primaryWh.warehouseName}」，请确认本次是否需要临时换仓。`,
    })
  }

  // 3. 逐行检查：数量异常 / 单价偏离 / 低于成本 / 首次购买提醒
  for (const item of normalizedItems) {
    const meta = productsMeta.get(item.productId)
    const prior = comparableById.get(item.productId)
    const name = item.productName || meta?.name || topById.get(item.productId)?.productName || `商品#${item.productId}`
    const unit = meta?.unit
    if (item.kit || !item.rate) {
      pushAlert({
        id: `unit-${item.productId}-${item.index}`,
        code: item.kit ? 'KIT_PRICE_EXCLUDED' : 'UNIT_UNVERIFIED',
        level: 'info', productId: item.productId, lineIndex: item.index,
        title: item.kit ? `「${name}」为套装组件` : `请核对「${name}」的录入单位`,
        detail: item.kit ? '组件分摊价不用于普通商品比价，请核对整套报价。'
          : '基本单位或包装换算无法核实，暂不比较数量、单价和成本。请刷新商品资料后核对。',
      })
      continue
    }
    const hist = prior?.unit === unit ? prior : null
    if (item.unitPrice > 0 && (!hist || item.price == null)) {
      pushAlert({
        id: `price-missing-${item.productId}`, code: 'NO_COMPARABLE_PRICE',
        level: 'info', productId: item.productId, lineIndex: item.index,
        title: `请核对「${name}」的单价`,
        detail: item.price == null ? '本次录入单价精度无法核实。' : '暂无同一基本单位下可核实的有效普通成交价，本次未做历史比价。',
      })
    }
    if (hist) {
      const avgQty = Number(hist.avgQtyPerOrder ?? hist.avgQty ?? 0)
      const combinedQty = uncertainQty.has(item.productId) ? 0 : (totalQtyByProduct.get(item.productId) || 0) / 100
      if (hist.orderCount >= 2 && avgQty > 0 && combinedQty > 0) {
        if (combinedQty >= avgQty * 3) {
          pushAlert({
            id: `qty-high-${item.productId}`,
            code: 'QTY_DEVIATION',
            level: 'warning',
            productId: item.productId,
            lineIndex: item.index,
            title: `「${name}」数量明显高于往期习惯`,
            detail: `${partyName}平时单次约 ${fmtQty(avgQty)}${unit}${hist.minQty != null && hist.maxQty != null ? `（历史 ${fmtQty(hist.minQty)}–${fmtQty(hist.maxQty)}${unit}）` : ''}，本单合计 ${fmtQty(combinedQty)}${unit}，请确认是否多输了一位。`,
          })
        } else if (avgQty >= 5 && combinedQty <= avgQty * 0.2) {
          pushAlert({
            id: `qty-low-${item.productId}`,
            code: 'QTY_DEVIATION',
            level: 'info',
            productId: item.productId,
            lineIndex: item.index,
            title: `「${name}」数量明显低于往期习惯`,
            detail: `${partyName}平时单次约 ${fmtQty(avgQty)}${unit}，本单合计仅 ${fmtQty(combinedQty)}${unit}，请核对数量。`,
          })
        }
      }

      const lastPrice = hist.lastUnitPrice
      const baselinePrice = lastPrice > 0 ? lastPrice : hist.avgUnitPrice
      const difference = priceDifference(item, baselinePrice)
      if (difference?.deviates) {
        const dir = difference.lower ? '偏低' : '偏高'
        const pct = difference.percent
        const reference = lastPrice > 0
          ? `上次${isPurchase ? '采购价' : '成交价'}为 ${fmtUnitPrice(lastPrice)}${hist.avgUnitPrice ? `（均价 ${fmtUnitPrice(hist.avgUnitPrice)}）` : ''}`
          : `历史均价为 ${fmtUnitPrice(baselinePrice)}`
        pushAlert({
          id: `price-dev-${item.productId}`,
          code: 'PRICE_DEVIATION',
          level: 'warning',
          productId: item.productId,
          lineIndex: item.index,
          title: `「${name}」单价较历史${dir} ${pct}%`,
          detail: `${partyName}${reference}，${comparisonPrice(item, '本次录入 ')}，请核对单价。`,
        })
      }
    } else if (orderCount >= 2 && !topById.has(item.productId)) {
      const sameCategoryFav = meta?.categoryId != null
        ? topProducts.find(p => p.categoryId != null && Number(p.categoryId) === Number(meta.categoryId))
        : null
      pushAlert({
        id: `first-prod-${item.productId}`,
        code: 'FIRST_TIME_PRODUCT',
        level: 'info',
        productId: item.productId,
        lineIndex: item.index,
        title: `${partyName}首次${isPurchase ? '采购' : '下单'}「${name}」`,
        detail: sameCategoryFav
          ? `该${partyLabel}此前未录过此型号，同分类常${isPurchase ? '采' : '买'}的是「${sameCategoryFav.productName}」（${sameCategoryFav.orderCount} 单），请确认未选错规格。`
          : `该${partyLabel}历史 ${orderCount} 单中未出现过此商品，请确认型号与规格无误。`,
      })
    }

    if (!isPurchase && allowCostAlert && item.unitPrice != null && item.unitPrice > 0) {
      const refCost = meta?.avgCost > 0 ? meta.avgCost : (meta?.costPrice > 0 ? meta.costPrice : 0)
      if (priceDifference(item, refCost)?.lower) {
        pushAlert({
          id: `below-cost-${item.productId}`,
          code: 'BELOW_COST',
          level: 'warning',
          productId: item.productId,
          lineIndex: item.index,
          title: `「${name}」售价低于参考成本`,
          detail: `${comparisonPrice(item, '当前单价 ')} 低于参考成本 ${fmtUnitPrice(refCost)}，请核对是否为特价或录错单价。`,
        })
      }
    }
  }

  // 4. 销售单高频搭配商品漏录提醒
  if (!isPurchase && Array.isArray(profile.pairedProducts) && profile.pairedProducts.length) {
    const presentIds = new Set(normalizedItems.map(i => i.productId))
    for (const pair of profile.pairedProducts) {
      if (presentIds.has(pair.productAId) && !presentIds.has(pair.productBId) && pair.ratioFromA >= 0.6) {
        pushAlert({
          id: `pair-${pair.productAId}-${pair.productBId}`,
          code: 'MISSING_PAIRED_PRODUCT',
          level: 'info',
          productId: pair.productBId,
          title: `往期通常搭配「${pair.productBName}」`,
          detail: `${partyName}下单「${pair.productAName}」时约 ${Math.round(pair.ratioFromA * 100)}% 会同时配「${pair.productBName}」（共 ${pair.coCount} 单），本单暂未包含。`,
        })
      } else if (presentIds.has(pair.productBId) && !presentIds.has(pair.productAId) && pair.ratioFromB >= 0.6) {
        pushAlert({
          id: `pair-${pair.productBId}-${pair.productAId}`,
          code: 'MISSING_PAIRED_PRODUCT',
          level: 'info',
          productId: pair.productAId,
          title: `往期通常搭配「${pair.productAName}」`,
          detail: `${partyName}下单「${pair.productBName}」时约 ${Math.round(pair.ratioFromB * 100)}% 会同时配「${pair.productAName}」（共 ${pair.coCount} 单），本单暂未包含。`,
        })
      }
    }
  }

  // 5. 全公司共享人工习惯备注（含承运商冲突 & 满额包邮门槛 & 起订量）
  const activeNotes = Array.isArray(profile.notes) ? profile.notes : []
  const currentCarrier = String(carrier || '').trim()
  for (const note of activeNotes) {
    const sv = note.structuredValue && typeof note.structuredValue === 'object' ? note.structuredValue : {}
    if (currentCarrier && sv.avoidCarrier && currentCarrier.includes(sv.avoidCarrier)) {
      pushAlert({
        id: `note-avoid-carrier-${note.id}`,
        code: 'CARRIER_CONFLICT',
        level: 'warning',
        noteId: note.id,
        title: `承运商与${partyLabel}习惯冲突`,
        detail: `${partyLabel}备注「${note.content}」，当前承运商选择了「${currentCarrier}」，请核对更换。`,
      })
      continue
    }
    if (currentCarrier && sv.preferredCarrier && !currentCarrier.includes(sv.preferredCarrier)) {
      pushAlert({
        id: `note-pref-carrier-${note.id}`,
        code: 'CARRIER_CONFLICT',
        level: 'warning',
        noteId: note.id,
        title: `承运商与${partyLabel}常用偏好不符`,
        detail: `${partyLabel}备注「${note.content}」，当前承运商选择了「${currentCarrier}」，请确认。`,
      })
      continue
    }
    if (sv.minFreeShippingAmount > 0 && totalDraftAmount > 0 && totalDraftAmount < sv.minFreeShippingAmount) {
      const gap = sv.minFreeShippingAmount - totalDraftAmount
      pushAlert({
        id: `note-freeship-${note.id}`,
        code: 'FREE_SHIPPING_GAP',
        level: 'info',
        noteId: note.id,
        title: `距包邮/免运费门槛还差 ${fmtMoney(gap)}`,
        detail: `${partyLabel}备注「${note.content}」，本单当前合计 ${fmtMoney(totalDraftAmount)}。`,
      })
      continue
    }
    const soleQty = normalizedItems.length === 1 ? totalQtyByProduct.get(normalizedItems[0].productId) / 100 : 0
    if (sv.minOrderQty > 0 && soleQty > 0 && soleQty < sv.minOrderQty) {
      pushAlert({
        id: `note-moq-${note.id}`,
        code: 'MOQ_BELOW',
        level: 'warning',
        noteId: note.id,
        title: `当前数量低于备注起订量（${fmtQty(sv.minOrderQty)}）`,
        detail: `${partyLabel}备注「${note.content}」，当前数量为 ${fmtQty(soleQty)}${normalizedItems[0].unit}。`,
      })
      continue
    }
    pushAlert({
      id: `note-${note.id}`,
      code: 'ENTITY_NOTE',
      level: 'info',
      noteId: note.id,
      title: `${partyLabel}习惯备注`,
      detail: note.content,
    })
  }

  alerts.sort((a, b) => (a.severity === 'warning' ? 0 : 1) - (b.severity === 'warning' ? 0 : 1))
  return { alerts: alerts.slice(0, 12), notes: activeNotes }
}

module.exports = {
  extractStructuredHints,
  evaluateOrderHabits,
}
