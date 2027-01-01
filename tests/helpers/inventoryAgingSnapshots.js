'use strict'

module.exports = async function inventoryAgingSnapshots({ changeCost, ids, own, other, path, pool, read, req, token, user, verify }) {
  const filter = path + '&readMode=snapshot&pageSize=1'
  const pda = url => req('inventory', url, 'GET', undefined, user, undefined, token)
  const first = await read(filter)
  const id = first.data?.snapshotId ?? 'missing'
  const second = filter + '&page=2&snapshotId=' + encodeURIComponent(id)
  verify('库龄按需读取固定结果，服务端仍只返回一行',
    [first.status, first.data?.pagination.total, first.data?.list.length, typeof first.data?.snapshotId], [200, 7, 1, 'string'])
  try {
    await changeCost(100)
    const resumed = await read(second)
    verify('读取下一页时商品改价，不重复第一行也不混入新成本',
      [resumed.status, resumed.data?.list[0]?.productId, resumed.data?.list[0]?.totalValue, resumed.data?.buckets[0].totalValue,
        resumed.data?.snapshotId === id], [200, ids[1], 6, 10, true])
    const live = await read(path + '&pageSize=1')
    verify('普通分页仍读取当前数据库', [live.data?.list[0]?.productId, live.data?.list[0]?.totalValue], [ids[1], 200])
    const fresh = await read(filter)
    verify('重新查询返回新快照和新排序',
      [fresh.data?.list[0]?.productId, fresh.data?.snapshotId !== id], [ids[1], true])
  } finally {
    await changeCost(3)
  }
  const mismatch = async (label, response) => {
    const r = await response
    verify(label, [r.status, r.code, r.data?.list != null], [409, 'INVENTORY_AGING_SNAPSHOT_RESTART', false])
  }
  await mismatch('其他账号不能续读', req('inventory', second))
  await mismatch('设备不能接续 ERP 两仓结果', pda(second))
  await mismatch('新的筛选不能沿用旧批次', read(second + '&warehouseId=' + own))
  await mismatch('改变商品关键词必须重查', read(second.replace('?keyword=', '?keyword=x')))
  await mismatch('改变滞销天数必须重查', read(second + '&staleDays=60'))
  await mismatch('改变批大小必须重查', read(second.replace('pageSize=1', 'pageSize=2')))
  await mismatch('续读不得回退到普通分页', read(filter + '&page=2'))
  await mismatch('无效快照不回退实时查询', read(filter + '&page=2&snapshotId=unknown'))
  await mismatch('超出缓存范围的页不得冒充空页', read(second.replace('page=2', 'page=8')))
  verify('同键重读原首批', (await read(second.replace('page=2', 'page=1'))).data?.list?.[0]?.productId, ids[2])
  await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [user, other])
  try {
    await mismatch('撤销另一仓权限后不能取旧数据', read(second))
    const hand = await pda(filter)
    const handNext = filter + '&page=2&snapshotId=' + encodeURIComponent(hand.data?.snapshotId ?? 'missing')
    verify('受限设备能接续当前仓', [(await pda(handNext)).status, hand.data?.pagination.total], [200, 6])
    await mismatch('即使只有同一仓也不能把设备结果转到 ERP', read(handNext))
  } finally {
    await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [user, other])
  }
  for (const q of ['readMode=cache', 'readMode[]=snapshot', 'readMode=snapshot&readMode=snapshot', 'snapshotId=x',
    'readMode=snapshot&page[]=2', 'readMode=snapshot&page=1e0', 'readMode=snapshot&pageSize[0]=2',
    'readMode=snapshot&snapshotId=', 'readMode=snapshot&snapshotId[]=x', 'readMode=snapshot&snapshotId=x&snapshotId=y']) {
    verify('拒绝不完整的库龄续读参数 ' + q, (await read(path + '&' + q)).status, 400)
  }
}
