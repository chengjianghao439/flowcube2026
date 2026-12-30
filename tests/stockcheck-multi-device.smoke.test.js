'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { validateTestEnvironment } = require('./helpers/testEnvironment')
validateTestEnvironment()
const { prepareSmokeContext, randomRef } = require('./helpers/smokeTestKit')
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')
const { createSession } = require('../backend/src/modules/pda/pda.sessions.service')
const { withTransaction } = require('../backend/src/utils/tx')
const { createContainer, syncStockFromContainers, SOURCE_TYPE } = require('../backend/src/engine/containerEngine')
const { interleave } = require('./helpers/interleaved-read')
const stockcheck = require('../backend/src/modules/stockcheck/stockcheck.service')

function ok(response, label) {
  assert.ok(response.ok, label + ' HTTP ' + response.status + ' ' + (response.data?.code ?? ''))
  return response.data.data
}

function denied(response, code, label) {
  assert.equal(response.status, 403, label)
  assert.equal(response.data.code, code, label)
}

async function device(ctx, admin, user, warehouseId) {
  const binding = ok(await ctx.http.post('/api/pda-devices', {
    token: admin, json: { deviceName: randomRef('盘点'), warehouseId },
  }), '登记设备')
  const session = await createSession({
    deviceCode: binding.deviceCode, deviceSecret: binding.deviceSecret, userId: user,
  })
  return {
    token: await issueFixtureAccessToken(ctx.pool, user),
    headers: { 'X-Client': 'pda', 'X-PDA-Session': session.sessionToken },
  }
}

async function prepare(ctx, admin) {
  const { pool, warehouse, location } = ctx
  const [wh] = await pool.query(
    'INSERT INTO inventory_warehouses (code, name, is_active) VALUES (?, ?, 1)', [randomRef('WH'), randomRef('异仓')])
  const [loc] = await pool.query(
    'INSERT INTO warehouse_locations (warehouse_id, code, name, status) VALUES (?, ?, ?, 1)',
    [warehouse.id, randomRef('LOC'), randomRef('异位')])
  const [u] = await pool.query(
    'INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active) VALUES (?, ?, ?, ?, ?, 1)',
    [randomRef('counter'), randomBytes(32).toString('hex'), '盘点乙', ctx.warehouseUser.roleId, '库房作业'])
  const [product] = await pool.query(
    "INSERT INTO product_items (code, name, unit, sale_price_a, cost_price) VALUES (?, ?, '个', 120, 80)",
    [randomRef('SC'), randomRef('盘点商品')])
  const productId = product.insertId
  const box = await withTransaction(async conn => {
    const box = await createContainer(conn, {
      productId, warehouseId: warehouse.id, locationId: location.id, initialQty: 7, unit: '个',
      sourceType: SOURCE_TYPE.TRANSFER, sourceRefId: productId, sourceRefType: 'test_seed', sourceRefNo: randomRef('SC'),
    })
    await syncStockFromContainers(conn, productId, warehouse.id)
    return box
  }, { pool })
  const second = await device(ctx, admin, u.insertId, warehouse.id)
  const outside = await device(ctx, admin, u.insertId, wh.insertId)
  const check = ok(await ctx.http.post('/api/stockcheck', {
    token: admin, headers: { 'X-Request-Key': randomRef('sc-create') },
    json: { warehouseId: warehouse.id, warehouseName: warehouse.name, checkType: 2, scopeType: 'manual', productIds: [productId] },
  }), '创建盘点单')
  const path = '/api/stockcheck/' + check.id
  if (Number((await stockcheck.findById(check.id)).status) === 0) {
    ok(await ctx.http.post(path + '/confirm', { token: admin, json: {} }), '下发')
  }
  return { path, checkId: Number(check.id), box, second, outside, productId,
    userId: u.insertId, otherWh: wh.insertId, otherLoc: loc.insertId }
}

// 先放范围外的箱子，确保误走全仓 FIFO 的零盘也能被测出。
async function twoLocations(ctx, token, who, warehouseId, mode = 'one', supervisor = { token, headers: ctx.adminPdaHeaders() }) {
  const { pool, http } = ctx
  const [p] = await pool.query(
    "INSERT INTO product_items (code, name, unit) VALUES (?, ?, '个')",
    [randomRef('SC'), randomRef('分位盘点')])
  const productId = p.insertId
  const makeLocation = async () => {
    const code = randomRef('LOC')
    const [loc] = await pool.query(
      'INSERT INTO warehouse_locations (warehouse_id, code, name, status) VALUES (?, ?, ?, 1)',
      [warehouseId, code, code])
    return { id: loc.insertId, code }
  }
  const a = await makeLocation()
  const b = await makeLocation()
  await withTransaction(async conn => {
    const boxAt = (loc, initialQty) => createContainer(conn, {
      productId, warehouseId, locationId: loc.id, initialQty, unit: '个',
      sourceType: SOURCE_TYPE.TRANSFER, sourceRefId: productId, sourceRefType: 'test_seed', sourceRefNo: randomRef('SC'),
    })
    b.box = await boxAt(['unlocated', 'emptyB'].includes(mode) ? { id: null } : mode === 'same' ? a : b, 7)
    a.box = await boxAt(a, 3)
    await syncStockFromContainers(conn, productId, warehouseId)
  }, { pool })
  const selection = mode === 'all' ? { checkType: 1 }
    : ['manual', 'unlocated'].includes(mode) ? { checkType: 2, scopeType: 'manual', productIds: [productId] }
      : { checkType: 2, scopeType: 'location', locationIds: ['both', 'emptyB'].includes(mode) ? [a.id, b.id] : [a.id] }
  const { id } = ok(await http.post('/api/stockcheck', {
    token, headers: { 'X-Request-Key': randomRef('sc-location') },
    json: { warehouseId, warehouseName: '分位盘点仓', ...selection },
  }), '建立分位测试单')
  const base = '/api/stockcheck/' + id
  const detail = () => stockcheck.findById(id, [warehouseId])
  const read = async () => ok(await http.get(base + '/scan-items', who), 'PDA 读取盘点范围')
  const line = (await detail()).items.find(i => i.productId === productId)
  const post = (url, json = {}, actor = who, key = randomRef('scope')) => http.post(base + url, {
    ...actor, headers: { ...actor.headers, 'X-Request-Key': key }, json,
  })
  const byItem = (scans, expectedFormalVersion = 'empty') =>
    post('/items/' + line.id + '/scan', { scans, expectedFormalVersion })
  const byLocation = (loc, scans, expectedFormalVersion = 'empty') =>
    post('/locations/' + loc.id + '/scan', { scans, expectedFormalVersion })
  const scan = (loc, countedQty) => ({ barcode: loc.box.barcode, countedQty })
  const setLock = (loc, locked) => pool.query(
    'UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [locked ? id : null, loc.box.containerId])
  const assertState = async (status, firstQty, secondQty) => {
    const [[row]] = await pool.query(
      `SELECT h.status, a.remaining_qty AS a_qty, b.remaining_qty AS b_qty, s.quantity
         FROM inventory_checks h
         JOIN inventory_containers a ON a.id=?
         JOIN inventory_containers b ON b.id=?
         JOIN inventory_stock s ON s.warehouse_id=h.warehouse_id AND s.product_id=a.product_id
        WHERE h.id=?`, [a.box.containerId, b.box.containerId, id])
    assert.deepEqual([+row.status, +row.a_qty, +row.b_qty, +row.quantity],
      [status, firstQty, secondQty, firstQty + secondQty])
  }
  const request = () => post('/request-approval')
  const decide = async (action, version, key) => post('/' + action, {
    expectedReviewVersion: version ?? (await read()).reviewVersion,
  }, supervisor, key)
  const approve = (version, key) => decide('approve-diff', version, key)
  const reject = (version, key) => decide('reject-diff', version, key)
  const cancel = () => post('/cancel', {}, supervisor)
  const refresh = async (version, key) => {
    const expectedFormalVersion = version ?? (await read()).items.find(row => row.id === line.id).formalVersion
    return post('/items/' + line.id + '/refresh', { expectedFormalVersion }, who, key)
  }
  const submit = () => post('/submit')
  const finish = async () => {
    ok(await request(), '送审')
    ok(await approve(), '审批')
    ok(await submit(), '执行')
  }
  return { id, a, b, line, read, detail, post, byItem, byLocation, scan, setLock, assertState, request, approve, submit, finish, refresh, cancel, reject }
}

test('盘点同仓双人双机会话、冲突回执、串位、零盘、落账和撤权', async t => {
  const ctx = await prepareSmokeContext({ requestTimeoutMs: 15000 })
  const { pool, http, warehouse, location } = ctx
  t.after(async () => {
    try { await cleanupFixtureSessionFamilies(pool) }
    finally {
      await ctx.close()
      await require('../backend/src/config/db').pool.end()
    }
  })
  const [[admin]] = await pool.query("SELECT id FROM sys_users WHERE username='smoke_admin' AND role_id=1")
  const token = await issueFixtureAccessToken(pool, admin.id)
  const supervisor = { token, headers: ctx.adminPdaHeaders() }
  const first = { token: ctx.warehouseToken, headers: ctx.pdaHeaders() }
  const { path, checkId, box, second, outside, productId, userId, otherWh, otherLoc } = await prepare(ctx, token)
  const { barcode } = box
  const read = async who => ok(await http.get(path + '/scan-items', who), '读取正式记录')
  const post = (who, endpoint, json, key = randomRef('sc')) => http.post(path + endpoint, {
    ...who, headers: { ...who.headers, 'X-Request-Key': key }, json,
  })
  const receipt = (who, key, action = 'stockcheck.scan') =>
    http.get('/api/system/request-status/' + encodeURIComponent(key) + '?action=' + action, who)
  const erpSecond = { token: second.token }
  const state = async (expectedStatus, qty, id = checkId, containerId = box.containerId, skuId = productId) => {
    const [[actual]] = await pool.query(
      `SELECT h.status, c.remaining_qty, s.quantity FROM inventory_checks h
       JOIN inventory_containers c ON c.id=? AND c.product_id=? AND c.warehouse_id=h.warehouse_id
       JOIN inventory_stock s ON s.warehouse_id=h.warehouse_id AND s.product_id=c.product_id WHERE h.id=?`,
      [containerId, skuId, id])
    assert.deepEqual([+actual.status, +actual.remaining_qty, +actual.quantity], [expectedStatus, qty, qty])
  }

  const initial = await read(first)
  const [item] = initial.items
  const itemPath = '/items/' + item.id + '/scan'
  const scan = (who, scans, expectedFormalVersion, key) => post(who, itemPath, { scans, expectedFormalVersion }, key)
  const at = (who, loc, expectedFormalVersion, row, key) =>
    post(who, '/locations/' + loc + '/scan', { scans: [row], expectedFormalVersion }, key)
  await t.test('ABC 旧版数组、分页与导出用同一套查询条件，非法仓库不放大范围', async () => {
    const route = '/api/stockcheck/abc?warehouseId=' + warehouse.id
    const legacy = ok(await http.get(route, { token }), '读取分档数组')
    assert.ok(Array.isArray(legacy))
    const page = ok(await http.get(route + '&page=1&pageSize=500', { token }), '分批读取分档')
    assert.deepEqual(page.pagination, { page: 1, pageSize: 500, total: legacy.length })
    assert.deepEqual(page.list, legacy.slice(0, 500))
    assert.ok(page.snapshotId)
    const stale = await http.get(route + '&page=2&snapshotId=stale', { token })
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, 'ABC_RESULTS_CHANGED')
    const download = await http.get('/api/export/abc?warehouseId=' + warehouse.id + '&snapshotId=stale', { token })
    assert.equal(download.status, 409)
    assert.equal(download.data.code, 'ABC_RESULTS_CHANGED')
    for (const base of ['/api/stockcheck/abc', '/api/export/abc']) {
      for (const query of ['warehouseId=' + warehouse.id + 'e0', 'warehouseId=1&warehouseId=2', 'abcClass=X', 'keyword=x&keyword=y']) {
        const rejected = await http.get(base + '?' + query, { token })
        assert.equal(rejected.status, 400, base + ' ' + query)
      }
    }
  })

  await t.test('ABC 整仓统计口径独立读取，HTTP 传递原版本，冲突时不覆盖', async () => {
    const base = '/api/stockcheck/abc'
    const warehouseId = warehouse.id
    const old = await http.post(base + '/recompute', { token, json: { warehouseId, expectedVersion: warehouseId + ':1:900000000000' } })
    assert.equal(old.status, 409)
    assert.equal(old.data.code, 'ABC_RESULTS_CHANGED')
    for (const query of ['', '?warehouseId=' + warehouseId + '.0', '?warehouseId=1&warehouseId=2']) {
      assert.equal((await http.get(base + '/basis' + query, { token })).status, 400)
    }
    const readBasis = async () => ok(await http.get(base + '/basis?warehouseId=' + warehouseId, { token }), '整仓统计口径')
    const before = await readBasis()
    assert.equal(before.warehouseId, warehouseId)
    assert.ok(before.version)
    const initial = ok(await http.post(base + '/recompute', {
      token, json: { warehouseId, metricType: 'stock_value', expectedVersion: before.version },
    }), '按当前版本重算')
    assert.ok(initial.classified > 0)
    const after = await readBasis()
    assert.equal(after.metricType, 'stock_value')
    assert.equal(after.windowDays, null)
    assert.notEqual(after.version, before.version)
    const stale = await http.post(base + '/recompute', { token, json: { warehouseId, expectedVersion: before.version } })
    assert.equal(stale.status, 409)
    assert.deepEqual(await readBasis(), after)
  })

  await t.test('ABC 重算接口拒绝错误口径与无效统计天数，不把空值改成默认配置', async () => {
    const base = { warehouseId: warehouse.id }
    for (const extra of [
      { warehouseId: warehouse.id + 'e0' }, { warehouseId: [warehouse.id] },
      { windowDays: 0 }, { windowDays: null }, { windowDays: '1e2' }, { windowDays: [30] },
      { metricType: '' }, { metricType: 'other' }, { metricType: null },
      { expectedVersion: '' }, { expectedVersion: null }, { expectedVersion: ['1:0:0'] }, { expectedVersion: '1e0:1:1' },
    ]) {
      const res = await http.post('/api/stockcheck/abc/recompute', { token, json: { ...base, ...extra } })
      assert.equal(res.status, 400, JSON.stringify(extra))
    }
  })

  await t.test('循环盘查询拒绝含混的仓库编号，保存必须比对客户端传来的原规则版本', async () => {
    const base = '/api/stockcheck/cycle'
    const warehouseId = warehouse.id
    for (const name of ['rules', 'coverage', 'candidates']) {
      for (const query of ['warehouseId=' + warehouseId + 'e0', 'warehouseId=1&warehouseId=2']) {
        const res = await http.get(base + '/' + name + '?' + query, { token })
        assert.equal(res.status, 400, name + ' ' + query)
      }
    }
    const route = base + '/rules'
    const read = async () => ok(await http.get(route + '?warehouseId=' + warehouseId, { token }), '读取规则')
    const before = await read()
    assert.ok(before.version)
    const rule = { abcClass: 'A', intervalDays: 40, batchLimit: 10, enabled: true }
    const json = { warehouseId, rules: [rule], expectedVersion: 'stale' }
    const rejected = await http.put(route, { token, json })
    assert.equal(rejected.status, 409)
    assert.equal(rejected.data.code, 'CYCLE_RULES_CHANGED')
    const duplicate = await http.put(route, { token, json: { ...json, rules: [rule, rule], expectedVersion: before.version } })
    assert.equal(duplicate.status, 400)
    assert.deepEqual(await read(), before)
  })

  await t.test('无效类型、缺少抽盘类型和混合范围不得创建全仓或其他盘点单', async () => {
    const base = { warehouseId: warehouse.id, warehouseName: warehouse.name }
    const count = async () => Number((await pool.query(
      'SELECT COUNT(*) AS n FROM inventory_checks WHERE warehouse_id=?', [warehouse.id],
    ))[0][0].n)
    const before = await count()
    for (const change of [
      { checkType: 3 }, { checkType: 0 }, { checkType: -1 },
      { scopeType: 'abc', scopeValue: 'A', productIds: [productId] }, { productIds: [productId] },
      { checkType: 1, scopeType: 'location', locationIds: [otherLoc] },
      { checkType: 2, scopeType: 'manual', productIds: [productId], locationIds: [otherLoc] },
      { checkType: 2, scopeType: 'location', productIds: [productId], locationIds: [otherLoc] },
      { checkType: 2, scopeType: 'abc', scopeValue: 'D', productIds: [productId] },
    ]) {
      const res = await http.post('/api/stockcheck', { token, json: { ...base, ...change } })
      assert.equal(res.status, 400, JSON.stringify(change))
      assert.equal(await count(), before)
    }
  })

  await t.test('盘点单、明细、库位和盘盈编号必须是安全正整数，鉴权和端别优先', async () => {
    const malformed = path + 'e0'
    const erp = { token }
    const cases = [
      ['get', malformed, erp],
      ['get', '/api/stockcheck/0' + checkId + '/scan-items', first],
      ['get', path + '.0', supervisor],
      ['get', '/api/stockcheck/9007199254740993', erp],
      ['post', '/api/stockcheck/0/confirm', erp],
      ['delete', path + '/items/0', erp],
      ['delete', '/api/stockcheck/-1/items/' + item.id, erp],
      ['post', '/api/stockcheck/0/cancel-draft', erp],
      ...['request-approval', 'approve-diff', 'reject-diff', 'submit', 'cancel'].map(name =>
        ['post', '/api/stockcheck/0/' + name, supervisor]),
      ...['scan', 'refresh', 'surplus'].flatMap(name => [
        ['post', path + '/items/' + item.id + 'e0/' + name, supervisor],
        ['post', '/api/stockcheck/0/items/' + item.id + '/' + name, supervisor],
      ]),
      ['post', path + '/surplus/01/confirm-barcode', supervisor],
      ['post', '/api/stockcheck/0/surplus/1/confirm-barcode', supervisor],
      ['post', path + '/locations/' + location.id + '.0/scan', supervisor],
      ['post', '/api/stockcheck/0/locations/' + location.id + '/scan', supervisor],
    ]
    const unexpected = []
    for (const [method, endpoint, who] of cases) {
      const response = await http[method](endpoint, { ...who, ...(method === 'post' ? { json: {} } : {}) })
      if (response.status !== 400 || response.data?.code !== 'INVALID_ID') {
        unexpected.push([method, endpoint, response.status, response.data?.code])
      }
    }
    denied(await http.post(malformed + '/cancel-draft', { ...supervisor, json: {} }), 'ERP_ONLY_ACTION', '现场不得取消未下发草稿')
    denied(await http.post(malformed + '/approve-diff', { ...erp, json: {} }), 'PDA_ONLY', '电脑不得操作现场盘点')
    assert.deepEqual(await read(first), initial)
    assert.deepEqual(unexpected, [])
  })

  await t.test('同仓读到相同初始版本，空范围与异仓受限，锁定容器排除在可盘账面外', async () => {
    assert.deepEqual(await read(second), initial)
    assert.equal(item.formalVersion, 'empty')
    assert.equal(item.bookQty, 7)
    assert.equal(item.bookContainerCount, 1)
    assert.equal(initial.scopeLocations[0].expectedContainers.length, 1)
    assert.equal((await stockcheck.findById(checkId, [warehouse.id])).items[0].id, item.id)
    assert.equal((await stockcheck.findAll({ scopeWarehouseIds: [] })).pagination.total, 0)
    assert.equal((await stockcheck.findAll({ scopeWarehouseIds: [warehouse.id], warehouseId: otherWh })).list.length, 0)
    assert.deepEqual(await stockcheck.listPendingScanChecks([]), [])
    assert.ok((await stockcheck.listPendingScanChecks([warehouse.id])).some(x => x.id === checkId))
    await assert.rejects(stockcheck.findById(checkId, [otherWh]), { code: 'WAREHOUSE_SCOPE_DENIED' })
    assert.equal((await http.get(path + '/scan-items', outside)).status, 403)
    assert.equal((await scan(outside, [{ barcode }], 'empty')).status, 403)
    await pool.query('UPDATE inventory_containers SET locked_by_task_id=? WHERE id=?', [checkId, box.containerId])
    try {
      const locked = await read(first)
      assert.equal(locked.items[0].bookContainerCount, 0)
      assert.equal(locked.scopeLocations.flatMap(l => l.expectedContainers).length, 0)
      assert.equal((await scan(first, [{ barcode }], 'empty')).data.code, 'SCAN_CONTAINER_LOCKED')
    } finally {
      await pool.query('UPDATE inventory_containers SET locked_by_task_id=NULL WHERE id=?', [box.containerId])
    }
    assert.equal((await scan(first, [{ barcode }, { barcode: barcode.toLowerCase() }], 'empty')).data.code, 'SCAN_DUP_IN_BATCH')
    await state(1, 7)
  })

  await t.test('两人同时提交，成功与冲突各一，丢弃响应后凭原键取回结果并重放', async () => {
    const actors = [first, second]
    const keys = actors.map(() => randomRef('sc-race'))
    const send = i => scan(actors[i], [{ barcode, countedQty: 4 + i }], 'empty', keys[i])
    const responses = await Promise.all([send(0), send(1)])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
    const winner = responses.findIndex(r => r.ok)
    const loser = 1 - winner
    assert.equal(responses[loser].data.code, 'FORMAL_SCANS_CHANGED')
    const saved = ok(await receipt(actors[winner], keys[winner]), '查成功回执')
    assert.equal(saved.status, 'success')
    assert.equal(saved.data.actualQty, 4 + winner)
    assert.equal(ok(await receipt(actors[loser], keys[loser]), '查冲突回执').status, 'failed')
    assert.deepEqual(ok(await send(winner), '成功重放'), saved.data)
    const fresh = (await read(actors[loser])).items[0]
    assert.equal(fresh.actualQty, 4 + winner)
    assert.equal(fresh.scans.length, 1)
    assert.match(fresh.formalVersion, /^[a-f0-9]{16}$/)
    assert.equal(fresh.formalVersion, fresh.scans[0].formalVersion)
    await state(1, 7)
  })

  await t.test('已扫码逐箱填零与整项空清单零盘的版本不同', async () => {
    const previous = (await read(first)).items[0]
    const result = ok(await scan(first, [{ barcode, countedQty: 0 }], previous.formalVersion), '逐箱填零')
    assert.equal(result.actualQty, 0)
    const counted = (await read(second)).items[0]
    assert.equal(counted.actualQty, 0)
    assert.equal(counted.scans.length, 1)
    assert.equal(counted.scans[0].countedQty, 0)
    assert.notEqual(counted.formalVersion, counted.scans[0].formalVersion)
    assert.notEqual(counted.formalVersion, previous.formalVersion)
    await state(1, 7)
  })

  const savedKey = randomRef('sc-zero')
  const current = (await read(second)).items[0]
  const zero = () => scan(second, [], current.formalVersion, savedKey)
  const submitKey = randomRef('sc-submit')
  const locKey = randomRef('sc-loc')
  const conflictKey = randomRef('sc-stale')
  await t.test('零盘也有版本，异位扫入需确认旧版本，按商品改数保留串位证据', async () => {
    // 服务端已发出响应头，客户端在取得正文前断开，只靠原键恢复。
    const response = await fetch(ctx.baseUrl + path + itemPath, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { ...second.headers, Authorization: 'Bearer ' + second.token, 'Content-Type': 'application/json', 'X-Request-Key': savedKey },
      body: JSON.stringify({ scans: [], expectedFormalVersion: current.formalVersion }),
    })
    await response.body.cancel()
    assert.equal(ok(await receipt(second, savedKey), '断开后查原键').data.actualQty, 0)
    assert.equal(ok(await zero(), '盘为零重放').actualQty, 0)
    const empty = (await read(first)).items[0]
    assert.equal(empty.scans.length, 0)
    assert.notEqual(empty.formalVersion, 'empty')
    assert.notEqual(empty.formalVersion, current.formalVersion)
    const row = { barcode, countedQty: 6, expectedScanVersion: current.scans[0].formalVersion }
    const stale = await at(second, otherLoc, 'empty', row, conflictKey)
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, 'FORMAL_SCANS_CHANGED')
    const moved = () => at(second, otherLoc, 'empty', { ...row, expectedScanVersion: 'zero' }, locKey)
    const mismatch = ok(await moved(), '异位记录')
    assert.equal(mismatch.mismatchCount, 1)
    assert.deepEqual(ok(await moved(), '异位重放'), mismatch)
    assert.equal(ok(await receipt(second, locKey, 'stockcheck.loc-scan'), '查库位回执').status, 'success')
    const after = await read(second)
    assert.equal(after.mismatchCount, 1)
    assert.equal(after.items[0].scans[0].scannedLocationId, otherLoc)
    ok(await scan(second, [{ barcode, countedQty: 5 }], after.items[0].formalVersion), '改数')
    const amended = await read(first)
    assert.equal(amended.items[0].actualQty, 5)
    assert.equal(amended.items[0].scans[0].expectedLocationId, location.id)
    assert.equal(amended.items[0].scans[0].scannedLocationId, otherLoc)
    assert.equal((await stockcheck.findById(checkId)).items[0].mismatchCount, 1)
    assert.equal((await at(first, location.id, 'empty', {
      barcode, countedQty: 6, expectedScanVersion: after.items[0].scans[0].formalVersion,
    })).status, 409)
    ok(await at(first, location.id, 'empty', {
      barcode, countedQty: 6, expectedScanVersion: amended.items[0].scans[0].formalVersion,
    }), '复核归位')
    const final = await read(second)
    assert.equal(final.mismatchCount, 0)
    assert.equal(final.items[0].scans.length, 1)
    assert.equal(final.items[0].actualQty, 6)
    await state(1, 7)
  })

  await t.test('PDA 审批前后不动库存，PDA 落账和重放只扣一次', async () => {
    assert.ok([400, 409].includes((await post(first, '/submit', {})).status))
    ok(await post(second, '/request-approval', {}), '请求确认')
    await state(4, 7)
    const other = await device(ctx, token, admin.id, otherWh)
    for (const route of ['/approve-diff', '/reject-diff', '/cancel']) {
      denied(await post({ token }, route, {}), 'PDA_ONLY', '电脑不能操作已下发的盘点单')
      denied(await post(other, route, {}), 'PDA_WAREHOUSE_MISMATCH', '审批或取消必须在当前仓')
    }
    ok(await post(supervisor, '/approve-diff', { expectedReviewVersion: (await read(first)).reviewVersion }), 'PDA 审批')
    await state(5, 7)
    assert.equal((await post({ token }, '/submit', {})).status, 403)
    ok(await post(second, '/submit', {}, submitKey), '落账')
    await state(2, 6)
    ok(await post(second, '/submit', {}, submitKey), '落账重放')
    await state(2, 6)
  })

  await t.test('库位保存整批更新同库位的多商品，保留两位小数和未扫零盘', async () => {
    const [p] = await pool.query(
      "INSERT INTO product_items (code, name, unit, allow_decimal_qty) VALUES (?, ?, '千克', 1)",
      [randomRef('SC2'), randomRef('盘点称重')])
    const weight = await withTransaction(async conn => {
      const result = await createContainer(conn, {
        productId: p.insertId, warehouseId: warehouse.id, locationId: location.id, initialQty: 2.25, unit: '千克',
        sourceType: SOURCE_TYPE.TRANSFER, sourceRefId: p.insertId, sourceRefType: 'test_seed', sourceRefNo: randomRef('SC2'),
      })
      await syncStockFromContainers(conn, p.insertId, warehouse.id)
      return result
    }, { pool })
    const batch = ok(await http.post('/api/stockcheck', {
      token, headers: { 'X-Request-Key': randomRef('sc-batch') },
      json: { warehouseId: warehouse.id, warehouseName: warehouse.name, checkType: 2, scopeType: 'manual', productIds: [productId, p.insertId] },
    }), '多商品盘点单')
    const base = '/api/stockcheck/' + batch.id
    const save = async (expectedFormalVersion, scans) => ok(await http.post(base + '/locations/' + location.id + '/scan', {
      token: first.token, headers: { ...first.headers, 'X-Request-Key': randomRef('sc-batch-loc') },
      json: { expectedFormalVersion, scans },
    }), '库位批量保存')
    const weightScan = { barcode: weight.barcode, countedQty: 1.25 }
    assert.equal((await save('empty', [weightScan])).affectedItems, 2)
    const updated = await stockcheck.getScanItems(batch.id, [warehouse.id])
    assert.equal(updated.items.find(i => i.productId === productId).actualQty, 0)
    assert.equal(updated.items.find(i => i.productId === p.insertId).actualQty, 1.25)
    const ver = updated.scopeLocations.find(l => l.id === location.id).formalVersion
    const result = await save(ver, [{ barcode, countedQty: 5 }, { ...weightScan, countedQty: 2.01 }])
    assert.deepEqual([result.savedCount, result.affectedItems], [2, 2])
    const finished = await stockcheck.findById(batch.id, [warehouse.id])
    assert.equal(finished.items.find(i => i.productId === productId).diffQty, -1)
    assert.equal(finished.items.find(i => i.productId === p.insertId).diffQty, -0.24)
    const weightLine = (await stockcheck.getScanItems(batch.id, [warehouse.id])).items.find(i => i.productId === p.insertId)
    const itemKey = randomRef('sc-weight')
    const itemResponse = ok(await http.post(base + '/items/' + weightLine.id + '/scan', {
      ...first, headers: { ...first.headers, 'X-Request-Key': itemKey },
      json: { expectedFormalVersion: weightLine.formalVersion, scans: [{ ...weightScan, countedQty: 2.01 }] },
    }), '按商品保存称重')
    assert.equal(itemResponse.diffQty, -0.24)
    assert.equal(ok(await receipt(first, itemKey), '称重原回执').data.diffQty, -0.24)
    await state(1, 6, batch.id)
    await state(1, 2.25, batch.id, weight.containerId, p.insertId)
    ok(await http.post(base + '/cancel', { ...supervisor, json: {} }), '关闭合成盘点单')
  })

  await t.test('按商品填写现场库位只接受本仓有效库位，历史串位不回显异仓编号和编码', async () => {
    const foreignCode = randomRef('OTHER')
    const [elsewhere] = await pool.query(
      'INSERT INTO warehouse_locations (warehouse_id, code, name, status) VALUES (?, ?, ?, 1)',
      [otherWh, foreignCode, '异仓盘点隔离'])
    const [archived] = await pool.query(
      'INSERT INTO warehouse_locations (warehouse_id, code, name, status, deleted_at) VALUES (?, ?, ?, 1, NOW())',
      [warehouse.id, randomRef('OLD'), '本仓已删除库位'])
    const batch = ok(await http.post('/api/stockcheck', {
      token, headers: { 'X-Request-Key': randomRef('sc-area') },
      json: { warehouseId: warehouse.id, warehouseName: warehouse.name, checkType: 2, scopeType: 'manual', productIds: [productId] },
    }), '盘点库位隔离')
    const base = '/api/stockcheck/' + batch.id
    const snapshot = () => stockcheck.getScanItems(batch.id, [warehouse.id])
    const [line] = (await snapshot()).items
    const save = (scannedLocationId, expectedFormalVersion, key = randomRef('sc-area-item')) => http.post(base + '/items/' + line.id + '/scan', {
      ...first, headers: { ...first.headers, 'X-Request-Key': key },
      json: { expectedFormalVersion, scans: [{ barcode, countedQty: 5, scannedLocationId }] },
    })
    try {
      const key = randomRef('sc-area-accepted')
      ok(await save(otherLoc, line.formalVersion, key), '本仓串位可保存')
      ok(await save(elsewhere.insertId, 'stale', key), '原键重放不重验正文')
      const [saved] = (await snapshot()).items
      assert.equal(saved.scans[0].scannedLocationId, otherLoc)
      const invalid = [elsewhere.insertId, archived.insertId, 9007199254740991]
      for (const id of invalid) {
        const response = await save(id, saved.formalVersion)
        assert.deepEqual([response.status, response.data.code], [400, 'STOCKCHECK_LOCATION_INVALID'])
      }
      assert.deepEqual((await snapshot()).items[0].scans, saved.scans)
      // 模拟历史库位后来归属其他仓库。对外只保留串位事实，版本仍按原行计算，便于重新核实。
      await pool.query(
        'UPDATE inventory_check_item_containers SET scanned_location_id=?, expected_location_id=? WHERE check_item_id=? AND container_id=?',
        [elsewhere.insertId, elsewhere.insertId, line.id, box.containerId])
      const [legacy] = (await snapshot()).items
      const detail = await stockcheck.findById(batch.id, [warehouse.id])
      for (const row of [legacy.scans[0], detail.mismatchRecords[0]]) {
        assert.deepEqual([row.scannedLocationId, row.scannedLocationCode, row.expectedLocationId, row.expectedLocationCode], [null, null, null, null])
      }
      assert.equal(legacy.scans[0].locationMismatch, true)
      assert.equal(legacy.scans[0].formalVersion, legacy.formalVersion)
      assert.notEqual(legacy.formalVersion, saved.formalVersion)
      assert.equal((await save(null, legacy.formalVersion)).data.code, 'STOCKCHECK_LOCATION_INVALID')
      ok(await save(otherLoc, legacy.formalVersion), '按真实旧版本更正现场库位')
      assert.equal((await snapshot()).items[0].scans[0].scannedLocationId, otherLoc)
      await state(1, 6, batch.id)
    } finally {
      ok(await http.post(base + '/cancel', { ...supervisor, json: {} }), '关闭库位隔离盘点单')
    }
  })

  await t.test('电脑能取消未下发草稿或下发给 PDA，已下发后不能删明细、重复下发或按草稿取消', async () => {
    const createDraft = () => stockcheck.create({
      warehouseId: warehouse.id, warehouseName: warehouse.name, status: 0, sourceType: 'shortage_review',
      checkType: 2, scopeType: 'manual', productIds: [productId],
      operator: { userId: admin.id, realName: '测试派单员' }, scopeWarehouseIds: [warehouse.id],
    })
    const onDevice = async id => ok(await http.get('/api/stockcheck/scan/pending', first), '读取任务列表').some(row => row.id === id)
    const cancelled = await createDraft()
    const draftPath = '/api/stockcheck/' + cancelled.id + '/cancel-draft'
    assert.equal(await onDevice(cancelled.id), false)
    denied(await http.post(draftPath, { ...supervisor, json: {} }), 'ERP_ONLY_ACTION', 'PDA 不能操作未下发草稿')
    const body = { token, headers: { 'X-Request-Key': randomRef('drop-draft') }, json: {} }
    ok(await http.post(draftPath, body), '电脑取消草稿')
    ok(await http.post(draftPath, body), '取消草稿断网重试')
    assert.equal((await stockcheck.findById(cancelled.id, [warehouse.id])).status, 3)
    const draft = await createDraft()
    const base = '/api/stockcheck/' + draft.id
    ok(await http.post(base + '/confirm', { token, json: {} }), '电脑下发')
    assert.equal(await onDevice(draft.id), true)
    const detail = ok(await http.get(base + '/scan-items', first), 'PDA 打开新单')
    assert.equal(detail.items[0].actualQty, null)
    assert.equal(detail.items[0].scans.length, 0)
    const line = '/items/' + detail.items[0].id
    ok(await http.post(base + line + '/scan', { ...first, headers: { ...first.headers, 'X-Request-Key': randomRef('draft-scan') },
      json: { expectedFormalVersion: detail.items[0].formalVersion, scans: [{ barcode, countedQty: 5 }] },
    }), 'PDA 清点')
    assert.equal((await http.delete(base + line, { token })).ok, false)
    assert.equal((await http.post(base + '/confirm', { token, json: {} })).ok, false)
    assert.equal((await http.post(base + '/cancel-draft', body)).data.code, 'STOCKCHECK_NOT_DRAFT')
    const viewed = ok(await http.get(base, { token }), '电脑只读查看实盘')
    assert.equal(viewed.items[0].actualQty, 5)
    assert.equal(viewed.status, 1)
    const cancel = { ...supervisor, headers: { ...supervisor.headers, 'X-Request-Key': randomRef('cancel-issued') }, json: {} }
    ok(await http.post(base + '/cancel', cancel), '本仓 PDA 取消已下发任务')
    ok(await http.post(base + '/cancel', cancel), '取消已下发任务断网重试')
    assert.equal(await onDevice(draft.id), false)
    await state(3, 6, draft.id)
  })

  const scoped = (mode) => twoLocations(ctx, token, first, warehouse.id, mode)
  await t.test('列表读到进行中单据后，PDA 同时取消不会把本页总数改为零', async () => {
    const c = await scoped()
    const keyword = (await c.detail()).checkNo
    const list = () => stockcheck.findAll({ status: 1, keyword, scopeWarehouseIds: [warehouse.id] })
    const before = await interleave(/SELECT \* FROM inventory_checks WHERE deleted_at IS NULL/i, list, async () => {
      ok(await c.cancel(), '现场取消尚未盘点的任务')
    })
    const after = await list()
    assert.deepEqual([before.list.map(row => row.id), before.pagination.total, after.list, after.pagination.total], [[c.id], 1, [], 0])
    await c.assertState(3, 3, 7)
  })

  await t.test('提审回传详情读取失败不改变任务状态和实盘，重试返回本次审批单', async () => {
    const c = await scoped('manual')
    ok(await c.byItem([c.scan(c.a,3),c.scan(c.b,7)]), '核对两箱')
    const before = await c.detail()
    const failed = await interleave(/FROM inventory_check_items ici\s+JOIN product_items p/i, c.request, async () => {
      throw new Error('模拟送审回传明细读取失败')
    })
    assert.equal(failed.status, 500)
    const after = await c.detail()
    console.log('提审读取失败', { http: failed.status, before: before.status, after: after.status })
    assert.deepEqual(after, before)
    await c.assertState(1, 3, 7)
    const submitted = ok(await c.request(), '重新提审')
    assert.equal(Number(submitted.status), 4)
    assert.deepEqual(submitted, JSON.parse(JSON.stringify(await c.detail())))
    await c.assertState(4, 3, 7)
    ok(await c.reject(), '驳回后回到盘点')
    ok(await c.cancel(), '撤销测试单')
    await c.assertState(3, 3, 7)
  })

  await t.test('电脑读完明细后现场提交串位，实盘数量、逐箱计数与串位清单须同一时点', async () => {
    const c = await scoped('manual')
    const before = await interleave(/FROM inventory_check_items ici\s+JOIN product_items p/i, c.detail, async () => {
      ok(await c.byLocation(c.b, [c.scan(c.a, 3), c.scan(c.b, 7)]), 'PDA 上报两箱和一个串位')
    })
    const after = await c.detail()
    const summary = view => [view.items[0].actualQty, view.items[0].scannedContainerCount, view.items[0].mismatchCount, view.mismatchRecords.length]
    assert.deepEqual(summary(before), [null, 0, 0, 0])
    assert.deepEqual(summary(after), [10, 2, 1, 1])
    assert.equal(after.mismatchRecords[0].containerId, c.a.box.containerId)
    ok(await c.cancel(), '取消测试单')
    await c.assertState(3, 3, 7)
  })

  await t.test('电脑只下发，已提交的实盘不能被电脑、异仓、旧页面或重放的重盘请求清空', async () => {
    const c = await scoped()
    const route = '/items/' + c.line.id + '/refresh'
    const expectedFormalVersion = (await c.read()).items[0].formalVersion
    ok(await c.byItem([c.scan(c.a, 2)], expectedFormalVersion), '首次盘点')
    const fresh = (await c.read()).items[0].formalVersion
    denied(await c.post(route, { expectedFormalVersion: fresh }, { token }), 'PDA_ONLY', '电脑不能清空实盘')
    denied(await c.post(route, { expectedFormalVersion: fresh }, outside), 'PDA_WAREHOUSE_MISMATCH', '异仓不可重盘')
    assert.equal((await c.refresh(expectedFormalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    assert.equal((await c.detail()).items[0].actualQty, 2)
    const key = randomRef('sc-refresh')
    const receipt = ok(await c.refresh(fresh, key), '本仓按最新记录确认重盘')
    const next = (await c.read()).items[0]
    assert.equal(next.actualQty, null)
    assert.notEqual(next.formalVersion, fresh)
    ok(await c.byItem([c.scan(c.a, 3)], next.formalVersion), '重盘完成')
    assert.deepEqual(ok(await c.refresh(fresh, key), '断网原键重放'), receipt)
    assert.equal((await c.detail()).items[0].actualQty, 3)
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('两次送审之间改过实盘，旧审批页不能确认或驳回新结果，重放只返回旧回执', async () => {
    const c = await scoped()
    ok(await c.byItem([c.scan(c.a, 2)]), '登记初盘')
    ok(await c.request(), '首次送审')
    const firstRound = await c.read()
    assert.match(firstRound.reviewVersion, /^[a-f0-9]{16,64}$/)
    const key = randomRef('reject')
    const rejected = ok(await c.reject(firstRound.reviewVersion, key), '退回重盘')
    ok(await c.byItem([c.scan(c.a, 3)], firstRound.items[0].formalVersion), '复查实物')
    ok(await c.request(), '第二次送审')
    const current = await c.read()
    assert.notEqual(current.reviewVersion, firstRound.reviewVersion)
    assert.deepEqual(ok(await c.reject(firstRound.reviewVersion, key), '重放原驳回'), rejected)
    await c.assertState(4, 3, 7)
    for (const action of [c.approve, c.reject]) {
      assert.equal((await action(firstRound.reviewVersion)).data.code, 'STOCKCHECK_REVIEW_CHANGED')
    }
    const approvedKey = randomRef('approve')
    const approved = ok(await c.approve(current.reviewVersion, approvedKey), '核对后批准')
    assert.deepEqual(ok(await c.approve(current.reviewVersion, approvedKey), '重放原批准'), approved)
    await c.assertState(5, 3, 7)
    ok(await c.submit(), '落账')
    await c.assertState(2, 3, 7)
  })

  await t.test('库位只选 3 件，完成后同 SKU 另一库位 7 件和全仓总数都不变', async () => {
    const c = await scoped()
    const before = await c.read()
    ok(await c.byLocation(c.a, [c.scan(c.a, 3)]), '按库位保存')
    await c.finish()
    await c.assertState(2, 3, 7)
    const [it] = before.items
    assert.deepEqual([c.line.bookQty, it.bookQty, it.bookContainerCount, it.locations], [3, 3, 1, [c.a.code]])
    assert.deepEqual(before.scopeLocations.map(l => l.id), [c.a.id])
    assert.equal((await c.detail()).items[0].diffQty, 0)
  })

  await t.test('范围外库位、条码、现场库位和盘盈建标都不能进入抽盘', async () => {
    const c = await scoped()
    for (const response of [
      await c.byLocation(c.b, []),
      await c.byLocation(c.a, [c.scan(c.b, 7)]),
      await c.byItem([c.scan(c.b, 7)]),
      await c.byItem([{ ...c.scan(c.a, 3), scannedLocationId: c.b.id }]),
      await c.post('/items/' + c.line.id + '/surplus', { locationId: c.b.id, qty: 1 }),
    ]) assert.equal(response.data.code, 'STOCKCHECK_LOCATION_OUT_OF_SCOPE')
    assert.equal((await c.detail()).items[0].actualQty, null)
    await c.assertState(1, 3, 7)
  })

  await t.test('多库位同商品必须区分未盘和明确空位', async () => {
    const c = await scoped('both')
    ok(await c.byLocation(c.a, [c.scan(c.a, 3)]), '第一库位')
    assert.equal((await c.read()).items[0].actualQty, null)
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    ok(await c.byLocation(c.b, []), '另一库位确认空盘')
    assert.equal((await c.detail()).items[0].actualQty, 3)
    await c.finish()
    await c.assertState(2, 3, 0)
  })

  await t.test('按商品建单再按库位盘，不得遗漏另一库位。可切回按商品明确整组确认', async () => {
    const c = await scoped('manual')
    ok(await c.byLocation(c.a, [c.scan(c.a, 3)]), '首位扫码')
    const [partial] = (await c.read()).items
    assert.equal(partial.actualQty, null)
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    assert.equal((await stockcheck.listPendingScanChecks([warehouse.id])).find(h => h.id === c.id).pendingCount, 1)
    ok(await c.byItem([c.scan(c.a, 3), c.scan(c.b, 7)], partial.formalVersion), '按商品整组确认')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('库位模式不能把未分配库位的箱子自动计亏，实物在本位扫齐仍可按串位完成', async () => {
    const c = await scoped('unlocated')
    ok(await c.byLocation(c.a, [c.scan(c.a, 3)]), '本位保存')
    const partial = await c.read()
    assert.equal(partial.items[0].actualQty, null)
    assert.equal(partial.items[0].hasUnlocatedContainers, true)
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    ok(await c.byLocation(c.a, [c.scan(c.a, 3), c.scan(c.b, 7)], partial.scopeLocations[0].formalVersion), '补扫无库位箱')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('库位空扫也是一次核对，版本防止空位被旧会话覆盖，范围内串位保留', async () => {
    const c = await scoped('both')
    ok(await c.byLocation(c.a, []), '先确认空位')
    const progress = await c.read()
    const empty = progress.scopeLocations.find(l => l.id === c.a.id)
    assert.notEqual(empty.formalVersion, 'empty')
    assert.equal(empty.counted, true)
    assert.equal(progress.items[0].actualQty, null)
    assert.equal((await c.byLocation(c.a, [c.scan(c.a, 3)])).data.code, 'FORMAL_SCANS_CHANGED')
    assert.equal((await c.byLocation(c.b, [c.scan(c.a, 3), c.scan(c.b, 7)])).data.code, 'FORMAL_SCANS_CHANGED')
    assert.deepEqual(progress.items[0].countedLocationIds, [c.a.id])
    ok(await c.byLocation(c.b, [{ ...c.scan(c.a, 3), expectedScanVersion: 'zero' }, c.scan(c.b, 7)]), '确认原位盘零后更正串位箱')
    assert.equal((await c.detail()).mismatchRecords.length, 1)
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('旧抽盘单缺少范围证据或仍按全仓记账，拒绝批准和执行，PDA 可退回刷新或取消', async () => {
    const c = await scoped()
    ok(await c.byItem([c.scan(c.a, 3)]), '保存抽盘结果')
    ok(await c.request(), '送审')
    await pool.query('UPDATE inventory_check_items SET book_qty=10, diff_qty=-7, count_scope_json=NULL WHERE id=?', [c.line.id])
    assert.equal((await c.approve()).status, 409)
    ok(await c.reject(), '退回重盘')
    assert.equal((await c.request()).status, 409)
    ok(await c.refresh(), '旧单刷新')
    ok(await c.byItem([c.scan(c.a, 2)], (await c.read()).items[0].formalVersion), '重新清点')
    ok(await c.request(), '送审')
    ok(await c.approve(), '批准')
    await pool.query('UPDATE inventory_check_items SET count_scope_json=NULL WHERE id=?', [c.line.id])
    assert.equal((await c.submit()).status, 409)
    await c.assertState(5, 3, 7)
    ok(await c.cancel(), '取消待执行单')
    await c.assertState(3, 3, 7)
  })

  const replaceBox = c => withTransaction(async conn => {
    await conn.query(
      'UPDATE inventory_containers SET location_id=?, status=2, remaining_qty=0 WHERE id=?',
      [c.b.id, c.a.box.containerId])
    await createContainer(conn, {
      productId: c.line.productId, warehouseId: warehouse.id, locationId: c.a.id, initialQty: 3, unit: '个',
      sourceType: SOURCE_TYPE.TRANSFER, sourceRefId: c.id, sourceRefType: 'test_seed', sourceRefNo: randomRef('SC'),
    })
    await syncStockFromContainers(conn, c.line.productId, warehouse.id)
  }, { pool })

  await t.test('旧单无账面摘要，不能把未扫箱直接记亏，全部逐箱重扫仍可保存', async () => {
    const c = await scoped('manual')
    await pool.query('UPDATE inventory_check_items SET count_scope_json=NULL WHERE id=?', [c.line.id])
    assert.equal((await c.read()).supportsSurplusReceipts, true)
    await pool.query('UPDATE inventory_containers SET location_id=? WHERE id=?', [c.a.id, c.b.box.containerId])
    assert.equal((await c.byLocation(c.a, [c.scan(c.a, 3)])).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.byItem([c.scan(c.a, 3)])).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.detail()).items[0].actualQty, null)
    ok(await c.byItem([c.scan(c.a, 3), c.scan(c.b, 7)]), '旧单逐箱重扫')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('串位箱已移到记录的现场位置，须逐箱齐全才可按商品继续更正，原串位仍可查', async () => {
    const c = await scoped('manual')
    ok(await c.byLocation(c.b, [c.scan(c.a, 3), c.scan(c.b, 7)]), '现场两箱同在 B 位')
    await pool.query('UPDATE inventory_containers SET location_id=? WHERE id=?', [c.b.id, c.a.box.containerId])
    const { formalVersion } = (await c.read()).items[0]
    assert.equal((await c.byItem([c.scan(c.b, 7)], formalVersion)).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    ok(await c.byItem([c.scan(c.a, 2), c.scan(c.b, 7)], formalVersion), '逐箱更正数量')
    const [moved] = (await c.detail()).mismatchRecords
    assert.deepEqual([moved.expectedLocationId, moved.scannedLocationId], [c.a.id, c.b.id])
    await c.finish()
    await c.assertState(2, 2, 7)
  })

  await t.test('首次按位保存前另一箱移入，账面合计不变也须刷新后重新核对', async () => {
    const c = await scoped('manual')
    const old = (await c.read()).scopeLocations.find(l => l.id === c.a.id)
    assert.equal(old.formalVersion, 'empty')
    assert.equal(c.line.scanDriven, false)
    await pool.query('UPDATE inventory_containers SET location_id=? WHERE id=?', [c.a.id, c.b.box.containerId])
    const save = () => c.byLocation(c.a, [c.scan(c.a, 3)], old.formalVersion)
    assert.equal((await save()).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    assert.equal((await c.detail()).items[0].actualQty, null)
    await c.assertState(1, 3, 7)
    ok(await c.refresh(), 'PDA 刷新')
    assert.equal((await save()).data.code, 'FORMAL_SCANS_CHANGED')
    const current = (await c.read()).scopeLocations.find(l => l.id === c.a.id)
    assert.equal(current.counted, false)
    ok(await c.byLocation(c.a, [c.scan(c.a, 3), c.scan(c.b, 7)], current.formalVersion), '新页面核齐两箱')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('PDA 刷新后旧商品页和旧库位页均不可用空版本确认盘零', async () => {
    const c = await scoped()
    const old = await c.read()
    ok(await c.refresh(), 'PDA 刷新')
    assert.equal((await c.byItem([], old.items[0].formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    assert.equal((await c.byLocation(c.a, [], old.scopeLocations[0].formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    const fresh = await c.read()
    await replaceBox(c)
    assert.equal((await c.byItem([], fresh.items[0].formalVersion)).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.detail()).items[0].actualQty, null)
  })

  await t.test('PDA 刷新使空库位的旧串位扫码失效，重新打开可正常实盘', async () => {
    const c = await scoped('emptyB')
    const before = (await c.read()).scopeLocations.find(l => l.id === c.b.id)
    assert.deepEqual(before.expectedContainers, [])
    assert.equal(before.formalVersion, 'empty')
    ok(await c.refresh(), 'PDA 刷新商品')
    assert.equal((await c.byLocation(c.b, [c.scan(c.a, 2)], before.formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    await c.assertState(1, 3, 7)
    const fresh = await c.read()
    const after = fresh.scopeLocations.find(l => l.id === c.b.id)
    assert.equal(after.formalVersion, fresh.emptyLocationVersion)
    ok(await c.byLocation(c.b, [c.scan(c.a, 3)], after.formalVersion), '按新版本实盘串位箱')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('按商品盘零后同量换箱，整组重存不能覆盖原账面摘要', async () => {
    const c = await scoped()
    ok(await c.byItem([]), '整项盘零')
    const original = (await c.read()).items[0]
    await replaceBox(c)
    assert.equal((await c.byItem([], original.formalVersion)).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.request()).data.code, 'STOCKCHECK_SCOPE_CHANGED')
    assert.equal((await c.detail()).items[0].actualQty, 0)
    const [[row]] = await pool.query(
      'SELECT status, (SELECT quantity FROM inventory_stock WHERE warehouse_id=? AND product_id=?) AS qty FROM inventory_checks WHERE id=?',
      [warehouse.id, c.line.productId, c.id])
    assert.deepEqual([+row.status, +row.qty], [1, 10])
  })

  await t.test('抽盘已批准后调换两处等量箱，零盘不允许扣新箱', async () => {
    const c = await scoped()
    ok(await c.byItem([]), '整项盘零')
    ok(await c.request(), '送审')
    ok(await c.approve(), '批准')
    await replaceBox(c)
    assert.equal((await c.submit()).status, 409)
    const [[row]] = await pool.query(
      'SELECT quantity FROM inventory_stock WHERE warehouse_id=? AND product_id=?', [warehouse.id, c.line.productId])
    assert.equal(+row.quantity, 10)
    ok(await c.cancel(), '取消已过期盘点')
  })

  await t.test('旧库位清单损坏不能降级为全仓，仍允许 PDA 取消', async () => {
    const c = await scoped()
    await pool.query('UPDATE inventory_checks SET scope_location_ids_json=JSON_ARRAY(?,0) WHERE id=?', [c.a.id, c.id])
    assert.equal((await c.byItem([])).status, 409)
    assert.equal((await c.refresh('empty')).status, 409)
    ok(await c.cancel(), '取消无效范围')
    await c.assertState(3, 3, 7)
  })

  await t.test('刷新后按商品整项盘零只扣选定库位，另一库位的预占与锁箱不影响本位', async t => {
    const c = await scoped()
    await c.setLock(c.b, true)
    try {
      const refreshed = ok(await c.refresh(), '刷新账面')
      assert.equal(refreshed.bookQty, 3)
      await require('./helpers/countReservation')(t, ctx, { userId: admin.id, realName: '测试' }, c.line.productId, 7)
      assert.equal(ok(await c.byItem([], (await c.read()).items[0].formalVersion), '本位整行盘零').diffQty, -3)
      await c.finish()
      await c.assertState(2, 0, 7)
      const [[held]] = await pool.query(
        `SELECT s.reserved, SUM(r.qty) AS ledger FROM inventory_stock s
           JOIN stock_reservations r ON r.warehouse_id=s.warehouse_id AND r.product_id=s.product_id AND r.status=1
          WHERE s.warehouse_id=? AND s.product_id=? GROUP BY s.reserved`, [warehouse.id, c.line.productId])
      assert.deepEqual([+held.reserved, +held.ledger], [7, 7])
      const [logs] = await pool.query(
        "SELECT container_id, before_qty, after_qty FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=?", [c.id])
      assert.deepEqual(logs.map(l => [+l.container_id, +l.before_qty, +l.after_qty]), [[c.a.box.containerId, 10, 7]])
    } finally {
      await c.setLock(c.b, false)
    }
  })

  await t.test('整仓盘点有 7 件锁箱时不能只盘 3 件，解锁不能直接续审旧实盘', async () => {
    const c = await twoLocations(ctx, token, outside, otherWh, 'all', await device(ctx, token, admin.id, otherWh))
    await c.setLock(c.b, true)
    const [it] = (await c.read()).items
    try {
      assert.equal(it.bookContainerCount, 1)
      assert.equal(it.hasLockedContainers, true)
      const lockedLoc = (await c.read()).scopeLocations.find(l => l.id === c.b.id)
      assert.equal(lockedLoc.hasLockedContainers, true)
      assert.deepEqual(lockedLoc.expectedContainers, [])
      assert.equal((await c.byItem([c.scan(c.a, 3)], it.formalVersion)).data.code, 'STOCKCHECK_SCOPE_LOCKED')
      assert.equal((await c.byLocation(c.a, [c.scan(c.a, 3)])).data.code, 'STOCKCHECK_SCOPE_LOCKED')
      assert.equal((await c.byLocation(c.b, [])).data.code, 'STOCKCHECK_SCOPE_LOCKED')
      await c.assertState(1, 3, 7)
    } finally {
      await c.setLock(c.b, false)
    }
    assert.equal((await c.byItem([c.scan(c.a, 3)], it.formalVersion)).status, 409)
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    ok(await c.byLocation(c.a, [c.scan(c.a, 3)]), '解锁后重盘首位')
    assert.equal((await c.request()).data.code, 'STOCKCHECK_ITEMS_UNFILLED')
    ok(await c.byLocation(c.b, [c.scan(c.b, 7)]), '重盘另一库位')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('乙机盘零后登记盘盈，甲机不能拿初始空版本重新计入原箱', async () => {
    const c = await scoped()
    const [old] = (await c.read()).items
    assert.equal(old.formalVersion, 'empty')
    const path = '/items/' + c.line.id
    ok(await c.post(path + '/scan', { scans: [], expectedFormalVersion: old.formalVersion }, second), '乙机整组盘零')
    const entry = ok(await c.post(path + '/surplus', { locationId: c.a.id, qty: 1 }, second), '乙机盘盈登记')
    assert.equal((await c.byItem([c.scan(c.a, 3)], old.formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    const [fresh] = (await c.read()).items
    assert.equal(fresh.actualQty, 1)
    assert.notEqual(fresh.formalVersion, 'empty')
    assert.deepEqual(fresh.surplusEntries.map(s => s.barcode), [entry.barcode])
    assert.equal(ok(await c.byItem([c.scan(c.a, 3)], fresh.formalVersion), '甲机刷新后重新核对').actualQty, 4)
    await c.assertState(1, 3, 7)
  })

  for (const mode of ['商品', '库位']) {
    await t.test('乙机按' + mode + '盘零后建标 1 件，旧空位不能补入原箱，核对原位后可更正', async () => {
      const c = await scoped('emptyB')
      const old = await c.read()
      const source = old.scopeLocations.find(l => l.id === c.a.id)
      const target = old.scopeLocations.find(l => l.id === c.b.id)
      assert.deepEqual(target.expectedContainers, [])
      assert.equal(target.formalVersion, 'empty')
      const itemPath = '/items/' + c.line.id
      const locationPath = loc => '/locations/' + loc.id + '/scan'
      const byItem = mode === '商品'
      ok(await c.post(byItem ? itemPath + '/scan' : locationPath(c.a), {
        scans: [], expectedFormalVersion: byItem ? old.items[0].formalVersion : source.formalVersion,
      }, second), '乙机核对原箱为零')
      ok(await c.post(itemPath + '/surplus', { locationId: c.a.id, qty: 1 }, second), '另有盘盈')
      const scan = c.scan(c.a, 3)
      const key = randomRef('cross-stale')
      const stale = await c.post(locationPath(c.b), { scans: [scan], expectedFormalVersion: target.formalVersion }, first, key)
      assert.deepEqual([stale.status, stale.data.code], [409, 'FORMAL_SCANS_CHANGED'])
      assert.equal(ok(await receipt(first, key, 'stockcheck.loc-scan.' + c.id), '读取冲突回执').status, 'failed')
      assert.equal((await c.byLocation(c.a, [scan], source.formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
      assert.equal((await c.byItem([scan], old.items[0].formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
      const fresh = await c.read()
      assert.equal(fresh.items[0].actualQty, 1)
      assert.deepEqual(fresh.items[0].scans, [])
      assert.deepEqual(fresh.items[0].countedLocationIds, [c.a.id])
      const version = fresh.scopeLocations.find(l => l.id === c.b.id).formalVersion
      assert.equal((await c.byLocation(c.b, [{ ...scan, expectedScanVersion: 'stale' }], version)).data.code, 'FORMAL_SCANS_CHANGED')
      const moved = ok(await c.byLocation(c.b, [{ ...scan, expectedScanVersion: 'zero' }], version), '甲机复核原箱后跨位更正')
      assert.equal(moved.mismatchCount, 1)
      assert.equal((await c.read()).items[0].actualQty, 4)
      await c.assertState(1, 3, 7)
    })
  }

  await t.test('一处核空并建标不替另一处盘零，未盘箱可直接从异位接续', async () => {
    const c = await scoped('both')
    ok(await c.byLocation(c.a, []), 'A 位确认空盘')
    ok(await c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty: 1 }), 'A 位登记盘盈')
    const partial = await c.read()
    assert.equal(partial.items[0].actualQty, null)
    const version = partial.scopeLocations.find(l => l.id === c.a.id).formalVersion
    ok(await c.byLocation(c.a, [c.scan(c.b, 7)], version), 'B 位未盘箱在 A 位扫到')
    assert.equal((await c.read()).items[0].actualQty, 8)
  })

  await t.test('按商品已核空的无库位箱也须核对版本，不能被另一库位直接补入', async () => {
    const c = await scoped('unlocated')
    ok(await c.byItem([c.scan(c.a, 3)]), '按商品确认另一箱未扫到')
    const scan = c.scan(c.b, 7)
    assert.equal((await c.byLocation(c.b, [scan])).data.code, 'FORMAL_SCANS_CHANGED')
    assert.deepEqual((await c.read()).items[0].countedLocationIds, [0])
    ok(await c.byLocation(c.b, [{ ...scan, expectedScanVersion: 'zero' }]), '确认后补入无库位箱')
    assert.equal((await c.read()).items[0].actualQty, 10)
  })

  for (const added of [0, 1]) {
    await t.test('商品已有 7 件扫码，另一库位核空' + (added ? '再建标 1 件' : '') + '后旧商品页必须重新核对', async () => {
      const c = await scoped('unlocated')
      const existing = c.scan(c.b, 7)
      ok(await c.byLocation(c.b, [existing]), '甲机先在空位扫入无库位箱')
      const [partial] = (await c.read()).items
      assert.equal(partial.actualQty, null)
      assert.deepEqual(partial.countedLocationIds, [])
      const key = randomRef('check-empty')
      const confirm = () => c.post('/locations/' + c.a.id + '/scan', { scans: [], expectedFormalVersion: 'empty' }, second, key)
      const confirmed = ok(await confirm(), '乙机核空原位')
      const [counted] = (await c.read()).items
      assert.equal(counted.actualQty, 7)
      assert.deepEqual(counted.countedLocationIds, [c.a.id])
      const path = '/items/' + c.line.id
      if (added) ok(await c.post(path + '/surplus', { locationId: c.a.id, qty: added }, second), '乙机另有盘盈')
      const scans = [existing, c.scan(c.a, 3)]
      const staleKey = randomRef('sc-partial')
      const stale = await c.post(path + '/scan', { scans, expectedFormalVersion: partial.formalVersion }, first, staleKey)
      assert.deepEqual([stale.status, stale.data.code], [409, 'FORMAL_SCANS_CHANGED'])
      assert.equal(ok(await receipt(first, staleKey, 'stockcheck.scan.' + c.id), '商品冲突回执').status, 'failed')
      assert.notEqual(partial.formalVersion, counted.formalVersion)
      if (added) assert.equal((await c.byItem(scans, counted.formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
      assert.deepEqual(ok(await confirm(), '核空原键只读回放'), confirmed)
      const [fresh] = (await c.read()).items
      assert.equal(fresh.actualQty, 7 + added)
      assert.deepEqual(fresh.scans, partial.scans)
      assert.equal(ok(await c.byItem(scans, fresh.formalVersion), '重读后复核并更正').actualQty, 10 + added)
      assert.deepEqual(ok(await confirm(), '更正后仍可查原回执'), confirmed)
      assert.equal((await c.read()).items[0].actualQty, 10 + added)
      await c.assertState(1, 3, 7)
    })
  }

  await t.test('原箱已在别处扫齐，实盘总数不变时商品版本仍保留原位核空事实', async () => {
    const c = await scoped('manual')
    const scans = [c.scan(c.b, 7), c.scan(c.a, 3)]
    ok(await c.byLocation(c.b, scans), '甲机在同一库位扫齐两箱')
    const [before] = (await c.read()).items
    assert.equal(before.actualQty, 10)
    assert.deepEqual(before.countedLocationIds, [c.b.id])
    ok(await c.post('/locations/' + c.a.id + '/scan', { scans: [], expectedFormalVersion: 'empty' }, second), '乙机核空原位')
    const [fresh] = (await c.read()).items
    assert.equal(fresh.actualQty, before.actualQty)
    assert.deepEqual(fresh.scans, before.scans)
    assert.deepEqual(new Set(fresh.countedLocationIds), new Set([c.a.id, c.b.id]))
    assert.notEqual(fresh.formalVersion, before.formalVersion)
    assert.equal((await c.byItem(scans, before.formalVersion)).data.code, 'FORMAL_SCANS_CHANGED')
    assert.equal(ok(await c.byItem(scans, fresh.formalVersion), '按最新版本切回商品整组确认').actualQty, 10)
    await c.assertState(1, 3, 7)
  })

  await require('./helpers/stockcheckLegacyPosting')(t, { scoped, pool, warehouse, ok, randomRef })
  await require('./helpers/stockcheckSurplusEvidence')(t, { scoped, pool, ok, second })

  const surplusCheck = await scoped('both')
  const surplusKey = randomRef('sc-surplus')
  const surplusAction = 'stockcheck.surplus.' + surplusCheck.id
  const surplusBody = { locationId: surplusCheck.b.id, qty: 1.5, remark: '散件' }
  const surplus = (actor = second, body = surplusBody, key = surplusKey, itemId = surplusCheck.line.id) =>
    surplusCheck.post('/items/' + itemId + '/surplus', { surplusRequestVersion: 1, payload: body }, actor, key)

  await t.test('新版盘盈缺键、版本不明、混用两种正文都在建标前拒绝，旧版平铺表单仍兼容', async () => {
    const c = await scoped()
    const path = '/items/' + c.line.id + '/surplus'
    const payload = { locationId: c.a.id, qty: 1 }
    const envelope = { surplusRequestVersion: 1, payload }
    const key = randomRef('surplus-format')
    for (const body of [
      { ...payload, ...envelope }, { ...payload, payload }, { ...payload, surplusRequestVersion: 1 },
      { ...payload, surplusRequestVersion: 2 }, { ...envelope, surplusRequestVersion: '1' },
      { ...envelope, surplusRequestVersion: 2 }, { ...envelope, extra: true }, { payload },
      { ...envelope, payload: { ...payload, qty: '1' } }, { ...envelope, payload: { ...payload, extra: 1 } },
    ]) {
      assert.equal((await c.post(path, body, second, key)).status, 400)
    }
    const url = '/api/stockcheck/' + c.id + path
    assert.equal((await http.post(url, { ...second, json: envelope })).status, 400)
    for (const invalidKey of [' ', 'k'.repeat(81)]) {
      assert.equal((await c.post(path, envelope, second, invalidKey)).status, 400)
    }
    assert.equal(ok(await receipt(second, key, 'stockcheck.surplus.' + c.id), '格式错误不占键').status, 'not_found')
    assert.deepEqual((await c.read()).items[0].surplusEntries, [])
    const legacy = ok(await http.post(url, { ...second, json: payload }), '旧端无键平铺登记')
    assert.deepEqual((await c.read()).items[0].surplusEntries.map(s => s.barcode), [legacy.barcode])
  })

  const rejectedSurplusKey = randomRef('sc-surplus-rejected')
  await t.test('整数商品盘盈 1.5 被拒后可查失败回执，原键不能改值，改为 1 后新键只建一箱', async () => {
    const c = await scoped()
    await pool.query('UPDATE product_items SET allow_decimal_qty=0 WHERE id=?', [c.line.productId])
    const register = (qty, key, actor = second) =>
      c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty }, actor, key)
    const action = 'stockcheck.surplus.' + c.id
    denied(await register(1.5, rejectedSurplusKey, outside), 'PDA_WAREHOUSE_MISMATCH', '异仓不能占键')
    assert.equal(ok(await receipt(second, rejectedSurplusKey, action), '拒绝前查询').status, 'not_found')
    const deniedQty = await register(1.5, rejectedSurplusKey)
    assert.equal(deniedQty.status, 400)
    assert.equal(deniedQty.data.code, 'QTY_INTEGER_REQUIRED')
    const rejected = ok(await receipt(second, rejectedSurplusKey, action), '响应丢失后查询')
    assert.equal(rejected.status, 'failed')
    assert.match(rejected.message, /整数/)
    denied(await receipt(outside, rejectedSurplusKey, 'stockcheck'), 'PDA_WAREHOUSE_MISMATCH', '异仓不能查失败回执')
    assert.equal((await register(1, rejectedSurplusKey)).status, 409)
    assert.deepEqual((await c.read()).items[0].surplusEntries, [])
    const corrected = ok(await register(1, randomRef('sc-corrected')), '新键改正')
    assert.deepEqual((await c.read()).items[0].surplusEntries.map(s => s.barcode), [corrected.barcode])
    assert.equal(ok(await receipt(second, rejectedSurplusKey, 'stockcheck'), '原失败回执保持').status, 'failed')
  })

  await t.test('盘盈备注在容器只保留前 200 个完整字符，盘盈明细和原键比对保留全文', async () => {
    const c = await scoped()
    const key = randomRef('sc-surplus-note')
    const summary = '货'.repeat(199) + '𠮷'
    const remark = summary + '架'.repeat(99)
    const register = note => c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty: 1, remark: note }, second, key)
    const entry = ok(await register(remark), '登记长备注')
    const [[row]] = await pool.query(
      'SELECT c.remark AS summary, e.remark FROM inventory_check_surplus_entries e JOIN inventory_containers c ON c.id=e.container_id WHERE e.id=?',
      [entry.surplusId])
    assert.equal(row.summary, summary)
    assert.equal(row.remark, remark)
    assert.deepEqual(ok(await register(remark), '重放完整备注'), entry)
    assert.equal((await register(remark.slice(0, -1) + '底')).data.code, 'STOCKCHECK_SURPLUS_REQUEST_CONFLICT')
  })

  await t.test('盘盈数量超过单箱上限可查失败回执，最大两位小数值可正常登记', async () => {
    const c = await scoped()
    await pool.query('UPDATE product_items SET allow_decimal_qty=1 WHERE id=?', [c.line.productId])
    const register = (qty, key) => c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty }, second, key)
    const key = randomRef('sc-surplus-overflow')
    const rejected = await register(10000000000, key)
    assert.equal(rejected.status, 400)
    assert.equal(rejected.data.code, 'QTY_INVALID')
    const failure = ok(await receipt(second, key, 'stockcheck.surplus.' + c.id), '查超量回执')
    assert.equal(failure.status, 'failed')
    assert.match(failure.message, /9999999999\.99/)
    assert.deepEqual((await c.read()).items[0].surplusEntries, [])
    const entry = ok(await register(9999999999.99, randomRef('sc-surplus-limit')), '单箱最大数量')
    assert.equal(entry.qty, 9999999999.99)
    const [[row]] = await pool.query('SELECT initial_qty FROM inventory_containers WHERE id=?', [entry.containerId])
    assert.equal(+row.initial_qty, 9999999999.99)
  })

  await t.test('甲机实盘 7，乙机同键并发只建一箱一标，改内容拒绝，新键可追加，落账后仍能查原结果', async () => {
    const c = surplusCheck
    assert.equal((await c.read()).supportsSurplusReceipts, true)
    await pool.query('UPDATE product_items SET allow_decimal_qty=1 WHERE id=?', [c.line.productId])
    ok(await c.byItem([c.scan(c.a, 3), c.scan(c.b, 4)]), '甲机实盘')
    const results = await Promise.all([surplus(), surplus()])
    const entry = ok(results[0], '并发登记')
    assert.deepEqual(ok(results[1], '同键并发'), entry)
    assert.equal(entry.actualQty, 8.5)
    assert.equal(entry.itemId, c.line.id)
    assert.equal(entry.locationId, c.b.id)
    assert.deepEqual(ok(await c.post('/items/' + c.line.id + '/surplus', surplusBody, second, surplusKey), '平铺同键重放'), entry)
    assert.deepEqual(ok(await surplus(second, { ...surplusBody, remark: ' 散件 ' }), '两端空格归一'), entry)
    for (const action of [surplusAction, 'stockcheck.surplus', 'stockcheck']) {
      const saved = ok(await receipt(second, surplusKey, action), '盘盈原回执')
      assert.equal(saved.resourceType, 'stockcheck')
      assert.equal(saved.resourceId, c.id)
      assert.deepEqual(saved.data, entry)
      denied(await receipt(outside, surplusKey, action), 'PDA_WAREHOUSE_MISMATCH', '异仓设备查盘盈')
    }
    assert.equal(ok(await receipt(first, surplusKey, surplusAction), '非本人').status, 'not_found')
    denied(await surplus(outside), 'PDA_WAREHOUSE_MISMATCH', '异仓设备重放盘盈')
    for (const change of [{ locationId: c.a.id }, { qty: 2 }, { remark: '另一件' }, { itemId: item.id }]) {
      const { itemId, ...body } = change
      const altered = await surplus(second, { ...surplusBody, ...body }, surplusKey, itemId)
      assert.equal(altered.status, 409)
      assert.equal(altered.data.code, 'STOCKCHECK_SURPLUS_REQUEST_CONFLICT')
    }
    const [created] = await pool.query(
      `SELECT c.id, j.id AS job_id, e.id AS surplus_id
         FROM inventory_containers c
         LEFT JOIN print_jobs j ON j.ref_type='inventory_container' AND j.ref_id=c.id
         LEFT JOIN inventory_check_surplus_entries e ON e.container_id=c.id
        WHERE c.source_ref_type='stockcheck_surplus' AND c.source_ref_id=?`, [c.id])
    assert.equal(created.length, 1)
    assert.ok(created[0].job_id > 0)
    assert.equal(created[0].id, entry.containerId)
    assert.equal(created[0].surplus_id, entry.surplusId)
    assert.equal((await c.read()).items[0].actualQty, 8.5)
    await c.assertState(1, 3, 7)
    const extra = ok(await surplus(second, surplusBody, randomRef('sc-extra')), '同数量另建一箱')
    assert.notEqual(extra.barcode, entry.barcode)
    assert.equal(extra.actualQty, 10)
    for (const row of [entry, extra]) {
      ok(await c.post('/surplus/' + row.surplusId + '/confirm-barcode', { barcode: row.barcode }), '复扫盘盈')
    }
    await c.finish()
    assert.deepEqual(ok(await surplus(), '状态推进后重放'), entry)
    const confirmedAt = async () => (await pool.query(
      'SELECT label_confirmed_at FROM inventory_check_surplus_entries WHERE check_id=? AND id=?',
      [c.id, entry.surplusId],
    ))[0][0].label_confirmed_at
    const before = await confirmedAt()
    assert.ok(before)
    const repeated = await c.post('/surplus/' + entry.surplusId + '/confirm-barcode', { barcode: entry.barcode })
    assert.equal(ok(repeated, '已确认条码在落账后只返回原结果').confirmed, true)
    assert.deepEqual(await confirmedAt(), before)
    assert.equal((await c.detail()).items[0].actualQty, 10)
  })

  await t.test('同一商品盘亏 3、两次盘盈 1.5，整仓净额不变也要逐箱衔接，库存周转能复算', async () => {
    const c = surplusCheck
    const [surpluses] = await pool.query('SELECT container_id FROM inventory_check_surplus_entries WHERE check_id=? ORDER BY id', [c.id])
    const [rows] = await pool.query(
      "SELECT container_id,type,before_qty,quantity,after_qty FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=? ORDER BY id",
      [c.id])
    const [[totals]] = await pool.query(
      `SELECT s.quantity, SUM(b.remaining_qty) AS actual FROM inventory_stock s
       JOIN inventory_containers b ON b.product_id=s.product_id AND b.warehouse_id=s.warehouse_id
       WHERE s.product_id=? AND s.warehouse_id=? AND b.status=1 AND b.deleted_at IS NULL GROUP BY s.quantity`,
      [c.line.productId, warehouse.id])
    assert.deepEqual([+totals.actual, +totals.quantity], [10, 10])
    assert.deepEqual(rows.map(r => [+r.container_id, +r.type, +r.before_qty, +r.quantity, +r.after_qty]), [
      [c.b.box.containerId, 2, 10, 3, 7],
      [+surpluses[0].container_id, 1, 7, 1.5, 8.5],
      [+surpluses[1].container_id, 1, 8.5, 1.5, 10],
    ])
  })

  await t.test('多条盘点流水不再被周转报表判为历史中断', async () => {
    const { beijingTodayYmd, beijingYmdAddDays } = require('../backend/src/utils/backendTime')
    const { inventoryStats } = require('../backend/src/modules/reports/reports.service')
    const report = await inventoryStats({ startDate: beijingYmdAddDays(-1), endDate: beijingTodayYmd(), scopeWarehouseIds: [warehouse.id] })
    const row = report.turnover.find(r => r.code === surplusCheck.line.productCode)
    assert.ok(row, '应包含本次盘点的合成商品')
    assert.deepEqual([row.inboundQty, row.outboundQty, row.currentQty], [3, 3, 10])
    assert.deepEqual([row.unavailableReason, row.periodEndQty, row.avgStock, row.turnRate], [null, 10, 10, 0.3])
  })

  await t.test('两箱分开盘亏，逐笔保留全仓前后量，原键重放不多扣', async () => {
    const c = await scoped('manual')
    ok(await c.byItem([c.scan(c.a, 2), c.scan(c.b, 5)]), '两箱盘亏')
    ok(await c.request(), '送审')
    ok(await c.approve(), '批准')
    const key = randomRef('sc-loss')
    const post = () => c.post('/submit', {}, first, key)
    const failed = await interleave(/INSERT INTO inventory_logs/i, post, async () => {
      throw new Error('模拟已写入盘点流水但尚未提交时异常')
    })
    assert.equal(failed.status, 500)
    await c.assertState(5, 3, 7)
    const [partial] = await pool.query("SELECT id FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=?", [c.id])
    assert.deepEqual(partial, [])
    assert.equal(ok(await receipt(first, key, 'stockcheck.submit'), '提交失败查询').status, 'not_found')
    const submitted = ok(await post(), '执行两箱盘亏')
    assert.deepEqual(ok(await post(), '查询上次结果'), submitted)
    await c.assertState(2, 2, 5)
    const [logs] = await pool.query(
      "SELECT container_id,type,before_qty,quantity,after_qty FROM inventory_logs WHERE ref_type='stockcheck' AND ref_id=? ORDER BY id",
      [c.id])
    // 夹具先创建 B 箱，按账面箱编号升序记账。
    assert.deepEqual(logs.map(r => [+r.container_id, +r.type, +r.before_qty, +r.quantity, +r.after_qty]), [
      [c.b.box.containerId, 2, 10, 2, 8],
      [c.a.box.containerId, 2, 8, 1, 7],
    ])
  })

  await t.test('甲机取消盘点后，乙机迟到的首笔复扫不得给作废的盘盈条码留下确认时间', async () => {
    const c = await scoped()
    const register = await c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty: 1 }, second)
    const entry = ok(register, '乙机登记盘盈')
    ok(await c.cancel(), '甲机取消盘点')
    const late = await c.post('/surplus/' + entry.surplusId + '/confirm-barcode', { barcode: entry.barcode }, second)
    assert.equal(late.status, 400)
    const [[evidence]] = await pool.query(
      'SELECT label_confirmed_at FROM inventory_check_surplus_entries WHERE check_id=? AND id=?',
      [c.id, entry.surplusId],
    )
    assert.equal(evidence.label_confirmed_at, null)
  })

  await t.test('盘盈打印记录写入中断时容器、打印、回执和实盘一起回滚，重试仍须清点原箱', async () => {
    const c = await scoped()
    const key = randomRef('sc-failed')
    const register = () => c.post('/items/' + c.line.id + '/surplus', { locationId: c.a.id, qty: 1 }, second, key)
    const print = require('../backend/src/modules/print-jobs/print-jobs.service')
    const original = print.enqueueQtyChangedContainerLabels
    let jobId
    try {
      print.enqueueQtyChangedContainerLabels = async args => {
        await original(args)
        const [[job]] = await args.conn.query(
          "SELECT id FROM print_jobs WHERE ref_type='inventory_container' AND ref_id=?", [args.containers[0].containerId])
        jobId = job.id
        throw Error('模拟打印记录写入中断')
      }
      assert.equal((await register()).status, 500)
    } finally {
      print.enqueueQtyChangedContainerLabels = original
    }
    assert.ok(jobId > 0)
    assert.equal((await pool.query('SELECT id FROM print_jobs WHERE id=?', [jobId]))[0].length, 0)
    assert.equal((await pool.query("SELECT id FROM inventory_containers WHERE source_ref_type='stockcheck_surplus' AND source_ref_id=?", [c.id]))[0].length, 0)
    assert.equal(ok(await receipt(second, key, 'stockcheck.surplus'), '回滚后查回执').status, 'not_found')
    const [before] = (await c.read()).items
    assert.equal(before.actualQty, null)
    assert.deepEqual(before.surplusEntries, [])
    const result = ok(await register(), '原键重试')
    assert.equal(result.actualQty, null)
    assert.equal((await c.read()).items[0].actualQty, null)
    assert.equal(ok(await c.byItem([c.scan(c.a, 3)]), '清点原箱后汇总').actualQty, 4)
  })

  await t.test('读取清单期间另一连接临时锁箱，账面箱数、锁状态和预期条码必须来自同一快照', async () => {
    const c = await scoped('same')
    const appPool = require('../backend/src/config/db').pool
    const acquire = appPool.getConnection
    let locked = false
    let detail
    // 只拦本次读取，在商品统计完成与库位预期查询之间，用独立夹具连接提交任务锁。
    appPool.getConnection = async (...args) => {
      const conn = await acquire(...args)
      return new Proxy(conn, { get(target, key) {
        if (key === 'query') return async (sql, params) => {
          const result = await target.query(sql, params)
          if (!locked && sql.includes(' AS has_locked')) {
            await c.setLock(c.b, true)
            locked = true
          }
          return result
        }
        return typeof target[key] === 'function' ? target[key].bind(target) : target[key]
      } })
    }
    try {
      detail = await stockcheck.getScanItems(c.id, [warehouse.id])
    } finally {
      appPool.getConnection = acquire
      await c.setLock(c.b, false)
    }
    assert.equal(locked, true)
    const [item] = detail.items
    const [loc] = detail.scopeLocations
    assert.deepEqual([item.hasLockedContainers, loc.hasLockedContainers, item.bookContainerCount, loc.expectedContainers.length],
      [false, false, 2, 2])
    const scans = loc.expectedContainers.map(box => ({ barcode: box.barcode, countedQty: box.remainingQty }))
    ok(await c.byLocation(c.a, scans, loc.formalVersion), '解锁后按完整清单保存')
    await c.finish()
    await c.assertState(2, 3, 7)
  })

  await t.test('保存后新增任务锁在送审、PDA 批准和落账三处分别拦截', async () => {
    const c = await scoped()
    ok(await c.byItem([c.scan(c.a, 3)]), '商品实盘')
    for (const [step, status] of [[c.request, 1], [c.approve, 4], [c.submit, 5]]) {
      await c.setLock(c.a, true)
      try {
        assert.equal((await step()).data.code, 'STOCKCHECK_SCOPE_LOCKED')
        await c.assertState(status, 3, 7)
      } finally {
        await c.setLock(c.a, false)
      }
      ok(await step(), '已核对的同一箱解锁后继续')
    }
    await c.assertState(2, 3, 7)
  })

  await t.test('同账号切到另一作业仓后不能用宽动作查看原仓回执', async () => {
    assert.equal(ok(await zero(), '原回执').actualQty, 0)
    assert.equal(ok(await receipt(erpSecond, savedKey), '同账号查本人回执').status, 'success')
    denied(await receipt(outside, savedKey, 'stockcheck'), 'PDA_WAREHOUSE_MISMATCH', '另一仓设备查宽动作回执')
  })

  await t.test('回执按原单查看权限复核', async () => {
    const [[limited]] = await pool.query("SELECT id FROM sys_roles WHERE code='smoke_limited'")
    await pool.query('UPDATE sys_users SET role_id=? WHERE id=?', [limited.id, userId])
    try {
      denied(await receipt(erpSecond, savedKey, 'stockcheck'), 'PERMISSION_DENIED', '撤销查看权限')
      denied(await receipt(erpSecond, surplusKey, 'stockcheck'), 'PERMISSION_DENIED', '撤销盘盈查看权限')
      denied(await receipt(erpSecond, rejectedSurplusKey, 'stockcheck'), 'PERMISSION_DENIED', '撤权不能查盘盈失败回执')
      assert.equal((await surplus()).status, 403)
    } finally {
      await pool.query('UPDATE sys_users SET role_id=? WHERE id=?', [ctx.warehouseUser.roleId, userId])
    }
    assert.equal(ok(await receipt(erpSecond, savedKey), '恢复查看权限').status, 'success')
  })

  await t.test('已成功的扫码重放与回执仍按当前仓库范围复核', async () => {
    await pool.query('INSERT INTO user_warehouse_scope (user_id, warehouse_id) VALUES (?, ?)', [userId, otherWh])
    denied(await zero(), 'WAREHOUSE_SCOPE_DENIED', '已成功的扫码不能越仓重放')
    denied(await surplus(), 'WAREHOUSE_SCOPE_DENIED', '已成功的盘盈不能越仓重放')
    for (const who of [erpSecond, second]) {
      denied(await receipt(who, rejectedSurplusKey, 'stockcheck'), 'WAREHOUSE_SCOPE_DENIED', '撤仓不能查盘盈失败回执')
      for (const action of [surplusAction, 'stockcheck']) {
        denied(await receipt(who, surplusKey, action), 'WAREHOUSE_SCOPE_DENIED', '撤仓后查盘盈回执')
      }
      for (const action of ['stockcheck', 'stockcheck.scan', 'stockcheck.scan.' + checkId, 'stockcheck.scan:' + checkId]) {
        denied(await receipt(who, savedKey, action), 'WAREHOUSE_SCOPE_DENIED', '撤权后 ' + action)
      }
    }
    for (const [key, action] of [[locKey, 'stockcheck.loc-scan'], [conflictKey, 'stockcheck.loc-scan'], [submitKey, 'stockcheck.submit']]) {
      denied(await receipt(erpSecond, key, action), 'WAREHOUSE_SCOPE_DENIED', '撤权后 ' + action)
    }
    assert.equal((await http.get(path + '/scan-items', second)).status, 403)
    await state(2, 6)
  })
})
