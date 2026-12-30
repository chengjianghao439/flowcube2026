'use strict'
// 独立 MySQL 测试库端到端事务验证（F06 报销草稿并发同键幂等与回执恢复 + F08 调拨/盘点创建回执仓域复核）
process.env.NODE_ENV = 'test'
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const req = rel => require(path.join(root, rel))
req('tests/helpers/testEnvironment').configureTestEnvironment()

const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const express = req('backend/node_modules/express')
const bcrypt = req('backend/node_modules/bcryptjs')
const { pool } = req('backend/src/config/db')
const { PERMISSIONS } = req('backend/src/constants/permissions')
const engine = req('backend/src/engine/containerEngine')
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')

const q = (sql, p = []) => pool.query(sql, p)
const suffix = 'AUD1202_' + crypto.randomBytes(4).toString('hex').toUpperCase()

let server
let base
let uid
let roleId
let catId
let wh = []
let loc = []
let productId
let token
const createdClaimIds = []
const createdTransferIds = []
const createdCheckIds = []
const createdKeys = []
const createdSessionIds = []
const createdSaleOrderIds = []
const createdTaskIds = []
let customerId

before(async () => {
  const ins = async (sql, vals) => (await q(sql, vals))[0].insertId
  roleId = await ins('INSERT INTO sys_roles (name, code, remark, is_system) VALUES (?, ?, ?, 0)', [`角色_${suffix}`, `R_${suffix}`, 'F06/F08/R5/R6/R7 独立库烟测'])
  const perms = [
    PERMISSIONS.FINANCE_EXPENSE_CREATE,
    PERMISSIONS.FINANCE_EXPENSE_VIEW,
    PERMISSIONS.TRANSFER_ORDER_CREATE,
    PERMISSIONS.TRANSFER_ORDER_VIEW,
    PERMISSIONS.STOCKCHECK_CREATE,
    PERMISSIONS.STOCKCHECK_VIEW,
    PERMISSIONS.RETURN_ORDER_VIEW,
    PERMISSIONS.RETURN_ORDER_CREATE,
    PERMISSIONS.SALE_ORDER_VIEW,
  ].filter(Boolean)
  for (const p of perms) {
    await q('INSERT INTO sys_role_permissions (role_id, permission) VALUES (?, ?)', [roleId, p])
  }
  uid = await ins(
    'INSERT INTO sys_users (username, password, real_name, role_id, role_name, is_active) VALUES (?, ?, ?, ?, ?, 1)',
    [`u_${suffix.toLowerCase()}`, bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 4), `审计员_${suffix}`, roleId, `角色_${suffix}`],
  )
  catId = await ins('INSERT INTO expense_categories (code, name, is_active) VALUES (?, ?, 1)', [`C_${suffix}`, `测试差旅_${suffix}`])
  for (let i = 0; i < 3; i++) {
    wh.push(await ins('INSERT INTO inventory_warehouses (code, name) VALUES (?, ?)', [`${suffix}_W${i}`, `${suffix}仓${i}`]))
    loc.push(await ins('INSERT INTO warehouse_locations (warehouse_id, code, name) VALUES (?, ?, ?)', [wh[i], `${suffix}_L${i}`, '测试库位']))
  }
  productId = await ins('INSERT INTO product_items (code, name, unit, sale_price_a, allow_decimal_qty) VALUES (?, ?, ?, 10, 1)', [`${suffix}_P`, '审计测试商品', '个'])
  customerId = await ins('INSERT INTO sale_customers (code, name) VALUES (?, ?)', [`${suffix}_C`, `审计客户_${suffix}`])
  await q('INSERT INTO user_warehouse_scope (user_id, warehouse_id) VALUES (?, ?), (?, ?)', [uid, wh[0], uid, wh[1]])

  // 给 wh[0] 种一个 ACTIVE 容器以便创建盘点单
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await engine.lockStockDimension(conn, productId, wh[0])
    await engine.createContainer(conn, {
      productId, warehouseId: wh[0], initialQty: 5, unit: '个',
      sourceType: engine.SOURCE_TYPE.TRANSFER, sourceRefId: 1, locationId: loc[0], barcode: `${suffix}_C0`,
    })
    await engine.syncStockFromContainers(conn, productId, wh[0])
    await conn.commit()
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }

  token = await issueFixtureAccessToken(pool, uid, { expiresIn: '10m' })

  const app = express()
  app.use(express.json())
  app.use('/api/finance', req('backend/src/modules/finance/finance.routes'))
  app.use('/api/payments', req('backend/src/modules/payments/payments.routes'))
  app.use('/api/hr', req('backend/src/modules/hr/hr.routes'))
  app.use('/api/transfer', req('backend/src/modules/transfer/transfer.routes'))
  app.use('/api/stockcheck', req('backend/src/modules/stockcheck/stockcheck.routes'))
  app.use('/api/returns', req('backend/src/modules/returns/returns.routes'))
  app.use('/api/system', req('backend/src/modules/system/system.routes'))
  app.use(req('backend/src/middleware/errorHandler'))
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  try {
    if (server) await new Promise(resolve => server.close(resolve))
    for (const id of createdClaimIds) {
      await q('DELETE FROM expense_claim_items WHERE claim_id = ?', [id])
      await q('DELETE FROM expense_claims WHERE id = ?', [id])
    }
    for (const id of createdCheckIds) {
      await q('DELETE FROM inventory_check_items WHERE check_id = ?', [id])
      await q('DELETE FROM inventory_checks WHERE id = ?', [id])
    }
    for (const id of createdTransferIds) {
      await q('DELETE FROM transfer_order_events WHERE transfer_order_id = ?', [id]).catch(() => {})
      await q('DELETE FROM transfer_order_items WHERE order_id = ?', [id])
      await q('DELETE FROM transfer_orders WHERE id = ?', [id])
    }
    if (createdSessionIds.length) {
      await q('DELETE FROM ai_action_proposals WHERE session_id IN (?)', [createdSessionIds])
      await q('DELETE FROM ai_session_messages WHERE session_id IN (?)', [createdSessionIds])
      await q('DELETE FROM ai_sessions WHERE id IN (?)', [createdSessionIds])
    }
    if (createdTaskIds.length) {
      await q('DELETE FROM warehouse_task_items WHERE task_id IN (?)', [createdTaskIds])
      await q('DELETE FROM warehouse_tasks WHERE id IN (?)', [createdTaskIds])
    }
    if (createdSaleOrderIds.length) {
      await q('DELETE FROM sale_order_items WHERE order_id IN (?)', [createdSaleOrderIds])
      await q('DELETE FROM sale_orders WHERE id IN (?)', [createdSaleOrderIds])
    }
    if (customerId) {
      await q('DELETE FROM sale_customers WHERE id = ?', [customerId])
    }
    if (createdKeys.length) {
      await q('DELETE FROM operation_requests WHERE request_key IN (?)', [createdKeys])
    }
    if (productId) {
      await q('DELETE FROM inventory_containers WHERE product_id = ?', [productId])
      await q('DELETE FROM inventory_stock WHERE product_id = ?', [productId])
      await q('DELETE FROM product_items WHERE id = ?', [productId])
    }
    if (loc.length) await q('DELETE FROM warehouse_locations WHERE id IN (?)', [loc])
    if (wh.length) await q('DELETE FROM inventory_warehouses WHERE id IN (?)', [wh])
    if (catId) await q('DELETE FROM expense_categories WHERE id = ?', [catId])
    if (uid) {
      await cleanupFixtureSessionFamilies(pool, uid)
      await q('DELETE FROM user_warehouse_scope WHERE user_id = ?', [uid])
      await q('DELETE FROM sys_users WHERE id = ?', [uid])
    }
    if (roleId) {
      await q('DELETE FROM sys_role_permissions WHERE role_id = ?', [roleId])
      await q('DELETE FROM sys_roles WHERE id = ?', [roleId])
    }
  } finally {
    await pool.end()
  }
})

async function api(method, urlPath, body, requestKey, companyId) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  if (requestKey) headers['X-Request-Key'] = requestKey
  if (companyId != null) headers['X-Company-Id'] = String(companyId)
  const res = await fetch(base + urlPath, { method, headers, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: await res.json() }
}

test('F06(MySQL): 并发同键提交费用报销草稿仅生成一张草稿，并可按原键查回同一单号', async () => {
  const key = `${suffix}-EXP-CONC`
  createdKeys.push(key)
  const payload = {
    title: `并发报销_${suffix}`,
    remark: suffix,
    items: [{ categoryId: catId, amount: 66.5, happenedAt: '2026-12-01', description: '打车费' }],
  }

  const [r1, r2] = await Promise.all([
    api('POST', '/api/finance/expense-claims', payload, key),
    api('POST', '/api/finance/expense-claims', payload, key),
  ])
  const okResponses = [r1, r2].filter(r => r.status === 201)
  assert.ok(okResponses.length >= 1, `至少一次应成功创建: ${JSON.stringify([r1, r2])}`)
  for (const r of [r1, r2]) {
    assert.ok(r.status === 201 || (r.status === 409 && r.body?.code === 'REQUEST_IN_PROGRESS'), `非预期响应: ${JSON.stringify(r)}`)
  }
  const firstData = okResponses[0].body.data
  createdClaimIds.push(firstData.id)

  const retry = await api('POST', '/api/finance/expense-claims', payload, key)
  assert.equal(retry.status, 201)
  assert.deepEqual(retry.body.data, firstData)

  const [rows] = await q('SELECT id, claim_no FROM expense_claims WHERE remark = ?', [suffix])
  assert.equal(rows.length, 1, '并发同键提交绝不能产生重复费用报销草稿')
  assert.equal(Number(rows[0].id), Number(firstData.id))

  const receipt = await api('GET', `/api/system/request-status/${encodeURIComponent(key)}?action=finance.expense.create`)
  assert.equal(receipt.status, 200)
  assert.equal(receipt.body.data.status, 'success')
  assert.equal(receipt.body.data.resourceType, 'expense_claim')
  assert.equal(Number(receipt.body.data.resourceId), Number(firstData.id))
  assert.equal(receipt.body.data.data.claimNo, firstData.claimNo)
})

// 每条用例只调整自身新建角色的指定权限。沿用同一会话核验下一次请求立即生效。
async function receiptRole(t, permissions) {
  const [original] = await q('SELECT permission FROM sys_role_permissions WHERE role_id=? AND permission IN (?)', [roleId, permissions])
  async function set(...next) {
    await q('DELETE FROM sys_role_permissions WHERE role_id=? AND permission IN (?)', [roleId, permissions])
    for (const p of next) {
      assert.ok(permissions.includes(p))
      await q('INSERT INTO sys_role_permissions (role_id, permission) VALUES (?,?)', [roleId, p])
    }
  }
  t.after(() => set(...original.map(row => row.permission)))
  return set
}

async function receiptWrite(action, path, body, expected = 200, companyId) {
  const key = suffix + '-FINREC-' + createdKeys.length
  createdKeys.push(key)
  const result = await api(path.startsWith('/api/hr/') ? 'PATCH' : 'POST', path, body, key, companyId)
  assert.equal(result.status, expected, action + ' ' + result.body.message)
  return { action, key, data: result.body.data }
}

async function readReceipt({ key, action, data }, expected = 200, companyId) {
  const result = await api('GET', '/api/system/request-status/' + encodeURIComponent(key) +
    '?action=' + encodeURIComponent(action), undefined, undefined, companyId)
  assert.equal(result.status, expected, action + ' ' + result.body.message)
  if (expected === 200) {
    assert.equal(result.body.data.status, 'success')
    assert.deepEqual(result.body.data.data, data)
  } else {
    assert.notEqual(result.body.data?.status, 'success')
    assert.equal(result.body.data?.data, undefined)
  }
  return result.body
}

async function receiptAccount(t, label) {
  const [account] = await q(
    'INSERT INTO finance_accounts (company_id,code,name,type,opening_balance,current_balance,is_active) VALUES (1,?,?,1,500,500,1)',
    [suffix + label, '回执测试账户' + label],
  )
  t.after(async () => {
    await q('DELETE FROM finance_account_transactions WHERE account_id=?', [account.insertId])
    await q('DELETE FROM finance_accounts WHERE id=?', [account.insertId])
  })
  return account.insertId
}

test('FINREC(MySQL) 工资回执核查当前账套、原行、管理与只读权限，撤权后拒绝再授权后可查', async t => {
  const { HR_PAYROLL_MANAGE: manage, HR_PAYROLL_VIEW: view } = PERMISSIONS
  const set = await receiptRole(t, [manage, view])
  const hr = req('backend/src/modules/hr/hr.service')
  const [company] = await q('INSERT INTO acct_companies (code,name,is_active) VALUES (?,?,1)', [suffix, '工资回执测试账套'])
  const cid = company.insertId
  t.after(async () => {
    await q('DELETE l FROM hr_payroll_lines l JOIN hr_payrolls p ON p.id=l.payroll_id WHERE p.company_id=?', [cid])
    await q('DELETE FROM hr_payrolls WHERE company_id=?', [cid])
    await q('DELETE FROM hr_employees WHERE company_id=?', [cid])
    await q('DELETE FROM acct_companies WHERE id=?', [cid])
  })
  await hr.createEmployee({ empNo: suffix, name: '回执工资员工' }, { userId: uid }, cid)
  const payroll = await hr.createPayroll({ period: '202610' }, { userId: uid }, cid)
  const [line] = (await hr.getPayroll(payroll.id, cid)).lines
  const action = `hr.line.${cid}.${payroll.id}.${line.id}`
  const path = `/api/hr/payrolls/${payroll.id}/lines/${line.id}`
  await set(manage)
  const first = await receiptWrite(action, path, { gross: 234 }, 200, cid)
  await receiptWrite(action, path, { gross: 345 }, 200, cid)
  await readReceipt(first, 200, cid)
  await readReceipt(first, 404, cid + 1)
  await set()
  await readReceipt(first, 403, cid)
  await set(view)
  await readReceipt({ ...first, action: 'hr.line' }, 200, cid)
  await readReceipt({ ...first, action: 'hr' }, 404, cid + 1)
  assert.equal((await hr.getPayroll(payroll.id, cid)).lines[0].gross, 345)
})

test('FINREC(MySQL) 本人报销按原权限恢复，他人报销付款须有付款权或同时具备查看和查看全部', async t => {
  const { FINANCE_EXPENSE_CREATE: create, FINANCE_EXPENSE_PAY: pay,
    FINANCE_EXPENSE_VIEW: view, FINANCE_EXPENSE_VIEW_ALL: all } = PERMISSIONS
  const set = await receiptRole(t, [create, pay, view, all])
  const items = [{ categoryId: catId, amount: 6.25, happenedAt: '2026-11-01' }]
  await set(create)
  const own = await receiptWrite('finance.expense.create', '/api/finance/expense-claims', { items }, 201)
  createdClaimIds.push(own.data.id)
  await readReceipt(own)
  await set()
  await readReceipt(own, 403)
  await set(view)
  await readReceipt(own)

  const exp = req('backend/src/modules/finance/expense-claims.service')
  const [person] = await q('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',
    ['a_' + suffix.toLowerCase(), bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 4), '回执申请人', roleId, '角色_' + suffix])
  const applicant = { operatorId: person.insertId, operatorName: '回执申请人' }
  const claim = await exp.create({ items }, applicant)
  t.after(async () => {
    await q('DELETE FROM expense_claim_items WHERE claim_id=?', [claim.id])
    await q('DELETE FROM expense_claims WHERE id=?', [claim.id])
    await q('DELETE FROM sys_users WHERE id=?', [person.insertId])
  })
  const accountId = await receiptAccount(t, 'E')
  await exp.submit(claim.id, applicant)
  await exp.approve(claim.id, { operatorId: uid, operatorName: '审计员_' + suffix })
  await set(pay)
  const payment = await receiptWrite('expense.pay.' + claim.id, `/api/finance/expense-claims/${claim.id}/pay`, { accountId })
  assert.equal((await readReceipt(payment)).data.expenseRequestVersion, 1)
  const unknown = () => api('GET', '/api/system/request-status/' + suffix + '-unused?action=' + payment.action)
  const missing = await unknown()
  assert.equal(missing.status, 200)
  assert.equal(missing.body.data.status, 'not_found')
  assert.equal(missing.body.data.expenseRequestVersion, 1)
  await set()
  assert.equal((await unknown()).status, 403)
  await set(view)
  assert.equal((await readReceipt({ ...payment, action: 'expense.pay' }, 403)).code, 'EXPENSE_VIEW_DENIED')
  await set(all)
  await readReceipt(payment, 403)
  await set(view, all)
  await readReceipt(payment)
  await set(pay)
  await readReceipt(payment)
})

test('FINREC(MySQL) 真实收款、退款、调账和转预收回执只按原资源恢复，查看与执行权限独立', async t => {
  const { PAYMENT_CREATE: create, PAYMENT_EXECUTE: execute, PAYMENT_CONFIRM: confirm, PAYMENT_VIEW: view,
    FINANCE_ACCOUNT_ADJUST: adjust, FINANCE_ACCOUNT_VIEW: accountView } = PERMISSIONS
  const set = await receiptRole(t, [create, execute, confirm, view, adjust, accountView])
  const identity = { type: 2, partyId: customerId, partyName: '审计客户_' + suffix }
  const orderNo = suffix + '_RC'
  t.after(async () => {
    await q('DELETE FROM party_ledger_events WHERE type=2 AND party_id=?', [customerId])
    await q('DELETE FROM payment_record_events WHERE order_no=?', [orderNo])
    await q('DELETE FROM payment_adjustments WHERE party_type=2 AND party_id=?', [customerId])
    await q('DELETE e FROM payment_entries e JOIN payment_records r ON r.id=e.record_id WHERE r.order_no=?', [orderNo])
    await q('DELETE FROM payment_receipts WHERE type=2 AND party_id=?', [customerId])
    await q('DELETE FROM payment_records WHERE order_no=?', [orderNo])
  })
  const accountId = await receiptAccount(t, 'R')
  await set(create, execute, confirm, adjust)
  const day = '2026-10-20'
  const account = await receiptWrite('finance.account.adjust.' + accountId, `/api/finance/accounts/${accountId}/adjust`,
    { expectedBalance: 500, targetBalance: 510, happenedAt: day })
  const manual = await receiptWrite('payment.record.create', '/api/payments',
    { ...identity, orderNo, totalAmount: 100, settlementType: 1, businessDate: day }, 201)
  const id = manual.data.id
  const adjustRecord = () => receiptWrite('payment.record.adjust.' + id, `/api/payments/${id}/adjustments`,
    { amount: 3, adjustType: 'discount', businessDate: day, reason: '回执核对' }, 201)
  const first = await adjustRecord()
  const adjustment = first.data.id === id ? await adjustRecord() : first
  assert.notEqual(adjustment.data.id, id)
  const retry = reason => api('POST', `/api/payments/${id}/adjustments`, { amount: 3, adjustType: 'discount', businessDate: day, reason }, adjustment.key)
  const conflict = await retry('另一次折让')
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'REQUEST_BODY_CONFLICT')
  assert.deepEqual((await retry('回执核对')).body.data, adjustment.data)
  await readReceipt(adjustment)
  const wrong = await readReceipt({ ...adjustment, action: 'payment.record.adjust.' + adjustment.data.id }, 409)
  assert.equal(wrong.code, 'FINANCE_OPERATION_RECEIPT_INVALID')
  const receipt = await receiptWrite('payment.receipt.create', '/api/payments/receipts',
    { ...identity, accountId, paymentDate: day, amount: 12 }, 201)
  const rid = receipt.data.id
  const settle = await receiptWrite('payment.receipt.settle.' + rid, `/api/payments/receipts/${rid}/settle`,
    { settleDate: day, allocations: [{ recordId: id, amount: 7 }] })
  const refund = await receiptWrite('payment.receipt.refund.' + rid, `/api/payments/receipts/${rid}/refund`,
    { accountId, refundDate: day, amount: 5 })
  const pay = await receiptWrite('payment.record.pay.' + id, `/api/payments/${id}/pay`,
    { amount: adjustment.data.newBalance - 7, paymentDate: day, accountId })
  assert.equal(pay.data.newBalance, 0)
  // 仅在本测试专属的已结清账款中模拟退货降低原净额，核验后续真实转预收回执。
  const [change] = await q('UPDATE payment_records SET total_amount=total_amount-4 WHERE id=? AND balance=0', [id])
  assert.equal(change.affectedRows, 1)
  const convert = await receiptWrite('payment.record.convertExcess.' + id,
    `/api/payments/${id}/convert-excess-to-advance`, { businessDate: day }, 201)
  assert.equal(convert.data.amount, 4)
  const results = [account, manual, first, receipt, settle, refund, pay, convert]
  if (first !== adjustment) results.push(adjustment)
  for (const result of results) await readReceipt(result)
  await set()
  for (const result of results) await readReceipt(result, 403)
  await set(view, accountView)
  // 普通账款和账户详情不依赖当前会计账套，原始登记余额也不随核销变化。
  for (const result of results) await readReceipt(result, 200, 2)
  const [[row]] = await q('SELECT balance FROM payment_receipts WHERE id=?', [rid])
  assert.equal(Number(row.balance), 0)
  assert.equal(receipt.data.balance, 12)
})

test('F08(MySQL): 调拨和盘点创建成功后，移除原仓范围再查通用回执返回 403 WAREHOUSE_SCOPE_DENIED', async () => {
  const trKey = `${suffix}-TR-F08`
  const scKey = `${suffix}-SC-F08`
  createdKeys.push(trKey, scKey)

  const trRes = await api('POST', '/api/transfer', {
    fromWarehouseId: wh[0], fromWarehouseName: `${suffix}仓0`,
    toWarehouseId: wh[1], toWarehouseName: `${suffix}仓1`,
    remark: suffix,
    items: [{ productId, productCode: `${suffix}_P`, productName: '审计测试商品', unit: '个', quantity: 1 }],
  }, trKey)
  assert.equal(trRes.status, 201, JSON.stringify(trRes))
  createdTransferIds.push(trRes.body.data.id)

  const scRes = await api('POST', '/api/stockcheck', {
    warehouseId: wh[0], warehouseName: `${suffix}仓0`, remark: suffix,
  }, scKey)
  assert.equal(scRes.status, 201, JSON.stringify(scRes))
  createdCheckIds.push(scRes.body.data.id)

  // 仍在仓域内 → 两者回执均可正常查回
  const trOk = await api('GET', `/api/system/request-status/${encodeURIComponent(trKey)}?action=transfer.create`)
  assert.equal(trOk.status, 200)
  assert.equal(trOk.body.data.status, 'success')
  const scOk = await api('GET', `/api/system/request-status/${encodeURIComponent(scKey)}?action=stockcheck.create`)
  assert.equal(scOk.status, 200)
  assert.equal(scOk.body.data.status, 'success')

  // 将员工仓域改到完全无关的 wh[2]（撤销 wh[0] 与 wh[1]）
  await q('DELETE FROM user_warehouse_scope WHERE user_id = ?', [uid])
  await q('INSERT INTO user_warehouse_scope (user_id, warehouse_id) VALUES (?, ?)', [uid, wh[2]])

  // 再次查询本人原键回执 → 均返回 403 WAREHOUSE_SCOPE_DENIED
  const trDenied = await api('GET', `/api/system/request-status/${encodeURIComponent(trKey)}?action=transfer.create`)
  assert.equal(trDenied.status, 403, JSON.stringify(trDenied))
  assert.equal(trDenied.body.code, 'WAREHOUSE_SCOPE_DENIED')

  const scDenied = await api('GET', `/api/system/request-status/${encodeURIComponent(scKey)}?action=stockcheck.create`)
  assert.equal(scDenied.status, 403, JSON.stringify(scDenied))
  assert.equal(scDenied.body.code, 'WAREHOUSE_SCOPE_DENIED')

  // 还原仓域为 [wh[0], wh[1]] 供后续用例使用
  await q('DELETE FROM user_warehouse_scope WHERE user_id = ?', [uid])
  await q('INSERT INTO user_warehouse_scope (user_id, warehouse_id) VALUES (?, ?), (?, ?)', [uid, wh[0], uid, wh[1]])
})

test('R5(MySQL): 普通销售退货来源接口为同商品多仓明细返回各自真实的 warehouseId 与 warehouseName', async () => {
  const ins = async (sql, vals) => (await q(sql, vals))[0].insertId
  const orderNo = `SO_${suffix}_R5`
  const saleOrderId = await ins(
    `INSERT INTO sale_orders (order_no, customer_id, customer_name, warehouse_id, warehouse_name, sale_date, total_amount, discount_amount, status, operator_id, operator_name)
     VALUES (?, ?, ?, ?, ?, CURDATE(), 160, 0, 4, ?, ?)`,
    [orderNo, customerId, `审计客户_${suffix}`, wh[0], `${suffix}仓0`, uid, `审计员_${suffix}`],
  )
  createdSaleOrderIds.push(saleOrderId)

  await q(
    `INSERT INTO sale_order_items (order_id, warehouse_id, warehouse_name, product_id, product_code, product_name, unit, quantity, unit_price, amount)
     VALUES (?, ?, ?, ?, ?, '审计测试商品', '个', 5, 20, 100),
            (?, ?, NULL, ?, ?, '审计测试商品', '个', 3, 20, 60)`,
    [saleOrderId, wh[0], `${suffix}仓0`, productId, `${suffix}_P`, saleOrderId, wh[1], productId, `${suffix}_P`],
  )

  const t0 = await ins(
    `INSERT INTO warehouse_tasks (task_no, task_type, sale_order_id, sale_order_no, customer_id, customer_name, warehouse_id, warehouse_name, status)
     VALUES (?, 'sale_out', ?, ?, ?, ?, ?, ?, 7)`,
    [`WT_${suffix}_0`, saleOrderId, orderNo, customerId, `审计客户_${suffix}`, wh[0], `${suffix}仓0`],
  )
  const t1 = await ins(
    `INSERT INTO warehouse_tasks (task_no, task_type, sale_order_id, sale_order_no, customer_id, customer_name, warehouse_id, warehouse_name, status)
     VALUES (?, 'sale_out', ?, ?, ?, ?, ?, ?, 7)`,
    [`WT_${suffix}_1`, saleOrderId, orderNo, customerId, `审计客户_${suffix}`, wh[1], `${suffix}仓1`],
  )
  createdTaskIds.push(t0, t1)
  await q(
    `INSERT INTO warehouse_task_items (task_id, product_id, product_code, product_name, unit, required_qty, picked_qty)
     VALUES (?, ?, ?, '审计测试商品', '个', 5, 5), (?, ?, ?, '审计测试商品', '个', 3, 3)`,
    [t0, productId, `${suffix}_P`, t1, productId, `${suffix}_P`],
  )

  const res = await api('GET', `/api/returns/sale/source-order?orderNo=${encodeURIComponent(orderNo)}`)
  assert.equal(res.status, 200, JSON.stringify(res))
  const items = res.body?.data?.items || []
  const candidateWh = new Map((res.body?.data?.candidateWarehouses || []).map(w => [Number(w.warehouseId), w.warehouseName]))
  assert.equal(items.length, 2)
  assert.equal(items[0].warehouseId, wh[0])
  assert.equal(Object.hasOwn(items[0], 'warehouseName'), false, '普通来源行不混入套组元数据字段 warehouseName')
  assert.equal(candidateWh.get(wh[0]), `${suffix}仓0`)
  assert.equal(items[1].warehouseId, wh[1])
  assert.equal(Object.hasOwn(items[1], 'warehouseName'), false)
  assert.equal(candidateWh.get(wh[1]), `${suffix}仓1`, 'warehouse_name 为空时须经 inventory_warehouses 回填真实仓名至 candidateWarehouses')
  assert.equal(items[0].remainingQty, 5)
  assert.equal(items[1].remainingQty, 3)
})

test('小满自动标题按原文字节核对，员工改名不被覆盖且仍累计实际用量', async () => {
  const { createMysqlSessionStore } = req('backend/src/modules/assistant/session-store.mysql')
  const store = createMysqlSessionStore(pool)
  const { id } = await store.createSession({ userId: uid })
  createdSessionIds.push(id)
  const immediate = await store.updateSession(id, uid, { title: 'ABC 商品', expectedTitle: '新对话' })
  assert.equal(immediate.title, 'ABC 商品')
  await store.updateSession(id, uid, { title: 'aBC 商品' })
  const late = await store.updateSession(id, uid, {
    title: '迟到的标题', expectedTitle: 'ABC 商品', addInputTokens: 13, addOutputTokens: 3,
  })
  assert.deepEqual([late.title, late.totalInputTokens, late.totalOutputTokens], ['aBC 商品', 13, 3])
})

test('R6(MySQL): 删除会话与确认提案按 ai_sessions -> ai_action_proposals 串行化，两种先后顺序均无越权写或孤儿执行', async () => {
  const { createMysqlSessionStore } = req('backend/src/modules/assistant/session-store.mysql')
  const { approveProposal } = await import(path.join(root, 'agent/src/policy.js'))
  const store = createMysqlSessionStore(pool)
  const actor = {
    id: uid,
    username: `u_${suffix.toLowerCase()}`,
    realName: `审计员_${suffix}`,
    permissions: ['assistant.use', 'sale.order.create'],
    warehouseIds: [wh[0], wh[1]],
    unrestrictedWarehouseScope: false,
    isSuper: false,
  }

  // 顺序 A：withProposalLock 先持锁，并发 deleteSession 排队等待；提交置 executing 后 deleteSession 必被 409 拒绝且会话保留
  const sA = await store.createSession({ userId: uid, title: `${suffix}_R6_A` })
  createdSessionIds.push(sA.id)
  const pA = await store.createProposal({
    sessionId: sA.id,
    userId: uid,
    toolName: 'sale.create_draft',
    riskTier: 'R2',
    args: { warehouseId: wh[0] },
    preview: { title: '并发锁验证A' },
    preflightHash: 'hash-r6-a',
    warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })

  let releaseApproveGate
  let lockAcquiredResolve
  const lockAcquired = new Promise(resolve => { lockAcquiredResolve = resolve })
  const approveGate = new Promise(resolve => { releaseApproveGate = resolve })

  const lockPromise = store.withProposalLock(pA.id, uid, async (_current, update) => {
    lockAcquiredResolve()
    await approveGate
    return update({ status: 'executing' })
  })
  await lockAcquired

  let deleteSettled = false
  const deletePromise = store.deleteSession(sA.id, uid).finally(() => { deleteSettled = true })
  await new Promise(r => setTimeout(r, 80))
  assert.equal(deleteSettled, false, 'deleteSession 必须等待 ai_sessions 行锁释放')

  releaseApproveGate()
  await lockPromise
  await assert.rejects(deletePromise, err => err.statusCode === 409 && err.code === 'SESSION_PROPOSAL_IN_FLIGHT')
  const [[rowA]] = await q('SELECT deleted_at FROM ai_sessions WHERE id = ?', [sA.id])
  assert.equal(rowA.deleted_at, null, '存在 executing 提案时会话绝不可被软删')

  // 顺序 B：deleteSession 先软删会话后，approveProposal 必被 409 阻断，绝不进入 executing 且不触发业务写
  const sB = await store.createSession({ userId: uid, title: `${suffix}_R6_B` })
  createdSessionIds.push(sB.id)
  const pB = await store.createProposal({
    sessionId: sB.id,
    userId: uid,
    toolName: 'sale.create_draft',
    riskTier: 'R2',
    args: { warehouseId: wh[0] },
    preview: { title: '并发锁验证B' },
    preflightHash: 'hash-r6-b',
    warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  await store.deleteSession(sB.id, uid)

  let executeCalled = false
  const fakeRegistry = {
    get: () => ({
      name: 'sale.create_draft',
      riskTier: 'R2',
      requires: 'sale.order.create',
      async preflight() { return { payload: {}, preview: {}, warehouseIdsSnapshot: [wh[0]], preflightHash: 'hash-r6-b' } },
      async execute() { executeCalled = true; return { id: 1 } },
    }),
  }
  await assert.rejects(
    () => approveProposal({ store, client: {}, actor, proposalId: pB.id, revision: 1, registry: fakeRegistry }),
    err => err.status === 409 && ['PROPOSAL_SESSION_DELETED', 'PROPOSAL_ALREADY_CLOSED'].includes(err.code),
  )
  assert.equal(executeCalled, false)
  const [[propBRow]] = await q('SELECT status FROM ai_action_proposals WHERE id = ?', [pB.id])
  assert.equal(propBRow.status, 'rejected', '已软删会话的待确认提案绝不可切入 executing')
})

test('R7(MySQL): 50 条受保护旧会话不阻挡第 51 条起清理，且 error_json 为 NULL 或缺 $.code 的普通 failed 提案可被正常清理', async () => {
  const { createMysqlSessionStore } = req('backend/src/modules/assistant/session-store.mysql')
  const { cleanupStaleDeletedAiSessions } = req('backend/src/scheduler')
  const store = createMysqlSessionStore(pool)

  const protectedSessionIds = []
  for (let i = 0; i < 50; i++) {
    const s = await store.createSession({ userId: uid, title: `${suffix}_R7_PROT_${i}` })
    createdSessionIds.push(s.id)
    protectedSessionIds.push(s.id)
    const p = await store.createProposal({
      sessionId: s.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
      args: {}, preview: {}, preflightHash: `h-prot-${i}`, warehouseIdsSnapshot: [wh[0]],
      expiresAt: new Date(Date.now() + 600_000),
    })
    await q("UPDATE ai_action_proposals SET status = 'result_unknown' WHERE id = ?", [p.id])
    await q('UPDATE ai_sessions SET deleted_at = DATE_SUB(NOW(), INTERVAL 45 DAY) WHERE id = ?', [s.id])
  }

  // 第 51 条：普通 failed 且 error_json IS NULL（此前因 NULL IN (...) => NULL 永久清不掉）
  const sNullErr = await store.createSession({ userId: uid, title: `${suffix}_R7_51_NULL` })
  createdSessionIds.push(sNullErr.id)
  const pNullErr = await store.createProposal({
    sessionId: sNullErr.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h-51', warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  await q("UPDATE ai_action_proposals SET status = 'failed', error_json = NULL WHERE id = ?", [pNullErr.id])
  await q('UPDATE ai_sessions SET deleted_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id = ?', [sNullErr.id])

  // 第 52 条：普通 failed 且 error_json 缺少 $.code
  const sNoCode = await store.createSession({ userId: uid, title: `${suffix}_R7_52_NOCODE` })
  createdSessionIds.push(sNoCode.id)
  const pNoCode = await store.createProposal({
    sessionId: sNoCode.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h-52', warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  await q("UPDATE ai_action_proposals SET status = 'failed', error_json = ? WHERE id = ?", [JSON.stringify({ message: '参数错误无code' }), pNoCode.id])
  await q('UPDATE ai_sessions SET deleted_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id = ?', [sNoCode.id])

  // 第 53 条：明确已确认失败（kind=receipt_failure）→ 应可清理
  const sReceiptFail = await store.createSession({ userId: uid, title: `${suffix}_R7_53_RFAIL` })
  createdSessionIds.push(sReceiptFail.id)
  const pReceiptFail = await store.createProposal({
    sessionId: sReceiptFail.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h-53', warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  await q("UPDATE ai_action_proposals SET status = 'failed', error_json = ? WHERE id = ?", [JSON.stringify({ kind: 'receipt_failure', code: 'RECEIPT_NOT_FOUND' }), pReceiptFail.id])
  await q('UPDATE ai_sessions SET deleted_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id = ?', [sReceiptFail.id])

  // 第 54 条：含旧版误记待核提案（必须保留）+ 普通 rejected 提案（应被删掉）
  const sMixed = await store.createSession({ userId: uid, title: `${suffix}_R7_54_MIXED` })
  createdSessionIds.push(sMixed.id)
  const pLegacyProt = await store.createProposal({
    sessionId: sMixed.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h-54a', warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  const pRej = await store.createProposal({
    sessionId: sMixed.id, userId: uid, toolName: 'sale.create_draft', riskTier: 'R2',
    args: {}, preview: {}, preflightHash: 'h-54b', warehouseIdsSnapshot: [wh[0]],
    expiresAt: new Date(Date.now() + 600_000),
  })
  await q("UPDATE ai_action_proposals SET status = 'failed', error_json = ? WHERE id = ?", [JSON.stringify({ code: 'RECEIPT_NOT_FOUND', message: '旧版未分类' }), pLegacyProt.id])
  await q("UPDATE ai_action_proposals SET status = 'rejected' WHERE id = ?", [pRej.id])
  await q('UPDATE ai_sessions SET deleted_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id = ?', [sMixed.id])

  const stats = await cleanupStaleDeletedAiSessions(pool, { ttlDays: 30, sessionBatchSize: 50 })
  assert.ok(stats.deletedSessions >= 3, `单批清理应跨过 50 条受保护会话并清理 51/52/53，实际: ${JSON.stringify(stats)}`)

  const [remCleanable] = await q('SELECT id FROM ai_sessions WHERE id IN (?)', [[sNullErr.id, sNoCode.id, sReceiptFail.id]])
  assert.equal(remCleanable.length, 0, '第 51/52/53 条过期会话（含 NULL 与缺 code 的普通 failed）必须已彻底清理')

  const [remProt] = await q('SELECT COUNT(*) AS cnt FROM ai_sessions WHERE id IN (?)', [protectedSessionIds])
  assert.equal(Number(remProt[0].cnt), 50, '前 50 条受保护会话必须完整保留')

  const [mixedProps] = await q('SELECT id FROM ai_action_proposals WHERE session_id = ?', [sMixed.id])
  assert.deepEqual(mixedProps.map(r => r.id), [pLegacyProt.id], '混合会话仅保留旧版待核提案并清理普通 rejected 提案')
})

// 兼容历史不带正文指纹的创建回执。每轮只改变本夹具自建的回执和账号仓域。
for (const kind of ['stockcheck', 'transfer']) {
  test('F08(MySQL): ' + kind + ' POST 重试复核原单、回执绑定和当前权限', async t => {
    const base = kind + '.create'
    const key = suffix + '-RETRY-' + kind
    createdKeys.push(key)
    const stock = kind === 'stockcheck'
    const body = stock
      ? { warehouseId: wh[0], warehouseName: suffix, remark: key }
      : { fromWarehouseId: wh[0], fromWarehouseName: suffix, toWarehouseId: wh[1], toWarehouseName: suffix + 'B',
          items: [{ productId, productCode: suffix + '_P', productName: '合成商品', unit: '个', quantity: 1 }], remark: key }
    const submit = (input = body) => api('POST', '/api/' + kind, input, key)
    const first = await submit()
    assert.equal(first.status, 201)
    const id = first.body.data.id
    if (stock) createdCheckIds.push(id)
    else createdTransferIds.push(id)
    const [[row]] = await q('SELECT id,action,resource_type,resource_id FROM operation_requests WHERE request_key=? AND user_id=?', [key, uid])
    assert.ok(row.action.startsWith(base + '.'))
    assert.equal(Number(row.resource_id), Number(id))
    await t.test('同仓同内容并发重试只回原单', async () => {
      for (const retry of await Promise.all([submit(), submit()])) {
        assert.equal(retry.status, 201)
        assert.deepEqual(retry.body.data, first.body.data)
      }
    })
    await t.test('回执的资源编号错一位时不能回放', async () => {
      await q('UPDATE operation_requests SET resource_id=resource_id+1 WHERE id=?', [row.id])
      try {
        const invalid = await submit()
        assert.equal(invalid.status, 409)
        assert.equal(invalid.body.code, stock ? 'STOCKCHECK_CREATE_RECEIPT_INVALID' : 'TRANSFER_CREATE_RECEIPT_INVALID')
      } finally { await q('UPDATE operation_requests SET resource_id=? WHERE id=?', [id, row.id]) }
    })
    if (!stock) await t.test('合法改单后按当前两端复核，保留一端则可查，原两端均撤离则拒绝', async () => {
      try {
        await q('UPDATE transfer_orders SET from_warehouse_id=? WHERE id=?', [wh[2], id])
        const retry = await submit()
        assert.equal(retry.status, 201)
        assert.deepEqual(retry.body.data, first.body.data)
        await q('DELETE FROM user_warehouse_scope WHERE user_id=? AND warehouse_id=?', [uid, wh[1]])
        const denied = await submit()
        assert.equal(denied.status, 403)
        assert.equal(denied.body.code, 'WAREHOUSE_SCOPE_DENIED')
      } finally {
        await q('UPDATE transfer_orders SET from_warehouse_id=? WHERE id=?', [wh[0], id])
        await q('INSERT IGNORE INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [uid, wh[1]])
      }
    })
    await q('UPDATE operation_requests SET action=? WHERE id=?', [base, row.id])
    await t.test('原仓仍有权限的旧版回执可以回放，另一个合法仓不能冒充原单', async () => {
      const retry = await submit()
      assert.equal(retry.status, 201)
      assert.deepEqual(retry.body.data, first.body.data)
      const changed = await submit(stock ? { ...body, warehouseId: wh[1] } : { ...body, toWarehouseId: wh[2] })
      assert.equal(changed.status, 409)
      assert.equal(changed.body.code, stock ? 'STOCKCHECK_CREATE_RECEIPT_INVALID' : 'TRANSFER_CREATE_RECEIPT_INVALID')
    })
    await t.test('撤销原单仓域后，当前有权的新仓请求不得带回旧仓结果', async () => {
      await q('DELETE FROM user_warehouse_scope WHERE user_id=?', [uid])
      await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)', [uid, wh[2]])
      try {
        const denied = await submit(stock ? { ...body, warehouseId: wh[2] } : { ...body, fromWarehouseId: wh[2] })
        assert.equal(denied.status, 403)
        assert.equal(denied.body.code, 'WAREHOUSE_SCOPE_DENIED')
        assert.equal(denied.body.data?.id, undefined)
      } finally {
        await q('DELETE FROM user_warehouse_scope WHERE user_id=?', [uid])
        await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?),(?,?)', [uid, wh[0], uid, wh[1]])
      }
    })
    const [[count]] = stock
      ? await q('SELECT COUNT(*) AS n FROM inventory_checks WHERE remark=?', [key])
      : await q('SELECT COUNT(*) AS n FROM transfer_orders WHERE remark=?', [key])
    assert.equal(Number(count.n), 1)
  })
}

test('F08(MySQL): 盘点创建回执按当前权限核对，收回查看与创建后不能继续读取', async t => {
  const create = PERMISSIONS.STOCKCHECK_CREATE
  const view = PERMISSIONS.STOCKCHECK_VIEW
  const set = await receiptRole(t, [create, view])
  const key = suffix + '-SC-ACCESS'
  createdKeys.push(key)
  const first = await api('POST', '/api/stockcheck', { warehouseId: wh[0], warehouseName: suffix, remark: key }, key)
  assert.equal(first.status, 201, first.body.message)
  createdCheckIds.push(first.body.data.id)
  const read = action => api('GET', '/api/system/request-status/' + encodeURIComponent(key) + '?action=' + action)
  await set()
  for (const action of ['stockcheck.create', 'stockcheck']) {
    const denied = await read(action)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.data?.resourceId, undefined)
  }
  for (const permission of [view, create]) {
    await set(permission)
    const result = await read('stockcheck.create')
    assert.equal(result.status, 200)
    assert.equal(result.body.data.resourceId, first.body.data.id)
  }
})
