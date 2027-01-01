#!/usr/bin/env node
'use strict'
const { warehouseScopeChange } = require('./helpers/warehouseScopeChange')

/**
 * PDA 设备会话回归测试
 *
 * 设备会话给「谁在操作」之外补上「用哪台机器操作」这一维：
 *   · 绑了仓库的设备扫别仓的单据 → 直接拒绝（此前这道拦截因为票据恒空，从未触发过）
 *   · 设备丢失 → ERP 停用即吊销全部票据，那台机器当场作业不了
 *   · 重置密钥 → 旧密钥作废、旧票据吊销，必须重新扫码绑定
 *
 * 设备会话是硬性要求（没有开关）：未绑定设备的 PDA 一律作业不了。
 *
 * 运行：node tests/pda-device-session.smoke.test.js
 */

const { isDeepStrictEqual } = require('node:util')
const { createHash, randomBytes } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const {
  createLogger,
  prepareSmokeContext,
  dbQuery,
  login,
  randomRef,
  createPurchaseOrder,
  confirmPurchaseOrder,
  createInboundTaskFromPurchase,
} = require('./helpers/smokeTestKit')

/**
 * 只带 X-Client 不带票据的头。
 * 注意 smokeTestKit 的 pdaHeaders() 本身就附了一张有效票据（初始化时用 SMOKE-PDA-01 建的），
 * 拿它来测「没有票据的机器」等于什么都没测——这里必须显式构造一个干净的头。
 */
function noSessionHeaders(extra = {}) {
  return { 'X-Client': 'pda', ...extra }
}

async function createProduct(pool, label) {
  const code = randomRef(`DEV-${label}`).slice(0, 40)
  const [r] = await pool.query(
    "INSERT INTO product_items (code, name, unit, sale_price_a, cost_price) VALUES (?, ?, '个', 10, 5)",
    [code, `设备会话测试商品-${label}`],
  )
  return { id: r.insertId, code, name: `设备会话测试商品-${label}`, unit: '个' }
}

async function createWarehouse(pool, name) {
  const [r] = await pool.query(
    'INSERT INTO inventory_warehouses (name, code) VALUES (?, ?)',
    [name, randomRef('WH').slice(0, 30)],
  )
  return { id: r.insertId, name }
}

/** 走 ERP 接口登记设备，拿回一次性密钥 */
async function registerDevice(http, token, { deviceName, warehouseId }) {
  const resp = await http.post('/api/pda-devices', {
    token,
    json: { deviceName, warehouseId: warehouseId ?? null },
  })
  return { status: resp.status, data: resp.data?.data, raw: resp.data }
}

/** 用设备码+密钥换票据 */
async function openSession(http, token, { deviceCode, deviceSecret }, warehouseId) {
  const resp = await http.post('/api/pda/sessions', {
    token,
    json: { device_code: deviceCode, device_secret: deviceSecret, warehouse_id: warehouseId },
  })
  return { status: resp.status, code: resp.data?.code, token: resp.data?.data?.session_token,
    warehouseId: resp.data?.data?.warehouse_id, options: resp.data?.data?.warehouse_options }
}

/** 建一张指定仓库、已提交到 PDA 的收货订单 */
async function seedInboundTask(ctx, token, warehouse) {
  const product = await createProduct(ctx.pool, 'in')
  const poResp = await createPurchaseOrder(ctx.http, token, {
    supplier: ctx.supplier, warehouse, product, quantity: 10,
  })
  const poId = Number(poResp.data?.data?.id)
  await confirmPurchaseOrder(ctx.http, token, poId)
  const taskResp = await createInboundTaskFromPurchase(ctx.http, token, poId)
  const taskId = Number(taskResp.data?.data?.taskId)
  await ctx.http.post(`/api/inbound-tasks/${taskId}/submit`, { token })
  return { taskId, product }
}

async function scenarioRuntimeStats({ http, warehouseToken }, log, adminToken) {
  log.section('运行统计只对系统管理员可见')
  const path = '/api/system/runtime-stats'
  log.assert('匿名不读取运行统计', (await http.get(path)).status === 401)
  log.assert('仓库账号不能读取全站统计', (await http.get(path, { token: warehouseToken })).status === 403)
  const { status, data } = await http.get(path, { token: adminToken })
  const stats = data?.data
  log.assert('管理员可见模板计数、连接等待、履约与打印状态',
    status === 200 && data.success && stats?.requests?.some(r => r.path === '/api/warehouse-tasks/:id')
    && Number.isSafeInteger(stats.pool?.waiting) && Number.isSafeInteger(stats.fulfillment?.pending)
    && ['empty', 'ok'].includes(stats.print?.pendingState))
}

async function scenarioClientCapabilities({ http, warehouseToken }, log, adminToken) {
  log.section('客户端功能声明不授予设备管理权限')
  const path = '/api/system/client-capabilities'
  log.assert('未登录不能查询功能声明', (await http.get(path)).status === 401)
  const expected = { schemaVersion: 1, sharedPdaWarehouse: true, disabledPdaDelete: true, printerAreas: true }
  for (const [role, token] of [['管理员', adminToken], ['仓库作业员', warehouseToken]]) {
    const result = await http.get(path, { token })
    log.assert(`${role}仅收到协议版本和已就绪功能`, result.status === 200 && result.data?.success === true
      && isDeepStrictEqual(result.data.data, expected), `status=${result.status}`)
  }
  const denied = await registerDevice(http, warehouseToken, { deviceName: '无管理权限的共用机', warehouseId: null })
  log.assert('作业员读取功能声明后仍无权登记共用设备', denied.status === 403 && denied.raw?.code === 'PERMISSION_DENIED')
}

async function scenarioRegisterAndBind(ctx, log, token) {
  log.section('设备登记：密钥只发一次，之后取不回来')
  const { http, pool, warehouse } = ctx

  const created = await registerDevice(http, token, { deviceName: '回归测试机A', warehouseId: warehouse.id })
  log.assert('登记设备成功', created.status === 201, JSON.stringify(created.raw).slice(0, 160))
  log.assert(
    '★ 响应里带出设备码与 64 位密钥（现场据此生成绑定二维码）',
    /^PDA-\d{6}-[0-9A-F]{4}$/.test(created.data?.deviceCode || '') && (created.data?.deviceSecret || '').length === 64,
    `code=${created.data?.deviceCode} secretLen=${(created.data?.deviceSecret || '').length}`,
  )

  const detail = await http.get(`/api/pda-devices/${created.data.id}`, { token })
  log.assert(
    '★ 再查详情拿不到密钥（库里只存 bcrypt 哈希，丢了只能重置）',
    detail.ok && detail.data?.data?.deviceSecret === undefined,
    JSON.stringify(detail.data?.data).slice(0, 160),
  )

  const [row] = await dbQuery(pool, 'SELECT secret_hash FROM pda_devices WHERE id=?', [created.data.id])
  log.assert(
    '★ 数据库里存的是哈希而不是明文密钥',
    String(row.secret_hash).startsWith('$2') && String(row.secret_hash) !== created.data.deviceSecret,
    String(row.secret_hash).slice(0, 20),
  )

  const session = await openSession(http, ctx.warehouseToken, created.data)
  log.assert('库房作业员用密钥可以换到设备票据', session.status === 200 && !!session.token, `status=${session.status}`)
  log.assert(
    '★ 票据带回设备绑定的仓库（跨仓拦截据此判定）',
    Number(session.warehouseId) === Number(warehouse.id),
    `票据仓库=${session.warehouseId} 期望=${warehouse.id}`,
  )

  const wrongSecret = await openSession(http, ctx.warehouseToken, { deviceCode: created.data.deviceCode, deviceSecret: 'x'.repeat(64) })
  log.assert('错误密钥换不到票据', wrongSecret.status === 401, `status=${wrongSecret.status}`)

  return { device: created.data, sessionToken: session.token }
}

async function scenarioSharedDevice(ctx, log, token, fixed) {
  log.section('共用设备：选仓、续期、切仓和改回固定仓')
  const { http, pool, warehouse, warehouseToken, pdaSessionHeaders } = ctx
  const second = await createWarehouse(pool, '共用设备验证仓')
  const created = await registerDevice(http, token, { deviceName: '跨仓共用机', warehouseId: null })
  log.assert('不限仓账号可以登记共用设备', created.status === 201 && created.data.warehouseId === null)
  if (created.status !== 201) return
  const exchange = id => openSession(http, warehouseToken, created.data, id)
  const renew = ticket => http.post('/api/pda/sessions/renew', { token: warehouseToken, headers: pdaSessionHeaders(ticket) })
  const choice = await exchange()
  log.assert('多仓待选择时不签票', choice.status === 409 && choice.code === 'PDA_WAREHOUSE_SELECTION_REQUIRED'
    && !choice.token && [warehouse, second].every(w => choice.options?.some(o => o.id === w.id)))
  const first = await exchange(warehouse.id)
  log.assert('选择首仓签发单仓票据', !!first.token && first.warehouseId === warehouse.id)
  if (!first.token) return
  const renewed = await renew(first.token)
  log.assert('续期保留作业仓', renewed.status === 200 && renewed.data.data.warehouse_id === warehouse.id)
  if (!renewed.ok) return
  const task = await seedInboundTask(ctx, token, warehouse)
  const receive = ticket => http.post(`/api/inbound-tasks/${task.taskId}/receive`, {
    token: warehouseToken, headers: pdaSessionHeaders(ticket),
    json: { productId: task.product.id, packages: [{ qty: 1 }] },
  })
  log.assert('共用机在当前作业仓可正常收货', (await receive(renewed.data.data.session_token)).ok)
  const next = await exchange(second.id)
  log.assert('切换后新票可用，旧票失效', next.warehouseId === second.id && !!next.token
    && (await renew(renewed.data.data.session_token)).status === 403)
  const blocked = await receive(next.token)
  log.assert('共用机选第二仓后不能收第一仓的货', blocked.status === 403 && /仓库不一致/.test(blocked.data.message), blocked.data.code)
  const [received] = await dbQuery(pool, 'SELECT SUM(received_qty) AS qty FROM inbound_task_items WHERE task_id=?', [task.taskId])
  log.assert('切仓后被拒绝的收货未重复入账', Number(received.qty) === 1)
  const locked = await openSession(http, warehouseToken, fixed.device, second.id)
  log.assert('固定仓设备不能通过换票改仓', locked.status === 403 && !locked.token)
  const update = await http.put('/api/pda-devices/' + created.data.id, { token, json: { warehouseId: second.id } })
  log.assert('ERP 改为固定仓即吊销既有票据', update.status === 200 && (await renew(next.token)).status === 403)
}

async function scenarioCrossWarehouseBlocked(ctx, log, token, bound) {
  log.section('跨仓拦截：绑了 A 仓的机器扫 B 仓的单据必须被拒')
  const { http, pdaSessionHeaders, warehouseToken } = ctx

  const otherWarehouse = await createWarehouse(ctx.pool, '设备会话外仓')
  const mine = await seedInboundTask(ctx, token, ctx.warehouse)
  const others = await seedInboundTask(ctx, token, otherWarehouse)

  const okResp = await http.post(`/api/inbound-tasks/${mine.taskId}/receive`, {
    token: warehouseToken,
    headers: pdaSessionHeaders(bound.sessionToken),
    json: { productId: Number(mine.product.id), packages: [{ qty: 1 }] },
  })
  log.assert('本仓的收货正常放行', okResp.ok, `status=${okResp.status} ${JSON.stringify(okResp.data).slice(0, 140)}`)

  const blocked = await http.post(`/api/inbound-tasks/${others.taskId}/receive`, {
    token: warehouseToken,
    headers: pdaSessionHeaders(bound.sessionToken),
    json: { productId: Number(others.product.id), packages: [{ qty: 1 }] },
  })
  log.assert(
    '★ 本机扫别仓的收货单被拒（修复前 req.pda 恒为 null，这道拦截从未触发过）',
    blocked.status === 403,
    `status=${blocked.status} ${JSON.stringify(blocked.data).slice(0, 160)}`,
  )

  const [items] = [await dbQuery(ctx.pool, 'SELECT COALESCE(SUM(received_qty),0) AS q FROM inbound_task_items WHERE task_id=?', [others.taskId])]
  log.assert('被拒时别仓那张单一件都没入账', Number(items[0].q) === 0, `received=${items[0].q}`)
  return otherWarehouse
}

async function deviceState(db, id) {
  const [row] = await dbQuery(db,
    `SELECT d.status, d.warehouse_id,
            (SELECT COUNT(*) FROM pda_device_sessions s WHERE s.device_id=d.id AND s.revoked_at IS NULL) AS tickets
       FROM pda_devices d WHERE d.id=?`, [id])
  return { status: row.status, warehouseId: Number(row.warehouse_id), tickets: Number(row.tickets) }
}

async function waitForDeviceLock(connection) {
  const deadline = Date.now() + 5000
  while (true) {
    const [[{ blocked }]] = await connection.query(
      `SELECT EXISTS (
         SELECT 1 FROM performance_schema.data_lock_waits w
         JOIN performance_schema.threads b ON b.THREAD_ID=w.BLOCKING_THREAD_ID
         JOIN performance_schema.data_locks r ON r.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
         WHERE b.PROCESSLIST_ID=CONNECTION_ID() AND r.OBJECT_SCHEMA=DATABASE() AND r.OBJECT_NAME='pda_devices'
       ) AS blocked`)
    if (Number(blocked)) return
    if (Date.now() >= deadline) throw new Error('操作未进入设备行锁等待')
    await delay(20)
  }
}

async function scenarioWarehouseLists({ http, pool, warehouse }, log, second, userId, erp, pda) {
  const key = randomRef('PDA')
  const records = [[warehouse.id, key + 'A'], [second.id, key + 'B']]
  const ids = records.map(([, code]) => code)
  try {
    await pool.query('INSERT INTO warehouse_locations (warehouse_id, code, name) VALUES ?',
      [records.map(([id, code]) => [id, code, code])])
    await pool.query('INSERT INTO warehouse_racks (warehouse_id, code) VALUES ?', [records])
    await pool.query('INSERT INTO inventory_checks (warehouse_id, check_no, warehouse_name, operator_id, operator_name, status) VALUES ?',
      [records.map(([id, code]) => [id, code, code, userId, '设备读取测试', 0])])
    for (const path of ['/api/stockcheck', '/api/locations', '/api/racks']) {
      const url = `${path}?keyword=${key}`
      const rows = (await http.get(url, erp)).data?.data?.list
      const own = rows?.find(t => t.warehouseId === warehouse.id)
      const other = rows?.find(t => t.warehouseId === second.id)
      log.assert(`ERP 读取两仓 ${path}`, rows?.length === 2 && own && other)
      if (!own || !other) continue
      const list = (await http.get(url, pda)).data?.data
      log.assert(`PDA 列表和总数仅含本仓 ${path}`, list?.pagination?.total === 1
        && list.list.length === 1 && list.list[0].id === own.id)
      log.assert(`PDA 可查本仓详情 ${path}`, (await http.get(path + '/' + own.id, pda)).ok)
      const rejected = await http.get(path + '/' + other.id, pda)
      log.assert(`PDA 不能按编号读取他仓 ${path}`, rejected.status === 403 && rejected.data.code === 'WAREHOUSE_SCOPE_DENIED')
      for (const route of [url, path + '/' + own.id]) {
        const missing = await http.get(route, { token: pda.token })
        log.assert(`PDA 缺票不得读取 ${route.split('?')[0]}`, missing.status === 403 && missing.data.code === 'PDA_SESSION_REQUIRED')
      }
    }
    const active = '/api/racks/active'
    const racks = (await http.get(active, pda)).data?.data
    log.assert('启用货架只含作业仓', racks?.some(r => r.code === ids[0]) && racks.every(r => r.warehouseId === warehouse.id))
    log.assert('启用货架缺票拒绝读取', (await http.get(active, { token: pda.token })).data?.code === 'PDA_SESSION_REQUIRED')
  } finally {
    await pool.query('UPDATE inventory_checks SET deleted_at=NOW() WHERE check_no IN (?) AND operator_id=?', [ids, userId])
    await pool.query('UPDATE warehouse_racks SET deleted_at=NOW() WHERE code IN (?) AND warehouse_id IN (?)', [ids, [warehouse.id, second.id]])
    await pool.query('UPDATE warehouse_locations SET deleted_at=NOW() WHERE code IN (?) AND name=code', [ids])
  }
}

async function scenarioSharedReads(ctx, log, admin, second) {
  log.section('同一账号双端读取：PDA 缺票不能放宽到 ERP 范围，固定仓撤权后不能续期')
  const { http, pool, warehouse, warehouseUser } = ctx
  const account = { username: randomRef('pda_reads'), password: randomBytes(24).toString('hex') }
  const created = await http.post('/api/users', {
    token: admin, json: { ...account, roleId: warehouseUser.roleId, realName: '设备读取测试' },
  })
  const userId = created.data?.data?.id
  if (!userId) throw new Error(`创建读取测试账号失败 HTTP ${created.status}`)
  const scope = async warehouseIds => {
    const response = await http.put(`/api/users/${userId}/warehouse-scope`, { token: admin, json: await warehouseScopeChange(http, admin, userId, warehouseIds) })
    if (!response.ok) throw new Error(`设置测试仓库范围失败 HTTP ${response.status}`)
  }
  try {
    await scope([warehouse.id, second.id])
    const erp = await login(http, account.username, account.password)
    const signed = await http.post('/api/auth/login', { json: account, headers: noSessionHeaders() })
    const { token, refreshToken } = signed.data?.data ?? {}
    if (!erp.token || !token || !refreshToken) throw new Error('读取测试账号双端登录失败')
    const fixed = await registerDevice(http, admin, { deviceName: '双端读取固定仓', warehouseId: warehouse.id })
    const first = await openSession(http, token, fixed.data)
    if (!first.token) throw new Error('固定仓设备换票失败')
    const list = '/api/inbound-tasks'
    const read = (token, headers) => http.get(list, { token, headers })
    const deny = (label, res) => log.assert(label, res.status === 403 && res.data?.code === 'PDA_SESSION_REQUIRED',
      `HTTP ${res.status} ${res.data?.code}`)
    const erpRows = (await read(erp.token)).data?.data?.list
    log.assert('ERP 可见两个仓的收货任务', [warehouse, second].every(w => erpRows?.some(t => t.warehouseId === w.id)))
    const headers = { 'X-PDA-Session': first.token }
    await scenarioWarehouseLists(ctx, log, second, userId, { token: erp.token }, { token, headers })
    for (const access of [token, erp.token]) {
      const rows = (await read(access, headers)).data?.data?.list
      log.assert('仅带票据时始终限定当前仓', rows?.length && rows.every(t => t.warehouseId === warehouse.id))
    }
    deny('ERP 携带 PDA 标记时也必须有票据', await read(erp.token, { 'X-Client': ' PdA ' }))
    deny('ERP 携带无效设备票据时不能回退到账号范围', await read(erp.token, { 'X-PDA-Session': 'invalid' }))
    for (const path of [list, '/api/warehouse-tasks', '/api/warehouse-tasks/my', '/api/warehouse-tasks/stats',
      '/api/warehouse-tasks/my-sku-summary', '/api/stockcheck/scan/pending', '/api/transfer', '/api/print-jobs',
      '/api/sorting-bins', '/api/inbound-tasks/pending-containers']) {
      log.assert(`有效票据可读取 ${path}`, (await http.get(path, { token, headers })).ok)
      deny(`PDA 登录缺少两个头时拒绝 ${path}`, await http.get(path, { token }))
    }
    const refreshed = await http.post('/api/auth/refresh', { json: { refreshToken } })
    const access = refreshed.data?.data?.token
    if (!access) throw new Error('PDA 登录刷新失败')
    deny('刷新后的 PDA 登录不能改报桌面绕过设备校验', await read(access, { 'X-Client': 'desktop' }))
    const renew = ticket => http.post('/api/pda/sessions/renew', { token: access, headers: { 'X-PDA-Session': ticket } })
    const renewed = await renew(first.token)
    const ticket = renewed.data?.data?.session_token
    log.assert('有权限的固定仓正常轮换票据', renewed.ok && ticket && ticket !== first.token
      && renewed.data.data.warehouse_id === warehouse.id)
    if (!ticket) return
    await scope([second.id])
    const scoped = await read(access, { 'X-PDA-Session': ticket })
    log.assert('撤权后固定仓列表仍采用空交集', scoped.ok && scoped.data?.data?.list?.length === 0)
    const denied = await openSession(http, access, fixed.data)
    log.assert('撤权后新建固定仓会话返回范围错误', denied.status === 403 && denied.code === 'WAREHOUSE_SCOPE_DENIED' && !denied.token)
    const rejected = await renew(ticket)
    const [stored] = await dbQuery(pool,
      'SELECT COUNT(*) AS n FROM pda_device_sessions WHERE device_id=? AND session_token_hash=?',
      [fixed.data.id, createHash('sha256').update(ticket).digest('hex')])
    log.assert('撤权后固定仓不能续期或轮换原票', rejected.status === 403 && rejected.data?.code === 'WAREHOUSE_SCOPE_DENIED'
      && !rejected.data?.data?.session_token && Number(stored.n) === 1, `HTTP ${rejected.status} ${rejected.data?.code}`)
    // 请求鉴权通过后阻塞在设备锁，再从 ERP 撤权，复核真正轮换票据时的范围。
    async function revokeDuringWait(request) {
      await scope([warehouse.id, second.id])
      const blocker = await pool.getConnection()
      let pending
      try {
        await blocker.beginTransaction()
        await blocker.query('SELECT id FROM pda_devices WHERE id=? FOR UPDATE', [fixed.data.id])
        pending = request()
        await waitForDeviceLock(blocker)
        await scope([second.id])
      } finally {
        await blocker.rollback()
        blocker.release()
        if (pending) await pending
      }
      return pending
    }
    const raced = await revokeDuringWait(() => renew(ticket))
    log.assert('续期等待设备锁期间撤权也不得签发新票', raced.status === 403 && raced.data?.code === 'WAREHOUSE_SCOPE_DENIED'
      && !raced.data?.data?.session_token, `HTTP ${raced.status} ${raced.data?.code}`)
    const exchanged = await revokeDuringWait(() => openSession(http, access, fixed.data))
    log.assert('换票等待设备锁期间撤权也不得签发新票', exchanged.status === 403 && exchanged.code === 'WAREHOUSE_SCOPE_DENIED'
      && !exchanged.token, `HTTP ${exchanged.status} ${exchanged.code}`)
    const disabled = await http.put(`/api/pda-devices/${fixed.data.id}/status`, { token: admin, json: { status: 'disabled' } })
    log.assert('停用双端读取测试机', disabled.ok)
    deny('停用后缺票仍拒绝读取', await read(access))
    deny('停用后持原票也拒绝读取', await read(access, { 'X-PDA-Session': ticket }))
  } finally {
    await scope([])
    log.assert('清理独立的读取测试账号', (await http.delete(`/api/users/${userId}`, { token: admin })).ok)
  }
}

async function scenarioDisableRevokes(ctx, log, token, bound) {
  log.section('设备停用：票据立刻失效（设备丢失时的止血手段）')
  const { http, pdaSessionHeaders, warehouseToken } = ctx

  const task = await seedInboundTask(ctx, token, ctx.warehouse)
  const before = await http.post(`/api/inbound-tasks/${task.taskId}/receive`, {
    token: warehouseToken, headers: pdaSessionHeaders(bound.sessionToken),
    json: { productId: Number(task.product.id), packages: [{ qty: 1 }] },
  })
  log.assert('停用前可正常作业', before.ok, `status=${before.status}`)

  const { id, warehouseId } = bound.device
  async function checkStatus(label, status, revokedSessions, tickets = 0) {
    const response = await http.put(`/api/pda-devices/${id}/status`, { token, json: { status } })
    const result = response.data?.data
    const stored = await deviceState(ctx.pool, id)
    log.assert(`${label}返回 200，吊销 ${revokedSessions} 张，剩余 ${tickets} 张，库内状态一致`,
      response.status === 200 && result?.id === id && result.warehouseId === warehouseId
      && result.status === status && result.revokedSessions === revokedSessions && result.activeSessions === tickets
      && isDeepStrictEqual(stored, { status, warehouseId, tickets }),
      `HTTP ${response.status}，吊销 ${result?.revokedSessions} 张，剩余 ${stored.tickets} 张`)
  }
  await checkStatus('停用', 'disabled', 1)

  // 观察模式下被吊销的票据等同于「没带票据」→ 放行；强制模式下必须 403。
  // 数量刻意与上一次不同：同商品同箱型 30 秒内重复提交会命中重复扫码防重（P1-5），
  // 那是另一条正确生效的闸门，会掩盖这里真正要验的设备会话行为。
  const after = await http.post(`/api/inbound-tasks/${task.taskId}/receive`, {
    token: warehouseToken, headers: pdaSessionHeaders(bound.sessionToken),
    json: { productId: Number(task.product.id), packages: [{ qty: 2 }] },
  })
  log.assert(
    '★ 被吊销票据的机器立刻作业不了（丢失设备的止血闭环到此完整）',
    after.status === 403 && after.data?.code === 'PDA_SESSION_REQUIRED',
    `status=${after.status} code=${after.data?.code}`,
  )

  await checkStatus('重复停用', 'disabled', 0)
  // 只给本轮设备补一条无明文凭据的历史残留，验证状态未变化也必须执行吊销。
  await ctx.pool.query(
    `INSERT INTO pda_device_sessions (device_id, user_id, session_token_hash, scopes, warehouse_id, expires_at)
     SELECT device_id, user_id, SHA2(UUID(), 256), scopes, warehouse_id, expires_at
       FROM pda_device_sessions WHERE device_id=? AND revoked_at IS NOT NULL LIMIT 1`, [id])
  await checkStatus('带残留票据重复停用', 'disabled', 1)
  await checkStatus('重新启用', 'active', 0)
  const fresh = await openSession(http, warehouseToken, bound.device)
  log.assert('启用后可以重新换票', fresh.status === 200 && !!fresh.token)
  await checkStatus('重复启用', 'active', 0, 1)
  await checkStatus('报废', 'retired', 1)
}

async function scenarioStatusWarehouseRace(ctx, log, target) {
  log.section('停用与改仓竞争，锁后按实际仓库复核范围')
  const devices = require('../backend/src/modules/pda-devices/pda-devices.service')
  const { pool, warehouse, http, warehouseToken } = ctx
  const device = await devices.create({ deviceName: '停用与改仓并发测试机', warehouseId: warehouse.id })
  const session = await openSession(http, warehouseToken, device)
  log.assert('改仓前有一张有效票据', !!session.token && (await deviceState(pool, device.id)).tickets === 1)

  // 第一个连接已改仓但尚未提交。第二个连接的普通预读仍可见原仓，锁定读必须等待。
  const moving = await pool.getConnection()
  let pending
  try {
    await moving.beginTransaction()
    await moving.query('UPDATE pda_devices SET warehouse_id=? WHERE id=?', [target.id, device.id])
    const revoked = await devices.revokeSessions(device.id, '设备改绑仓库', moving)
    log.assert('改仓事务吊销原仓票据', revoked === 1)
    pending = devices.setStatus(device.id, 'disabled', [warehouse.id]).catch(error => error)
    await waitForDeviceLock(moving)
    await moving.commit()
  } catch (error) {
    await moving.rollback()
    throw error
  } finally {
    moving.release()
    if (pending) await pending
  }
  const result = await pending
  log.assert('改仓提交后，原仓停用请求返回 403 WAREHOUSE_SCOPE_DENIED',
    result.statusCode === 403 && result.code === 'WAREHOUSE_SCOPE_DENIED')
  log.assert('新仓设备保持启用，旧仓有效票据为零',
    isDeepStrictEqual(await deviceState(pool, device.id), { warehouseId: target.id, status: 'active', tickets: 0 }))
}

async function scenarioResetSecret(ctx, log, token) {
  log.section('重置密钥：旧密钥作废且吊销票据')
  const { http, warehouse } = ctx

  const created = await registerDevice(http, token, { deviceName: '回归测试机B', warehouseId: warehouse.id })
  const first = await openSession(http, token, created.data)
  log.assert('前置：拿到第一张票据', !!first.token, `status=${first.status}`)

  const reset = await http.post(`/api/pda-devices/${created.data.id}/reset-secret`, { token })
  log.assert('重置密钥成功', reset.ok, JSON.stringify(reset.data).slice(0, 140))
  log.assert(
    '★ 新密钥与旧密钥不同，且旧票据被吊销',
    reset.data?.data?.deviceSecret && reset.data.data.deviceSecret !== created.data.deviceSecret
      && Number(reset.data?.data?.revokedSessions) >= 1,
    `revoked=${reset.data?.data?.revokedSessions}`,
  )

  const oldSecret = await openSession(http, token, created.data)
  log.assert('★ 旧密钥再也换不到票据', oldSecret.status === 401, `status=${oldSecret.status}`)

  const newSecret = await openSession(http, token, {
    deviceCode: created.data.deviceCode,
    deviceSecret: reset.data.data.deviceSecret,
  })
  log.assert('新密钥可以换到票据', newSecret.status === 200 && !!newSecret.token, `status=${newSecret.status}`)
}

async function scenarioNoSessionBehaviour(ctx, log, token) {
  log.section('未绑定设备的机器：一律不许作业')
  const { http, warehouseToken } = ctx
  const task = await seedInboundTask(ctx, token, ctx.warehouse)

  const resp = await http.post(`/api/inbound-tasks/${task.taskId}/receive`, {
    token: warehouseToken, headers: noSessionHeaders(),
    json: { productId: Number(task.product.id), packages: [{ qty: 1 }] },
  })
  log.assert(
    '★ 没有设备票据一律不许作业，且提示指向「去绑定」而不是含糊报错',
    resp.status === 403 && resp.data?.code === 'PDA_SESSION_REQUIRED'
      && /绑定/.test(String(resp.data?.message || '')),
    `status=${resp.status} code=${resp.data?.code} msg=${resp.data?.message}`,
  )
}

async function scenarioPackagesRequireSession(ctx, log, token) {
  log.section('打包写接口：同样要求设备票据（防伪造 X-Client 头绕过）')
  const { http } = ctx

  // 五个写接口分别探测。只要 pdaSessionRequired 挂在 controller 之前，
  // 无票据请求一律 403，不需要真的建箱子（id 任意也不会走到业务层）。
  const probes = [
    ['POST', '/api/packages', { warehouseTaskId: 1 }],
    ['POST', '/api/packages/1/add-item', { productCode: 'X', qty: 1 }],
    ['POST', '/api/packages/1/remove-item', { itemId: 1 }],
    ['POST', '/api/packages/1/void', null],
    ['PUT', '/api/packages/1/finish', null],
  ]

  for (const [method, path, json] of probes) {
    const resp = await http[method.toLowerCase()](path, {
      token: ctx.warehouseToken,
      headers: noSessionHeaders(),
      json: json ?? undefined,
    })
    log.assert(
      `★ 无票据 ${method} ${path} 被拒（此前只靠可伪造的 X-Client 头）`,
      resp.status === 403 && resp.data?.code === 'PDA_SESSION_REQUIRED',
      `status=${resp.status} code=${resp.data?.code} msg=${String(resp.data?.message).slice(0, 60)}`,
    )
  }

  // 有票据时则允许通过会话校验（权限检查在会话之后；smoke_admin 是超管能过权限）
  await seedInboundTask(ctx, token, ctx.warehouse)
  // 建一个处于待打包状态的任务才能真正创建箱子，这里只验证「票据能过会话闸门」
  // 而不关心业务结果——因此用一个不存在的任务 id，应得到业务层 404 而非 403。
  const withTicket = await http.post('/api/packages', {
    token,
    headers: noSessionHeaders({ 'X-PDA-Session': 'definitely-not-a-real-token' }),
    json: { warehouseTaskId: 999999 },
  })
  log.assert(
    '★ 伪造票据也过不了会话校验（不是随便一个字符串都算数）',
    withTicket.status === 403 && withTicket.data?.code === 'PDA_SESSION_REQUIRED',
    `status=${withTicket.status} code=${withTicket.data?.code}`,
  )
}

async function main() {
  const log = createLogger()
  const ctx = await prepareSmokeContext()
  // 设备票据以 X-PDA-Session 传递，与 X-Client: pda 是两件事，这里一并带上
  ctx.pdaSessionHeaders = (sessionToken, extra = {}) => ({
    ...ctx.pdaHeaders(),
    'X-PDA-Session': sessionToken,
    ...extra,
  })
  try {
    const { token } = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
    if (!token) throw new Error('登录失败')


    await scenarioClientCapabilities(ctx, log, token)
    await scenarioRuntimeStats(ctx, log, token)
    const bound = await scenarioRegisterAndBind(ctx, log, token)
    await scenarioSharedDevice(ctx, log, token, bound)
    const otherWarehouse = await scenarioCrossWarehouseBlocked(ctx, log, token, bound)
    await scenarioSharedReads(ctx, log, token, otherWarehouse)
    await scenarioDisableRevokes(ctx, log, token, bound)
    await scenarioStatusWarehouseRace(ctx, log, otherWarehouse)
    await scenarioResetSecret(ctx, log, token)
    await scenarioNoSessionBehaviour(ctx, log, token)
    await scenarioPackagesRequireSession(ctx, log, token)
  } finally {
    await ctx.close()
  }
  const counts = log.summary()
  process.exit(counts.failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('[PDA-DEVICE-SESSION] 未捕获异常：', e)
  process.exit(1)
})
