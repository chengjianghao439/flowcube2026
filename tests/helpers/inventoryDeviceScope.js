'use strict'

const assert = require('node:assert/strict')
const devices = require('../../backend/src/modules/pda-devices/pda-devices.service')
const { createSession } = require('../../backend/src/modules/pda/pda.sessions.service')

// 两个独立测试仓，同账号在 ERP 可见两仓，在绑定设备上仅允许本仓。
module.exports = async function inventoryDeviceScope({ actor, reader, roleId, check, insert, mark, pool, remember, req }) {
  const user = await insert('sys_users', { username: mark + 'WS', password: '!', real_name: mark, role_id: roleId, role_name: mark })
  const own = await insert('inventory_warehouses', { code: mark + 'OA', name: mark + 'OA', type: 1, is_active: 1 })
  const other = await insert('inventory_warehouses', { code: mark + 'OB', name: mark + 'OB', type: 1, is_active: 1 })
  const code = mark + 'Device'
  const productId = await insert('product_items', { code, name: code, unit: '件' })
  const boxes = []
  const verify = (label, actual, expected) => check('inventory', label, actual, expected)
  const device = await devices.create({ deviceName: code, warehouseId: own })
  remember('pda_devices', device.id)
  const login = userId => createSession({
    deviceCode: device.deviceCode, deviceSecret: device.deviceSecret, userId, warehouseId: own,
  })
  try {
    for (const warehouseId of [own, other]) {
      await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [user, warehouseId])
      const qty = warehouseId === own ? 2 : 7
      const item = { product_id: productId, warehouse_id: warehouseId }
      const box = await insert('inventory_containers', {
        ...item, barcode: code + warehouseId, initial_qty: qty, remaining_qty: qty, unit: '件', status: 1,
      })
      boxes.push(box)
      await insert('inventory_stock', { ...item, quantity: qty + 10, reserved: 0 })
      await insert('inventory_logs', {
        ...item, type: 1, quantity: qty, before_qty: 0, after_qty: qty, container_id: box,
        created_at: warehouseId === own ? '2026-02-28 23:59:59' : '2026-03-01 00:00:00',
      })
      await pool.query('INSERT INTO product_stock_policies(product_id,warehouse_id,safety_stock,reorder_point,target_stock) VALUES (?,?,30,30,30)', [productId, warehouseId])
    }
    const session = await login(user)
    const checkRevokedReports = await require('./reportDeviceScope')({ req, verify, user, session, own, other, productId })
    const checkRevokedExports = await require('./exportDeviceScope')({ req, verify, user, session, own, other, productId, insert, mark })
    await require('./inventoryFilters')({ code, insert, mark, own, other, pool, productId, req, session, user, verify })
    const both = [own, other].sort((a, b) => a - b)
    const read = (path, token) => req('inventory', path, 'GET', undefined, user, undefined, token)
    const pda = (path, method = 'GET', body) => req('inventory', path, method, body, user, undefined, session.sessionToken)
    await require('./inventoryIdentifiers')({ productId, boxes, own, other, read, pda, verify })
    const stock = '/stock?productIds=' + productId
    const policy = '/stock-policies?productId=' + productId
    const plan = '/procurement-plan?keyword=' + code
    const reservation = '/reservations?productId=' + productId + '&warehouseId='
    const byWarehouse = rows => rows?.map(row => row.warehouseId).sort((a, b) => a - b)
    const checks = [
      [stock, 'list'], ['/logs?productId=' + productId, 'list'], ['/aging?keyword=' + code, 'list'],
      ['/overview?keyword=' + code, 'list'], ['/replenishment?productId=' + productId, 'list'],
      [plan, 'list'], ['/trace/' + productId, 'containers'], ['/check-consistency?productId=' + productId, 'mismatches'],
      [policy, null],
    ]
    for (const [path, field] of checks) {
      const erp = await read(path), hand = await pda(path)
      const ids = result => [result.status, byWarehouse(field ? result.data?.[field] : result.data)]
      verify(path + ' ERP 可查账号两仓', ids(erp), [200, both])
      verify(path + ' PDA 仅有本仓', ids(hand), [200, [own]])
      if (path === plan || path.startsWith('/replenishment')) {
        verify(path + ' PDA 不提示别仓可调拨量', hand.data?.list?.[0]?.otherWarehouseStock, [])
        verify(path + ' PDA 不建议别仓调拨', hand.data?.list?.[0]?.transferCandidates, [])
      }
      if (path === plan) {
        assert.ok(erp.data?.snapshotId)
        verify('PDA 不能续读 ERP 两仓计划快照', (await pda(plan + '&snapshotId=' + erp.data.snapshotId)).status, 409)
      }
    }
    const containers = '/containers?productId=' + productId
    verify('ERP 同时查两个仓库的容器', (await read(containers)).data?.map(r => r.id).sort((a, b) => a - b), boxes)
    verify('设备只能查本仓容器', (await pda(containers)).data?.map(r => r.id), [boxes[0]])
    verify('设备不能按别仓列容器', (await pda(containers + '&warehouseId=' + other)).status, 403)
    verify('设备可见本仓容器流水', (await pda('/containers/' + boxes[0] + '/logs')).data?.length, 1)
    verify('设备不可读别仓容器流水', (await pda('/containers/' + boxes[1] + '/logs')).data, [])
    verify('设备有权解释本仓预占', (await pda(reservation + own)).data?.warehouseId, own)
    verify('设备不能解释别仓预占', (await pda(reservation + other)).status, 403)
    verify('设备不能获取别仓预占快照', (await pda(reservation + other + '&readMode=snapshot')).status, 403)
    const update = warehouseId => ({ items: [{ productId, warehouseId, safetyStock: 21, reorderPoint: 30, targetStock: 30 }] })
    for (const [path, method, body] of [
      ...checks.map(([path]) => [path, 'GET']), [containers, 'GET'], [reservation + own, 'GET'],
      ['/containers/' + boxes[0] + '/logs', 'GET'], ['/stock-policies', 'PUT', update(own)],
      ['/resync-stock', 'POST', {}],
    ]) {
      const r = await req('inventory', path, method, body, user, undefined, null)
      verify(method + ' ' + path + ' 标为 PDA 但缺会话', [r.status, r.code], [403, 'PDA_SESSION_REQUIRED'])
    }
    const [initial] = await pool.query('SELECT quantity FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId])
    verify('无设备会话的重算不应写入缓存', initial.map(r => Number(r.quantity)), [12, 17])
    // 独立验证有效会话。即使旧实现误改过这两个样本也从相同的差异起步。
    await pool.query('UPDATE inventory_stock SET quantity=IF(warehouse_id=?,12,17),reserved=1 WHERE product_id=? AND warehouse_id IN (?,?)', [own, productId, own, other])
    verify('PDA 可维护本仓策略', (await pda('/stock-policies', 'PUT', update(own))).status, 200)
    verify('PDA 不可维护别仓策略', (await pda('/stock-policies', 'PUT', update(other))).status, 403)
    verify('别仓策略保持原值', (await read(policy)).data?.find(r => r.warehouseId === other)?.safetyStock, 30)
    const reportPath = '/avg-cost-reconciliation?includeReserved=true&scopeWarehouseIds=' + other
    const inspect = async () => (await req('reports', reportPath, 'GET', undefined, user, undefined, session.sessionToken)).data
    const combined = await inspect()
    verify('实物和预占同时有差，修复范围按商品和仓库去重',
      [combined?.allDriftedCount, combined?.reservedDriftedCount, combined?.affectedDimensions, combined?.allConsistent],
      [1, 1, 1, false])
    verify('预占对账只显示设备仓', combined?.reservedList?.map(row => [row.productId, row.warehouseId,
      row.warehouseName, row.cacheReserved, row.ledgerReserved, row.diffReserved]), [[productId, own, mark + 'OA', 1, 0, 1]])
    const restricted = await req('reports', reportPath, 'GET', undefined, reader)
    verify('仅报表权限仍能对账实物，不能用查询参数开启预占查询',
      [restricted.status, Array.isArray(restricted.data?.list), ['allConsistent', 'reservedList', 'reservedDriftedCount',
        'affectedDimensions', 'reservedTruncated'].some(key => Object.hasOwn(restricted.data ?? {}, key))], [200, true, false])
    verify('一次对账返回可供确认的版本', /^[a-f0-9]{64}$/.test(combined?.reviewVersion), true)
    const sendReview = reviewVersion => pda('/resync-stock', 'POST', { reviewVersion })
    const onHand = async () => {
      const [[row]] = await pool.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, own])
      return [Number(row.quantity), Number(row.reserved)]
    }
    for (const version of [null, '', [], 'invalid']) {
      const invalid = await sendReview(version)
      verify('无效对账版本不能回落到无版本校正', [invalid.status, invalid.code], [400, 'INVENTORY_REVIEW_VERSION_INVALID'])
    }
    verify('无效版本不得改写任何缓存', await onHand(), [12, 1])
    const version = combined?.reviewVersion ?? '0'.repeat(64)
    const fromOtherScope = await req('inventory', '/resync-stock', 'POST', { reviewVersion: version }, user)
    verify('设备确认不能转给同账号 ERP 两仓使用', [fromOtherScope.status, fromOtherScope.code],
      [409, 'INVENTORY_REVIEW_CHANGED'])
    await pool.query('UPDATE inventory_stock SET reserved=2 WHERE warehouse_id=? AND product_id=?', [own, productId])
    const stale = await sendReview(version)
    verify('仅预占数量变化，差异项数不变也拒绝旧确认', [stale.status, stale.code, await onHand()],
      [409, 'INVENTORY_REVIEW_CHANGED', [12, 2]])
    const updated = await inspect()
    const fixed = await sendReview(updated?.reviewVersion)
    const duplicate = await sendReview(updated?.reviewVersion)
    verify('成功校正后再次发送旧版本不再校正', [duplicate.status, duplicate.code], [409, 'INVENTORY_REVIEW_CHANGED'])
    verify('设备只能重算本仓的缓存', [fixed.status, byWarehouse(fixed.data?.rows)], [200, [own]])
    verify('预占缓存只能重算本仓', byWarehouse(fixed.data?.reservedRows), [own])
    const [cache] = await pool.query('SELECT warehouse_id,quantity,reserved FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId])
    verify('缓存重算没有改动别仓', cache.map(r => [r.warehouse_id, Number(r.quantity)]), [[own, 2], [other, 17]])

    verify('清除本仓虚增预占时不碰其他仓', cache.map(r => Number(r.reserved)), [0, 1])

    await require('./reservationProjection')({ inspect, insert, mark, other, own, pda, pool, remember, verify })
    const reservationQuery = reservation + own + '&readMode=snapshot'
    const snapshot = await read(reservationQuery)
    assert.ok(snapshot.data?.snapshot?.snapshotId)
    const resume = reservationQuery + '&snapshotId=' + snapshot.data.snapshot.snapshotId
    verify('两仓账号 ERP 可续读本人的预占快照', (await read(resume)).status, 200)
    verify('同一仓的预占来源也不能沿用两仓可见范围', (await pda(resume)).status, 409)
    const ownSnapshot = await pda(reservationQuery)
    assert.ok(ownSnapshot.data?.snapshot?.snapshotId)
    const ownResume = reservationQuery + '&snapshotId=' + ownSnapshot.data.snapshot.snapshotId
    verify('设备可续读当前范围的快照', (await pda(ownResume)).status, 200)

    await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [user, own])
    await checkRevokedReports()
    const revoked = await inspect()
    verify('撤权后预占对账不返回外仓统计和明细',
      [revoked?.reservedDriftedCount, revoked?.affectedDimensions, revoked?.reservedList], [0, 0, []])
    await checkRevokedExports()
    verify('撤销本仓后 ERP 仍可见另一仓', byWarehouse((await read(stock)).data?.list), [other])
    verify('撤销本仓后设备范围为空', (await pda(stock)).data?.list, [])
    verify('撤销本仓后无法续读设备预占快照', (await pda(ownResume)).status, 403)
    verify('撤销本仓后无法维护设备仓策略', (await pda('/stock-policies', 'PUT', update(own))).status, 403)
    await pool.query('UPDATE inventory_stock SET quantity=17,reserved=1 WHERE product_id=? AND warehouse_id=?', [productId, other])
    const staleAfterRevoke = await sendReview(version)
    verify('本仓授权已撤销，旧确认不得作用于剩余仓', [staleAfterRevoke.status, staleAfterRevoke.code],
      [409, 'INVENTORY_REVIEW_CHANGED'])
    const deniedRepair = await pda('/resync-stock', 'POST', {})
    verify('撤销本仓后设备不可重算其他仓缓存', [deniedRepair.data?.rows, deniedRepair.data?.reservedRows], [[], []])
    const [[after]] = await pool.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [productId, other])
    verify('撤权后别仓的缓存和预占保持原状', [Number(after.quantity), Number(after.reserved)], [17, 1])

    // 登录账号本身不限仓时，设备请求仍不是全局维护入口。
    const unrestricted = await login(actor)
    const global = await req('inventory', '/stock-policies', 'PUT', update(0), actor, undefined, unrestricted.sessionToken)
    verify('设备会话不可维护通用补货策略', global.status, 403)
    const [[defaults]] = await pool.query('SELECT COUNT(*) AS n FROM product_stock_policies WHERE product_id=? AND warehouse_id=0', [productId])
    verify('通用补货策略没有被写入', Number(defaults.n), 0)
  } finally {
    await pool.query('DELETE FROM product_stock_policies WHERE product_id=? AND warehouse_id IN (0,?,?)', [productId, own, other])
  }
}
