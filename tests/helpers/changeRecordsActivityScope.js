'use strict'
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

// Synthetic HTTP probes only; caller's fixture proves live owned-instance identity before seed writes.
async function runActivityScopeCases(c, test) {
  const product = await c.product('ACTIVITYSCOPE')
  const body = { customerId:c.customer.id,customerName:c.customer.name,warehouseId:c.a.id,warehouseName:c.a.name,
    items:[{productId:product.id,productCode:product.code,productName:product.name,unit:product.unit,quantity:1,unitPrice:20.0001,priceSource:'manual'}] }
  const sale = await c.ok('POST','/sale',body), other = await c.ok('POST','/sale',body)
  const task = (wh,tag,saleId=sale.id) => c.insert('INSERT INTO warehouse_tasks(task_no,sale_order_id,sale_order_no,customer_id,customer_name,warehouse_id,warehouse_name,status) VALUES (?,?,?,?,?,?,?,8)',[c.mark+tag,saleId,c.mark,c.customer.id,c.customer.name,wh.id,wh.name])
  const a = await task(c.a,'-A'), b = await task(c.b,'-B'), deleted = await task(c.a,'-DELETED'), wrong = await task(c.a,'-WRONG',other.id)
  await c.pool.query('UPDATE warehouse_tasks SET deleted_at=NOW() WHERE id=?',[deleted])
  const adjustment = (saleId,taskId,tag) => c.insert('INSERT INTO sale_order_adjustments(sale_order_id,warehouse_task_id,adjustment_no,status,requested_by,requested_by_name) VALUES (?,?,?,2,?,?)',[saleId,taskId,c.mark+tag,c.userId,c.mark])
  const aa = await adjustment(sale.id,a,'-AA'), ab = await adjustment(sale.id,b,'-AB'), aw = await adjustment(other.id,wrong,'-AW')
  const wrongParent = await adjustment(other.id,a,'-WRONG-PARENT')
  const marks = {}
  async function audit(tag, context, version=1, raw=null) {
    const marker = `${c.mark}-PRIVATE-${tag}`; marks[tag] = marker
    const payload = {version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:marker,actors:{operator:{id:c.userId,name:marker}},rows:[],context}
    await c.insert("INSERT INTO document_operation_events(document_type,document_id,title,description,created_by,created_by_name,payload_version,payload_json) VALUES ('sale',?,'历史交接',?,?,?, ?,?)",[sale.id,marker,c.userId,marker,version,raw || JSON.stringify(payload)])
  }
  await audit('A',{phase:'cancellation_requested',warehouseTaskIds:[a]})
  const linked = await c.insert("INSERT INTO sale_order_events(sale_order_id,event_type,title,description,created_by,created_by_name) VALUES (?,'cancelled','原取消摘要',?,?,?)",[sale.id,c.mark+'-LINKED-B',c.userId,c.mark+'-LINKED-B'])
  await audit('B',{phase:'cancellation_requested',warehouseTaskIds:[b],saleEventId:linked})
  await audit('MIX',{phase:'cancellation_requested',warehouseTaskIds:[a,b]})
  await audit('MISSING',{warehouseTaskIds:[999999999]})
  await audit('DELETED',{warehouseTaskIds:[deleted]})
  await audit('WRONG',{warehouseTaskIds:[wrong]})
  await audit('BADIDS',{warehouseTaskIds:String(b)})
  await audit('ADJ-A',{phase:'execution_adjustment',adjustmentId:aa})
  await audit('ADJ-B',{phase:'execution_adjustment',adjustmentId:ab})
  await audit('ADJ-WRONG',{adjustmentId:aw})
  await audit('CONTRADICT',{warehouseTaskId:a,adjustmentId:ab})
  await audit('UNKNOWN',{warehouseTaskIds:[b]},2)
  await audit('BADBODY',{},1,JSON.stringify({version:1,context:{warehouseTaskIds:[b]},reason:c.mark+'-PRIVATE-BADBODY'}))
  // JSON column accepts JSON strings; this deliberately has no interpretable task association.
  await audit('JSONSTRING',{},1,JSON.stringify('not an object'))
  const stringLinked = await c.insert("INSERT INTO sale_order_events(sale_order_id,event_type,title,description,created_by,created_by_name) VALUES (?,'cancelled','字符串关联摘要',?,?,?)",[sale.id,c.mark+'-STRING-LINKED-B',c.userId,c.mark+'-STRING-LINKED-B'])
  await audit('STRING-LINK',{warehouseTaskIds:[b],saleEventId:String(stringLinked)})
  await audit('ROW-BEFORE-B',{phase:'cancellation_requested',warehouseTaskIds:[a]},1,JSON.stringify({version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:c.mark+'-PRIVATE-ROW-BEFORE-B',actors:{operator:{id:c.userId,name:c.mark}},context:{phase:'cancellation_requested',warehouseTaskIds:[a]},rows:[{key:'x',action:'changed',before:{kind:'physical',warehouseId:c.b.id,components:[],quantity:'1.00'},after:{kind:'physical',warehouseId:c.a.id,components:[],quantity:'1.00'}}]}))
  await audit('BAD-LEAF',{},1,JSON.stringify({version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:c.mark+'-PRIVATE-BAD-LEAF',actors:{operator:{id:c.userId,name:{requestFingerprint:c.mark+'-PRIVATE-BAD-LEAF'}}},context:{warehouseTaskIds:[a]},rows:[]}))
  await audit('VERSION-NULL',{phase:'draft_edit'},null,JSON.stringify({version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:c.mark+'-PRIVATE-VERSION-NULL',actors:{operator:{id:c.userId,name:c.mark+'-PRIVATE-VERSION-NULL'}},context:{phase:'draft_edit'},rows:[{key:'x',action:'changed',before:{kind:'physical',warehouseId:c.b.id,components:[]},after:{kind:'physical',warehouseId:c.a.id,components:[]}}]}))
  await audit('LEGACY-NULL',{},null,JSON.stringify({warehouseTaskIds:[a]}))
  await audit('BAD-WARE-ID',{},1,JSON.stringify({version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:c.mark+'-PRIVATE-BAD-WARE-ID',actors:{operator:{id:c.userId,name:c.mark}},context:{warehouseTaskIds:[a]},rows:[{key:'x',action:'added',before:null,after:{kind:'physical',warehouseId:String(c.a.id)+'e0',components:[]}}]}))
  const wave = await c.insert('INSERT INTO picking_waves(wave_no,warehouse_id,status,task_count) VALUES (?,?,4,2)',[c.mark+'-W',c.a.id])
  await c.pool.query('INSERT INTO picking_wave_tasks(wave_id,task_id,sale_order_id,sale_order_no,customer_name) VALUES ?',[ [[wave,a,sale.id,c.mark+'-WAVE-A',c.mark+'-CUSTOMER-A'],[wave,b,sale.id,c.mark+'-WAVE-B',c.mark+'-CUSTOMER-B']] ])
  for (const [taskId,tag] of [[a,'A'],[b,'B'],[deleted,'DELETED']]) {
    await c.pool.query("INSERT INTO warehouse_task_events(task_id,task_no,event_type,operator_id,operator_name) VALUES (?,?,'CANCEL_REQUESTED',?,?)",[taskId,c.mark+'-TASK-'+tag,c.userId,c.mark+'-TASKACTOR-'+tag])
    await c.pool.query("INSERT INTO document_operation_events(document_type,document_id,title,description,created_by,created_by_name) VALUES ('warehouse-task',?,'仓库旧摘要',?,?,?)",[taskId,c.mark+'-RELATED-'+tag,c.userId,c.mark+'-RELATED-'+tag])
  }
  await c.pool.query("INSERT INTO sale_order_events(sale_order_id,event_type,title,description,payload_json,created_by,created_by_name) VALUES (?,'ship_requested','历史发起出库',?,?,?,?)",[sale.id,c.mark+'-BUSINESS-B',JSON.stringify({tasks:[{taskId:b}]}),c.userId,c.mark+'-BUSINESS-B'])
  const P=c.req('backend/src/constants/permissions').PERMISSIONS, role=await c.insert('INSERT INTO sys_roles(code,name) VALUES (?,?)',[c.mark+'-scope',c.mark+'-scope'])
  await c.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES ?',[ [P.SALE_ORDER_VIEW,P.WAREHOUSE_TASK_VIEW,P.WAREHOUSE_TASK_CANCEL_RETURN_VIEW,P.WAREHOUSE_TASK_ADJUST_VIEW,P.PICKING_WAVE_VIEW].map(p=>[role,p]) ])
  const password=crypto.randomBytes(24).toString('hex'), username=c.mark+'-scope'
  const readerId=await c.insert('INSERT INTO sys_users(username,password,real_name,role_id,role_name,is_active) VALUES (?,?,?,?,?,1)',[username,await c.req('backend/node_modules/bcryptjs').hash(password,10),username,role,username])
  await c.pool.query('INSERT INTO user_warehouse_scope(user_id,warehouse_id) VALUES (?,?)',[readerId,c.a.id])
  const auth=await c.ok('POST','/auth/login',{username,password}), headers={Authorization:'Bearer '+auth.token}
  const activity=()=>c.ok('GET',`/document-activity/sale/${sale.id}`,undefined,{headers})
  await test('历史活动整条范围：A可见、B正文人员摘要和仓库事件均隐藏',async()=>{
    const result=await activity(), text=JSON.stringify(result)
    assert.ok(text.includes(marks.A));assert.ok(text.includes(marks['ADJ-A']))
    assert.ok(text.includes(c.mark+'-RELATED-A'));assert.ok(text.includes(c.mark+'-TASKACTOR-A'))
    for(const tag of ['B','MIX','MISSING','DELETED','WRONG','BADIDS','ADJ-B','ADJ-WRONG','CONTRADICT','UNKNOWN','BADBODY','JSONSTRING','STRING-LINK','ROW-BEFORE-B','BAD-LEAF','VERSION-NULL','BAD-WARE-ID']) assert.ok(!text.includes(marks[tag]),tag)
    assert.ok(text.includes(marks['LEGACY-NULL']))
    for(const suffix of ['-RELATED-B','-RELATED-DELETED','-TASKACTOR-B','-TASKACTOR-DELETED','-BUSINESS-B','-LINKED-B','-STRING-LINKED-B','-WRONG-PARENT']) assert.ok(!text.includes(c.mark+suffix),suffix)
    assert.ok(!text.includes('_scope'));assert.ok(!text.includes('activityAuditIds'))
    return {saleId:sale.id,taskA:a,taskB:b,wholeEventChecks:18,allowedHistoryPreserved:true}
  })
  await test('历史交接混合范围：整段共享原因不从交接表回流，同仓确认仍保留',async()=>{
    const result=await activity(), rows=result.sections.filter(s=>s.title==='仓库交接').flatMap(s=>s.rows), text=JSON.stringify(rows)
    assert.ok(text.includes(marks.A));assert.ok(text.includes(marks['ADJ-A']));assert.ok(!text.includes(marks.MIX));assert.ok(!text.includes(marks.B))
    return {sameWarehouseRows:rows.length,mixedWholeReasonSuppressed:true}
  })
  await test('历史活动管理员：有效A/B与混合历史保留，缺失错单坏正文仍拒绝',async()=>{
    const result=await c.ok('GET',`/document-activity/sale/${sale.id}`), text=JSON.stringify(result)
    for(const tag of ['A','B','MIX','ADJ-A','ADJ-B']) assert.ok(text.includes(marks[tag]),tag)
    for(const tag of ['MISSING','DELETED','WRONG','BADIDS','ADJ-WRONG','CONTRADICT','UNKNOWN','BADBODY','JSONSTRING','STRING-LINK','BAD-LEAF','VERSION-NULL','BAD-WARE-ID']) assert.ok(!text.includes(marks[tag]),tag)
    return {validMixedHistoryVisible:true,invalidAssociationsSuppressed:true}
  })
  await test('波次历史摘要与直接取消详情：混合原因和跨仓前值不能绕过整条授权',async()=>{
    const result=await c.ok('GET',`/document-activity/wave/${wave}`,undefined,{headers}), text=JSON.stringify(result)
    for(const tag of ['MIX','B','ROW-BEFORE-B','BAD-LEAF']) assert.ok(!text.includes(marks[tag]),tag)
    assert.ok(text.includes(c.mark+'-WAVE-A'));assert.ok(!text.includes(c.mark+'-WAVE-B'));assert.ok(!text.includes(c.mark+'-CUSTOMER-B'))
    assert.equal(result.sections.find(s=>s.title==='批次概况').rows[0].taskCount,1)
    const direct=await c.ok('GET',`/warehouse-tasks/${a}/cancel-return-detail`,undefined,{headers})
    assert.ok(!JSON.stringify(direct).includes(marks['ROW-BEFORE-B']));assert.ok(!JSON.stringify(direct).includes(marks.MIX))
    const admin=await c.ok('GET',`/document-activity/wave/${wave}`);assert.ok(JSON.stringify(admin).includes(marks['ROW-BEFORE-B']))
    return {visibleWaveTaskCount:1,mixedReasonSuppressed:true,beforeWarehouseScopeRechecked:true}
  })
  await test('直接改单详情：错销售父关联先拒绝，同仓合法关联仍可查',async()=>{
    const denied=await c.request('GET',`/warehouse-tasks/adjustments/${wrongParent}`,undefined,{headers});assert.equal(denied.status,409)
    assert.equal(denied.data.code,'WAREHOUSE_TASK_HISTORY_INVALID')
    assert.ok(!JSON.stringify(denied.data).includes(c.mark+'-WRONG-PARENT'))
    const same=await c.ok('GET',`/warehouse-tasks/adjustments/${aa}`,undefined,{headers});assert.equal(same.id,aa)
    return {wrongParentStatus:409,validSameWarehouseDetail:true}
  })
  await test('历史任务实际归属：跨仓往返按本次当前任务仓授权',async()=>{
    await c.pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?',[c.a.id,b])
    try {const current=JSON.stringify(await activity());assert.ok(current.includes(marks.B));assert.ok(current.includes(marks.MIX))}
    finally {await c.pool.query('UPDATE warehouse_tasks SET warehouse_id=? WHERE id=?',[c.b.id,b])}
    assert.ok(!JSON.stringify(await activity()).includes(marks.B));return {currentTaskScopeRechecked:true}
  })
  await test('历史活动权限：当前撤仓与撤查看权立即拒绝，空范围不读正文',async()=>{
    await c.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[c.b.id,readerId])
    try {const denied=await c.request('GET',`/document-activity/sale/${sale.id}`,undefined,{headers});assert.equal(denied.status,403);assert.ok(!JSON.stringify(denied.data).includes(marks.B))}
    finally {await c.pool.query('UPDATE user_warehouse_scope SET warehouse_id=? WHERE user_id=?',[c.a.id,readerId])}
    await c.pool.query('DELETE FROM sys_role_permissions WHERE role_id=? AND permission=?',[role,P.SALE_ORDER_VIEW])
    try {assert.equal((await c.request('GET',`/document-activity/sale/${sale.id}`,undefined,{headers})).status,403)}
    finally {await c.pool.query('INSERT INTO sys_role_permissions(role_id,permission) VALUES (?,?)',[role,P.SALE_ORDER_VIEW])}
    await assert.rejects(c.req('backend/src/modules/document-activity/document-activity.service').getActivity('sale',sale.id,{warehouseIds:[]}),error=>error.code==='WAREHOUSE_SCOPE_DENIED')
    return {scopeRevocation403:true,viewRevocation403:true,emptyScope403:true}
  })
  await test('历史活动边界：任务详情403、PDA不带价、当前销售详情与真实Excel保持',async()=>{
    const denied=await c.request('GET',`/warehouse-tasks/${b}/cancel-return-detail`,undefined,{headers});assert.equal(denied.status,403)
    const same=await c.ok('GET',`/warehouse-tasks/${a}/cancel-return-detail`,undefined,{headers:c.a.headers})
    assert.ok(!/"(?:unitPrice|amount|cost|margin|requestFingerprint)"/.test(JSON.stringify(same)))
    const detail=await c.ok('GET',`/sale/${sale.id}`,undefined,{headers});assert.ok(detail.items.length);assert.ok(!JSON.stringify(detail).includes(marks.B))
    const response=await fetch(`http://127.0.0.1:${c.server.address().port}/api/export/sale?keyword=${encodeURIComponent(detail.orderNo)}`,{headers})
    assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/spreadsheetml/)
    const book=new (c.req('backend/node_modules/exceljs').Workbook)();await book.xlsx.load(Buffer.from(await response.arrayBuffer()))
    const rows=[];book.eachSheet(sheet=>sheet.eachRow(row=>rows.push(row.values)));assert.ok(rows.length>1);assert.ok(!JSON.stringify(rows).includes(marks.B))
    return {directForbiddenDetail:403,pdaPriceFieldsAbsent:true,currentSaleReadable:true,actualExportRows:rows.length,scope:'新增审计不进入当前详情或现有销售导出；不概括全系统历史字段'}
  })
  await test('销退活动中的任务、操作、旧请求及业务摘要均按可见仓和软删标记过滤', async () => {
    const key = 'RA' + String(c.mark).slice(-14)
    const returnId = await c.insert(
      'INSERT INTO sale_returns(return_no,customer_id,customer_name,warehouse_id,warehouse_name,status,operator_id,operator_name) VALUES(?,?,?,?,?,2,?,?)',
      [key, c.customer.id, c.customer.name, c.a.id, c.a.name, c.userId, key])
    const ids = {}
    for (const [tag, wh] of [['OWN', c.a], ['OTHER', c.b], ['REMOVED', c.a]]) {
      const taskNo = key + '-' + tag
      const taskId = await c.insert(
        "INSERT INTO return_tasks(task_no,return_type,return_id,return_no,warehouse_id,warehouse_name,status) VALUES(?,'sale',?,?,?,?,5)",
        [taskNo, returnId, key, wh.id, wh.name])
      ids[tag] = taskId
      await c.insert('INSERT INTO return_task_items(task_id,product_id,product_code,product_name,unit,expected_qty,received_qty,checked_qty,putaway_qty) VALUES(?,?,?,?,?,1,1,1,1)',
        [taskId, product.id, product.code, product.name, product.unit])
      if (tag === 'REMOVED') await c.pool.query('UPDATE return_tasks SET deleted_at=NOW() WHERE id=?', [taskId])
      await c.insert("INSERT INTO document_operation_events(document_type,document_id,title,description,created_by,created_by_name) VALUES ('return-task',?,'退货作业',?,?,?)",
        [taskId, 'OP-' + taskNo, c.userId, key])
      await c.insert("INSERT INTO operation_logs(user_id,user_name,method,path,status_code) VALUES(?,?,'POST',?,200)",
        [c.userId, 'OLD-' + taskNo, '/api/return-tasks/' + taskId + '/receive'])
      await c.insert("INSERT INTO return_order_events(return_type,return_id,return_no,event_type,title,description,payload_json,created_by_name) VALUES('sale',?,?,'RETURN_RECEIVE_RECORDED','退货收货已登记',?,?,?)",
        [returnId, key, 'BIZ-' + taskNo, JSON.stringify({taskId, packageCount: 1, totalQty: 1}), 'ACTOR-' + taskNo])
    }
    await c.insert("INSERT INTO return_order_events(return_type,return_id,return_no,event_type,title) VALUES('sale',?,?,'RETURN_CREATED',?)", [returnId, key, 'ORIGINAL-' + key])
    const activityService = c.req('backend/src/modules/document-activity/document-activity.service')
    const details = c.req('backend/src/modules/returns/returns-sale.service')
    const own = await activityService.getActivity('sale-return', returnId, { warehouseIds: [c.a.id] })
    assert.equal((await details.findByIdSR(returnId, [c.a.id])).task.id, ids.OWN)
    const all = await c.ok('GET', '/document-activity/sale-return/' + returnId)
    for (const [result, canSeeOther] of [[own, false], [all, true]]) {
      const text = JSON.stringify(result)
      assert.ok(text.includes('ORIGINAL-' + key))
      for (const prefix of ['OP-', 'OLD-', 'BIZ-', 'ACTOR-']) {
        assert.ok(text.includes(prefix + key + '-OWN'), prefix)
        assert.equal(text.includes(prefix + key + '-OTHER'), canSeeOther, prefix)
      }
      assert.ok(!text.includes(key + '-REMOVED'))
      if (!canSeeOther) assert.ok(!text.includes(key + '-OTHER'))
    }
    return { own: true, hidden: true, deleted: true, preservedHistory: true }
  })
}

// 与上面的隔离 MySQL 夹具互不相连。单测使用真实 SELECT 对照同一组 A→B 和 A→B→A 历史。
function activityPrintFixture(t) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE inbound_tasks(id, warehouse_id, status, deleted_at, created_at);
    INSERT INTO inbound_tasks VALUES (11,8,4,NULL,NULL);
    CREATE TABLE return_tasks(id, return_id, return_type, warehouse_id, deleted_at, task_no, status);
    INSERT INTO return_tasks VALUES (12,13,'sale',8,NULL,'RT-A',5);
    CREATE TABLE inventory_containers(id,barcode,inbound_task_id,source_ref_type,source_ref_id,warehouse_id,
      product_id,unit,initial_qty,remaining_qty,status,location_id,created_at,deleted_at,transfer_order_id);
    INSERT INTO inventory_containers VALUES
      (1,'BOX',11,NULL,NULL,9,1,'件',10,7,1,29,NULL,NULL,NULL),
      (2,'RETURN',NULL,'sale_return',12,9,1,'件',10,7,1,29,NULL,NULL,NULL);
    CREATE TABLE warehouse_locations(id,warehouse_id,code,deleted_at);
    INSERT INTO warehouse_locations VALUES (28,8,'LOC-A',NULL),(29,9,'LOC-B',NULL);
    CREATE TABLE product_items(id,code,name,article_number,spec,color);
    CREATE TABLE printers(id,warehouse_id,code,name);
    INSERT INTO printers VALUES (38,8,'CODE-A','机-A'),(39,9,'CODE-B','机-B');
    CREATE TABLE print_jobs(id,warehouse_id,ref_id,ref_type,printer_id,status,error_message,ref_code,created_at,
      updated_at,dispatch_reason,job_type,package_label_invalidated_at);
    INSERT INTO print_jobs VALUES
      (40,8,1,'inventory_container',38,2,NULL,'BOX',NULL,NULL,NULL,NULL,NULL),
      (41,8,1,'inventory_container',39,3,'ERR-B','BOX',NULL,NULL,NULL,NULL,NULL),
      (42,8,1,'inventory_container',38,2,NULL,'BOX',NULL,NULL,NULL,NULL,NULL),
      (43,9,1,'inventory_container',39,4,NULL,'BOX',NULL,NULL,NULL,NULL,NULL),
      (44,9,1,'inventory_container',39,3,'ERR-OTHER','BOX',NULL,NULL,NULL,NULL,NULL),
      (45,8,2,'inventory_container',38,2,NULL,'RETURN',NULL,NULL,NULL,NULL,NULL),
      (46,9,2,'inventory_container',39,3,'ERR-OTHER','RETURN',NULL,NULL,NULL,NULL,NULL),
      (47,8,3,'package',39,3,'ERR-B','PK',NULL,NULL,NULL,'package_label',NULL),
      (48,9,3,'package',39,2,NULL,'PK',NULL,NULL,NULL,'package_label',NULL);
    CREATE TABLE packages(id,warehouse_task_id,barcode,status);
    INSERT INTO packages VALUES (3,14,'PK',2);
    CREATE TABLE warehouse_tasks(id,task_no,warehouse_id,task_type,return_id,deleted_at,status,shipped_at,created_at);
    INSERT INTO warehouse_tasks(id,task_no) VALUES (14,'WT');
  `)
  const pool = { async query(sql, params = []) {
    // 其余执行、上架、事件明细由专门套件覆盖。TIMESTAMPDIFF 在本例里没有待派发/进行中任务。
    if (/FROM (return_task_items i JOIN|inbound_task_events|warehouse_task_items|scan_logs|inventory_logs|warehouse_task_events|package_items)\b|AS overdue_containers/.test(sql)) return [[]]
    if (sql.includes('FROM inbound_task_items') && !sql.includes('purchase_order_id')) return [[]]
    const values = []
    let index = 0
    const select = sql.replace(/TIMESTAMPDIFF\(MINUTE, latest\.updated_at, NOW\(\)\)/g, '0').replace(/\?/g, () => {
      const value = params[index++]
      const list = Array.isArray(value) ? value : [value]
      values.push(...list)
      return list.map(() => '?').join(',')
    })
    assert.equal(index, params.length)
    return [db.prepare(select).all(...values)]
  } }
  return { db, pool }
}

function activityPurchaseFixture(t) {
  const { pool, db } = activityPrintFixture(t)
  db.exec(`
    CREATE TABLE purchase_orders(id,order_no,supplier_id,supplier_name,warehouse_id,warehouse_name,
      status,expected_date,tax_included,tax_rate,total_amount,remark,operator_id,operator_name,
      created_at,updated_at,deleted_at,need_approval,approved_by,approved_by_name,
      approved_at,reject_reason,closed_reason,source_plan_id);
    INSERT INTO purchase_orders(id,warehouse_id,status) VALUES(31,8,2);
    CREATE TABLE purchase_order_items(id,order_id,quantity);
    INSERT INTO purchase_order_items VALUES(32,31,15);
    ALTER TABLE inbound_tasks ADD COLUMN audit_status;
    ALTER TABLE inbound_tasks ADD COLUMN closed_reason;
    UPDATE inbound_tasks SET audit_status=1;
    INSERT INTO inbound_tasks(id,warehouse_id,status,deleted_at,audit_status) VALUES
      (33,9,3,NULL,0),(34,8,4,1,1),(35,8,5,NULL,1);
    CREATE TABLE inbound_task_items(task_id,purchase_order_id,purchase_item_id,ordered_qty,received_qty,putaway_qty);
    INSERT INTO inbound_task_items VALUES (11,31,32,4,4,4),(33,31,32,3,3,1),(34,31,32,5,5,5),(35,31,32,7,7,7);
    CREATE TABLE purchase_returns(id,purchase_order_id,warehouse_id,deleted_at,return_no,status,total_amount,created_at);
    INSERT INTO purchase_returns(id,purchase_order_id,warehouse_id) VALUES(36,31,8),(37,31,9);
  `)
  return { db, pool: { async query(sql, params) {
    if (/FROM (payment_records|sale_order_expected_bindings)/.test(sql)) return [[]]
    return pool.query(sql, params)
  } } }
}
module.exports={runActivityScopeCases,activityPrintFixture,activityPurchaseFixture}
