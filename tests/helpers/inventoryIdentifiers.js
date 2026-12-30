'use strict'

// 真实 HTTP 参数按 Express 的实际解析结果进入查询，不能丢掉指定范围。
module.exports = async function inventoryIdentifiers({ productId, boxes, own, other, read, pda, verify }) {
  const stock = '/stock?productIds=' + productId
  const containers = '/containers?productId=' + productId
  const trace = '/trace/' + productId
  const consistency = '/check-consistency?productId=' + productId
  const policy = '/stock-policies?productId=' + productId
  const warehouse = '&warehouseId=' + own
  const results = [
    [stock + warehouse, r => r.list.map(row => row.warehouseId), [own]],
    [stock + ',' + productId + warehouse, r => r.list.map(row => row.warehouseId), [own]],
    [containers + warehouse + '&includeLegacy=0', r => r.map(row => row.id), [boxes[0]]],
    [trace + '?containerId=' + boxes[1] + '&includeLegacy=true', r => r.containers.map(row => row.containerId), [boxes[1]]],
    [consistency + warehouse + '&limit=1', r => r.mismatches.map(row => row.warehouseId), [own]],
  ]
  for (const [path, extract, expected] of results) {
    const result = await read(path)
    verify('精确筛选 ' + path, [result.status, result.data && extract(result.data)], [200, expected])
  }
  for (const path of [
    '/stock?productIds[]=' + productId, '/stock?productIds=' + Array(101).fill(productId).join(','),
    stock + '&keyword=a&keyword=b', stock + '&productIds[]=' + productId,
    containers + '&includeLegacy=1&includeLegacy=0', containers + '&includeLegacy[]=0',
    '/containers?productId=' + productId + 'e0', trace + '?includeLegacy=2',
    trace + '?containerId=' + boxes[0] + '&containerId=' + boxes[1],
    trace + '?containerId=' + boxes[0] + 'e0', trace + '?sourceType=a&sourceType=b',
    trace + '?sourceType=', trace + '?sourceRefId[]=' + productId, trace + '?sourceRefId=0',
    '/check-consistency?productId[0]=' + productId, consistency + '&limit=no', consistency + '&limit=-1',
    policy + '&productId[]=' + productId, policy + '.0',
  ]) verify('拒绝歧义条件 ' + path.slice(0, 75), (await read(path)).status, 400)
  for (const path of [stock, containers, consistency]) {
    for (const value of ['', '0', 'abc', '1.2', '9007199254740993', own + 'e0', own + '&warehouseId=' + other]) {
      const result = await read(path + '&warehouseId=' + value)
      verify('无效仓库不扩大范围 ' + path + ' / ' + value, result.status, 400)
    }
    verify('设备仓参数拒绝数组 ' + path, (await pda(path + '&warehouseId[]=' + own)).status, 400)
  }
  for (const value of ['0', '01', '-1', productId + '.0', '1e0', '9007199254740993']) {
    for (const path of ['/trace/' + value, '/containers/' + value + '/logs']) {
      const result = await read(path)
      verify('路径编号必须为正整数 ' + path, [result.status, result.code], [400, 'INVALID_ID'])
    }
  }
  const pending = '/containers/pending-confirm'
  for (const query of ['page=1.5','page=1&page=2','pageSize[]=1','page=-1','page=','pageSize=0','page=9007199254740991&pageSize=2']) {
    verify('待确认条码拒绝无效页码 ' + query, (await pda(pending + '?' + query)).status, 400)
  }
  for (const query of ['includeRevision=1','page=1&includeRevision[]=1','page=1&includeRevision=2','page=1&includeRevision=1&includeRevision=1']) {
    verify('待确认条码拒绝错误版本参数 ' + query, (await pda(pending + '?' + query)).status, 400)
  }
  const versioned = await pda(pending + '?page=1&pageSize=1&includeRevision=1')
  verify('分页可取当前清单版本', [versioned.status, /^[A-F0-9]{64}$/.test(versioned.data?.revision)], [200, true])
  const first = await pda(pending + '?page=1&pageSize=500')
  verify('未请求清单版本不增加字段', Object.hasOwn(first.data, 'revision'), false)
  verify('分页保留历史上限', [first.status, first.data?.page, first.data?.pageSize], [200, 1, 200])
  verify('不传分页仍返回数组', Array.isArray((await pda(pending)).data), true)
  verify('路径无效时先验证设备', (await read('/trace/1e0', '')).status, 403)
  verify('设备不能定位其他仓库的容器', (await pda(trace + '?containerId=' + boxes[1])).data?.containers, [])
}
