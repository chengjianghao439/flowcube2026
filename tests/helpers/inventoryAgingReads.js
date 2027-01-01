'use strict'

const { interleave } = require('./interleaved-read')

module.exports = async function inventoryAgingReads({ insert, mark, own, other, pool, read, req, token, user, verify }) {
  const prefix = mark + 'AGE'
  const [[{ today }]] = await pool.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today")
  const time = days => new Date(Date.parse(today + 'T00:00:00Z') - days * 86400000).toISOString().slice(0, 10) + ' 15:00:00'
  const ids = []
  for (const [unit, avg] of [['米', 2], ['箱', 3], ['M', 4], ['m', 5], ['件', 0], ['', 1]]) {
    const code = prefix + ids.length
    ids.push(await insert('product_items', { code, name: code, unit, avg_cost: avg, allow_decimal_qty: 1 }))
  }
  let box = 0
  for (const [i, wh, pieces] of [
    [0, own, [[29, 1.23], [30, 0.07]]], [0, other, [[29, 0.77]]], [1, own, [[0, 2]]],
    [2, own, [[59, 2.05]]], [3, own, [[30, 1.01]]], [4, own, [[60, 2], [89, 0.2]]],
    [5, own, [[90, 1], [91, 2]]],
  ]) {
    const dim = { product_id: ids[i], warehouse_id: wh }
    let units = 0
    for (const [days, qty] of pieces) {
      await insert('inventory_containers', {
        ...dim, barcode: prefix + 'C' + box++, initial_qty: qty, remaining_qty: qty, unit: '箱',
        status: 1, created_at: time(days),
      })
      units += Math.round(qty * 100)
    }
    await insert('inventory_stock', { ...dim, quantity: units / 100, reserved: 0 })
  }
  for (const [i, wh, days, type] of [[0, own, 150, 2], [0, own, 90, 2], [0, other, 2, 2], [0, own, 1, 1], [2, own, 91, 2]]) {
    await insert('inventory_logs', {
      product_id: ids[i], warehouse_id: wh, type, quantity: 1, before_qty: type === 2 ? 2 : 0, after_qty: 1, created_at: time(days),
    })
  }
  const path = '/aging?keyword=' + prefix
  const get = async (suffix = '') => (await read(path + suffix)).data
  const changeCost = cost => pool.query('UPDATE product_items SET avg_cost=? WHERE id=?', [cost, ids[1]])
  const compact = row => row?.unitTotals?.map(u => [u.unit, u.skuCount, u.totalQty])
  try {
    const result = await interleave(/GROUP BY age_bucket/, () => get(), () => changeCost(100))
    verify('库龄概览与明细同一个成本时点',
      [result?.buckets?.[0]?.totalValue, result?.list.find(r => r.productId === ids[1])?.totalValue], [10, 6])
    verify('下次请求能见到新估值', (await get())?.buckets[0].totalValue, 204)
    verify('同仓库、跨仓同商品在分桶去重，数量按单位汇总', result?.buckets?.map(b => [b.bucket, b.skuCount, b.totalQty]), [
      ['0-30', 2, null], ['30-60', 3, null], ['60-90', 1, 2.2], ['90+', 1, null],
    ])
    verify('库龄零至二十九天基本单位', compact(result?.buckets?.[0]), [['箱', 1, 2], ['米', 1, 2]])
    verify('库龄跨界拆桶、分清大小写', compact(result?.buckets?.[1]), [['M', 1, 2.05], ['m', 1, 1.01], ['米', 1, 0.07]])
    verify('库龄未维护基本单位单独标识', compact(result?.buckets?.[3]), [[null, 1, null]])
    verify('分桶明确缺成本商品数', result?.buckets.map(b => b.zeroCostSkuCount), [0, 0, 1, 0])
    verify('报表固定北京时间业务日', result?.asOfDate, today)
    const row = (i, wh) => result?.list?.find(r => r.productId === ids[i] && r.warehouseId === wh)
    const outbound = r => [r?.daysSinceOutbound, r?.isStale]
    verify('本仓最新出库恰好 90 天不计滞销', outbound(row(0, own)), [90, false])
    verify('同商品另一仓最新出库单独计算', outbound(row(0, other)), [2, false])
    verify('91 天和从未出库都计滞销', [outbound(row(2, own)), outbound(row(1, own))], [[91, true], [null, true]])
    verify('分桶明细口径匹配', [row(0, own)?.qty0_30, row(0, own)?.qty30_60, row(4, own)?.qty60_90, row(5, own)?.qty90p],
      [1.23, 0.07, 2.2, 3])
  } finally {
    await changeCost(3)
  }
  const first = await get('&pageSize=2')
  const beyond = await get('&pageSize=2&page=5')
  verify('小页也有完整的商品仓总数与分桶', [first?.list.length, first?.pagination.total, first?.buckets[0].totalValue], [2, 7, 10])
  verify('空页不丢总数', [beyond?.list.length, beyond?.pagination.total], [0, 7])
  const empty = (await read('/aging?keyword=' + prefix + 'EMPTY')).data
  verify('空范围无历史明细或单位总数', [empty?.pagination.total, empty?.list, empty?.buckets.map(b => [b.skuCount, b.totalQty, b.unitTotals])],
    [0, [], Array(4).fill([0, 0, []])])
  const combined = await get('&warehouseId=' + own + '&staleDays=120')
  verify('筛仓时使用新的滞销天数', [combined?.pagination.total, combined?.list.find(r => r.productId === ids[2])?.isStale], [6, false])
  const device = await req('inventory', path + '&pageSize=1', 'GET', undefined, user, undefined, token)
  verify('单仓设备分页和分桶都排除另一仓', [device.data?.pagination.total, compact(device.data?.buckets?.[0])],
    [6, [['箱', 1, 2], ['米', 1, 1.23]]])
  await require('./inventoryAgingSnapshots')({ changeCost, ids, own, other, path, pool, read, req, token, user, verify })
  for (const q of ['warehouseId=bad', 'warehouseId[]=1', 'warehouseId=1&warehouseId=2', 'keyword=other',
    'staleDays=x', 'staleDays=0', 'staleDays=-1', 'staleDays=1.2', 'staleDays=9e1', 'staleDays[]=1', 'staleDays=90&staleDays=120']) {
    verify('拒绝无效库龄筛选 ' + q, (await read(path + '&' + q)).status, 400)
  }
}
