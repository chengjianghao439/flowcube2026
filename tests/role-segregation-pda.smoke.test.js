/**
 * ERP 与 PDA 库房岗位职责隔离（1A + 2B + 期初审批 + 强制绑仓）真实数据库联调冒烟测试
 *
 * 覆盖核心红线：
 * 1. 2B 库房现场作业资格（pda.warehouse.execute）：
 *    - 超级管理员（role_id=1）拥有 ERP 与 PDA 最大权限（携带有效绑仓 PDA 会话可通过执行资格校验，但未带 PDA 端头仍受 pdaOnly 约束）
 *    - 销售员/销售主管/采购主管/库存专员均无法执行 PDA 实物写接口；销售员已回收 return.order.execute
 *    - 撤销库房作业员的 pda.warehouse.execute 后，下一次请求立即生效被 403 拒绝（实时读库，无缓存旁路）
 * 2. PDA 会话强制选仓：
 *    - 未指定设备作业模式的登记必须拒绝（400）
 *    - 历史未绑仓设备会话在 pdaSessionRequired 处强制 403 PDA_DEVICE_WAREHOUSE_REQUIRED
 * 3. 1A 销售改单职责边界：
 *    - 旧 PDA /approve、/reject 废止返回 410 ADJUSTMENT_PDA_DECISION_MOVED
 *    - PDA 仅回报可否截停（report-intercept → status 5/6），全程不动 sale_orders
 *    - 不可截停（status=6）时 ERP 无法强行 confirm（409），只能 cancel 恢复原任务
 *    - 可截停（status=5）时由 ERP 拍板 confirm（5→2）使改单生效
 * 4. 期初核实箱级防漏扫 + ERP 差异审批：
 *    - 展示在库逐箱清单 bookContainers；漏扫在库箱拒绝 400 STOCK_INIT_UNSCANNED_BOXES_REMAINING
 *    - 显式登记缺失箱与原因后提交 ERP 审批（2→5）；PDA 跳过 ERP 审批直接 complete 拒 409 STOCK_INIT_APPROVAL_REQUIRED
 *    - PDA 无法自审 ERP approve（403）；ERP 确认（5→6）不动库存；PDA 落账（6→3）后缺失箱清零、实存箱保留
 * 5. 盘点审批与执行拆分：
 *    - 库存专员（stockcheck.approve）负责 PDA 确认盘点，无法执行 PDA 落账（403）
 *    - 仓库作业员（stockcheck.submit + pda.warehouse.execute）负责 PDA 扫码与落账，无盘点确认权限（403）
 *
 * 运行：
 *   NODE_ENV=test DB_NAME=flowcube_<tmp>_test APP_UPDATE_DOWNLOADS_DIR=/tmp/flowcube-test-dl \
 *     node tests/role-segregation-pda.smoke.test.js
 */
'use strict'

const assert = require('node:assert/strict')
const { reviewBody } = require('./helpers/stockInitReview')
const path = require('node:path')
const bcrypt = require(path.resolve(__dirname, '../backend/node_modules/bcryptjs'))
const {
  prepareSmokeContext,
  login,
  createPurchaseOrder,
  confirmPurchaseOrder,
  createInboundTaskFromPurchase,
  randomRef,
} = require('./helpers/smokeTestKit')

function createStepLogger() {
  let passed = 0
  return {
    step(title) {
      console.log(`\n[STEP] ${title}`)
    },
    pass(msg) {
      passed++
      console.log(`  [PASS] ${msg}`)
    },
    summary() {
      console.log(`\n════════════════════════════════════════════════════════════`)
      console.log(`  role-segregation-pda smoke: ${passed} passed, 0 failed`)
      console.log(`════════════════════════════════════════════════════════════`)
    },
  }
}

async function createTestProduct(pool, prefix) {
  const code = `${prefix}-${Date.now().toString().slice(-6)}-${Math.random().toString(16).slice(2, 6).toUpperCase()}`
  const name = `岗位隔离测品-${code}`
  const [r] = await pool.query(
    "INSERT INTO product_items (code, name, unit, sale_price_a, cost_price) VALUES (?, ?, '个', 20, 10)",
    [code, name],
  )
  return { id: Number(r.insertId), code, name, unit: '个' }
}

async function createPresetAccount(pool, http, { username, realName, roleCode, password = 'RoleSeg123!' }) {
  const [[role]] = await pool.query('SELECT id, name FROM sys_roles WHERE code = ? LIMIT 1', [roleCode])
  assert.ok(role?.id, `缺少预置角色 ${roleCode}`)
  const hash = bcrypt.hashSync(password, 8)
  await pool.query(
    `INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active)
       VALUES (?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE password=VALUES(password), role_id=VALUES(role_id), role_name=VALUES(role_name), is_active=1, deleted_at=NULL`,
    [username, hash, realName, Number(role.id), role.name],
  )
  const [[user]] = await pool.query('SELECT id, username, role_id FROM sys_users WHERE username = ? LIMIT 1', [username])
  await pool.query('DELETE FROM user_warehouse_scope WHERE user_id = ?', [user.id])
  const { token } = await login(http, username, password)
  assert.ok(token, `账号 ${username} 登录失败`)
  return { id: Number(user.id), username, roleId: Number(role.id), token }
}

async function bindPdaForUser(pool, { deviceCode, deviceSecret, warehouseId, userId }) {
  await pool.query(
    `INSERT INTO pda_devices (device_code, device_name, warehouse_id, status, secret_hash)
       VALUES (?, ?, ?, 'active', ?)
     ON DUPLICATE KEY UPDATE status='active', warehouse_id=VALUES(warehouse_id), secret_hash=VALUES(secret_hash)`,
    [deviceCode, `隔离测试机-${deviceCode}`, warehouseId, bcrypt.hashSync(deviceSecret, 8)],
  )
  const { createSession } = require('../backend/src/modules/pda/pda.sessions.service')
  const sess = await createSession({ deviceCode, deviceSecret, userId })
  return {
    sessionToken: sess.sessionToken,
    headers: (extra = {}) => ({ 'X-Client': 'pda', 'X-PDA-Session': sess.sessionToken, ...extra }),
  }
}

async function seedStockViaSegregatedInbound(ctx, { purchaseToken, warehouseToken, warehousePdaHeaders, product, qtyList }) {
  const { http, warehouse, location, supplier } = ctx
  const totalQty = qtyList.reduce((s, n) => s + n, 0)
  const poRes = await createPurchaseOrder(http, purchaseToken, { supplier, warehouse, product, quantity: totalQty })
  assert.ok(poRes.ok, `采购建单失败: ${JSON.stringify(poRes.data)}`)
  const poId = Number(poRes.data.data.id)
  const cfRes = await confirmPurchaseOrder(http, purchaseToken, poId)
  assert.ok(cfRes.ok, `采购确认失败: ${JSON.stringify(cfRes.data)}`)
  const taskRes = await createInboundTaskFromPurchase(http, purchaseToken, poId)
  assert.ok(taskRes.ok, `创建收货单失败: ${JSON.stringify(taskRes.data)}`)
  const taskId = Number(taskRes.data.data.taskId)
  const subRes = await http.post(`/api/inbound-tasks/${taskId}/submit`, { token: purchaseToken })
  assert.ok(subRes.ok, `提交收货单失败: ${JSON.stringify(subRes.data)}`)

  const recvRes = await http.post(`/api/inbound-tasks/${taskId}/receive`, {
    token: warehouseToken,
    headers: warehousePdaHeaders({ 'X-Request-Key': randomRef('seg-recv') }),
    json: { productId: product.id, packages: qtyList.map(q => ({ qty: q })) },
  })
  assert.ok(recvRes.ok, `仓员 PDA 收货失败: ${JSON.stringify(recvRes.data)}`)
  const containers = []
  for (const c of recvRes.data.data.containers || []) {
    const cid = Number(c.containerId ?? c.id)
    const [[row]] = await ctx.pool.query('SELECT barcode FROM inventory_containers WHERE id = ?', [cid])
    containers.push({ ...c, id: cid, barcode: row.barcode })
  }
  assert.equal(containers.length, qtyList.length)
  for (const c of containers) {
    const putRes = await http.post(`/api/inbound-tasks/${taskId}/putaway`, {
      token: warehouseToken,
      headers: warehousePdaHeaders({ 'X-Request-Key': randomRef('seg-put') }),
      json: { containerId: c.id, locationId: Number(location.id) },
    })
    assert.ok(putRes.ok, `仓员 PDA 上架失败: ${JSON.stringify(putRes.data)}`)
  }
  return { taskId, containers }
}

async function run() {
  const log = createStepLogger()
  const ctx = await prepareSmokeContext({ requestTimeoutMs: 25000 })
  const { pool, http, warehouse, location, customer } = ctx
  let warehouseOpRoleId = null
  let revokedPdaQual = false

  try {
    // ── §0 初始化多角色账号与设备会话 ──
    log.step('§0 登录真实预置多角色账号并分别建立 PDA 会话')
    const { token: adminToken } = await login(http, 'smoke_admin', 'SmokeAdmin123!')
    assert.ok(adminToken, '管理员登录失败')
    const [[adminRow]] = await pool.query("SELECT id FROM sys_users WHERE username = 'smoke_admin' LIMIT 1")
    const adminId = Number(adminRow.id)
    await require('./helpers/rolePermissionReview')({ pool, http, adminToken, randomRef })
    log.pass('并发编辑角色权限只接受同一原始状态下的一份变更，岗位权限与历史项不混写')

    const purchaseMgr = await createPresetAccount(pool, http, { username: 'seg_purchase_mgr', realName: '采购主管', roleCode: 'preset_purchase_manager' })
    const salesUser = await createPresetAccount(pool, http, { username: 'seg_sales', realName: '销售员', roleCode: 'sales' })
    const salesMgr = await createPresetAccount(pool, http, { username: 'seg_sales_mgr', realName: '销售主管', roleCode: 'preset_sales_manager' })
    const stockCtrl = await createPresetAccount(pool, http, { username: 'seg_stock_ctrl', realName: '库存专员', roleCode: 'preset_stock_controller' })
    const warehouseOp = await createPresetAccount(pool, http, { username: 'seg_warehouse_op', realName: '仓库作业员', roleCode: 'preset_warehouse_operator' })
    warehouseOpRoleId = warehouseOp.roleId

    const adminPda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-ADM', deviceSecret: 'seg-adm-sec', warehouseId: warehouse.id, userId: adminId })
    const purchasePda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-PUR', deviceSecret: 'seg-pur-sec', warehouseId: warehouse.id, userId: purchaseMgr.id })
    const salesPda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-SAL', deviceSecret: 'seg-sal-sec', warehouseId: warehouse.id, userId: salesUser.id })
    const salesMgrPda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-SMG', deviceSecret: 'seg-smg-sec', warehouseId: warehouse.id, userId: salesMgr.id })
    const stockCtrlPda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-STK', deviceSecret: 'seg-stk-sec', warehouseId: warehouse.id, userId: stockCtrl.id })
    const warehousePda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-WH', deviceSecret: 'seg-wh-sec', warehouseId: warehouse.id, userId: warehouseOp.id })
    log.pass('6 个真实角色登录与 PDA 会话就绪')

    log.step('复核与装箱专岗和拣货互斥，查看同仓进度不受影响')
    {
      const picker = { token: warehouseOp.token, headers: warehousePda.headers() }
      const admin = { token: adminToken, headers: adminPda.headers() }
      // 空载荷只探测鉴权顺序，不改变任务或箱子。执行岗位必须能进入参数校验。
      const checkScan = await http.post('/api/scan-logs/check', { ...picker, json: {} })
      assert.equal(checkScan.status, 403, '拣货员持有 scan.log.create 也不能复核')
      const reviewer = { token: ctx.reviewerToken, headers: ctx.reviewerPdaHeaders() }
      const me = await http.get('/api/auth/me', reviewer)
      assert.equal(me.data.data.roleCode, 'preset_warehouse_reviewer')
      assert.equal(me.data.data.roleName, '复核员')
      assert.equal(me.data.data.permissions.includes('warehouse.task.pick'), false)
      assert.equal((await http.get('/api/warehouse-tasks/my', reviewer)).status, 200)
      for (const [method, url] of [
        ['post', '/api/scan-logs/check'], ['put', '/api/warehouse-tasks/987654321/check-done'],
        ['post', '/api/packages'], ['post', '/api/packages/987654321/add-item'],
        ['post', '/api/packages/987654321/remove-item'], ['post', '/api/packages/987654321/void'],
        ['put', '/api/packages/987654321/finish'], ['put', '/api/warehouse-tasks/987654321/pack-done'],
      ]) {
        assert.equal((await http[method](url, { ...picker, json: {} })).status, 403, url)
      }
      for (const [method, url] of [
        ['post', '/api/scan-logs'], ['put', '/api/warehouse-tasks/987654321/start-picking'],
        ['post', '/api/warehouse-tasks/987654321/shortage-report'], ['put', '/api/warehouse-tasks/987654321/ready'],
      ]) {
        assert.equal((await http[method](url, { ...reviewer, json: {} })).status, 403, url)
      }
      for (const [account, url] of [
        [reviewer, '/api/scan-logs/check'], [reviewer, '/api/packages'], [picker, '/api/scan-logs'],
        [admin, '/api/scan-logs'], [admin, '/api/scan-logs/check'], [admin, '/api/packages'],
      ]) {
        assert.equal((await http.post(url, { ...account, json: {} })).status, 400, url)
      }
      assert.equal(ctx.reviewerUser.roleCode, 'preset_warehouse_reviewer')
      const reviewerId = Number(ctx.reviewerUser.roleId)
      const conflicts = [
        [warehouseOp.roleId, 'warehouse.task.check'], [warehouseOp.roleId, 'warehouse.task.pack'],
        [reviewerId, 'warehouse.task.pick'], [reviewerId, 'picking.wave.manage'],
      ]
      for (const [roleId, permission] of conflicts) {
        const result = await http.put(`/api/roles/${roleId}/permissions`, {
          token: adminToken, json: { permissions: [permission] },
        })
        assert.equal(result.status, 400, permission)
        assert.equal(result.data.code, 'WAREHOUSE_DUTY_CONFLICT')
      }
      const copy = await http.post(`/api/roles/${reviewerId}/duplicate`, {
        token: adminToken, json: { code: 'seg_reviewer_copy', name: '岗位复制测试' },
      })
      assert.equal(copy.data.code, 'WAREHOUSE_REVIEWER_NOT_COPYABLE')
      // 模拟旧授权残留。非 IGNORE 插入确保没有覆盖原有授权，清理仅移除临时记录。
      await pool.query('INSERT INTO sys_role_permissions (role_id, permission) VALUES ?', [conflicts])
      try {
        for (const [actor, url] of [[picker, '/api/scan-logs/check'], [picker, '/api/packages'], [reviewer, '/api/scan-logs']]) {
          assert.equal((await http.post(url, { ...actor, json: {} })).status, 403, url)
        }
        for (const [actor, forbidden, allowed] of [
          [picker, 'warehouse.task.check', 'warehouse.task.pick'],
          [reviewer, 'warehouse.task.pick', 'warehouse.task.check'],
        ]) {
          const { permissions } = (await http.get('/api/auth/me', actor)).data.data
          assert.ok(!permissions.includes(forbidden) && permissions.includes(allowed))
        }
      } finally {
        await pool.query('DELETE FROM sys_role_permissions WHERE (role_id, permission) IN (?)', [conflicts])
      }
      log.pass('复核与装箱只允许复核员和管理员，复核员不能进行拣货')
    }

    // ── §1 2B：系统管理员最大权限、非库房岗位 PDA 实物拦截 + 强制会话选仓 ──
    log.step('§1 验证 2B 系统管理员最大权限、非库房岗位 PDA 实物拦截及会话强制选仓')
    {
      // 1.1 销售员已回收 return.order.execute
      const [salesRetExec] = await pool.query(
        `SELECT rp.permission FROM sys_role_permissions rp JOIN sys_roles r ON r.id = rp.role_id
         WHERE r.code = 'sales' AND rp.permission = 'return.order.execute'`,
      )
      assert.equal(salesRetExec.length, 0, '迁移 338 后销售员不得持有 return.order.execute')

      // 1.2 漏传仓库字段不能默认创建共用设备
      const missingWhDevice = await http.post('/api/pda-devices', {
        token: adminToken,
        json: { deviceName: '未指定仓库模式' },
      })
      assert.equal(missingWhDevice.status, 400, `漏传 warehouseId 应 400，实得 ${missingWhDevice.status}`)

      // 1.3 历史未绑仓设备会话在 pdaSessionRequired 被 403 PDA_DEVICE_WAREHOUSE_REQUIRED 拦截
      const unboundCode = `SEG-UNBND-${Date.now().toString().slice(-5)}`
      const unboundPda = await bindPdaForUser(pool, { deviceCode: unboundCode, deviceSecret: 'unbound-sec', warehouseId: warehouse.id, userId: warehouseOp.id })
      const [[unboundDev]] = await pool.query('SELECT id FROM pda_devices WHERE device_code = ?', [unboundCode])
      await pool.query('UPDATE pda_devices SET warehouse_id = NULL WHERE id = ?', [unboundDev.id])
      await pool.query('UPDATE pda_device_sessions SET warehouse_id = NULL WHERE device_id = ?', [unboundDev.id])
      const unboundRes = await http.post('/api/inbound-tasks/999999/receive', {
        token: warehouseOp.token,
        headers: unboundPda.headers(),
        json: { productId: 1, packages: [{ qty: 1 }] },
      })
      assert.equal(unboundRes.status, 403)
      assert.equal(unboundRes.data?.code, 'PDA_DEVICE_WAREHOUSE_REQUIRED', `未绑仓设备应返回 PDA_DEVICE_WAREHOUSE_REQUIRED，实得 ${JSON.stringify(unboundRes.data)}`)

      // 1.4 超级管理员（role_id=1）拥有 ERP 与 PDA 最大权限：携带有效绑仓 PDA 会话可通过执行资格校验（到达下游业务层，不再 403 WAREHOUSE_OPERATOR_REQUIRED），
      // 但若未携带 PDA 客户端标识仍被 pdaOnly 拦截（ERP 仍不得直改实物库存）
      const adminProbes = [
        ['POST', '/api/inbound-tasks/999999/receive', { productId: 1, packages: [{ qty: 1 }] }],
        ['POST', '/api/inbound-tasks/999999/putaway', { containerId: 1, locationId: location.id }],
        ['POST', '/api/inbound-tasks/999999/void-receipt', {}],
        ['POST', '/api/stock-outbound-orders/999999/execute', { scans: [{ itemId: 1, containerId: 1, qty: 1 }] }],
        ['POST', '/api/disposals/999999/dispose', { scans: [{ itemId: 1, containerId: 1, qty: 1 }] }],
        ['POST', '/api/stockcheck/999999/submit', {}],
        ['POST', '/api/import/stock-batches/999999/complete', {}],
        ['PUT', '/api/inventory/containers/999999/location', { locationId: location.id }],
        ['POST', '/api/inventory/containers/999999/split', { qty: 1 }],
        ['POST', '/api/warehouse-tasks/adjustment-requests/999999/report-intercept', { interceptable: true }],
      ]
      for (const [method, url, json] of adminProbes) {
        const res = await http[method.toLowerCase()](url, {
          token: adminToken,
          headers: adminPda.headers(),
          json,
        })
        assert.notEqual(res.data?.code, 'WAREHOUSE_OPERATOR_REQUIRED', `超管带有效 PDA 会话调用 ${method} ${url} 不得再报 WAREHOUSE_OPERATOR_REQUIRED`)
        assert.notEqual(res.data?.code, 'PERMISSION_DENIED', `超管带有效 PDA 会话调用 ${method} ${url} 不得报 PERMISSION_DENIED`)
      }
      const adminFromErp = await http.post('/api/stockcheck/999999/submit', {
        token: adminToken,
        json: {},
      })
      assert.equal(adminFromErp.status, 403, '即使超管从 ERP 侧直接调 PDA 写接口，仍须被 pdaOnly 拦截')

      // 1.5 采购主管/销售员/销售主管/库存专员在 PDA 写接口均被 403 WAREHOUSE_OPERATOR_REQUIRED 拦死
      const nonOpProbes = [
        ['采购主管→收货', purchaseMgr.token, purchasePda, 'POST', '/api/inbound-tasks/999999/receive', { productId: 1, packages: [{ qty: 1 }] }],
        ['销售员→退货收货', salesUser.token, salesPda, 'POST', '/api/return-tasks/999999/receive', { productId: 1, qty: 1 }],
        ['销售主管→出库', salesMgr.token, salesMgrPda, 'PUT', '/api/warehouse-tasks/999999/ship', {}],
        ['库存专员→盘点落账', stockCtrl.token, stockCtrlPda, 'POST', '/api/stockcheck/999999/submit', {}],
      ]
      for (const [label, tok, pda, method, url, json] of nonOpProbes) {
        const res = await http[method.toLowerCase()](url, { token: tok, headers: pda.headers(), json })
        assert.equal(res.status, 403, `${label} 必须 403，实得 ${res.status}`)
        assert.equal(res.data?.code, 'WAREHOUSE_OPERATOR_REQUIRED', `${label} 必须返回 WAREHOUSE_OPERATOR_REQUIRED，实得 ${JSON.stringify(res.data)}`)
      }
    }
    log.pass('§1 系统管理员最大权限、非库房岗位 PDA 实物拦截与会话强制选仓全部通过')

    // ── §2 1A 销售改单闭环：PDA 仅回报可否截停、ERP 拍板生效/终止 ──
    log.step('§2 验证 1A 销售改单：旧 PDA approve/reject 返回 410；PDA 仅回报截停状态（不动订单），ERP 确认生效或终止')
    {
      // 独立仓只有一个格，其他冒烟或先前运行遗留的任务不会影响分配顺序。
      const mark = randomRef('S').slice(-16)
      const [wh] = await pool.query('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)', [mark, mark])
      const warehouse = { id: wh.insertId, name: mark }
      const [loc] = await pool.query('INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES (?,?,?)', [warehouse.id, mark, mark])
      const location = { id: loc.insertId, code: mark, name: mark }
      const salePda = await bindPdaForUser(pool, { deviceCode: 'SEG-PDA-SALE', deviceSecret: randomRef('sale'), warehouseId: warehouse.id, userId: warehouseOp.id })
      const [bin] = await pool.query('INSERT INTO sorting_bins(code,warehouse_id) VALUES (?,?)', [mark, warehouse.id])
      const prod = await createTestProduct(pool, 'ADJ1A')
      await seedStockViaSegregatedInbound({ ...ctx, warehouse, location }, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: salePda.headers,
        product: prod,
        qtyList: [10],
      })

      // 销售主管创建销售单(5件) → 占库 → 下发仓库执行（status=3）
      const dispatch = async () => {
        const saleCreate = await http.post('/api/sale', {
          token: salesMgr.token,
          json: {
            customerId: customer.id,
            customerName: customer.name,
            warehouseId: warehouse.id,
            warehouseName: warehouse.name,
            items: [{
              productId: prod.id, productCode: prod.code, productName: prod.name,
              unit: prod.unit, quantity: 5, unitPrice: 20, warehouseId: warehouse.id, warehouseName: warehouse.name,
            }],
          },
        })
        assert.ok(saleCreate.ok, `销售主管建单失败: ${JSON.stringify(saleCreate.data)}`)
        const saleId = Number(saleCreate.data.data.id)
        const resvRes = await http.post(`/api/sale/${saleId}/reserve`, { token: salesMgr.token, json: {} })
        assert.ok(resvRes.ok, `销售占库失败: ${JSON.stringify(resvRes.data)}`)
        const shipRes = await http.post(`/api/sale/${saleId}/ship`, { token: salesMgr.token, json: {} })
        assert.ok(shipRes.ok, `销售下发仓库失败: ${JSON.stringify(shipRes.data)}`)
        return saleId
      }
      const saleId = await dispatch()

      const adjustPayload = {
        customerId: customer.id,
        customerName: customer.name,
        warehouseId: warehouse.id,
        warehouseName: warehouse.name,
        changeReason: '客户临时改量 5→3',
        items: [{
          productId: prod.id, productCode: prod.code, productName: prod.name,
          unit: prod.unit, quantity: 3, unitPrice: 20, warehouseId: warehouse.id, warehouseName: warehouse.name,
        }],
      }

      // 分支 A：提交改单 → 旧 PDA approve/reject 均为 410 → PDA 回报无法截停(status=6) → ERP 无法 confirm(409) → ERP cancel 恢复
      const req1Res = await http.post(`/api/sale/${saleId}/adjustment-requests`, {
        token: salesMgr.token,
        headers: { 'X-Request-Key': randomRef('seg-adr-1') },
        json: adjustPayload,
      })
      assert.equal(req1Res.status, 201, `提交改单申请失败: ${JSON.stringify(req1Res.data)}`)
      const req1Id = Number(req1Res.data.data.id)

      const oldApprove = await http.post(`/api/warehouse-tasks/adjustment-requests/${req1Id}/approve`, {
        token: warehouseOp.token,
        headers: salePda.headers(),
        json: {},
      })
      assert.equal(oldApprove.status, 410)
      assert.equal(oldApprove.data?.code, 'ADJUSTMENT_PDA_DECISION_MOVED')

      const oldReject = await http.post(`/api/warehouse-tasks/adjustment-requests/${req1Id}/reject`, {
        token: warehouseOp.token,
        headers: salePda.headers(),
        json: { remark: '已装车' },
      })
      assert.equal(oldReject.status, 410)
      assert.equal(oldReject.data?.code, 'ADJUSTMENT_PDA_DECISION_MOVED')

      const blockedRep = await http.post(`/api/warehouse-tasks/adjustment-requests/${req1Id}/report-intercept`, {
        token: warehouseOp.token,
        headers: salePda.headers({ 'X-Request-Key': randomRef('seg-rep-blocked') }),
        json: { interceptable: false, remark: '已装车即将发走' },
      })
      assert.ok(blockedRep.ok, `PDA 回报无法截停失败: ${JSON.stringify(blockedRep.data)}`)
      assert.equal(Number(blockedRep.data.data.status), 6)

      // 无法截停时 ERP 强行确认生效必须 409
      const badConfirm = await http.post(`/api/sale/${saleId}/adjustment-requests/${req1Id}/confirm`, {
        token: salesMgr.token,
        headers: { 'X-Request-Key': randomRef('seg-bad-confirm') },
        json: {},
      })
      assert.equal(badConfirm.status, 409, `无法截停状态 ERP confirm 必须 409，实得 ${badConfirm.status}`)

      // ERP 终止改单恢复原任务
      const cancelBlocked = await http.post(`/api/sale/${saleId}/adjustment-requests/${req1Id}/cancel`, {
        token: salesMgr.token,
        headers: { 'X-Request-Key': randomRef('seg-cancel-blocked') },
        json: {},
      })
      assert.ok(cancelBlocked.ok && Number(cancelBlocked.data.data.status) === 4)
      const [[qtyStill5]] = await pool.query('SELECT quantity FROM sale_order_items WHERE order_id = ?', [saleId])
      assert.equal(Number(qtyStill5.quantity), 5, '无法截停并终止后销售单数量仍应为 5')

      // 分支 B：再次提交改单 → PDA 回报可截停(status=5，订单仍为 5!) → ERP 拍板确认生效(status=2，订单变为 3!)
      const req2Res = await http.post(`/api/sale/${saleId}/adjustment-requests`, {
        token: salesMgr.token,
        headers: { 'X-Request-Key': randomRef('seg-adr-2') },
        json: adjustPayload,
      })
      assert.equal(req2Res.status, 201)
      const req2Id = Number(req2Res.data.data.id)

      const okRep = await http.post(`/api/warehouse-tasks/adjustment-requests/${req2Id}/report-intercept`, {
        token: warehouseOp.token,
        headers: salePda.headers({ 'X-Request-Key': randomRef('seg-rep-ok') }),
        json: { interceptable: true, remark: '货已截停在分拣台' },
      })
      assert.ok(okRep.ok && Number(okRep.data.data.status) === 5, `PDA 回报可截停失败: ${JSON.stringify(okRep.data)}`)

      // 关键断言：PDA 回报可截停后，sale_orders 与 sale_order_items 绝未被修改！
      const [[qtyBeforeErpConfirm]] = await pool.query('SELECT quantity FROM sale_order_items WHERE order_id = ?', [saleId])
      assert.equal(Number(qtyBeforeErpConfirm.quantity), 5, 'PDA 回报可截停绝不可提前改动销售单数量')

      // ERP 销售主管拍板确认改单生效
      const erpConfirm = await http.post(`/api/sale/${saleId}/adjustment-requests/${req2Id}/confirm`, {
        token: salesMgr.token,
        headers: { 'X-Request-Key': randomRef('seg-erp-confirm') },
        json: {},
      })
      assert.ok(erpConfirm.ok, `ERP 确认改单生效失败: ${JSON.stringify(erpConfirm.data)}`)
      const [[qtyAfterErpConfirm]] = await pool.query('SELECT quantity FROM sale_order_items WHERE order_id = ?', [saleId])
      assert.equal(Number(qtyAfterErpConfirm.quantity), 3, 'ERP 确认改单生效后销售单数量应变为 3')

      const waitingSale = await dispatch()
      const taskFor = async id => (await pool.query('SELECT id,sorting_bin_id FROM warehouse_tasks WHERE sale_order_id=?', [id]))[0][0]
      assert.equal((await taskFor(saleId)).sorting_bin_id, bin.insertId)
      assert.equal((await taskFor(waitingSale)).sorting_bin_id, null)
      const cancelled = await http.post(`/api/sale/${saleId}/cancel`, {
        token: adminToken, headers: { 'X-Request-Key': randomRef('bin-cancel') }, json: {},
      })
      assert.ok(cancelled.ok, '取消销售单应成功')
      const waiting = await taskFor(waitingSale)
      assert.equal(waiting.sorting_bin_id, bin.insertId, '销售取消提交后，空格必须立即补给已排队任务')
      const [[assigned]] = await pool.query('SELECT current_task_id FROM sorting_bins WHERE id=?', [bin.insertId])
      assert.equal(assigned.current_task_id, waiting.id)

      // 主管释放后，下一张销售单不能绕开原队列抢到空格。
      const released = await http.post(`/api/sorting-bins/${bin.insertId}/release`, {
        token: adminToken, headers: { 'X-Request-Key': randomRef('bin-release') }, json: { expectedTaskId: waiting.id },
      })
      assert.ok(released.ok)
      assert.equal((await taskFor(waitingSale)).sorting_bin_id, null)
      const newestSale = await dispatch()
      assert.equal((await taskFor(waitingSale)).sorting_bin_id, bin.insertId)
      assert.equal((await taskFor(newestSale)).sorting_bin_id, null, '新派发任务不得插队')

    }
    log.pass('§2 1A 销售改单（PDA 仅回报截停 + ERP 决策生效/终止）全链路验证通过')

    // ── §3 期初核实箱级防漏扫 + ERP 差异审批 ──
    log.step('§3 验证期初核实箱级防漏扫（漏扫 400）+ 显式缺失登记 + ERP 审批后 PDA 落账')
    {
      const prod = await createTestProduct(pool, 'INIT3')
      const { containers: [boxA, boxB] } = await seedStockViaSegregatedInbound(ctx, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: warehousePda.headers,
        product: prod,
        qtyList: [6, 4],
      })

      const readBox = () => http.get(`/api/inventory/containers/barcode/${encodeURIComponent(boxA.barcode)}`, {
        token: warehouseOp.token, headers: warehousePda.headers(),
      })
      assert.equal((await readBox()).data.data.allowDecimalQty, false, '整数商品扫码应使用数字键盘')
      await pool.query('UPDATE product_items SET allow_decimal_qty=1 WHERE id=?', [prod.id])
      assert.equal((await readBox()).data.data.allowDecimalQty, true, '允许小数时扫码应使用小数键盘')

      // ERP 导入期初暂存批（目标数量 6）
      const ExcelJS = require(path.resolve(__dirname, '../backend/node_modules/exceljs'))
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('库存初始化')
      ws.addRow(['商品编码*（需已存在）', '仓库ID*', '库存数量*'])
      ws.addRow([prod.code, warehouse.id, 6])
      const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer())
      const fd = new FormData()
      fd.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'seg-stock-init.xlsx')
      const impRes = await http.post('/api/import/stock', {
        token: adminToken,
        headers: { 'X-Request-Key': randomRef('seg-init-imp') },
        formData: fd,
      })
      assert.ok(impRes.ok, `ERP 导入期初失败: ${JSON.stringify(impRes.data)}`)

      const pendingRes = await http.get('/api/import/stock-batches/pending', {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
      })
      assert.ok(pendingRes.ok)
      // 找包含 prod 的最新批次
      let batchId = null
      let itemId = null
      let bookContainers = []
      for (const b of pendingRes.data.data || []) {
        const det = await http.get(`/api/import/stock-batches/${b.id}`, { token: warehouseOp.token, headers: warehousePda.headers() })
        const found = (det.data?.data?.items || []).find(i => Number(i.productId) === prod.id)
        if (found) {
          batchId = Number(b.id)
          itemId = Number(found.id)
          assert.equal(found.allowDecimalQty, true, '期初实盘应读取商品数量设置')
          bookContainers = found.bookContainers || []
          break
        }
      }
      assert.ok(batchId && itemId, '未找到刚导入的期初待核批次')
      assert.equal(bookContainers.length, 2, `bookContainers 应展开全部 2 个在库箱，实得 ${bookContainers.length}`)

      const other = await createPresetAccount(pool, http, {
        username: 'seg_init_second', realName: '期初晚班仓员', roleCode: 'preset_warehouse_operator',
      })
      const otherPda = await bindPdaForUser(pool, {
        deviceCode: 'SEG-PDA-INIT-B', deviceSecret: randomRef('init-device'), warehouseId: warehouse.id, userId: other.id,
      })
      const batchUrl = `/api/import/stock-batches/${batchId}`
      const readItem = async () => {
        const detail = await http.get(batchUrl, { token: other.token, headers: otherPda.headers() })
        assert.ok(detail.ok)
        return detail.data.data.items.find(i => Number(i.id) === itemId)
      }
      const save = (actor, device, json, key = randomRef('init-save')) => http.post(`${batchUrl}/items/${itemId}/verify`, {
        token: actor.token, headers: device.headers({ 'X-Request-Key': key }), json,
      })
      const original = await readItem()
      assert.equal(original.scans.length, 0)
      // 3.1 只扫 boxA、漏掉 boxB → 必须 400 STOCK_INIT_UNSCANNED_BOXES_REMAINING
      const omitRes = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-omit') }),
        json: { expectedFormalVersion: original.formalVersion, existingScans: [{ containerId: Number(boxA.id), qty: 6 }] },
      })
      assert.equal(omitRes.status, 400, `漏扫在库箱必须 400，实得 ${omitRes.status}`)
      assert.equal(omitRes.data?.code, 'STOCK_INIT_UNSCANNED_BOXES_REMAINING')

      // 3.1a 晚班保留旧页面，早班保存 6+4+2 并复扫。两份过期页面、无版本客户端均不得作废已贴标签。
      const first = await save(warehouseOp, warehousePda, {
        expectedFormalVersion: original.formalVersion,
        existingScans: [{ containerId: boxA.id, qty: 6 }, { containerId: boxB.id, qty: 4 }],
        newContainers: [{ locationId: location.id, qty: 2 }], keepScanIds: [],
      })
      assert.ok(first.ok, JSON.stringify(first.data))
      const beforeConfirm = await readItem()
      const label = beforeConfirm.scans.find(s => s.entryType === 'new_container')
      assert.ok(label && !label.labelConfirmedAt)
      const confirm = await http.post(`${batchUrl}/scans/${label.id}/confirm-barcode`, {
        token: warehouseOp.token, headers: warehousePda.headers(), json: { barcode: label.barcode },
      })
      assert.ok(confirm.ok)
      const confirmed = await readItem()
      assert.equal(confirm.data.data.previousFormalVersion, beforeConfirm.formalVersion)
      assert.equal(confirm.data.data.formalVersion, confirmed.formalVersion)
      const staleBody = {
        existingScans: [{ containerId: boxA.id, qty: 6 }],
        missingScans: [{ containerId: boxB.id, reason: '旧页面登记缺失' }], keepScanIds: [],
      }
      for (const expectedFormalVersion of [original.formalVersion, beforeConfirm.formalVersion, undefined, null, '   ']) {
        const stale = await save(other, otherPda, { ...staleBody, expectedFormalVersion })
        assert.equal(stale.status, 409, '旧页面或无版本核实不能覆盖已复扫标签')
        assert.equal(stale.data.code, expectedFormalVersion?.trim() ? 'FORMAL_SCANS_CHANGED' : 'FORMAL_VERSION_REQUIRED')
      }
      // 对支持原键恢复的客户端，过期保存必须留下可复查的拒绝依据。
      const checkResult = (actor, device, key, action) => http.get('/api/system/request-status/' + key + '?action=' + action,
        { token: actor.token, headers: device.headers() })
      const staleKey = randomRef('init-stale-key')
      const verifyAction = 'stock_init.verify.' + itemId
      const staleRequest = { ...staleBody, receiptVersion: 1, expectedFormalVersion: original.formalVersion }
      const staleSave = await save(other, otherPda, staleRequest, staleKey)
      assert.equal(staleSave.data.code, 'FORMAL_SCANS_CHANGED')
      for (const query of [verifyAction, 'stock_init.verify', 'stock_init']) {
        const receipt = await checkResult(other, otherPda, staleKey, query)
        assert.equal(receipt.status, 200)
        assert.equal(receipt.data.data.status, 'failed', '旧版实盘拒绝后应能核对原键')
        assert.equal(receipt.data.data.data, null)
        assert.equal(receipt.data.data.resourceType, 'stock_init_item')
        assert.equal(receipt.data.data.resourceId, itemId)
        assert.match(receipt.data.data.stockInitFailureFingerprint, /^[a-f0-9]{16}$/)
      }
      const anotherUser = await checkResult(warehouseOp, warehousePda, staleKey, verifyAction)
      assert.equal(anotherUser.data.data.status, 'not_found')
      assert.equal(anotherUser.data.data.stockInitReceiptVersion, 1)
      assert.equal(anotherUser.data.data.stockInitFailureFingerprint, undefined)
      const withCurrent = await save(other, otherPda, { ...staleRequest, expectedFormalVersion: confirmed.formalVersion }, staleKey)
      assert.equal(withCurrent.status, 409, '同键已拒绝不能改用新依据重新执行')
      assert.ok(original.formalVersion)
      assert.notEqual(beforeConfirm.formalVersion, original.formalVersion)
      assert.notEqual(confirmed.formalVersion, beforeConfirm.formalVersion)
      assert.equal(confirmed.verifiedQty, 12)
      assert.ok(confirmed.scans.find(s => s.id === label.id).labelConfirmedAt)
      assert.deepEqual(await readItem(), confirmed)
      const [[pendingLabel]] = await pool.query('SELECT status FROM inventory_containers WHERE id = ?', [label.containerId])
      assert.equal(Number(pendingLabel.status), 4, '复扫的期初标签应保持待落账')

      // 3.1b 同一版本、不同用户与请求键并发保存。只采纳一个人的整份核实，另一个人拿到明确冲突。
      const edits = [5, 6].map(qty => ({
        expectedFormalVersion: confirmed.formalVersion,
        existingScans: [{ containerId: boxA.id, qty }],
        missingScans: [{ containerId: boxB.id, reason: `核对后缺失，实存${qty}` }],
        keepScanIds: [label.id],
      }))
      const race = await Promise.all([save(warehouseOp, warehousePda, edits[0]), save(other, otherPda, edits[1])])
      assert.deepEqual(race.map(r => r.status).sort(), [200, 409])
      assert.equal(race.find(r => r.status === 409).data.code, 'FORMAL_SCANS_CHANGED')
      const winner = edits[race.findIndex(r => r.ok)]
      const current = await readItem()
      assert.notEqual(current.formalVersion, confirmed.formalVersion)
      assert.equal(current.verifiedQty, winner.existingScans[0].qty + 2)
      assert.equal(current.scans.find(s => s.entryType === 'missing').missingReason, winner.missingScans[0].reason)
      assert.ok(current.scans.find(s => s.id === label.id).labelConfirmedAt)

      // 3.2 重新读取后明确移除新标，扫 boxA(6) + 显式登记 boxB 缺失原因 → 成功
      const verifyOk = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-ok') }),
        json: {
          expectedFormalVersion: current.formalVersion, keepScanIds: [],
          existingScans: [{ containerId: Number(boxA.id), qty: 6 }],
          missingScans: [{ containerId: Number(boxB.id), reason: '现场已盘亏无实物' }],
        },
      })
      assert.ok(verifyOk.ok, `显式缺失登记应成功: ${JSON.stringify(verifyOk.data)}`)

      // 3.3 跳过 ERP 审批直接 complete → 409 STOCK_INIT_APPROVAL_REQUIRED
      const skipRes = await http.post(`/api/import/stock-batches/${batchId}/complete`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-skip') }),
        json: {},
      })
      assert.equal(skipRes.status, 409)
      assert.equal(skipRes.data?.code, 'STOCK_INIT_APPROVAL_REQUIRED')

      // 3.4 PDA 提交 ERP 审批（2→5）
      const reqApp = await http.post(`/api/import/stock-batches/${batchId}/request-approval`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
        json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()),
      })
      assert.ok(reqApp.ok && Number(reqApp.data.data.status) === 5)

      // 3.5 仓库作业员不能自审 ERP approve（403）
      const selfApprove = await http.post(`/api/import/stock-batches/${batchId}/approve`, {
        token: warehouseOp.token,
        json: {},
      })
      assert.equal(selfApprove.status, 403, `仓库作业员不得自审期初差异，实得 ${selfApprove.status}`)

      // 3.6 ERP 确认通过（5→6），此时库存尚未改动（boxB 仍是 ACTIVE qty=4）
      const erpApp = await http.post(`/api/import/stock-batches/${batchId}/approve`, {
        token: adminToken,
        json: await reviewBody(http, adminToken, batchId),
      })
      assert.ok(erpApp.ok && Number(erpApp.data.data.status) === 6)
      const [[boxBBeforeComplete]] = await pool.query('SELECT status, remaining_qty FROM inventory_containers WHERE id = ?', [boxB.id])
      assert.equal(Number(boxBBeforeComplete.status), 1)
      assert.equal(Number(boxBBeforeComplete.remaining_qty), 4)

      const lostPostKey = randomRef('init-old-approval')
      const postAction = 'stock_init.complete.' + batchId
      const stalePost = await http.post(batchUrl + '/complete', {
        token: warehouseOp.token, headers: warehousePda.headers({ 'X-Request-Key': lostPostKey }),
        json: { receiptVersion: 1, expectedReviewVersion: '0'.repeat(64) },
      })
      assert.equal(stalePost.data.code, 'STOCK_INIT_REVIEW_CHANGED')
      const declined = await checkResult(warehouseOp, warehousePda, lostPostKey, postAction)
      assert.equal(declined.data.data.status, 'failed', '落账版本冲突应能复查原键')
      assert.equal(declined.data.data.resourceType, 'stock_init_batch')
      assert.equal(declined.data.data.resourceId, batchId)
      assert.equal(declined.data.data.data, null)
      assert.match(declined.data.data.stockInitFailureFingerprint, /^[a-f0-9]{16}$/)
      const blockedPost = await http.post(batchUrl + '/complete', {
        token: warehouseOp.token, headers: warehousePda.headers({ 'X-Request-Key': lostPostKey }),
        json: { ...await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()), receiptVersion: 1 },
      })
      assert.equal(blockedPost.status, 409)
      const [[stillActive]] = await pool.query('SELECT status, remaining_qty FROM inventory_containers WHERE id = ?', [boxB.id])
      assert.deepEqual(stillActive, boxBBeforeComplete)

      // 3.7 PDA 执行最终落账（6→3）：boxB 清零 EMPTY(2)，boxA 保持 6，总库存 = 6
      const compRes = await http.post(`/api/import/stock-batches/${batchId}/complete`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-comp') }),
        json: { ...await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()), receiptVersion: 1 },
      })
      assert.ok(compRes.ok && Number(compRes.data.data.status) === 3, `期初落账失败: ${JSON.stringify(compRes.data)}`)
      const [[boxBAfter]] = await pool.query('SELECT status, remaining_qty FROM inventory_containers WHERE id = ?', [boxB.id])
      assert.equal(Number(boxBAfter.status), 2, '显式缺失箱落账后应转为 EMPTY(2)')
      assert.equal(Number(boxBAfter.remaining_qty), 0)
      const [[stockRow]] = await pool.query('SELECT quantity FROM inventory_stock WHERE product_id = ? AND warehouse_id = ?', [prod.id, warehouse.id])
      assert.equal(Number(stockRow.quantity), 6)
    }
    log.pass('§3 期初核实箱级防漏扫 + ERP 差异审批 + PDA 落账验证通过')

    // ── §4 盘点权责拆分（PDA stockcheck.approve vs stockcheck.submit）+ 实时撤权生效 ──
    log.step('§4 验证盘点 PDA 审批权与 PDA 落账权拆分，并验证撤销 pda.warehouse.execute 立即拦截下一次请求')
    {
      const prod = await createTestProduct(pool, 'SC4')
      const { containers: [box] } = await seedStockViaSegregatedInbound(ctx, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: warehousePda.headers,
        product: prod,
        qtyList: [8],
      })

      // 库存专员创建盘点单并确认下发（0→1）
      const createSc = await http.post('/api/stockcheck', {
        token: stockCtrl.token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          checkType: 2,
          scopeType: 'manual',
          productIds: [prod.id],
          remark: '岗位隔离盘点验证',
        },
      })
      assert.ok(createSc.ok, `库存专员建盘点单失败: ${JSON.stringify(createSc.data)}`)
      const checkId = Number(createSc.data.data.id)
      if (Number(createSc.data.data.status) === 0) {
        const confSc = await http.post(`/api/stockcheck/${checkId}/confirm`, { token: stockCtrl.token, json: {} })
        assert.ok(confSc.ok, `库存专员下发盘点单失败: ${JSON.stringify(confSc.data)}`)
      }

      const scDet = await http.get(`/api/stockcheck/${checkId}`, { token: warehouseOp.token })
      const scItem = (scDet.data?.data?.items || [])[0]
      assert.ok(scItem?.id)

      // 仓库作业员 PDA 扫码盘点（8件，无差异亦须审批）并提交审批（1→4）
      const scanRes = await http.post(`/api/stockcheck/${checkId}/items/${scItem.id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('sc-scan') }),
        json: { scans: [{ barcode: box.barcode, countedQty: 8 }], expectedFormalVersion: 'empty' },
      })
      assert.ok(scanRes.ok, `仓员扫码盘点失败: ${JSON.stringify(scanRes.data)}`)

      const reqApp = await http.post(`/api/stockcheck/${checkId}/request-approval`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
        json: {},
      })
      assert.ok(reqApp.ok, `仓员提交盘点确认失败: ${JSON.stringify(reqApp.data)}`)

      // 现场作业权不含审批，审批权也不授予现场操作。
      for (const action of ['approve-diff', 'reject-diff']) {
        const path = `/api/stockcheck/${checkId}/${action}`
        const whApprove = await http.post(path, { token: warehouseOp.token, headers: warehousePda.headers(), json: {} })
        assert.equal(whApprove.status, 403, '普通盘点员不能审批')
        const erpApprove = await http.post(path, { token: stockCtrl.token, json: {} })
        assert.equal(erpApprove.status, 403)
        assert.equal(erpApprove.data.code, 'PDA_ONLY')
      }
      const ctrlView = await http.get(`/api/stockcheck/${checkId}/scan-items`, {
        token: stockCtrl.token, headers: stockCtrlPda.headers(),
      })
      assert.ok(ctrlView.ok, '库存专员可读取盘点结果')
      assert.equal(ctrlView.data.data.items[0].actualQty, 8)
      const ctrlApprove = await http.post(`/api/stockcheck/${checkId}/approve-diff`, {
        token: stockCtrl.token, headers: stockCtrlPda.headers({ 'X-Request-Key': randomRef('sc-approve') }),
        json: { expectedReviewVersion: ctrlView.data.data.reviewVersion },
      })
      assert.ok(ctrlApprove.ok, `库存专员确认盘点结果失败: ${JSON.stringify(ctrlApprove.data)}`)

      // 库存专员不可在 PDA 落账（403 WAREHOUSE_OPERATOR_REQUIRED）
      const ctrlSubmit = await http.post(`/api/stockcheck/${checkId}/submit`, {
        token: stockCtrl.token,
        headers: stockCtrlPda.headers({ 'X-Request-Key': randomRef('sc-ctrl-sub') }),
        json: {},
      })
      assert.equal(ctrlSubmit.status, 403)
      assert.equal(ctrlSubmit.data?.code, 'WAREHOUSE_OPERATOR_REQUIRED')

      // 仓库作业员 PDA 落账成功（5→2）
      const whSubmit = await http.post(`/api/stockcheck/${checkId}/submit`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('sc-wh-sub') }),
        json: {},
      })
      assert.ok(whSubmit.ok, `仓员 PDA 落账失败: ${JSON.stringify(whSubmit.data)}`)
    }
    log.pass('§4 盘点审批/落账拆分与电脑只读验证通过')

    // ── §5 期初 6→2 撤回批准恢复 + changedBoxes/driftedBoxes + erpOnly ──
    log.step('§5 验证期初审批 erpOnly、逐箱差异 changedBoxes（净抵消仍暴露）、漂移后 6→2 撤回批准并重核落账')
    {
      const prod = await createTestProduct(pool, 'INITREV')
      const { containers: [box1, box2] } = await seedStockViaSegregatedInbound(ctx, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: warehousePda.headers,
        product: prod,
        qtyList: [6, 4],
      })

      const ExcelJS = require(path.resolve(__dirname, '../backend/node_modules/exceljs'))
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('库存初始化')
      ws.addRow(['商品编码*（需已存在）', '仓库ID*', '库存数量*'])
      ws.addRow([prod.code, warehouse.id, 10])
      const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer())
      const fd = new FormData()
      fd.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'seg-stock-init-rev.xlsx')
      const importRes = await http.post('/api/import/stock', {
        token: adminToken,
        headers: { 'X-Request-Key': randomRef('seg-init-rev-imp') },
        formData: fd,
      })
      assert.ok(importRes.ok, `期初导入失败: ${JSON.stringify(importRes.data)}`)
      const pendingRes = await http.get('/api/import/stock-batches/pending', {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
      })
      let batchId = null
      let itemId = null
      for (const b of pendingRes.data.data || []) {
        const det = await http.get(`/api/import/stock-batches/${b.id}`, { token: warehouseOp.token, headers: warehousePda.headers() })
        const found = (det.data?.data?.items || []).find(i => Number(i.productId) === prod.id)
        if (found) {
          batchId = Number(b.id)
          itemId = Number(found.id)
          break
        }
      }
      assert.ok(batchId && itemId, '未找到刚导入的期初撤回测试批')

      const initialItem = pendingRes.data.data.find(b => b.id === batchId).items.find(i => i.id === itemId)
      // 5.1 box1 6→4 (-2)、box2 4→4 (0)、新增 1 盒 qty=2 (+2)：总实盘 10 与账面 10 净差异为 0，但 changedBoxes 必须暴露 box1 的逐箱差异
      const verifyNetZero = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-rev-v1') }),
        json: {
          expectedFormalVersion: initialItem.formalVersion,
          existingScans: [
            { containerId: Number(box1.id), qty: 4 },
            { containerId: Number(box2.id), qty: 4 },
          ],
          newContainers: [{ qty: 2, locationId: location.id }],
        },
      })
      assert.ok(verifyNetZero.ok, `期初净抵消核实失败: ${JSON.stringify(verifyNetZero.data)}`)
      assert.equal(verifyNetZero.data.data.verifiedQty, 10)
      const savedDetail = await http.get(`/api/import/stock-batches/${batchId}`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const newLabel = savedDetail.data.data.items.find(i => i.id === itemId).scans.find(s => s.entryType === 'new_container')
      assert.ok(newLabel)
      const confirmedLabel = await http.post(`/api/import/stock-batches/${batchId}/scans/${newLabel.id}/confirm-barcode`, {
        token: warehouseOp.token, headers: warehousePda.headers(), json: { barcode: newLabel.barcode },
      })
      assert.ok(confirmedLabel.ok)

      const reqApp = await http.post(`/api/import/stock-batches/${batchId}/request-approval`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
        json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()),
      })
      assert.ok(reqApp.ok && Number(reqApp.data.data.status) === 5)

      // 5.2 PDA 端调 ERP 审批接口必须返回 403 ERP_ONLY_ACTION；即使剥离请求头，使用 PDA 登录签发及刷新后的 JWT 仍必须 403 ERP_ONLY_ACTION
      const pdaAppInit = await http.post(`/api/import/stock-batches/${batchId}/approve`, {
        token: adminToken,
        headers: adminPda.headers(),
        json: {},
      })
      assert.equal(pdaAppInit.status, 403)
      assert.equal(pdaAppInit.data?.code, 'ERP_ONLY_ACTION')

      const pdaLoginRes = await http.post('/api/auth/login', {
        headers: { 'X-Client': 'pda' },
        json: { username: 'smoke_admin', password: 'SmokeAdmin123!' },
      })
      assert.ok(pdaLoginRes.ok && pdaLoginRes.data?.data?.token, `PDA 端登录签发失败: ${JSON.stringify(pdaLoginRes.data)}`)
      const pdaSignedToken = pdaLoginRes.data.data.token
      const pdaSignedRefresh = pdaLoginRes.data.data.refreshToken
      const strippedHeaderApprove = await http.post(`/api/import/stock-batches/${batchId}/approve`, {
        token: pdaSignedToken,
        json: {},
      })
      assert.equal(strippedHeaderApprove.status, 403, `剥离 X-Client 后使用 PDA 登录 JWT 调 ERP 审批必须 403，实得 ${strippedHeaderApprove.status}`)
      assert.equal(strippedHeaderApprove.data?.code, 'ERP_ONLY_ACTION')
      if (pdaSignedRefresh) {
        const refRes = await http.post('/api/auth/refresh', { json: { refreshToken: pdaSignedRefresh } })
        assert.ok(refRes.ok && refRes.data?.data?.token)
        const refreshedApprove = await http.post(`/api/import/stock-batches/${batchId}/approve`, {
          token: refRes.data.data.token,
          json: {},
        })
        assert.equal(refreshedApprove.status, 403, '刷新后的 PDA JWT 仍须延续 clientType=pda 被 erpOnly 拦截')
        assert.equal(refreshedApprove.data?.code, 'ERP_ONLY_ACTION')
      }

      // 5.3 ERP 查看批次详情，确认 changedBoxes 暴露了 box1 (6→4)，同时状态 5 在 PDA pending 列表只读可见
      const erpDet = await http.get(`/api/import/stock-batches/${batchId}`, { token: adminToken })
      assert.ok(erpDet.ok)
      const erpItem = erpDet.data.data.items.find(i => Number(i.id) === itemId)
      assert.ok(Array.isArray(erpItem.changedBoxes) && erpItem.changedBoxes.length === 1, `changedBoxes 应包含 1 个逐箱差异，实得 ${JSON.stringify(erpItem.changedBoxes)}`)
      assert.equal(Number(erpItem.changedBoxes[0].containerId), Number(box1.id))
      assert.equal(Number(erpItem.changedBoxes[0].beforeQty), 6)
      assert.equal(Number(erpItem.changedBoxes[0].verifiedQty), 4)

      const pendingWith5 = await http.get('/api/import/stock-batches/pending', { token: warehouseOp.token, headers: warehousePda.headers() })
      assert.ok((pendingWith5.data.data || []).some(b => Number(b.id) === batchId && Number(b.status) === 5), '待审批(status=5)期初批应对 PDA 只读可见')

      // 5.4 ERP 批准 (5→6)
      const erpApp = await http.post(`/api/import/stock-batches/${batchId}/approve`, { token: adminToken, json: await reviewBody(http, adminToken, batchId) })
      assert.ok(erpApp.ok && Number(erpApp.data.data.status) === 6)

      // 5.5 批准后通过 PDA 拆箱制造 box1 漂移（6→5 + 1新箱），导致 complete 返回 409 STOCK_INIT_SNAPSHOT_CHANGED
      const splitRes = await http.post(`/api/inventory/containers/${box1.id}/split`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-drift-split') }),
        json: { qty: 1 },
      })
      assert.ok(splitRes.ok, `制造漂移拆箱失败: ${JSON.stringify(splitRes.data)}`)

      const blockedComp = await http.post(`/api/import/stock-batches/${batchId}/complete`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-drift-comp') }),
        json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()),
      })
      assert.equal(blockedComp.status, 409)
      assert.equal(blockedComp.data?.code, 'STOCK_INIT_SNAPSHOT_CHANGED')

      // 5.6 ERP 撤回批准 (6→2)，保留既有扫码记录、暴露 driftedBoxes，并将漂移明细回退为 status=1（未重核不可直接再提审）
      const revokeRes = await http.post(`/api/import/stock-batches/${batchId}/revoke-approval`, {
        token: adminToken,
        json: { ...await reviewBody(http, adminToken, batchId), reason: '批准后发生拆箱漂移，退回重核' },
      })
      assert.ok(revokeRes.ok && Number(revokeRes.data.data.status) === 2, `撤回批准失败: ${JSON.stringify(revokeRes.data)}`)
      const afterRevokeDet = await http.get(`/api/import/stock-batches/${batchId}`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
      })
      assert.ok(afterRevokeDet.ok)
      const afterRevokeItem = afterRevokeDet.data.data.items.find(i => Number(i.id) === itemId)
      assert.ok(Array.isArray(afterRevokeItem.driftedBoxes) && afterRevokeItem.driftedBoxes.length >= 1, '撤回批准后必须标出 driftedBoxes')
      assert.equal(Number(afterRevokeItem.status), 1, '发生漂移的期初明细在撤回批准后必须回退为 status=1 待重核')

      // 未重核直接再次提交审批必须被拦截（400/409）
      const prematureReq = await http.post(`/api/import/stock-batches/${batchId}/request-approval`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
        json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()),
      })
      assert.ok(prematureReq.status === 400 || prematureReq.status === 409, `未重核不得直接再提审，实得 ${prematureReq.status}`)

      // 5.6b 同箱原位数量漂移（box2 4→3）后，不带 reverified=true 沿用旧实盘提交 verify 必须返回 400 STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED
      const latestBook = afterRevokeItem.bookContainers || []
      assert.ok(latestBook.length >= 1, `拆箱后应展开当前活跃在库箱，实得 ${latestBook.length}`)
      const driftOut = await http.post('/api/stock-outbound-orders', {
        token: adminToken,
        headers: { 'X-Request-Key': randomRef('init-box2-out-create') },
        json: { warehouseId: warehouse.id, reasonType: 'sample', remark: '制造原箱减量漂移', submit: true, items: [{ productId: prod.id, quantity: 1 }] },
      })
      assert.ok(driftOut.ok)
      const driftOutId = Number(driftOut.data.data.id)
      const driftOutDet = await http.get(`/api/stock-outbound-orders/${driftOutId}`, { token: warehouseOp.token })
      const driftOutItemId = Number(driftOutDet.data.data.items[0].id)
      const driftOutExec = await http.post(`/api/stock-outbound-orders/${driftOutId}/execute`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-box2-out-exec') }),
        json: { scans: [{ itemId: driftOutItemId, containerId: Number(box2.id), qty: 1 }] },
      })
      assert.ok(driftOutExec.ok, `制造 box2 原位减量漂移失败: ${JSON.stringify(driftOutExec.data)}`)

      const detAfterOut = await http.get(`/api/import/stock-batches/${batchId}`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const afterOut = detAfterOut.data.data.items.find(i => Number(i.id) === itemId)
      const bookAfterOut = afterOut.bookContainers || []
      assert.notEqual(erpItem.formalVersion, afterRevokeItem.formalVersion)
      const staleApproval = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token, headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-before-revoke') }),
        json: {
          expectedFormalVersion: erpItem.formalVersion, keepScanIds: [newLabel.id],
          existingScans: bookAfterOut.map(c => ({ containerId: c.containerId, qty: c.remainingQty, reverified: true })),
        },
      })
      assert.equal(staleApproval.status, 409)
      assert.equal(staleApproval.data.code, 'FORMAL_SCANS_CHANGED')
      const staleReverifyBlocked = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-stale-reverify') }),
        json: {
          expectedFormalVersion: afterOut.formalVersion, keepScanIds: [newLabel.id],
          existingScans: bookAfterOut.map(c => ({ containerId: Number(c.containerId), qty: Number(c.remainingQty) })),
        },
      })
      assert.equal(staleReverifyBlocked.status, 400, `漂移原箱未带 reverified=true 提交必须 400，实得 ${staleReverifyBlocked.status}`)
      assert.equal(staleReverifyBlocked.data?.code, 'STOCK_INIT_DRIFTED_BOX_REVERIFY_REQUIRED')

      // 5.7 PDA 重新按最新全部在库箱显式重核（reverified=true）→ 提交 ERP (2→5)
      const reVerify = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-rev-v2') }),
        json: {
          expectedFormalVersion: afterOut.formalVersion, keepScanIds: [newLabel.id],
          existingScans: bookAfterOut.map(c => ({ containerId: Number(c.containerId), qty: Number(c.remainingQty), reverified: true })),
        },
      })
      assert.ok(reVerify.ok, `重核失败: ${JSON.stringify(reVerify.data)}`)

      const reReq = await http.post(`/api/import/stock-batches/${batchId}/request-approval`, { token: warehouseOp.token, headers: warehousePda.headers(), json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()) })
      assert.ok(reReq.ok && Number(reReq.data.data.status) === 5)

      // 5.8 审批期间发生再次漂移（拆 box2），ERP 批准 (5→6) 必须拦截返回 409 STOCK_INIT_REVERIFY_REQUIRED
      const midDriftSplit = await http.post(`/api/inventory/containers/${box2.id}/split`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-mid-drift') }),
        json: { qty: 1 },
      })
      assert.ok(midDriftSplit.ok, `审批期制造漂移失败: ${JSON.stringify(midDriftSplit.data)}`)
      const blockedApprove = await http.post(`/api/import/stock-batches/${batchId}/approve`, { token: adminToken, json: await reviewBody(http, adminToken, batchId) })
      assert.equal(blockedApprove.status, 409, `审批期间发生库存漂移时 ERP 批准必须 409，实得 ${blockedApprove.status}`)
      assert.equal(blockedApprove.data?.code, 'STOCK_INIT_REVERIFY_REQUIRED')

      // ERP 驳回重核 (5→2) → PDA 确认拆箱新码后按最新箱集合重核 → 提审 → 批准 → 落账成功
      const rejMid = await http.post(`/api/import/stock-batches/${batchId}/reject`, {
        token: adminToken,
        json: { ...await reviewBody(http, adminToken, batchId), reason: '审批期间箱数变动，请重核' },
      })
      assert.ok(rejMid.ok && Number(rejMid.data.data.status) === 2)
      const pendingConfirmRes = await http.get('/api/inventory/containers/pending-confirm?page=1&pageSize=100', {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
      })
      assert.ok(pendingConfirmRes.ok)
      const splitBarcodesToConfirm = (pendingConfirmRes.data?.data?.list || [])
        .filter(c => Number(c.productId) === prod.id)
        .map(c => c.barcode)
      assert.ok(splitBarcodesToConfirm.length >= 1, `拆箱后应产生待确认新条码，实得 ${splitBarcodesToConfirm.length}`)
      for (const bc of splitBarcodesToConfirm) {
        const cfm = await http.post('/api/inventory/containers/confirm-barcode', {
          token: warehouseOp.token,
          headers: warehousePda.headers(),
          json: { barcode: bc },
        })
        assert.ok(cfm.ok, `确认拆箱新码 ${bc} 失败: ${JSON.stringify(cfm.data)}`)
      }
      const detAfterRej = await http.get(`/api/import/stock-batches/${batchId}`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const finalItem = detAfterRej.data.data.items.find(i => Number(i.id) === itemId)
      const finalBook = finalItem.bookContainers || []
      assert.ok(finalBook.length >= 1, `确认拆箱新码后应存在在库箱，实得 ${finalBook.length}`)
      const finalVerify = await http.post(`/api/import/stock-batches/${batchId}/items/${itemId}/verify`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-rev-v3') }),
        json: {
          expectedFormalVersion: finalItem.formalVersion, keepScanIds: [newLabel.id],
          existingScans: finalBook.map(c => ({ containerId: Number(c.containerId), qty: Number(c.remainingQty) })),
        },
      })
      assert.ok(finalVerify.ok, `最终重核失败: ${JSON.stringify(finalVerify.data)}`)
      assert.ok((await http.post(`/api/import/stock-batches/${batchId}/request-approval`, { token: warehouseOp.token, headers: warehousePda.headers(), json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()) })).ok)
      const reApp = await http.post(`/api/import/stock-batches/${batchId}/approve`, { token: adminToken, json: await reviewBody(http, adminToken, batchId) })
      assert.ok(reApp.ok)
      const reComp = await http.post(`/api/import/stock-batches/${batchId}/complete`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('init-rev-comp2') }),
        json: await reviewBody(http, warehouseOp.token, batchId, warehousePda.headers()),
      })
      assert.ok(reComp.ok && Number(reComp.data.data.status) === 3, `重核后最终落账失败: ${JSON.stringify(reComp.data)}`)
    }
    log.pass('§5 期初 erpOnly + 逐箱差异 changedBoxes + 漂移后 6→2 撤回批准恢复验证通过')

    // ── §6 多 PDA 直接接续作业 + 盘点正式明细版本锁 + 同仓只读接口 + 实时撤权 ──
    log.step('§6 验证多 PDA 直接接续作业、盘点正式版本锁（FORMAL_SCANS_CHANGED）、同仓只读接口与实时撤权')
    {
      const prod = await createTestProduct(pool, 'STAGE6')
      const { containers: [boxA, boxB] } = await seedStockViaSegregatedInbound(ctx, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: warehousePda.headers,
        product: prod,
        qtyList: [5, 3],
      })

      // 第二位同仓仓员（模拟另一台 PDA 直接接续执行）
      const shiftB = await createPresetAccount(pool, http, {
        username: `seg_shiftb_${Date.now().toString().slice(-5)}`,
        realName: '晚班仓员B',
        roleCode: 'preset_warehouse_operator',
      })
      const shiftBPda = await bindPdaForUser(pool, {
        deviceCode: `SEG-SHB-${Date.now().toString().slice(-5)}`,
        deviceSecret: 'seg-shb-sec',
        warehouseId: warehouse.id,
        userId: shiftB.id,
      })

      // 建其他出库申请单（应扣 8 件 = boxA 5 + boxB 3，默认 submit: true 直接进入待执行 status=2）
      const outCreate = await http.post('/api/stock-outbound-orders', {
        token: adminToken,
        headers: { 'X-Request-Key': randomRef('stage-out-create') },
        json: {
          warehouseId: warehouse.id,
          reasonType: 'sample',
          remark: '多PDA接续验证',
          submit: true,
          items: [{ productId: prod.id, quantity: 8 }],
        },
      })
      assert.ok(outCreate.ok, `建其他出库单失败: ${JSON.stringify(outCreate.data)}`)
      const outId = Number(outCreate.data.data.id)
      const outDet = await http.get(`/api/stock-outbound-orders/${outId}`, { token: warehouseOp.token })
      const outItemId = Number(outDet.data.data.items[0].id)

      const roSortPending = await http.get('/api/warehouse-tasks/sorting-bin-pending?page=1&pageSize=20', {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
      })
      assert.ok(roSortPending.ok, `仓员查看待补分配分拣格清单应 200，实得 ${roSortPending.status}`)

      // 6.1 另一台 PDA 仓员直接接续提交其他出库
      const execOut = await http.post(`/api/stock-outbound-orders/${outId}/execute`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('stage-exec') }),
        json: {
          scans: [
            { itemId: outItemId, containerId: Number(boxA.id), qty: 5 },
            { itemId: outItemId, containerId: Number(boxB.id), qty: 3 },
          ],
        },
      })
      assert.ok(execOut.ok, `晚班接续完成其他出库失败: ${JSON.stringify(execOut.data)}`)

      // 6.2 跨入口换序双仓员回归（按商品 ↔ 按库位直接正式提交 + expectedFormalVersion 409 FORMAL_SCANS_CHANGED 防覆盖）
      const prodSc = await createTestProduct(pool, 'SCVER')
      const { containers: [scBox, scBox2] } = await seedStockViaSegregatedInbound(ctx, {
        purchaseToken: purchaseMgr.token,
        warehouseToken: warehouseOp.token,
        warehousePdaHeaders: warehousePda.headers,
        product: prodSc,
        qtyList: [12, 1],
      })

      // 盘点单 CK-MIX-1 测试「按库位先交 → 按商品后交」
      const mixCreate1 = await http.post('/api/stockcheck', {
        token: stockCtrl.token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          checkType: 2,
          scopeType: 'manual',
          productIds: [prodSc.id],
          remark: '跨入口换序回归1（库位先交→商品后交）',
        },
      })
      assert.ok(mixCreate1.ok)
      const mixId1 = Number(mixCreate1.data.data.id)
      if (Number(mixCreate1.data.data.status) === 0) {
        assert.ok((await http.post(`/api/stockcheck/${mixId1}/confirm`, { token: stockCtrl.token, json: {} })).ok)
      }
      const mixScan1Init = await http.get(`/api/stockcheck/${mixId1}/scan-items`, { token: warehouseOp.token, headers: warehousePda.headers() })
      assert.ok(mixScan1Init.ok)
      const mixItem1Id = Number(mixScan1Init.data.data.items[0].id)
      const mixItem1InitFormalVer = mixScan1Init.data.data.items[0].formalVersion
      const mixLoc1InitFormalVer = mixScan1Init.data.data.scopeLocations.find(l => Number(l.id) === Number(location.id))?.formalVersion
      assert.equal(mixItem1InitFormalVer, 'empty')
      assert.equal(mixLoc1InitFormalVer, 'empty')

      const [loc2Ins] = await pool.query(
        'INSERT INTO warehouse_locations (warehouse_id, code, name, status) VALUES (?, ?, ?, 1)',
        [warehouse.id, `MISMATCH-${randomRef('L2').slice(-6).toUpperCase()}`, '串位回归库位'],
      )
      const loc2Id = Number(loc2Ins.insertId)
      const emptyCount = await http.post(`/api/stockcheck/${mixId1}/items/${mixItem1Id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('empty-count') }),
        json: { scans: [], expectedFormalVersion: mixItem1InitFormalVer },
      })
      assert.ok(emptyCount.ok)
      const afterEmpty = await http.get(`/api/stockcheck/${mixId1}/scan-items`, { token: shiftB.token, headers: shiftBPda.headers() })
      const emptyVer = afterEmpty.data.data.scopeLocations.find(l => l.id === location.id)?.formalVersion
      assert.notEqual(emptyVer, 'empty', '确认实盘为零的库位必须区别于未盘')
      assert.notEqual(afterEmpty.data.data.items[0].formalVersion, 'empty')
      const blindCount = await http.post(`/api/stockcheck/${mixId1}/locations/${location.id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('old-empty') }),
        json: { scans: [{ barcode: scBox2.barcode, countedQty: 1 }], expectedFormalVersion: mixLoc1InitFormalVer },
      })
      assert.equal(blindCount.data.code, 'FORMAL_SCANS_CHANGED')
      const blindZeroMove = await http.post(`/api/stockcheck/${mixId1}/locations/${loc2Id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('old-zero-move') }),
        json: { scans: [{ barcode: scBox.barcode, countedQty: 8 }], expectedFormalVersion: 'empty' },
      })
      assert.equal(blindZeroMove.status, 409, '跨库位也不能覆盖同事刚刚确认的零盘')
      assert.equal(blindZeroMove.data.code, 'FORMAL_SCANS_CHANGED')
      // 晚班先按库位正式提交 scBox2(1) 成功，早班随后拿旧 formalVersion 按商品仅交 scBox(12) → 必须 409 FORMAL_SCANS_CHANGED 且正式明细仍保留 scBox2(1)
      const locCommitFirst = await http.post(`/api/stockcheck/${mixId1}/locations/${location.id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('mix-loc-first') }),
        json: { scans: [{ barcode: scBox2.barcode, countedQty: 1 }], expectedFormalVersion: emptyVer },
      })
      assert.ok(locCommitFirst.ok, `晚班先按库位提交应成功: ${JSON.stringify(locCommitFirst.data)}`)
      const itemOverwriteAttemptKey = randomRef('mix-item-overwrite')
      const itemOverwriteAttempt = await http.post(`/api/stockcheck/${mixId1}/items/${mixItem1Id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': itemOverwriteAttemptKey }),
        json: { scans: [{ barcode: scBox.barcode, countedQty: 12 }], expectedFormalVersion: mixItem1InitFormalVer },
      })
      assert.equal(itemOverwriteAttempt.status, 409, `晚班按库位先交后早班拿旧版本按商品覆盖必须 409，实得 ${itemOverwriteAttempt.status}`)
      assert.equal(itemOverwriteAttempt.data?.code, 'FORMAL_SCANS_CHANGED')
      const itemOverwriteAttemptReceipt = await http.get(`/api/system/request-status/${itemOverwriteAttemptKey}?action=stockcheck.scan`, {
        token: warehouseOp.token, headers: warehousePda.headers(),
      })
      assert.equal(itemOverwriteAttemptReceipt.data?.data?.status, 'failed', '断网重试冲突后须能查到明确失败，解除待确认')
      for (const expectedFormalVersion of [undefined, '  ']) {
        const legacy = await http.post(`/api/stockcheck/${mixId1}/items/${mixItem1Id}/scan`, {
          token: warehouseOp.token,
          headers: warehousePda.headers({ 'X-Request-Key': randomRef('mix-item-legacy') }),
          json: { scans: [{ barcode: scBox.barcode, countedQty: 12 }], expectedFormalVersion },
        })
        assert.equal(legacy.status, 409, '缺少版本的旧客户端不得覆盖已提交的盘点记录')
        assert.equal(legacy.data?.code, 'FORMAL_VERSION_REQUIRED')
      }
      const [[formalStill1]] = await pool.query('SELECT actual_qty FROM inventory_check_items WHERE id = ?', [mixItem1Id])
      assert.equal(Number(formalStill1.actual_qty), 1, '被拒后已提交的 1 米必须完整保留')

      // 早班刷新读取最新 formalVersion 并合并两箱（12 + 1 = 13）后提交 → 成功 200，正式结果 13
      const mixScan1AfterLoc = await http.get(`/api/stockcheck/${mixId1}/scan-items`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const mixItem1NewFormalVer = mixScan1AfterLoc.data.data.items[0].formalVersion
      assert.notEqual(mixItem1NewFormalVer, 'empty')
      const itemMergedSubmit = await http.post(`/api/stockcheck/${mixId1}/items/${mixItem1Id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('mix-item-merged') }),
        json: {
          scans: [{ barcode: scBox.barcode, countedQty: 12 }, { barcode: scBox2.barcode, countedQty: 1 }],
          expectedFormalVersion: mixItem1NewFormalVer,
        },
      })
      assert.ok(itemMergedSubmit.ok && Number(itemMergedSubmit.data.data.actualQty) === 13)

      // 换序回归 2（按商品先交 → 按库位后交）：新建盘点单 CK-MIX-2
      const mixCreate2 = await http.post('/api/stockcheck', {
        token: stockCtrl.token,
        json: {
          warehouseId: warehouse.id,
          warehouseName: warehouse.name,
          checkType: 2,
          scopeType: 'manual',
          productIds: [prodSc.id],
          remark: '跨入口换序回归2（商品先交→库位后交）',
        },
      })
      assert.ok(mixCreate2.ok)
      const mixId2 = Number(mixCreate2.data.data.id)
      if (Number(mixCreate2.data.data.status) === 0) {
        assert.ok((await http.post(`/api/stockcheck/${mixId2}/confirm`, { token: stockCtrl.token, json: {} })).ok)
      }
      const mixScan2Init = await http.get(`/api/stockcheck/${mixId2}/scan-items`, { token: shiftB.token, headers: shiftBPda.headers() })
      const mixItem2Id = Number(mixScan2Init.data.data.items[0].id)
      const mixLoc2InitFormalVer = mixScan2Init.data.data.scopeLocations.find(l => Number(l.id) === Number(location.id))?.formalVersion
      assert.equal(mixLoc2InitFormalVer, 'empty')

      // 早班先按商品提交 scBox(12) → 成功 200
      const itemCommitFirst = await http.post(`/api/stockcheck/${mixId2}/items/${mixItem2Id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('mix2-item-first') }),
        json: { scans: [{ barcode: scBox.barcode, countedQty: 12 }], expectedFormalVersion: 'empty' },
      })
      assert.ok(itemCommitFirst.ok)

      // 晚班随后拿旧 formalVersion='empty' 按库位只提交 scBox2(1) → 必须 409 FORMAL_SCANS_CHANGED，正式明细保留 12
      const locOverwriteAttemptKey = randomRef('mix2-loc-overwrite')
      const locOverwriteAttempt = await http.post(`/api/stockcheck/${mixId2}/locations/${location.id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': locOverwriteAttemptKey }),
        json: { scans: [{ barcode: scBox2.barcode, countedQty: 1 }], expectedFormalVersion: mixLoc2InitFormalVer },
      })
      assert.equal(locOverwriteAttempt.status, 409, `按商品先交后按库位拿旧版本覆盖必须 409，实得 ${locOverwriteAttempt.status}`)
      assert.equal(locOverwriteAttempt.data?.code, 'FORMAL_SCANS_CHANGED')
      const locOverwriteAttemptReceipt = await http.get(`/api/system/request-status/${locOverwriteAttemptKey}?action=stockcheck.loc-scan`, {
        token: shiftB.token, headers: shiftBPda.headers(),
      })
      assert.equal(locOverwriteAttemptReceipt.data?.data?.status, 'failed', '断网重试冲突后须能查到明确失败，解除待确认')
      for (const expectedFormalVersion of [undefined, '  ']) {
        const legacy = await http.post(`/api/stockcheck/${mixId2}/locations/${location.id}/scan`, {
          token: shiftB.token,
          headers: shiftBPda.headers({ 'X-Request-Key': randomRef('mix2-loc-legacy') }),
          json: { scans: [{ barcode: scBox2.barcode, countedQty: 1 }], expectedFormalVersion },
        })
        assert.equal(legacy.status, 409, '缺少版本的旧客户端不得覆盖已提交的盘点记录')
        assert.equal(legacy.data?.code, 'FORMAL_VERSION_REQUIRED')
      }
      const [[formalStill12]] = await pool.query('SELECT actual_qty FROM inventory_check_items WHERE id = ?', [mixItem2Id])
      assert.equal(Number(formalStill12.actual_qty), 12, '被拒后已提交的 12 米必须完整保留')

      // 晚班刷新看到新 formalVersion 并合并提交两箱 → 成功 200，正式结果 13
      const mixScan2AfterItem = await http.get(`/api/stockcheck/${mixId2}/scan-items`, { token: shiftB.token, headers: shiftBPda.headers() })
      const mixLoc2NewFormalVer = mixScan2AfterItem.data.data.scopeLocations.find(l => Number(l.id) === Number(location.id))?.formalVersion
      assert.notEqual(mixLoc2NewFormalVer, 'empty')
      const locMergedSubmit = await http.post(`/api/stockcheck/${mixId2}/locations/${location.id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('mix2-loc-merged') }),
        json: {
          scans: [{ barcode: scBox.barcode, countedQty: 12 }, { barcode: scBox2.barcode, countedQty: 1 }],
          expectedFormalVersion: mixLoc2NewFormalVer,
        },
      })
      assert.ok(locMergedSubmit.ok)
      const [[formalMerged13]] = await pool.query('SELECT actual_qty FROM inventory_check_items WHERE id = ?', [mixItem2Id])
      assert.equal(Number(formalMerged13.actual_qty), 13, '换序合并提交后正式结果应为两箱合计 13')
      // 核对逐箱扫码人继承：scBox 由早班(warehouseOp)先交、scBox2 由晚班(shiftB)补扫，合并后各箱保留原扫码人
      const [mergedBoxRows] = await pool.query(
        'SELECT container_id, scanned_by, scanned_by_name FROM inventory_check_item_containers WHERE check_item_id = ? ORDER BY container_id ASC',
        [mixItem2Id],
      )
      const scBoxFormal = mergedBoxRows.find(r => Number(r.container_id) === Number(scBox.id))
      const scBox2Formal = mergedBoxRows.find(r => Number(r.container_id) === Number(scBox2.id))
      assert.equal(Number(scBoxFormal.scanned_by), Number(warehouseOp.id), '早班已扫箱合并提交后必须保留早班为扫码人')
      assert.equal(Number(scBox2Formal.scanned_by), Number(shiftB.id), '晚班所扫箱合并提交后必须记录晚班为扫码人')

      // 6.3 串位记录后移库，按商品入口仅更正数量时保留原现场库位、账面库位与 location_mismatch=1
      const beforeMove = await http.get(`/api/stockcheck/${mixId2}/scan-items`, { token: shiftB.token, headers: shiftBPda.headers() })
      const origin = beforeMove.data.data.items[0].scans.find(s => s.containerId === scBox.id)
      for (const expectedScanVersion of [undefined, 'old']) {
        const blindMove = await http.post(`/api/stockcheck/${mixId2}/locations/${loc2Id}/scan`, {
          token: shiftB.token,
          headers: shiftBPda.headers({ 'X-Request-Key': randomRef('blind-move') }),
          json: { scans: [{ barcode: scBox.barcode, countedQty: 10, expectedScanVersion }], expectedFormalVersion: 'empty' },
        })
        assert.equal(blindMove.status, 409, '空库位旧页面不能改写另一库位的已扫箱')
        assert.equal(blindMove.data.code, 'FORMAL_SCANS_CHANGED')
      }
      assert.ok(origin.formalVersion)
      const loc2Submit = await http.post(`/api/stockcheck/${mixId2}/locations/${loc2Id}/scan`, {
        token: shiftB.token,
        headers: shiftBPda.headers({ 'X-Request-Key': randomRef('mix2-loc2-mismatch') }),
        json: { scans: [{ barcode: scBox.barcode, countedQty: 10, expectedScanVersion: origin.formalVersion }], expectedFormalVersion: 'empty' },
      })
      assert.ok(loc2Submit.ok, `按串位库位提交失败: ${JSON.stringify(loc2Submit.data)}`)
      const afterMove = await http.get(`/api/stockcheck/${mixId2}/scan-items`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const dest = afterMove.data.data.scopeLocations.find(l => l.id === loc2Id)
      assert.ok(dest?.formalVersion && dest.formalVersion !== 'empty', '无账面箱的串位库位也须可接续')
      const moveRes = await http.put(`/api/inventory/containers/${scBox.id}/location`, {
        token: shiftB.token,
        headers: shiftBPda.headers(),
        json: { locationId: loc2Id },
      })
      assert.ok(moveRes.ok, `移库至串位库位失败: ${JSON.stringify(moveRes.data)}`)
      const detAfterMove = await http.get(`/api/stockcheck/${mixId2}/scan-items`, { token: warehouseOp.token, headers: warehousePda.headers() })
      const fvAfterMove = detAfterMove.data.data.items[0].formalVersion
      const qtyCorrectAfterMove = await http.post(`/api/stockcheck/${mixId2}/items/${mixItem2Id}/scan`, {
        token: warehouseOp.token,
        headers: warehousePda.headers({ 'X-Request-Key': randomRef('mix2-qty-correct-after-move') }),
        json: { scans: [{ barcode: scBox.barcode, countedQty: 9 }, { barcode: scBox2.barcode, countedQty: 1 }], expectedFormalVersion: fvAfterMove },
      })
      assert.ok(qtyCorrectAfterMove.ok && Number(qtyCorrectAfterMove.data.data.actualQty) === 10)
      const [[preservedAfterMove]] = await pool.query(
        'SELECT counted_qty, scanned_location_id, expected_location_id, location_mismatch FROM inventory_check_item_containers WHERE check_item_id = ? AND container_id = ?',
        [mixItem2Id, Number(scBox.id)],
      )
      assert.equal(Number(preservedAfterMove.counted_qty), 9)
      assert.equal(Number(preservedAfterMove.scanned_location_id), loc2Id, '移库后只改数必须保留现场库位')
      assert.equal(Number(preservedAfterMove.expected_location_id), Number(location.id), '移库后只改数不得改写盘点当时的账面库位')
      assert.equal(Number(preservedAfterMove.location_mismatch), 1, '移库后只改数必须保留原串位标记 1')
      const erpMismatchAfterMove = await http.get(`/api/stockcheck/${mixId2}`, { token: stockCtrl.token })
      assert.ok(
        (erpMismatchAfterMove.data?.data?.mismatchRecords || []).some(m => m.barcode === scBox.barcode && Number(m.expectedLocationId) === Number(location.id) && Number(m.scannedLocationId) === loc2Id),
        '移库后只改数，ERP mismatchRecords 必须仍可见原串位事实',
      )

      // 6.4 实时撤权验证：从库里删掉 pda.warehouse.execute → 同一 JWT 下一次 PDA 请求立即 403
      await pool.query(
        "DELETE FROM sys_role_permissions WHERE role_id = ? AND permission = 'pda.warehouse.execute'",
        [warehouseOpRoleId],
      )
      revokedPdaQual = true
      const afterRevoke = await http.put(`/api/inventory/containers/${boxA.id}/location`, {
        token: warehouseOp.token,
        headers: warehousePda.headers(),
        json: { locationId: location.id },
      })
      assert.equal(afterRevoke.status, 403)
      assert.equal(afterRevoke.data?.code, 'WAREHOUSE_OPERATOR_REQUIRED', `撤销库房作业资格后必须立即 403，实得 ${JSON.stringify(afterRevoke.data)}`)
    }
    log.pass('§6 多 PDA 接续、盘点正式版本锁、同仓只读与实时撤权验证通过')

    log.summary()
  } finally {
    if (revokedPdaQual && warehouseOpRoleId) {
      await pool.query(
        "INSERT IGNORE INTO sys_role_permissions (role_id, permission) VALUES (?, 'pda.warehouse.execute')",
        [warehouseOpRoleId],
      )
    }
    await ctx.close()
    await require('../backend/src/config/db').pool.end()
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n[FAIL] role-segregation-pda smoke failed:', err)
    process.exit(1)
  })
