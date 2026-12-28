'use strict'
const assert = require('node:assert/strict')
const { PERMISSIONS: P } = require('../../backend/src/constants/permissions')
const { STATUS } = require('../../backend/src/utils/operationRequest')

module.exports = async function checkRefundReceipts({ pool, req, insert, sale, multi, scoped, ref, a, b, product }) {
  const [[{ role_id: roleId }]] = await pool.query('SELECT role_id FROM sys_users WHERE id=?', [multi.id])
  const grant = permission => pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES(?,?)', [roleId, permission])
  const revoke = permission => pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?', [roleId, permission])
  await grant(P.REFUND_ORDER_CREATE)
  await grant(P.REFUND_ORDER_EXECUTE)
  const saleOrderId = await sale(a, 'RF')
  await insert("INSERT INTO sale_order_items(order_id,warehouse_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES(?,?,?,?,?,'个',1,100,100)",
    [saleOrderId, b, product, ref, ref])
  const accountId = await insert('INSERT INTO finance_accounts(company_id,code,name,type,opening_balance,current_balance,is_active) VALUES(1,?,?,1,900,900,1)', [ref, ref])
  await insert('INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status,settlement_type) VALUES(2,?,?,?,100,100,0,3,2)', [saleOrderId, ref+'RF', ref])
  const key = ref+'CREATE', executeKey = ref+'EXECUTE', body = { saleOrderId, accountId, amount: 20 }
  const send = (k=key, data=body) => req('POST', '/api/refunds', multi, data, undefined, { 'X-Request-Key': k })
  const get = (k, action, user=multi) => req('GET', '/api/system/request-status/'+k+'?action='+encodeURIComponent(action), user)
  const first = await send()
  assert.equal(first.status, 200, first.body.message)
  const result = first.body.data
  assert.deepEqual((await send()).body.data, result)
  const [[created]] = await pool.query('SELECT action FROM operation_requests WHERE request_key=? AND user_id=?', [key, multi.id])
  assert.match(created.action, /^refund\.order\.create\.[0-9a-f]{16}$/)
  // 历史执行回执只用来核对查看边界，实际账务在财务套件另验。
  const execution = 'refund.execute.'+result.id
  await insert('INSERT INTO operation_requests(request_key,action,user_id,status,response_json,resource_type,resource_id) VALUES(?,?,?,?,?,?,?)',
    [executeKey, execution, multi.id, STATUS.SUCCESS, JSON.stringify({ ...result, amount:20 }), 'refund_order', result.id])
  const checks = [[key, 'refund.order.create', P.REFUND_ORDER_CREATE], [executeKey, execution, P.REFUND_ORDER_EXECUTE]]
  const failures = []
  const denied = async (k, action) => {
    const r = await get(k, action)
    if (r.status !== 403 || r.body.data?.data) failures.push([action, r.status, Object.keys(r.body.data?.data ?? {})])
  }
  for (const [k, action, perm] of checks) {
    for (const name of [action, 'refund']) {
      const own = (await get(k, name)).body.data
      assert.equal(own.status, 'success')
      assert.equal(own.data.refundNo, result.refundNo)
      if (own.refundRequestVersion !== 1) failures.push([name, 'missing version'])
    }
    assert.equal((await get(k, 'refund', scoped)).body.data.status, 'not_found')
    const missing = (await get(ref+'NONE', action)).body.data
    assert.equal(missing.status, 'not_found')
    if (missing.refundRequestVersion !== 1) failures.push([action, 'missing version on absent key'])
    await revoke(perm)
    try {
      await denied(k, action)
      await denied(k, 'refund')
      await denied(ref+'NONE', action)
    } finally { await grant(perm) }
  }
  await pool.query('DELETE FROM user_warehouse_scope WHERE warehouse_id=? AND user_id=?', [b, multi.id])
  try {
    assert.equal((await send()).status, 403)
    for (const [k, action] of checks) {
      await denied(k, action)
      await denied(k, 'refund')
    }
    await denied(key, created.action)
  } finally {
    await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES(?,?)', [multi.id, b])
  }
  const [[facts]] = await pool.query('SELECT COUNT(*) n, SUM(amount) held FROM refund_orders WHERE sale_order_id=?', [saleOrderId])
  assert.deepEqual([Number(facts.n), Number(facts.held)], [1,20])
  const noSale = await send(ref+'BAD', { saleOrderNo: ref+'MISSING', accountId, amount: 1 })
  assert.equal(noSale.status, 404)
  if (noSale.body.code !== 'REFUND_SALE_NOT_FOUND') failures.push(['missing sale code'])
  assert.deepEqual(failures, [])
}
