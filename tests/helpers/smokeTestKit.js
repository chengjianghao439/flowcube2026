'use strict'

const path = require('path')
const { configureTestEnvironment, validateTestEnvironment } = require('./testEnvironment')
configureTestEnvironment()
const mysql = require(path.resolve(__dirname, '../../backend/node_modules/mysql2/promise'))
const { boundPoolAcquisition } = require('../../backend/src/utils/boundedPool')

const { PERMISSIONS } = require('../../backend/src/constants/permissions')

function createLogger() {
  const counts = { passed: 0, failed: 0 }
  return {
    section(name) {
      const line = '─'.repeat(60)
      console.log(`\n${line}\n  ${name}\n${line}`)
    },
    assert(label, condition, detail) {
      if (condition) {
        counts.passed++
        console.log(`  [PASS] ${label}`)
      } else {
        counts.failed++
        console.log(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`)
      }
    },
    summary() {
      console.log(`\n${'═'.repeat(60)}`)
      console.log(`  ${counts.passed} passed, ${counts.failed} failed`)
      console.log(`${'═'.repeat(60)}\n`)
      return counts
    },
  }
}

/**
 * 单个 HTTP 请求的超时（毫秒）。后端若在等行锁、连不上库或死循环，请求会一直不返回；
 * 没有这个上限，套件会静静地挂住，看日志只看到「最后一条日志之后什么都没有」。
 *
 * 默认 **不启用**（退出码/句柄问题修好后，正常套件不需要它）：这是可选能力，由套件在
 * prepareSmokeContext({ requestTimeoutMs }) 里显式要求。不要反过来在这里设全局默认值——
 * 那会一次性改变所有既有套件的等待语义，某个本来只是慢一点的请求会突然变成
 * AbortError 失败，把「测试变严格」和「代码有缺陷」混在一起。
 */
function createHttpClient(baseUrl, options = {}) {
  const fetch = globalThis.fetch
  if (!fetch) throw new Error('Node 18+ with global fetch is required')
  const timeoutMs = Number(options.timeoutMs) || 0
  // 旧套件用管理员令牌 + 默认作业员设备头。仅对此组合按操作使用真实岗位账号与对应会话。
  // 显式传入作业员、复核员或管理员自己的会话时，不替换身份。
  const pdaBridge = options.pdaBridge || null

  async function request(method, p, opts = {}) {
    const url = `${baseUrl}${p}`
    const headers = { ...opts.headers }
    let token = opts.token
    if (
      pdaBridge
      && token
      && pdaBridge.adminTokens.has(token)
      && headers['X-PDA-Session'] === pdaBridge.warehousePdaSessionToken
      && pdaBridge.warehouseToken
    ) {
      const reviewWrite = (method === 'POST' && /^\/api\/(?:scan-logs\/check|packages(?:\/\d+\/(?:add-item|remove-item|void))?)$/.test(p))
        || (method === 'PUT' && /^\/api\/(?:packages\/\d+\/finish|warehouse-tasks\/\d+\/(?:check-done|pack-done))$/.test(p))
      token = reviewWrite ? pdaBridge.reviewerToken : pdaBridge.warehouseToken
      if (reviewWrite) headers['X-PDA-Session'] = pdaBridge.reviewerSession
    }
    if (token) headers.Authorization = `Bearer ${token}`

    let body = undefined
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.json)
    } else if (opts.formData !== undefined) {
      body = opts.formData
    }

    // 单请求超时（可选）：某一步挂住时（后端等锁、连不上库）要明确失败并指出是哪个请求，
    // 而不是让整个套件无限等待、把「等待」误当成「通过」。
    const res = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    })

    let data
    if (opts.expectBinary) {
      data = Buffer.from(await res.arrayBuffer())
    } else {
      const text = await res.text()
      try { data = JSON.parse(text) } catch { data = text }
    }

    return { status: res.status, data, ok: res.status >= 200 && res.status < 300 }
  }

  return {
    get: (p, opts) => request('GET', p, opts),
    post: (p, opts) => request('POST', p, opts),
    put: (p, opts) => request('PUT', p, opts),
    delete: (p, opts) => request('DELETE', p, opts),
    _pdaBridge: pdaBridge,
  }
}

function createDbPool({ acquireTimeoutMs = 5000 } = {}) {
  const pool = mysql.createPool({
    ...validateTestEnvironment(),
    waitForConnections: true,
    connectionLimit: 5,
    timezone: '+08:00',
    charset: 'utf8mb4',
  })
  // Driver timezone only handles Date values. Fixture CURDATE()/NOW() must use
  // Beijing business time too, even when the owned MySQL server defaults to UTC.
  const sessionReady = new WeakMap()
  pool.on('connection', connection => {
    const ready = connection.promise().query("SET SESSION time_zone = '+08:00'")
    sessionReady.set(connection, ready)
    void ready.catch(() => {})
  })
  const acquire = pool.getConnection.bind(pool)
  pool.getConnection = async () => {
    const conn = await acquire()
    try {
      const ready = sessionReady.get(conn.connection)
      if (!ready) throw new Error('测试数据库连接会话未初始化')
      await ready
      return conn
    } catch (error) { conn.destroy(); throw error }
  }
  // Native pool.query/execute acquire internally. The bounded wrappers route
  // both through setup, include it in the budget, and release late connections.
  // This remains a separate fixture pool; end() and app-pool ownership are unchanged.
  return boundPoolAcquisition(pool, { timeoutMs: acquireTimeoutMs })
}

async function dbQuery(pool, sql, params) {
  const [rows] = await pool.query(sql, params || [])
  return rows
}

async function login(http, username, password) {
  const response = await http.post('/api/auth/login', { json: { username, password } })
  const token = response.data?.data?.token || null
  if (token && username === 'smoke_admin' && http?._pdaBridge?.adminTokens) {
    http._pdaBridge.adminTokens.add(token)
  }
  return { response, token, user: response.data?.data?.user || null }
}

async function createPurchaseOrder(http, token, { supplier, warehouse, product, quantity }) {
  return http.post('/api/purchase', {
    token,
    json: {
      supplierId: supplier.id,
      supplierName: supplier.name,
      warehouseId: warehouse.id,
      warehouseName: warehouse.name,
      items: [{
        productId: product.id,
        productCode: product.code,
        productName: product.name,
        unit: product.unit,
        quantity: quantity || 1,
        unitPrice: 10,
      }],
    },
  })
}

async function confirmPurchaseOrder(http, token, purchaseId) {
  return http.post(`/api/purchase/${purchaseId}/confirm`, { token })
}

async function createInboundTaskFromPurchase(http, token, purchaseId) {
  return http.post('/api/inbound-tasks', {
    token,
    json: { poId: purchaseId },
  })
}

function randomRef(prefix) {
  const hex = Math.random().toString(16).slice(2, 10)
  return `${prefix || 'SMOKE'}-${hex}`
}

async function prepareSmokeMasters(pool, options = {}) {
  validateTestEnvironment()
  // 只复用本类测试创建的启用档案。共用独立库时，前序套件会停用自己的档案或保留特定授信。
  let [[warehouse]] = await pool.query(
    "SELECT id,name FROM inventory_warehouses WHERE code LIKE 'SMOKE-WH-%' AND deleted_at IS NULL AND is_active=1 ORDER BY id LIMIT 1",
  )
  if (!warehouse) {
    const [r] = await pool.query("INSERT INTO inventory_warehouses (name,code) VALUES ('Smoke仓库',?)", [randomRef('SMOKE-WH')])
    warehouse = { id: r.insertId, name: 'Smoke仓库' }
  }

  let [[location]] = await pool.query(
    "SELECT id,code FROM warehouse_locations WHERE warehouse_id=? AND code LIKE 'SMOKE-LOC-%' AND deleted_at IS NULL AND status=1 ORDER BY id LIMIT 1",
    [warehouse.id],
  )
  if (!location) {
    const code = randomRef('SMOKE-LOC')
    const [r] = await pool.query("INSERT INTO warehouse_locations (warehouse_id,code,name) VALUES (?,?,'Smoke库位')", [warehouse.id, code])
    location = { id: r.insertId, code }
  }

  let [[product]] = await pool.query(
    "SELECT id,code,name,unit FROM product_items WHERE code LIKE 'SMOKE-P001-%' AND deleted_at IS NULL AND is_active=1 ORDER BY id LIMIT 1",
  )
  if (!product) {
    const code = randomRef('SMOKE-P001')
    const [r] = await pool.query("INSERT INTO product_items (code,name,unit,sale_price_a) VALUES (?,'Smoke商品','个',10)", [code])
    product = { id: r.insertId, code, name: 'Smoke商品', unit: '个' }
  }

  // 各结算方式分开复用，不改已有供应商。名字也随测试编号区分，避免旧账款按名称匹配时歧义。
  const settlementType = options.supplierSettlementType || 2
  let [[supplier]] = await pool.query(
    "SELECT id,name FROM supply_suppliers WHERE code LIKE 'SMOKE-SUP-%' AND deleted_at IS NULL AND is_active=1 AND settlement_type=? ORDER BY id LIMIT 1",
    [settlementType],
  )
  if (!supplier) {
    const code = randomRef('SMOKE-SUP')
    const name = 'Smoke供应商-' + code.slice(-8)
    const [r] = await pool.query('INSERT INTO supply_suppliers (code,name,settlement_type) VALUES (?,?,?)', [code, name, settlementType])
    supplier = { id: r.insertId, name }
  }

  let [[customer]] = await pool.query(
    "SELECT id,name FROM sale_customers WHERE code LIKE 'SMOKE-CUS-%' AND deleted_at IS NULL AND is_active=1 AND credit_limit IS NULL ORDER BY id LIMIT 1",
  )
  if (!customer) {
    const code = randomRef('SMOKE-CUS')
    const name = 'Smoke客户-' + code.slice(-8)
    const [r] = await pool.query('INSERT INTO sale_customers (code,name) VALUES (?,?)', [code, name])
    customer = { id: r.insertId, name }
  }
  return { warehouse, location, product, supplier, customer }
}

async function prepareSmokeContext(options = {}) {
  validateTestEnvironment()
  // 1. 跑迁移（runMigrations 自行管理数据库连接）
  const { runMigrations } = require('../../backend/src/database/migrate')
  await runMigrations()

  // 2. 建测试用连接池
  const pool = createDbPool()

  const { warehouse, location, product, supplier, customer } = await prepareSmokeMasters(pool, options)

  // printers 表无 deleted_at 列；type 为 TINYINT（1=标签）。
  // 不能像其它 fixture 一样 `LIMIT 1` 瞎捞——开发库里可能已有真实注册但未绑定
  // client_id 的打印机（排序更靠前），claim-client 需要 clientId，捞错行会导致测试永远失败。
  // 用固定 code 做幂等 upsert，保证拿到的一定是这台专属 smoke 打印机。
  await pool.query(
    `INSERT INTO printers (code, name, client_id, type, status)
       VALUES ('SMOKE-PRN', 'Smoke打印机', 'smoke-client-01', 1, 1)
     ON DUPLICATE KEY UPDATE client_id = VALUES(client_id), status = 1`,
  )
  const [[printer]] = await pool.query("SELECT id, code, name, client_id FROM printers WHERE code = 'SMOKE-PRN'")
  // 测试用例以 camelCase 读取 clientId（DB 列为 client_id）
  printer.clientId = printer.client_id
  const printClient = await require('./printClientIdentity').provisionTestPrintClient(pool, { clientId: printer.clientId, warehouseId: warehouse.id })
  printer.clientCredential = printClient.credential
  printer.clientIdentity = printClient.identity
  printer.clientHeaders = printClient.headers
  await pool.query('UPDATE printers SET warehouse_id=? WHERE id=?', [warehouse.id, printer.id])
  // SMOKE-PRN 是所有并发 smoke 会话共用的固定打印机（见上方注释：用固定 code 幂等
  // upsert 换确定性）。claim-client 是按 (priority DESC, id ASC) 的 FIFO 队列，如果之前
  // 某次运行（本会话崩溃、其它并发 worktree 会话的 mainline 测试等）留下了没被认领的
  // 「待打印」(status=0) 残留任务，会一直堆在队首，把本次新建的任务挤到 limit 之外，
  // 导致 claim-client 返回的列表里找不到自己刚建的任务。这里只清同一台 SMOKE-PRN
  // 专属测试打印机下"待打印"状态的任务——不会碰到任何真实打印机，也不会打断正在
  // 打印(status=1)或已完成(2/3)的任务。
  await pool.query('DELETE FROM print_jobs WHERE printer_id = ? AND status = 0', [printer.id])

  // 4. 确保测试角色和用户
  const bcrypt = require(path.resolve(__dirname, '../../backend/node_modules/bcryptjs'))
  const ADMIN_PW = bcrypt.hashSync('SmokeAdmin123!', 10)
  const LIMITED_PW = bcrypt.hashSync('SmokeLimited123!', 10)

  // smoke_admin 直接挂内置管理员角色（role_id=1）。permissionMiddleware 对 role 1 放行，
  // 无需依赖任何权限点字典表（系统采用 sys_role_permissions.permission 字符串，无 sys_permissions 表）。
  // role 1 由 066_seed_sys_roles.sql 植入。
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
       VALUES ('smoke_admin', ?, 'Smoke管理员', 1, '管理员', 1)
       ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=1, role_name='管理员', is_active=1, deleted_at=NULL`,
    [ADMIN_PW],
  )

  // smoke_limited 用独立受限角色，仅授予「入库单查看 + 仪表盘查看」两个权限点（直接写字符串到 sys_role_permissions.permission）。
  let [limitedRoles] = await pool.query("SELECT id FROM sys_roles WHERE code='smoke_limited' LIMIT 1")
  let limitedRoleId
  if (!limitedRoles.length) {
    const [r] = await pool.query("INSERT INTO sys_roles (name, code, remark, is_system) VALUES ('Smoke受限', 'smoke_limited', 'smoke test limited role', 0)")
    limitedRoleId = r.insertId
  } else {
    limitedRoleId = limitedRoles[0].id
  }
  for (const code of [PERMISSIONS.INBOUND_ORDER_VIEW, PERMISSIONS.DASHBOARD_VIEW]) {
    await pool.query(
      'INSERT IGNORE INTO sys_role_permissions (role_id, permission) VALUES (?, ?)',
      [limitedRoleId, code],
    )
  }
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
       VALUES ('smoke_limited', ?, 'Smoke受限', ?, 'Smoke受限', 1)
       ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=VALUES(role_id), role_name='Smoke受限', is_active=1, deleted_at=NULL`,
    [LIMITED_PW, limitedRoleId],
  )

  const [[adminUser]] = await pool.query("SELECT id FROM sys_users WHERE username='smoke_admin' LIMIT 1")
  const adminUserId = adminUser?.id || 1

  // 4a. 预置真实库房作业员账号 smoke_warehouse（挂 preset_warehouse_operator 角色，满足 2B 库房现场作业资格）
  const WAREHOUSE_PW = bcrypt.hashSync('SmokeWarehouse123!', 10)
  const [[whRole]] = await pool.query(
    "SELECT id, name FROM sys_roles WHERE code IN ('preset_warehouse_operator', 'warehouse_manager', 'warehouse') ORDER BY FIELD(code, 'preset_warehouse_operator', 'warehouse_manager', 'warehouse') LIMIT 1",
  )
  let warehouseRoleId = whRole?.id
  let warehouseRoleName = whRole?.name || '仓库作业员'
  if (!warehouseRoleId) {
    const [r] = await pool.query("INSERT INTO sys_roles (name, code, remark, is_system) VALUES ('仓库作业员', 'preset_warehouse_operator', 'smoke warehouse operator', 1)")
    warehouseRoleId = r.insertId
  }
  // 拣货、分拣账号不授予复核与打包权限。
  const workerPermissions = [
    PERMISSIONS.PDA_WAREHOUSE_EXECUTE,
    PERMISSIONS.INBOUND_ORDER_VIEW,
    PERMISSIONS.INBOUND_RECEIVE_EXECUTE,
    PERMISSIONS.INBOUND_PUTAWAY_EXECUTE,
    PERMISSIONS.INBOUND_ORDER_VOID_EXECUTE,
    PERMISSIONS.INBOUND_PRINT_REPRINT,
    PERMISSIONS.WAREHOUSE_TASK_VIEW,
    PERMISSIONS.WAREHOUSE_TASK_PICK,
    PERMISSIONS.WAREHOUSE_TASK_SORT,
    PERMISSIONS.WAREHOUSE_TASK_SHIP,
    PERMISSIONS.WAREHOUSE_TASK_ADJUST,
    PERMISSIONS.WAREHOUSE_TASK_ADJUST_VIEW,
    PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN,
    PERMISSIONS.WAREHOUSE_TASK_CANCEL_RETURN_VIEW,
    PERMISSIONS.SORTING_BIN_VIEW,
    PERMISSIONS.SCAN_LOG_CREATE,
    PERMISSIONS.SCAN_LOG_VIEW,
    PERMISSIONS.INVENTORY_VIEW,
    PERMISSIONS.INVENTORY_CONTAINER_MOVE,
    PERMISSIONS.INVENTORY_CONTAINER_SPLIT,
    PERMISSIONS.INVENTORY_DISPOSAL_VIEW,
    PERMISSIONS.INVENTORY_DISPOSAL_EXECUTE,
    PERMISSIONS.STOCK_OUTBOUND_EXECUTE,
    PERMISSIONS.STOCKCHECK_VIEW,
    PERMISSIONS.STOCKCHECK_UPDATE,
    PERMISSIONS.STOCKCHECK_SUBMIT,
    PERMISSIONS.STOCK_INIT_EXECUTE,
    PERMISSIONS.TRANSFER_ORDER_VIEW,
    PERMISSIONS.TRANSFER_ORDER_EXECUTE,
    PERMISSIONS.RETURN_ORDER_VIEW,
    PERMISSIONS.RETURN_ORDER_EXECUTE,
    PERMISSIONS.PRINT_JOB_VIEW,
    PERMISSIONS.PRINT_JOB_CREATE,
    PERMISSIONS.PRINT_JOB_REPRINT,
    PERMISSIONS.PRODUCT_VIEW,
    PERMISSIONS.WAREHOUSE_VIEW,
    PERMISSIONS.LOCATION_VIEW,
    PERMISSIONS.RACK_VIEW,
  ]
  await pool.query('INSERT IGNORE INTO sys_role_permissions (role_id, permission) VALUES ?',
    [workerPermissions.map(code => [warehouseRoleId, code])])
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
       VALUES ('smoke_warehouse', ?, 'Smoke仓员', ?, ?, 1)
       ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=VALUES(role_id), role_name=VALUES(role_name), is_active=1, deleted_at=NULL`,
    [WAREHOUSE_PW, warehouseRoleId, warehouseRoleName],
  )
  const [[warehouseUser]] = await pool.query("SELECT id, username, real_name, role_id FROM sys_users WHERE username='smoke_warehouse' LIMIT 1")
  const warehouseUserId = Number(warehouseUser.id)
  // 确保 smoke_warehouse 不受残留仓库范围限制（覆盖测试仓）
  await pool.query('DELETE FROM user_warehouse_scope WHERE user_id = ?', [warehouseUserId])

  // 4b. PDA 设备 + 会话。物理执行接口强制 PDA 设备会话 + 库房现场作业资格（2B，禁超管旁路）。
  // 默认 pdaSessionToken 绑定到真实库房作业员 smoke_warehouse；同时保留 adminPdaSessionToken 供负向 403 验证。
  const PDA_DEVICE_CODE = 'SMOKE-PDA-01'
  const PDA_DEVICE_SECRET = 'smoke-pda-secret'
  await pool.query(
    `INSERT INTO pda_devices (device_code, device_name, warehouse_id, status, secret_hash)
       VALUES (?, 'Smoke PDA', ?, 'active', ?)
     ON DUPLICATE KEY UPDATE status='active', secret_hash=VALUES(secret_hash), warehouse_id=VALUES(warehouse_id)`,
    [PDA_DEVICE_CODE, warehouse.id, bcrypt.hashSync(PDA_DEVICE_SECRET, 10)],
  )
  const { createSession } = require('../../backend/src/modules/pda/pda.sessions.service')
  const pdaSession = await createSession({
    deviceCode: PDA_DEVICE_CODE,
    deviceSecret: PDA_DEVICE_SECRET,
    userId: warehouseUserId,
  })
  const pdaSessionToken = pdaSession.sessionToken
  const adminPdaSession = await createSession({
    deviceCode: PDA_DEVICE_CODE,
    deviceSecret: PDA_DEVICE_SECRET,
    userId: adminUserId,
  })
  const adminPdaSessionToken = adminPdaSession.sessionToken

  const [[reviewerRole]] = await pool.query("SELECT id, name FROM sys_roles WHERE code = 'preset_warehouse_reviewer'")
  if (!reviewerRole) throw new Error('测试库缺少复核员岗位，请核对迁移 342')
  const reviewerPassword = require('node:crypto').randomBytes(18).toString('hex')
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
     VALUES ('smoke_reviewer', ?, 'Smoke复核员', ?, ?, 1)
     ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=VALUES(role_id), role_name=VALUES(role_name), is_active=1, deleted_at=NULL`,
    [bcrypt.hashSync(reviewerPassword, 8), reviewerRole.id, reviewerRole.name],
  )
  const [[reviewer]] = await pool.query("SELECT id FROM sys_users WHERE username='smoke_reviewer'")
  await pool.query('DELETE FROM user_warehouse_scope WHERE user_id = ?', [reviewer.id])
  const reviewerSession = await createSession({
    deviceCode: PDA_DEVICE_CODE, deviceSecret: PDA_DEVICE_SECRET, userId: reviewer.id,
  })

  // 5. 启动 Express 服务
  // 端口交给 OS 分配（listen(0)）并显式绑定回环 IPv4，不要自己挑端口范围：
  // 原实现是 `3100 + Math.floor(Math.random() * 1000)`，而该范围**包含 3306**——
  // CI 的 MySQL 就监听 3306，随机命中时直接 `EADDRINUSE: address already in use :::3306`
  // （2026-09-18 实测，概率约 1/1000，表现为「偶发」失败，且失败步骤每次都不同）。
  // 不指定 host 还会让服务可能只绑到 IPv6 `::`，而 baseUrl 固定走 127.0.0.1，
  // 非 dual-stack 环境下表现为 `TypeError: fetch failed`（同日另一次失败即此形态）。
  // 其余 smoke 套件一直是 `app.listen(0, '127.0.0.1')`，这里与它们对齐。
  // 另外补 error 监听：端口异常要明确失败，不能让 Promise 永久挂起到超时。
  const requestedPort = Number(process.env.TEST_API_PORT || 0)
  const app = require('../../backend/src/app')
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(requestedPort > 0 ? requestedPort : 0, '127.0.0.1', () => resolve(s))
    s.once('error', reject)
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const pdaBridge = {
    adminTokens: new Set(),
    warehousePdaSessionToken: pdaSessionToken,
    warehouseToken: null,
  }
  const http = createHttpClient(baseUrl, { timeoutMs: options.requestTimeoutMs, pdaBridge })
  const whLogin = await login(http, 'smoke_warehouse', 'SmokeWarehouse123!')
  const warehouseToken = whLogin.token
  pdaBridge.warehouseToken = warehouseToken
  const reviewLogin = await login(http, 'smoke_reviewer', reviewerPassword)
  pdaBridge.reviewerToken = reviewLogin.token
  pdaBridge.reviewerSession = reviewerSession.sessionToken
  const reviewerPdaHeaders = (extra = {}) => ({ 'X-Client': 'pda', 'X-PDA-Session': reviewerSession.sessionToken, ...extra })

  // 6. 返回上下文
  // closeAllConnections 必须在 close 之前：Node 18+ 的 fetch（undici）默认 keep-alive，
  // 连接会空闲地留着，server.close() 会一直等它们断开。
  //
  // close() 只管本函数自建的 pool。app/service 共用的 backend/src/config/db 全局单例 pool
  // **不在这里关**——它同样是 mysql2 连接、socket 不 unref，不关进程会吊着不退，
  // 但收尾由需要它的套件在自己的 finally 里显式写：
  //     await require('../backend/src/config/db').pool.end()
  // 这是既有套件的惯例（多数套件已经这么写了）。放进共享 helper 会让只关自建池的旧套件
  // 变成关两次、把断言全绿拖成退出码 1；改写 pool.end 成 no-op 更糟——那会污染导出的
  // 单例对象，并让后续真正该失败的生命周期错误静默通过。
  const close = async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await pool.end()
  }

  // PDA 物理作业请求头（绑定真实库房作业员 smoke_warehouse）
  const pdaHeaders = (extra = {}) => ({ 'X-Client': 'pda', 'X-PDA-Session': pdaSessionToken, ...extra })
  // 管理员 PDA 会话头（专用于负向验证超管不可旁路 PDA 实物作业）
  const adminPdaHeaders = (extra = {}) => ({ 'X-Client': 'pda', 'X-PDA-Session': adminPdaSessionToken, ...extra })

  return {
    pool, http, baseUrl, warehouse, location, product, supplier, customer, printer,
    pdaSessionToken, pdaHeaders,
    adminPdaSessionToken, adminPdaHeaders,
    reviewerToken: reviewLogin.token, reviewerUser: reviewLogin.user, reviewerPdaHeaders,
    warehouseToken, warehouseUser: { id: warehouseUserId, username: 'smoke_warehouse', roleId: warehouseRoleId },
    close,
  }
}

const SMOKE_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
])

async function uploadSmokeShipPhoto(http, taskId, { token, headers = {} } = {}) {
  const formData = new FormData()
  formData.append('file', new Blob([SMOKE_JPEG_BUFFER], { type: 'image/jpeg' }), 'smoke-ship.jpg')
  return http.post(`/api/warehouse-tasks/${taskId}/ship-photos`, { token, headers, formData })
}

async function verifySmokeTaskPackages(http, pool, taskId, { token, headers = {} } = {}) {
  const [pkgs] = await pool.query(
    'SELECT id FROM packages WHERE warehouse_task_id = ? AND status = 2 AND ship_verified_at IS NULL ORDER BY id ASC',
    [taskId],
  )
  const results = []
  for (const pkg of pkgs) {
    results.push(await http.post(`/api/packages/${pkg.id}/verify-ship`, { token, headers, json: {} }))
  }
  return results
}

async function confirmSmokeSplitBarcodes(http, barcodes, { token, headers = {} } = {}) {
  const results = []
  for (const barcode of (barcodes || []).filter(Boolean)) {
    results.push(await http.post('/api/inventory/containers/confirm-barcode', { token, headers, json: { barcode } }))
  }
  return results
}

async function releaseSmokePrintJobs(http, jobIds, { token, headers = {} } = {}) {
  const ids = (jobIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0)
  if (!ids.length) return { ok: true, status: 200, data: { data: { releasedCount: 0 } } }
  return http.post('/api/print-jobs/release', { token, headers, json: { jobIds: ids } })
}

async function releaseSmokeTaskPickLabels(http, pool, taskId, { token, headers = {} } = {}) {
  const [rows] = await pool.query(
    `SELECT DISTINCT j.id
       FROM print_jobs j
       INNER JOIN scan_logs sl
         ON sl.container_id = j.ref_id
        AND sl.task_id = ?
        AND COALESCE(sl.scan_purpose, 1) = 1
        AND sl.source_container_id IS NOT NULL
      WHERE j.ref_type = 'inventory_container'
        AND j.status = 4
      ORDER BY j.id ASC`,
    [taskId],
  )
  return releaseSmokePrintJobs(http, rows.map(r => Number(r.id)), { token, headers })
}

module.exports = {
  createLogger,
  prepareSmokeContext,
  prepareSmokeMasters,
  dbQuery,
  login,
  createPurchaseOrder,
  confirmPurchaseOrder,
  createInboundTaskFromPurchase,
  randomRef,
  PERMISSIONS,
  SMOKE_JPEG_BUFFER,
  uploadSmokeShipPhoto,
  verifySmokeTaskPackages,
  confirmSmokeSplitBarcodes,
  releaseSmokePrintJobs,
  releaseSmokeTaskPickLabels,
}
