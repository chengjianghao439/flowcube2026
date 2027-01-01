'use strict'

module.exports = async function locationDetails({ check, create, insert, mark, pool, req, whA, whB }) {
  const verify = (label, actual, expected) => check('locations', label, actual, expected)
  const zone = 'Q' + mark.slice(-5)
  const fields = { warehouseId: whA.id, zone, aisle: '1', rack: '03', level: '2', position: '6' }
  const data = { ...fields, capacity: 28, name: '后排', remark: '按箱', status: 2 }
  const location = await create('locations', data)
  const path = '/' + location.id
  const current = async () => (await req('locations', path)).data
  const values = row => [row.capacity, row.status, row.name, row.remark]
  const initial = [28, 2, data.name, data.remark]
  verify('新增返回容量和启停状态', values(location), initial)
  const listed = await req('locations', '?warehouseId=' + whA.id + '&keyword=' + location.code)
  verify('列表与详情均可读回容量', [listed.data.list[0].capacity, (await current()).capacity], [28, 28])
  verify('编辑版本在列表、详情一致', Boolean(location.editVersion) && location.editVersion === listed.data.list[0].editVersion
    && location.editVersion === (await current()).editVersion, true)
  const [[stored]] = await pool.query('SELECT capacity,status,name,remark FROM warehouse_locations WHERE id=?', [location.id])
  verify('容量已持久化', values(stored), initial)
  const edit = body => req('locations', path, 'PUT', body)
  const first = await edit({ ...fields, capacity: '32', expectedVersion: location.editVersion })
  verify('省略名称、备注、状态时仅改容量', values(first.data), [32, 2, data.name, data.remark])
  const stale = await edit({ ...data, name: '迟到修改', expectedVersion: location.editVersion })
  verify('旧版本不能覆盖新的容量', [stale.status, stale.code], [409, 'LOCATION_CHANGED'])
  verify('旧版本冲突后整行保留', values(await current()), [32, 2, data.name, data.remark])
  const reset = await edit({ ...fields, capacity: 0, name: '', remark: '', status: 1, expectedVersion: first.data.editVersion })
  verify('允许明确清空和取消上限', values(reset.data), [0, 1, '', ''])
  const next = await edit({ ...fields, capacity: 4294967295, name: '主位', status: 2 })
  verify('兼容未传版本的既有客户端', values(next.data), [4294967295, 2, '主位', ''])
  const invalid = [
    ['小数容量', { capacity: 1.5 }], ['负容量', { capacity: -1 }], ['空容量', { capacity: '' }],
    ['空值容量', { capacity: null }], ['数组容量', { capacity: [1] }], ['容量溢出', { capacity: 4294967296 }],
    ['科学计数容量', { capacity: '1e3' }], ['无效状态', { status: 3 }], ['多值状态', { status: [1] }],
    ['超长名称', { name: '名'.repeat(101) }], ['超长备注', { remark: '注'.repeat(201) }],
    ['空段', { aisle: '  ' }], ['非文本段', { position: [1] }], ['过长编码', { zone: '区'.repeat(12) }],
    ['地址与编码不一致', { code: 'QA02-02-0206' }], ['格式错误的编辑版本', { expectedVersion: [] }],
  ]
  for (const [label, patch] of invalid) verify('拒绝' + label, (await edit({ ...fields, ...patch })).status, 400)
  verify('错误请求后原记录不变', [values(await current()), (await current()).code], [[4294967295, 2, '主位', ''], zone + '01-03-0206'])
  const bad = await req('locations', '', 'POST', { ...fields, position: '7', capacity: false })
  verify('新建和编辑共用容量校验', bad.status, 400)
  const clean = await create('locations', { ...fields, position: ' 8 ', zone: ' ' + zone + ' ', rack: ' 3 ' })
  verify('去空格补零与预览一致', [clean.code, clean.zone, clean.rack, clean.position, clean.capacity], [zone + '01-03-0208', zone, '03', '08', 0])
  const race = await Promise.all([36, 48].map(capacity => edit({
    ...fields, capacity, name: '容量' + capacity, expectedVersion: next.data.editVersion,
  })))
  verify('并发编辑只有一条成功', race.map(r => r.status).sort(), [200, 409])
  verify('并发失败方收到刷新提示', race.find(r => r.status === 409)?.code, 'LOCATION_CHANGED')
  const winner = race.find(r => r.status === 200)?.data
  const saved = await current()
  verify('保存结果和同版本胜出者完全相符', [saved.editVersion, saved.name, saved.capacity, saved.status],
    [winner?.editVersion, '容量' + winner?.capacity, winner?.capacity, 2])
  const legacyCode = mark + 'H'
  const legacyId = await insert('warehouse_locations', { warehouse_id: whA.id, code: legacyCode, rack: '8', name: '历史位', status: 2 })
  const legacy = { warehouseId: whA.id, code: legacyCode, zone: '', aisle: '', rack: '8', level: '', position: '' }
  const save = patch => req('locations', '/' + legacyId, 'PUT', { ...legacy, ...patch })
  const note = await save({ remark: '保留手写编码', capacity: 14 })
  verify('历史分段不全可只改资料', [note.status, note.data?.code, note.data?.rack, note.data?.capacity, note.data?.name, note.data?.status],
    [200, legacyCode, '8', 14, '历史位', 2])
  for (const patch of [{ code: '改码' }, { zone: 'B' }, { rack: '08' }, { warehouseId: whB.id }]) {
    verify('历史位不得局部改地址 ' + Object.keys(patch)[0], (await save(patch)).status, 400)
  }
  const complete = await save({ ...fields, position: '9', code: zone + '01-03-0209' })
  verify('历史位补齐完整地址', [complete.status, complete.data?.code, complete.data?.capacity, complete.data?.status], [200, zone + '01-03-0209', 14, 2])
}
