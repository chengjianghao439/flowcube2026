'use strict'

const assert = require('node:assert/strict')
const devices = require('../../backend/src/modules/pda-devices/pda-devices.service')
const { createSession } = require('../../backend/src/modules/pda/pda.sessions.service')

module.exports = async function warehouseMasterDevices({
  actor, areaA, areaB, check, create, locBody, mark, pool, rackBody, remember, req, whA, whB, warehouseName,
}) {
  const device = await devices.create({ deviceName: mark, warehouseId: whA.id })
  remember('pda_devices', device.id)
  const session = await createSession({
    deviceCode: device.deviceCode, deviceSecret: device.deviceSecret, userId: actor, warehouseId: whA.id,
  })
  const pda = (mod, path, method, body, key) => req(mod, path, method, body, actor, key, session.sessionToken)
  const denied = async (mod, title, request) => {
    const result = await request
    check(mod, title, [result.status, result.code], [403, 'WAREHOUSE_SCOPE_DENIED'])
  }
  const rackA = { ...rackBody, code: mark + 'D' }
  const rackB = { ...rackA, warehouseId: whB.id, areaId: areaB.id }
  const locA = { ...locBody, rack: rackA.code, position: '92' }
  const locB = { ...locA, warehouseId: whB.id, position: '93' }
  const localRack = await pda('racks', '', 'POST', rackA)
  const localLoc = await pda('locations', '', 'POST', locA)
  assert.equal(localRack.status, 201)
  assert.equal(localLoc.status, 201)
  const otherRack = await create('racks', rackB)
  const otherLoc = await create('locations', locB)
  const scan = { rackCode: rackB.code, warehouseId: whB.id, scanRaw: otherRack.barcode }
  await denied('racks', '扫码提示受设备仓限制', pda('racks', '/scan-hint', 'POST', scan))
  check('racks', '同设备只读本仓区域', (await pda('racks', '/areas')).data.map(a => a.id), [areaA.id])
  const areaBody = { id: areaB.id, warehouseId: whB.id, name: mark, status: 1 }
  const key = mark + '-area'
  const params = [actor, 'area.edit.' + areaB.id, key]
  try {
    const saved = await req('racks', '/areas', 'POST', areaBody, actor, key)
    assert.equal(saved.status, 200)
    await denied('racks', '跨仓区域回放也重新核对设备仓', pda('racks', '/areas', 'POST', areaBody, key))
    await denied('racks', '跨仓区域不能改名', pda('racks', '/areas', 'POST', { ...areaBody, name: mark + 'N' }))
  } finally {
    const where = 'user_id=? AND action=? AND request_key=?'
    await pool.query('DELETE FROM operation_requests WHERE ' + where, params)
    const [[row]] = await pool.query('SELECT COUNT(*) n FROM operation_requests WHERE ' + where, params)
    assert.equal(Number(row.n), 0)
  }

  for (const [mod, local, other, body, addition] of [
    ['locations', localLoc.data, otherLoc, locB, { ...locB, rack: '03', position: '95' }],
    ['racks', localRack.data, otherRack, rackB, { ...rackB, code: mark + 'E' }],
  ]) {
    const filter = '?keyword=' + rackA.code
    const path = '/' + other.id
    check(mod, '多仓账号同设备查询只含本仓', (await pda(mod, filter)).data.list.map(r => r.code), [local.code])
    const exported = await pda('export', '/' + mod + filter)
    check(mod, '设备导出只含本仓', [exported.codes, exported.warehouses], [[local.code], [warehouseName]])
    check(mod, '设备指定他仓无导出记录', (await pda('export', '/' + mod + '?warehouseId=' + whB.id)).codes, [])
    check(mod, '相同账号从 ERP 可读另一仓', (await req(mod, path)).status, 200)
    check(mod, '同仓可发起标签请求', (await pda(mod, '/' + local.id + '/print-label', 'POST', {})).status, 200)
    const missing = await req(mod, path + '/print-label', 'POST', {}, actor, undefined, '')
    check(mod, '设备标记缺会话不可打印', [missing.status, missing.code], [403, 'PDA_SESSION_REQUIRED'])
    await denied(mod, '设备他仓不能打印', pda(mod, path + '/print-label', 'POST', {}))
    await denied(mod, '设备他仓不能创建', pda(mod, '', 'POST', addition))
    await denied(mod, '设备他仓不能改名', pda(mod, path, 'PUT', { ...body, name: mark + 'N' }))
    await denied(mod, '设备他仓不能删除', pda(mod, path, 'DELETE'))
    const after = await req(mod, path)
    check(mod, '设备操作未改变他仓记录', [after.status, after.data?.name], [200, other.name])
  }

  // 使用同一张尚未过期的设备会话，重读时账号已被限到另一仓。
  await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [actor, whB.id])
  try {
    check('racks', '账号与设备无交集时区域为空', (await pda('racks', '/areas')).data, [])
    check('locations', '账号与设备无交集时导出为空', (await pda('export', '/locations')).codes, [])
    await denied('racks', '账号不能在原设备继续维护本仓', pda('racks', '/' + localRack.data.id, 'PUT', { remark: mark }))
  } finally {
    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [actor, whB.id])
  }
}
