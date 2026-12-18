const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
const runtimeLifecycleFile = path.join(root, 'backend/src/utils/runtimeLifecycle.js')
const { createRuntimeLifecycle } = require(runtimeLifecycleFile)
function loadService(relative, stubs, transform = source => source) {
  const lifecycle = createRuntimeLifecycle()
  const cached = new Map()
  function load(filename) {
    if (filename === runtimeLifecycleFile) return { lifecycle }
    if (cached.has(filename)) return cached.get(filename).exports
    const actual = createRequire(filename), module = { exports: {} }; cached.set(filename, module)
    vm.runInNewContext(`(function(require,module,exports){${transform(fs.readFileSync(filename, 'utf8'), filename)}\n})`, { Buffer, process, console }, { filename })(name => {
      if (stubs[name]) return stubs[name]
      const target = actual.resolve(name)
      if (target === path.join(root, 'backend/src/config/db.js')) return stubs['../../config/db']
      return target.startsWith(path.join(root, 'backend/src/')) ? load(target) : actual(name)
    }, module, module.exports)
    return module.exports
  }
  return load(path.join(root, relative))
}

test('递归VM夹具保留真实生命周期能力且各次加载独立', async () => {
  const operationFile = path.join(root, 'backend/src/utils/operationRequest.js')
  const expose = (source, file) => file === operationFile ? `${source}\nmodule.exports.fixtureLifecycle = lifecycle` : source
  const first = loadService('backend/src/utils/operationRequest.js', { '../../config/db': { pool: {} } }, expose).fixtureLifecycle
  const second = loadService('backend/src/utils/operationRequest.js', { '../../config/db': { pool: {} } }, expose).fixtureLifecycle
  for (const method of ['isDraining', 'beginDrain', 'startTask', 'stopTasks', 'waitForTasks']) assert.equal(typeof first[method], 'function')
  assert.notEqual(first, second)
  assert.equal(first.isDraining(), false)
  first.beginDrain()
  assert.equal(first.isDraining(), true)
  assert.equal(second.isDraining(), false)
  await first.waitForTasks()
  await second.waitForTasks()
})

test('调拨异常了结展示运输损耗，保留调出调入事实并清零在途', async () => {
  const pool = { query: async () => [[]] }
  const { buildProgress } = loadService('backend/src/modules/document-activity/document-progress.js', { '../../config/db': { pool } })
  const items = [{ deductedQty: 2.35, receivedQty: 1.2 }]
  const inTransit = await buildProgress('transfer', 1, { status: 3, items })
  const closed = await buildProgress('transfer', 1, { status: 4, closedReason: 'force_close', items })
  assert.equal(inTransit.sections[0].rows[0].inTransitQty, 1.15)
  const row = closed.sections[0].rows[0]
  assert.equal(row.inTransitQty, 0)
  assert.equal(row.transportLossQty, 1.15)
  assert.equal(row.deductedQty, 2.35)
  assert.equal(row.receivedQty, 1.2)
})

function fixture({ failAudit = false } = {}) {
  const queries = [], before = [{ product_id: 7, product_code: 'SYN-7', product_name: '合成商品', unit: '件', sale_price: '1.2345' }]
  let staged = [], saved = [], rolledBack = false, finalRows = before
  const conn = {
    async beginTransaction() {},
    async query(sql, params) {
      queries.push({ sql, params })
      if (sql.includes('FROM price_lists')) return [[{ id: 3, name: '合成价格表' }]]
      if (sql.includes('FROM price_list_items')) return [finalRows]
      if (sql.includes('FROM product_items')) return [[{ id: 7, code: 'SYN-7', name: '合成商品', unit: '件' }]]
      if (sql.includes('INSERT INTO price_list_items')) { finalRows = params[0].map(r => ({ product_id:r[1],product_code:r[2],product_name:r[3],unit:r[4],sale_price:Number(r[5]).toFixed(4) })); return [{ affectedRows:1 }] }
      if (sql.includes('DELETE FROM price_list_items')) { finalRows=[]; return [{ affectedRows:1 }] }
      if (sql.includes('FROM operation_requests')) return [[]]
      if (sql.includes('FROM document_operation_events')) return [[]]
      if (sql.includes('INSERT INTO document_operation_events')) { if (failAudit) throw new Error('audit write failed'); staged.push(params); return [{ insertId: 12 }] }
      if (sql.includes('INSERT INTO operation_requests')) return [{ insertId: 99 }]
      return [{ affectedRows: 1 }]
    },
    async commit() { saved = [...staged] }, async rollback() { staged = []; rolledBack = true }, release() {},
  }
  const pool = { query: conn.query.bind(conn), getConnection: async () => conn }
  return { conn, pool, queries, get saved() { return saved }, get rolledBack() { return rolledBack } }
}
test('价格表覆盖基于锁内旧集合并同事务保留四位单价差异与一次原因', async () => {
  const f = fixture(), svc = loadService('backend/src/modules/price-lists/price-lists.service.js', { '../../config/db': { pool: f.pool } })
  await svc.updateItems(3, [{ productId: 7, productCode: 'SYN-7', productName: '合成商品', unit: '件', salePrice: 1.2356 }], { operator: { userId: 6, realName: '合成操作人' }, changeReason: '调整报价' })
  assert.equal(f.saved.length, 1, 'effective business write must retain its change event in the same transaction')
  assert.ok(f.queries.find(q => q.sql.includes('FROM price_lists')).sql.includes('FOR UPDATE'), 'parent must serialize actual before-set')
  const audit = f.queries.find(q => q.sql.includes('INSERT INTO document_operation_events'))
  const payload = JSON.parse(audit.params.find(p => typeof p === 'string' && p.startsWith('{')))
  assert.equal(payload.reason, '调整报价')
  assert.equal(payload.rows[0].before.unitPrice, '1.2345')
  assert.equal(payload.rows[0].after.unitPrice, '1.2356')
})
test('整表覆盖遇到错误编号、缺价、非价格或越界，一行也不能删除或新增', async () => {
  const good = { productId: 7, salePrice: 2 }
  const badIds = [undefined, null, true, [7], '7e0', '0x7', '7.1', 0, -7, 7.1, Number.MAX_SAFE_INTEGER + 1]
  const badPrices = [undefined, null, true, false, [], [2], '', '  ', '0x10', '1e1', -1, '100000000', '99999999.99995']
  const examples = [
    ...badIds.map(id => [id, good]),
    ...badIds.map(productId => [3, { ...good, productId }]),
    ...badPrices.map(salePrice => [3, { ...good, salePrice }]),
  ]
  for (const [id, last] of examples) {
    const f = fixture()
    const svc = loadService('backend/src/modules/price-lists/price-lists.service.js', { '../../config/db': { pool: f.pool } })
    await assert.rejects(svc.updateItems(id, [good, last]), error => error.statusCode === 400, JSON.stringify([id, last]))
    assert.equal(f.saved.length, 0)
    assert.ok(!f.queries.some(q => /(?:DELETE FROM|INSERT INTO) price_list_items/.test(q.sql)))
  }
})
test('整表覆盖保留显式零价、非负小数文本、末行优先与空数组清空', async () => {
  for (const [items, expected] of [
    [[{ productId: 7, salePrice: 6 }, { productId: '7', salePrice: 0 }], 0],
    [[{ productId: 7, salePrice: '  .3400 ' }], 0.34],
    [[{ productId: 7, salePrice: '99999999.9999' }], 99999999.9999],
    [[], null],
  ]) {
    const f = fixture()
    const svc = loadService('backend/src/modules/price-lists/price-lists.service.js', { '../../config/db': { pool: f.pool } })
    await svc.updateItems('3', items)
    const insert = f.queries.find(q => q.sql.includes('INSERT INTO price_list_items'))
    assert.equal(f.queries.filter(q => q.sql.includes('DELETE FROM price_list_items')).length, 1)
    assert.equal(insert?.params[0].length ?? 0, expected == null ? 0 : 1)
    assert.equal(insert?.params[0][0][5] ?? null, expected)
  }
})
test('差异留痕失败使价格表业务事务回滚', async () => {
  const f = fixture({ failAudit: true }), svc = loadService('backend/src/modules/price-lists/price-lists.service.js', { '../../config/db': { pool: f.pool } })
  await assert.rejects(svc.updateItems(3, [{ productId: 7, salePrice: 2 }]), /audit write failed/)
  assert.equal(f.rolledBack, true); assert.equal(f.saved.length, 0)
})
test('普通与套件请求的选填原因保留且旧客户端可省略', () => {
  const contracts = require('../backend/src/modules/sale/sale.contracts')
  const ordinary = { customerId: 1, customerName: '合成', warehouseId: 1, warehouseName: '合成仓', items: [{ productId: 7, productCode: 'SYN-7', productName: '合成商品', unit: '件', quantity: 1, unitPrice: 1.2345 }], changeReason: '变更数量' }
  assert.equal(contracts.createSaleSchema.parse(ordinary).changeReason, '变更数量')
  const { changeReason, items, ...legacy } = ordinary
  assert.equal(contracts.createSaleSchema.safeParse({ ...legacy, items }).success, true)
  assert.equal(contracts.commercialCreateSaleSchema.parse({ ...legacy, commercialModel: 'kit-v1', commercialGroups: [{ kind: 'ordinary', lineKey: 'one', productId: 7, quantity: 1, unitPrice: 1.2345, priceSource: 'manual' }], changeReason }).changeReason, changeReason)
})

test('套件物理行重建ID不制造变更，但保留真实组件关系', () => {
  const f = fixture(), audit = loadService('backend/src/modules/document-activity/document-change-audit.js', { '../../config/db': { pool: f.pool } })
  const group = { lineKey:'kit-1',kind:'kit',kitVersionId:8,snapshotRevision:2,targetQty:1,unitPrice:9.1234,components:[{ productId:7,baseQty:2,requiredQty:2,referencePrice:1.2345,allocatedAmount:9.1234,saleItemId:12 }] }
  const after = { ...group,components:[{...group.components[0],saleItemId:19}] }
  assert.equal(audit.lineDiff([group],[after]).length,0)
  assert.equal(audit.canonicalLine(after).components[0].saleItemId,19)
})
test('无变化不写有效差异，零变更回执的同键异体仍拒绝', async () => {
  const f = fixture(), audit = loadService('backend/src/modules/document-activity/document-change-audit.js', { '../../config/db': { pool: f.pool } })
  await audit.appendChangeAudit(f.conn,{documentType:'sale',documentId:3,title:'编辑订单',before:[],after:[],context:{phase:'draft_edit'}})
  assert.equal(f.queries.filter(q => q.sql.includes('INSERT INTO document_operation_events')).length,0)
  const conn = { async query(sql) { return sql.includes('FROM operation_requests') ? [[{id:5,request_fingerprint:'previous-body'}]] : [[]] } }
  await assert.rejects(audit.assertChangeRequest(conn,{requestKey:'same-key',action:'sale.adjust.3',userId:6,payload:{quantity:2}}),e => e.code === 'CHANGE_REQUEST_CONFLICT')
})

test('批准改价的操作人是真实认证批准人，申请人单独留存', async () => {
  const f=fixture(), query=f.conn.query.bind(f.conn)
  f.conn.query=async (sql,params) => {
    if(sql.includes('FROM price_change_requests')) return [[{id:4,status:2,product_id:7,product_code:'SYN-7',product_name:'合成',price_type:'a',new_price:'2.3456',approval_id:31,applicant_id:5,applicant_name:'合成申请人',reason:'调整报价'}]]
    if(sql.includes('AS current_price')) return [[{current_price:'1.2345'}]]
    if(sql.includes('INSERT INTO product_price_history')) { f.queries.push({sql,params});return [{insertId:61}] }
    return query(sql,params)
  }
  const svc=loadService('backend/src/modules/price-change/price-change.service.js',{
    '../../config/db':{pool:f.pool},
    '../../utils/statusTransition':{lockStatusRow:async()=>({id:4,status:1,applicant_id:5}),compareAndSetStatus:async()=>{}},
    '../../engine/approvalEngine':{getActiveInstanceByBiz:async()=>({instance:{id:31,applicant_id:5}}),approveStep:async()=>({status:2})},
    '../../utils/selfApprove':{assertNotSelfApproval:async()=>{}},
  })
  await svc.approve(4,{userId:6,realName:'合成批准人'})
  const history=f.queries.find(q=>q.sql.includes('INSERT INTO product_price_history'))
  assert.equal(history.params[7],6)
  assert.equal(history.params[8],'合成批准人')
  const event=f.queries.find(q=>q.sql.includes('INSERT INTO document_operation_events'))
  assert.ok(event,'approval must retain actor roles and history references atomically')
  const payload=JSON.parse(event.params.find(p=>typeof p==='string'&&p.startsWith('{')))
  assert.equal(payload.actors.applicant.id,5);assert.equal(payload.actors.approver.id,6)
  assert.equal(payload.kind,'price_history_refs');assert.equal(payload.rows.length,0)
})

test('当前单据授权不泄露历史撤销仓的整条事件或未白名单字段', async () => {
  const payload={version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:'调整仓库',actors:{operator:{id:6,name:'合成操作人',role:'operator'}},rows:[{key:'product:7:1',action:'changed',before:{kind:'physical',warehouseId:1,productId:7,productName:'WITHDRAWN-SCOPE',quantity:'1.20',unitPrice:'1.2345',components:[]},after:{kind:'physical',warehouseId:2,productId:7,quantity:'1.20',unitPrice:'1.2345',components:[]}}],context:{phase:'draft_edit',unsafe:'DO-NOT-EXPOSE'}}
  const pool={query:async sql=>sql.includes('FROM document_operation_events') ? [[{id:8,title:'编辑订单',payload_version:1,payload_json:JSON.stringify(payload),createdAt:'2026-10-10'}]] : [[]]}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})},'../fulfillment/fulfillment.service':{events:async()=>[]}})
  const answer=await svc.getActivity('sale',3,{warehouseIds:[2]})
  assert.equal(JSON.stringify(answer).includes('WITHDRAWN-SCOPE'),false)
  assert.equal(JSON.stringify(answer).includes('DO-NOT-EXPOSE'),false)
  assert.equal(answer.events.length,0)
})

test('辅助单位四位微改保留八位基本保存价，不能被展示舍入吞掉', () => {
  const f=fixture(),audit=loadService('backend/src/modules/document-activity/document-change-audit.js',{'../../config/db':{pool:f.pool}})
  const old={id:10,product_id:7,warehouse_id:1,quantity:'5.00',unit:'件',entry_unit:'箱',entry_qty:'1.00',conversion_rate:'5',unit_price:'20.00002000',amount:'100.00'}
  const next={...old,id:11,unit_price:'20.00004000'}
  const diff=audit.lineDiff([old],[next])
  assert.equal(diff.length,1)
  assert.equal(diff[0].before.entryUnitPrice,'100.0001')
  assert.equal(diff[0].after.entryUnitPrice,'100.0002')
  assert.equal(diff[0].before.baseUnitPriceExact,'20.00002000')
  assert.equal(diff[0].after.baseUnitPriceExact,'20.00004000')
})


test('业务审计已处理或回放时只保留技术日志；守卫反向破坏必失败', async () => {
  async function run(transform) {
    const queries=[]
    const conn={beginTransaction:async()=>{},query:async (sql,params)=>{queries.push(sql);if(sql.includes('UPDATE operation_logs')){assert.match(sql,/document_change_handled=\?/);assert.equal(params[3],1)}return [{affectedRows:1}]},commit:async()=>{},rollback:async()=>{},release:()=>{}}
    const pool={query:async sql=>{queries.push(sql);return [{insertId:31}]},getConnection:async()=>conn}
    const middleware=loadService('backend/src/middleware/opLogger.js',{'../../config/db':{pool},'../utils/logger':{error:()=>{}}},transform)
    const req={method:'PUT',originalUrl:'/api/sale/3',path:'/api/sale/3',user:{userId:6,realName:'合成操作人'},body:{changeReason:'调整数量'}}
    let delivered
    const res={statusCode:200,json:body=>{delivered=body}}
    await new Promise((resolve,reject)=>middleware(req,res,error=>error ? reject(error) : resolve()))
    assert.equal(req.operationLogId,31)
    req.documentChangeHandled=true
    const response={success:true,data:{id:3},message:'更新成功'}
    res.json(response)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(delivered,response,'original response object must remain unchanged')
    assert.equal(queries.filter(sql=>sql.includes('INSERT INTO operation_logs')).length,1)
    assert.equal(queries.filter(sql=>sql.includes('UPDATE operation_logs')).length,1)
    return queries.filter(sql=>sql.includes('INSERT INTO document_operation_events')).length
  }
  assert.equal(await run(),0)
  const broken=await run((source,filename)=>filename.endsWith('/opLogger.js') ? source.replace('operation && req.documentChangeHandled !== true','operation') : source)
  assert.throws(()=>assert.equal(broken,0),assert.AssertionError,'removing handled guard must violate this regression')
})

test('销售损坏或未来版本差异不退回可能越界的旧摘要', async () => {
  const bad={version:1,kind:'line_changes',quantityScale:2,priceScale:4,rows:[{key:'broken',action:'changed',before:{kind:'physical',warehouseId:1,components:[null]},after:null}]}
  const pool={query:async sql=>sql.includes('FROM document_operation_events') ? [[{id:8,title:'编辑订单',description:'原摘要',payload_version:1,payload_json:JSON.stringify(bad),createdAt:'2026-10-10'}]] : [[]]}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})},'../fulfillment/fulfillment.service':{events:async()=>[]}})
  const answer=await svc.getActivity('sale',3,{warehouseIds:[1]})
  assert.equal(answer.events.length,0)
})

test('历史任务按实际来源批量授权，正文、摘要、关联业务事件一并受保护', async () => {
  const payload = context => ({version:1,kind:'line_changes',quantityScale:2,priceScale:4,rows:[],reason:'PRIVATE',actors:{operator:{id:6,name:'PRIVATE'}},context})
  const saved = (id, context) => ({id,document_type:'sale',document_id:3,title:'历史取消',description:`SUMMARY-${id}`,createdByName:`ACTOR-${id}`,payload_version:1,payload_json:JSON.stringify(payload(context))})
  const queries=[]
  const pool={query:async (sql,params)=>{
    queries.push([sql,params])
    if(sql.includes('FROM sale_order_adjustments')) return [[{id:31,sale_order_id:3,warehouse_task_id:12},{id:32,sale_order_id:99,warehouse_task_id:11}]]
    if(sql.includes('FROM warehouse_tasks')) return [[{id:11,sale_order_id:3,warehouse_id:1},{id:12,sale_order_id:3,warehouse_id:2},{id:13,sale_order_id:99,warehouse_id:1}]]
    if(sql.includes('FROM document_operation_events') && params[0]==='sale') return [[saved(1,{warehouseTaskIds:[11]}),saved(2,{warehouseTaskIds:[12],saleEventId:91}),saved(3,{warehouseTaskIds:[11,12]}),saved(4,{warehouseTaskIds:[999]}),saved(5,{warehouseTaskIds:'12'}),saved(6,{adjustmentId:31}),saved(7,{adjustmentId:32}),saved(8,{warehouseTaskIds:[13]}),saved(9,{warehouseTaskIds:[11],adjustmentId:31}),saved(10,{warehouseTaskIds:[12],saleEventId:'93'})]]
    return [[]]
  }}
  let projectedTasks
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[{id:91,title:'旧摘要',description:'B-SUMMARY'},{id:93,title:'旧摘要',description:'B-STRING-SUMMARY'},{id:92,title:'创建订单'}],tasks:[{taskId:11},{taskId:12},{taskId:999}]})},'./document-progress':{buildProgress:async(_type,_id,doc)=>{projectedTasks=doc.tasks;return {sections:[],events:[]}}},'../fulfillment/fulfillment.service':{events:async()=>[]}})
  const result=await svc.getActivity('sale',3,{warehouseIds:[1]})
  assert.deepEqual(Array.from(result.events.filter(e=>String(e.id).startsWith('operation')),e=>e.id),['operation-1'])
  assert.equal(JSON.stringify(result).includes('B-SUMMARY'),false,'隐藏审计不得从旧业务摘要漏回')
  assert.equal(JSON.stringify(result).includes('B-STRING-SUMMARY'),false,'字符串关联ID的旧摘要仍被审计替代，坏正文安全拒绝')
  assert.deepEqual(Array.from(projectedTasks,t=>t.taskId),[11])
  assert.equal(queries.filter(([sql])=>sql.includes('FROM warehouse_tasks')).length,1)
  assert.equal(queries.filter(([sql])=>sql.includes('FROM sale_order_adjustments')).length,1)
  assert.equal(JSON.stringify(result).includes('_scope'),false)
  const all=await svc.getActivity('sale',3,{warehouseIds:null})
  assert.deepEqual(Array.from(all.events.filter(e=>String(e.id).startsWith('operation')),e=>e.id).sort(),['operation-1','operation-2','operation-3','operation-6'].sort(),'管理员可读真实同单任务；缺失、错单和矛盾关联仍安全拒绝')
})

test('主档价格历史只记录数据库最终四位值，舍入无变化不造历史', async () => {
  const f=fixture(),query=f.conn.query.bind(f.conn)
  const old={id:7,code:'SYN-7',name:'合成商品',cost_price:'10.0000',sale_price:'1.2345',sale_price_a:'1.2345',sale_price_b:'2.0000',sale_price_c:'3.0000',sale_price_d:'4.0000',allow_decimal_qty:1,revision:1}
  let history=[]
  f.conn.query=async (sql,params)=>{
    if(sql.includes('FROM product_categories')) return [[{id:1}]]
    if(sql.includes('FROM product_items') && sql.includes('FOR UPDATE')) return [[old]]
    if(sql.startsWith('SELECT cost_price,sale_price_a')) return [[old]]
    if(sql.includes('INSERT INTO product_price_history')) { history=params[0];f.queries.push({sql,params});return [{insertId:61}] }
    if(sql.includes('SELECT id,price_type FROM product_price_history')) return [history.map((row,i)=>({id:61+i*2,price_type:row[3]}))]
    return query(sql,params)
  }
  f.pool.query=f.conn.query.bind(f.conn)
  const svc=loadService('backend/src/modules/products/products.service.js',{'../../config/db':{pool:f.pool},'../../utils/priceLevels':{loadPriceRates:async()=>({}),computeTierPrices:()=>({})}})
  await svc.update(7,{name:'合成商品',categoryId:1,unit:'件',costPrice:10,salePriceA:1.23451,salePriceB:2,salePriceC:3,salePriceD:4,revision:1},{userId:6,realName:'合成操作人'})
  assert.equal(history.length,0,'input rounding that leaves persisted price unchanged must not create effective history')
  assert.equal(f.saved.length,0)
})
test('审计公开叶子坏形状整条拒绝，正常小数字符串、空值与数组保留',async()=>{
  const shape=require('../backend/src/modules/document-activity/document-history-scope')
  const base={version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:null,actors:{operator:{id:6,name:'合成人员'}},context:{warehouseTaskIds:[11],priceHistoryIds:[]},rows:[{key:'x',action:'added',before:null,after:{kind:'physical',warehouseId:1,quantity:'1.25',unitPrice:'2.0001',components:[]}}]}
  assert.equal(shape.isKnownChangePayload(base),true)
  const mutations=[p=>p.actors.operator.name={requestFingerprint:'PRIVATE'},p=>p.context.phase={token:'PRIVATE'},p=>p.context.adjustmentNo=['PRIVATE'],p=>p.rows[0].after.productName={token:'PRIVATE'},p=>p.rows[0].after.components=[{productName:{token:'PRIVATE'}}],p=>p.context.priceHistoryIds=[{token:'PRIVATE'}]]
  for(const mutate of mutations){const bad=structuredClone(base);mutate(bad);assert.equal(shape.isKnownChangePayload(bad),false)}
  assert.equal(shape.rowsInScope(base,[1]),true)
  for(const warehouseId of [true,'1e0','01','1.0',null,undefined]) {
    const bad=structuredClone(base);bad.rows[0].after.warehouseId=warehouseId
    assert.equal(shape.rowsInScope(bad,[1]),false);assert.equal(shape.rowsInScope(bad,null),false)
  }
})
test('销售正文自称版本但数据库标记缺失不能回退摘要，真正旧NULL记录保留',async()=>{
  const marked={version:1,kind:'line_changes',quantityScale:2,priceScale:4,rows:[{key:'x',action:'changed',before:{kind:'physical',warehouseId:2,components:[]},after:{kind:'physical',warehouseId:1,components:[]}}],context:{phase:'draft_edit'}}
  const saved=[{id:1,payload_version:null,payload_json:JSON.stringify(marked),description:'PRIVATE-B-SUMMARY',createdByName:'PRIVATE-B-ACTOR'}, {id:2,payload_version:null,payload_json:JSON.stringify({warehouseTaskIds:[11]}),description:'LEGACY-ALLOWED'}, {id:3,payload_version:null,payload_json:JSON.stringify({...marked,version:2}),description:'PRIVATE-FUTURE-SUMMARY'}]
  const pool={query:async sql=>sql.includes('FROM document_operation_events') ? [saved] : sql.includes('FROM warehouse_tasks') ? [[{id:11,sale_order_id:3,warehouse_id:1}]] : [[]]}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})},'../fulfillment/fulfillment.service':{events:async()=>[]}})
  const answer=JSON.stringify(await svc.getActivity('sale',3,{warehouseIds:[1]}))
  assert.doesNotMatch(answer,/PRIVATE/);assert.match(answer,/LEGACY-ALLOWED/)
})


test('保留商业行减少辅助单位数量，当前换算量和原录入依据分开',()=>{
  const f=fixture(),audit=loadService('backend/src/modules/document-activity/document-change-audit.js',{'../../config/db':{pool:f.pool}})
  const old={lineKey:'ordinary-1',kind:'ordinary',targetQty:10,unitPrice:10,metadata:{entry:{entryUnit:'箱',entryQty:1,conversionRate:10,entryUnitPrice:100}},components:[{productId:7,unit:'件',baseQty:1,referencePrice:10,allocatedAmount:100}]}
  const next={...old,targetQty:5}
  const diff=audit.lineDiff([old],[next])
  assert.equal(diff[0].after.entryQty,'0.50')
  assert.equal(diff[0].after.originalEntryQty,'1.00')
  assert.equal(diff[0].after.entryQtyBasis,'current_conversion')
  const fractional=audit.canonicalLine({...next,targetQty:1,metadata:{entry:{entryUnit:'箱',entryQty:1,conversionRate:3}}})
  assert.equal(fractional.entryQty,null,'inexact two-digit quotient must not become a fictional entry quantity')
})

test('已处理请求日志持久排除旧兼容投影，旧NULL技术日志仍保留',async()=>{
  const payload={version:1,kind:'line_changes',quantityScale:2,priceScale:4,reason:null,rows:[],context:{},actors:{}}
  const pool={query:async sql=>{
    if(sql.includes('FROM document_operation_events')) return [[{id:8,title:'编辑订单',payload_version:1,payload_json:JSON.stringify(payload),createdAt:'2026-10-10'}]]
    if(sql.includes('FROM operation_logs')) return [sql.includes('COALESCE(l.document_change_handled,0)=0') ? [{id:11,method:'PUT',path:'/api/sale/3',status_code:200,user_name:'合成操作人',created_at:'2026-10-09'}] : [{id:9,method:'PUT',path:'/api/sale/3',status_code:200,user_name:'合成操作人',created_at:'2026-10-10'},{id:11,method:'PUT',path:'/api/sale/3',status_code:200,user_name:'合成操作人',created_at:'2026-10-09'}]]
    return [[]]
  }}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})},'../fulfillment/fulfillment.service':{events:async()=>[]}})
  const answer=await svc.getActivity('sale',3,{warehouseIds:[1]})
  assert.equal(answer.events.filter(e=>e.title==='修改单据').length,1,'only old unknown record stays visible')
})

test('坏价格引用v1在enrich与去重前降级，不把不明JSON发给客户端',async()=>{
  for(const bad of [{version:1,kind:'price_history_refs',quantityScale:2,priceScale:4,context:{priceHistoryIds:'bad'},rows:[]},{version:1,kind:'price_history_refs',quantityScale:2,priceScale:4,context:{priceHistoryIds:[]},rows:{bad:true}}]) {
    const pool={query:async sql=>sql.includes('FROM document_operation_events') ? [[{id:8,title:'修改价格',description:'原摘要',payload_version:1,payload_json:JSON.stringify(bad),createdAt:'2026-10-10'}]] : [[]]}
    const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})},'../fulfillment/fulfillment.service':{events:async()=>[]}})
    const answer=await svc.getActivity('product',7,{})
    assert.equal(answer.events[0].description,'原摘要');assert.equal(answer.events[0].payload,null)
  }
})


test('新请求键预查空集不加范围锁，避免独立单据在同索引间隙互阻',async()=>{
  const queries=[]
  const conn={query:async sql=>{queries.push(sql);return [[]]}}
  const audit=loadService('backend/src/modules/document-activity/document-change-audit.js',{'../../config/db':{pool:{}}})
  await audit.assertChangeRequest(conn,{requestKey:'brand-new-key',action:'sale.adjust.3',userId:6,payload:{quantity:2}})
  assert.equal(queries.length,1)
  assert.doesNotMatch(queries[0],/FOR\s+(?:SHARE|UPDATE)/i,'initial empty-range lookup must be nonlocking')
})

test('预查快照未见回执而begin迟到重复时，回放前按实际ID当前读拒异体',async()=>{
  const f=fixture(),query=f.conn.query.bind(f.conn)
  f.conn.query=async (sql,params)=>{
    if(sql.includes('FROM operation_requests') && sql.includes('WHERE id=')) return [[{id:99,request_fingerprint:'different-body'}]]
    return query(sql,params)
  }
  const svc=loadService('backend/src/modules/price-lists/price-lists.service.js',{'../../config/db':{pool:f.pool},'../../utils/operationRequest':{beginOperationRequest:async()=>({enabled:true,id:99,replay:true,responseData:null}),completeOperationRequest:async()=>{},creationFingerprint:()=> 'incoming-body'}})
  await assert.rejects(svc.updateItems(3,[{productId:7,salePrice:2}],{operator:{userId:6},requestKey:'late-key'}),error=>error.code==='CHANGE_REQUEST_CONFLICT')
})


test('实际回执主键校验保留新绑定、同体重放及旧NULL兼容，不在回放升级写锁',async()=>{
  const audit=loadService('backend/src/modules/document-activity/document-change-audit.js',{'../../config/db':{pool:{}}})
  for(const c of [{replay:false,stored:null,updates:1},{replay:true,stored:'same-body',updates:0},{replay:true,stored:null,updates:0}]) {
    const queries=[]
    const conn={query:async (sql,params)=>{queries.push({sql,params});if(sql.includes('FROM operation_requests'))return [[{id:21,request_fingerprint:c.stored}]];if(sql.includes('FROM document_operation_events'))return [[]];return [{affectedRows:1}]}}
    await audit.bindChangeRequest(conn,{enabled:true,id:21,replay:c.replay},'same-body')
    assert.match(queries[0].sql,/WHERE id=\? FOR SHARE$/)
    assert.deepEqual(Array.from(queries[0].params),[21])
    assert.equal(queries.filter(q=>q.sql.startsWith('UPDATE operation_requests')).length,c.updates)
  }
})


test('价格历史超过旧100分块边界仍只批读一次，保留全部记录与商品归属',async()=>{
  const history=Array.from({length:255},(_,index)=>({id:index+1,product_id:index===254 ? 8 : 7,product_code:'SYN-7',product_name:'合成商品',price_type:'a',old_price:'1.2345',new_price:'1.2346',created_at:'2026-10-10'}))
  const saved=Array.from({length:51},(_,index)=>({id:index+1,title:'修改商品价格',description:'变更5项价格',createdAt:'2026-10-10',payload_version:1,payload_json:JSON.stringify({version:1,kind:'price_history_refs',quantityScale:2,priceScale:4,reason:'合成理由',actors:{operator:{id:6,name:'合成操作人',role:'operator'}},rows:[],context:{productId:7,priceHistoryIds:Array.from({length:5},(_,n)=>index*5+n+1),unsafe:'DO-NOT-EXPOSE'}})}))
  const batches=[]
  const pool={query:async (sql,params)=>{
    if(sql.includes('FROM document_operation_events')) return [saved]
    if(sql.includes('FROM product_price_history') && sql.includes('id IN (?)')) {batches.push(params[0]);return [history.filter(row=>params[0].includes(row.id))]}
    if(sql.includes('FROM product_price_history'))return [history.filter(row=>row.product_id===7)]
    return [[]]
  }}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})}})
  const answer=await svc.getActivity('product',7,{})
  assert.equal(batches.length,1,'all history references must use one batched read, not query count proportional to history size')
  assert.equal(new Set(batches[0]).size,255)
  const events=answer.events.filter(event=>event.payload?.kind==='price_history_refs')
  assert.equal(events.length,51)
  assert.equal(events.reduce((sum,event)=>sum+event.payload.rows.length,0),254)
  assert.equal(events.flatMap(event=>event.payload.rows).some(row=>row.before.priceHistoryId===255),false,'another product history must not be attached')
  assert.equal(answer.events.some(event=>event.id.startsWith('price-history-')),false,'linked authority history must not be shown twice')
  assert.equal(JSON.stringify(answer).includes('DO-NOT-EXPOSE'),false)
})

test('无价格引用集合不发空IN查询，旧摘要仍可读',async()=>{
  let batchCount=0
  const pool={query:async sql=>{if(sql.includes('id IN (?)'))batchCount++;return [sql.includes('FROM document_operation_events') ? [{id:1,title:'旧摘要',description:'历史记录',createdAt:'2026-10-10'}] : []]}}
  const svc=loadService('backend/src/modules/document-activity/document-activity.service.js',{'../../config/db':{pool},'./document-registry':{loadDocument:async()=>({timeline:[],tasks:[]})},'./document-progress':{buildProgress:async()=>({sections:[],events:[]})}})
  const answer=await svc.getActivity('product',7,{})
  assert.equal(batchCount,0);assert.equal(answer.events[0].description,'历史记录')
})

function priceImportFixture({ fail = '', replay = null, rows = null } = {}) {
  const calls = [], state = { commits: 0, rollbacks: 0, releases: 0, parses: 0 }
  let items = []
  const conn = {
    beginTransaction: async () => {},
    commit: async () => { state.commits++ },
    rollback: async () => { state.rollbacks++ },
    release() { state.releases++ },
    async query(sql, params) {
      calls.push({ sql, params })
      if (fail && sql.includes(fail)) throw new Error('synthetic transaction fault')
      if (sql.includes('INSERT INTO operation_requests')) {
        if (replay) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })
        return [{ insertId: 41 }]
      }
      if (sql.includes('FROM operation_requests')) return [[{ id: 41, status: replay ? 1 : 0,
        request_fingerprint: replay?.fingerprint, response_json: replay?.response }]]
      if (sql.includes('FROM price_lists')) return [[{ id: 2 }, { id: 5 }]]
      if (sql.includes('FROM product_items')) return [[{ id: 7, code: 'SYN', name: '合成商品', unit: '件' }]]
      if (sql.includes('FROM price_list_items')) return [items]
      if (sql.includes('INSERT INTO price_list_items')) {
        const values = Array.isArray(params[0]) ? params[0] : [params]
        items = values.map(([list_id, product_id, product_code, product_name, unit, price]) =>
          ({ list_id, product_id, product_code, product_name, unit, sale_price: Number(price).toFixed(4) }))
      }
      return [{ affectedRows: 1 }]
    },
  }
  const pool = { query: conn.query, getConnection: async () => conn }
  const svc = loadService('backend/src/modules/import/import.service.js', {
    '../../config/db': { pool },
    './importBudget': { parseBudgetedRows: async (_, { entity, preserveRowNumbers }) => {
      assert.equal(entity, 'priceListItems')
      state.parses++
      if (rows) {
        state.preserveRowNumbers = preserveRowNumbers
        return [['表', '编码', '价格'], ...rows]
      }
      return [['表','编码','价格'],[5,'SYN',11],[2,'SYN',14],[5,'SYN',12.34567],[2,'PRIVATE',10]]
    } },
    '../../engine/containerEngine': {}, './import.stock-init': {}, './stockImportBatches': {},
  })
  const run = overrides => svc.importPriceListItems({
    fileBuffer: Buffer.from('synthetic workbook'), requestKey: 'price-import-example',
    operator: { userId: 8, realName: '合成导入人', operationLogId: 23 }, ...overrides,
  })
  return { calls, state, run, by: text => calls.filter(c => c.sql.includes(text)) }
}

test('价格表导入先锁父行、批量增量写，按表核对数据库终值与真实操作人，回执不存商品或价款', async () => {
  const f = priceImportFixture()
  const { data } = await f.run()
  assert.equal(data.success, 2)
  assert.equal(data.errors.length, 1)
  assert.match(data.errors[0], /^第5行.*PRIVATE/)
  assert.deepEqual(f.state, { commits: 1, rollbacks: 0, releases: 1, parses: 1 })
  const parent = f.by('FROM price_lists')[0]
  assert.match(parent.sql, /ORDER BY id(?: ASC)? FOR UPDATE/)
  assert.ok(f.calls.indexOf(parent) < f.calls.indexOf(f.by('FROM price_list_items')[0]))
  assert.equal(f.by('DELETE FROM price_list_items').length, 0)
  assert.equal(f.by('INSERT INTO price_list_items').length, 1)
  const audit = f.by('INSERT INTO document_operation_events')
  assert.equal(audit.length, 1)
  assert.equal(audit[0].params[0].length, 2)
  const row = audit[0].params[0].find(v => v[1] === 5)
  const payload = JSON.parse(row.find(v => typeof v === 'string' && v.startsWith('{')))
  assert.equal(row[2] ?? payload.context.operationLogId, 23)
  assert.equal(audit[0].params[0].filter(v => v[2] === 23).length, 1)
  assert.equal(payload.actors.operator.id, 8)
  assert.equal(payload.actors.operator.name, '合成导入人')
  assert.equal(payload.rows[0].after.unitPrice, '12.3457')
  const receipt = f.by('response_json =')[0]
  assert.doesNotMatch(receipt.params[1], /PRIVATE|SYN|12\.345|synthetic workbook/)
  const previous = { fingerprint: f.by('SET request_fingerprint')[0].params[0], response: receipt.params[1] }
  const duplicate = priceImportFixture({ replay: previous })
  assert.deepEqual(JSON.parse(JSON.stringify((await duplicate.run()).data)), JSON.parse(JSON.stringify(data)))
  assert.equal(duplicate.calls.filter(v => /price_lists|price_list_items|product_items|document_operation_events/.test(v.sql)).length, 0)
  const changed = priceImportFixture({ replay: previous })
  await assert.rejects(changed.run({ fileBuffer: Buffer.from('other order') }), e => e.code === 'CHANGE_REQUEST_CONFLICT')
  assert.equal(changed.by('INSERT INTO price_list_items').length, 0)
})

test('价表末行售价错误不回退到前一行，零价和合法十进制文本保留', async () => {
  for (const price of [0, '0', ' 12.34567 ', '.25']) {
    const f = priceImportFixture({ rows: [['2', 'SYN', 21], [2, ' SYN ', price]] })
    assert.equal((await f.run()).data.success, 1)
    assert.equal(f.by('INSERT INTO price_list_items')[0].params[0][0][5], Number(price))
  }
  for (const price of ['   ', true, false, new Date(0), '0x10', '1元', '=2+3', { formula: true }]) {
    const f = priceImportFixture({ rows: [[2, 'SYN', 21], [], ['', '', ''], ['2', 'SYN', price]] })
    const result = (await f.run()).data
    assert.equal(result.success, 0)
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /^第5行/)
    if (price === '=2+3' || price?.formula) assert.match(result.errors[0], /请粘贴为值/)
    assert.equal(f.by('INSERT INTO price_list_items').length, 0)
    assert.equal(f.by('INSERT INTO document_operation_events').length, 0)
    const replay = {
      fingerprint: f.by('SET request_fingerprint')[0].params[0],
      response: f.by('response_json =')[0].params[1],
    }
    const again = priceImportFixture({ rows: [[2, 'SYN', 21], [], ['', '', ''], ['2', 'SYN', price]], replay })
    assert.equal((await again.run()).data.errors[0], result.errors[0])
    assert.equal(again.by('FROM price_lists').length, 0)
  }
})

test('价表身份不猜测公式、布尔、日期、数值编码或非规范编号，残缺行报原位置', async () => {
  const rows = [
    [{ formula: true }, 'SYN', 1], [2, { formula: true }, 1],
    [2, 1, 3], [2, true, 3], [2, new Date(0), 3], [2, 12345678901234568000, 3],
    [true, 'SYN', 4], [new Date(0), 'SYN', 4], ['2e0', 'SYN', 4], ['9007199254740992', 'SYN', 4],
    ['', '', 0], ['', ' ', ''], [' 2 ', 'SYN', 0],
  ]
  const f = priceImportFixture({ rows })
  const { data } = await f.run()
  assert.equal(data.success, 1)
  assert.equal(data.errors.length, 11)
  for (let i = 0; i < 11; i++) {
    const reason = i < 2 ? /请粘贴为值/ : i < 6 ? /商品编码.*文本/ : i < 10 ? /价格表ID/ : /必填/
    assert.ok(data.errors[i].startsWith('第' + (i + 2) + '行'))
    assert.match(data.errors[i], reason)
  }
  assert.deepEqual(Array.from(f.by('FROM price_lists')[0].params[0]), [2])
  assert.deepEqual(Array.from(f.by('FROM product_items')[0].params[0]), ['SYN'])
  assert.equal(f.by('INSERT INTO price_list_items')[0].params[0].length, 1)
  assert.equal(f.state.preserveRowNumbers, true)
})

test('价格表导入任一业务写、差异记录、回执完成失败均回滚并归还连接', async () => {
  for (const fail of ['INSERT INTO price_list_items', 'INSERT INTO document_operation_events', 'response_json =']) {
    const f = priceImportFixture({ fail })
    await assert.rejects(f.run(), /synthetic transaction fault/)
    assert.deepEqual(f.state, { commits: 0, rollbacks: 1, releases: 1, parses: 1 })
  }
})

test('价格表导入对过长键或不明身份的有键请求在文件解析前拒绝', async () => {
  const f = priceImportFixture()
  await assert.rejects(f.run({ requestKey: 'x'.repeat(81) }), e => e.statusCode === 400)
  await assert.rejects(f.run({ operator: null }), e => e.statusCode === 401)
  assert.equal(f.state.parses, 0)
  assert.equal(f.calls.length, 0)
})

test('批量变更记录跳过等值，按一百条分批并沿用单条记录的正文与键', async () => {
  const { appendChangeAudit, appendChangeAudits } = loadService('backend/src/modules/document-activity/document-change-audit.js', { '../../config/db': { pool: {} } })
  const batch = []
  const db = { async query(sql, params) { batch.push({ sql, params }); return [{ insertId: 31 }] } }
  const entry = id => ({ documentType: 'price-list', documentId: id, title: '合成',
    operator: { userId: 7, realName: '合成' }, requestState: { id: 11 },
    before: [], after: [{ product_id: 8, sale_price: '10.0000' }] })
  const first = await appendChangeAudit(db, entry(1))
  assert.equal(first.id, 31)
  const equal = entry(2)
  equal.before = equal.after
  await appendChangeAudits(db, [equal])
  assert.equal(batch.length, 1)
  await appendChangeAudits(db, Array.from({ length: 101 }, (_, i) => entry(i + 1)))
  assert.deepEqual(batch.slice(1).map(x => x.params[0].length), [100, 1])
  const params = batch[1].params[0][0]
  assert.ok(params.includes(JSON.stringify(first.payload)))
  assert.ok(params.includes(first.key))
})

test('同次操作跨批导入多张价表只挂一次唯一日志列，后续记录保留同一操作来源', async () => {
  const { appendChangeAudits } = loadService('backend/src/modules/document-activity/document-change-audit.js', { '../../config/db': { pool: {} } })
  const rows = []
  const db = { async query(_sql, [values]) { rows.push(...values) } }
  const operator = { userId: 8, realName: '合成导入人', operationLogId: 91 }
  const changes = Array.from({ length: 102 }, (_, i) => ({
    documentType: 'price-list', documentId: i + 1, title: '合成', operator,
    after: i ? [{ product_id: 7, sale_price: '9.0000' }] : [],
  }))
  await appendChangeAudits(db, changes)
  assert.equal(rows.length, 101)
  assert.equal(rows.filter(row => row[2] != null).length, 1)
  for (const row of rows) {
    const payload = JSON.parse(row[8])
    assert.equal(row[2] ?? payload.context.operationLogId, 91)
    assert.equal(payload.actors.operator.id, 8)
  }
})

test('价格表上传沿用认证操作人和原请求键，正文中的同名字段不参与归属', async () => {
  let captured
  const ctrl = loadService('backend/src/modules/import/import.controller.js', {
    './import.stock-init': {},
    './import.service': { async importPriceListItems(input) {
      captured = input
      input.operator.changeAuditHandled = true
      return { data: { success: 1, errors: [] }, message: '合成成功' }
    } },
    '../../utils/response': { successResponse: (_res, data, message) => ({ data, message }) },
  })
  const req = {
    user: { userId: 17, realName: '合成操作人' }, operationLogId: 42, file: { buffer: Buffer.from('file') },
    headers: { 'idempotency-key': 'prior-import' }, body: { userId: 99, operationLogId: 73, requestKey: 'discard' },
  }
  const result = await ctrl.importPriceListItems(req, null, err => { throw err })
  assert.equal(result.message, '合成成功')
  assert.equal(captured.fileBuffer, req.file.buffer)
  assert.equal(captured.operator.userId, 17)
  assert.equal(captured.operator.operationLogId, 42)
  assert.equal(captured.requestKey, 'prior-import')
  assert.equal(req.documentChangeHandled, true)
})

test('价格表有键重放遇损坏回执不得误报成功，也不从当前商品和价格表重做', async () => {
  const first = priceImportFixture()
  await first.run()
  const fingerprint = first.by('SET request_fingerprint')[0].params[0]
  for (const response of ['{', '{"success":3,"errors":[[7,"product"]]}', '{"success":2,"errors":[[2,"other"]]}', '{"success":1,"errors":[[2,"list"],[2,"list"]]}']) {
    const f = priceImportFixture({ replay: { fingerprint, response } })
    await assert.rejects(f.run(), e => e.code === 'CHANGE_REQUEST_UNCONFIRMED')
    assert.equal(f.calls.filter(c => /price_list|product_items/.test(c.sql)).length, 0)
  }
})
