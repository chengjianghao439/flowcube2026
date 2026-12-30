'use strict'
const { warehouseScopeChange } = require('./helpers/warehouseScopeChange')
// Real HTTP negative authorization cases. Run only against an isolated synthetic test DB.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
process.env.DISABLE_PRINT_JOB_SWEEPER = '1'
const { prepareSmokeContext, login } = require('./helpers/smokeTestKit')
const bcrypt = require('../backend/node_modules/bcryptjs')
const { pool: appPool } = require('../backend/src/config/db')
const print = require('../backend/src/modules/print-jobs/print-jobs.service')
const prefix = 'AUDITFIX_' + Date.now()
let ctx, admin, limited, editor, applicant, peer, whB, foreignJob
const ownUsers = [], ownRoles = []
async function user(name, permissions, roleId = null) {
  const password = crypto.randomBytes(24).toString('hex')
  if (!roleId) {
    const [r] = await ctx.pool.query('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)', [prefix + name, name])
    roleId = r.insertId; ownRoles.push(roleId)
    if (permissions.length) await ctx.pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES ?', [permissions.map(p => [roleId, p])])
  }
  const [u] = await ctx.pool.query('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)', [prefix + name, bcrypt.hashSync(password, 10), name, roleId, name])
  ownUsers.push(u.insertId)
  if (roleId !== 1) await ctx.pool.query('INSERT INTO user_warehouse_scope (user_id,warehouse_id) VALUES (?,?)', [u.insertId, ctx.warehouse.id])
  const logged = await login(ctx.http, prefix + name, password)
  assert.ok(logged.token)
  return { id: u.insertId, token: logged.token, roleId }
}
before(async () => {
  require('./helpers/testEnvironment').validateTestEnvironment()
  ctx = await prepareSmokeContext()
  admin = await user('admin', [], 1)
  limited = await user('limited', ['pda.device.view', 'pda.device.manage', 'print.job.view', 'print.job.create', 'print.job.reprint', 'print.job.retry', 'print.client.consume'])
  editor = await user('editor', ['user.update', 'user.create'])
  applicant = await user('applicant', ['sale.credit.override.apply'])
  peer = await user('peer', ['sale.credit.override.apply'])
  const [w] = await ctx.pool.query('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [prefix, 'Audit foreign warehouse'])
  whB = w.insertId
  // 新任务拒绝打印机与任务仓不一致。用旧配置留下的异仓行单独验证，同一电脑也不能越权查看、领取或回报。
  const [legacy] = await ctx.pool.query(
    "INSERT INTO print_jobs (printer_id, warehouse_id, job_type, title, content_type, content, ref_type, ref_id, status) VALUES (?, ?, 'waybill', ?, 'zpl', '^XA^FDAUDIT^FS^XZ', 'waybill', 999999, 0)",
    [ctx.printer.id, whB, prefix],
  )
  foreignJob = { id: legacy.insertId }
})
after(async () => {
  if (ctx) {
    if (foreignJob) await ctx.pool.query('DELETE FROM print_jobs WHERE id=? AND warehouse_id=? AND title=?', [foreignJob.id, whB, prefix])
    if (ownUsers.length) {
      await ctx.pool.query('DELETE FROM user_warehouse_scope WHERE user_id IN (?)', [ownUsers])
      await ctx.pool.query('UPDATE sys_users SET is_active=0,deleted_at=NOW() WHERE id IN (?)', [ownUsers])
    }
    if (ownRoles.length) {
      await ctx.pool.query('DELETE FROM sys_role_permissions WHERE role_id IN (?)', [ownRoles])
      await ctx.pool.query('DELETE FROM sys_roles WHERE id IN (?)', [ownRoles])
    }
    await ctx.close()
  }
  await appPool.end()
})
test('创建任务时打印机必须属于任务仓库', async () => {
  await assert.rejects(print.create({
    printerId: ctx.printer.id, warehouseId: whB, jobType: 'waybill', title: prefix, contentType: 'zpl', content: '^XA^XZ',
  }), { statusCode: 403, code: 'PRINT_WAREHOUSE_MISMATCH' })
})
test('print reprint rejects foreign warehouse before enqueue', async () => {
  assert.equal((await ctx.http.get('/api/print-jobs/' + foreignJob.id, { token: limited.token })).status, 403)
  const r = await ctx.http.post('/api/print-jobs/barcodes/reprint', { token: limited.token, json: { category: 'logistics', recordId: foreignJob.id } })
  assert.equal(r.status, 403)
})
test('all print completion routes require resource scope even with matching station', async () => {
  for (const action of ['complete-local', 'complete-client', 'fail-client', 'retry']) {
    const r = await ctx.http.post(`/api/print-jobs/${foreignJob.id}/${action}`, { token: limited.token, headers: ctx.printer.clientHeaders, json: { ackToken: 'audit-invalid' } })
    assert.equal(r.status, 403, action)
    assert.equal(r.data.code, 'WAREHOUSE_SCOPE_DENIED', action)
  }
})
test('claim only consumes authorized jobs and preserves foreign pending job', async () => {
  const own = await print.create({ printerId: ctx.printer.id, warehouseId: ctx.warehouse.id, jobType: 'waybill', title: 'Audit own', contentType: 'zpl', content: '^XA^FDAUDIT^FS^XZ' })
  const r = await ctx.http.post('/api/print-jobs/claim-client', { token: limited.token, headers: ctx.printer.clientHeaders, json: { limit: 10 } })
  assert.equal(r.status, 200)
  assert.ok(r.data.data.some(j => j.id === own.id))
  assert.ok(r.data.data.every(j => j.warehouseId === ctx.warehouse.id))
  const [[job]] = await ctx.pool.query('SELECT status FROM print_jobs WHERE id=?', [foreignJob.id])
  assert.equal(job.status, 0)
})
test('manual print creation rejects caller-supplied foreign warehouse', async () => {
  const r = await ctx.http.post('/api/print-jobs', { token: limited.token, json: { printerId: ctx.printer.id, warehouseId: whB, contentType: 'zpl', content: '^XA^XZ', title: 'Audit denied' } })
  assert.equal(r.status, 403)
})
test('manual print cannot forge business references or use a foreign printer', async () => {
  const body = { printerId: ctx.printer.id, warehouseId: ctx.warehouse.id, contentType: 'zpl', content: '^XA^XZ', title: 'Audit raw' }
  const forged = await ctx.http.post('/api/print-jobs', { token: limited.token, json: { ...body, refType: 'outbound_package', refId: 999999 } })
  assert.equal(forged.status, 400)
  const [printer] = await ctx.pool.query('INSERT INTO printers (name,code,type,warehouse_id,status) VALUES (?,?,?,?,1)', ['Audit foreign', prefix + '_PR', 1, whB])
  const denied = await ctx.http.post('/api/print-jobs', { token: limited.token, json: { ...body, printerId: printer.insertId } })
  assert.equal(denied.status, 403)
  const own = await ctx.http.post('/api/print-jobs', { token: limited.token, json: body })
  assert.equal(own.status, 201)
})
test('assignable roles reflect permission subset; unknown roles never silently fall back', async () => {
  const allowed = await ctx.http.get('/api/users/assignable-roles', { token: editor.token })
  assert.equal(allowed.status, 200)
  assert.ok(allowed.data.data.some(r => r.id === editor.roleId))
  assert.ok(!allowed.data.data.some(r => r.id === limited.roleId || r.id === 1))
  const denied = await ctx.http.get('/api/users/assignable-roles', { token: applicant.token })
  assert.equal(denied.status, 403)
  const missing = await ctx.http.put('/api/users/' + peer.id, { token: admin.token, json: { realName: 'Audit peer', roleId: 99999999, isActive: true } })
  assert.equal(missing.status, 400)
})
test('仅不限仓管理者能设置共用设备，单仓操作员自动选仓且不能越权切仓', async () => {
  const url = '/api/pda-devices'
  const create = (token, warehouseId) => ctx.http.post(url, { token, json: { deviceName: prefix + ' device', warehouseId } })
  assert.equal((await create(limited.token, null)).status, 403)
  assert.equal((await create(limited.token, whB)).status, 403)
  const own = await create(limited.token, ctx.warehouse.id)
  assert.equal(own.status, 201)
  const id = own.data.data.id
  const move = (token, warehouseId) => ctx.http.put(url + '/' + id, { token, json: { warehouseId } })
  assert.equal((await move(limited.token, null)).status, 403)
  assert.equal((await move(limited.token, whB)).status, 403)
  const [[device]] = await ctx.pool.query('SELECT warehouse_id FROM pda_devices WHERE id=?', [id])
  assert.equal(Number(device.warehouse_id), Number(ctx.warehouse.id))
  assert.equal((await move(admin.token, null)).status, 200)
  assert.equal((await ctx.http.get(url + '/' + id, { token: limited.token })).status, 403)
  const exchange = warehouse_id => ctx.http.post('/api/pda/sessions', { token: limited.token, json: {
    device_code: own.data.data.deviceCode, device_secret: own.data.data.deviceSecret, warehouse_id,
  } })
  const auto = await exchange()
  assert.equal(auto.status, 200)
  assert.equal(auto.data.data.warehouse_id, ctx.warehouse.id)
  assert.deepEqual(auto.data.data.warehouse_options.map(w => w.id), [ctx.warehouse.id])
  const forbidden = await exchange(whB)
  assert.equal(forbidden.status, 403)
  assert.deepEqual(forbidden.data.data.warehouse_options.map(w => w.id), [ctx.warehouse.id])
  assert.equal(forbidden.data.data.session_token, undefined)
  const headers = { 'X-Client': 'pda', 'X-PDA-Session': auto.data.data.session_token }
  await ctx.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?', [whB, limited.id])
  try {
    const denied = await ctx.http.post('/api/pda/sessions/renew', { token: limited.token, headers })
    assert.equal(denied.status, 403)
    const reassigned = await exchange()
    assert.equal(reassigned.data.data.warehouse_id, whB)
    await ctx.pool.query('UPDATE inventory_warehouses SET is_active=0 WHERE id=?', [whB])
    const inactive = await ctx.http.post('/api/pda/sessions/renew', {
      token: limited.token, headers: { ...headers, 'X-PDA-Session': reassigned.data.data.session_token },
    })
    assert.equal(inactive.status, 403)
    const unavailable = await exchange()
    assert.equal(unavailable.status, 403)
    assert.equal(unavailable.data.code, 'PDA_WAREHOUSE_UNAVAILABLE')
    assert.deepEqual(unavailable.data.data.warehouse_options, [])
    assert.equal(unavailable.data.data.session_token, undefined)
  } finally {
    await ctx.pool.query('UPDATE inventory_warehouses SET is_active=1 WHERE id=?', [whB])
    await ctx.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?', [ctx.warehouse.id, limited.id])
  }
})
test('仅可删除已停用的 PDA，保留历史并阻止重新启用、改绑、换密钥和换票', async () => {
  const url = '/api/pda-devices'
  const auth = { token: limited.token }
  const created = await ctx.http.post(url, { ...auth, json: { deviceName: prefix + ' delete', warehouseId: ctx.warehouse.id } })
  assert.equal(created.status, 201)
  const { id, deviceCode, deviceSecret } = created.data.data
  const path = url + '/' + id
  const key = 'device-' + crypto.randomUUID()
  const remove = (requestKey = key) => ctx.http.delete(path, { ...auth, headers: { 'X-Request-Key': requestKey } })
  const change = status => ctx.http.put(path + '/status', { ...auth, json: { status } })
  const exchange = () => ctx.http.post('/api/pda/sessions', { ...auth, json: { device_code: deviceCode, device_secret: deviceSecret } })
  const session = await exchange()
  assert.equal(session.status, 200)
  assert.equal((await remove()).status, 409)
  assert.equal((await change('retired')).status, 200)
  assert.equal((await remove()).status, 409)
  assert.equal((await change('disabled')).status, 200)
  assert.equal((await ctx.http.delete(path, auth)).status, 400)
  assert.equal((await remove('x'.repeat(81))).status, 400)
  assert.equal((await ctx.http.delete(path, { token: peer.token, headers: { 'X-Request-Key': key } })).status, 403)
  const [first, retry] = await Promise.all([remove(), remove()])
  assert.equal(first.status, 200)
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.data.data, first.data.data)
  assert.equal((await remove(key + '-new')).status, 404)
  const list = await ctx.http.get(url + '?keyword=' + deviceCode, auth)
  assert.deepEqual(list.data.data.list, [])
  assert.equal(list.data.data.pagination.total, 0)
  assert.equal((await ctx.http.get(path, auth)).status, 404)
  assert.equal((await change('active')).status, 404)
  assert.equal((await ctx.http.put(path, { ...auth, json: { deviceName: '已删除设备不允许改名' } })).status, 404)
  assert.equal((await ctx.http.post(path + '/reset-secret', auth)).status, 404)
  assert.equal((await exchange()).data.code, 'PDA_DEVICE_NOT_FOUND')
  const headers = { 'X-Client': 'pda', 'X-PDA-Session': session.data.data.session_token }
  assert.equal((await ctx.http.post('/api/pda/sessions/renew', { ...auth, headers })).status, 403)
  const [[row]] = await ctx.pool.query(
    'SELECT d.deleted_at, s.revoked_at FROM pda_devices d JOIN pda_device_sessions s ON s.device_id=d.id WHERE d.id=?', [id])
  assert.ok(row.deleted_at && row.revoked_at)
  const receipt = () => ctx.http.get('/api/system/request-status/' + key + '?action=pdaDevice', auth)
  assert.equal((await receipt()).data.data.status, 'success')
  await ctx.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?', [whB, limited.id])
  try {
    assert.equal((await remove()).status, 403)
    assert.equal((await receipt()).status, 403)
  } finally {
    await ctx.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?', [ctx.warehouse.id, limited.id])
  }
})
test('限仓管理者不能删除其他仓和共用 PDA，同一请求键按设备分别生效', async () => {
  const adminAuth = { token: admin.token }
  const url = '/api/pda-devices'
  const headers = { 'X-Request-Key': crypto.randomUUID() }
  for (const warehouseId of [whB, null]) {
    const created = await ctx.http.post(url, { ...adminAuth, json: { deviceName: prefix + ' restricted', warehouseId } })
    const path = url + '/' + created.data.data.id
    assert.equal((await ctx.http.put(path + '/status', { ...adminAuth, json: { status: 'disabled' } })).status, 200)
    assert.equal((await ctx.http.delete(path, { token: limited.token, headers })).status, 403)
    assert.equal((await ctx.http.delete(path, { ...adminAuth, headers })).status, 200)
    assert.equal((await ctx.http.get(path, adminAuth)).status, 404)
  }
})
test('同一台已停用 PDA 同时启用和删除只能有一个操作生效', async () => {
  const auth = { token: admin.token }
  const created = await ctx.http.post('/api/pda-devices', { ...auth, json: { deviceName: prefix + ' race', warehouseId: null } })
  const { id } = created.data.data
  const path = '/api/pda-devices/' + id
  const change = status => ctx.http.put(path + '/status', { ...auth, json: { status } })
  assert.equal((await change('disabled')).status, 200)
  const [removed, enabled] = await Promise.all([
    ctx.http.delete(path, { ...auth, headers: { 'X-Request-Key': crypto.randomUUID() } }),
    change('active'),
  ])
  const [[row]] = await ctx.pool.query('SELECT status, deleted_at FROM pda_devices WHERE id=?', [id])
  if (row.deleted_at) {
    assert.deepEqual([removed.status, enabled.status, row.status], [200, 404, 'disabled'])
  } else {
    assert.deepEqual([removed.status, enabled.status, row.status], [409, 200, 'active'])
    assert.equal((await change('disabled')).status, 200)
  }
})
test('non-admin cannot change own role but can edit own profile without role change', async () => {
  const forbidden = await ctx.http.put('/api/users/' + editor.id, { token: editor.token, json: { realName: 'Audit editor', roleId: 2, isActive: true } })
  assert.equal(forbidden.status, 403)
  const profile = await ctx.http.put('/api/users/' + editor.id, { token: editor.token, json: { realName: 'Audit editor renamed', roleId: editor.roleId, isActive: true } })
  assert.equal(profile.status, 200)
})
test('admin can assign a valid custom role; ordinary editor cannot grant permissions they do not own', async () => {
  const assigned = await ctx.http.put('/api/users/' + peer.id, { token: admin.token, json: { realName: 'Audit peer', roleId: limited.roleId, isActive: true } })
  assert.equal(assigned.status, 200)
  const escalated = await ctx.http.put('/api/users/' + peer.id, { token: editor.token, json: { realName: 'Audit peer', roleId: 2, isActive: true } })
  assert.equal(escalated.status, 403)
})
test('credit overrides without a matching approval flow fail closed and leave draft intact', async () => {
  const [flows] = await ctx.pool.query("SELECT id,is_active FROM approval_flows WHERE biz_type='sale_credit_override'")
  const [[customer]] = await ctx.pool.query('SELECT credit_limit FROM sale_customers WHERE id=?', [ctx.customer.id])
  try {
    await ctx.pool.query("UPDATE approval_flows SET is_active=0 WHERE biz_type='sale_credit_override'")
    await ctx.pool.query('UPDATE sale_customers SET credit_limit=1 WHERE id=?', [ctx.customer.id])
    const [order] = await ctx.pool.query('INSERT INTO sale_orders (order_no,customer_id,customer_name,warehouse_id,warehouse_name,total_amount,discount_amount,status,operator_id,operator_name) VALUES (?,?,?,?,?,100,0,1,?,?)', [prefix + 'SO', ctx.customer.id, 'Audit synthetic', ctx.warehouse.id, 'Audit warehouse', applicant.id, 'Audit applicant'])
    await ctx.pool.query("INSERT INTO sale_order_items (order_id,product_id,product_code,product_name,unit,quantity,unit_price,amount,warehouse_id,warehouse_name) VALUES (?,?,?,'Audit synthetic','个',1,100,100,?,?)",[order.insertId,ctx.product.id,ctx.product.code,ctx.warehouse.id,ctx.warehouse.name])
    const created = await ctx.http.post('/api/credit-overrides', { token: applicant.token, json: { saleOrderId: order.insertId, reason: 'Audit missing flow' } })
    assert.equal(created.status, 201)
    const id = created.data.data.id
    const submitted = await ctx.http.post(`/api/credit-overrides/${id}/submit`, { token: applicant.token, json: {} })
    assert.equal(submitted.status, 409)
    const [[row]] = await ctx.pool.query('SELECT status FROM sale_credit_overrides WHERE id=?', [id])
    assert.equal(row.status, 1)
    // Existing legacy pending row must also refuse the missing-instance fallback.
    await ctx.pool.query('UPDATE sale_credit_overrides SET status=2 WHERE id=?', [id])
    const approved = await ctx.http.post(`/api/credit-overrides/${id}/approve`, { token: admin.token, json: {} })
    assert.equal(approved.status, 409)
    const rejected = await ctx.http.post(`/api/credit-overrides/${id}/reject`, { token: admin.token, json: { reason: 'audit' } })
    assert.equal(rejected.status, 409)
  } finally {
    for (const f of flows) await ctx.pool.query('UPDATE approval_flows SET is_active=? WHERE id=?', [f.is_active, f.id])
    await ctx.pool.query('UPDATE sale_customers SET credit_limit=? WHERE id=?', [customer.credit_limit, ctx.customer.id])
  }
})

test('new users inherit creator warehouse scope and delegated scope cannot exceed creator', async () => {
  const password = crypto.randomBytes(24).toString('hex'), username = prefix + 'child'
  const created = await ctx.http.post('/api/users', { token: editor.token, json: { username, password, realName: 'Audit child', roleId: editor.roleId } })
  assert.equal(created.status, 201)
  const id = created.data.data.id; ownUsers.push(id)
  const [scopes] = await ctx.pool.query('SELECT warehouse_id FROM user_warehouse_scope WHERE user_id=?', [id])
  assert.deepEqual(scopes.map(r => Number(r.warehouse_id)), [ctx.warehouse.id])
  for (const warehouseIds of [[], [whB], [ctx.warehouse.id, whB]]) {
    const denied = await ctx.http.put(`/api/users/${id}/warehouse-scope`, { token: editor.token, json: { warehouseIds } })
    assert.equal(denied.status, 403)
  }
  const allowed = await ctx.http.put(`/api/users/${id}/warehouse-scope`, { token: editor.token, json: { warehouseIds: [ctx.warehouse.id] } })
  assert.equal(allowed.status, 200)
  const createdPrinterUser = await ctx.http.post('/api/users', { token: admin.token, json: { username: prefix + 'printerchild', password, realName: 'Audit print child', roleId: limited.roleId } })
  assert.equal(createdPrinterUser.status, 201)
  const printerChild = createdPrinterUser.data.data.id; ownUsers.push(printerChild)
  const scoped = await ctx.http.put(`/api/users/${printerChild}/warehouse-scope`, { token: admin.token, json: await warehouseScopeChange(ctx.http, admin.token, printerChild, [ctx.warehouse.id]) })
  assert.equal(scoped.status, 200)
  const logged = await login(ctx.http, prefix + 'printerchild', password)
  assert.equal((await ctx.http.get('/api/print-jobs/' + foreignJob.id, { token: logged.token })).status, 403)
})
test('role assignment waits for deletion lock and refuses a deleted custom role', async () => {
  const svc = require('../backend/src/modules/users/users.service')
  const [role] = await ctx.pool.query('INSERT INTO sys_roles(code,name,is_system) VALUES (?,?,0)', [prefix + 'race-role', 'Audit race'])
  ownRoles.push(role.insertId)
  const c = await appPool.getConnection()
  let pending, settled = false
  try {
    await c.beginTransaction()
    await c.query('SELECT id FROM sys_roles WHERE id=? FOR UPDATE', [role.insertId])
    pending = svc.update(peer.id, { realName: 'Audit peer', roleId: role.insertId, isActive: true }, { userId: admin.id, roleId: 1 }).then(value => ({ value }), error => ({ error })).then(result => { settled = true; return result })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(settled, false, 'role assignment must wait for role lock')
    await c.query('DELETE FROM sys_roles WHERE id=?', [role.insertId]); await c.commit()
    assert.equal((await pending).error?.code, 'ROLE_NOT_FOUND')
  } finally { await c.rollback(); c.release(); if (pending) await pending }
})
test('role deletion rechecks committed user references after waiting for role lock', async () => {
  const roles = require('../backend/src/modules/roles/roles.service')
  const [role] = await ctx.pool.query('INSERT INTO sys_roles(code,name,is_system) VALUES (?,?,0)', [prefix + 'delete-role', 'Audit delete'])
  ownRoles.push(role.insertId)
  const c = await appPool.getConnection()
  let pending
  try {
    await c.beginTransaction()
    await c.query('SELECT id FROM sys_roles WHERE id=? FOR UPDATE', [role.insertId])
    const [u] = await c.query('INSERT INTO sys_users(username,password,real_name,role_id,role_name) VALUES (?,?,?,?,?)', [prefix + 'pendingchild', 'synthetic-disabled', 'Audit pending', role.insertId, 'Audit delete'])
    ownUsers.push(u.insertId)
    pending = roles.remove(role.insertId).then(() => null, error => error)
    await new Promise(resolve => setTimeout(resolve, 150))
    await c.commit()
    assert.equal((await pending)?.statusCode, 409)
    const [[present]] = await ctx.pool.query('SELECT id FROM sys_roles WHERE id=?', [role.insertId])
    assert.ok(present)
  } finally { await c.rollback(); c.release(); if (pending) await pending }
})
