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

before(async () => {
  const ins = async (sql, vals) => (await q(sql, vals))[0].insertId
  roleId = await ins('INSERT INTO sys_roles (name, code, remark, is_system) VALUES (?, ?, ?, 0)', [`角色_${suffix}`, `R_${suffix}`, 'F06/F08 独立库烟测'])
  const perms = [
    PERMISSIONS.FINANCE_EXPENSE_CREATE,
    PERMISSIONS.FINANCE_EXPENSE_VIEW,
    PERMISSIONS.TRANSFER_ORDER_CREATE,
    PERMISSIONS.TRANSFER_ORDER_VIEW,
    PERMISSIONS.STOCKCHECK_CREATE,
    PERMISSIONS.STOCKCHECK_VIEW,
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
  app.use('/api/transfer', req('backend/src/modules/transfer/transfer.routes'))
  app.use('/api/stockcheck', req('backend/src/modules/stockcheck/stockcheck.routes'))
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

async function api(method, urlPath, body, requestKey) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  if (requestKey) headers['X-Request-Key'] = requestKey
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
})
