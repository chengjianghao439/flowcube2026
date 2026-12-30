'use strict'
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')

const root = require('node:path').resolve(__dirname, '..')
const req = p => require(root + '/' + p)
process.env.NODE_ENV = 'test'
req('tests/helpers/testEnvironment').configureTestEnvironment()
const { test, before, after } = require('node:test')
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict')
const { pool } = req('backend/src/config/db'), q = (...a) => pool.query(...a)
const express = req('backend/node_modules/express'), jwt = req('backend/node_modules/jsonwebtoken'), bcrypt = req('backend/node_modules/bcryptjs')
const engine = req('backend/src/engine/containerEngine')
const evidence = { environment: { database: process.env.DB_NAME, host: process.env.DB_HOST, port: process.env.DB_PORT }, calls: [] }
let server, ctx
before(async () => {
 const suffix='R2FT'+crypto.randomBytes(6).toString('hex'); evidence.suffix=suffix
 async function insert(sql,values){return (await q(sql,values))[0].insertId}
 const wh=[];for(let i=0;i<4;i++) wh.push(await insert('INSERT INTO inventory_warehouses(code,name) VALUES(?,?)',[suffix+'W'+i,suffix+'仓'+i]))
 const loc=[];for(let i=0;i<4;i++) loc.push(await insert('INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES(?,?,?)',[wh[i],suffix+'L'+i,'审计库位']))
 const product=await insert('INSERT INTO product_items(code,name,unit,sale_price_a,allow_decimal_qty) VALUES(?,?,?,10,1)',[suffix+'P','调拨审计商品','个'])
 const role=await insert('INSERT INTO sys_roles(name,code,remark,is_system) VALUES(?,?,?,0)',[suffix,suffix,'审计独占'])
 const P=req('backend/src/constants/permissions').PERMISSIONS
 for(const permission of [P.PDA_WAREHOUSE_EXECUTE,P.TRANSFER_ORDER_VIEW,P.TRANSFER_ORDER_CREATE,P.TRANSFER_ORDER_CONFIRM,P.TRANSFER_ORDER_EXECUTE,P.TRANSFER_ORDER_CANCEL,P.TRANSFER_ORDER_FORCE_CLOSE,P.STOCKCHECK_CREATE,P.WAREHOUSE_VIEW]) if(permission) await q('INSERT INTO sys_role_permissions(role_id,permission) VALUES(?,?)',[role,permission])
 const uid=await insert('INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES(?,?,?,?,?,1)',[suffix,bcrypt.hashSync(crypto.randomBytes(24).toString('hex'),4),'调拨审计员',role,suffix])
 await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES(?,?),(?,?)',[uid,wh[0],uid,wh[1]])
 const token=await issueFixtureAccessToken(pool, uid, {expiresIn:'10m'})
 const sessions=[]; for(let i=0;i<4;i++) { const session=crypto.randomBytes(24).toString('hex');const did=await insert('INSERT INTO pda_devices(device_code,device_name,warehouse_id,status,secret_hash) VALUES(?,?,?,\'active\',?)',[suffix+'D'+i,'审计设备',wh[i],bcrypt.hashSync('fixture',4)]);await q('INSERT INTO pda_device_sessions(device_id,user_id,session_token_hash,warehouse_id,scopes,expires_at) VALUES(?,?,?,?,?,DATE_ADD(NOW(),INTERVAL 1 DAY))',[did,uid,req('backend/src/modules/pda/pda.sessions.service').hashToken(session),wh[i],'[]']); sessions.push(session) }
 const app=express(); app.use(express.json());app.use('/api/system',req('backend/src/modules/system/system.routes'));app.use('/api/warehouses',req('backend/src/modules/warehouses/warehouses.routes'));app.use('/api/transfer',req('backend/src/modules/transfer/transfer.routes'));app.use('/api/document-activity',req('backend/src/modules/document-activity/document-activity.routes'));app.use('/api/stockcheck',req('backend/src/modules/stockcheck/stockcheck.routes'));app.use(req('backend/src/middleware/errorHandler'));server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))});const base='http://127.0.0.1:'+server.address().port
 async function http(label,method,path,body,device,key){const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};if(device!==undefined){headers['X-Client']='pda';headers['X-PDA-Session']=sessions[device]}if(key)headers['X-Request-Key']=suffix+key;const r=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined});const data=await r.json();const record={label,method,path,status:r.status,response:data};if(path.includes('/scan-')) record.sqlAfter={items:(await q('SELECT order_id,quantity,deducted_qty,received_qty FROM transfer_order_items WHERE order_id=?',[Number(path.split('/')[3])]))[0],order:(await q('SELECT id,status FROM transfer_orders WHERE id=?',[Number(path.split('/')[3])]))[0],container:(await q('SELECT barcode,warehouse_id,status,transfer_order_id FROM inventory_containers WHERE barcode=?',[body.containerBarcode]))[0]};evidence.calls.push(record);return record}
 const item=quantity=>({productId:product,productCode:suffix+'P',productName:'调拨审计商品',unit:'个',quantity})
 const payload=(from,to,items)=>({fromWarehouseId:wh[from],fromWarehouseName:suffix+'仓'+from,toWarehouseId:wh[to],toWarehouseName:suffix+'仓'+to,items})

 const seedOrder=await http('seed-order','POST','/api/transfer',payload(0,1,[item(150)]));assert.equal(seedOrder.status,201)
 const containers=[]; const conn=await pool.getConnection()
 try { await conn.beginTransaction();await engine.lockStockDimension(conn,product,wh[0]);for(let i=0;i<30;i++)containers.push(await engine.createContainer(conn,{productId:product,warehouseId:wh[0],initialQty:5,unit:'个',sourceType:engine.SOURCE_TYPE.TRANSFER,sourceRefId:seedOrder.response.data.id,locationId:loc[0],barcode:suffix+'C'+i}));await engine.syncStockFromContainers(conn,product,wh[0]);await conn.commit() } catch(e) { await conn.rollback(); throw e } finally {conn.release()}
 let ci=0
 async function order(items=[item(5)]) { const r=await http('create','POST','/api/transfer',payload(0,1,items));assert.equal(r.status,201,JSON.stringify(r)); const id=r.response.data.id; const confirm=await http('confirm','POST','/api/transfer/'+id+'/confirm'); assert.equal(confirm.status,200); return id }
 async function scan(id,type,container,key,device=type==='out'?0:1) {return http('scan-'+type,'POST',`/api/transfer/${id}/scan-${type}`,{containerBarcode:container.barcode,...(type==='in'?{locationId:loc[1]}:{})},device,key)}
 async function state(id) { return (await q('SELECT quantity,deducted_qty,received_qty FROM transfer_order_items WHERE order_id=? ORDER BY id',[id]))[0].map(x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,Number(v)]))) }
 async function receipt(key,action) { return http('receipt','GET',`/api/system/request-status/${suffix+key}?action=${action}`) }
 ctx={http,item,payload,order,scan,state,receipt,wh,loc,uid,suffix,next:()=>containers[ci++]}
 evidence.fixtures={suffix,uid,role,wh,loc,product,containers:containers.map(c=>c.containerId)}
})
after(async () => {
 fs.writeFileSync(process.env.FLOWCUBE_TRANSFER_EVIDENCE_PATH || '/tmp/flowcube-round2-fix-transfer-evidence.json',JSON.stringify(evidence,null,2))
 // 清理本次运行自建的角色/用户/设备（2026-09-18）：sys_role_permissions.role_id 是 TINYINT UNSIGNED，
 // 而本用例每次都新建一个角色且从不清理，在本机测试库累积到 255 以上后，下一轮会在 fixture 阶段
 // 直接 ER_WARN_DATA_OUT_OF_RANGE 失败（本地自毒化；CI 每次新建库所以看不到）。逐条尽力而为，
 // 任何一步失败都不影响用例结论。
 const f=evidence.fixtures||{}
 const best=async(sql,args)=>{try{await q(sql,args)}catch(e){console.error('[round2-transfer] 夹具清理跳过:',e.code||e.message)}}
 if(f.suffix){
  await best('DELETE s FROM pda_device_sessions s JOIN pda_devices d ON d.id=s.device_id WHERE d.device_code LIKE ?',[f.suffix+'D%'])
  await best('DELETE FROM pda_devices WHERE device_code LIKE ?',[f.suffix+'D%'])
 }
 if(f.uid) await best('DELETE FROM user_warehouse_scope WHERE user_id=?',[f.uid])
 if(f.uid) await best('DELETE FROM sys_users WHERE id=?',[f.uid])
 if(f.role){await best('DELETE FROM sys_role_permissions WHERE role_id=?',[f.role]);await best('DELETE FROM sys_roles WHERE id=?',[f.role])}
 if(server)await new Promise(r=>server.close(r));try { await cleanupFixtureSessionFamilies(pool) } finally { await pool.end() }
})

function success(r) { assert.equal(r.status,200,JSON.stringify(r)); return r.response.data }

async function transferProgress(http, id) {
  const view = success(await http('activity', 'GET', '/api/document-activity/transfer/' + id))
  const progress = view.sections.find(s => s.group === 'progress')
  assert.equal(progress.rows.length, 1)
  return progress
}
test('R2-06 creation rejects both warehouses outside scope without inserting',async()=>{
 const {http,payload,item}=ctx; const [[before]]=await q('SELECT COUNT(*) n FROM transfer_orders')
 const result=await http('outside-create','POST','/api/transfer',payload(2,3,[item(1)]));assert.equal(result.status,403)
 const [[after]]=await q('SELECT COUNT(*) n FROM transfer_orders'); assert.equal(after.n,before.n)
})
test('盘点下发权限不包含本仓商品分档读取及重算权限', async () => {
  const { http, wh } = ctx
  const warehouseId = wh[0]
  const basis = await http('abc-basis-denied', 'GET', '/api/stockcheck/abc/basis?warehouseId=' + warehouseId)
  assert.equal(basis.status, 403)
  assert.equal(basis.response.data?.version, undefined)
  const compute = await http('abc-change-denied', 'POST', '/api/stockcheck/abc/recompute', { warehouseId, metricType: 'stock_value' })
  assert.equal(compute.status, 403)
})
test('调拨和盘点并发创建后，同键返回同一单号并可按原 action 查询', async () => {
  const { http, receipt, item, payload, suffix, wh } = ctx
  const cases = [
    { domain: 'transfer', resourceType: 'transfer_order', body: payload(0, 1, [item(1)]),
      read: 'SELECT id FROM transfer_orders WHERE remark=? AND from_warehouse_id=?' },
    { domain: 'stockcheck', resourceType: 'stockcheck', body: { warehouseId: wh[0], warehouseName: suffix + '仓0' },
      read: 'SELECT id FROM inventory_checks WHERE remark=? AND warehouse_id=?' },
  ]
  for (const { domain, resourceType, body, read } of cases) {
    const key = domain + '-create'
    const draft = { ...body, remark: suffix + key }
    const submit = () => http(key, 'POST', '/api/' + domain, draft, undefined, key)
    const [first, retry] = await Promise.all([submit(), submit()])
    assert.equal(first.status, 201, JSON.stringify(first))
    assert.equal(retry.status, 201, JSON.stringify(retry))
    assert.deepEqual(retry.response.data, first.response.data)
    const result = success(await receipt(key, domain + '.create'))
    assert.equal(result.status, 'success')
    assert.equal(result.resourceType, resourceType)
    assert.equal(result.resourceId, first.response.data.id)
    assert.deepEqual(result.data, first.response.data)
    const [saved] = await q(read, [draft.remark, wh[0]])
    assert.deepEqual(saved.map(row => Number(row.id)), [result.resourceId])
  }
})
test('盘点创建的当前与历史回执绑定同一操作、原始内容和仓库', async t => {
  await require('./helpers/stockcheckCreateReplay')(t, ctx, q)
})
test('R2-01 partial arrival keeps plan open until second batch is received',async()=>{
 const {order,item,next,scan,state,wh}=ctx,id=await order([item(10)]),a=next(),b=next()
 const {queryByBarcode,getContainerByBarcode}=req('backend/src/modules/inventory/inventory.service')
 const lookup=async()=> (await queryByBarcode(a.barcode,{scopeWarehouseIds:[wh[1]]}))[0]
 success(await scan(id,'out',a,'partial-out1'))
 const transit=await lookup()
 assert.equal(transit.containerStatus,'waiting_putaway')
 assert.equal(transit.inTransit,true)
 assert.ok(!Object.hasOwn(transit,'transferOrderId'))
 assert.equal((await getContainerByBarcode(a.barcode,[wh[1]])).transferOrderId,id)
 await assert.rejects(queryByBarcode(a.barcode,{scopeWarehouseIds:[wh[0]]}),{code:'INVENTORY_BARCODE_NOT_FOUND'})
 assert.equal(success(await scan(id,'in',a,'partial-in1')).completed,false)
 const stored=await lookup()
 assert.equal(stored.inTransit,false)
 assert.equal(stored.containerStatus,'stored')
 const [[row]]=await q('SELECT status FROM transfer_orders WHERE id=?',[id]);assert.equal(row.status,3)
 success(await scan(id,'out',b,'partial-out2'));assert.equal(success(await scan(id,'in',b,'partial-in2')).completed,true)
 assert.deepEqual(await state(id),[{quantity:10,deducted_qty:10,received_qty:10}])
})
test('R2-05 legacy duplicate lines allocate across boundaries and accept reverse arrival',async()=>{
 const {order,item,next,scan,state}=ctx,id=await order([item(3),item(7)]),a=next(),b=next()
 success(await scan(id,'out',a,'dup-out1'));success(await scan(id,'out',b,'dup-out2'))
 assert.equal(success(await scan(id,'in',b,'dup-in2')).completed,false);assert.equal(success(await scan(id,'in',a,'dup-in1')).completed,true)
 assert.deepEqual(await state(id),[{quantity:3,deducted_qty:3,received_qty:3},{quantity:7,deducted_qty:7,received_qty:7}])
})
test('R2-07 same key on two orders returns their own outgoing and incoming receipts',async()=>{
 const {order,next,scan,receipt}=ctx,a=await order(),b=await order(),ca=next(),cb=next()
 success(await scan(a,'out',ca,'shared-out'));assert.equal(success(await scan(b,'out',cb,'shared-out')).transferId,b)
 success(await scan(a,'in',ca,'shared-in'));assert.equal(success(await scan(b,'in',cb,'shared-in')).transferId,b)
 assert.equal(success(await receipt('shared-out',`transfer.scanOut.${b}`)).resourceId,b)
 assert.equal(success(await receipt('shared-in',`transfer.scanIn.${b}`)).resourceId,b)
 assert.equal(success(await receipt('shared-in','transfer.scanIn')).status,'not_found')
})
test('same-order retries do not duplicate inventory logs, events or received quantity',async()=>{
 const {order,next,scan,state}=ctx,id=await order(),c=next()
 const out=success(await scan(id,'out',c,'retry-out'));assert.deepEqual(success(await scan(id,'out',c,'retry-out')),out)
 const incoming=success(await scan(id,'in',c,'retry-in'));assert.deepEqual(success(await scan(id,'in',c,'retry-in')),incoming)
 const { loc, http, receipt, uid, suffix } = ctx
 const changed = { barcode: c.barcode + 'X' }
 const wrongLocation = () => http('other-location','POST',`/api/transfer/${id}/scan-in`,
   { containerBarcode: c.barcode, locationId: loc[0] }, 1, 'retry-in')
 const mismatch = result => {
   assert.equal(result.status, 409)
   assert.equal(result.response.code, 'TRANSFER_SCAN_REQUEST_MISMATCH')
 }
 mismatch(await scan(id,'out',changed,'retry-out'))
 mismatch(await scan(id,'in',changed,'retry-in'))
 mismatch(await wrongLocation())
 assert.equal(incoming.locationId,loc[1])
 assert.deepEqual(success(await scan(id,'in',{barcode:' '+c.barcode.toLowerCase()+' '},'retry-in')),incoming)
 // 两种历史 action 都没有库位字段，只能从同一单同一箱当时的入库事件核对。
 const historical = { ...incoming }
 delete historical.locationId
 for (const action of [`transfer.scanIn.${id}`, 'transfer.scanIn']) {
   await q('UPDATE operation_requests SET action=?, response_json=? WHERE request_key=? AND user_id=?',
     [action, JSON.stringify(historical), suffix+'retry-in', uid])
   assert.deepEqual(success(await scan(id,'in',c,'retry-in')),historical)
   mismatch(await scan(id,'in',changed,'retry-in'))
   mismatch(await wrongLocation())
   assert.deepEqual(success(await receipt('retry-in',`transfer.scanIn.${id}`)).data,historical)
 }
 await q("UPDATE transfer_order_events SET payload_json=JSON_REMOVE(payload_json,'$.locationId') WHERE transfer_order_id=? AND event_type='TRANSFER_SCAN_IN'",[id])
 mismatch(await scan(id,'in',c,'retry-in'))
 assert.deepEqual(success(await receipt('retry-in','transfer.scanIn')).data,historical)
 assert.deepEqual(await state(id),[{quantity:5,deducted_qty:5,received_qty:5}])
 const [[logs]]=await q("SELECT COUNT(*) n FROM inventory_logs WHERE ref_type='transfer' AND ref_id=?",[id]);assert.equal(logs.n,2)
 const [[events]]=await q("SELECT COUNT(*) n FROM transfer_order_events WHERE transfer_order_id=? AND event_type='TRANSFER_COMPLETED'",[id]);assert.equal(events.n,1)
})
test('replayed keys still enforce bound device warehouse and nonexistent resources',async()=>{
 const {order,next,scan}=ctx,id=await order(),c=next();success(await scan(id,'out',c,'device-out'))
 assert.equal((await scan(id,'out',c,'device-out',2)).status,403)
 assert.equal((await scan(99999999,'out',c,'device-out')).status,404)
 success(await scan(id,'in',c,'device-in')); assert.equal((await scan(id,'in',c,'device-in',0)).status,403)
})
test('whole-container overflow is rejected with no move',async()=>{
 const {order,item,next,scan,state,wh}=ctx,id=await order([item(4)]),c=next();assert.equal((await scan(id,'out',c,'overflow')).status,409)
 assert.deepEqual(await state(id),[{quantity:4,deducted_qty:0,received_qty:0}]);const [[row]]=await q('SELECT warehouse_id,status FROM inventory_containers WHERE barcode=?',[c.barcode]);assert.equal(row.warehouse_id,wh[0]);assert.equal(row.status,1)
})
test('legacy generic receipt retries stay bound to its original resource',async()=>{
 const {order,next,scan,receipt,uid,suffix}=ctx,a=await order(),b=await order(),c=next();const original=success(await scan(a,'out',c,'legacy'))
 await q("UPDATE operation_requests SET action='transfer.scanOut' WHERE request_key=? AND user_id=?",[suffix+'legacy',uid])
 assert.deepEqual(success(await scan(a,'out',c,'legacy')),original)
 assert.equal((await scan(b,'out',next(),'legacy')).status,409)
 assert.equal(success(await receipt('legacy',`transfer.scanOut.${a}`)).resourceId,a)
 assert.equal(success(await receipt('legacy',`transfer.scanOut.${b}`)).status,'not_found')
})
test('old clients can query an unambiguous newly scoped receipt',async()=>{
 const {order,next,scan,receipt}=ctx,id=await order(),c=next();success(await scan(id,'out',c,'old-client'))
 assert.equal(success(await receipt('old-client','transfer.scanOut')).resourceId,id)
})

test('duplicate equal lines finish after both boxes, including interleaved receipt', async () => {
  const { order, item, next, scan, state } = ctx
  const id = await order([item(5), item(5)]), a = next(), b = next()
  success(await scan(id, 'out', a, 'equal-out1'))
  assert.equal(success(await scan(id, 'in', a, 'equal-in1')).completed, false)
  success(await scan(id, 'out', b, 'equal-out2'))
  assert.equal(success(await scan(id, 'in', b, 'equal-in2')).completed, true)
  assert.deepEqual(await state(id), [
    { quantity: 5, deducted_qty: 5, received_qty: 5 },
    { quantity: 5, deducted_qty: 5, received_qty: 5 },
  ])
})

test('four-decimal duplicate rows preserve exact totals across whole boxes', async () => {
  const { order, item, next, scan, state } = ctx
  const id = await order([item(0.01), item(9.99)]), a = next(), b = next()
  success(await scan(id, 'out', a, 'decimal-out1'))
  success(await scan(id, 'out', b, 'decimal-out2'))
  success(await scan(id, 'in', a, 'decimal-in1'))
  assert.equal(success(await scan(id, 'in', b, 'decimal-in2')).completed, true)
  assert.deepEqual(await state(id), [
    { quantity: 0.01, deducted_qty: 0.01, received_qty: 0.01 },
    { quantity: 9.99, deducted_qty: 9.99, received_qty: 9.99 },
  ])
})

test('concurrent duplicate requests move one container once', async () => {
  const { order, next, scan, state } = ctx
  const id = await order(), c = next()
  const outgoing = await Promise.all([scan(id, 'out', c, 'parallel-out'), scan(id, 'out', c, 'parallel-out')])
  assert.deepEqual(success(outgoing[0]), success(outgoing[1]))
  const incoming = await Promise.all([scan(id, 'in', c, 'parallel-in'), scan(id, 'in', c, 'parallel-in')])
  assert.deepEqual(success(incoming[0]), success(incoming[1]))
  assert.deepEqual(await state(id), [{ quantity: 5, deducted_qty: 5, received_qty: 5 }])
})

test('incoming legacy receipts remain replayable after completion and reject another order', async () => {
  const { order, next, scan, receipt, uid, suffix } = ctx
  const a = await order(), b = await order(), ca = next(), cb = next()
  success(await scan(a, 'out', ca, 'legacy-in-out1'))
  success(await scan(b, 'out', cb, 'legacy-in-out2'))
  const original = success(await scan(a, 'in', ca, 'legacy-in'))
  await q("UPDATE operation_requests SET action='transfer.scanIn' WHERE request_key=? AND user_id=?", [suffix + 'legacy-in', uid])
  assert.deepEqual(success(await scan(a, 'in', ca, 'legacy-in')), original)
  assert.equal((await scan(b, 'in', cb, 'legacy-in')).status, 409)
  assert.equal(success(await receipt('legacy-in', `transfer.scanIn.${a}`)).resourceId, a)
  assert.equal(success(await receipt('legacy-in', `transfer.scanIn.${b}`)).status, 'not_found')
})

test('PDA list returns this authorized page of ordered duplicate-line quantities', async () => {
  const { order, item, next, scan, http, payload, wh } = ctx
  const id = await order([item(0.01), item(9.99)])
  success(await scan(id, 'out', next(), 'list-partial-out'))
  const [[head]] = await q('SELECT order_no FROM transfer_orders WHERE id=?', [id])
  const listed = success(await http('partial-list', 'GET', `/api/transfer?page=1&pageSize=1&keyword=${encodeURIComponent(head.order_no)}`))
  assert.equal(listed.pagination.total, 1)
  assert.equal(listed.list.length, 1)
  assert.equal(listed.list[0].id, id)
  assert.equal(listed.list[0].status, 3)
  assert.ok(Array.isArray(listed.list[0].items), '列表必须携带逐行数量')
  assert.deepEqual(listed.list[0].items.map(i => [i.quantity, i.deductedQty, i.receivedQty]), [[0.01, 0.01, 0], [9.99, 4.99, 0]])
  assert.ok(listed.list[0].items[0].id < listed.list[0].items[1].id)
  const hidden = await req('backend/src/modules/transfer/transfer.service').create({ ...payload(2, 3, [item(1)]), operator: { userId: ctx.uid, realName: '列表范围夹具' } })
  const hiddenPage = success(await http('hidden-list', 'GET', `/api/transfer?keyword=${encodeURIComponent(hidden.orderNo)}`))
  assert.deepEqual(hiddenPage.list, [])
  assert.equal(hiddenPage.pagination.total, 0)
  const page = success(await http('bounded-list', 'GET', '/api/transfer?page=1&pageSize=1'))
  assert.equal(page.list.length, 1)
  assert.ok(page.list.every(o => [wh[0], wh[1]].includes(o.fromWarehouseId) || [wh[0], wh[1]].includes(o.toWarehouseId)))
  const [[expected]] = await q('SELECT COUNT(*) n FROM transfer_order_items WHERE order_id=?', [page.list[0].id])
  assert.equal(page.list[0].items.length, Number(expected.n))
})

test('调拨同品两行 0.10 + 0.20 可完整调出和收齐，申请多 0.01 时拒绝派发', async () => {
  const { wh, loc, suffix } = evidence.fixtures
  const { payload, item, http, scan, state } = ctx
  const [created] = await q(
    'INSERT INTO product_items(code,name,unit,allow_decimal_qty) VALUES(?,?,?,1)',
    [suffix + 'Q', '调拨小数商品', '米'])
  const productId = created.insertId
  const line = qty => ({ ...item(qty), productId, productCode: suffix + 'Q', productName: '调拨小数商品', unit: '米' })
  const draft = async qty => {
    const order = await http('decimal-create', 'POST', '/api/transfer', payload(0, 1, [line(0.10), line(qty)]))
    assert.equal(order.status, 201)
    return order.response.data.id
  }
  const id = await draft(0.20)
  const conn = await pool.getConnection()
  let box
  try {
    await conn.beginTransaction()
    await engine.lockStockDimension(conn, productId, wh[0])
    box = await engine.createContainer(conn, {
      productId, warehouseId: wh[0], initialQty: 0.30, unit: '米', locationId: loc[0],
      sourceType: engine.SOURCE_TYPE.TRANSFER, sourceRefId: id,
    })
    await engine.syncStockFromContainers(conn, productId, wh[0])
    await conn.commit()
  } catch (error) {
    await conn.rollback()
    throw error
  } finally { conn.release() }
  const excessive = await draft(0.21)
  assert.equal((await http('decimal-short', 'POST', `/api/transfer/${excessive}/confirm`)).status, 400)
  assert.equal((await q('SELECT status FROM transfer_orders WHERE id=?', [excessive]))[0][0].status, 1)
  success(await http('decimal-confirm', 'POST', `/api/transfer/${id}/confirm`))
  assert.equal(success(await scan(id, 'out', box, 'decimal-out')).qty, 0.30)
  assert.equal(success(await scan(id, 'in', box, 'decimal-in')).completed, true)
  assert.deepEqual(await state(id), [
    { quantity: 0.10, deducted_qty: 0.10, received_qty: 0.10 },
    { quantity: 0.20, deducted_qty: 0.20, received_qty: 0.20 },
  ])
  const [stocks] = await q('SELECT warehouse_id,quantity FROM inventory_stock WHERE product_id=?', [productId])
  const byWarehouse = new Map(stocks.map(r => [Number(r.warehouse_id), Number(r.quantity)]))
  assert.equal(byWarehouse.get(wh[0]), 0)
  assert.equal(byWarehouse.get(wh[1]), 0.30)
})

test('登记到货差异即暂停同单新扫出，旧回执可重放，驳回后从原箱继续', async () => {
  const { order, item, next, scan, state, http, wh, uid, suffix, receipt } = ctx
  const id = await order([item(10)])
  const first = next(), second = next()
  const sent = success(await scan(id, 'out', first, 'pause-first'))
  const act = (name, body, device, key) => http('pause-' + name, 'POST',
    `/api/transfer/${id}/discrepancy/${name}`, body, device, key)
  const body = { reason: '首箱未到', responsibleWarehouseId: wh[0] }
  const report = success(await act('report', body, 1, 'pause-report'))
  const sameReport = async key => {
    assert.deepEqual(success(await act('report', { ...body, reason: '  首箱未到  ' }, 1, key)), report)
    for (const changed of [
      { ...body, reason: '包装破损' },
      { ...body, responsibleWarehouseId: wh[1] },
      { ...body, responsibleWarehouseId: null },
      { reason: body.reason },
    ]) {
      const denied = await act('report', changed, 1, key)
      assert.equal(denied.status, 409)
      assert.equal(denied.response.code, 'REQUEST_BODY_CONFLICT')
      assert.ok(denied.response.data == null)
    }
    const found = success(await receipt(key, `transfer.discrepancy.report.${id}`))
    assert.equal(found.status, 'success')
    assert.deepEqual(found.data, report)
  }
  assert.deepEqual(report.missingContainers.map(c => Number(c.id)), [first.containerId])
  for (const stage of [1, 2]) {
    if (stage === 2) success(await act('approve', {}))
    assert.equal((await act('report', body, 0, 'pause-report')).status, 403)
    await sameReport('pause-report')
    const blocked = await scan(id, 'out', second, 'pause-second')
    assert.equal(blocked.status, 409)
    assert.equal(blocked.response.code, 'TRANSFER_DISCREPANCY_LOCKED')
    assert.equal((await scan(id, 'out', first, 'pause-first', 1)).status, 403)
    assert.deepEqual(success(await scan(id, 'out', first, 'pause-first')), sent)
    assert.deepEqual(await state(id), [{ quantity: 10, deducted_qty: 5, received_qty: 0 }])
    const [[row]] = await q(`SELECT o.discrepancy_status, c.status, c.warehouse_id, c.transfer_order_id,
      c.has_transfer_history FROM transfer_orders o JOIN inventory_containers c ON c.id=? WHERE o.id=?`,
    [second.containerId, id])
    assert.deepEqual([row.discrepancy_status, row.status, row.warehouse_id, row.transfer_order_id,
      row.has_transfer_history], [stage, engine.CONTAINER_STATUS.ACTIVE, wh[0], null, 0])
  }
  success(await act('reject', { reason: '已确认首箱位置' }))
  const resumed = success(await scan(id, 'out', second, 'pause-second'))
  assert.deepEqual(success(await scan(id, 'out', second, 'pause-second')), resumed)
  assert.equal(success(await scan(id, 'in', first, 'pause-receive1')).completed, false)
  assert.equal(success(await scan(id, 'in', second, 'pause-receive2')).completed, true)
  assert.deepEqual(await state(id), [{ quantity: 10, deducted_qty: 10, received_qty: 10 }])
  const [[events]] = await q("SELECT COUNT(*) AS n FROM transfer_order_events WHERE transfer_order_id=? AND event_type='TRANSFER_SCAN_OUT'", [id])
  assert.equal(events.n, 2)
  await sameReport('pause-report')
  const base = 'transfer.discrepancy.report'
  const scoped = `${base}.${id}`
  for (const [key, action] of [['pause-fixed', base], ['pause-scoped', scoped]]) {
    const [added] = await q(`INSERT INTO operation_requests
      (request_key,action,user_id,status,response_json,response_message,resource_type,resource_id)
      SELECT ?,?,user_id,status,response_json,response_message,resource_type,resource_id
        FROM operation_requests WHERE request_key=? AND action=? AND user_id=? AND status=1 AND resource_id=?`,
    [suffix + key, action, suffix + 'pause-report', scoped, uid, id])
    assert.equal(added.affectedRows, 1)
    await sameReport(key)
  }
  const [reports] = await q('SELECT id,reason,responsible_warehouse_id,status FROM transfer_discrepancies WHERE transfer_order_id=?', [id])
  assert.deepEqual(reports.map(r => [Number(r.id), r.reason, Number(r.responsible_warehouse_id), r.status]),
    [[report.discrepancyId, body.reason, wh[0], 4]])
})

test('调拨核销若批准数量与在途箱不符则保留原箱和审批状态，驳回后可正常入库', async () => {
  const { wh, uid, order, next, scan, suffix } = ctx
  const id = await order()
  const box = next()
  success(await scan(id, 'out', box, 'diff-out'))
  const transfer = req('backend/src/modules/transfer/transfer.service')
  const operator = { userId: uid, realName: '合成调拨人' }
  const incoming = { scopeWarehouseIds: [wh[1]], pdaWarehouseId: wh[1] }
  const report = await transfer.reportDiscrepancy(id, { reason: '到货待核对' }, operator,
    { ...incoming, requestKey: suffix + 'diff-report' })
  await transfer.approveDiscrepancy(id, operator, wh.slice(0, 2))
  // 只改本例专属审批夹具，不改实际在途箱。
  await q("UPDATE transfer_discrepancies SET missing_containers_json=JSON_SET(missing_containers_json,'$[0].qty',4) WHERE id=?", [report.discrepancyId])
  await assert.rejects(transfer.executeDiscrepancy(id, operator, { ...incoming, requestKey: suffix + 'diff-apply' }),
    { statusCode: 409, code: 'TRANSFER_DISCREPANCY_SNAPSHOT_MISMATCH' })
  const [[row]] = await q(`SELECT o.status, o.discrepancy_status, c.status AS box_status, c.remaining_qty
    FROM transfer_orders o JOIN inventory_containers c ON c.transfer_order_id=o.id
    WHERE o.id=? AND c.id=?`, [id, box.containerId])
  assert.deepEqual([row.status, row.discrepancy_status, row.box_status, Number(row.remaining_qty)], [3, 2, 4, 5])
  await transfer.rejectDiscrepancy(id, { reason: '已找到货物' }, operator, wh.slice(0, 2))
  assert.equal(success(await scan(id, 'in', box, 'diff-in')).completed, true)
})

test('在途取消指明两条处理路径，已发收齐才可短发结案，完整长原因可追溯', async () => {
  const { order, item, next, scan, http } = ctx
  const id = await order([item(10)])
  const box = next()
  success(await scan(id, 'out', box, 'short-out'))
  const cancel = await http('cancel-in-transit', 'POST', `/api/transfer/${id}/cancel`)
  assert.equal(cancel.status, 400)
  assert.match(cancel.response.message, /调入仓 PDA.*登记.*ERP 审批.*调入仓 PDA.*核销/)
  assert.match(cancel.response.message, /已发.*收齐.*短发结案/)
  const reason = '已发货物收齐'.repeat(60)
  const close = () => http('close-short', 'POST', `/api/transfer/${id}/force-close`, { reason })
  assert.equal((await close()).status, 409)
  success(await scan(id, 'in', box, 'short-in'))
  success(await close())
  const [events] = await q(`SELECT description, payload_json FROM transfer_order_events
    WHERE transfer_order_id=? AND event_type='TRANSFER_COMPLETED'`, [id])
  assert.equal(events.length, 1)
  assert.equal(Array.from(events[0].description).length, 255)
  const saved = events[0].payload_json
  const payload = typeof saved === 'string' ? JSON.parse(saved) : saved
  assert.equal(payload.reason, reason)
  assert.equal(payload.shortLines.length, 1)
  assert.deepEqual(payload.voidedContainers, [])
  const short = await transferProgress(http, id)
  assert.match(short.description, /短发结案/)
  assert.equal(short.columns.some(c => c.key === 'transportLossQty'), false)
  assert.equal(short.rows[0].transportLossQty, 0)
})

test('长中文和非 BMP 原因可上报、驳回，24 箱核销重试不重复写事件', async () => {
  const { wh, loc, suffix } = evidence.fixtures
  const { http, item, payload, scan } = ctx
  const [product] = await q('INSERT INTO product_items(code,name,unit) VALUES(?,?,?)',
    [suffix + 'M', '合成多箱商品', '个'])
  const productId = product.insertId
  const line = { ...item(24), productId, productCode: suffix + 'M', productName: '合成多箱商品' }
  const draft = await http('multi-create', 'POST', '/api/transfer', payload(0, 1, [line]))
  assert.equal(draft.status, 201)
  const id = draft.response.data.id
  const boxes = []
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await engine.lockStockDimension(conn, productId, wh[0])
    for (let i = 0; i < line.quantity; i++) {
      boxes.push(await engine.createContainer(conn, {
        productId, warehouseId: wh[0], initialQty: 1, unit: line.unit, locationId: loc[0],
        sourceType: engine.SOURCE_TYPE.TRANSFER, sourceRefId: id, barcode: suffix + 'M' + i,
      }))
    }
    await engine.syncStockFromContainers(conn, productId, wh[0])
    await conn.commit()
  } catch (error) {
    await conn.rollback()
    throw error
  } finally { conn.release() }
  success(await http('multi-confirm', 'POST', `/api/transfer/${id}/confirm`))
  for (const [i, box] of boxes.entries()) success(await scan(id, 'out', box, 'multi-out-' + i))
  const act = (name, body, device, key) => http('multi-' + name, 'POST',
    `/api/transfer/${id}/discrepancy/${name}`, body, device, key)
  const reason = '核'.repeat(250) + '📦'.repeat(25)
  const rejectReason = '驳回核实'.repeat(75)
  const report = () => act('report', { reason }, 1, 'multi-report')
  const first = success(await report())
  assert.deepEqual(success(await report()), first)
  assert.equal(first.missingContainers.length, boxes.length)
  success(await act('reject', { reason: rejectReason }))
  const next = success(await act('report', { reason: '复查缺箱' }, 1, 'multi-recheck'))
  assert.notEqual(next.discrepancyId, first.discrepancyId)
  // 仍按第一笔登记的完整原因核对，不能用最新记录或被截断的事件摘要。
  assert.deepEqual(success(await act('report', { reason, responsibleWarehouseId: null }, 1, 'multi-report')), first)
  for (const changed of ['复查缺箱', reason.slice(0, -2) + '🧾']) {
    const denied = await act('report', { reason: changed }, 1, 'multi-report')
    assert.equal(denied.status, 409)
    assert.equal(denied.response.code, 'REQUEST_BODY_CONFLICT')
  }
  assert.equal((await act('approve', {}, 1)).status, 403)
  success(await act('approve', {}))
  const execute = device => act('execute', {}, device, 'multi-execute')
  assert.equal((await execute(0)).status, 403)
  const done = success(await execute(1))
  assert.equal(done.voidedCount, boxes.length)
  assert.deepEqual(success(await execute(1)), done)
  const loss = await transferProgress(http, id)
  assert.match(loss.description, /运输损耗/)
  assert.ok(loss.columns.some(c => c.key === 'transportLossQty'))
  assert.equal(loss.rows[0].transportLossQty, boxes.length)
  assert.equal(loss.rows[0].inTransitQty, 0)
  const [events] = await q(`SELECT event_type, description, CHAR_LENGTH(description) AS chars, payload_json
    FROM transfer_order_events WHERE transfer_order_id=? AND event_type LIKE 'TRANSFER_DISCREPANCY_%' ORDER BY id`, [id])
  assert.deepEqual(events.map(row => row.event_type), ['REPORTED', 'REJECTED', 'REPORTED', 'APPROVED', 'EXECUTED']
    .map(name => 'TRANSFER_DISCREPANCY_' + name))
  for (const index of [0, 1, 4]) {
    assert.equal(Number(events[index].chars), 255)
    assert.ok(events[index].description.endsWith('…'))
  }
  assert.ok(events[0].description.endsWith('📦…'))
  const saved = events.map(({ payload_json: value }) => typeof value === 'string' ? JSON.parse(value) : value)
  assert.equal(saved[0].reason, reason)
  assert.equal(saved[1].rejectReason, rejectReason)
  assert.deepEqual(saved[0].missingContainers, first.missingContainers)
  assert.deepEqual(saved[4].voidedContainers, boxes.map(box => ({
    id: box.containerId, barcode: box.barcode, productId, qty: 1,
  })))
  const [voided] = await q(`SELECT id FROM inventory_containers WHERE product_id=?
    AND status=? AND has_transfer_history=1 AND transfer_order_id IS NULL ORDER BY id`, [productId, engine.CONTAINER_STATUS.VOID])
  assert.deepEqual(voided.map(row => row.id), boxes.map(box => box.containerId))
  const [claims] = await q('SELECT status, reason, reject_reason FROM transfer_discrepancies WHERE transfer_order_id=? ORDER BY id', [id])
  assert.deepEqual(claims.map(row => [row.status, row.reason, row.reject_reason]), [[4, reason, rejectReason], [3, '复查缺箱', null]])
})

test('fixture quantity remains conserved and stock caches match ACTIVE containers', async () => {
  const { product } = evidence.fixtures
  const [[total]] = await q('SELECT SUM(remaining_qty) n, MIN(remaining_qty) minimum FROM inventory_containers WHERE product_id=?', [product])
  assert.equal(Number(total.n), 150)
  assert.ok(Number(total.minimum) >= 0)
  const [stocks] = await q(`SELECT s.warehouse_id, s.quantity,
    (SELECT COALESCE(SUM(c.remaining_qty),0) FROM inventory_containers c
     WHERE c.product_id=s.product_id AND c.warehouse_id=s.warehouse_id AND c.status=1 AND c.deleted_at IS NULL) actual
    FROM inventory_stock s WHERE s.product_id=?`, [product])
  for (const row of stocks) assert.equal(Number(row.quantity), Number(row.actual))
  const [items] = await q('SELECT quantity,deducted_qty,received_qty FROM transfer_order_items WHERE product_id=?', [product])
  for (const row of items) {
    assert.ok(Number(row.quantity) >= Number(row.deducted_qty))
    assert.ok(Number(row.deducted_qty) >= Number(row.received_qty))
  }
  evidence.conservation = { total: Number(total.n), minimum: Number(total.minimum), stocks }
})
