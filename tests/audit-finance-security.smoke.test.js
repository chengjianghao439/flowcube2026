#!/usr/bin/env node
'use strict'

// F07 / F10：超管保护与改价审批流真实 MySQL 服务回归（原 F06/F08/F09 会计总账/凭证已退役）。
// 只允许显式指定的本机独立 test 库；不加载 .env。
const assert = require('node:assert/strict')
const { configureTestEnvironment } = require('./helpers/testEnvironment')
configureTestEnvironment()
const { pool } = require('../backend/src/config/db')
const bcrypt = require('../backend/node_modules/bcryptjs')
const users = require('../backend/src/modules/users/users.service')
const usersController = require('../backend/src/modules/users/users.controller')
const price = require('../backend/src/modules/price-change/price-change.service')

const prefix = `AF${Date.now().toString(36)}`
let seq = 0
const unique = () => `${prefix}${++seq}`
const ids = { users: [], roles: [], products: [], flows: [], requests: [] }
const insert = async (sql, args = []) => Number((await pool.query(sql, args))[0].insertId)
const row = async (sql, args = []) => (await pool.query(sql, args))[0][0]
const counts = { passed: 0, failed: 0 }
async function check(name, fn) {
  try { await fn(); counts.passed++; console.log(`[PASS] ${name}`) }
  catch (error) { counts.failed++; console.error(`[FAIL] ${name}: ${error.message}`) }
}
const rejectsCode = (fn, code) => assert.rejects(fn, error => error.code === code)

async function user(roleId) {
  const id = await insert('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',
    [unique(), await bcrypt.hash('Test-only-before-2026!', 4), '审计回归账号', roleId, '测试角色'])
  ids.users.push(id)
  return { userId: id, roleId, realName: '审计回归账号' }
}
async function product() {
  const id = await insert("INSERT INTO product_items (code,name,unit,cost_price,sale_price) VALUES (?,'审计回归商品','个',10,10)", [unique()])
  ids.products.push(id)
  return id
}

async function main() {
  // Role numbers do not grant reset permission. Own an explicit role without changing seed roles.
  const operatorRoleId = await insert('INSERT INTO sys_roles(code,name,is_system) VALUES(?,?,0)', [unique(), '审计密码管理'])
  ids.roles.push(operatorRoleId)
  await pool.query("INSERT INTO sys_role_permissions(role_id,permission) SELECT ?,permission FROM sys_role_permissions WHERE role_id=3 AND permission<>'user.reset_password'", [operatorRoleId])
  const admin = await user(1), operator = await user(operatorRoleId), normal = await user(3)

  await check('F07 非超管不能重置超管密码，不能信任调用者陈旧 roleId', async () => {
    const before = await row('SELECT password,token_version FROM sys_users WHERE id=?', [admin.userId])
    await rejectsCode(() => users.resetPassword(admin.userId, 'Test-only-after-2026!', { ...operator, roleId: 1 }), 'USER_ADMIN_PROTECTED')
    assert.deepEqual(await row('SELECT password,token_version FROM sys_users WHERE id=?', [admin.userId]), before)
  })
  await check('F07 HTTP controller 将实际操作人传入重置服务', async () => {
    let err = null
    const req = { params: { id: String(admin.userId) }, body: { newPassword: 'Test-only-after-2026!' }, user: operator }
    const res = { status() { return this }, json() { return this } }
    await usersController.resetPassword(req, res, e => { err = e })
    assert.equal(err?.code, 'USER_ADMIN_PROTECTED')
  })
  await check('F07 非超管不能删除、禁用、降级现有超管', async () => {
    await rejectsCode(() => users.softDelete(admin.userId, operator), 'USER_ADMIN_PROTECTED')
    await rejectsCode(() => users.update(admin.userId, { realName: '审计', isActive: false }, operator), 'USER_ADMIN_PROTECTED')
    await rejectsCode(() => users.update(admin.userId, { realName: '审计', isActive: true, roleId: 3 }, operator), 'USER_ADMIN_PROTECTED')
  })
  await check('F07 正常管理员重置普通账号/超管自助重置与令牌失效保持可用', async () => {
    const before = await row('SELECT password,token_version FROM sys_users WHERE id=?', [normal.userId])
    await rejectsCode(() => users.resetPassword(normal.userId, 'Test-only-after-2026!', operator), 'PERMISSION_DENIED')
    assert.deepEqual(await row('SELECT password,token_version FROM sys_users WHERE id=?', [normal.userId]), before)
    await pool.query("INSERT INTO sys_role_permissions(role_id,permission) VALUES(?,'user.reset_password')", [operatorRoleId])
    const old = await row('SELECT token_version FROM sys_users WHERE id=?', [normal.userId])
    await users.resetPassword(normal.userId, 'Test-only-after-2026!', operator)
    const changed = await row('SELECT password,token_version FROM sys_users WHERE id=?', [normal.userId])
    assert(await bcrypt.compare('Test-only-after-2026!', changed.password))
    assert.equal(Number(changed.token_version), Number(old.token_version || 0) + 1)
    await pool.query('UPDATE sys_users SET deleted_at=NULL,is_active=1,role_id=1 WHERE id=?', [admin.userId])
    await users.resetPassword(admin.userId, 'Test-only-self-2026!', admin)
    await pool.query("INSERT IGNORE INTO sys_role_permissions(role_id,permission) VALUES(?,'user.update')", [operatorRoleId])
    await users.update(normal.userId, { realName: '正常编辑', roleId: 3, isActive: true }, operator)
  })
  await check('F07 并发晋升目标角色时重置等待角色事务后拒绝', async () => {
    const target = await user(3)
    const conn = await pool.getConnection()
    let reset
    try {
      await conn.beginTransaction()
      await conn.query('UPDATE sys_users SET role_id=1 WHERE id=?', [target.userId])
      reset = users.resetPassword(target.userId, 'Test-only-race-2026!', operator).then(() => null, e => e)
      await new Promise(resolve => setTimeout(resolve, 100))
      await conn.commit()
      assert.equal((await reset)?.code, 'USER_ADMIN_PROTECTED')
    } finally { await conn.rollback(); conn.release(); if (reset) await reset }
  })
  await check('F10 无匹配、停用、金额不匹配审批流给出业务错误且不改价', async () => {
    const pid = await product()
    const f = await insert("INSERT INTO approval_flows (biz_type,name,min_amount,is_active) VALUES ('product_price',?,100,0)", [unique()])
    ids.flows.push(f)
    for (const active of [0, 1]) {
      await pool.query('UPDATE approval_flows SET is_active=? WHERE id=?', [active, f])
      const request = await price.create({ productId: pid, priceType: 'sale', newPrice: 20 }, normal)
      ids.requests.push(request.id)
      await rejectsCode(() => price.submit(request.id, normal), 'PRICE_CHANGE_APPROVAL_FLOW_REQUIRED')
      const state = await row('SELECT status,approval_id FROM price_change_requests WHERE id=?', [request.id])
      assert.equal(state.status, 1); assert.equal(state.approval_id, null)
      assert.equal(Number((await row('SELECT sale_price FROM product_items WHERE id=?', [pid])).sale_price), 10)
    }
    await pool.query('UPDATE approval_flows SET min_amount=0,is_active=1 WHERE id=?', [f])
    await insert('INSERT INTO approval_flow_steps (flow_id,step_order,approver_type,user_id) VALUES (?,1,3,?)', [f, admin.userId])
    const request = await price.create({ productId: pid, priceType: 'sale', newPrice: 20 }, normal)
    ids.requests.push(request.id)
    assert((await price.submit(request.id, normal)).approvalId > 0)
  })
}

async function cleanup() {
  for (const id of ids.requests) {
    await pool.query("DELETE FROM approval_instance_task_approvers WHERE instance_id IN (SELECT id FROM approval_instances WHERE biz_type='product_price' AND biz_id=?)", [id])
    await pool.query("DELETE FROM approval_instance_tasks WHERE instance_id IN (SELECT id FROM approval_instances WHERE biz_type='product_price' AND biz_id=?)", [id])
    await pool.query("DELETE FROM approval_instances WHERE biz_type='product_price' AND biz_id=?", [id])
    await pool.query('DELETE FROM price_change_requests WHERE id=?', [id])
  }
  for (const id of ids.flows) { await pool.query('DELETE FROM approval_flow_steps WHERE flow_id=?', [id]); await pool.query('DELETE FROM approval_flows WHERE id=?', [id]) }
  for (const id of ids.products) {
    await pool.query('DELETE FROM inventory_containers WHERE product_id=?', [id])
    await pool.query('DELETE FROM inventory_logs WHERE product_id=?', [id])
    await pool.query('DELETE FROM inventory_stock WHERE product_id=?', [id])
    await pool.query('DELETE FROM product_items WHERE id=?', [id])
  }
  for (const id of ids.users) await pool.query('DELETE FROM sys_users WHERE id=?', [id])
  for (const id of ids.roles) {
    await pool.query('DELETE FROM sys_role_permissions WHERE role_id=?', [id])
    await pool.query('DELETE FROM sys_roles WHERE id=?', [id])
  }
}

main().catch(e => { counts.failed++; console.error(e) }).finally(async () => {
  try { await cleanup() } catch (e) { counts.failed++; console.error('夹具清理失败:', e.message) }
  await pool.end()
  console.log(`${counts.passed} passed / ${counts.failed} failed`)
  process.exit(counts.failed ? 1 : 0)
})
