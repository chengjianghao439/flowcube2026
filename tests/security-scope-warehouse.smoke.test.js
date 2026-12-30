'use strict'
// 合成权限与塑料盒夹具：证明 HTTP/SQL 授权及本段库存守恒，不代表完整库存/资金或PDA真机验收。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { configureTestEnvironment, validateTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const { pool } = require('../backend/src/config/db')
const app = require('../backend/src/app')
const bcrypt = require('../backend/node_modules/bcryptjs')
const { PERMISSIONS: P } = require('../backend/src/constants/permissions')
const { hashToken, DEFAULT_PDA_SCOPES } = require('../backend/src/modules/pda/pda.sessions.service')
const { getReconciliationExportPayload } = require('../backend/src/modules/export/export.service')

test('security scope uses real HTTP authentication and real scoped SQL with owned synthetic records', { timeout: 60000 }, async t => {
  validateTestEnvironment()
  const [[db]] = await pool.query('SELECT DATABASE() AS db')
  assert.equal(db.db, process.env.DB_NAME)
  const ref = 'SS' + crypto.randomBytes(5).toString('hex')
  const owned = { users: [], roles: [], devices: [], warehouses: [], companies: [] }
  let server
  async function insert(sql, params) { const [r] = await pool.query(sql, params); return Number(r.insertId) }
  try {
    const a = await insert('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [ref+'A', ref+'仓A'])
    const b = await insert('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [ref+'B', ref+'仓B'])
    owned.warehouses.push(a, b)
    const password = crypto.randomBytes(20).toString('hex')
    const passwordHash = await bcrypt.hash(password, 4)
    async function user(suffix, permissions, warehouseIds, existingRoleId) {
      const roleId = existingRoleId || await insert('INSERT INTO sys_roles (code,name) VALUES (?,?)', [ref+suffix, ref+suffix])
      if (!existingRoleId) {
        owned.roles.push(roleId)
        await pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES ?', [permissions.map(p => [roleId, p])])
      }
      const id = await insert('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)', [ref+suffix, passwordHash, ref+suffix, roleId, ref+suffix]); owned.users.push(id)
      await pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES ?', [warehouseIds.map(w => [id, w])])
      return { id, username: ref+suffix }
    }
    const perms = [P.DASHBOARD_VIEW, P.PRODUCT_VIEW, P.INVENTORY_CONTAINER_SPLIT, P.SALE_ORDER_VIEW, P.PURCHASE_ORDER_VIEW, P.RETURN_ORDER_VIEW, P.RETURN_ORDER_EXECUTE, P.WAREHOUSE_TASK_VIEW, P.WAREHOUSE_TASK_PACK, P.STOCKCHECK_VIEW, P.STOCKCHECK_UPDATE, P.FINANCE_EXPENSE_VIEW, P.APPROVAL_TASK_VIEW, P.INVOICE_VIEW, P.REPORT_VIEW]
    const scoped = await user('S', [...perms, P.PDA_WAREHOUSE_EXECUTE, P.INVOICE_MANAGE], [a])
    const multi = await user('M', [...perms, P.PDA_WAREHOUSE_EXECUTE, P.INVOICE_MANAGE, P.RETURN_ORDER_CREATE], [a,b])
    const [[role]] = await pool.query("SELECT id FROM sys_roles WHERE code='preset_warehouse_reviewer' AND is_system=1")
    assert.ok(role?.id)
    const reviewer = await user('R', [], [a,b], role.id)
    const author = await user('CR', [P.INVENTORY_ADJUST, P.STOCKCHECK_CREATE], [a, b])
    const dashboard = await user('D', [P.DASHBOARD_VIEW], [a])
    const invoiceReaderB = await user('IB', [P.INVOICE_VIEW], [b])
    const noticeRights = [P.DASHBOARD_VIEW, P.INBOUND_ORDER_VIEW, P.PRINT_JOB_VIEW, P.PICKING_WAVE_VIEW, P.SALE_ORDER_VIEW]
    const noticeA = await user('NA', noticeRights, [a])
    const noticeBoth = await user('NAB', noticeRights, [a, b])
    const printOnly = await user('NP', [P.DASHBOARD_VIEW, P.PRINT_JOB_VIEW], [a])
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    const base = `http://127.0.0.1:${server.address().port}`
    async function req(method, url, u, body, pda, extra = {}) {
      const response = await fetch(base+url, { method, headers: { 'Content-Type': 'application/json', ...(u?.token ? { Authorization: `Bearer ${u.token}` } : {}), ...(pda ? { 'X-Client': 'pda', 'X-PDA-Session': pda } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) })
      return { status: response.status, body: await response.json() }
    }
    for (const u of [scoped,multi,dashboard,reviewer,invoiceReaderB,noticeA,noticeBoth,printOnly,author]) {
      const login = await req('POST', '/api/auth/login', null, { username: u.username, password })
      assert.equal(login.status, 200); assert.ok(login.body.data.token); u.token = login.body.data.token
    }
    async function device(u, warehouseId, suffix) {
      const token = crypto.randomBytes(32).toString('hex')
      const id = await insert('INSERT INTO pda_devices (device_code,secret_hash,warehouse_id,status) VALUES (?,?,?,?)', [ref+suffix, passwordHash, warehouseId, 'active']); owned.devices.push(id)
      await pool.query('INSERT INTO pda_device_sessions (device_id,user_id,session_token_hash,scopes,warehouse_id,expires_at) VALUES (?,?,?,?,?,DATE_ADD(NOW(), INTERVAL 1 HOUR))', [id,u.id,hashToken(token),JSON.stringify(DEFAULT_PDA_SCOPES),warehouseId])
      return token
    }
    const scopedA = await device(scoped,a,'SA'), scopedB = await device(scoped,b,'SB'), unbound = await device(scoped,null,'SU'), multiA = await device(multi,a,'MA')
    const reviewerA = await device(reviewer, a, 'RA')
    const product = await insert("INSERT INTO product_items (code,name,unit) VALUES (?,?,'个')", [ref,ref+'商品'])
    const customer = await insert('INSERT INTO sale_customers (code,name) VALUES (?,?)', [ref,ref+'客户'])
    await t.test('同一客户并发新增常用地址时不能突破上限', child =>
      require('./helpers/customer-address-checks').checkLimit(child, pool, customer))
    await t.test('地址在等锁前失效不能清空其他默认地址', async child => {
      const otherCustomer = await insert('INSERT INTO sale_customers (code,name) VALUES (?,?)', [ref+'ADDR',ref+'第二客户'])
      await require('./helpers/customer-address-checks').checkConcurrentDeletion(child, pool, otherCustomer)
    })
    const supplier = await insert('INSERT INTO supply_suppliers (code,name) VALUES (?,?)', [ref,ref+'供应商'])
    async function sale(warehouseId,suffix) {
      return insert('INSERT INTO sale_orders (order_no,customer_id,customer_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,?,?,?,?,?)', [ref+suffix,customer,ref,warehouseId,ref,scoped.id,ref])
    }
    const saleA = await sale(a,'SA'), saleB = await sale(b,'SB')
    const purchaseA = await insert('INSERT INTO purchase_orders (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,?,?,?,?,?)', [ref+'PA',supplier,ref,a,ref,scoped.id,ref])
    const purchaseB = await insert('INSERT INTO purchase_orders (order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,?,?,?,?,?)', [ref+'PB',supplier,ref,b,ref,scoped.id,ref])
    async function task(warehouseId,suffix) { return insert('INSERT INTO warehouse_tasks (task_no,customer_name,warehouse_id,warehouse_name,status) VALUES (?,?,?,?,5)', [ref+suffix,ref,warehouseId,ref]) }
    const taskA = await task(a,'TA'), taskB = await task(b,'TB')
    await pool.query('INSERT INTO packages (barcode,warehouse_task_id) VALUES (?,?),(?,?)', [ref+'LA',taskA,ref+'LB',taskB])
    assert.equal((await req('GET', `/api/packages?taskId=${taskA}`, scoped)).status, 200)
    assert.equal((await req('GET', `/api/packages?taskId=${taskB}`, scoped)).status, 403)
    assert.equal((await req('GET', `/api/packages/barcode/${ref}LB`, scoped)).status, 403)
    // 普通岗位即使误配了装箱权限也不能建箱。另用真正的复核员校验设备仓，避免前置拒绝掩盖越仓。
    const deniedPack = await req('POST', '/api/packages', multi, { warehouseTaskId: taskB }, multiA)
    assert.equal(deniedPack.status, 403)
    assert.equal(deniedPack.body.code, 'PERMISSION_DENIED')
    const wrongDevice = await req('POST', '/api/packages', reviewer, { warehouseTaskId: taskB }, reviewerA)
    assert.equal(wrongDevice.status, 403)
    assert.equal(wrongDevice.body.code, 'PDA_WAREHOUSE_MISMATCH')
    const returnB = await insert('INSERT INTO return_tasks (task_no,return_type,return_id,return_no,warehouse_id,status,submitted_at) VALUES (?,?,?,?,?,3,NOW())', [ref+'RT','sale',0,ref,b])
    assert.equal((await req('GET', '/api/return-tasks/pda', scoped, undefined, scopedB)).status, 403)
    assert.equal((await req('GET', '/api/return-tasks/pda', scoped, undefined, unbound)).status, 403)
    assert.equal((await req('POST', `/api/return-tasks/${returnB}/receive`, scoped, { productId: product, packages: [{ qty: 1 }] }, scopedB)).status, 403)
    assert.equal((await req('POST', `/api/return-tasks/${returnB}/check`, scoped, { productId: product, passedQty: 1 }, scopedB)).status, 403)
    const checkB = await insert('INSERT INTO inventory_checks (check_no,warehouse_id,warehouse_name,operator_id,operator_name) VALUES (?,?,?,?,?)', [ref+'IC',b,ref,scoped.id,ref])
    const wrongCount = await req('POST', `/api/stockcheck/${checkB}/items/1/scan`, multi, { scans: [] }, multiA, { 'X-Request-Key': ref+'scan' })
    assert.equal(wrongCount.status, 403)
    assert.equal(wrongCount.body.code, 'PDA_WAREHOUSE_MISMATCH')
    const ownExpense = await insert('INSERT INTO expense_claims (claim_no,applicant_id,applicant_name,title) VALUES (?,?,?,?)', [ref+'E1',scoped.id,ref,ref])
    const otherExpense = await insert('INSERT INTO expense_claims (claim_no,applicant_id,applicant_name,title) VALUES (?,?,?,?)', [ref+'E2',multi.id,ref,ref])
    assert.equal((await req('GET', `/api/approvals/biz/expense_claim/${ownExpense}`, scoped)).status, 200)
    assert.equal((await req('GET', `/api/approvals/biz/expense_claim/${otherExpense}`, scoped)).status, 403)
    for (const suffix of ['C1','C2']) owned.companies.push(await insert('INSERT INTO acct_companies (code,name) VALUES (?,?)', [ref+suffix,ref+suffix]))
    const invoices = []
    for (let i=0;i<2;i++) invoices.push(await insert('INSERT INTO fin_invoices (invoice_type,invoice_no,party_name,invoice_date,company_id) VALUES (2,?,?,CURDATE(),?)', [ref+'I'+i,ref,owned.companies[i]]))
    const searchDash = await req('GET', `/api/search?q=${ref}`, dashboard)
    assert.equal(searchDash.status, 200); assert.equal(searchDash.body.data.length, 0)
    const searchExpense = await req('GET', `/api/search?q=${ref}&type=expense`, scoped)
    assert.deepEqual(searchExpense.body.data.map(r=>r.id), [ownExpense])
    const searchInvoice = await req('GET', `/api/search?q=${ref}&type=invoice`, scoped, undefined, undefined, { 'X-Company-Id': String(owned.companies[0]) })
    assert.deepEqual(searchInvoice.body.data.map(r=>r.id), [invoices[0]])
    const searchSale = await req('GET', `/api/search?q=${ref}&type=sale`, scoped)
    assert.deepEqual(searchSale.body.data.map(r=>r.id), [saleA])
    const payments = []
    for (const [type,orderId,suffix,amount] of [[1,purchaseA,'PA',10],[1,purchaseB,'PB',20],[2,saleA,'SA',30],[2,saleB,'SB',40],[2,null,'MAN',50]]) {
      payments.push(await insert('INSERT INTO payment_records (type,order_id,order_no,party_name,total_amount,balance,settlement_type) VALUES (?,?,?,?,?,?,2)', [type,orderId,ref+suffix,ref,amount,amount]))
    }
    for (const [type,id,amount] of [[1,payments[0],10],[2,payments[2],30]]) {
      const report = await req('GET', `/api/reports/reconciliation?type=${type}&keyword=${ref}`, scoped)
      assert.equal(report.status, 200)
      assert.deepEqual(report.body.data.list.map(r=>r.id),[id]); assert.equal(report.body.data.pagination.total,1); assert.equal(report.body.data.summary.totalAmount,amount)
      const exported = await getReconciliationExportPayload({ type, keyword: ref, scopeWarehouseIds: [a] })
      assert.equal(exported.rows.length,1); assert.equal(exported.rows[0].totalAmount,amount)
    }
    const empty = await getReconciliationExportPayload({ type: 2, keyword: ref, scopeWarehouseIds: [] })
    assert.equal(empty.rows.length,0)
    await checkInvoiceScope({ t, req, insert, sale, saleA, saleB, purchaseB, scoped, multi, invoiceReaderB, ref, a, b, product, company: owned.companies[0] })
    await checkOrderReceipts({ t, req, insert, sale, task, multi, multiA, ref, a, b, product, customer, supplier })
    await t.test('原作业回执按实际资源和作业方向复核账号、当前设备及改仓', () =>
      checkWorkReceipts({ req, insert, multi, multiA, multiB: () => device(multi, b, 'MB'), scoped, ref, a, b, product, taskB, returnB, checkB }))
    // 拒绝的PDA写没有创造包裹、盘点扫码或退货容器。
    const [[counts]] = await pool.query('SELECT (SELECT COUNT(*) FROM packages WHERE warehouse_task_id=?) AS packages, (SELECT COUNT(*) FROM inventory_containers WHERE source_ref_type=? AND source_ref_id=?) AS containers', [taskB,'sale_return',returnB])
    assert.equal(Number(counts.packages),1); assert.equal(Number(counts.containers),0)

    // 塑料盒新增作业的真实 HTTP/SQL 闭环：只使用本轮独占商品/仓/容器，不复用历史库名。
    const boxResponse = await req('POST', '/api/plastic-boxes', scoped, { productId: product, warehouseId: a })
    assert.equal(boxResponse.status, 201, JSON.stringify(boxResponse.body))
    const boxId = Number(boxResponse.body.data.id)
    assert.ok(boxId > 0)
    const sourceId = await insert(
      'INSERT INTO inventory_containers (barcode,container_type,product_id,warehouse_id,initial_qty,remaining_qty,status,unit) VALUES (?,1,?,?,10,10,1,?)',
      ['I'+ref,product,a,'个'],
    )
    // 夹具也走唯一合法库存缓存入口；不直接 UPDATE inventory_stock.quantity。
    const { lockStockDimension, syncStockFromContainers } = require('../backend/src/engine/containerEngine')
    const seed = await pool.getConnection()
    try {
      await seed.beginTransaction(); await lockStockDimension(seed, product, a)
      await syncStockFromContainers(seed, product, a); await seed.commit()
    } catch (error) { await seed.rollback(); throw error } finally { seed.release() }
    async function plasticFacts() {
      const [containers] = await pool.query('SELECT id,remaining_qty,status FROM inventory_containers WHERE product_id=? ORDER BY id', [product])
      const [[stock]] = await pool.query('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?', [product,a])
      const [[logs]] = await pool.query('SELECT COUNT(*) AS total FROM inventory_logs WHERE product_id=?', [product])
      const [[prints]] = await pool.query('SELECT COUNT(*) AS total FROM print_jobs WHERE created_by=?', [scoped.id])
      const [[receipts]] = await pool.query('SELECT COUNT(*) AS total FROM operation_requests WHERE user_id=? AND action IN (?,?)', [scoped.id,`plastic_box.fill.${boxId}`,`plastic_box.repack.${boxId}`])
      return { containers, stock, logs, prints, receipts }
    }
    async function plasticDenied(path, body, pda, requestKey, code) {
      const before = await plasticFacts()
      const response = await req('POST', path, scoped, body, pda, { 'X-Request-Key': requestKey })
      assert.equal(response.status, 403, JSON.stringify(response.body))
      if (code) assert.equal(response.body.code, code)
      assert.deepEqual(await plasticFacts(), before, '拒绝不得改变库存/流水/打印或幂等回执')
    }
    async function plasticStatus(requestKey, action, pda, extra = {}) {
      return req('GET', `/api/system/request-status/${encodeURIComponent(requestKey)}?action=${encodeURIComponent(action)}`, scoped, undefined, pda, extra)
    }
    async function plasticStatusDenied(requestKey, action, pda, code, extra = {}) {
      const before = await plasticFacts()
      const response = await plasticStatus(requestKey, action, pda, extra)
      assert.equal(response.status,403,JSON.stringify(response.body)); assert.equal(response.body.code,code)
      assert.deepEqual(await plasticFacts(),before,'本人回执GET不得改业务事实或补打')
    }
    const fillPath = `/api/plastic-boxes/${boxId}/fill`, fillBody = { sourceContainerId: sourceId, expectedSourceQty: 10 }, fillKey = ref+'fill'
    await plasticDenied(fillPath, fillBody, unbound, fillKey, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    await plasticDenied(fillPath, fillBody, scopedB, fillKey, 'PDA_WAREHOUSE_MISMATCH')
    const fill = await req('POST', fillPath, scoped, fillBody, scopedA, { 'X-Request-Key': fillKey })
    assert.equal(fill.status, 200, JSON.stringify(fill.body))
    const filledFacts = await plasticFacts()
    assert.equal(Number(filledFacts.containers.find(row => row.id === sourceId).remaining_qty), 0)
    assert.equal(Number(filledFacts.containers.find(row => row.id === boxId).remaining_qty), 10)
    assert.equal(Number(filledFacts.stock.quantity), 10)
    const fillReplay = await req('POST', fillPath, scoped, fillBody, scopedA, { 'X-Request-Key': fillKey })
    assert.equal(fillReplay.status, 200); assert.deepEqual(fillReplay.body.data, fill.body.data)
    assert.deepEqual(await plasticFacts(), filledFacts)
    await plasticDenied(fillPath, fillBody, unbound, fillKey, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    await plasticDenied(fillPath, fillBody, scopedB, fillKey, 'PDA_WAREHOUSE_MISMATCH')
    const repackPath = `/api/plastic-boxes/${boxId}/repack`, repackBody = { items: [2,3] }, repackKey = ref+'repack'
    await plasticDenied(repackPath, repackBody, unbound, repackKey, 'PDA_DEVICE_WAREHOUSE_REQUIRED')
    await plasticDenied(repackPath, repackBody, scopedB, repackKey, 'PDA_WAREHOUSE_MISMATCH')
    const repack = await req('POST', repackPath, scoped, repackBody, scopedA, { 'X-Request-Key': repackKey })
    assert.equal(repack.status, 200, JSON.stringify(repack.body)); assert.equal(repack.body.data.created.length,2)
    assert.equal(Number(repack.body.data.boxRemainingAfter),5)
    const repackedFacts = await plasticFacts()
    assert.equal(Number(repackedFacts.containers.find(row => row.id === boxId).remaining_qty),5)
    assert.equal(Number(repackedFacts.stock.quantity),5)
    const repackedCreated = repackedFacts.containers.filter(row => ![sourceId,boxId].includes(row.id))
    assert.equal(repackedCreated.length,2)
    assert.equal(repackedCreated.reduce((s, r) => s + Number(r.remaining_qty), 0), 5)
    const repackReplay = await req('POST', repackPath, scoped, repackBody, scopedA, { 'X-Request-Key': repackKey })
    assert.equal(repackReplay.status,200); assert.deepEqual(repackReplay.body.data,repack.body.data)
    assert.deepEqual(await plasticFacts(),repackedFacts)
    await plasticDenied(repackPath,repackBody,unbound,repackKey,'PDA_DEVICE_WAREHOUSE_REQUIRED')
    await plasticDenied(repackPath,repackBody,scopedB,repackKey,'PDA_WAREHOUSE_MISMATCH')
    // 查询保留本人auth-only；撤执行权不妨碍核对，已知领域仍核票据与原流水仓。
    await pool.query('DELETE FROM sys_role_permissions WHERE role_id=(SELECT role_id FROM sys_users WHERE id=?) AND permission=?', [scoped.id,P.INVENTORY_CONTAINER_SPLIT])
    for (const [kind,key,result] of [['fill',fillKey,fill.body.data],['repack',repackKey,repack.body.data]]) {
      for (const action of [`plastic_box.${kind}.${boxId}`,`plastic_box.${kind}`,'plastic_box']) {
        const before = await plasticFacts()
        for (const pda of [undefined,scopedA]) {
          const status = await plasticStatus(key,action,pda)
          assert.equal(status.status,200,JSON.stringify(status.body)); assert.equal(status.body.data.status,'success')
          assert.deepEqual(status.body.data.data,result)
        }
        assert.deepEqual(await plasticFacts(),before)
        await plasticStatusDenied(key,action,undefined,'PDA_SESSION_REQUIRED',{'X-Client':'pda'})
        await plasticStatusDenied(key,action,unbound,'PDA_DEVICE_WAREHOUSE_REQUIRED')
        await plasticStatusDenied(key,action,scopedB,'PDA_WAREHOUSE_MISMATCH')
      }
    }
    await pool.query('INSERT INTO sys_role_permissions (role_id,permission) SELECT role_id,? FROM sys_users WHERE id=?', [P.INVENTORY_CONTAINER_SPLIT,scoped.id])
    await pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=? AND warehouse_id=?', [b,scoped.id,a])
    await plasticDenied(fillPath,fillBody,scopedA,fillKey,'WAREHOUSE_SCOPE_DENIED')
    await plasticDenied(repackPath,repackBody,scopedA,repackKey,'WAREHOUSE_SCOPE_DENIED')
    for (const [kind,key] of [['fill',fillKey],['repack',repackKey]]) {
      for (const action of [`plastic_box.${kind}.${boxId}`,'plastic_box']) {
        await plasticStatusDenied(key,action,undefined,'WAREHOUSE_SCOPE_DENIED')
        await plasticStatusDenied(key,action,scopedA,'WAREHOUSE_SCOPE_DENIED')
      }
    }
    await pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=? AND warehouse_id=?', [a,scoped.id,b])
    await t.test('移库与拆合箱真实写入、配置和原始打印历史回执按原仓及设备复查', () =>
      require('./helpers/case-receipt-checks')({ pool, req, insert, scoped, scopedA, scopedB, multi, ref, a, b, product }))
    await t.test('配送回执及销售、授信、计划和履约历史记录按当前权限与原单复核', () =>
      require('./helpers/document-receipt-checks')({ pool, req, insert, sale, multi, scoped, ref, a, b, product, customer }))
    await t.test('退款创建丢回包后同键仅占一次额度，查回按当前权限、原单和行仓复核', () =>
      require('./helpers/refund-receipt-checks')({ pool, req, insert, sale, multi, scoped, ref, a, b, product }))
    await checkNotificationTargets({ t, req, insert, sale, task, noticeA, noticeBoth, printOnly, ref, a, b, product })
    await t.test('其他出库与拣货异常转盘点直接重试按原单复核仓库', child =>
      require('./helpers/warehouseCreateReplay')({ t: child, pool, req, insert, task, author, ref, a, b, product }))
  } finally {
    if (server) await new Promise((resolve,reject) => { server.close(e => e ? reject(e) : resolve()); server.closeAllConnections() })
    // 精确自有资源收尾；交易/授权夹具保留作审计，不清理共享表。
    try {
      if (owned.devices.length) { await pool.query('DELETE FROM pda_device_sessions WHERE device_id IN (?)', [owned.devices]); await pool.query("UPDATE pda_devices SET status='disabled' WHERE id IN (?)", [owned.devices]) }
      if (owned.users.length) await pool.query('UPDATE sys_users SET is_active=0 WHERE id IN (?)', [owned.users])
      if (owned.roles.length) await pool.query('DELETE FROM sys_role_permissions WHERE role_id IN (?)', [owned.roles])
    } finally { await pool.end() }
  }
})

async function checkNotificationTargets({ t, req, insert, sale, task, noticeA, noticeBoth, printOnly, ref, a, b, product }) {
  const notices = async u => {
    const result = await req('GET', '/api/notifications', u)
    assert.equal(result.status, 200)
    return result.body.data
  }
  const link = (r, code) => r.items.find(item => item.code === code)?.path
  const before = await notices(noticeA), all = await notices(noticeBoth)
  const mixed = await sale(a, 'NS')
  await insert("INSERT INTO sale_order_items(order_id,warehouse_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES (?,?,?,?,?,'个',1,10,10)",
    [mixed, b, product, ref, ref])
  const receive = (wh, suffix) => insert('INSERT INTO inbound_tasks(task_no,warehouse_id,status) VALUES(?,?,3)', [ref + suffix, wh])
  const local = await receive(a, 'NI'), foreign = await receive(b, 'NJ')
  const box = (taskId, suffix, transfer = null) => insert(
    `INSERT INTO inventory_containers(barcode,product_id,warehouse_id,initial_qty,remaining_qty,status,unit,inbound_task_id,transfer_order_id,putaway_deadline_at)
     VALUES (?,?,?,1,1,4,'个',?,?,DATE_SUB(NOW(),INTERVAL 1 HOUR))`, [ref + suffix, product, a, taskId, transfer])
  const transit = await box(foreign, 'NT', 71)
  const wrong = await box(foreign, 'NW')
  const print = (wh, refId, status, pkg = false) => insert(
    `INSERT INTO print_jobs(warehouse_id,job_type,title,content,ref_type,ref_id,status) VALUES(?,?,'合成标签','synthetic',?,?,?)`,
    [wh, pkg ? 'package_label' : 'container_label', pkg ? 'package' : 'inventory_container', refId, status])
  await print(a, transit, 3)
  await print(a, wrong, 3)
  const first = await notices(noticeA)
  await t.test('销售待处理按整单仓库计算，收货角色能见本仓待处理', async () => {
    assert.equal(first.counts.pendingSale, before.counts.pendingSale)
    assert.equal(first.counts.pendingInbound, before.counts.pendingInbound + 1)
    const both = await notices(noticeBoth)
    assert.equal(both.counts.pendingSale, all.counts.pendingSale + 1)
    assert.equal(both.counts.pendingInbound, all.counts.pendingInbound + 2)
    assert.equal((await notices(printOnly)).counts.pendingInbound, 0)
  })
  await t.test('调拨在途和错接收货不产生上架超时，打印失败历史保留但不引往他仓任务', async () => {
    assert.equal(first.counts.overdueInboundPutaway, before.counts.overdueInboundPutaway)
    assert.equal(first.counts.inboundPrintFailures, before.counts.inboundPrintFailures)
    assert.equal(first.counts.failedPrintJobs, before.counts.failedPrintJobs + 2)
    assert.equal((await notices(noticeBoth)).counts.overdueInboundPutaway, all.counts.overdueInboundPutaway)
    assert.ok(!JSON.stringify(first.items).includes('inboundTaskId=' + foreign))
  })
  const visible = await box(local, 'NL')
  await print(a, visible, 3)
  await print(b, visible, 2)
  await t.test('同一条码他仓成功记录不消除本次失败，本仓成功后收起', async () => {
    const current = await notices(noticeA)
    assert.equal(current.counts.inboundPrintFailures, before.counts.inboundPrintFailures + 1)
    assert.equal(current.counts.failedPrintJobs, before.counts.failedPrintJobs + 3)
    assert.equal(current.counts.overdueInboundPutaway, before.counts.overdueInboundPutaway + 1)
    assert.ok(link(current, 'INBOUND_PRINT_FAILED').endsWith('inboundTaskId=' + local))
    assert.ok(link(current, 'INBOUND_PUTAWAY_TIMEOUT').includes('/inbound-tasks/' + local + '?'))
    await print(a, visible, 2)
    assert.equal((await notices(noticeA)).counts.inboundPrintFailures, before.counts.inboundPrintFailures)
  })
  const job = await task(a, 'NWV')
  const pkg = await insert('INSERT INTO packages(barcode,warehouse_task_id,status) VALUES(?,?,2)', [ref + 'PK', job])
  const wave = await insert('INSERT INTO picking_waves(wave_no,warehouse_id,status) VALUES(?,?,4)', [ref + 'NW', a])
  await insert('INSERT INTO picking_wave_tasks(wave_id,task_id) VALUES(?,?)', [wave, job])
  await print(a, pkg, 3, true)
  await t.test('有波次权限且同仓才跳到具体批次，打印岗位留在出库补打', async () => {
    const fallback = '/settings/barcode-print-query?category=outbound&status=failed'
    const code = 'OUTBOUND_PRINT_FAILED'
    assert.equal(link(await notices(printOnly), code), fallback)
    assert.equal(link(await notices(noticeA), code), '/picking-waves?waveId=' + wave + '&focus=print-closure')
    await pool.query('UPDATE picking_waves SET warehouse_id=? WHERE id=?', [b, wave])
    assert.equal(link(await notices(noticeA), code), fallback)
    await pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?', [b, job])
    assert.equal((await notices(noticeA)).counts.outboundPrintFailures, before.counts.outboundPrintFailures)
  })
}

async function checkWorkReceipts({ req, insert, multi, multiA, multiB, scoped, ref, a, b, product, taskB, returnB, checkB }) {
  const { STATUS } = require('../backend/src/utils/operationRequest')
  const sessionB = await multiB()
  const get = (u, key, action, device) => req('GET', '/api/system/request-status/' + key + '?action=' + encodeURIComponent(action), u, undefined, device)
  const inbound = await insert('INSERT INTO inbound_tasks(task_no, warehouse_id) VALUES(?,?)', [ref + 'IN', b])
  const batch = await insert('INSERT INTO stock_init_batches(batch_no, warehouse_id) VALUES(?,?)', [ref + 'INIT', b])
  const item = await insert('INSERT INTO stock_init_items(batch_id, row_index, product_id, target_qty) VALUES(?,1,?,3)', [batch, product])
  const outbound = await insert('INSERT INTO stock_outbound_orders(order_no, warehouse_id) VALUES(?,?)', [ref + 'OUT', b])
  const line = await insert('INSERT INTO warehouse_task_items(task_id, product_id, product_code, product_name, unit, required_qty) VALUES(?,?,?,?,?,3)', [taskB, product, ref, ref, '个'])
  const shortage = await insert('INSERT INTO warehouse_task_shortages(task_id, task_no, task_item_id, warehouse_id, product_id, required_qty, picked_qty, shortage_qty) VALUES(?,?,?,?,?,3,1,2)', [taskB, ref+'TB', line, b, product])
  const transfer = await insert('INSERT INTO transfer_orders(order_no, from_warehouse_id, from_warehouse_name, to_warehouse_id, to_warehouse_name, operator_id, operator_name) VALUES(?,?,?,?,?,?,?)', [ref+'TRANS',a,ref+'仓A',b,ref+'仓B', multi.id, ref])
  const cases = [
    ['stock_init.verify', 'stock_init_item', item, { itemId: item, batchId: batch }],
    ['stock_init.complete', 'stock_init_batch', batch, { id: batch }],
    ...['receive','putaway'].map(v => ['inbound.' + v, 'inbound_task', inbound, { taskId: inbound }]),
    ...['receive','check','putaway'].map(v => ['return.' + v, 'return_task', returnB, { taskId: returnB }]),
    ...['pick','check','cancel-return','cancel-return-box'].map(v => ['scan-log.' + v, 'warehouse_task', taskB, { id: taskB+10 }]),
    ...['check-done','pack-done','ready-to-ship','ship','sort','assignSortingBin'].map(v => ['warehouse.' + v, 'warehouse_task', taskB, { taskId: taskB }]),
    ['warehouse.autoAssignSortingBins', 'warehouse', b, { assignedCount: 1 }],
    ['warehouse.shortage-report', 'warehouse_task', taskB, { taskId: taskB, id: shortage }],
    ['warehouse.shortage-dismiss', 'warehouse_task_shortage', shortage, { taskId: taskB, id: shortage }],
    ['shortage.to-stockcheck-draft', 'stockcheck', checkB, { stockcheckId: checkB }, 'abcdef1234567890'],
    ['stock_outbound.create', 'stock_outbound_order', outbound, { id: outbound }, '0011223344556677'],
    ['stock_outbound.execute', 'stock_outbound_order', outbound, { id: outbound }],
    ...['scanOut','scanIn','discrepancy.report','discrepancy.execute'].map(v => ['transfer.' + v, 'transfer_order', transfer, { transferId: transfer }]),
  ]
  assert.equal(cases.length, 27)
  const records = cases.map(([action, type, id, data, suffix], i) => ({
    key: ref + 'WORK' + i, type, id, data, action, stored: action + '.' + (suffix ?? id),
    from: action === 'transfer.scanOut', prefix: action.split('.')[0],
  }))
  await pool.query('INSERT INTO operation_requests(request_key, action, user_id, status, response_json, resource_type, resource_id) VALUES ?', [
    records.map(r => [r.key, r.stored, multi.id, STATUS.SUCCESS, JSON.stringify(r.data), r.type, r.id]),
  ])
  const first = records[0]
  assert.equal((await get(scoped, first.key, first.action)).body.data.status, 'not_found')
  for (const r of records) {
    const same = await get(multi, r.key, r.action, r.from ? multiA : sessionB)
    assert.equal(same.status, 200, r.action + ' ' + same.body.code)
    assert.deepEqual(same.body.data.data, r.data, r.action)
    const wrong = await get(multi, r.key, r.prefix, r.from ? sessionB : multiA)
    assert.equal(wrong.status, 403, r.action)
    assert.equal(wrong.body.code, 'PDA_WAREHOUSE_MISMATCH', r.action)
    assert.ok(!wrong.body.data?.data)
  }
  await pool.query('DELETE FROM user_warehouse_scope WHERE warehouse_id=? AND user_id=?', [b, multi.id])
  try {
    for (const r of records) {
      const current = await get(multi, r.key, r.stored)
      if (r.from) assert.deepEqual(current.body.data.data, r.data)
      else {
        assert.equal(current.status, 403, r.action)
        assert.equal(current.body.code, 'WAREHOUSE_SCOPE_DENIED', r.action)
        assert.ok(!current.body.data?.data)
      }
    }
  } finally {
    await pool.query('INSERT INTO user_warehouse_scope(user_id, warehouse_id) VALUES(?,?)', [multi.id, b])
  }
  assert.deepEqual((await get(multi, first.key, first.action)).body.data.data, first.data)
  await pool.query('UPDATE operation_requests SET action=? WHERE user_id=? AND request_key=?', [first.action, multi.id, first.key])
  assert.equal((await get(multi, first.key, first.action, multiA)).status, 403)
  assert.deepEqual((await get(multi, first.key, first.action, sessionB)).body.data.data, first.data)
  await pool.query('UPDATE operation_requests SET resource_type=? WHERE user_id=? AND request_key=?', ['warehouse_task', multi.id, first.key])
  assert.equal((await get(multi, first.key, first.action, sessionB)).body.code, 'WAREHOUSE_WORK_RECEIPT_INVALID')
}

async function checkOrderReceipts({ t, req, insert, sale, task, multi, multiA, ref, a, b, product, customer, supplier }) {
  const { STATUS } = require('../backend/src/utils/operationRequest')
  const result = (key, action, device) => req('GET', '/api/system/request-status/' + key + '?action=' + action, multi, undefined, device)
  const item = { productId: product, productName: ref + '商品', productCode: ref, unit: '个', quantity: 1, unitPrice: 6 }
  const create = (kind, key, body) => req('POST', '/api/returns/' + kind, multi, body, null, { 'X-Request-Key': key })
  const narrow = () => pool.query('DELETE FROM user_warehouse_scope WHERE warehouse_id=? AND user_id=?', [b, multi.id])
  const restore = () => pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES(?,?)', [multi.id, b])
  for (const kind of ['sale', 'purchase']) {
    await t.test(kind + ' 实际创建、并发同键、业务锁忙及收窄后本人宽查询', async () => {
      const key = ref + kind
      const action = kind + 'Return.create'
      const party = kind === 'sale' ? { customerId: customer, customerName: ref } : { supplierId: supplier, supplierName: ref }
      const body = { ...party, warehouseId: b, warehouseName: ref + '仓B', items: [item] }
      const pair = await Promise.all([create(kind, key, body), create(kind, key, body)])
      for (const r of pair) assert.ok([200,201].includes(r.status), kind + ' ' + r.status + ' ' + r.body.code)
      const { id, returnNo } = pair[0].body.data
      assert.ok(id && returnNo)
      assert.equal(pair[1].body.data.id, id)
      assert.equal((await result(key, action)).body.data.data.id, id)
      const sql = kind === 'sale' ? 'SELECT id FROM sale_returns WHERE id=? FOR UPDATE' : 'SELECT id FROM purchase_returns WHERE id=? FOR UPDATE'
      const other = await pool.getConnection()
      try {
        await other.beginTransaction()
        await other.query(sql, [id])
        const busy = await create(kind, key, body)
        assert.equal(busy.status, 409)
        assert.equal(busy.body.code, 'REQUEST_IN_PROGRESS')
      } finally {
        await other.rollback()
        other.release()
      }
      assert.equal((await create(kind, key, body)).body.data.id, id)
      if (kind === 'sale') {
        const conflict = await create(kind, key + '-bad', { ...body, items: [{ ...item, sourceItemId: 1 }] })
        assert.equal(conflict.status, 409)
        assert.equal(conflict.body.code, 'SALE_RETURN_SOURCE_INVALID')
      }
      const [updated] = await pool.query('UPDATE operation_requests SET action=? WHERE request_key=? AND user_id=?', [action, key, multi.id])
      assert.equal(updated.affectedRows, 1)
      assert.equal((await create(kind, key, body)).body.data.id, id)
      await narrow()
      try {
        const denied = await create(kind, key, { ...body, warehouseId: a, warehouseName: ref + '仓A' })
        assert.equal(denied.status, 403)
        for (const requested of [action, kind + 'Return']) assert.equal((await result(key, requested)).status, 403)
      } finally { await restore() }
      assert.equal((await result(key, action)).body.data.data.returnNo, returnNo)
    })
  }
  await t.test('原改单回执同时核对仓库、任务归属与现场回报设备仓', async () => {
    const order = await sale(b, 'MR'), job = await task(b, 'MJ')
    await pool.query('UPDATE warehouse_tasks SET sale_order_id=? WHERE id=?', [order, job])
    const id = await insert(
      "INSERT INTO sale_order_adjustment_requests (request_no,sale_order_id,sale_order_no,warehouse_task_id,warehouse_id,payload_json,diff_snapshot_json) VALUES (?,?,?,?,?,'{}','{}')",
      [ref + 'MD', order, ref + 'MR', job, b],
    )
    const data = { id, warehouseTaskId: job, saleOrderId: order, warehouseId: b, requestNo: ref + 'MD' }
    for (const action of ['warehouse.adjustment-request.report-intercept', 'sale.adjustment-request.confirm', 'sale.adjustment-request.cancel', 'sale.adjustment-request.create']) {
      const key = ref + action
      const isCreate = action.endsWith('create')
      const resource = isCreate ? order : id
      await insert('INSERT INTO operation_requests (request_key,action,user_id,status,response_json,resource_type,resource_id) VALUES (?,?,?,?,?,?,?)',
        [key, action + '.' + resource, multi.id, STATUS.SUCCESS, JSON.stringify(data), isCreate ? 'sale_order' : 'sale_order_adjustment_request', resource])
      assert.equal((await result(key, action)).body.data.data.id, id)
      if (action.startsWith('warehouse.')) {
        const mismatch = await result(key, action, multiA)
        assert.equal(mismatch.status, 403)
        assert.equal(mismatch.body.code, 'PDA_WAREHOUSE_MISMATCH')
      }
      await narrow()
      try { assert.equal((await result(key, action)).status, 403) } finally { await restore() }
    }
  })
}

// 真实中间件与同一登录会话。限仓和双仓账号核对发票时使用相同的发票权限。
async function checkInvoiceScope({ t, req, insert, sale, saleA, saleB, purchaseB, scoped, multi, invoiceReaderB, ref, a, b, product, company }) {
  const base = '/api/accounting/invoices'
  const mixed = await sale(a, 'AB')
  await pool.query(
    "INSERT INTO sale_order_items(order_id,warehouse_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES (?,?,?,?,?,'个',1,10,10)",
    [mixed, b, product, ref, ref],
  )
  const make = (suffix, attrs) => ({
    invoiceType: 2, invoiceNo: ref + suffix, partyName: ref, amountNoTax: 10, taxRate: 0, taxAmount: 0,
    amountWithTax: 10, invoiceDate: '2026-10-06', ...attrs,
  })
  const send = (who, body, key, id = '', cid = 1) => req('POST', base + id, who, body, undefined, {
    'X-Request-Key': key, 'X-Company-Id': String(cid),
  })
  const read = (url, who = scoped, cid = 1) => req('GET', url, who, undefined, undefined, { 'X-Company-Id': String(cid) })
  const mk = async (body, key, cid = 1) => {
    const r = await send(multi, body, key, '', cid)
    assert.equal(r.status, 201, r.body.message)
    return r.body.data.id
  }
  const direct = make('IX1', { sourceId: mixed })
  const createKey = ref + '-invoice', statusKey = ref + '-status'
  const mixId = await mk(direct, createKey)
  const allocationId = await mk(make('IX2', { allocations: [
    { sourceId: saleA, allocatedAmount: 4 }, { sourceId: mixed, allocatedAmount: 6 },
  ] }), ref + '-multi')
  const otherId = await mk(make('IX3', { sourceId: saleB }), ref + '-b')
  const ownId = await mk(make('IX4', { sourceId: saleA }), ref + '-a')
  const foreignId = await mk(make('IX5', { sourceId: saleA }), ref + '-foreign', company)
  const inputId = await mk(make('IX6', { invoiceType: 1, sourceId: purchaseB }), ref + '-purchase')
  const subAccount = await insert('INSERT INTO finance_accounts (company_id,code,name,type,require_invoice) VALUES (?,?,?,1,1)', [company, ref, ref])
  const failures = []
  const expect = (label, got, wanted) => {
    try { assert.deepEqual(got, wanted) } catch { failures.push({ label, got, wanted }) }
  }
  const ids = list => list.map(x => Number(x.id)).sort((x, y) => x - y)
  const both = await read(base + '?keyword=' + ref, multi)
  expect('双仓正向', ids(both.body.data.list), [mixId, allocationId, otherId, ownId, inputId])
  const one = await read(base + '?keyword=' + ref)
  expect('限仓列表与总数', [ids(one.body.data.list), one.body.data.pagination.total], [[ownId], 1])
  expect('限仓搜索', ids((await read('/api/search?type=invoice&q=' + ref)).body.data), [ownId])
  for (const id of [mixId, allocationId, otherId, inputId]) {
    expect('受限详情 ' + id, (await read(base + '/' + id)).status, 403)
  }
  expect('本仓详情', (await read(base + '/' + ownId)).status, 200)
  const trackingUrl = base + '/order-tracking?includeUnpaid=1&keyword=' + ref
  const tracking = (await read(trackingUrl)).body.data
  expect('跟踪限定整单', tracking.list.map(x => x.orderId), [saleA])
  expect('本仓跟踪不泄露合开发票号码', tracking.list.some(x => x.invoiceNos.includes(ref + 'IX2')), false)
  expect('隐藏合开票号时仍保留本订单 4 元分摊与本仓 10 元直挂', tracking.list[0].invoicedAmount, 14)
  expect('当前账套账户', ids(tracking.invoiceAccounts).includes(subAccount), false)
  expect('其他账套正向', ids((await read(trackingUrl, multi, company)).body.data.invoiceAccounts).includes(subAccount), true)
  const saleDetail = '/api/sale/' + saleA
  expect('销售详情主账套', ids((await read(saleDetail)).body.data.invoices), [ownId])
  expect('销售详情子账套', ids((await read(saleDetail, scoped, company)).body.data.invoices), [foreignId])
  expect('限仓豁免', (await send(scoped, { direction: 'sale', orderId: mixed, exempt: true }, ref + '-ex', '/order-exempt')).status, 403)
  expect('限仓新建', (await send(scoped, make('IX7', { sourceId: mixed }), ref + '-new')).status, 403)
  expect('限仓修改', (await req('PUT', base + '/' + mixId, scoped, { remark: '限仓编辑', revision: 1 })).status, 403)
  expect('同键正常重放', (await send(multi, direct, createKey)).body.data.id, mixId)
  const certify = { action: 'certify' }, statusPath = '/' + inputId + '/status'
  expect('合法认证', (await send(multi, certify, statusKey, statusPath)).body.data.status, 2)
  expect('同键认证重放', (await send(multi, certify, statusKey, statusPath)).body.data.status, 2)
  expect('同一键换动作不得以认证代替抵扣', (await send(multi, { action: 'deduct' }, statusKey, statusPath)).status, 409)
  expect('不同账套不能重放', (await send(multi, certify, statusKey, statusPath, company)).status, 404)
  const result = (key, action) => read('/api/system/request-status/' + key + '?action=' + action, multi)
  expect('合法状态回执', (await result(statusKey, 'invoice.status')).body.data.status, 'success')
  for (const [key, action] of [[createKey, 'invoice.create'], [statusKey, 'invoice.status.' + inputId], [ref + 'Missing', 'invoice.create']]) {
    const response = await result(key, action)
    expect('开票回执协议 ' + action, response.body.data.invoiceRequestVersion, 1)
    expect('回执确认状态 ' + action, response.body.data.status, key.endsWith('Missing') ? 'not_found' : 'success')
  }
  const [[identity]] = await pool.query('SELECT role_id FROM sys_users WHERE id=?', [multi.id])
  const [revoked] = await pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?', [identity.role_id, P.INVOICE_VIEW])
  assert.equal(revoked.affectedRows, 1)
  try {
    expect('撤销查看权后仅管理权不能按开票日查询', (await read(base + '?startDate=2026-10-06', multi)).status, 403)
    for (const [key, action] of [[createKey, 'invoice'], [statusKey, 'invoice.status.' + inputId], [ref + 'Missing', 'invoice.create']]) {
      const denied = await result(key, action)
      expect('撤销查看权 ' + action, denied.status, 403)
      assert.ok(!denied.body.data?.resourceId)
    }
  } finally {
    await pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES(?,?)', [identity.role_id, P.INVOICE_VIEW])
  }
  expect('恢复查看权核对原操作', (await result(statusKey, 'invoice')).body.data.data.status, 2)
  const setReceiptResource = id => pool.query('UPDATE operation_requests SET resource_id=? WHERE request_key=? AND user_id=?', [id, statusKey, multi.id])
  await setReceiptResource(ownId)
  try {
    expect('状态回执错绑其他可见发票', (await result(statusKey, 'invoice')).body.code, 'INVOICE_REQUEST_MISMATCH')
  } finally { await setReceiptResource(inputId) }
  await pool.query('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [multi.id, b])
  try {
    expect('收窄后创建重放', (await send(multi, direct, createKey)).status, 403)
    expect('收窄后状态重放', (await send(multi, certify, statusKey, statusPath)).status, 403)
    for (const [key, action] of [[createKey, 'invoice.create'], [createKey, 'invoice'], [statusKey, 'invoice.status.' + inputId]]) {
      expect('收窄后本人回执 ' + action, (await result(key, action)).status, 403)
    }
  } finally {
    await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [multi.id, b])
  }
  expect('恢复后原键仍可查', (await result(createKey, 'invoice.create')).body.data.data.id, mixId)
  expect('限仓红冲', (await send(scoped, { action: 'redFlush' }, ref + '-red', '/' + mixId + '/status')).status, 403)
  expect('限仓删除', (await req('DELETE', base + '/' + allocationId, scoped)).status, 403)
  const [[facts]] = await pool.query(
    'SELECT revision,status,(SELECT invoice_exempt FROM sale_orders WHERE id=?) AS exempt FROM fin_invoices WHERE id=?', [mixed, mixId],
  )
  expect('拒绝后单据未变', [facts.revision, facts.status, facts.exempt], [1, 1, 0])
  const intentKey = ref + '-intent'
  const intentA = await sale(a, 'IntentA'), intentB = await sale(b, 'IntentB')
  const first = await mk(make('IX8', { invoiceNo: null, sourceId: intentA }), intentKey)
  const second = await mk(make('IX8', { invoiceNo: null, sourceId: intentB }), intentKey)
  expect('换来源不能冒用前一张成功回执', Number(second) > 0 && second !== first, true)
  const requests = require('../backend/src/utils/operationRequest')
  for (const bare of [true, false]) {
    const suffix = bare ? 'Old1' : 'Old2'
    const priorKey = ref + suffix
    const legacy = make(suffix, { sourceId: intentB })
    const saved = await mk(legacy, priorKey)
    const oldPayload = {
      cid: 1, invoiceType: 2, invoiceCode: null, invoiceNo: legacy.invoiceNo,
      partyName: ref, amountWithTax: 10, invoiceDate: legacy.invoiceDate,
    }
    const oldAction = bare ? 'invoice.create' : 'invoice.create.' + requests.creationFingerprint(oldPayload)
    const [moved] = await pool.query(
      "UPDATE operation_requests SET action=? WHERE user_id=? AND request_key=? AND resource_type='fin_invoice' AND resource_id=?",
      [oldAction, multi.id, priorKey, saved],
    )
    assert.equal(moved.affectedRows, 1)
    expect(suffix + ' 旧请求同内容兼容', (await send(multi, legacy, priorKey)).body.data.id, saved)
    expect(suffix + ' 旧请求换来源', (await send(multi, { ...legacy, sourceId: intentA }, priorKey)).status, 409)
    // 老指纹不含税率、税号和备注。旧裸键连金额和日期也无法区分，逐项核实原票。
    for (const change of [
      { taxRate: 0.13, amountNoTax: 8.85, taxAmount: 1.15 }, { taxRate: 0.06 },
      { partyTaxNo: 'SYNTHETIC' }, { remark: '更改内容' },
      ...(bare ? [{ partyName: ref + '乙' }, { invoiceDate: '2026-10-07' }, { invoiceCode: '1234567890' },
        { amountNoTax: 11, amountWithTax: 11 }] : []),
    ]) {
      const denied = await send(multi, { ...legacy, ...change }, priorKey)
      expect(suffix + ' 旧请求换内容 ' + Object.keys(change)[0], [denied.status, denied.body.code], [409, 'INVOICE_REQUEST_MISMATCH'])
    }
    expect(suffix + ' 未改动原回执', (await send(multi, legacy, priorKey)).body.data.id, saved)
    const [[count]] = await pool.query('SELECT COUNT(*) n FROM fin_invoices WHERE invoice_no=?', [legacy.invoiceNo])
    expect(suffix + ' 仅创建一次', Number(count.n), 1)
  }
  const [[weak]] = await pool.query('SELECT order_no FROM sale_orders WHERE id=?', [saleB])
  const weakId = await insert('INSERT INTO fin_invoices (invoice_type,invoice_no,source_no,party_name,invoice_date,company_id) VALUES (2,?,?,?,CURDATE(),1)',
    [ref + 'Weak', weak.order_no, ref])
  expect('仅有单号的跨仓旧票', (await read(base + '/' + weakId)).status, 403)
  expect('仅有单号的旧票双仓正向', (await read(base + '/' + weakId, multi)).status, 200)
  const hidden = await req('GET', '/api/system/request-status/' + createKey + '?action=invoice.create', multi,
    undefined, undefined, { 'X-Company-Id': String(company) })
  expect('创建回执另账套', hidden.status, 404)
  // 只控制两个真实事务发起账套锁查询的先后。此前先读幂等表会创建过早的 RR 快照。
  const target = await sale(a, 'Quota')
  await insert('INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,balance) VALUES(2,?,?,?,15,15)', [target, ref+'Quota', ref])
  const service = require('../backend/src/modules/accounting/accounting.invoice.service')
  await assert.rejects(service.createInvoice(make('IX0', {}), { userId: multi.id }, 1, { scopeWarehouseIds: [] }),
    { code: 'WAREHOUSE_SCOPE_DENIED' })
  const get = pool.getConnection.bind(pool)
  let arrivals = 0
  const gate = Promise.withResolvers()
  const timer = setTimeout(() => gate.reject(new Error('两个开票事务未到达账套行锁')), 5000)
  const hook = t.mock.method(pool, 'getConnection', async () => {
    const conn = await get()
    const run = conn.query.bind(conn)
    t.mock.method(conn, 'query', async (sql, args) => {
      if (sql.includes('FROM acct_companies') && sql.includes('FOR UPDATE')) {
        if (++arrivals === 2) gate.resolve()
        await gate.promise
      }
      return run(sql, args)
    })
    return conn
  }, { times: 2 })
  try {
    const attempts = await Promise.allSettled(['I9', 'I10'].map(suffix => service.createInvoice(
      make(suffix, { sourceId: target }), { userId: multi.id }, 1, { requestKey: ref + suffix, scopeWarehouseIds: [a, b] },
    )))
    expect('两个独立请求均到达锁', arrivals, 2)
    expect('两张 10 元并发申请不能突破 15 元额度',
      attempts.map(x => x.status === 'fulfilled' ? 'OK' : x.reason.code).sort(), ['INVOICE_OVER_QUOTA', 'OK'])
    const [[issued]] = await pool.query("SELECT SUM(amount_with_tax) total FROM fin_invoices WHERE source_type='sale_order' AND source_id=?", [target])
    expect('已开票金额仅一张', Number(issued.total), 10)
  } finally {
    clearTimeout(timer)
    hook.mock.restore()
  }
  await t.test('XMS-13 发票台账按北京开票日筛选，列表和总数遵守同一账套、整单仓与状态', async () => {
    const { beijingTodayYmd } = require('../backend/src/utils/backendTime')
    const aOrder = await sale(a, 'DayA'), bOrder = await sale(b, 'DayB')
    const create = (suffix, sourceId, invoiceDate, cid = 1) => mk(
      make('DAY' + suffix, { sourceId, invoiceDate }), ref + '-day-' + suffix, cid,
    )
    const before = await create('1', aOrder, '2024-01-31')
    const first = await create('2', aOrder, '2024-02-01')
    const bothWarehouses = await create('3', mixed, '2024-02-17')
    const bOnly = await create('4', bOrder, '2024-02-18')
    const last = await create('5', aOrder, '2024-02-29')
    const red = await create('6', aOrder, '2024-02-29')
    const after = await create('7', aOrder, '2024-03-01')
    const foreign = await create('8', aOrder, '2024-02-01', company)
    const flushed = await send(multi, { action: 'redFlush' }, ref + '-day-red', '/' + red + '/status')
    assert.equal(flushed.body.data.status, 2)
    const url = base + '?keyword=' + ref + 'DAY'
    const feb = '&startDate=2024-02-01&endDate=2024-02-29'
    const check = async (who, params, expected, total = expected.length, cid = 1) => {
      const response = await read(url + params, who, cid)
      assert.equal(response.status, 200, params)
      const { list, pagination } = response.body.data
      assert.deepEqual(list.map(row => Number(row.id)), expected, params)
      assert.equal(pagination.total, total, params)
      return list
    }
    const all = [after, red, last, bOnly, bothWarehouses, first, before]
    await check(multi, '', all)
    await check(multi, '&startDate=&endDate=', all)
    await check(multi, '&startDate=1000-01-01&endDate=9999-12-31', all)
    const rows = await check(multi, feb, [red, last, bOnly, bothWarehouses, first])
    assert.deepEqual(rows.map(row => beijingTodayYmd(new Date(row.invoiceDate))),
      ['2024-02-29', '2024-02-29', '2024-02-18', '2024-02-17', '2024-02-01'])
    assert.deepEqual([rows[0].statusName, rows[0].amountWithTax], ['已红冲', 10])
    await check(multi, feb + '&page=2&pageSize=2', [bOnly, bothWarehouses], 5)
    await check(multi, feb + '&invoiceType=2&status=2', [red])
    await check(multi, feb + '&invoiceType=1&status=2', [])
    await check(scoped, feb, [red, last, first])
    await check(invoiceReaderB, feb, [bOnly])
    await check(scoped, feb, [foreign], 1, company)
    await check(scoped, '&startDate=2024-02-29', [after, red, last])
    await check(scoped, '&endDate=2024-02-01', [first, before])
    await check(scoped, '&startDate=2024-02-29&endDate=2024-02-29', [red, last])
    const purchase = await read(base + '?keyword=' + ref + 'IX6&startDate=2026-10-06&endDate=2026-10-06&invoiceType=1&status=2', invoiceReaderB)
    assert.deepEqual(ids(purchase.body.data.list), [inputId])
    for (const invalid of [
      'startDate=0999-12-31', 'endDate=10000-01-01', 'startDate=2024-02', 'endDate=2023-02-29',
      'startDate=2024-02-01T00:00:00Z', 'startDate=2024-03-01&endDate=2024-02-29',
      'startDate=2024-02-01&startDate=2024-02-02',
    ]) {
      const r = await read(url + '&' + invalid, multi)
      assert.deepEqual([r.status, r.body.code], [400, 'INVALID_INVOICE_DATE_RANGE'], invalid)
      assert.ok(!r.body.data?.list)
    }
  })
  assert.deepEqual(failures, [])
}
