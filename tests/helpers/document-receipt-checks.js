'use strict'
const assert = require('node:assert/strict')
const { STATUS } = require('../../backend/src/utils/operationRequest')
const { PERMISSIONS: P } = require('../../backend/src/constants/permissions')

module.exports = async function checkDocumentReceipts({ pool, req, insert, sale, multi, scoped, ref, a, b, product, customer }) {
  const [[{ role_id: roleId }]] = await pool.query('SELECT role_id FROM sys_users WHERE id=?', [multi.id])
  const grant = perm => pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES (?,?)', [roleId, perm])
  const revoke = perm => pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?', [roleId, perm])
  await grant(P.SALE_ORDER_UPDATE)
  const id = await sale(a, 'DEL')
  await insert("INSERT INTO sale_order_items(order_id,warehouse_id,product_id,product_code,product_name,unit,quantity,unit_price,amount) VALUES (?,?,?,?,?,'个',1,5,5)",
    [id, b, product, ref, ref])
  const delivery = { key: ref+'DLV', action: 'sale.delivery-info:'+id }
  const input = { receiverName: '合成收件人', receiverPhone: '13800000000', receiverAddress: '测试省样本市合成路', changeReason: '权限回归' }
  const put = () => req('PUT', '/api/sale/'+id+'/delivery-info', multi, input, undefined, { 'X-Request-Key': delivery.key })
  const first = await put()
  assert.equal(first.status, 200, first.body.message)
  delivery.data = first.body.data
  for (const k of ['receiverName', 'receiverPhone', 'receiverAddress']) assert.equal(delivery.data[k], input[k])
  const read = (r, action=r.action, user=multi) => req('GET', '/api/system/request-status/'+r.key+'?action='+encodeURIComponent(action), user)
  const rows = [delivery]
  const add = async (action, type, source, data, visibleAfter=false) => {
    const key = ref+'DOC'+rows.length
    await insert('INSERT INTO operation_requests(request_key,action,user_id,status,response_json,resource_type,resource_id) VALUES(?,?,?,?,?,?,?)',
      [key, action, multi.id, STATUS.SUCCESS, JSON.stringify(data), type, source])
    rows.push({ key, action, data, visibleAfter })
  }
  // 历史回执与原单关联。授信审批不要求当前仍处于待处理状态。
  const credit = await insert(`INSERT INTO sale_credit_overrides (override_no,sale_order_id,sale_order_no,customer_id,customer_name,
    credit_limit,this_amount,over_amount,applicant_id,applicant_name) VALUES(?,?,?,?,?,0,5,5,?,?)`,
    [ref+'CR', id, ref+'DEL', customer, ref, multi.id, ref])
  await add('credit.approve.'+credit, 'credit_override', credit, { id: credit, status: 2 })
  await add('sale.update:'+id+'.aabbccddeeff0011', 'sale_order', id, null)
  await add('sale.cancel:'+id, 'sale_order', id, null)
  await add('fulfillment.sale.'+id+'.dates', 'sale', id, { id })
  const transfer = await insert(`INSERT INTO transfer_orders(order_no,from_warehouse_id,from_warehouse_name,
    to_warehouse_id,to_warehouse_name,operator_id,operator_name) VALUES(?,?,?,?,?,?,?)`,
    [ref+'DOC', b, ref+'B', a, ref+'A', multi.id, ref])
  for (const [type, docId] of [['sale', id], ['transfer', transfer]]) {
    const issue = await insert(`INSERT INTO order_fulfillment_issues(document_type,document_id,source_key,source,title,reason,action_path)
      VALUES(?,?,?,'manual','合成事项','查回原仓','/')`, [type, docId, ref])
    await add('fulfillment.'+type+'.'+docId+'.issue.'+issue, type, docId, { id:issue }, type==='transfer')
  }
  for (const [seq, warehouses] of [[1, [b]], [2, [a,b]]]) {
    const code = ref+'PLAN'+seq
    const plan = await insert('INSERT INTO procurement_plans(code,horizon_days,forecast_window,item_count,operator_id) VALUES(?,7,30,?,?)', [code, warehouses.length, multi.id])
    await pool.query('INSERT INTO procurement_plan_items(plan_id,warehouse_id,product_id) VALUES ?', [warehouses.map(w => [plan, w, product])])
    await add('procurement.plan.generate.'+String(seq).padStart(16,'0'), 'procurement_plan', plan, { id:plan, code, itemCount:warehouses.length }, seq===2)
  }

  const errors = []
  for (const r of rows) {
    const own = await read(r)
    assert.equal(own.status, 200, r.action+' '+own.body.message)
    assert.equal(own.body.data.status, 'success', r.action)
    assert.deepEqual(own.body.data.data ?? null, r.data, r.action)
    assert.equal((await read(r, r.action, scoped)).body.data.status, 'not_found')
  }
  await pool.query('DELETE FROM user_warehouse_scope WHERE warehouse_id=? AND user_id=?', [b, multi.id])
  try {
    assert.equal((await put()).status, 403)
    for (const r of rows) {
      for (const action of [r.action, r.action.split('.')[0]]) {
        const response = await read(r, action)
        if (r.visibleAfter) assert.deepEqual(response.body.data?.data, r.data, r.action)
        else if (response.status !== 403 || response.body.data?.data) errors.push([r.action, action, response.status, Object.keys(response.body.data?.data ?? {})])
      }
    }
  } finally {
    await pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES(?,?)', [multi.id, b])
  }
  await revoke(P.SALE_ORDER_VIEW)
  assert.deepEqual((await read(delivery)).body.data.data, delivery.data)
  await grant(P.SALE_ORDER_VIEW)
  await revoke(P.SALE_ORDER_UPDATE)
  assert.deepEqual((await read(delivery)).body.data.data, delivery.data)
  await revoke(P.SALE_ORDER_VIEW)
  try {
    const denied = await read(delivery, 'sale')
    if (denied.status !== 403 || denied.body.data?.data) errors.push(['配送查看和修改权限均已撤回', denied.status])
  } finally {
    await grant(P.SALE_ORDER_VIEW)
  }
  assert.deepEqual(errors, [])
  const mixed = rows.find(r => r.action.startsWith('procurement.plan.generate.') && r.visibleAfter)
  await pool.query('UPDATE procurement_plans SET deleted_at=NOW() WHERE id=?', [mixed.data.id])
  const expired = await read(mixed)
  assert.equal(expired.status, 409)
  assert.equal(expired.body.code, 'PROCUREMENT_GENERATE_RECEIPT_INVALID')
}
