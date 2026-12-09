'use strict'

const { roundQty } = require('../../utils/unitConversion')

function isPlasticBoxContainer(c) {
  return Number(c.containerType) === 2 || /^B/i.test(String(c.barcode || ''))
}

function formatSuggestion(c, { locked = false, recommended = false, suggestedPickQty }) {
  return {
    containerId:      Number(c.containerId),
    barcode:          c.barcode,
    containerKind:    isPlasticBoxContainer(c) ? 'plastic_box' : 'inventory',
    locationCode:     c.locationCode || null,
    remainingQty:     roundQty(Number(c.remainingQty)),
    locked,
    recommended,
    suggestedPickQty: roundQty(Number(suggestedPickQty)),
  }
}

/**
 * 拣货库位推荐规划（整箱优先凑整 + 零头配散件盒 + 剔除不可直拣超大整箱）：
 *
 * - 返货出库（sale_return_out）：按原退货单预锁的白名单容器全量返回。
 * - 普通拣货（sale_out / purchase_return）：
 *   1. 普通大箱严禁散拣：仅余量 <= 待拣量 的普通箱可整箱拿走；余量 > 待拣量 的超大整箱绝不进入可扫推荐，
 *      只统计 oversizedCaseCount / minOversizedCaseQty 供前端提示「需先拆成小箱或放入散件盒」。
 *   2. 整箱优先凑整：在可整箱拿走的普通箱中按「余量从大到小，同余量按原库位顺序与先进先出」贪心凑整。
 *   3. 零头配散件盒：整箱凑不齐的零头优先选单盒余量 >= 零头的首个散件盒（避免多盒零散），
 *      否则按盒内余量从大到小依次累加。
 *   4. 其余同仓可扫的普通箱与散件盒按备选顺序追加在后（总计至多 max(maxSuggestions, 推荐方案条数) 条）。
 */
function buildLocationSummaries({
  containers = [],
  plannedIds = new Set(),
  needTotal = 0,
  isSaleReturnReverse = false,
}) {
  const byLocation = new Map()
  let seq = 0
  for (const c of containers) {
    const qty = roundQty(Number(c.remainingQty))
    if (qty <= 0) continue
    const locationCode = c.locationCode ? String(c.locationCode) : null
    const key = locationCode || '__NO_LOCATION__'
    let bucket = byLocation.get(key)
    if (!bucket) {
      bucket = {
        locationCode,
        order: seq++,
        recommended: false,
        plasticBoxCount: 0,
        plasticBoxQty: 0,
        wholeCaseCount: 0,
        wholeCaseQty: 0,
        wholeCaseMap: new Map(),
      }
      byLocation.set(key, bucket)
    }
    if (plannedIds.has(Number(c.containerId))) {
      bucket.recommended = true
    }
    if (isPlasticBoxContainer(c)) {
      bucket.plasticBoxCount += 1
      bucket.plasticBoxQty = roundQty(bucket.plasticBoxQty + qty)
    } else {
      bucket.wholeCaseCount += 1
      bucket.wholeCaseQty = roundQty(bucket.wholeCaseQty + qty)
      const specKey = String(qty)
      const prev = bucket.wholeCaseMap.get(specKey)
      if (prev) {
        prev.caseCount += 1
      } else {
        bucket.wholeCaseMap.set(specKey, {
          qtyPerCase: qty,
          caseCount: 1,
          fitForPick: isSaleReturnReverse || qty <= needTotal,
        })
      }
    }
  }

  const list = Array.from(byLocation.values()).map((bucket) => {
    const wholeCaseGroups = Array.from(bucket.wholeCaseMap.values())
      .sort((a, b) => b.qtyPerCase - a.qtyPerCase)
    const hasPickable = bucket.plasticBoxCount > 0 || wholeCaseGroups.some((g) => g.fitForPick)
    return {
      locationCode: bucket.locationCode,
      recommended: bucket.recommended,
      plasticBoxCount: bucket.plasticBoxCount,
      plasticBoxQty: bucket.plasticBoxQty,
      wholeCaseCount: bucket.wholeCaseCount,
      wholeCaseQty: bucket.wholeCaseQty,
      wholeCaseGroups,
      _order: bucket.order,
      _hasPickable: hasPickable,
    }
  })

  list.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1
    if (a._hasPickable !== b._hasPickable) return a._hasPickable ? -1 : 1
    const aHasLoc = a.locationCode != null
    const bHasLoc = b.locationCode != null
    if (aHasLoc !== bHasLoc) return aHasLoc ? -1 : 1
    return a._order - b._order
  })

  return list.map(({ _order, _hasPickable, ...item }) => {
    void _order
    void _hasPickable
    return item
  })
}

function planPickSuggestions({
  containers = [],
  remaining = 0,
  taskId = 0,
  isSaleReturnReverse = false,
  maxSuggestions = 10,
} = {}) {
  const needTotal = roundQty(Math.max(0, Number(remaining) || 0))
  if (needTotal <= 0) {
    return {
      suggestions: [],
      pickPlanSummary: { unmatchedQty: 0, oversizedCaseCount: 0, minOversizedCaseQty: null },
      locationSummaries: [],
    }
  }

  if (isSaleReturnReverse) {
    const suggestions = containers.map((c) => formatSuggestion(c, {
      locked: false,
      recommended: true,
      suggestedPickQty: Number(c.remainingQty),
    }))
    const covered = roundQty(suggestions.reduce((sum, s) => sum + s.suggestedPickQty, 0))
    const plannedIds = new Set(suggestions.map((s) => Number(s.containerId)))
    return {
      suggestions,
      pickPlanSummary: {
        unmatchedQty: roundQty(Math.max(0, needTotal - covered)),
        oversizedCaseCount: 0,
        minOversizedCaseQty: null,
      },
      locationSummaries: buildLocationSummaries({
        containers,
        plannedIds,
        needTotal,
        isSaleReturnReverse: true,
      }),
    }
  }

  // 已锁给本任务的普通箱属于本次已扫项，不再参与待拣推荐
  const unlocked = containers.filter((c) => c.lockedByTaskId == null && Number(c.remainingQty) > 0)

  const wholeCasesFit = []
  const plasticBoxes = []
  const oversizedCases = []

  for (const c of unlocked) {
    const qty = roundQty(Number(c.remainingQty))
    if (isPlasticBoxContainer(c)) {
      plasticBoxes.push({ ...c, remainingQty: qty })
    } else if (qty <= needTotal) {
      wholeCasesFit.push({ ...c, remainingQty: qty })
    } else {
      oversizedCases.push({ ...c, remainingQty: qty })
    }
  }

  const planned = []
  const plannedIds = new Set()
  let need = needTotal

  // 1) 整箱优先凑整（大箱到小箱；稳定排序保留同余量下的库位顺序与 FIFO）
  const wholeCasesBySizeDesc = [...wholeCasesFit].sort((a, b) => b.remainingQty - a.remainingQty)
  for (const c of wholeCasesBySizeDesc) {
    if (need <= 0) break
    if (c.remainingQty <= need) {
      planned.push(formatSuggestion(c, {
        locked: false,
        recommended: true,
        suggestedPickQty: c.remainingQty,
      }))
      plannedIds.add(Number(c.containerId))
      need = roundQty(need - c.remainingQty)
    }
  }

  // 2) 零头配散件盒
  if (need > 0 && plasticBoxes.length > 0) {
    // 优先单盒即可满足剩余零头的首个散件盒（按库位顺序 + FIFO）
    const singleCover = plasticBoxes.find((c) => c.remainingQty >= need)
    if (singleCover) {
      planned.push(formatSuggestion(singleCover, {
        locked: false,
        recommended: true,
        suggestedPickQty: need,
      }))
      plannedIds.add(Number(singleCover.containerId))
      need = 0
    } else {
      const boxesBySizeDesc = [...plasticBoxes].sort((a, b) => b.remainingQty - a.remainingQty)
      for (const c of boxesBySizeDesc) {
        if (need <= 0) break
        const take = roundQty(Math.min(c.remainingQty, need))
        if (take <= 0) continue
        planned.push(formatSuggestion(c, {
          locked: false,
          recommended: true,
          suggestedPickQty: take,
        }))
        plannedIds.add(Number(c.containerId))
        need = roundQty(need - take)
      }
    }
  }

  // 3) 候补可直拣库位（同仓其他可整箱拿走的普通箱与散件盒，方便现场就近替换）
  const limit = Math.max(maxSuggestions, planned.length)
  const alternatives = []
  for (const c of wholeCasesFit) {
    if (planned.length + alternatives.length >= limit) break
    if (plannedIds.has(Number(c.containerId))) continue
    alternatives.push(formatSuggestion(c, {
      locked: false,
      recommended: false,
      suggestedPickQty: c.remainingQty,
    }))
  }
  for (const c of plasticBoxes) {
    if (planned.length + alternatives.length >= limit) break
    if (plannedIds.has(Number(c.containerId))) continue
    alternatives.push(formatSuggestion(c, {
      locked: false,
      recommended: false,
      suggestedPickQty: Math.min(c.remainingQty, needTotal),
    }))
  }

  // 保持 taskId 入参签名稳定，避免未来扩展时破坏调用方
  void taskId

  return {
    suggestions: [...planned, ...alternatives],
    pickPlanSummary: {
      unmatchedQty: need,
      oversizedCaseCount: oversizedCases.length,
      minOversizedCaseQty: oversizedCases.length
        ? roundQty(Math.min(...oversizedCases.map((c) => c.remainingQty)))
        : null,
    },
    locationSummaries: buildLocationSummaries({
      containers: unlocked,
      plannedIds,
      needTotal,
      isSaleReturnReverse: false,
    }),
  }
}

module.exports = {
  isPlasticBoxContainer,
  buildLocationSummaries,
  planPickSuggestions,
}
