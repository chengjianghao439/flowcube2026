'use strict'
// Current credit workflow only. Connection targets are explicit loopback test DBs.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { prepareSmokeContext, login } = require('./helpers/smokeTestKit')
const bcrypt = require('../backend/node_modules/bcryptjs')
let ctx, applicant, applicantId, finance, financeId, noRights, admin, adminId, productId
const flowByOrder = new Map()
const ref = 'reapply' + crypto.randomBytes(5).toString('hex')
const status = (r, n) => assert.equal(r.status, n, JSON.stringify(r.data))
const post = (path, json = {}, token = applicant) => ctx.http.post(path, { token, json, headers: { 'X-Request-Key': crypto.randomUUID() } })
const detail = async id => (await ctx.http.get(`/api/credit-overrides/${id}`, { token: applicant })).data.data
before(async () => {
  ctx = await prepareSmokeContext()
  const logged = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!'); admin = logged.token || logged.data?.token
  const [[u]] = await ctx.pool.query("SELECT id FROM sys_users WHERE username='smoke_admin' AND deleted_at IS NULL"); adminId = u.id
  const [r] = await ctx.pool.query('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)', [ref, '合成重新申请'])
  const rights = ['sale.order.create','sale.order.update','sale.order.view','sale.order.reserve','sale.order.release','sale.order.cancel','sale.credit.override.apply','sale.credit.override.view']
  await ctx.pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES ?', [rights.map(p => [r.insertId,p])])
  const [user] = await ctx.pool.query('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)', [ref,bcrypt.hashSync('SyntheticReapply123!',4),'合成申请人',r.insertId,'合成重新申请']); applicantId=user.insertId
  const signed = await login(ctx.http, ref, 'SyntheticReapply123!'); applicant = signed.token || signed.data?.token
  for (const [suffix, permissions] of [['finance',['sale.credit.override.approve','sale.credit.override.view','approval.task.view']],['none',[]]]) {
    const [role] = await ctx.pool.query('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)',[ref+suffix,'合成同步资格'])
    if (permissions.length) await ctx.pool.query('INSERT INTO sys_role_permissions (role_id,permission) VALUES ?',[permissions.map(p=>[role.insertId,p])])
    const [created] = await ctx.pool.query('INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',[ref+suffix,bcrypt.hashSync('SyntheticReapply123!',4),'合成同步资格',role.insertId,'合成同步资格'])
    const logged = await login(ctx.http,ref+suffix,'SyntheticReapply123!'), token=logged.token || logged.data?.token
    if (suffix==='finance') { finance=token;financeId=created.insertId } else noRights=token
  }
  const [p] = await ctx.pool.query("INSERT INTO product_items (code,name,unit,sale_price_a,cost_price,avg_cost) VALUES (?,?,'个',1,1,1)", [ref,'合成重新申请商品']); productId = p.insertId
  const engine = require('../backend/src/engine/containerEngine'), conn = await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    const c = await engine.createContainer(conn, { productId,warehouseId:ctx.warehouse.id,initialQty:30,locationId:ctx.location.id,sourceType:engine.SOURCE_TYPE.MANUAL,sourceRefId:productId,remark:'本用例合成铺底',containerStatus:engine.CONTAINER_STATUS.PENDING_PUTAWAY })
    await engine.promotePendingContainerToActive(conn,c.containerId,productId,ctx.warehouse.id)
    await conn.commit()
  } catch(e) { await conn.rollback(); throw e } finally { conn.release() }
})
after(async () => { if (ctx) await ctx.close(); await require('../backend/src/config/db').pool.end() })

async function order() {
  const [c] = await ctx.pool.query('INSERT INTO sale_customers (code,name,credit_limit) VALUES (?,?,1)', [ref+crypto.randomBytes(3).toString('hex'),'合成重新申请客户'])
  const price = 7000 + c.insertId * 10
  const body = { customerId:c.insertId,customerName:'合成重新申请客户',warehouseId:ctx.warehouse.id,warehouseName:ctx.warehouse.name,items:[{productId,productCode:ref,productName:'合成重新申请商品',unit:'个',quantity:2,unitPrice:price}] }
  const r = await post('/api/sale',body); status(r,201)
  return { id:Number(r.data.data.id),body,price }
}
async function request(o, approve = true, expiresAt) {
  const [f] = await ctx.pool.query("INSERT INTO approval_flows (biz_type,name,min_amount,max_amount,is_active) VALUES ('sale_credit_override',?,?,?,1)", [ref,2*o.price-1,2*o.price-1])
  flowByOrder.set(o.id,f.insertId)
  await ctx.pool.query('INSERT INTO approval_flow_steps (flow_id,step_order,approver_type,user_id) VALUES (?,1,3,?)', [f.insertId,adminId])
  const r = await post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成首轮授信',...(expiresAt?{expiresAt}:{})}); status(r,201)
  const id = r.data.data.id
  status(await post(`/api/credit-overrides/${id}/submit`),200)
  if (approve) {
    const task = (await detail(id)).currentTaskId || (await ctx.http.get(`/api/credit-overrides/${id}`,{token:admin})).data.data.currentTaskId
    status(await post(`/api/credit-overrides/${id}/approve`,{expectedTaskId:task},admin),200)
  }
  return id
}
async function history(id) {
  const [document] = await ctx.pool.query('SELECT * FROM sale_credit_overrides WHERE id=?',[id])
  const [instances] = await ctx.pool.query("SELECT * FROM approval_instances WHERE biz_type='sale_credit_override' AND biz_id=? ORDER BY id",[id])
  const [tasks] = await ctx.pool.query("SELECT t.* FROM approval_instance_tasks t JOIN approval_instances i ON i.id=t.instance_id WHERE i.biz_type='sale_credit_override' AND i.biz_id=? ORDER BY t.id",[id])
  const [actions] = await ctx.pool.query('SELECT * FROM sale_credit_approval_actions WHERE override_id=? ORDER BY id',[id])
  return JSON.stringify({document,instances,tasks,actions})
}
async function changed(o) {
  const d = (await ctx.http.get(`/api/sale/${o.id}`,{token:applicant})).data.data
  const r = await ctx.http.put(`/api/sale/${o.id}`,{token:applicant,json:{...o.body,items:[{...o.body.items[0],unitPrice:o.price+1}],expectedEditFingerprint:d.editFingerprint,changeReason:'合成修改单价'},headers:{'X-Request-Key':crypto.randomUUID()}})
  status(r,200)
}
async function invalidReserve(o, reason) {
  const r = await post(`/api/sale/${o.id}/reserve`); status(r,409)
  assert.equal(r.data.code,'CREDIT_APPROVAL_INVALID')
  assert.equal(r.data.data.reasonCode,reason)
  assert.match(r.data.message,/原批准已失效/)
  return r.data.message
}
async function reapply(o, id, why) {
  const original = await history(id)
  const before = await detail(id)
  assert.equal(before.status,3); assert.equal(before.approvalValidity,'invalid'); assert.equal(before.approvalInvalidReasonCode,why)
  const r = await post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成重新申请'}); status(r,201)
  assert.notEqual(r.data.data.id,id)
  assert.equal((await detail(r.data.data.id)).status,1)
  assert.equal(await history(id),original,'旧申请、审批实例、节点和逐节点审计必须逐字段保留')
  assert.equal((await detail(id)).approvalInvalidReasonCode,'SUPERSEDED')
  return r.data.data.id
}

test('改价后明确提示失效、无需取消旧批准即可重新申请，完整保留历史',async()=>{
  const o=await order(), id=await request(o)
  await changed(o)
  const message=await invalidReserve(o,'CONTENT_CHANGED')
  const conn=await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[current]]=await conn.query('SELECT * FROM sale_orders WHERE id=? FOR UPDATE',[o.id])
    const ship=require('../backend/src/modules/warehouse-tasks/warehouse-tasks.ship')
    await assert.rejects(ship.assertCreditWithinLimit(conn,current.customer_id,Number(current.total_amount),{userId:adminId,roleId:1},o.id),e=>e.code==='CREDIT_APPROVAL_INVALID' && e.message===message)
    await conn.rollback()
  } finally {conn.release()}
  await reapply(o,id,'CONTENT_CHANGED')
})

test('无内容证明的旧批准不补证、不恢复，也不阻塞新的正常申请',async()=>{
  const o=await order(), id=await request(o)
  // Only this case's synthetic proof is removed to model a pre-294 approval.
  await ctx.pool.query('DELETE FROM sale_credit_approval_proofs WHERE override_id=?',[id])
  await invalidReserve(o,'MISSING_PROOF')
  await reapply(o,id,'MISSING_PROOF')
  const [[r]]=await ctx.pool.query('SELECT COUNT(*) n FROM sale_credit_approval_proofs WHERE override_id=?',[id]);assert.equal(Number(r.n),0)
})

test('过期后保留原预占，禁止新增占库，部分占库单可重申且仍能正常释放',async()=>{
  const o=await order(), id=await request(o,true,new Date(Date.now()+86400000).toISOString())
  const [[item]]=await ctx.pool.query('SELECT id FROM sale_order_items WHERE order_id=?',[o.id])
  status(await post(`/api/sale/${o.id}/reserve`,{items:[{id:item.id,warehouseId:ctx.warehouse.id,warehouseName:ctx.warehouse.name,qty:1}]}),200)
  const stock=async()=>{const [r]=await ctx.pool.query('SELECT quantity,reserved FROM inventory_stock WHERE product_id=? AND warehouse_id=?',[productId,ctx.warehouse.id]);return JSON.stringify(r)}
  const originalStock=await stock()
  await ctx.pool.query('UPDATE sale_credit_approval_proofs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE override_id=?',[id])
  await invalidReserve(o,'EXPIRED')
  assert.equal(await stock(),originalStock)
  await reapply(o,id,'EXPIRED')
  assert.equal(await stock(),originalStock,'新申请不会释放或重新构造原预占')
  const another=await post('/api/sale',o.body);status(another,201)
  const [orders]=await ctx.pool.query('SELECT * FROM sale_orders WHERE id IN (?)',[[o.id,another.data.data.id]])
  const exposure=require('../backend/src/utils/creditExposure')
  const batch=await exposure.getCustomerCreditUsedForOrders(ctx.pool,orders)
  for(const r of orders)assert.equal(batch.get(Number(r.id)),await exposure.getCustomerCreditUsed(ctx.pool,r.customer_id,{excludeSaleOrderId:r.id}))
  assert.ok(batch.get(Number(another.data.data.id))>0,'另单应计入当前真实部分占库敞口')
  status(await post(`/api/sale/${o.id}/release`,{items:[{id:item.id,qty:1}]}),200)
  const [[row]]=await ctx.pool.query('SELECT reserved_qty FROM sale_order_items WHERE id=?',[item.id]);assert.equal(Number(row.reserved_qty),0)
})

test('有折扣的部分发货单产生循环小数敞口，审批列表与单笔用信口径一致', async () => {
  const { getCustomerCreditUsed, getCustomerCreditUsedForOrders } = require('../backend/src/utils/creditExposure')
  const conn = await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    const [customer] = await conn.query("INSERT INTO sale_customers (code,name) VALUES (LEFT(UUID(),30),'合成折扣客户')")
    const customerId = customer.insertId
    const orders = []
    for (const state of [3, 3, 1]) {
      const [order] = await conn.query(
        "INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,total_amount,discount_amount,operator_id,operator_name) VALUES(LEFT(UUID(),30),?,'合成折扣客户',?,?,?,3,0.01,?,'回归')",
        [customerId, ctx.warehouse.id, ctx.warehouse.name, state, adminId],
      )
      await conn.query(
        "INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,warehouse_id,quantity,shipped_qty,unit_price,amount) VALUES(?,?,?,'合成折扣商品','个',?,3,?,1,3)",
        [order.insertId, productId, ref, ctx.warehouse.id, state === 3 ? 1 : 0],
      )
      orders.push({ id: order.insertId, customer_id: customerId })
    }
    await conn.query(
      "INSERT INTO payment_receipts(receipt_no,type,party_id,party_name,amount,balance,payment_date) VALUES(LEFT(UUID(),30),2,?,'合成折扣客户',0.01,0.01,CURDATE())",
      [customerId],
    )
    const single = []
    for (const row of orders) single.push(await getCustomerCreditUsed(conn, customerId, { excludeSaleOrderId: row.id }))
    assert.deepEqual(single, [1.9833, 1.9833, 3.9767])
    const batch = await getCustomerCreditUsedForOrders(conn, orders)
    assert.deepEqual(orders.map(row => batch.get(row.id)), single)
  } finally {
    try { await conn.rollback() } finally { conn.release() }
  }
})

test('有效批准、草稿和待审批申请继续防重复，旧审批不被重做',async()=>{
  for(const state of ['valid','draft','pending']){
    const o=await order()
    let id
    if(state==='draft'){const r=await post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成草稿'});status(r,201);id=r.data.data.id}
    else id=await request(o,state==='valid')
    const original=await history(id)
    const r=await post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成重复'});status(r,409);assert.equal(r.data.code,'CREDIT_OVERRIDE_DUPLICATE')
    assert.equal(await history(id),original)
  }
})

test('失效批准下的两个并发重申只新建一张草稿，原历史不变',async()=>{
  const o=await order(),id=await request(o)
  await changed(o)
  const original=await history(id)
  const results=await Promise.all([post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成并发甲'}),post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成并发乙'})])
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409])
  assert.equal(results.find(r=>r.status===409).data.code,'CREDIT_OVERRIDE_DUPLICATE')
  const [[r]]=await ctx.pool.query('SELECT COUNT(*) n FROM sale_credit_overrides WHERE sale_order_id=? AND status=1',[o.id]);assert.equal(Number(r.n),1)
  assert.equal(await history(id),original)
})

test('新申请取消后也不自动复活被替代的旧批准',async()=>{
  const o=await order(),id=await request(o,true,new Date(Date.now()+86400000).toISOString())
  await ctx.pool.query('UPDATE sale_credit_approval_proofs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE override_id=?',[id])
  const next=await reapply(o,id,'EXPIRED')
  status(await post(`/api/credit-overrides/${next}/cancel`),200)
  // Adversarial fixture restoration cannot bypass permanent supersession.
  await ctx.pool.query('UPDATE sale_credit_approval_proofs SET expires_at=DATE_ADD(NOW(),INTERVAL 1 DAY) WHERE override_id=?',[id])
  await invalidReserve(o,'SUPERSEDED')
  assert.equal((await detail(id)).status,3)
})

test('重申链保留独立权限：无权或仅审批不能申请，申请权加自批开关不能审批，合法财务可批新单',async()=>{
  const o=await order(),id=await request(o,true,new Date(Date.now()+86400000).toISOString())
  await ctx.pool.query('UPDATE sale_credit_approval_proofs SET expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE override_id=?',[id])
  const original=await history(id)
  for (const token of [noRights,finance]) status(await post('/api/credit-overrides',{saleOrderId:o.id,reason:'合成越权重申'},token),403)
  const [[count]]=await ctx.pool.query('SELECT COUNT(*) n FROM sale_credit_overrides WHERE sale_order_id=?',[o.id]);assert.equal(Number(count.n),1)
  assert.equal(await history(id),original)
  const next=await reapply(o,id,'EXPIRED')
  // This case's synthetic template configures the next request; the completed
  // original instance/tasks remain byte-for-byte unchanged.
  await ctx.pool.query('UPDATE approval_flow_steps SET user_id=? WHERE flow_id=?',[financeId,flowByOrder.get(o.id)])
  await ctx.pool.query('UPDATE sys_users SET allow_self_approve=1 WHERE id=?',[applicantId])
  try {
    status(await post(`/api/credit-overrides/${next}/submit`),200)
    const d=(await ctx.http.get(`/api/credit-overrides/${next}`,{token:finance})).data.data
    assert.equal(d.canApprove,true);assert.equal(d.canManage,false);assert.ok(d.currentTaskId)
    const body={expectedTaskId:d.currentTaskId,reason:'合成独立财务审批'}
    status(await post(`/api/credit-overrides/${next}/approve`,body),403)
    assert.equal((await detail(next)).status,2)
    const [[actions]]=await ctx.pool.query('SELECT COUNT(*) n FROM sale_credit_approval_actions WHERE override_id=?',[next]);assert.equal(Number(actions.n),0)
    status(await post(`/api/credit-overrides/${next}/approve`,body,finance),200)
    assert.equal((await detail(next)).status,3)
    const [[audit]]=await ctx.pool.query('SELECT approver_id,is_self_approval,authorization_basis FROM sale_credit_approval_actions WHERE override_id=?',[next])
    assert.equal(Number(audit.approver_id),Number(financeId));assert.equal(Number(audit.is_self_approval),0)
    const basis=typeof audit.authorization_basis==='string'?JSON.parse(audit.authorization_basis):audit.authorization_basis
    assert.ok(basis.requiredPermissions.includes('sale.credit.override.approve'));assert.ok(!basis.requiredPermissions.includes('sale.credit.override.apply'))
    status(await post(`/api/sale/${o.id}/reserve`),200)
    assert.equal(await history(id),original)
    assert.equal((await detail(id)).approvalInvalidReasonCode,'SUPERSEDED')
  } finally { await ctx.pool.query('UPDATE sys_users SET allow_self_approve=0 WHERE id=?',[applicantId]) }
})

test('普通单先发后减量时单笔与审批批量按冻结净额计剩余用信，已收和已退只影响未清余额', async () => {
  const { getCustomerCreditUsed, getCustomerCreditUsedForOrders, getSaleCreditExposure } = require('../backend/src/utils/creditExposure')
  const conn = await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    const [customer] = await conn.query("INSERT INTO sale_customers (code,name,credit_limit) VALUES (LEFT(UUID(),30),'合成冻结折扣客户',197)")
    const customerId = Number(customer.insertId)
    const orders = []
    for (const [state,gross,discount] of [[3,180,3],[1,19.8,0]]) {
      const [order] = await conn.query(
        `INSERT INTO sale_orders(order_no,customer_id,customer_name,warehouse_id,warehouse_name,status,total_amount,
          discount_amount,operator_id,operator_name,cash_policy)
         VALUES(LEFT(UUID(),30),?,'合成冻结折扣客户',?,?,?,?,?,?,'回归','cash-cents-v1')`,
        [customerId, ctx.warehouse.id, ctx.warehouse.name, state, gross, discount, adminId],
      )
      orders.push({ id: Number(order.insertId), customer_id: customerId })
    }
    const orderId = orders[0].id
    const [item] = await conn.query(
      `INSERT INTO sale_order_items(order_id,product_id,product_code,product_name,unit,warehouse_id,quantity,shipped_qty,unit_price,amount)
       VALUES(?,?,?,'合成折扣商品','个',?,9,6,20,180)`, [orderId, productId, ref, ctx.warehouse.id],
    )
    const snapshot = { version: 2, items: [{ id: Number(item.insertId), productId: Number(productId),
      warehouseId: Number(ctx.warehouse.id), quantity: '10.00', unitPrice: '20.00000000', amount: '200.00', unit: '个' }] }
    await conn.query(
      `INSERT INTO sale_ordinary_return_bases(order_id,gross_basis,discount_basis,net_basis,source_snapshot,basis_origin)
       VALUES(?,200,3,197,?,'first_real_ship')`, [orderId, JSON.stringify(snapshot)],
    )
    await conn.query(
      `INSERT INTO payment_records(type,order_id,order_no,party_name,total_amount,paid_amount,balance,status)
       SELECT 2,id,order_no,customer_name,118.20,0,118.20,1 FROM sale_orders WHERE id=?`, [orderId],
    )
    let calls = 0
    const db = { query(...args) { calls++; return conn.query(...args) } }
    const check = async expected => {
      calls = 0
      assert.equal(await getCustomerCreditUsed(db,customerId), expected)
      assert.equal(calls, 3)
      assert.deepEqual(await getSaleCreditExposure(db,customerId,orderId,177), { used: 0, thisAmount: 177.3 })
      assert.equal(calls, 6)
      const batch = await getCustomerCreditUsedForOrders(db,orders)
      assert.deepEqual(orders.map(row => batch.get(row.id)), [0,expected])
      assert.equal(calls, 7)
    }
    await check(177.30)
    // 模拟原应收扣除已退 19.70、再收 20。未发 3 件仍占 59.10，不能用变更后的应收倒推。
    await conn.query('UPDATE payment_records SET total_amount=98.50,paid_amount=20,balance=78.50,status=2 WHERE type=2 AND order_id=?', [orderId])
    await check(137.60)

    // 同量和恢复原量保留未发比例的四位精度。数量改变但舍入到分后毛额没变，不能漏掉调整。
    const { frozenAmountJoin, frozenAmountColumns, readFrozenAmounts } = require('../backend/src/modules/sale/sale.frozen-amounts')
    const verifyQuantity = async ({ units, ordered, shipped, price, gross, discount, posted, exposure, adjusted }) => {
      const source = { ...snapshot, items: [{ ...snapshot.items[0], quantity: units, unitPrice: price, amount: gross }] }
      await conn.query('UPDATE sale_orders SET total_amount=?,discount_amount=? WHERE id=?', [gross,discount,orderId])
      await conn.query('UPDATE sale_order_items SET quantity=?,shipped_qty=?,unit_price=?,amount=? WHERE id=?',
        [ordered,shipped,price,gross,item.insertId])
      await conn.query('UPDATE sale_ordinary_return_bases SET gross_basis=?,discount_basis=?,net_basis=?-?,source_snapshot=? WHERE order_id=?',
        [gross,discount,gross,discount,JSON.stringify(source),orderId])
      await conn.query('UPDATE payment_records SET total_amount=?,paid_amount=0,balance=?,status=1 WHERE type=2 AND order_id=?',
        [posted,posted,orderId])
      const projection = async adjustedOnly => {
        const [[row]] = await conn.query(
          `SELECT so.id,${frozenAmountColumns('so',{adjustedOnly})}
             FROM sale_orders so ${frozenAmountJoin()} WHERE so.id=?`, [orderId],
        )
        return readFrozenAmounts(row)
      }
      const full = await projection(false)
      assert.equal(full.adjusted, adjusted)
      assert.deepEqual(await projection(true), adjusted ? full : null)
      assert.equal(await getCustomerCreditUsed(conn, customerId), exposure)
      const batch = await getCustomerCreditUsedForOrders(conn, orders)
      assert.deepEqual(orders.map(row => batch.get(row.id)), [0,exposure])
    }
    const fine = { units:'100.00', shipped:'50.00', price:'0.001', gross:'0.10', discount:'0', posted:'0.05', exposure:0.1 }
    await verifyQuantity({ ...fine, ordered:'99.00', adjusted:true })
    await verifyQuantity({ ...fine, ordered:'100.00', adjusted:false })
    await verifyQuantity({ units:'3.00', ordered:'3.00', shipped:'1.00', price:'1', gross:'3.00', discount:'0.02',
      posted:'0.99', exposure:2.9767, adjusted:false })
  } finally {
    try { await conn.rollback() } finally { conn.release() }
  }
})

test('授信差一万分之一元仍能申请，不被归零或复用扩大后的批准', async t => {
  const o = await order()
  const principal = 2 * o.price
  const limit = (principal - 0.0001).toFixed(4)
  const customerId = o.body.customerId
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=? WHERE id=?', [limit, customerId])
  const sale = '/api/sale/' + o.id
  const before = await ctx.http.get(sale + '/reserve-preview', { token: applicant })
  status(before, 200)
  assert.equal(before.data.data.credit.overAmount, 0.0001)
  assert.equal(before.data.data.credit.willExceed, true)
  status(await post(sale + '/reserve'), 409)
  const created = await post('/api/credit-overrides', { saleOrderId: o.id, reason: '合成授信精度' })
  status(created, 201)
  const { id, overAmount } = created.data.data
  assert.equal(overAmount, 0.0001)
  const snapshot = await detail(id)
  assert.equal(snapshot.overAmount, 0.0001)
  assert.equal(snapshot.creditLimit, Number(limit))
  const file = await ctx.http.get('/api/export/credit-overrides?saleOrderId=' + o.id, { token: admin, expectBinary: true })
  assert.equal(file.status, 200)
  const { Workbook } = require('../backend/node_modules/exceljs')
  const book = new Workbook()
  await book.xlsx.load(file.data)
  const sheet = book.worksheets[0]
  assert.equal(sheet.rowCount, 2)
  assert.equal(sheet.getCell('D2').value, Number(limit))
  assert.equal(sheet.getCell('G2').value, 0.0001)
  const [flow] = await ctx.pool.query(
    "INSERT INTO approval_flows (biz_type,name,min_amount,max_amount,is_active) VALUES ('sale_credit_override',?,0,0.01,1)", [ref])
  t.after(async () => { await ctx.pool.query('UPDATE approval_flows SET is_active=0 WHERE id=?', [flow.insertId]) })
  await ctx.pool.query('INSERT INTO approval_flow_steps (flow_id,step_order,approver_type,user_id) VALUES (?,1,3,?)', [flow.insertId, adminId])
  const path = '/api/credit-overrides/' + id
  status(await post(path + '/submit'), 200)
  const [[instance]] = await ctx.pool.query("SELECT amount FROM approval_instances WHERE biz_type='sale_credit_override' AND biz_id=?", [id])
  assert.equal(Number(instance.amount), 0.0001)
  const review = await ctx.http.get(path, { token: admin })
  status(review, 200)
  status(await post(path + '/approve', { expectedTaskId: review.data.data.currentTaskId }, admin), 200)
  assert.equal((await detail(id)).approvalValidity, 'valid')
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=credit_limit-0.0001 WHERE id=?', [customerId])
  await invalidReserve(o, 'CREDIT_LIMIT_CHANGED')
  assert.equal((await detail(id)).approvalInvalidReasonCode, 'CREDIT_LIMIT_CHANGED')
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=? WHERE id=?', [limit, customerId])
  status(await post(sale + '/reserve'), 200)
  const [[reserved]] = await ctx.pool.query('SELECT reserved_qty FROM sale_order_items WHERE order_id=?', [o.id])
  assert.equal(Number(reserved.reserved_qty), 2)
  const readRisk = async () => {
    const risk = await ctx.http.get('/api/dashboard/credit-warning?page=1&pageSize=100', { token: admin })
    status(risk, 200)
    return risk.data.data.list.find(row => row.customerId === customerId)
  }
  assert.equal((await readRisk()).overAmount, 0.0001)
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=0 WHERE id=?', [customerId])
  const zero = await readRisk()
  assert.equal(zero.overAmount, principal)
  assert.equal(zero.usageRatePct, null)
  await ctx.pool.query('UPDATE sale_customers SET credit_limit=NULL WHERE id=?', [customerId])
  assert.equal(await readRisk(), undefined)
})

const { interleave } = require('./helpers/interleaved-read')
const creditListRead = /SELECT \* FROM sale_credit_overrides c WHERE .*ORDER BY c\.created_at DESC/

test('待审批列表取到行后申请人撤销，本次行数、任务与权限仍属于同一时点', async () => {
  const o = await order()
  const id = await request(o, false)
  const read = async () => {
    const r = await ctx.http.get('/api/credit-overrides?status=2&saleOrderId=' + o.id, { token: admin })
    status(r, 200)
    return r.data.data
  }
  const first = await read()
  assert.equal(first.list[0].canApprove, true)
  assert.ok(first.list[0].currentTaskId > 0)
  const result = await interleave(creditListRead, read,
    async () => status(await post('/api/credit-overrides/' + id + '/cancel'), 200))
  assert.equal(result.list.length, 1)
  assert.equal(result.pagination.total, 1)
  assert.deepEqual(result, first)
  const next = await read()
  assert.equal(next.pagination.total, 0)
  assert.deepEqual(next.list, [])
})

test('读取放行详情中途通过审批，不拼接旧申请状态和新审批结果', async () => {
  const o = await order()
  const id = await request(o, false)
  const read = async () => {
    const r = await ctx.http.get('/api/credit-overrides/' + id, { token: admin })
    status(r, 200)
    return r.data.data
  }
  const first = await read()
  assert.equal(first.status, 2)
  assert.equal(first.approval.status, 1)
  assert.ok(first.currentTaskId > 0)
  const result = await interleave(/SELECT \* FROM sale_credit_overrides WHERE id=\? AND deleted_at IS NULL/, read,
    async () => status(await post('/api/credit-overrides/' + id + '/approve', { expectedTaskId: first.currentTaskId }, admin), 200))
  assert.equal(result.approval.status, 1)
  assert.deepEqual(result, first)
  const next = await read()
  assert.equal(next.status, 3)
  assert.equal(next.approval.status, 2)
  assert.equal(next.canApprove, false)
  assert.equal(next.approvalValidity, 'valid')
})

test('放行申请导出跨过500行后撤销末行，即使总数与单号不变也要保留导出开始时的状态', async () => {
  const o = await order()
  const created = await post('/api/credit-overrides', { saleOrderId: o.id, reason: '合成导出末行' })
  status(created, 201)
  const id = created.data.data.id
  const draft = await detail(id)
  const columns = '(override_no,sale_order_id,sale_order_no,customer_id,customer_name,credit_limit,used_credit,this_amount,over_amount,reason,applicant_id,applicant_name,status)'
  const history = Array.from({ length: 500 }, (_, i) => [ref + '-H' + i, o.id, draft.saleOrderNo, o.body.customerId,
    o.body.customerName, 1, 0, 2 * o.price, 2 * o.price - 1, '合成分页样本', applicantId, '合成业务员', 5])
  await ctx.pool.query('INSERT INTO sale_credit_overrides ' + columns + ' VALUES ?', [history])
  const read = async () => {
    const file = await ctx.http.get('/api/export/credit-overrides?saleOrderId=' + o.id, { token: admin, expectBinary: true })
    assert.equal(file.status, 200)
    const { Workbook } = require('../backend/node_modules/exceljs')
    const book = new Workbook()
    await book.xlsx.load(file.data)
    const sheet = book.worksheets[0]
    assert.equal(sheet.rowCount, 502)
    assert.equal(sheet.getCell('A502').value, draft.overrideNo)
    assert.equal(sheet.getCell('J501').value, '已取消')
    return sheet.getCell('J502').value
  }
  const last = await interleave(creditListRead, read,
    async () => status(await post('/api/credit-overrides/' + id + '/cancel'), 200))
  assert.equal(last, '草稿')
  assert.equal(await read(), '已取消')
})

test('导出期间跨过审批截止，整份文件按导出开始时的数据库时间判断，下一次按新时间', async () => {
  const o = await order()
  const id = await request(o, false)
  const read = async () => {
    const file = await ctx.http.get('/api/export/credit-overrides?saleOrderId=' + o.id + '&validityAt=2000-01-01', {
      token: admin, expectBinary: true,
    })
    assert.equal(file.status, 200)
    const { Workbook } = require('../backend/node_modules/exceljs')
    const book = new Workbook()
    await book.xlsx.load(file.data)
    assert.equal(book.worksheets[0].rowCount, 2)
    return book.worksheets[0].getCell('J2').value
  }
  const expired = async () => {
    const [[r]] = await ctx.pool.query(
      'SELECT expires_at<=NOW() expired FROM sale_credit_approval_proofs WHERE override_id=?', [id])
    return Number(r.expired) === 1
  }
  await ctx.pool.query('UPDATE sale_credit_approval_proofs SET expires_at=DATE_ADD(NOW(), INTERVAL 3 SECOND) WHERE override_id=?', [id])
  const before = await interleave(creditListRead, read, async () => {
    assert.equal(await expired(), false, '导出读取第一批时尚未过期')
    const deadline = Date.now() + 6000
    while (!await expired()) {
      assert.ok(Date.now() < deadline, '未等到数据库截止时间')
      await new Promise(resolve => setTimeout(resolve, 80))
    }
  })
  assert.equal(before, '待审批')
  assert.equal(await read(), '已过期')
  const r = await ctx.http.get('/api/credit-overrides/' + id + '?validityAt=2000-01-01', { token: admin })
  status(r, 200)
  assert.equal(r.data.data.canApprove, false)
  assert.equal(r.data.data.requestValidity, 'expired')
})

async function alternateStock(suffix) {
  const engine = require('../backend/src/engine/containerEngine')
  const conn = await ctx.pool.getConnection()
  try {
    await conn.beginTransaction()
    const [w] = await conn.query('INSERT INTO inventory_warehouses(code,name,is_active) VALUES (?,?,1)', [ref.slice(-10) + suffix, '合成备用发货仓'])
    const warehouseId = Number(w.insertId)
    const [loc] = await conn.query('INSERT INTO warehouse_locations(warehouse_id,code,name,status) VALUES (?,?,?,1)', [warehouseId,ref.slice(-10) + suffix,'合成备用库位'])
    const c = await engine.createContainer(conn, {
      productId, warehouseId, initialQty:10, locationId:loc.insertId, sourceType:engine.SOURCE_TYPE.MANUAL,
      sourceRefId:productId, remark:'合成放行换仓', containerStatus:engine.CONTAINER_STATUS.PENDING_PUTAWAY,
    })
    await engine.promotePendingContainerToActive(conn, c.containerId, productId, warehouseId)
    await conn.commit()
    return warehouseId
  } catch (e) { await conn.rollback(); throw e } finally { conn.release() }
}

for (const split of [false, true]) {
  test('超额批准仅覆盖原始明细，不能在同一次占库时' + (split ? '拆行分仓' : '更换发货仓'), async () => {
    const o = await order()
    const id = await request(o)
    const wh = await alternateStock(split ? '-split' : '-move')
    const path = '/api/sale/' + o.id
    const [[item]] = await ctx.pool.query('SELECT id FROM sale_order_items WHERE order_id=?', [o.id])
    const body = split
      ? { splits:[{sourceItemId:item.id, warehouseId:wh,warehouseName:'合成备用发货仓',qty:1}] }
      : { items:[{id:item.id, warehouseId:wh,warehouseName:'合成备用发货仓',qty:2}] }
    const facts = async () => {
      const [lines] = await ctx.pool.query('SELECT id,warehouse_id,quantity,reserved_qty FROM sale_order_items WHERE order_id=? ORDER BY id', [o.id])
      const [stock] = await ctx.pool.query('SELECT warehouse_id,quantity,reserved FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId])
      const [holds] = await ctx.pool.query("SELECT id,qty FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=?", [o.id])
      const [events] = await ctx.pool.query("SELECT id FROM sale_order_events WHERE sale_order_id=? AND event_type='credit_override'", [o.id])
      return { lines, stock, holds, events }
    }
    const before = await facts()
    const preview = await ctx.http.get(path + '/reserve-preview', { token:admin })
    status(preview, 200)
    assert.equal(preview.data.data.credit.willExceed, true)
    assert.equal(preview.data.data.items[0].warehouses.find(w => w.warehouseId === wh).available, 10)
    assert.equal((await detail(id)).approvalValidity, 'valid')
    const response = await post(path + '/reserve', body, admin)
    status(response, 409)
    assert.equal(response.data.code, 'CREDIT_APPROVAL_INVALID')
    assert.equal(response.data.data.reasonCode, 'WAREHOUSE_CHANGE_NOT_APPROVED')
    assert.equal(preview.data.data.credit.originalWarehouseOnly, true)
    assert.deepEqual(await facts(), before)
    assert.equal((await detail(id)).approvalValidity, 'valid')
    // 原仓部分、补占仍在同一申请覆盖内；不扩展或撤销批准。
    status(await post(path + '/reserve', {items:[{id:item.id, warehouseId:ctx.warehouse.id,warehouseName:ctx.warehouse.name,qty:1}]}, admin), 200)
    status(await post(path + '/reserve', {}, admin), 200)
    const end = await facts()
    assert.equal(end.lines.length, 1)
    assert.equal(Number(end.lines[0].reserved_qty), 2)
    assert.equal(end.events.length, 2)
    assert.equal((await detail(id)).approvalValidity, 'valid')
  })
}
