'use strict'

const MAX_SORT_ITEMS = 50

// 旧回执只记汇总进度，任务事件和入格记录都没有请求键。无法还原当次明细时只允许查询原结果。
function sortIntent(items) {
  if (items == null) return { body: { mode: 'all' } }
  if (!Array.isArray(items) || !items.length || items.length > MAX_SORT_ITEMS) return { body: null }

  // 与实际分拣分支一致，保留处理顺序。数量按原值比较，不能将超精度输入舍入成已成功的数量。
  const body = items.map(entry => {
    const binCode = String(entry?.binCode ?? '').trim().toUpperCase()
    if (entry?.containerId != null) return { containerId: Number(entry.containerId), binCode }
    return { itemId: Number(entry?.itemId), sortedQty: Number(entry?.sortedQty), binCode }
  })
  return { body }
}

module.exports = { sortIntent, MAX_SORT_ITEMS }
