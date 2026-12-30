'use strict'
const { issueFixtureAccessToken, cleanupFixtureSessionFamilies } = require('./helpers/fixtureAuthSession')

// Owned fixtures only. Transactions are retained for audit; no global cleanup or status shortcuts.
const assert = require('node:assert/strict')
require('./helpers/testEnvironment').validateTestEnvironment()
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const { pool } = require('../backend/src/config/db')
const { reservationGap } = require('./helpers/sale-reservation-drift')
const app = require('../backend/src/app')
const ref = `KLC-${randomUUID().slice(0, 8)}`
const fixture = { ref, products: [], kits: [], sales: [] }
let server, token, pdaToken, pdaHeaders={}, reviewerHeaders, ownPrint
const originalSvc=require('../backend/src/modules/sale/sale.service')
const payload=input=>Object.fromEntries(Object.entries(input).filter(([k])=>!['operator','requestKey','scopeWarehouseIds'].includes(k)))
const svc={
 create:input=>http('/sale',payload(input),{expect:201,key:input.requestKey}),
 update:(id,input)=>http(`/sale/${id}`,payload(input),{method:'PUT',key:input.requestKey}),
 requestAdjustment: async (id, input) => {
   const reqBody = { customerId: fixture.customerId, warehouseId: fixture.warehouseId, ...payload(input) }
   const detail = await http(`/sale/${id}`, undefined, { method: 'GET' })
   if (Number(detail.status) === 3 || detail.taskId || (detail.tasks && detail.tasks.length > 0)) {
     const reqKey = input.requestKey || randomUUID()
     const req = await http(`/sale/${id}/adjustment-requests`, reqBody, { method: 'POST', key: reqKey, expect: 201 })
     await http(`/warehouse-tasks/adjustment-requests/${req.id}/report-intercept`, { interceptable: true }, { method: 'POST', key: `${reqKey}:report`, pda: true })
     return http(`/sale/${id}/adjustment-requests/${req.id}/confirm`, {}, { method: 'POST', key: `${reqKey}:confirm` })
   }
   return http(`/sale/${id}/adjust`, reqBody, { method: 'PUT', key: input.requestKey })
 },
 reserveStock:(id,op,items,options)=>http(`/sale/${id}/reserve`,{...payload(options),items:items.map(i=>({...i,warehouseName:ref}))},{key:options.requestKey}),
 ship:(id,op,input)=>http(`/sale/${id}/ship`,payload(input),{key:input.requestKey}),
 cancel:(id,op,scope,key,input)=>http(`/sale/${id}/cancel`,input,{key}),
 deleteOrder:(id,op,scope,key,input)=>http(`/sale/${id}`,input,{method:'DELETE',key}),
}
const sourceRead=orderNo=>http(`/returns/sale/source-order?orderNo=${encodeURIComponent(orderNo)}`,undefined,{method:'GET'})
const sourceCreate=input=>http('/returns/sale',{...payload(input),items:input.items.map(i=>Object.fromEntries(['sourceItemId','commercialComponentId','dispatchComponentId','productId','productCode','productName','articleNumber','spec','color','unit','entryUnit','quantity','unitPrice'].filter(k=>i[k]!==undefined).map(k=>[k,i[k]])))},{expect:201,key:input.requestKey})
const operator=()=>({userId:fixture.userId,realName:ref})
const q = async (sql, params = []) => (await pool.query(sql, params))[0]
const insert = async (sql, params) => Number((await q(sql, params)).insertId)
async function http(path, body, { method = 'POST', key = randomUUID(), expect = 200, pda=false, headers={} } = {}) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { Authorization: `Bearer ${pda ? pdaToken : token}`, 'Content-Type': 'application/json', 'X-Request-Key': key,...(pda?pdaHeaders:{}),...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000) })
  const json = await response.json()
  if(path==='/finance/accounts'&&response.ok)fixture.account=json.data
  if(response.status!==expect){const error=new Error(`${path}: ${response.status} ${JSON.stringify(json)}`);error.code=json.code;error.status=response.status;throw error}
  return json.data
}
async function main() {
  let businessError
  const cleanupErrors = []
  const clean = async (stage, action) => {
    try { await action() } catch (error) { cleanupErrors.push(new Error(`cleanup ${stage} failed`, { cause:error })) }
  }
  try {
    const [target]=await q('SELECT DATABASE() name');assert.equal(target.name,process.env.DB_NAME);console.log('[db target]',target.name);
    fixture.userId = await insert("INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,'!',?,1,'测试',1)", [ref, ref])
    token = await issueFixtureAccessToken(pool, fixture.userId, { expiresIn: '30m' })
    const [whRole] = await q("SELECT id FROM sys_roles WHERE code IN ('preset_warehouse_operator','warehouse_manager','warehouse') ORDER BY FIELD(code,'preset_warehouse_operator','warehouse_manager','warehouse') LIMIT 1")
    fixture.pdaUserId = await insert("INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,'!',?,?,'仓库作业员',1)", [`${ref}-pda`, `${ref}-pda`, Number(whRole.id)])
    pdaToken = await issueFixtureAccessToken(pool, fixture.pdaUserId, { expiresIn: '30m' })
    const [reviewerRole] = await q("SELECT id, name FROM sys_roles WHERE code='preset_warehouse_reviewer'")
    fixture.reviewerId = await insert("INSERT INTO sys_users (username,password,real_name,role_id,role_name,is_active) VALUES (?,'!',?,?,?,1)",
      [`${ref}-reviewer`, `${ref}-reviewer`, reviewerRole.id, reviewerRole.name])
    const reviewerToken = await issueFixtureAccessToken(pool, fixture.reviewerId, { expiresIn: '30m' })
    fixture.warehouseId = await insert('INSERT INTO inventory_warehouses (code,name) VALUES (?,?)', [ref, ref])
    fixture.customerId = await insert('INSERT INTO sale_customers (code,name,credit_limit) VALUES (?,?,NULL)', [ref, ref])
    for (const [name, price] of [['铰链', 80], ['螺钉', 5]]) fixture.products.push(await insert("INSERT INTO product_items (code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,?,'个',?,1,0)", [`${ref}-${fixture.products.length}`, `${ref}-${name}`, price]))
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject) })
    for (const price of [100, 200]) {
      const kit = await http('/kits', { code: `${ref}-${price}`, name: `${ref}-${price}`, referenceUnitPrice: price, components: fixture.products.map((productId, i) => ({ productId, baseQty: i ? 4 : 1 })) }, { expect: 201 })
      fixture.kits.push(kit)
    }
    if(process.env.KIT_TEST_SLICE==='source-metadata') fixture.otherWarehouseId=await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)',[ref+'-head',ref+'-head'])
    const body = { customerId: fixture.customerId, warehouseId: fixture.otherWarehouseId || fixture.warehouseId, commercialModel: 'kit-v1', commercialGroups: [
      ...fixture.kits.map((kit, i) => ({ kind: 'kit', lineKey: `K${i}`, kitVersionId: kit.currentVersionId, warehouseId: fixture.warehouseId, quantity: 1, priceSource: 'kit_default' })),
      { kind: 'ordinary', lineKey: 'O', productId: fixture.products[0], warehouseId: fixture.warehouseId, quantity: 1, unitPrice: 30, priceSource: 'manual' },
    ] }
    fixture.locationId=await insert('INSERT INTO warehouse_locations (warehouse_id,code,name) VALUES (?,?,?)',[fixture.warehouseId,ref,ref])
    fixture.supplierId=await insert('INSERT INTO supply_suppliers (code,name) VALUES (?,?)',[ref,ref])
    fixture.binId=await insert('INSERT INTO sorting_bins (warehouse_id,code) VALUES (?,?)',[fixture.warehouseId,ref])
    const secret=randomUUID()
    fixture.deviceId=await insert("INSERT INTO pda_devices (device_code,device_name,warehouse_id,status,secret_hash) VALUES (?,?,?,'active',?)",[ref,ref,fixture.warehouseId,require('../backend/node_modules/bcryptjs').hashSync(secret,4)])
    const session=await require('../backend/src/modules/pda/pda.sessions.service').createSession({deviceCode:ref,deviceSecret:secret,userId:fixture.pdaUserId})
    pdaHeaders={'X-Client':'pda','X-PDA-Session':session.sessionToken}
    const reviewerSession = await require('../backend/src/modules/pda/pda.sessions.service').createSession({
      deviceCode: ref, deviceSecret: secret, userId: fixture.reviewerId,
    })
    reviewerHeaders = { 'X-Client': 'pda', 'X-PDA-Session': reviewerSession.sessionToken, Authorization: `Bearer ${reviewerToken}` }
    const printHttp=Object.fromEntries(['get','post','put','delete'].map(method=>[method,async(path,options={})=>{try{const data=await http(path.replace(/^\/api/,''),options.json,{method:method.toUpperCase(),expect:method==='post'&&(path==='/api/printers'||path==='/api/printers/clients/register')?201:200,headers:options.headers});return {ok:true,status:200,data:{data}}}catch(e){throw e}}]))
    fixture.printHttp=undefined
    ownPrint=await require('./helpers/ownedPrintFixture').acquireOwnPackageLabelPrinter({http:printHttp,token,warehouseId:fixture.warehouseId,assert,randomRef:()=>ref+randomUUID().slice(0,5)})
    ownPrint.http=printHttp
    if(process.env.KIT_TEST_SLICE==='source-metadata'){fixture.metadataPrinterId=ownPrint.printerId;fixture.metadataPrinterClientId=ownPrint.clientId}
    const ownPrinter=await http(`/printers/${ownPrint.printerId}`,undefined,{method:'GET'})
    ownPrint.code=ownPrinter.code
    await http('/printers/client-heartbeat',{hostname:ref},{headers:ownPrint.headers})
    fixture.purchases=[];fixture.containers=[]
    async function orderSupply(quantities){
      const po=await http('/purchase',{supplierId:fixture.supplierId,supplierName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:quantities.map(([productId,qty])=>({productId,productCode:`${ref}-${fixture.products.indexOf(productId)}`,productName:ref,unit:'个',quantity:qty,unitPrice:1}))},{expect:201})
      fixture.purchases.push(po.id);await http(`/purchase/${po.id}/confirm`,{})
      return () => receiveSupply(po, quantities)
    }
    async function supply(quantities) {
      const receive = await orderSupply(quantities)
      await receive()
    }
    async function receiveSupply(po, quantities) {
      const inbound=await http('/inbound-tasks',{poId:po.id},{expect:201});await http(`/inbound-tasks/${inbound.taskId}/submit`,{})
      for(const [productId,qty]of quantities){const received=await http(`/inbound-tasks/${inbound.taskId}/receive`,{productId,packages:productId===fixture.products[1]&&qty===8?[{qty:4},{qty:4}]:productId===fixture.products[0]&&qty===2?[{qty:1},{qty:1}]:[{qty}]},{pda:true});for(const c of received.containers){fixture.containers.push(c.containerId);await http(`/inbound-tasks/${inbound.taskId}/putaway`,{containerId:c.containerId,locationId:fixture.locationId},{pda:true})}}
    }
    async function actualShip(taskId,{beforeShip}={}){
      const task=await http(`/warehouse-tasks/${taskId}`,undefined,{method:'GET'})
      const [bin]=await q('SELECT sorting_bin_id FROM warehouse_tasks WHERE id=?',[taskId])
      if(!bin.sorting_bin_id)await http(`/warehouse-tasks/${taskId}/assign-sorting-bin`,{})
      for(const item of task.items){
        let need=item.requiredQty
        const candidates=await q('SELECT id,barcode,remaining_qty FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND locked_by_task_id IS NULL AND remaining_qty<=? ORDER BY remaining_qty DESC,id',[item.productId,fixture.warehouseId,need])
        for(const c of candidates){const qty=Number(c.remaining_qty);if(qty>need||!need)continue;await http('/scan-logs',{taskId,itemId:item.id,containerId:Number(c.id),barcode:c.barcode,productId:item.productId,qty,scanMode:'整件'},{pda:true,expect:201});need-=qty}
        assert.equal(need,0,'owned whole-container actual pick closes physical demand')
      }
      await http(`/warehouse-tasks/${taskId}/ready`,{},{method:'PUT',pda:true})
      const locked=await q('SELECT id,barcode FROM inventory_containers WHERE locked_by_task_id=? ORDER BY id',[taskId])
      const [[tk]]=await pool.query('SELECT sorting_bin_code FROM warehouse_tasks WHERE id=?',[taskId])
      await http(`/warehouse-tasks/${taskId}/sort-done`,{items:task.items.map(i=>({itemId:i.id,sortedQty:i.requiredQty,binCode:tk.sorting_bin_code}))},{method:'PUT',pda:true})
      for(const c of locked)await http('/scan-logs/check',{taskId,barcode:c.barcode},{headers:reviewerHeaders,expect:201})
      const createdPkgIds=[]
      for(const item of task.items){const pkg=await http('/packages',{warehouseTaskId:taskId},{headers:reviewerHeaders});createdPkgIds.push(pkg.id);await http(`/packages/${pkg.id}/add-item`,{productCode:item.productCode,qty:item.requiredQty},{headers:reviewerHeaders});await http(`/packages/${pkg.id}/finish`,{},{method:'PUT',headers:reviewerHeaders})}
      const awaitingPkgJobs=await q("SELECT id FROM print_jobs WHERE ref_type='package' AND ref_id IN (?) AND status=4",[createdPkgIds])
      if(awaitingPkgJobs.length) await http('/print-jobs/release',{jobIds:awaitingPkgJobs.map(j=>Number(j.id))},{headers:reviewerHeaders})
      for(let batch=0;batch<30;batch++){
        const claimed=await http('/print-jobs/claim-client',{limit:100},{headers:ownPrint.headers})
        const jobs=Array.isArray(claimed)?claimed:claimed.jobs
        assert.ok(Array.isArray(jobs),'claim jobs list')
        if(!jobs.length)break
        for(const job of jobs)await http(`/print-jobs/${job.id}/complete-client`,{clientId:ownPrint.clientId,ackToken:job.ackToken},{headers:ownPrint.headers})
      }
      await http(`/warehouse-tasks/${taskId}/pack-done`,{},{method:'PUT',headers:reviewerHeaders})
      for(const pkgId of createdPkgIds) await http(`/packages/${pkgId}/verify-ship`,{},{pda:true})
      const photoForm=new FormData()
      photoForm.append('file',new Blob([require('./helpers/smokeTestKit').SMOKE_JPEG_BUFFER],{type:'image/jpeg'}),'ship.jpg')
      const photoRes=await fetch(`http://127.0.0.1:${server.address().port}/api/warehouse-tasks/${taskId}/ship-photos`,{method:'POST',headers:{Authorization:`Bearer ${pdaToken}`,...pdaHeaders},body:photoForm,signal:AbortSignal.timeout(20000)})
      assert.ok(photoRes.ok,`upload ship photo before ship: ${photoRes.status}`)
      const shipKey=randomUUID(),send=()=>http(`/warehouse-tasks/${taskId}/ship`,{},{method:'PUT',pda:true,key:shipKey})
      const shipped=beforeShip?await beforeShip(send):await send()
      assert.deepEqual(await http(`/warehouse-tasks/${taskId}/ship`,{},{method:'PUT',pda:true,key:shipKey}),shipped,'same-key real shipment replay')
    }
    async function verifyUnifiedEdit() {
      await supply([[fixture.products[0],20],[fixture.products[1],40]])
      for (const stage of ['draft','reserved','partial','executing']) {
        const ordinaryBody={customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,remark:'unified '+stage,items:[{productId:fixture.products[0],productCode:ref+'-0',productName:ref,unit:'个',quantity:2,unitPrice:10.1234,priceSource:'manual',remark:'saved ordinary remark'}]}
        const created=await http('/sale',ordinaryBody,{expect:201,key:randomUUID()});fixture.sales.push(created.id)
        let before=await http(`/sale/${created.id}`,undefined,{method:'GET'})
        if(stage!=='draft') {
          await http(`/sale/${created.id}/reserve`,{items:before.items.map(item=>({id:item.id,warehouseId:fixture.warehouseId,warehouseName:ref,qty:stage==='partial'?1:item.quantity}))},{key:randomUUID()})
          if(stage==='executing')await http(`/sale/${created.id}/ship`,{items:before.items.map(item=>({id:item.id,qty:item.quantity}))},{key:randomUUID()})
          before=await http(`/sale/${created.id}`,undefined,{method:'GET'})
        }
        const input={customerId:fixture.customerId,warehouseId:fixture.warehouseId,remark:before.remark,discountAmount:0,commercialModel:'kit-v1',expectedRevision:0,expectedEditFingerprint:before.editFingerprint,commercialGroups:[
          {kind:'ordinary',lineKey:`ordinary:${before.items[0].id}`,productId:fixture.products[0],warehouseId:fixture.warehouseId,entryUnit:'个',quantity:2,unitPrice:10.1234,priceSource:'manual',remark:'saved ordinary remark'},
          {kind:'kit',lineKey:'added-kit',kitVersionId:fixture.kits[0].currentVersionId,warehouseId:fixture.warehouseId,quantity:1,priceSource:'kit_default',remark:'added kit remark'}]}
        const preview=await http(`/sale/${created.id}/commercial-preview`,input)
        assert.equal(preview.amount,120.25)
        const key=randomUUID()
        let result
        if (stage === 'executing') {
          // 首次加入套装仍核对原普通销售行，不能按请求中的目标模型跳过原单预占。
          const gap = reservationGap(pool, { saleId: created.id, orderNo: before.orderNo, itemId: before.items[0].id,
            productId: fixture.products[0], warehouseId: fixture.warehouseId })
          await gap.introduce()
          await assert.rejects(http(`/sale/${created.id}/adjustment-requests`, input, { method: 'POST', key, expect: 201 }),
            error => error.status === 409 && error.code === 'SALE_RESERVATION_LEDGER_MISMATCH')
          assert.equal((await q('SELECT id FROM sale_order_adjustment_requests WHERE sale_order_id=?', [created.id])).length, 0)
          await gap.restore()
          const req = await http(`/sale/${created.id}/adjustment-requests`, input, { method: 'POST', key, expect: 201 })
          assert.deepEqual(await http(`/sale/${created.id}/adjustment-requests`, input, { method: 'POST', key, expect: 201 }), req, 'first unified adjustment request replays with original identity')
          const reportKey = `${key}:report`
          const rep = await http(`/warehouse-tasks/adjustment-requests/${req.id}/report-intercept`, { interceptable: true }, { method: 'POST', key: reportKey, pda: true })
          assert.deepEqual(await http(`/warehouse-tasks/adjustment-requests/${req.id}/report-intercept`, { interceptable: true }, { method: 'POST', key: reportKey, pda: true }), rep, 'first intercept report replays with original identity')
          const confirmKey = `${key}:confirm`
          result = await http(`/sale/${created.id}/adjustment-requests/${req.id}/confirm`, {}, { method: 'POST', key: confirmKey })
          assert.deepEqual(await http(`/sale/${created.id}/adjustment-requests/${req.id}/confirm`, {}, { method: 'POST', key: confirmKey }), result, 'first unified confirmation replays with original identity')
        } else {
          const path=`/sale/${created.id}${stage==='draft'?'':'/adjust'}`
          result=await http(path,input,{method:'PUT',key})
          assert.deepEqual(await http(path,input,{method:'PUT',key}),result,'first unified save replays with original identity')
        }
        const after=await http(`/sale/${created.id}`,undefined,{method:'GET'})
        assert.equal(after.orderNo,before.orderNo);assert.equal(after.commercialRevision,1);assert.equal(after.totalAmount,120.25)
        assert.equal(after.items.find(item=>item.productId===fixture.products[0]).id,before.items[0].id)
        assert.deepEqual(after.commercialGroups.map(group=>group.metadata.input.remark),['saved ordinary remark','added kit remark'])
        const hinge=after.items.find(item=>item.productId===fixture.products[0]);assert.equal(hinge.quantity,3)
        if(stage==='reserved'||stage==='partial')assert.equal(hinge.reservedQty,stage==='partial'?1:2)
        if(stage==='executing') {
          assert.equal(after.tasks.length,1);assert.equal(after.tasks[0].taskId,before.tasks[0].taskId)
          assert.equal(after.commercialGroups.length,2)
          assert.equal(after.commercialDispatches.length,2)
          const task=await http(`/warehouse-tasks/${after.tasks[0].taskId}`,undefined,{method:'GET'})
          assert.deepEqual(task.items.map(item=>[item.productId,item.requiredQty]).sort((a,b)=>a[0]-b[0]),[[fixture.products[0],3],[fixture.products[1],4]])
          await assert.rejects(http(`/sale/${created.id}/adjustment-requests`,input,{method:'POST',key:randomUUID(),expect:201}),error=>error.code==='SALE_COMMERCIAL_REVISION_CONFLICT')
        } else {
          const path=`/sale/${created.id}${stage==='draft'?'':'/adjust'}`
          await assert.rejects(http(path,input,{method:'PUT',key:randomUUID()}),error=>error.code==='SALE_COMMERCIAL_REVISION_CONFLICT')
        }
        await http(`/sale/${created.id}/cancel`,{commercialModel:'kit-v1',expectedRevision:1},{key:randomUUID()})
      }
      console.log('[PASS] one editor adds kits to draft/reserved/partial/executing ordinary orders; saved prices, notes, physical IDs, reservations, same task and original replay remain consistent')
    }
    if(process.env.KIT_TEST_SLICE==='edit-parity'){await verifyUnifiedEdit();return}
    if(process.env.KIT_TEST_SLICE==='scope'){
      fixture.otherWarehouseId=await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)',[ref+'-other',ref+'-other'])
      fixture.guardRoleId=await insert('INSERT INTO sys_roles(code,name,is_system) VALUES (?,?,0)',[ref+'-scope',ref+'-scope'])
      await q('INSERT INTO sys_role_permissions(role_id,permission) VALUES ?',[['sale.order.create','sale.order.update','sale.order.cancel','sale.order.view'].map(p=>[fixture.guardRoleId,p])])
      const inWh=warehouseId=>({...body,warehouseId,commercialGroups:[{...body.commercialGroups[0],warehouseId}]})
      const denied=[],statuses=[]
      const shrink=async()=>{await q('UPDATE sys_users SET role_id=? WHERE id=?',[fixture.guardRoleId,fixture.userId]);await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)',[fixture.userId,fixture.warehouseId])}
      const restore=async()=>{await q('DELETE FROM user_warehouse_scope WHERE user_id=?',[fixture.userId]);await q('UPDATE sys_users SET role_id=1 WHERE id=?',[fixture.userId])}
      const status=async(path,input,{method='POST',key=randomUUID()}={})=>{const r=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','X-Request-Key':key},...(input===undefined?{}:{body:JSON.stringify(input)})});const json=await r.json();console.log('[scope case]',path,r.status,json.code||'');return r.status}
      try{
        const s=await http('/sale',inWh(fixture.otherWarehouseId),{expect:201});fixture.sales.push(s.id)
        const updated={...inWh(fixture.warehouseId),expectedRevision:1},key=randomUUID()
        await http(`/sale/${s.id}`,updated,{method:'PUT',key});await http(`/sale/${s.id}`,updated,{method:'PUT',key})
        const current=await http(`/sale/${s.id}`,undefined,{method:'GET'});assert.ok(current.items.some(i=>i.warehouseId===fixture.otherWarehouseId&&i.quantity===0));assert.equal(current.commercialRevision,2)
        await shrink()
        denied.push(await status(`/system/request-status/${key}?action=sale.update.${s.id}`,undefined,{method:'GET'}))
        statuses.push(await status(`/sale/${s.id}`,updated,{method:'PUT',key}))
        statuses.push(await status(`/sale/${s.id}`,{...updated,expectedRevision:2,remark:ref+'-must-refuse'},{method:'PUT'}))
        await restore();const [unchanged]=await q('SELECT commercial_revision,remark FROM sale_orders WHERE id=?',[s.id]);assert.equal(Number(unchanged.commercial_revision),2);assert.equal(unchanged.remark,null)
        const createKey=randomUUID(),created=await http('/sale',inWh(fixture.warehouseId),{expect:201,key:createKey});fixture.sales.push(created.id)
        await http(`/sale/${created.id}`,{...inWh(fixture.otherWarehouseId),expectedRevision:1},{method:'PUT'})
        assert.deepEqual(await http('/sale',inWh(fixture.warehouseId),{expect:201,key:createKey}),created,'fully authorized changed-resource create replay')
        await shrink();denied.push(await status(`/system/request-status/${createKey}?action=sale.create`,undefined,{method:'GET'}));statuses.push(await status('/sale',inWh(fixture.warehouseId),{key:createKey}));await restore()
        const ordinaryBody={customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:[{productId:fixture.products[0],productCode:ref+'-0',productName:ref,unit:'个',quantity:1,unitPrice:80,priceSource:'manual'}]},ordinaryKey=randomUUID()
        const ordinary=await http('/sale',ordinaryBody,{expect:201,key:ordinaryKey});fixture.sales.push(ordinary.id)
        await http(`/sale/${ordinary.id}`,{...ordinaryBody,warehouseId:fixture.otherWarehouseId},{method:'PUT'})
        const [ordinaryBefore]=await q('SELECT warehouse_id,commercial_revision FROM sale_orders WHERE id=?',[ordinary.id])
        await shrink();statuses.push(await status('/sale',ordinaryBody,{key:ordinaryKey}));await restore()
        const [ordinaryAfter]=await q('SELECT warehouse_id,commercial_revision FROM sale_orders WHERE id=?',[ordinary.id])
        assert.deepEqual(ordinaryAfter,ordinaryBefore,'denied ordinary replay leaves the saved order unchanged')
        assert.deepEqual(await http('/sale',ordinaryBody,{expect:201,key:ordinaryKey}),ordinary,'restored current warehouse scope returns the original ordinary receipt')
        await http(`/sale/${ordinary.id}/cancel`,{})
      }finally{await restore()}
      assert.deepEqual(denied,[403,403]);assert.deepEqual(statuses,[403,403,403,403])
      console.log('[PASS] current saved physical warehouses including zero rows authorize kit and ordinary create replay; denied replay leaves the order unchanged and restored scope returns the original receipt')
      return
    }
    if (!process.env.KIT_TEST_SLICE) {
      // 相同的前 80 位不能使不同的长键合并。保留原来短键的全流程测试。
      const prefix = (randomUUID() + randomUUID() + randomUUID()).slice(0, 80)
      const keys = [prefix, prefix + 'x', prefix.padEnd(100, 'x'), prefix.padEnd(128, 'x'), prefix.padEnd(128, 'y')]
      const ids = new Set()
      for (const requestKey of keys) {
        const saved = await http('/sale', body, { key: requestKey, expect: 201 })
        fixture.sales.push(saved.id)
        ids.add(saved.id)
        assert.deepEqual(await http('/sale', body, { key: requestKey, expect: 201 }), saved)
        const receipt = await http(`/system/request-status/${requestKey}?action=sale.create`, undefined, { method: 'GET' })
        assert.equal(receipt.status, 'success')
        assert.equal(Number(receipt.resourceId), Number(saved.id))
      }
      assert.equal(ids.size, keys.length)
      const tooLong = prefix.padEnd(129, 'x')
      await http('/sale', body, { key: tooLong, expect: 400 })
      const receipts = await q(
        "SELECT request_key,resource_id FROM operation_requests WHERE request_key IN (?) AND action LIKE 'sale.create.%' AND status=1",
        [[...keys, tooLong]],
      )
      assert.equal(receipts.length, keys.length)
      assert.deepEqual(new Set(receipts.map(r => r.request_key)), new Set(keys))
      assert.deepEqual(new Set(receipts.map(r => Number(r.resource_id))), ids)
    }
    const key = randomUUID()
    const create=()=>svc.create({...body,operator:{userId:fixture.userId,realName:ref},requestKey:key})
    const sale = await create(); fixture.sales.push(sale.id)
    assert.deepEqual(await create(),sale,'same-key create replays original')
    const detail = await http(`/sale/${sale.id}`, undefined, { method: 'GET' })
    assert.equal(detail.commercialModel, 'kit-v1')
    assert.equal(detail.totalAmount, 330)
    assert.equal(detail.commercialGroups.length, 3)
    assert.deepEqual(detail.physicalItems.map(i => [i.productId, i.quantity]), [[fixture.products[0], 3], [fixture.products[1], 8]])
    assert.equal(new Set(detail.commercialGroups.flatMap(g => g.components.map(c => c.saleItemId))).size, 2)
    if(!['gates','readonly','source-metadata'].includes(process.env.KIT_TEST_SLICE)){
    const marker={commercialModel:'kit-v1',expectedRevision:1}
    for(const [path,input,method] of [['/sale',body,'POST'],[`/sale/${sale.id}`,{...body,...marker},'PUT'],[`/sale/${sale.id}/adjust`,{...body,...marker},'PUT'],[`/sale/${sale.id}/reserve`,marker,'POST'],[`/sale/${sale.id}/release`,marker,'POST'],[`/sale/${sale.id}/ship`,{...marker,groups:[{groupId:detail.commercialGroups[0].id,qty:1}]},'POST'],[`/sale/${sale.id}/cancel`,marker,'POST'],[`/sale/${sale.id}`,marker,'DELETE'],['/returns/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:sale.id,saleOrderNo:sale.orderNo,...marker,items:[{sourceItemId:detail.items[0].id,commercialComponentId:detail.commercialGroups[0].components[0].id,dispatchComponentId:1,productId:fixture.products[0],productCode:ref+'-0',productName:ref,unit:'个',quantity:1,unitPrice:80}]},'POST']]){
      const r=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','X-Request-Key':''},body:JSON.stringify(input)});const j=await r.json();assert.equal(r.status,400);assert.equal(j.code,'SALE_COMMERCIAL_REQUEST_KEY_REQUIRED')
    }
    await http(`/sale/${sale.id}/reserve`,{},{expect:400})
    await http(`/sale/${sale.id}/ship`,{items:[{id:detail.items[0].id,qty:1}]},{expect:400})
    await http('/sale',{...body,items:[]},{expect:400})
    await http('/sale',{...body,commercialModel:'unknown'},{expect:400})
    const editSale=await svc.create({...body,operator:operator(),requestKey:randomUUID()});fixture.sales.push(editSale.id)
    const editDetail=await http(`/sale/${editSale.id}`,undefined,{method:'GET'})
    const edited={...body,expectedRevision:1,receiverName:'R',remark:ref},updateKey=randomUUID()
    await http(`/sale/${editSale.id}`,edited,{method:'PUT',key:updateKey})
    await http(`/sale/${editSale.id}`,edited,{method:'PUT',key:updateKey})
    await http(`/sale/${editSale.id}`,edited,{method:'PUT',expect:409})
    const editedDetail=await http(`/sale/${editSale.id}`,undefined,{method:'GET'});assert.equal(editedDetail.commercialRevision,2);assert.equal(editedDetail.receiverName,'R');assert.equal(editedDetail.remark,ref);assert.deepEqual(editedDetail.items.map(i=>i.id),editDetail.items.map(i=>i.id))
    // Keep the main shipment scenario on its original expected revision by using
    // a separate owned draft for actual update tests instead of mutating this order.
    console.log('[PASS] all kit HTTP write actions require stable keys; oldclient/unknown/mixed DTO refuse; draft update freezes IDs, persists headers, oldrevision same-key replays and newkey stale409')
    const updateReceipt=await http(`/system/request-status/${updateKey}?action=sale.update.${editSale.id}`,undefined,{method:'GET'});assert.equal(Number(updateReceipt.resourceId),editSale.id)
    fixture.guardRoleId=await insert('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)',[ref+'-guard',ref+'-guard'])
    await q('INSERT INTO sys_role_permissions (role_id,permission) VALUES (?,?)',[fixture.guardRoleId,'sale.order.update'])
    fixture.otherWarehouseId=await insert('INSERT INTO inventory_warehouses(code,name) VALUES (?,?)',[ref+'-other',ref+'-other'])
    try{
      await q('UPDATE sys_users SET role_id=? WHERE id=?',[fixture.guardRoleId,fixture.userId]);await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)',[fixture.userId,fixture.otherWarehouseId])
      await http(`/system/request-status/${updateKey}?action=sale.update.${editSale.id}`,undefined,{method:'GET',expect:403})
      await http(`/sale/${editSale.id}`,edited,{method:'PUT',key:updateKey,expect:403})
    }finally{await q('DELETE FROM user_warehouse_scope WHERE user_id=?',[fixture.userId]);await q('UPDATE sys_users SET role_id=1 WHERE id=?',[fixture.userId])}
    const faultyKey=randomUUID(),getConnection=pool.getConnection.bind(pool);let failed=false
    pool.getConnection=async(...args)=>{const connection=await getConnection(...args),query=connection.query.bind(connection);let owned=false;connection.query=async(sql,params)=>{if(typeof sql==='string'&&sql.includes('INSERT INTO operation_requests')&&params?.includes(faultyKey))owned=true;if(owned&&!failed&&typeof sql==='string'&&sql.includes('UPDATE operation_requests')){failed=true;throw new Error('owned HTTP receipt completion fault')}return query(sql,params)};return connection}
    const beforeFault=(await q('SELECT COUNT(*) count FROM sale_orders WHERE customer_id=?',[fixture.customerId]))[0].count
    try{await http('/sale',body,{key:faultyKey,expect:500})}finally{pool.getConnection=getConnection}
    assert.equal(failed,true);assert.equal(Number((await q('SELECT COUNT(*) count FROM sale_orders WHERE customer_id=?',[fixture.customerId]))[0].count),Number(beforeFault))
    const recovered=await http('/sale',body,{key:faultyKey,expect:201});fixture.sales.push(recovered.id);assert.deepEqual(await http('/sale',body,{key:faultyKey,expect:201}),recovered)
    const [recoveredGroups]=await q('SELECT COUNT(*) count FROM sale_commercial_groups WHERE order_id=?',[recovered.id]);assert.equal(Number(recoveredGroups.count),3)
    console.log('[PASS] same-user resource receipt/update replay re-check changed warehouse scope; real HTTP receipt UPDATE fault rolls order/groups/physical facts back, original-key retry commits one order')
    if(process.env.KIT_TEST_SLICE==='guards')return
    const pendingProducts=[]
    for(let n=0;n<2;n++){const id=await insert("INSERT INTO product_items(code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,?,'个',5,1,0)",[ref+'-adjust-'+n,ref+'-adjust-'+n]);pendingProducts.push(id);fixture.products.push(id)}
    const pendingKit=await http('/kits',{code:ref+'-adjust',name:ref+'-adjust',referenceUnitPrice:10,components:pendingProducts.map(productId=>({productId,baseQty:1}))},{expect:201})
    const pendingGroup={kind:'kit',lineKey:'PENDING',kitVersionId:pendingKit.currentVersionId,quantity:2,warehouseId:fixture.warehouseId,priceSource:'kit_default'}
    const pendingSale=await svc.create({...body,commercialGroups:[pendingGroup],operator:operator(),requestKey:randomUUID()});fixture.sales.push(pendingSale.id)
    await supply(pendingProducts.map(id=>[id,2]));const pendingBefore=await http(`/sale/${pendingSale.id}`,undefined,{method:'GET'})
    await svc.reserveStock(pendingSale.id,operator(),pendingBefore.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:2})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const pendingWT=(await svc.ship(pendingSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:pendingBefore.commercialGroups[0].id,qty:2}],requestKey:randomUUID()})).tasks[0].taskId
    const beforeWT=await http(`/warehouse-tasks/${pendingWT}`,undefined,{method:'GET'})
    for(const item of beforeWT.items){const [c]=await q('SELECT id,barcode FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND locked_by_task_id IS NULL ORDER BY id',[item.productId,fixture.warehouseId]);await http('/scan-logs',{taskId:pendingWT,itemId:item.id,containerId:Number(c.id),barcode:c.barcode,productId:item.productId,qty:2,scanMode:'整件'},{pda:true,expect:201})}
    await assert.rejects(svc.requestAdjustment(pendingSale.id,{...body,commercialGroups:[{...pendingGroup,quantity:1}],expectedRevision:1,receiverName:'must not disappear',requestKey:randomUUID()}),e=>e.code==='SALE_ADJUSTMENT_HEADER_READ_ONLY')
    const pending=await svc.requestAdjustment(pendingSale.id,{commercialModel:'kit-v1',commercialGroups:[{...pendingGroup,quantity:1}],expectedRevision:1,requestKey:randomUUID()});assert.equal(pending.pending,true)
    const pendingDetail=await http(`/sale/${pendingSale.id}`,undefined,{method:'GET'});assert.deepEqual(pendingDetail.items.map(i=>i.id),pendingBefore.items.map(i=>i.id));assert.deepEqual(pendingDetail.items.map(i=>i.reservedQty),[2,2])
    await assert.rejects(svc.ship(pendingSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:2,groups:[{groupId:pendingDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()}),e=>e.code==='SALE_COMMERCIAL_PENDING')
    await http(`/warehouse-tasks/${pendingWT}/ship`,{},{pda:true,method:'PUT',expect:409})
    const adjustment=await http(`/warehouse-tasks/adjustments/${pending.adjustmentId}`,undefined,{method:'GET'})
    for(const row of adjustment.items.flatMap(i=>i.containerReturns))await http(`/warehouse-tasks/adjustments/container-returns/${row.id}/confirm`,{targetLocationId:fixture.locationId},{pda:true})
    const cleared=await http(`/sale/${pendingSale.id}`,undefined,{method:'GET'});assert.deepEqual(cleared.items.map(i=>i.quantity),[1,1]);assert.deepEqual(cleared.items.map(i=>i.reservedQty),[1,1])
    const [clearedWT]=await q('SELECT adjustment_requested_at FROM warehouse_tasks WHERE id=?',[pendingWT]);assert.equal(clearedWT.adjustment_requested_at,null)
    const actualVector=await q('SELECT required_qty,picked_qty FROM warehouse_task_items WHERE task_id=? ORDER BY id',[pendingWT]);assert.deepEqual(actualVector.map(i=>[Number(i.required_qty),Number(i.picked_qty)]),[[1,1],[1,1]])
    await svc.cancel(pendingSale.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:2})
    const pendingCancel=await http(`/warehouse-tasks/${pendingWT}/cancel-return-detail`,undefined,{method:'GET'});for(const c of pendingCancel.containers)await http('/scan-logs/cancel-return',{taskId:pendingWT,containerId:c.containerId,barcode:c.barcode,locationId:fixture.locationId},{pda:true,expect:201})
    console.log('[PASS] real picked2 -> kit reduction1 stays reserved2 and blocks new dispatch/ship; actual PDA adjustment return clears physical vector1/reserved1 with IDs intact; changed headers refuse')
    if(process.env.KIT_TEST_SLICE==='adjust')return

    const zeroPreview=await http('/kits/preview',{customerId:fixture.customerId,warehouseId:fixture.warehouseId,groups:[{...body.commercialGroups[0],warehouseId:undefined,priceSource:'manual',unitPrice:0}]})
    assert.equal(zeroPreview.amount,0,'zero reference/manual quote remains a readonly preview capability')
    await assert.rejects(svc.create({...body,commercialGroups:[{...body.commercialGroups[0],priceSource:'manual',unitPrice:0}],operator:operator(),requestKey:randomUUID()}),e=>e.code==='SALE_PRICE_REQUIRED')
    const changed=await http(`/kits/${fixture.kits[0].id}`,{revision:1,isActive:false},{method:'PUT'})
    const savedPreview=await http(`/sale/${sale.id}/commercial-preview`,{...body,expectedRevision:1})
    assert.equal(savedPreview.amount,330,'saved unchanged disabled kit retains version/quote basis')
    fixture.previewRoleId=await insert('INSERT INTO sys_roles (code,name,is_system) VALUES (?,?,0)',[ref+'-preview',ref+'-preview'])
    await q('INSERT INTO sys_role_permissions (role_id,permission) VALUES ?',[[[fixture.previewRoleId,'sale.order.update'],[fixture.previewRoleId,'product.view']]])
    fixture.previewUserId=await insert("INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,'!',?,?,?,1)",[ref+'-preview',ref,fixture.previewRoleId,ref])
    const previewToken=await issueFixtureAccessToken(pool, fixture.previewUserId, {expiresIn:'30m'})
    const previewHeaders={Authorization:`Bearer ${previewToken}`}
    assert.equal((await http(`/sale/${sale.id}/commercial-preview`,{...body,expectedRevision:1},{headers:previewHeaders})).amount,330,'update-only editor can preview saved disabled kit without create permission')
    await http('/kits/preview',{customerId:fixture.customerId,warehouseId:fixture.warehouseId,groups:[{...body.commercialGroups[0],warehouseId:undefined}]},{headers:previewHeaders,expect:403})
    await http(`/kits/${fixture.kits[0].id}`,{revision:changed.revision,isActive:true},{method:'PUT'})
    console.log('[PASS] kit-v1 create persists three commercial groups, two stable physical rows, exact 330 and same-key replay')
    }
    await supply([[fixture.products[0],1],[fixture.products[1],8]])
    const items=detail.physicalItems
    const reserveKey=randomUUID()
    await svc.reserveStock(sale.id,operator(),items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.productId===fixture.products[0]?1:8})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:reserveKey})
    await svc.reserveStock(sale.id,operator(),[],{commercialModel:'kit-v1',expectedRevision:1,requestKey:reserveKey})
    // 同一物料在两个套装与普通行共用物理明细，历史价只能取普通行。纯配件不能占据最近一笔。
    const historyFor = productId => http(`/sale/customer-price-history?customerId=${fixture.customerId}&productId=${productId}&limit=1`, undefined, { method: 'GET' })
    const ordinaryHistory = await historyFor(fixture.products[0])
    assert.deepEqual(ordinaryHistory.map(row => [row.orderId, row.quantity, row.unitPrice]), [[sale.id, 1, 30]])
    assert.deepEqual(await historyFor(fixture.products[1]), [])
    const { loadComparableHistory } = require('../backend/src/modules/assistant/order-check-history')
    const visibleWarehouses = [...new Set([body.warehouseId, fixture.warehouseId])]
    const priceRows = await loadComparableHistory(pool, false, fixture.customerId, fixture.products, visibleWarehouses)
    const mixed = priceRows.get(fixture.products[0])
    assert.equal(Number(mixed.lastUnitPrice), 30, '巡检使用同物料普通组原价')
    assert.equal(mixed.avgQtyPerOrder, 1, '套装组件不能增加普通商品的历史数量')
    assert.equal(priceRows.has(fixture.products[1]), false, '纯套装组件没有普通历史价')
    const outside = await loadComparableHistory(pool, false, fixture.customerId, fixture.products, [])
    assert.equal(outside.size, 0, '无授权仓不得读取巡检历史')
    if (body.warehouseId !== fixture.warehouseId) {
      for (const id of visibleWarehouses) {
        const partial = await loadComparableHistory(pool, false, fixture.customerId, fixture.products, [id])
        assert.equal(partial.size, 0, '只覆盖表头或只覆盖明细仓时不能读取混合单')
      }
    }
    await assert.rejects(svc.ship(sale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:detail.commercialGroups.filter(g=>g.kind==='kit').map(g=>({groupId:g.id,qty:1})),requestKey:randomUUID()}))
    const dispatchKey=randomUUID(),a=detail.commercialGroups[0]
    await svc.ship(sale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:a.id,qty:1}],requestKey:dispatchKey})
    await svc.ship(sale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:a.id,qty:1}],requestKey:dispatchKey})
    const current=await http(`/sale/${sale.id}`,undefined,{method:'GET'});fixture.taskId=current.tasks[0].taskId
    assert.equal(current.tasks.length,1,'dispatch replay never adds a task')
    const readPending=current.commercialGroups.map(g=>g.dispatch)
    if(process.env.KIT_TEST_SLICE==='readonly')await assert.rejects(http(`/sale/${sale.id}/ship`,{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:a.id,qty:1}]}),e=>e.code==='SALE_COMMERCIAL_DISPATCH_QTY')
    await actualShip(fixture.taskId)
    if(process.env.KIT_TEST_SLICE==='source-metadata'){
      const failures=[]
      const check=(name,action)=>{try{action()}catch(error){console.log('[metadata missing]',name,error.message);failures.push(error)}}
      const source=await sourceRead(sale.orderNo),hinge=source.items.find(i=>i.productId===fixture.products[0])
      const [wt]=await q('SELECT task_no,warehouse_name,status FROM warehouse_tasks WHERE id=?',[fixture.taskId])
      const [d]=await q('SELECT confirmed_at FROM sale_dispatch_groups WHERE order_id=? AND task_id=?',[sale.id,fixture.taskId])
      assert.equal(Number(wt.status),7);assert.ok(d.confirmed_at)
      check('source taskNo',()=>assert.equal(hinge.taskNo,wt.task_no))
      check('source confirmedAt',()=>assert.equal(hinge.confirmedAt,d.confirmed_at.toISOString()))
      check('source warehouse snapshot',()=>assert.equal(hinge.warehouseName,wt.warehouse_name))
      check('source quantity policy',()=>assert.equal(hinge.allowDecimalQty,false))
      assert.equal(hinge.sourceBudgetAmount,80);assert.equal(hinge.sourceQuantity,1);assert.equal(hinge.sourceFinancialEstimate,80)
      const sr=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:sale.id,saleOrderNo:sale.orderNo,commercialModel:'kit-v1',expectedRevision:1,items:[{...hinge,quantity:1}],requestKey:randomUUID()})
      fixture.metadataReturnId=sr.id
      const saved=await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})
      const expected={kind:'kit',kitCode:fixture.kits[0].code,kitName:fixture.kits[0].name,groupId:a.id,lineKey:'K0',taskId:fixture.taskId,taskNo:wt.task_no,confirmedAt:d.confirmed_at.toISOString(),warehouseId:fixture.warehouseId,warehouseName:wt.warehouse_name,allowDecimalQty:false}
      check('saved source labels',()=>assert.deepEqual(saved.items[0].source,expected))
      assert.equal(saved.totalAmount,80);assert.equal(saved.items[0].amount,80)
      if(failures.length)throw new AggregateError(failures,'real WT7 source and saved SR lack metadata')
      fixture.previewRoleId=await insert('INSERT INTO sys_roles(code,name,is_system) VALUES (?,?,0)',[ref+'-return-view',ref+'-return-view'])
      await q('INSERT INTO sys_role_permissions(role_id,permission) VALUES ?',[[[fixture.previewRoleId,'return.order.view'],[fixture.previewRoleId,'return.order.create']]])
      fixture.previewUserId=await insert("INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,'!',?,?,?,1)",[ref+'-return-view',ref,fixture.previewRoleId,ref])
      await q('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)',[fixture.previewUserId,fixture.warehouseId])
      const limited={Authorization:'Bearer '+await issueFixtureAccessToken(pool, fixture.previewUserId, {expiresIn:'30m'})}
      assert.deepEqual((await http(`/returns/sale/${sr.id}`,undefined,{method:'GET',headers:limited})).items[0].source,expected)
      await http(`/returns/sale/source-order?orderNo=${sale.orderNo}`,undefined,{method:'GET',headers:limited,expect:403})
      await http(`/sale/${sale.id}`,undefined,{method:'GET',headers:limited,expect:403})
      await q('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[fixture.otherWarehouseId,fixture.previewUserId])
      await http(`/returns/sale/${sr.id}`,undefined,{method:'GET',headers:limited,expect:403})
      await q('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[fixture.warehouseId,fixture.previewUserId])
      await http(`/returns/sale/${sr.id}/confirm`,{})
      const rt=(await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})).task.id
      await http(`/return-tasks/${rt}/receive`,{productId:hinge.productId,packages:[{qty:1}]},{pda:true})
      await http(`/return-tasks/${rt}/check`,{productId:hinge.productId,passedQty:1,rejectedQty:0},{pda:true})
      const [c]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[rt])
      await http(`/return-tasks/${rt}/putaway`,{containerId:Number(c.id),locationId:fixture.locationId},{pda:true})
      const executed=await http(`/returns/sale/${sr.id}`,undefined,{method:'GET',headers:limited});assert.equal(executed.totalAmount,80);assert.equal(executed.items[0].amount,80);assert.deepEqual(executed.items[0].source,expected)
      const [ar]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[sale.id]);assert.equal(Number(ar.total_amount),20)
      const after=await sourceRead(sale.orderNo);assert.equal(after.items[0].sourceBudgetAmount,80);assert.equal(after.items[0].actualRefundAmount,80)
      const ordinary=await http('/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:[{productId:fixture.products[0],productCode:ref+'-0',productName:ref,unit:'个',quantity:1,unitPrice:30,priceSource:'manual'}]},{expect:201});fixture.sales.push(ordinary.id)
      await supply([[fixture.products[0],1]])
      const od=await http(`/sale/${ordinary.id}`,undefined,{method:'GET'});await http(`/sale/${ordinary.id}/reserve`,{items:od.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,warehouseName:ref,qty:i.quantity}))});await http(`/sale/${ordinary.id}/ship`,{items:od.items.map(i=>({id:i.id,qty:i.quantity}))});const [ow]=await q('SELECT id FROM warehouse_tasks WHERE sale_order_id=?',[ordinary.id]);await actualShip(Number(ow.id))
      const os=await sourceRead(ordinary.orderNo)
      for(const field of ['taskId','taskNo','confirmedAt','warehouseName','source'])assert.equal(Object.hasOwn(os.items[0],field),false,'ordinary source does not acquire KIT metadata')
      assert.equal(os.items[0].allowDecimalQty,false,'ordinary source exposes its current integer quantity policy')
      const osr=await http('/returns/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:ordinary.id,saleOrderNo:ordinary.orderNo,items:os.items.map(i=>({...i,quantity:1}))},{expect:201})
      fixture.metadataOrdinaryReturnId=osr.id
      const ordinarySaved=await http(`/returns/sale/${osr.id}`,undefined,{method:'GET'});assert.equal(Object.hasOwn(ordinarySaved.items[0],'source'),false);assert.equal(ordinarySaved.totalAmount,30)
      // Invalid identities are tested on this run's rows inside rollback-only transactions.
      const conn=await pool.getConnection(),read=require('../backend/src/modules/sale/sale.commercial-returns'),originalPoolQuery=pool.query.bind(pool)
      let metadataError
      const metadataCleanupErrors=[]
      try{
        pool.query=(sql,params)=>typeof sql==='string'&&sql.startsWith('SELECT sri.id AS returnItemId')?conn.query(sql,params):originalPoolQuery(sql,params)
        await conn.beginTransaction()
        for(const [sql,params]of [
          ['UPDATE sale_return_items SET product_id=? WHERE return_id=?',[fixture.products[1],sr.id]],
          ['UPDATE sale_return_items SET sale_item_id=? WHERE return_id=?',[od.items[0].id,sr.id]],
          ['UPDATE sale_return_items SET commercial_component_id=? WHERE return_id=?',[detail.commercialGroups[1].components[0].id,sr.id]],
          ['UPDATE sale_return_items SET dispatch_component_id=? WHERE return_id=?',[source.items.find(i=>i.productId===fixture.products[1]).dispatchComponentId,sr.id]],
          ['UPDATE sale_returns SET sale_order_id=? WHERE id=?',[ordinary.id,sr.id]],
          ['UPDATE sale_returns SET warehouse_id=? WHERE id=?',[fixture.otherWarehouseId,sr.id]],
          ['UPDATE sale_dispatch_groups SET group_id=? WHERE order_id=?',[detail.commercialGroups[1].id,sale.id]],
          ['UPDATE warehouse_tasks SET sale_order_id=? WHERE id=?',[ordinary.id,fixture.taskId]],
          ['UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?',[fixture.otherWarehouseId,fixture.taskId]],
        ]){
          await conn.query('SAVEPOINT metadata');await conn.query(sql,params)
          assert.equal((await read.savedSources(conn,sr.id)).size,0,'invalid identity must not expose another source label')
          const invalidSaved=await http(`/returns/sale/${sr.id}`,undefined,{method:'GET',headers:limited})
          assert.equal(invalidSaved.items[0].source,null);assert.equal(invalidSaved.totalAmount,80);assert.equal(invalidSaved.items[0].amount,80)
          await conn.query('ROLLBACK TO SAVEPOINT metadata')
        }
        const current=await read.savedSources(conn,sr.id);assert.equal(current.get(Number(saved.items[0].id)).taskNo,wt.task_no)
      }catch(error){
        metadataError=error
      }finally{
        pool.query=originalPoolQuery
        try{await conn.rollback()}catch(error){metadataCleanupErrors.push(new Error('metadata rollback failed',{cause:error}))}
        try{conn.release()}catch(error){metadataCleanupErrors.push(new Error('metadata release failed',{cause:error}))}
      }
      if(metadataCleanupErrors.length)throw new AggregateError(metadataError?[metadataError,...metadataCleanupErrors]:metadataCleanupErrors,'Metadata business/cleanup failures',{cause:metadataError})
      if(metadataError)throw metadataError
      console.log('[PASS source metadata]',JSON.stringify({saleId:sale.id,taskId:fixture.taskId,taskNo:wt.task_no,confirmedAt:expected.confirmedAt,returnId:sr.id,ordinarySaleId:ordinary.id,ordinaryReturnId:osr.id,grossBudget:80,actualAmount:executed.totalAmount,ar:20,limitedSR:200,wholeSource:403,revokedSR:403,invalidSources:9}))
      return
    }
    if(process.env.KIT_TEST_SLICE==='readonly'){
      const shipped=await http(`/sale/${sale.id}`,undefined,{method:'GET'});
      await svc.cancel(sale.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:1});
      const closed=await http(`/sale/${sale.id}`,undefined,{method:'GET'});
      assert.deepEqual(readPending.map(d=>d&&[d.confirmedShippedQty,d.outstandingQty,d.activeAllocatedQty,d.availableQty]),[[0,1,1,0],[0,0,0,1],[0,0,0,1]],'created WT is pending, consumes allowance, never shipped');
      assert.deepEqual(shipped.commercialGroups.map(g=>g.dispatch.confirmedShippedQty),[1,0,0],'shared physical SKU cannot imply B shipped');
      assert.deepEqual(closed.commercialGroups.map(g=>[g.quantity,g.dispatch.confirmedShippedQty,g.dispatch.outstandingQty]),[[1,1,0],[0,0,0],[0,0,0]],'closing B leaves original confirmed A history');
      assert.equal(closed.commercialGroups[0].dispatch.facts[0].taskId,fixture.taskId);
      assert.equal(closed.commercialGroups[0].dispatch.facts[0].taskStatus,7);
      const amended=await svc.create({...body,commercialGroups:[body.commercialGroups[0]],requestKey:randomUUID()});fixture.sales.push(amended.id);await supply([[fixture.products[0],2],[fixture.products[1],8]]);
      const before=await http(`/sale/${amended.id}`,undefined,{method:'GET'}),oldGroupId=before.commercialGroups[0].id;
      await svc.reserveStock(amended.id,operator(),before.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()});
      const sameWT=(await svc.ship(amended.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:oldGroupId,qty:1}],requestKey:randomUUID()})).tasks[0].taskId;
      await svc.requestAdjustment(amended.id,{commercialModel:'kit-v1',expectedRevision:1,commercialGroups:[{...body.commercialGroups[0],quantity:2}],requestKey:randomUUID()});await actualShip(sameWT);
      const completedAmend=await http(`/sale/${amended.id}`,undefined,{method:'GET'});assert.equal(completedAmend.commercialGroups[0].dispatch.confirmedShippedQty,2);const withdrawnActual=completedAmend.commercialDispatches.find(d=>d.groupId===oldGroupId);assert.equal(withdrawnActual.taskId,sameWT);assert.equal(withdrawnActual.taskStatus,7);assert.equal(withdrawnActual.active,false);assert.equal(withdrawnActual.confirmedAt,null);assert.equal(withdrawnActual.confirmedShipped,false);assert.equal(withdrawnActual.outstanding,false);assert.equal(withdrawnActual.allocated,false);
      console.log('[PASS withdrawn actual]',JSON.stringify({saleId:amended.id,taskId:sameWT,oldGroupId,oldActive:withdrawnActual.active,oldConfirmedAt:withdrawnActual.confirmedAt,currentConfirmedQty:completedAmend.commercialGroups[0].dispatch.confirmedShippedQty}));
      const read=require('../backend/src/modules/sale/sale.commercial-dispatch-read'),store=require('../backend/src/modules/sale/sale.commercial-store'),proof=await pool.getConnection();
      try{await proof.beginTransaction();const groups=await store.loadGroups(proof,sale.id),[[owned]]=await proof.query('SELECT id FROM sale_dispatch_groups WHERE order_id=? AND task_id=?',[sale.id,fixture.taskId]);assert.ok(owned);
      await proof.query('UPDATE sale_dispatch_groups SET active=0 WHERE id=?',[owned.id]);const inactive=await read.load(proof,sale.id,groups);assert.equal(inactive.projections.get(a.id).confirmedShippedQty,1);assert.equal(inactive.projections.get(a.id).activeAllocatedQty,0);
      await proof.query('SAVEPOINT withdrawn_history');await proof.query('UPDATE sale_dispatch_groups SET confirmed_at=NULL WHERE id=?',[owned.id]);const withdrawn=await read.load(proof,sale.id,groups);assert.equal(withdrawn.projections.get(a.id).confirmedShippedQty,0,'withdrawn unconfirmed history sharing completed WT is never a shipment');await proof.query('ROLLBACK TO SAVEPOINT withdrawn_history');
      // Use another actual owned order for cross-order evidence instead of a missing FK.
      const mismatch=await svc.create({...body,requestKey:randomUUID()});fixture.sales.push(mismatch.id);await proof.query('UPDATE sale_dispatch_groups SET order_id=? WHERE id=?',[mismatch.id,owned.id]);await assert.rejects(read.load(proof,sale.id,groups),e=>e.code==='SALE_COMMERCIAL_DISPATCH_SOURCE_INVALID');await proof.rollback();
      await proof.beginTransaction();const query=proof.query.bind(proof);let count=0;proof.query=async(...args)=>{assert.equal(/FOR (UPDATE|SHARE)/.test(args[0]),false);count++;return query(...args)};await read.load(proof,sale.id,groups);assert.equal(count,1,'dispatch facts use one batch query');proof.query=query;
      }finally{await proof.rollback();proof.release()}
      console.log('[PASS readonly dispatch] actual A100+B200+ordinary30/shared hinge+screw: pending0 shipped, confirmed A1/B0, close remaining preserves A1/B0');return
    }
    const [ar]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[sale.id]);assert.equal(Number(ar.total_amount),100,'A real shipment gross must be 100, never shared average')
    console.log('[PASS] real purchase/PDA stock -> one complete A dispatch -> pick/sort/check/pack/client ack/ship; AR100, all idempotent')
    if(process.env.KIT_TEST_SLICE==='gates'){
      const rtSvc=require('../backend/src/modules/return-tasks/return-tasks.service')
      fixture.returns=[]
      async function makeReturn(order,legacy=false){
        const sources=await sourceRead(order.orderNo)
        const input={customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:order.id,saleOrderNo:order.orderNo,items:sources.items.map(i=>({...i,quantity:i.remainingQty})),...(!legacy?{commercialModel:'kit-v1',expectedRevision:1}:{})}
        const sr=legacy?await http('/returns/sale',{...input,items:input.items.map(i=>({sourceItemId:i.sourceItemId,productId:i.productId,productCode:i.productCode,productName:i.productName,unit:i.unit,quantity:i.quantity,unitPrice:i.unitPrice}))},{expect:201}):await sourceCreate(input)
        await http(`/returns/sale/${sr.id}/confirm`,{})
        const taskId=(await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})).task.id
        fixture.returns.push({saleId:order.id,returnId:sr.id,taskId,legacy})
        for(const i of sources.items)await http(`/return-tasks/${taskId}/receive`,{productId:i.productId,packages:[{qty:i.remainingQty}]},{pda:true})
        return {srId:sr.id,taskId,sources:sources.items}
      }
      async function serialWithOldSnapshot(rt,method,args,kit){
        const a=await pool.getConnection(),b=await pool.getConnection()
        let pending,originalQuery,timeout
        try{
          await a.beginTransaction();await b.beginTransaction()
          await b.query('SELECT id,received_qty,checked_qty,putaway_qty FROM return_task_items WHERE task_id=?',[rt.taskId])
          if(kit)await require('../backend/src/modules/sale/sale.commercial-returns').lockExecution(a,rt.taskId)
          else await require('../backend/src/modules/sale/sale.ordinary-return-money').lockReturn(a,{taskId:rt.taskId})
          let queued;const waits=new Promise(resolve=>{queued=resolve});originalQuery=b.query.bind(b)
          b.query=(sql,...values)=>{if(kit?sql.includes('sale_dispatch_component_money')&&sql.includes('FOR UPDATE'):sql.includes('FROM sale_ordinary_return_bases')&&sql.includes('FOR UPDATE'))queued();return originalQuery(sql,...values)}
          const op=n=>({userId:fixture.userId,pdaWarehouseId:fixture.warehouseId,scopeWarehouseIds:null,requestKey:randomUUID(),...args[n]})
          pending=(async()=>{try{const result=await rtSvc[method](b,rt.taskId,op(1));await b.commit();return result}catch(e){await b.rollback();throw e}})()
          await Promise.race([waits,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('owned second transaction did not queue at source/task lock')),5000)})])
          await rtSvc[method](a,rt.taskId,op(0));await a.commit();await pending
        }finally{clearTimeout(timeout);if(originalQuery)b.query=originalQuery;await a.rollback();await b.rollback();a.release();b.release()}
      }
      async function completeReturn(rt,kit,{reject=false,concurrentQA=false}={}){
        const qa=rt.sources.map(i=>({productId:i.productId,passedQty:reject?0:i.remainingQty,rejectedQty:reject?i.remainingQty:0}))
        if(concurrentQA)await serialWithOldSnapshot(rt,'check',qa,kit)
        else for(const args of qa)await http(`/return-tasks/${rt.taskId}/check`,args,{pda:true})
        const [qaStatus]=await q('SELECT status FROM return_tasks WHERE id=?',[rt.taskId]);console.log('[gate QA]',rt.taskId,Number(qaStatus.status));assert.equal(Number(qaStatus.status),reject?5:4,'last QA uses complete current RTI facts after waiting')
        if(!reject){
          const containers=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4 ORDER BY product_id",[rt.taskId])
          assert.equal(containers.length,2)
          await serialWithOldSnapshot(rt,'putaway',containers.map(c=>({containerId:Number(c.id),locationId:fixture.locationId})),kit)
        }
        const [task]=await q('SELECT status FROM return_tasks WHERE id=?',[rt.taskId]),[sr]=await q('SELECT status,total_amount FROM sale_returns WHERE id=?',[rt.srId]);const items=await q('SELECT received_qty,checked_qty,rejected_qty,putaway_qty FROM return_task_items WHERE task_id=? ORDER BY id',[rt.taskId])
        console.log('[gate actual]',JSON.stringify({taskId:rt.taskId,taskStatus:Number(task.status),returnStatus:Number(sr.status),items}))
        assert.equal(Number(task.status),5);assert.equal(Number(sr.status),3)
        for(const i of items){assert.equal(Number(i.checked_qty),Number(i.received_qty));assert.equal(Number(i.putaway_qty),Number(i.checked_qty)-Number(i.rejected_qty))}
        if(kit){const [proof]=await q('SELECT COUNT(*) count,SUM(refund_amount) gross FROM sale_commercial_refund_receipts WHERE return_item_id IN (SELECT id FROM sale_return_items WHERE return_id=?)',[rt.srId]);assert.equal(Number(proof.count),2);assert.equal(Number(proof.gross),reject?0:100)}
      }
      const rt=await makeReturn(sale)
      await completeReturn(rt,true,{concurrentQA:process.env.KIT_GATE_PHASE==='qa'})
      const [kitAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[sale.id]);assert.equal(Number(kitAR.total_amount),0)
      const ordinaryBody={customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:fixture.products.slice(0,2).map((productId,n)=>({productId,productCode:ref+'-'+n,productName:ref,unit:'个',quantity:n?4:1,unitPrice:n?5:80,priceSource:'manual'}))}
      const ordinary=await http('/sale',ordinaryBody,{expect:201});fixture.sales.push(ordinary.id);const od=await http(`/sale/${ordinary.id}`,undefined,{method:'GET'});await http(`/sale/${ordinary.id}/reserve`,{items:od.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,warehouseName:ref,qty:i.quantity}))});await http(`/sale/${ordinary.id}/ship`,{items:od.items.map(i=>({id:i.id,qty:i.quantity}))});const [ow]=await q('SELECT id FROM warehouse_tasks WHERE sale_order_id=?',[ordinary.id]);await actualShip(Number(ow.id))
      const ordinaryRT=await makeReturn(ordinary,true);await completeReturn(ordinaryRT,false,{concurrentQA:true});const [ordinaryAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[ordinary.id]);assert.equal(Number(ordinaryAR.total_amount),0)
      const rejectedSale=await svc.create({...body,commercialGroups:[body.commercialGroups[0]],requestKey:randomUUID()});fixture.sales.push(rejectedSale.id);const rd=await http(`/sale/${rejectedSale.id}`,undefined,{method:'GET'});await svc.reserveStock(rejectedSale.id,operator(),rd.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()});const rw=await svc.ship(rejectedSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:rd.commercialGroups[0].id,qty:1}],requestKey:randomUUID()});await actualShip(rw.tasks[0].taskId)
      const rejectedRT=await makeReturn(rejectedSale);await completeReturn(rejectedRT,true,{reject:true,concurrentQA:true});const [rejectedAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[rejectedSale.id]);assert.equal(Number(rejectedAR.total_amount),100)
      console.log('[PASS] old RR snapshot before source/task wait: multi-component kit and ordinary QA/putaway close actual RT5/SR3; kit receipts100/AR0/voucher100, all-reject two-component kit completes zero/AR100; single attempt no state edits')
      return
    }
    await svc.cancel(sale.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:1})
    const closed=await http(`/sale/${sale.id}`,undefined,{method:'GET'})
    assert.equal(closed.totalAmount,100);assert.equal(closed.commercialRevision,2)
    assert.deepEqual(closed.physicalItems.map(i=>i.id),items.map(i=>i.id),'closing keeps stable physical IDs')
    assert.deepEqual(closed.commercialGroups.map(g=>g.originalAmount),[100,200,30],'original budgets never overwritten')
    console.log('[PASS] closing remainder projects only actual A100 and retains original 330 snapshots/physical IDs')
    const source=await sourceRead(sale.orderNo)
    assert.equal(source.items.length,2,'only real A shipment is returnable')
    const hinge=source.items.find(i=>i.productId===fixture.products[0]);assert.equal(hinge.sourceBudgetAmount,80)
    const ret=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:sale.id,saleOrderNo:sale.orderNo,commercialModel:'kit-v1',expectedRevision:2,items:[{...hinge,quantity:1}],operator:operator(),requestKey:randomUUID()})
    fixture.returnId=ret.id;await http(`/returns/sale/${ret.id}/confirm`,{})
    const returnDetail=await http(`/returns/sale/${ret.id}`,undefined,{method:'GET'})
    const rt=returnDetail.task.id
    await http(`/return-tasks/${rt}/receive`,{productId:hinge.productId,packages:[{qty:1}]},{pda:true})
    await http(`/return-tasks/${rt}/check`,{productId:hinge.productId,passedQty:1,rejectedQty:0},{pda:true})
    const [returned]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[rt])
    await http(`/return-tasks/${rt}/putaway`,{containerId:Number(returned.id),locationId:fixture.locationId},{pda:true})
    const [arAfter]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[sale.id]);assert.equal(Number(arAfter.total_amount),20,'qualified source hinge refunds80, never physical average120')
    const [sr]=await q('SELECT total_amount,status FROM sale_returns WHERE id=?',[ret.id]);assert.equal(Number(sr.total_amount),80);assert.equal(Number(sr.status),3)
    console.log('[PASS] real source hinge A return receive/QA/putaway freezes80, AR20, no unshipped B source')

    const centKit=await http('/kits',{code:ref+'-cent',name:ref+'-cent',referenceUnitPrice:0.01,components:[{productId:fixture.products[0],baseQty:3}]},{expect:201})
    const centSale=await svc.create({customerId:fixture.customerId,warehouseId:fixture.warehouseId,commercialModel:'kit-v1',commercialGroups:[{kind:'kit',lineKey:'C',kitVersionId:centKit.currentVersionId,warehouseId:fixture.warehouseId,quantity:1,priceSource:'kit_default'}],operator:operator(),requestKey:randomUUID()});fixture.sales.push(centSale.id)
    await supply([[fixture.products[0],3]])
    const centDetail=await http(`/sale/${centSale.id}`,undefined,{method:'GET'})
    await svc.reserveStock(centSale.id,operator(),centDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const centDispatch=await svc.ship(centSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:centDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})
    await actualShip(centDispatch.tasks[0].taskId)
    const [centAR]=await q('SELECT id FROM payment_records WHERE type=2 AND order_id=?',[centSale.id])
    fixture.account=await http('/finance/accounts',{name:ref,type:2,openingBalance:0},{expect:201})
    const today=require('../backend/src/utils/backendTime').beijingTodayYmd()
    // 此客户使用月结默认值，两条一分退货链都要经真实对账、确认和核销。
    async function collectMonthlyCent(recordId) {
      const party = { type: 2, partyName: ref, partyId: fixture.customerId }
      const statement = await http('/payments/statements', { ...party, recordIds: [recordId] }, { expect: 201 })
      await http(`/payments/statements/${statement.id}/confirm`, {})
      const paid = await http('/payments/receipts', { ...party, amount: 0.01, paymentDate: today,
        accountId: fixture.account.id, allocations: [{ statementId: statement.id, amount: 0.01 }] }, { expect: 201 })
      const [entry] = await q('SELECT record_id,statement_id,amount FROM payment_entries WHERE receipt_id=?', [paid.id])
      assert.deepEqual([Number(entry.record_id), Number(entry.statement_id), Number(entry.amount)], [recordId, statement.id, 0.01])
    }
    await collectMonthlyCent(Number(centAR.id))
    let paidCent=true
    const centSource=(await sourceRead(centSale.orderNo)).items[0]
    async function prepareCentReturn(){
      const sr=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:centSale.id,saleOrderNo:centSale.orderNo,commercialModel:'kit-v1',expectedRevision:1,items:[{...centSource,quantity:1}],operator:operator(),requestKey:randomUUID()})
      const [draft]=await q('SELECT total_amount FROM sale_returns WHERE id=?',[sr.id]);assert.equal(Number(draft.total_amount),0.01,'draft ceiling never silently skips one-cent confirmation headroom')
      if(paidCent){
        const refund=await http('/refunds',{saleOrderId:centSale.id,amount:0.01,accountId:fixture.account.id,refundDate:today,remark:ref})
        await q('UPDATE sys_users SET allow_self_approve=1 WHERE id=?',[fixture.userId])
        try{
          await http(`/refunds/${refund.id}/submit`,{});await http(`/refunds/${refund.id}/execute`,{})
        }finally{await q('UPDATE sys_users SET allow_self_approve=0 WHERE id=?',[fixture.userId])}
        paidCent=false
      }
      await http(`/returns/sale/${sr.id}/confirm`,{})
      const rt=(await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})).task.id
      await http(`/return-tasks/${rt}/receive`,{productId:centSource.productId,packages:[{qty:1}]},{pda:true})
      await http(`/return-tasks/${rt}/check`,{productId:centSource.productId,passedQty:1,rejectedQty:0},{pda:true})
      const [container]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[rt])
      return {srId:sr.id,taskId:rt,containerId:Number(container.id),key:randomUUID()}
    }
    const partials=[await prepareCentReturn(),await prepareCentReturn(),await prepareCentReturn()]
    const rtSvc=require('../backend/src/modules/return-tasks/return-tasks.service')
    const blocker=await pool.getConnection(),workers=await Promise.all([pool.getConnection(),pool.getConnection()])
    let queued=0,releaseQueue;const bothQueued=new Promise(r=>{releaseQueue=r})
    try{
      await blocker.beginTransaction();await blocker.query('SELECT id FROM sale_dispatch_component_money WHERE id=? FOR UPDATE',[centSource.dispatchComponentId])
      const executions=workers.map(async(conn,n)=>{
        await conn.beginTransaction();await conn.query('SELECT COUNT(*) FROM sale_commercial_refund_receipts') // establish RR before waiting
        const query=conn.query.bind(conn)
        conn.query=(sql,...args)=>{if(sql.includes('sale_dispatch_component_money')&&sql.includes('FOR UPDATE')){if(++queued===2)releaseQueue()}return query(sql,...args)}
        const p=partials[n]
        try{await rtSvc.putaway(conn,p.taskId,{containerId:p.containerId,locationId:fixture.locationId,requestKey:p.key,userId:fixture.userId,pdaWarehouseId:fixture.warehouseId});await conn.commit()}catch(e){await conn.rollback();throw e}finally{conn.query=query}
      })
      await bothQueued;await blocker.commit();await Promise.all(executions)
    }finally{await blocker.rollback();blocker.release();for(const conn of workers)conn.release()}
    const [refunds]=await q('SELECT SUM(refund_amount) AS amount,SUM(qualified_qty) AS qty FROM sale_commercial_refund_receipts WHERE dispatch_component_id=?',[centSource.dispatchComponentId])
    assert.equal(Number(refunds.amount),0.01);assert.equal(Number(refunds.qty),2,'both current-read completions retain their exact actual facts')
    const last=partials[2],fault=await pool.getConnection(),query=fault.query.bind(fault)
    try{
      await fault.beginTransaction();fault.query=(sql,...args)=>{if(sql.startsWith('UPDATE operation_requests'))throw new Error('owned injected receipt persistence failure');return query(sql,...args)}
      await assert.rejects(rtSvc.putaway(fault,last.taskId,{containerId:last.containerId,locationId:fixture.locationId,requestKey:last.key,userId:fixture.userId,pdaWarehouseId:fixture.warehouseId}),/owned injected receipt/)
      await fault.rollback()
    }finally{fault.query=query;fault.release()}
    const [unchanged]=await q('SELECT status FROM inventory_containers WHERE id=?',[last.containerId]);assert.equal(Number(unchanged.status),4,'receipt failure rolls back physical stock movement')
    await http(`/return-tasks/${last.taskId}/putaway`,{containerId:last.containerId,locationId:fixture.locationId},{pda:true,key:last.key})
    const [finalRefund]=await q('SELECT SUM(refund_amount) AS amount,SUM(qualified_qty) AS qty FROM sale_commercial_refund_receipts WHERE dispatch_component_id=?',[centSource.dispatchComponentId])
    assert.equal(Number(finalRefund.amount),0.01);assert.equal(Number(finalRefund.qty),3)
    console.log('[PASS] cent/3pcs concurrent actual putaway with pre-wait RR snapshots consumes exact one cent; receipt fault rolls back stock/QA/money and original-key retry completes')

    const cancelSale=await svc.create({...body,commercialGroups:[body.commercialGroups[0]],operator:operator(),requestKey:randomUUID()});fixture.sales.push(cancelSale.id)
    await supply([[fixture.products[0],1],[fixture.products[1],4]])
    const cancelDetail=await http(`/sale/${cancelSale.id}`,undefined,{method:'GET'})
    await svc.reserveStock(cancelSale.id,operator(),cancelDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const cancelDispatch=await svc.ship(cancelSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:cancelDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})
    const cancelTask=await http(`/warehouse-tasks/${cancelDispatch.tasks[0].taskId}`,undefined,{method:'GET'})
    const hingeItem=cancelTask.items.find(i=>i.productId===fixture.products[0])
    const [toReturn]=await q('SELECT id,barcode FROM inventory_containers WHERE product_id=? AND warehouse_id=? AND status=1 AND locked_by_task_id IS NULL AND remaining_qty=1 ORDER BY id',[fixture.products[0],fixture.warehouseId])
    await http('/scan-logs',{taskId:cancelTask.id,itemId:hingeItem.id,containerId:Number(toReturn.id),barcode:toReturn.barcode,productId:hingeItem.productId,qty:1,scanMode:'整件'},{pda:true,expect:201})
    const cancelKey=randomUUID()
    await svc.cancel(cancelSale.id,operator(),null,cancelKey,{commercialModel:'kit-v1',expectedRevision:1})
    const cancelled=await http(`/sale/${cancelSale.id}`,undefined,{method:'GET'})
    assert.equal(cancelled.totalAmount,100,'unshipped cancellation retains commercial ordering history')
    assert.equal(cancelled.commercialGroups[0].quantity,1)
    assert.equal(cancelled.physicalItems.find(i=>i.productId===fixture.products[0]).reservedQty,1,'actually held hinge stays reserved until normal PDA return')
    assert.equal(cancelled.physicalItems.find(i=>i.productId===fixture.products[1]).reservedQty,0,'unpicked screw reservation releases')
    await assert.rejects(svc.deleteOrder(cancelSale.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:1}),e=>e.code==='SALE_COMMERCIAL_PHYSICAL_RETURN_PENDING')
    const returnKey=randomUUID(),returnPayload={taskId:cancelTask.id,containerId:Number(toReturn.id),barcode:toReturn.barcode,locationId:fixture.locationId}
    const cancelReturned=await http('/scan-logs/cancel-return',returnPayload,{pda:true,expect:201,key:returnKey})
    assert.deepEqual(await http('/scan-logs/cancel-return',returnPayload,{pda:true,expect:201,key:returnKey}),cancelReturned,'same PDA return key never double releases')
    const [left]=await q("SELECT COALESCE(SUM(qty),0) AS qty FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1",[cancelSale.id]);assert.equal(Number(left.qty),0)
    await svc.cancel(cancelSale.id,operator(),null,cancelKey,{commercialModel:'kit-v1',expectedRevision:1})
    const deleteKey=randomUUID();await svc.deleteOrder(cancelSale.id,operator(),null,deleteKey,{commercialModel:'kit-v1',expectedRevision:1});await svc.deleteOrder(cancelSale.id,operator(),null,deleteKey,{commercialModel:'kit-v1',expectedRevision:1})
    console.log('[PASS] unshipped kit cancel preserves original target100, keeps picked reservation until actual PDA return, blocks delete pending return, original keys replay without double release/delete')

    const amendSale=await svc.create({...body,commercialGroups:[body.commercialGroups[0]],operator:operator(),requestKey:randomUUID()});fixture.sales.push(amendSale.id)
    await supply([[fixture.products[0],2],[fixture.products[1],8]])
    const amendDetail=await http(`/sale/${amendSale.id}`,undefined,{method:'GET'})
    await svc.reserveStock(amendSale.id,operator(),amendDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const amendTask=(await svc.ship(amendSale.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:amendDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId
    const increase=await svc.requestAdjustment(amendSale.id,{commercialModel:'kit-v1',expectedRevision:1,commercialGroups:[{...body.commercialGroups[0],quantity:2}],operator:operator(),requestKey:randomUUID()})
    assert.equal(increase.pending,false)
    const increased=await http(`/sale/${amendSale.id}`,undefined,{method:'GET'})
    assert.equal(increased.totalAmount,200);assert.deepEqual(increased.physicalItems.map(i=>i.id),amendDetail.physicalItems.map(i=>i.id))
    const reduceKey=randomUUID(),reduceBody={commercialModel:'kit-v1',expectedRevision:2,commercialGroups:[body.commercialGroups[0]],operator:operator(),requestKey:reduceKey}
    const reduced=await svc.requestAdjustment(amendSale.id,reduceBody);assert.equal(reduced.pending,false)
    assert.deepEqual(await svc.requestAdjustment(amendSale.id,reduceBody),reduced,'old expectedRevision replay returns original adjustment')
    const amended=await http(`/sale/${amendSale.id}`,undefined,{method:'GET'})
    assert.equal(amended.totalAmount,100);assert.equal(amended.commercialRevision,3)
    assert.equal(amended.commercialGroups[0].originalAmount,200,'reduction keeps increased original snapshot frozen')
    await assert.rejects(svc.requestAdjustment(amendSale.id,{...reduceBody,requestKey:randomUUID()}),e=>e.code==='SALE_COMMERCIAL_REVISION_CONFLICT')
    const actualAmendTask=await http(`/warehouse-tasks/${amendTask}`,undefined,{method:'GET'})
    assert.deepEqual(actualAmendTask.items.map(i=>i.requiredQty),[1,4])
    await svc.cancel(amendSale.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:3})
    console.log('[PASS] single zero-shipped task kit increase/reduction preserves physical IDs, updates actual task vector and commercial mapping, keeps immutable increased200 budget, replays old revision and rejects new stale key')

    for(const first of ['return','ship']){
      const crossed=await svc.create({...body,discountAmount:30,commercialGroups:body.commercialGroups.slice(0,2),operator:operator(),requestKey:randomUUID()});fixture.sales.push(crossed.id)
      await supply([[fixture.products[0],2],[fixture.products[1],8]])
      const initial=await http(`/sale/${crossed.id}`,undefined,{method:'GET'})
      await svc.reserveStock(crossed.id,operator(),initial.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
      const taskA=(await svc.ship(crossed.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:initial.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId
      const taskB=(await svc.ship(crossed.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:initial.commercialGroups[1].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId
      await actualShip(taskA)
      const original=(await sourceRead(crossed.orderNo)).items.find(i=>i.productId===fixture.products[0])
      const sr=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:crossed.id,saleOrderNo:crossed.orderNo,commercialModel:'kit-v1',expectedRevision:1,items:[{...original,quantity:1}],operator:operator(),requestKey:randomUUID()})
      await http(`/returns/sale/${sr.id}/confirm`,{})
      const rt=(await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})).task.id
      await http(`/return-tasks/${rt}/receive`,{productId:original.productId,packages:[{qty:1}]},{pda:true})
      await http(`/return-tasks/${rt}/check`,{productId:original.productId,passedQty:1,rejectedQty:0},{pda:true})
      const [c]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[rt])
      let concurrentStatement
      const crossedPutawayKey = randomUUID()
      await actualShip(taskB,{beforeShip:async(send)=>{
        if (first === 'ship') {
          // 先让财务在第二批出库读取对账归属后独立建单。核对整笔出库是否回滚，随后沿原键继续。
          const { interleave } = require('./helpers/interleaved-read')
          const [ar] = await q('SELECT id, total_amount FROM payment_records WHERE type=2 AND order_id=?', [crossed.id])
          const shipmentFacts = async () => ({
            task: await q('SELECT status, shipped_at FROM warehouse_tasks WHERE id=?', [taskB]),
            items: await q('SELECT id, shipped_qty FROM sale_order_items WHERE order_id=? ORDER BY id', [crossed.id]),
            locks: await q("SELECT id, qty, status FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? ORDER BY id", [crossed.id]),
            stock: await q('SELECT product_id, quantity FROM inventory_stock WHERE warehouse_id=? AND product_id IN (?) ORDER BY product_id', [fixture.warehouseId, fixture.products]),
            containers: await q('SELECT id, status, remaining_qty, locked_by_task_id FROM inventory_containers WHERE warehouse_id=? AND product_id IN (?) ORDER BY id', [fixture.warehouseId, fixture.products]),
            ar: await q('SELECT total_amount, paid_amount, balance FROM payment_records WHERE id=?', [ar.id]),
          })
          const before = await shipmentFacts()
          // 已发首批 90 元，故意把应收与余额一起改错一分，模拟仅对账款自身核对会漏掉的错误。
          const settlement = async () => ({
            shipment: await shipmentFacts(),
            receipt: await q('SELECT id,financial_amount FROM sale_commercial_refund_receipts WHERE order_id=?', [crossed.id]),
            status: await q('SELECT status FROM sale_returns WHERE id=?', [sr.id]),
            returned: await q('SELECT status,remaining_qty,location_id FROM inventory_containers WHERE id=?', [c.id]),
            success: await q('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [crossedPutawayKey]),
          })
          await q('UPDATE payment_records SET total_amount=90.01,balance=90.01 WHERE id=?', [ar.id])
          try {
            const initialReturn = await settlement()
            const conflict = await http('/return-tasks/' + rt + '/putaway',
              { containerId: Number(c.id), locationId: fixture.locationId }, { pda: true, key: crossedPutawayKey })
              .then(() => null, error => error)
            const after = await settlement()
            console.log('套单实际退货核对历史净应收', conflict?.status || 200, '退货后应收', +after.shipment.ar[0].total_amount)
            assert.equal(conflict?.status, 409, conflict?.message)
            assert.equal(conflict.code, 'SALE_COMMERCIAL_SOURCE_INVALID')
            assert.deepEqual(after, initialReturn)
          } finally {
            await q('UPDATE payment_records SET total_amount=90,balance=90 WHERE id=?', [ar.id])
          }
          // 本批没有财务折让。首批真实净额 90，不能把有差额的应收当成可直接覆盖的缓存。
          assert.equal(Number(ar.total_amount), 90)
          for (const fault of ['原净额', '余额', '负实收', '缺应收']) {
            if (fault === '原净额') await q('UPDATE payment_records SET total_amount=90.01,balance=90.01 WHERE id=?', [ar.id])
            if (fault === '余额') await q('UPDATE payment_records SET balance=89.99 WHERE id=?', [ar.id])
            if (fault === '负实收') await q('UPDATE payment_records SET paid_amount=-0.01,balance=90.01 WHERE id=?', [ar.id])
            if (fault === '缺应收') await q('UPDATE payment_records SET order_id=NULL WHERE id=?', [ar.id])
            try {
              const prior = await shipmentFacts()
              const conflict = await send().then(() => null, error => error)
              const afterFault = await shipmentFacts()
              console.log('套单第二批出库前核账', fault, conflict?.status || 200, '应收', Number(afterFault.ar[0].total_amount))
              assert.equal(conflict?.status, 409, conflict?.message)
              assert.equal(conflict.code, 'SALE_COMMERCIAL_SOURCE_INVALID')
              assert.deepEqual(afterFault, prior)
              assert.equal((await q('SELECT id FROM payment_records WHERE type=2 AND order_id=?', [crossed.id])).length,
                fault === '缺应收' ? 0 : 1)
            } finally {
              await q('UPDATE payment_records SET order_id=?,total_amount=90,paid_amount=0,balance=90 WHERE id=?', [crossed.id, ar.id])
            }
          }
          assert.deepEqual(await shipmentFacts(), before)
          const collision = await interleave(
            /SELECT DISTINCT rsi\.statement_id\s+FROM reconciliation_statement_items rsi/i,
            () => send().then(() => null, error => error),
            async () => {
              concurrentStatement = await http('/payments/statements', {
                type: 2, partyName: ref, partyId: fixture.customerId, recordIds: [ar.id],
              }, { expect: 201 })
            },
          )
          const [projection] = await q(
            'SELECT p.total_amount AS actual, s.total_amount AS projected FROM payment_records p JOIN reconciliation_statements s ON s.id=? WHERE p.id=?',
            [concurrentStatement.id, ar.id],
          )
          assert.equal(Number(projection.projected), Number(projection.actual), '第二批出库与并发月结必须保持一致')
          assert.equal(collision?.code, 'PAYMENT_STATEMENT_CHANGED', collision?.message)
          assert.equal(collision.status, 409)
          assert.deepEqual(await shipmentFacts(), before, '月结冲突整笔回滚，保留已拣的容器和预占')
        }
        const blocking=await pool.getConnection(),refund=await pool.getConnection()
        async function waitStockWaiters(count){const end=Date.now()+5000;while(Date.now()<end){const [r]=await q('SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS count FROM information_schema.innodb_trx b JOIN performance_schema.data_lock_waits w ON w.BLOCKING_ENGINE_TRANSACTION_ID=b.trx_id OR w.BLOCKING_ENGINE_TRANSACTION_ID IN (SELECT w0.REQUESTING_ENGINE_TRANSACTION_ID FROM performance_schema.data_lock_waits w0 WHERE w0.BLOCKING_ENGINE_TRANSACTION_ID=b.trx_id) WHERE b.trx_mysql_thread_id=?',[blocking.threadId]);if(Number(r.count)>=count)return;await new Promise(r=>setTimeout(r,20))}throw new Error('owned interleaving stock wait barrier timed out')}
        const completeRefund=async()=>{try{await refund.beginTransaction();await refund.query('SELECT COUNT(*) FROM sale_commercial_refund_receipts');await rtSvc.putaway(refund,rt,{containerId:Number(c.id),locationId:fixture.locationId,requestKey:crossedPutawayKey,userId:fixture.userId,pdaWarehouseId:fixture.warehouseId});await refund.commit()}catch(e){await refund.rollback();throw e}}
        let shipPromise,returnPromise
        try{await blocking.beginTransaction();await require('../backend/src/engine/containerEngine').lockStockDimension(blocking,fixture.products[0],fixture.warehouseId)
          if(first==='return'){returnPromise=completeRefund();await waitStockWaiters(1);shipPromise=send()}else{shipPromise=send();await waitStockWaiters(1);returnPromise=completeRefund()}
          await waitStockWaiters(2);await blocking.commit();const [shipped]=await Promise.all([shipPromise,returnPromise]);return shipped
        }finally{await blocking.rollback();await Promise.allSettled([shipPromise,returnPromise].filter(Boolean));blocking.release();refund.release()}
      }})
      const putReceipts = await q('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [crossedPutawayKey])
      assert.equal(putReceipts.length, 1, '失败后仍可按原键上架且只成功一次')
      if (concurrentStatement) {
        const [projection] = await q('SELECT total_amount, balance FROM reconciliation_statements WHERE id=?', [concurrentStatement.id])
        assert.deepEqual([projection.total_amount, projection.balance].map(Number), [198, 198], '原键出库及退货完成后，月结单跟随应收净额')
      }
      const [finalAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[crossed.id]);assert.equal(Number(finalAR.total_amount),198,'later shipment net270 preserves frozen A hinge gross80/financial72 refund')
      const [refundEvidence]=await q('SELECT SUM(refund_amount) gross,SUM(financial_amount) financial FROM sale_commercial_refund_receipts WHERE order_id=?',[crossed.id]);assert.equal(Number(refundEvidence.gross),80);assert.equal(Number(refundEvidence.financial),72)
      if (first === 'ship') {
        const { checks } = require('../backend/scripts/audit-business-consistency.cjs')
        const auditSql = checks.find(item => item.id === 'sale_receivable_projection').sql
        const finding = async () => (await q(auditSql)).find(row => Number(row.id) === Number(crossed.id))
        const verified = await finding()
        const sources = await q('SELECT id, financial_amount FROM sale_commercial_refund_receipts WHERE order_id=? AND financial_amount>0', [crossed.id])
        assert.ok(sources.length > 0)
        const source = sources[0]
        await q('UPDATE sale_commercial_refund_receipts SET financial_amount=financial_amount-0.01 WHERE id=?', [source.id])
        try {
          const broken = await finding()
          assert.equal(broken?.review_reason, 'return_basis')
          assert.equal(broken.expected_amount, null)
          assert.equal(broken.projection_mismatch, null)
        } finally {
          await q('UPDATE sale_commercial_refund_receipts SET financial_amount=? WHERE id=?', [source.financial_amount, source.id])
        }
        await q('UPDATE payment_records SET total_amount=198.01,balance=198.01 WHERE type=2 AND order_id=?', [crossed.id])
        try {
          const changed = await finding()
          console.log('套单出库并退货后只读核账', { healthy: verified?.expected_amount, drift: changed?.expected_amount,
            discrepancy: changed?.projection_mismatch })
          // 原数量乘单价的历史疑点必须保留，但不能将旧估算当作可直接回写的金额。
          assert.ok(verified)
          assert.equal(+verified.legacy_estimate, 190)
          assert.equal(+verified.projection_mismatch, 0)
          assert.equal(verified.review_reason, 'legacy_estimate_only')
          assert.equal(+verified.expected_amount, 198)
          assert.ok(changed)
          assert.equal(+changed.projection_mismatch, 1)
          assert.equal(+changed.expected_amount, 198)
          assert.equal(+changed.recorded_amount, 198.01)
          assert.equal(changed.review_reason, null)
        } finally {
          await q('UPDATE payment_records SET total_amount=198,balance=198 WHERE type=2 AND order_id=?', [crossed.id])
        }
      }
      const completed=await http(`/sale/${crossed.id}`,undefined,{method:'GET'});assert.equal(completed.totalAmount,300)
      const splitSources=(await sourceRead(crossed.orderNo)).items.filter(i=>i.productId===fixture.products[1])
      const sourceReturnBody={customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:crossed.id,saleOrderNo:crossed.orderNo,commercialModel:'kit-v1',expectedRevision:1,operator:operator()}
      await assert.rejects(sourceCreate({...sourceReturnBody,items:splitSources.map(i=>({...i,quantity:1})),requestKey:randomUUID()}),e=>e.code==='SALE_RETURN_SAME_SKU_SOURCE_SPLIT_REQUIRED')
      for(const [index,i] of splitSources.entries()){
        const split=await sourceCreate({...sourceReturnBody,items:[{...i,quantity:1}],requestKey:randomUUID()});await http(`/returns/sale/${split.id}/confirm`,{})
        const task=(await http(`/returns/sale/${split.id}`,undefined,{method:'GET'})).task.id;await http(`/return-tasks/${task}/receive`,{productId:i.productId,packages:[{qty:1}]},{pda:true});await http(`/return-tasks/${task}/check`,{productId:i.productId,passedQty:index?0:1,rejectedQty:index?1:0},{pda:true})
        if(!index){const [c]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[task]);await http(`/return-tasks/${task}/putaway`,{containerId:Number(c.id),locationId:fixture.locationId},{pda:true})}
        const executed=await http(`/returns/sale/${split.id}`,undefined,{method:'GET'});assert.equal(executed.status,3);assert.equal(executed.totalAmount,index?0:4.5)
      }
      const [afterSplit]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[crossed.id]);assert.equal(Number(afterSplit.total_amount),193.5)
    }
    console.log('[PASS] real B shipment HTTP and real A-source refund service execution wait on owned stock barrier in both orders; no lock cycle/lost refund, discounted later AR198, gross80/net72 voucher; sameSKU two sources split and B allreject completes0 (AR193.5 after A screw)')

    for(const closeTail of [false,true]){
    const discounted=await svc.create({...body,discountAmount:closeTail?.01:10,commercialGroups:closeTail?body.commercialGroups.slice(0,2):[body.commercialGroups[0]],operator:operator(),requestKey:randomUUID()});fixture.sales.push(discounted.id)
    await supply([[fixture.products[0],1],[fixture.products[1],4]])
    const discountedDetail=await http(`/sale/${discounted.id}`,undefined,{method:'GET'})
    await svc.reserveStock(discounted.id,operator(),discountedDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const discountedTask=(await svc.ship(discounted.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:discountedDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId
    await actualShip(discountedTask)
    if(closeTail)await svc.cancel(discounted.id,operator(),null,randomUUID(),{commercialModel:'kit-v1',expectedRevision:1})
    const discountedSources=await sourceRead(discounted.orderNo)
    const discountedSR=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:discounted.id,saleOrderNo:discounted.orderNo,commercialModel:'kit-v1',expectedRevision:closeTail?2:1,items:discountedSources.items.map(i=>({...i,quantity:i.remainingQty})),operator:operator(),requestKey:randomUUID()})
    if(closeTail){
      const [tailAR]=await q('SELECT id FROM payment_records WHERE type=2 AND order_id=?',[discounted.id])
      await collectMonthlyCent(Number(tailAR.id))
      const tailRefund=await http('/refunds',{saleOrderId:discounted.id,amount:.01,accountId:fixture.account.id,refundDate:today,remark:ref})
      await q('UPDATE sys_users SET allow_self_approve=1 WHERE id=?',[fixture.userId])
      try{
        await http(`/refunds/${tailRefund.id}/submit`,{});await http(`/refunds/${tailRefund.id}/execute`,{})
      }finally{await q('UPDATE sys_users SET allow_self_approve=0 WHERE id=?',[fixture.userId])}
    }
    await http(`/returns/sale/${discountedSR.id}/confirm`,{})
    const discountedRT=(await http(`/returns/sale/${discountedSR.id}`,undefined,{method:'GET'})).task.id
    for(const i of discountedSources.items)await http(`/return-tasks/${discountedRT}/receive`,{productId:i.productId,packages:[{qty:i.remainingQty}]},{pda:true})
    for(const i of discountedSources.items)await http(`/return-tasks/${discountedRT}/check`,{productId:i.productId,passedQty:i.remainingQty,rejectedQty:0},{pda:true})
    const discountedContainers=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[discountedRT])
    for(const c of discountedContainers)await http(`/return-tasks/${discountedRT}/putaway`,{containerId:Number(c.id),locationId:fixture.locationId},{pda:true})
    const [discountedAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[discounted.id]);assert.equal(Number(discountedAR.total_amount),0)
    const [discountProof]=await q('SELECT SUM(refund_amount) gross,SUM(financial_amount) financial FROM sale_commercial_refund_receipts WHERE order_id=?',[discounted.id]);assert.equal(Number(discountProof.gross),100);assert.equal(Number(discountProof.financial),closeTail?100:90)
    const [basis]=await q('SELECT order_gross_basis,discount_basis,basis_origin FROM sale_dispatch_groups WHERE order_id=? AND confirmed_at IS NOT NULL',[discounted.id]);assert.equal(Number(basis.order_gross_basis),closeTail?300:100);assert.equal(Number(basis.discount_basis),closeTail?.01:10);assert.equal(basis.basis_origin,'real_confirmation')
    console.log(closeTail?'[PASS] original300/discount.01 -> A100 close cash AR100; real paid.01 blocks confirm, real refund unlocks full source cash100 -> AR0':'[PASS] discounted100 less10 full qualified return retains gross100 evidence and reduces real AR90 to0')

    }
    const tinyKit=await http('/kits',{code:ref+'-tiny-net',name:ref+'-tiny-net',referenceUnitPrice:.02,components:[{productId:fixture.products[0],baseQty:2}]},{expect:201})
    const tiny=await svc.create({...body,discountAmount:.01,commercialGroups:[{kind:'kit',lineKey:'TINY',kitVersionId:tinyKit.currentVersionId,quantity:1,warehouseId:fixture.warehouseId,priceSource:'kit_default'}],operator:operator(),requestKey:randomUUID()});fixture.sales.push(tiny.id)
    await supply([[fixture.products[0],2]])
    const tinyDetail=await http(`/sale/${tiny.id}`,undefined,{method:'GET'});await svc.reserveStock(tiny.id,operator(),tinyDetail.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:i.quantity})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const tinyTask=(await svc.ship(tiny.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:tinyDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId;await actualShip(tinyTask)
    const tinySource=(await sourceRead(tiny.orderNo)).items[0],tinyReturns=[]
    for(let part=0;part<2;part++){
      const sr=await sourceCreate({customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:tiny.id,saleOrderNo:tiny.orderNo,commercialModel:'kit-v1',expectedRevision:1,items:[{...tinySource,quantity:1}],operator:operator(),requestKey:randomUUID()});tinyReturns.push(sr.id);await http(`/returns/sale/${sr.id}/confirm`,{})
      const task=(await http(`/returns/sale/${sr.id}`,undefined,{method:'GET'})).task.id;await http(`/return-tasks/${task}/receive`,{productId:tinySource.productId,packages:[{qty:1}]},{pda:true});await http(`/return-tasks/${task}/check`,{productId:tinySource.productId,passedQty:1,rejectedQty:0},{pda:true});const [c]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[task]);await http(`/return-tasks/${task}/putaway`,{containerId:Number(c.id),locationId:fixture.locationId},{pda:true})
      const [partCash]=await q('SELECT SUM(financial_amount) financial FROM sale_commercial_refund_receipts WHERE return_item_id IN (SELECT id FROM sale_return_items WHERE return_id=?)',[sr.id]);assert.equal(Number(partCash.financial),part?0:.01)
    }
    console.log('[PASS] real .02/discount.01 source2pcs partial returns cash.01 then0')

    const auxProduct=await insert("INSERT INTO product_items(code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,?,'个',80,10,0)",[ref+'-2',ref+'-包装组件']);fixture.products.push(auxProduct)
    await q("INSERT INTO product_units(product_id,unit_name,conversion_rate) VALUES (?,'箱',3)",[auxProduct])
    async function supplyAux(){
      const po=await http('/purchase',{supplierId:fixture.supplierId,supplierName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:[{productId:auxProduct,productCode:ref+'-2',productName:ref,unit:'个',entryUnit:'箱',quantity:1,unitPrice:30,priceSource:'manual'}]},{expect:201});fixture.purchases.push(po.id)
      const purchased=await http(`/purchase/${po.id}`,undefined,{method:'GET'});assert.equal(purchased.items[0].quantity,3);assert.equal(purchased.items[0].amount,30);assert.equal(purchased.items[0].unitPrice,10)
      await http(`/purchase/${po.id}/confirm`,{})
      const inbound=await http('/inbound-tasks',{poId:po.id},{expect:201});await http(`/inbound-tasks/${inbound.taskId}/submit`,{})
      const received=await http(`/inbound-tasks/${inbound.taskId}/receive`,{productId:auxProduct,packages:[{qty:1},{qty:1},{qty:1}]},{pda:true})
      for(const c of received.containers){fixture.containers.push(c.containerId);await http(`/inbound-tasks/${inbound.taskId}/putaway`,{containerId:c.containerId,locationId:fixture.locationId},{pda:true})}
    }
    await supplyAux()
    const componentKit=await http('/kits',{code:ref+'-pack-component',name:ref+'-pack-component',referenceUnitPrice:20,components:[{productId:auxProduct,baseQty:1}]},{expect:201})
    const fromPackage=await svc.create({customerId:fixture.customerId,warehouseId:fixture.warehouseId,commercialModel:'kit-v1',commercialGroups:[{kind:'kit',lineKey:'PK',kitVersionId:componentKit.currentVersionId,quantity:1,warehouseId:fixture.warehouseId,priceSource:'kit_default'}],operator:operator(),requestKey:randomUUID()});fixture.sales.push(fromPackage.id)
    const packDetail=await http(`/sale/${fromPackage.id}`,undefined,{method:'GET'})
    await svc.reserveStock(fromPackage.id,operator(),packDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:1})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const packTask=(await svc.ship(fromPackage.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:packDetail.commercialGroups[0].id,qty:1}],requestKey:randomUUID()})).tasks[0].taskId
    await actualShip(packTask)
    const [cost]=await q('SELECT wti.picked_qty,soi.cost_snapshot FROM warehouse_task_items wti JOIN warehouse_tasks wt ON wt.id=wti.task_id JOIN sale_order_items soi ON soi.order_id=wt.sale_order_id AND soi.product_id=wti.product_id AND soi.warehouse_id=wt.warehouse_id WHERE wti.task_id=?',[packTask]);assert.equal(Number(cost.picked_qty),1);assert.equal(Number(cost.cost_snapshot),10)
    const [remainingAux]=await q('SELECT quantity FROM inventory_stock WHERE product_id=? AND warehouse_id=?',[auxProduct,fixture.warehouseId]);assert.equal(Number(remainingAux.quantity),2)
    await supplyAux()
    await assert.rejects(svc.create({customerId:fixture.customerId,warehouseId:fixture.warehouseId,commercialModel:'kit-v1',commercialGroups:[{kind:'ordinary',lineKey:'BOX',productId:auxProduct,entryUnit:'箱',quantity:1,unitPrice:1,warehouseId:fixture.warehouseId,priceSource:'manual'}],operator:operator(),requestKey:randomUUID()}),e=>e.status===400&&e.code==='SALE_FIXED_UNIT_REQUIRED')
    const mixedBox=await svc.create({customerId:fixture.customerId,warehouseId:fixture.warehouseId,commercialModel:'kit-v1',commercialGroups:[{kind:'ordinary',lineKey:'BOX',productId:auxProduct,entryUnit:'个',quantity:3,unitPrice:.3333,warehouseId:fixture.warehouseId,priceSource:'manual'}],operator:operator(),requestKey:randomUUID()});fixture.sales.push(mixedBox.id)
    const mixedDetail=await http(`/sale/${mixedBox.id}`,undefined,{method:'GET'});assert.equal(mixedDetail.totalAmount,1);assert.equal(mixedDetail.commercialGroups[0].originalQty,3);assert.deepEqual(mixedDetail.commercialGroups[0].entry,{entryUnit:'个',entryQty:3,conversionRate:1,entryUnitPrice:.3333})
    await svc.reserveStock(mixedBox.id,operator(),mixedDetail.physicalItems.map(i=>({id:i.id,warehouseId:fixture.warehouseId,qty:3})),{commercialModel:'kit-v1',expectedRevision:1,requestKey:randomUUID()})
    const boxTask=(await svc.ship(mixedBox.id,operator(),{commercialModel:'kit-v1',expectedRevision:1,groups:[{groupId:mixedDetail.commercialGroups[0].id,qty:3}],requestKey:randomUUID()})).tasks[0].taskId
    await actualShip(boxTask)
    const [boxAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[mixedBox.id]);assert.equal(Number(boxAR.total_amount),1,'frozen cash gross1 does not revert to raw3*.3333=.9999')
    console.log('[PASS] actual purchase1 box=3 base pieces then kit consumes1/cost10/stock2 exactly once; mixed ordinary3 fixed pieces at.3333 freezes price and full shipment cash AR1; new auxiliary sale rejected')
    await supplyAux()
    const ordinary=await http('/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:[{productId:auxProduct,productCode:ref+'-2',productName:ref,unit:'个',entryUnit:'个',quantity:3,unitPrice:.3333,priceSource:'manual'}]},{expect:201});fixture.sales.push(ordinary.id)
    const ordinaryDetail=await http(`/sale/${ordinary.id}`,undefined,{method:'GET'});assert.equal(ordinaryDetail.commercialModel,null);assert.equal(ordinaryDetail.totalAmount,1);assert.equal(ordinaryDetail.items[0].quantity,3)
    await http(`/sale/${ordinary.id}/reserve`,{items:ordinaryDetail.items.map(i=>({id:i.id,warehouseId:fixture.warehouseId,warehouseName:ref,qty:i.quantity}))})
    await http(`/sale/${ordinary.id}/ship`,{items:ordinaryDetail.items.map(i=>({id:i.id,qty:i.quantity}))})
    const [ordinaryWT]=await q('SELECT id FROM warehouse_tasks WHERE sale_order_id=?',[ordinary.id]);await actualShip(Number(ordinaryWT.id))
    const oldSources=await http(`/returns/sale/source-order?orderNo=${ordinary.orderNo}`,undefined,{method:'GET'})
    const oldSR=await http('/returns/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,saleOrderId:ordinary.id,saleOrderNo:ordinary.orderNo,items:oldSources.items.map(i=>({sourceItemId:i.sourceItemId,productId:i.productId,productCode:i.productCode,productName:i.productName,unit:i.unit,quantity:i.remainingQty,unitPrice:i.unitPrice}))},{expect:201})
    await http(`/returns/sale/${oldSR.id}/confirm`,{})
    const oldRT=(await http(`/returns/sale/${oldSR.id}`,undefined,{method:'GET'})).task.id
    await http(`/return-tasks/${oldRT}/receive`,{productId:auxProduct,packages:[{qty:3}]},{pda:true});await http(`/return-tasks/${oldRT}/check`,{productId:auxProduct,passedQty:3,rejectedQty:0},{pda:true})
    const [oldC]=await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4",[oldRT]);await http(`/return-tasks/${oldRT}/putaway`,{containerId:Number(oldC.id),locationId:fixture.locationId},{pda:true})
    const [oldAR]=await q('SELECT total_amount FROM payment_records WHERE type=2 AND order_id=?',[ordinary.id]);assert.equal(Number(oldAR.total_amount),0)
    const ordinaryCancelled=await http('/sale',{customerId:fixture.customerId,customerName:ref,warehouseId:fixture.warehouseId,warehouseName:ref,items:[{productId:auxProduct,productCode:ref+'-2',productName:ref,unit:'个',quantity:1,unitPrice:1,priceSource:'manual'}]},{expect:201});fixture.sales.push(ordinaryCancelled.id)
    await http(`/sale/${ordinaryCancelled.id}/reserve`,{});await http(`/sale/${ordinaryCancelled.id}/cancel`,{})
    const [oldLedger]=await q("SELECT COUNT(*) count FROM stock_reservations WHERE ref_type='sale_order' AND ref_id=? AND status=1",[ordinaryCancelled.id]);assert.equal(Number(oldLedger.count),0)
    console.log('[PASS] ordinary HTTP create fixed unit/reserve/dispatch/actual test-PDA ship/source return/QA/putaway leaves cash AR0; unshipped cancel releases original reservation rule')

    // 分批实发、对账、两次折让及部分退货使用同一条应收。金额凭据不把折让算作退货。
    for (const kit of [true, false]) {
      const productId = fixture.products[0]
      const warehouseId = fixture.warehouseId
      await supply(kit ? [[productId, 2], [fixture.products[1], 8]] : [[productId, 2]])
      const sale = kit
        ? await svc.create({ ...body, discountAmount: 30, commercialGroups: body.commercialGroups.slice(0, 2),
          operator: operator(), requestKey: randomUUID() })
        : await http('/sale', { customerId: fixture.customerId, customerName: ref, warehouseId, warehouseName: ref,
          discountAmount: 0.02, items: [{ productId, productCode: ref + '-0', productName: ref, unit: '个', entryUnit: '个',
            quantity: 2, unitPrice: 10, priceSource: 'manual' }] }, { expect: 201 })
      fixture.sales.push(sale.id)
      const detail = await http(`/sale/${sale.id}`, undefined, { method: 'GET' })
      const items = (kit ? detail.physicalItems : detail.items).map(i => ({ id: i.id, warehouseId, qty: i.quantity }))
      if (kit) {
        await svc.reserveStock(sale.id, operator(), items, { commercialModel: 'kit-v1', expectedRevision: 1, requestKey: randomUUID() })
        for (const group of detail.commercialGroups) {
          await svc.ship(sale.id, operator(), { commercialModel: 'kit-v1', expectedRevision: 1,
            groups: [{ groupId: group.id, qty: 1 }], requestKey: randomUUID() })
        }
      } else {
        await http(`/sale/${sale.id}/reserve`, { items: items.map(item => ({ ...item, warehouseName: ref })) })
        for (let n = 0; n < 2; n++) await http(`/sale/${sale.id}/ship`, { items: [{ id: items[0].id, qty: 1 }] })
      }
      const tasks = await q('SELECT id FROM warehouse_tasks WHERE sale_order_id=? ORDER BY id', [sale.id])
      assert.equal(tasks.length, 2)
      await actualShip(Number(tasks[0].id))
      const [ar] = await q('SELECT id,total_amount FROM payment_records WHERE type=2 AND order_id=?', [sale.id])
      assert.equal(Number(ar.total_amount), kit ? 90 : 9.99)
      const statement = await http('/payments/statements', {
        type: 2, partyId: fixture.customerId, partyName: ref, recordIds: [ar.id],
      }, { expect: 201 })
      for (const amount of [0.10, 0.20]) {
        await http(`/payments/${ar.id}/adjustments`, { adjustType: 'discount', amount, reason: '分批折让' }, { expect: 201 })
      }
      const check = async expected => {
        const [facts] = await q(
          `SELECT p.total_amount, p.balance, s.total_amount AS billed, s.balance AS owed,
              (SELECT SUM(amount) FROM payment_adjustments WHERE payment_record_id=p.id AND status=1) AS adjusted
             FROM payment_records p JOIN reconciliation_statements s ON s.id=? WHERE p.id=?`, [statement.id, ar.id],
        )
        assert.deepEqual([facts.total_amount, facts.balance, facts.billed, facts.owed, facts.adjusted].map(Number),
          [expected, expected, expected, expected, 0.30], '实发应收和月结单只扣一次折让')
      }
      await check(kit ? 89.70 : 9.69)
      await actualShip(Number(tasks[1].id), { beforeShip: async send => {
        const [discount] = await q('SELECT id,party_id FROM payment_adjustments WHERE payment_record_id=? ORDER BY id LIMIT 1', [ar.id])
        assert.equal(Number(discount.party_id), Number(fixture.customerId))
        const stockState = async () => ({
          task: await q('SELECT status,shipped_at FROM warehouse_tasks WHERE id=?', [tasks[1].id]),
          containers: await q('SELECT id,status,remaining_qty FROM inventory_containers WHERE product_id=? ORDER BY id', [productId]),
          stock: await q('SELECT warehouse_id,quantity FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId]),
        })
        const initial = await stockState()
        await q('UPDATE payment_adjustments SET party_id=? WHERE id=?', [Number(fixture.customerId) + 100, discount.id])
        try {
          await assert.rejects(send(), { status: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' })
          assert.deepEqual(await stockState(), initial)
          await check(kit ? 89.70 : 9.69)
        } finally {
          await q('UPDATE payment_adjustments SET party_id=? WHERE id=?', [fixture.customerId, discount.id])
        }
        if (kit) {
          // 仅在本隔离样本中制造一分旧差额，核实财务调整不能成为补发覆盖历史错误的理由。
          await q('UPDATE payment_records SET total_amount=89.71, balance=89.71 WHERE id=?', [ar.id])
          const open = () => q('SELECT status, shipped_at FROM warehouse_tasks WHERE id=?', [tasks[1].id])
          const before = await open()
          await assert.rejects(send(), { status: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' })
          assert.deepEqual(await open(), before)
          const [still] = await q('SELECT total_amount FROM payment_records WHERE id=?', [ar.id])
          assert.equal(Number(still.total_amount), 89.71)
          await q('UPDATE payment_records SET total_amount=89.70, balance=89.70 WHERE id=?', [ar.id])
        }
        return send()
      } })
      await check(kit ? 269.70 : 19.68)
      if (!kit) {
        const source = await http(`/returns/sale/source-order?orderNo=${sale.orderNo}`, undefined, { method: 'GET' })
        const item = source.items[0]
        const saleReturn = await http('/returns/sale', {
          customerId: fixture.customerId, customerName: ref, warehouseId, warehouseName: ref,
          saleOrderId: sale.id, saleOrderNo: sale.orderNo, items: [{ sourceItemId: item.sourceItemId, productId,
            productCode: item.productCode, productName: item.productName, unit: item.unit, quantity: 1, unitPrice: item.unitPrice }],
        }, { expect: 201 })
        const changeCustomer = id => q('UPDATE sale_returns SET customer_id=? WHERE id=?', [id, saleReturn.id])
        const confirm = () => http(`/returns/sale/${saleReturn.id}/confirm`, {})
        await changeCustomer(Number(fixture.customerId) + 100)
        try {
          await assert.rejects(confirm(), { status: 409, code: 'SALE_RETURN_SOURCE_INVALID' })
          const [draft] = await q('SELECT status FROM sale_returns WHERE id=?', [saleReturn.id])
          assert.equal(Number(draft.status), 1)
        } finally { await changeCustomer(fixture.customerId) }
        await q('UPDATE payment_records SET balance=19.67 WHERE id=?', [ar.id])
        try {
          const fault = await confirm().then(() => null, error => error)
          const [draft] = await q('SELECT status FROM sale_returns WHERE id=?', [saleReturn.id])
          console.log('销退预检余额差一分', fault?.code || '通过', '退单状态', Number(draft.status))
          assert.equal(fault?.code, 'PAYMENT_BALANCE_REVIEW_REQUIRED', fault?.message)
          assert.equal(fault.status, 409)
          assert.equal(Number(draft.status), 1)
        } finally { await q('UPDATE payment_records SET balance=19.68 WHERE id=?', [ar.id]) }
        await confirm()
        const returnTask = (await http(`/returns/sale/${saleReturn.id}`, undefined, { method: 'GET' })).task.id
        await http(`/return-tasks/${returnTask}/receive`, { productId, packages: [{ qty: 1 }] }, { pda: true })
        await http(`/return-tasks/${returnTask}/check`, { productId, passedQty: 1, rejectedQty: 0 }, { pda: true })
        const [box] = await q("SELECT id FROM inventory_containers WHERE source_ref_type='sale_return' AND source_ref_id=? AND status=4", [returnTask])
        const putKey = randomUUID()
        const putaway = () => http(`/return-tasks/${returnTask}/putaway`,
          { containerId: Number(box.id), locationId: fixture.locationId }, { pda: true, key: putKey })
        const returnState = async () => ({
          documents: await q('SELECT s.status,r.status AS task_status FROM sale_returns s JOIN return_tasks r ON r.return_id=s.id WHERE s.id=?', [saleReturn.id]),
          container: await q('SELECT status,remaining_qty,location_id FROM inventory_containers WHERE id=?', [box.id]),
          stock: await q('SELECT warehouse_id,quantity FROM inventory_stock WHERE product_id=? ORDER BY warehouse_id', [productId]),
          completed: await q('SELECT id FROM operation_requests WHERE request_key=? AND status=1', [putKey]),
        })
        const initial = await returnState()
        await changeCustomer(Number(fixture.customerId) + 100)
        try {
          await assert.rejects(putaway(), { status: 409, code: 'SALE_RETURN_SOURCE_INVALID' })
          assert.deepEqual(await returnState(), initial)
          await check(19.68)
        } finally { await changeCustomer(fixture.customerId) }
        // 两笔折让彼此一致但与原客户不符，不能只检查调整单之间是否一致。
        await q('UPDATE payment_adjustments SET party_id=? WHERE payment_record_id=?', [Number(fixture.customerId) + 100, ar.id])
        try {
          await assert.rejects(putaway(), { status: 409, code: 'PAYMENT_ADJUSTMENT_REVIEW_REQUIRED' })
          assert.deepEqual(await returnState(), initial)
          await check(19.68)
        } finally {
          await q('UPDATE payment_adjustments SET party_id=? WHERE payment_record_id=?', [fixture.customerId, ar.id])
        }
        await putaway()
        await check(9.69)
        const accepted = await returnState()
        await putaway()
        assert.deepEqual(await returnState(), accepted)
        await check(9.69)
        const { audit } = require('../backend/scripts/audit-business-consistency.cjs')
        const valueFor = async () => {
          const session = await pool.getConnection()
          try {
            const { checks } = await audit(session)
            assert.deepEqual(checks.filter(x => x.error), [])
            const row = id => checks.find(x => x.id === id)?.samples.find(x => Number(x.id) === Number(sale.id))
            return { legacy: row('sale_receivable_projection'), proof: row('ordinary_receivable_proof') }
          } finally { session.release() }
        }
        const verified = await valueFor()
        await q('UPDATE payment_records SET total_amount=9.70,balance=9.70 WHERE id=?', [ar.id])
        try {
          const changed = await valueFor()
          console.log('普通单实发、折让、退货后的只读核账', { estimate: verified.legacy?.expected_amount,
            healthy: verified.proof?.expected_amount, drift: changed.proof?.expected_amount })
          assert.equal(verified.proof, undefined)
          assert.equal(+verified.legacy.expected_amount, 9.98)
          assert.equal(changed.proof?.projection_mismatch, 1)
          assert.equal(+changed.proof.expected_amount, 9.69)
          assert.equal(+changed.proof.recorded_amount, 9.70)
        } finally {
          await q('UPDATE payment_records SET total_amount=9.69,balance=9.69 WHERE id=?', [ar.id])
        }
        const [receipt] = await q('SELECT id,financial_amount FROM sale_ordinary_return_receipts WHERE order_id=?', [sale.id])
        assert.equal(+receipt.financial_amount, 9.99)
        await q('UPDATE sale_ordinary_return_receipts SET financial_amount=9.98 WHERE id=?', [receipt.id])
        try {
          const broken = (await valueFor()).proof
          assert.equal(broken?.review_reason, 'return_basis')
          assert.equal(broken.expected_amount, null)
          assert.equal(broken.projection_mismatch, null)
        } finally {
          await q('UPDATE sale_ordinary_return_receipts SET financial_amount=? WHERE id=?', [receipt.financial_amount, receipt.id])
        }
      }
    }

    // 两份同配件的套装，一份在库，一份仍在采购途中。派单不可复用在库的那一份。
    {
      const warehouseId = fixture.warehouseId
      const productId = await insert("INSERT INTO product_items(code,name,unit,sale_price_a,cost_price,allow_decimal_qty) VALUES (?,?,'个',20,10,0)",
        [ref + '-' + fixture.products.length, ref + '-分批套件'])
      fixture.products.push(productId)
      const kit = await http('/kits', { code: ref + '-stage', name: ref + '-stage', referenceUnitPrice: 20,
        components: [{ productId, baseQty: 1 }] }, { expect: 201 })
      const next = await svc.create({ ...body, commercialGroups: [{ ...body.commercialGroups[0],
        kitVersionId: kit.currentVersionId, quantity: 2 }], requestKey: randomUUID() })
      fixture.sales.push(next.id)
      const read = () => http('/sale/' + next.id, undefined, { method: 'GET' })
      const initial = await read()
      const identity = { commercialModel: 'kit-v1', expectedRevision: 1 }
      await supply([[productId, 1]])
      const putaway = await orderSupply([[productId, 1]])
      await svc.reserveStock(next.id, operator(), [{ id: initial.physicalItems[0].id, warehouseId, qty: 2 }],
        { ...identity, requestKey: randomUUID() })
      const issue = requestKey => svc.ship(next.id, operator(), { ...identity, requestKey,
        groups: [{ groupId: initial.commercialGroups[0].id, qty: 1 }] })
      const firstKey = randomUUID(), secondKey = randomUUID()
      const first = await issue(firstKey)
      const state = async () => ({
        tasks: (await read()).tasks.map(t => t.taskId),
        items: await q('SELECT reserved_qty,dispatched_qty,shipped_qty FROM sale_order_items WHERE order_id=?', [next.id]),
        groups: await q('SELECT task_id,quantity,active,confirmed_at FROM sale_dispatch_groups WHERE order_id=? ORDER BY id', [next.id]),
        bindings: await q('SELECT id,qty FROM sale_order_expected_bindings WHERE sale_order_id=? AND released_at IS NULL', [next.id]),
      })
      const pending = await state()
      assert.equal(pending.tasks.length, 1)
      assert.equal(+pending.bindings[0].qty, 1)
      assert.equal(+pending.items[0].dispatched_qty, 1)
      await assert.rejects(issue(secondKey), error => error.status === 409 &&
        error.code === 'SALE_OUTBOUND_PHYSICAL_STOCK_INSUFFICIENT' && /现货不足/.test(error.message),
        '套件预占两份但现货仅一份，先前任务尚未实发时不能再派')
      assert.deepEqual(await state(), pending)
      assert.deepEqual(await issue(firstKey), first)
      await putaway()
      const second = await issue(secondKey)
      assert.deepEqual(await issue(secondKey), second)
      const ready = await state()
      assert.equal(ready.tasks.length, 2)
      assert.equal(ready.groups.length, 2)
      assert.equal(ready.bindings.length, 0)
      assert.equal(+ready.items[0].dispatched_qty, 2)
      assert.equal(+ready.items[0].shipped_qty, 0)
      console.log('[PASS] 仅一份套件现货时重复派发被拒，上架后原请求键只追加一个任务')
    }
    await verifyUnifiedEdit()
  } catch (error) {
    businessError = error
  } finally {
    try {
      await clean('fixture manifest', () => fs.writeFileSync(`/tmp/flowcube-kits-lifecycle-${ref}.json`, JSON.stringify(fixture, null, 2), { mode:0o600 }))
      for (const id of fixture.sales) {
        await clean(`sale ${id} normal cancellation`, async () => {
          const [sale] = await q('SELECT status,commercial_revision,commercial_model FROM sale_orders WHERE id=?', [id])
          if (!sale || ![1,2,3,6].includes(Number(sale.status))) return
          await originalSvc.cancel(id,operator(),null,randomUUID(),sale.commercial_model==='kit-v1' ? { commercialModel:'kit-v1',expectedRevision:Number(sale.commercial_revision) } : {})
          const tasks = await q('SELECT id FROM warehouse_tasks WHERE sale_order_id=? AND cancel_requested_at IS NOT NULL AND status<>8', [id])
          for (const task of tasks) {
            await clean(`task ${task.id} normal return`, async () => {
              const pending = await http(`/warehouse-tasks/${task.id}/cancel-return-detail`,undefined,{method:'GET'})
              for (const pkg of pending.packages) await clean(`package ${pkg.packageId} return`, () => http('/scan-logs/cancel-return/box',{taskId:Number(task.id),packageId:pkg.packageId,barcode:pkg.barcode},{pda:true,expect:201}))
              for (const c of pending.containers) await clean(`container ${c.containerId} return`, () => http('/scan-logs/cancel-return',{taskId:Number(task.id),containerId:c.containerId,barcode:c.barcode,locationId:fixture.locationId},{pda:true,expect:201}))
            })
          }
        })
      }
      for(const id of [fixture.metadataReturnId,fixture.metadataOrdinaryReturnId].filter(Boolean)) await clean(`source return ${id} normal cancellation`,async()=>{const [sr]=await q('SELECT status FROM sale_returns WHERE id=?',[id]);if(sr&&[1,2].includes(Number(sr.status)))await http(`/returns/sale/${id}/cancel`,{})})
      if(fixture.previewUserId) await clean('source view actor scope',()=>q('DELETE FROM user_warehouse_scope WHERE user_id=?',[fixture.previewUserId]))
      if (ownPrint) await clean('owned printer', () => require('./helpers/ownedPrintFixture').releaseOwnPackageLabelPrinter(ownPrint,{http:ownPrint.http,token,assert}))
      if (fixture.deviceId) {
        await clean('device sessions', () => q('DELETE FROM pda_device_sessions WHERE device_id=?', [fixture.deviceId]))
        await clean('device', () => q('DELETE FROM pda_devices WHERE id=?', [fixture.deviceId]))
      }
      const actorIds = [fixture.userId, fixture.pdaUserId, fixture.reviewerId, fixture.previewUserId].filter(Boolean)
      if (actorIds.length) await clean('actors', () => q('UPDATE sys_users SET is_active=0,token_version=token_version+1 WHERE id IN (?)', [actorIds]))
      for (const id of [fixture.guardRoleId,fixture.previewRoleId].filter(Boolean)) await clean(`role ${id} permissions`, () => q('DELETE FROM sys_role_permissions WHERE role_id=?', [id]))
      if (fixture.account) await clean('finance account', () => q('UPDATE finance_accounts SET is_active=0 WHERE id=?', [fixture.account.id]))
      const proof = {}
      if (actorIds.length) await clean('actor proof', async () => {
        const [r] = await q('SELECT COUNT(*) n FROM sys_users WHERE id IN (?) AND is_active=1', [actorIds])
        proof.activeActor = Number(r.n)
        assert.equal(proof.activeActor, 0)
      })
      if (fixture.deviceId) await clean('device proof', async () => { const [r]=await q('SELECT COUNT(*) count FROM pda_devices WHERE id=?',[fixture.deviceId]);proof.devices=Number(r.count);assert.equal(proof.devices,0) })
      if (fixture.sales.length) {
        await clean('container lock proof', async () => { const [r]=await q('SELECT COUNT(*) count FROM inventory_containers WHERE locked_by_task_id IN (SELECT id FROM warehouse_tasks WHERE sale_order_id IN (?))',[fixture.sales]);proof.locks=Number(r.count);assert.equal(proof.locks,0) })
        await clean('reservation proof', async () => { const [r]=await q("SELECT COALESCE(SUM(qty),0) qty FROM stock_reservations WHERE ref_type='sale_order' AND ref_id IN (?) AND status=1",[fixture.sales]);proof.reserved=Number(r.qty);assert.equal(proof.reserved,0) })
      }
      console.log('[cleanup proof]',JSON.stringify({ ...proof, verified:cleanupErrors.length===0 }))
    } finally {
      // Transport closure is outside every business cleanup and proof stage.
      try { await clean('server.close', async () => { if (server) await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve())) }) }
      finally {
        try { await clean('session families', () => cleanupFixtureSessionFamilies(pool)) }
        finally { await clean('pool.end', () => pool.end()) }
      }
    }
    const failures = [...cleanupErrors]
    if (businessError) failures.unshift(businessError)
    if (cleanupErrors.length) throw new AggregateError(failures,'Business/cleanup failures; owned audit facts retained')
    if (businessError) throw businessError
    console.log(`[fixtures] /tmp/flowcube-kits-lifecycle-${ref}.json; test user disabled; server/pool closed`)
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
