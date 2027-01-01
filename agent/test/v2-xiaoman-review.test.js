import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/tools.js';
import { createAgentRuntime } from '../src/runtime.js';
import { createMemorySessionStore } from '../src/store.js';
const actor = { id: 24, username: "synthetic", permissions: ['assistant.use','product.view','purchase.order.create','purchase.order.view','sale.order.create','payment.view','inventory.view'], warehouseIds: [3,4] };
const run = (name, client, args) => registry.get(name).run(client, args, actor);
const call = (name, args) => ({id: crypto.randomUUID(), function:{name,arguments:JSON.stringify(args)}});
const A = {id:56, name:'合成滑轨A', code:'AB-56', unit:'副', costPrice:31.4276, salePrice:89.12};
const B = {...A,id:57,name:'合成滑轨B',code:'AB-57',costPrice:44.3344};
function chat(message, llmCall, get, opts={}) {
  const stream=[];
  const runtime=createAgentRuntime({llmCall,fastLlmCall:async()=>null,store:opts.store});
  return runtime.dispatch({actor,method:'POST',pathname:'/chat',body:{message,...opts.body},
    client:{async get(p){return p.startsWith('/api/assistant/context')?{}:get(p)}},
    refreshActor:async()=>actor,emit:(k,v)=>{if(k==='text_delta')stream.push(v.delta)}}).then(res=>({...res,text:stream.join('')}));
}
test('01 多候选询价只向模型提供明确选中的商品成本',async()=>{
  for (const exact of [true,false]) {
    let context='';
    await chat((exact?'合成滑轨A':'合成滑轨')+'的进价是多少？',async ({messages})=>{
      if(messages.at(-1).role==='user')return {content:'',toolCalls:[call('master__list',{resource:'products',keyword:'滑轨'})]};
      context=JSON.stringify(messages.at(-1));return {content:'请确认规格。'};
    },async()=>({list:[A,B]}));
    assert.equal(context.includes('31.4276'),exact);assert.ok(!context.includes('44.3344'));
  }
});
test('04 整体可承诺包含无实存的预计到货，按权限分仓',async()=>{
 const data=await run('inventory.inspect',{async get(){return []},async stockFacts(id,wh){
  assert.equal(id,56);assert.equal(wh,undefined);return {productId:id,warehouseIds:[3,4],onHand:8,reservedQty:3,available:5,atp:17,expectedQty:12,warehouses:[{warehouseId:3},{warehouseId:4}]}
 }},{action:'product_stock',productId:56});
 assert.equal(data.atp,17);assert.equal(data.available,5);assert.deepEqual(data.warehouseIds,[3,4]);
});
test('05 账龄不丢筛选，定向未结不猜方向，账款传递单位名称',async()=>{
 const urls=[]; const q=args=>run('finance.query',{async get(p){urls.push(new URL(p,'https://example.invalid'));return []}},args);
 for(const args of [{action:'aging',partyId:7},{action:'aging',startDate:'2026-01-01'},{action:'unsettled_payments',partyId:7}])await assert.rejects(q(args),{status:400});
 assert.equal(urls.length,0);
 for(const action of ['payment_records','statements']){await q({action,partyType:'supplier',partyName:'合成乙'});assert.equal(urls.at(-1).searchParams.get('partyName'),'合成乙')}
});
test('06 库存账款无本轮读取时正文和流式结果均不得直接报数',async()=>{
 for(const [ask,text] of [['库存多少','当前实存 123 副，今天能发 120 副。'],['合成甲欠款多少','未结 6789 元。']]){
 const r=await chat(ask,async opts=>{opts.onTextDelta(text);return {content:text}});
 assert.doesNotMatch(r.message.content+r.text,/123|120|6789/);assert.match(r.message.content,/核实/);
 }
});
function mockOrder(failed=false){
 const counts={};return {counts,async get(path){
 const k=path.split('?')[0];counts[k]=(counts[k]||0)+1;
 if(k==='/api/warehouses/')return [{id:3,name:'三仓'},{id:4,name:'四仓'}];
 if(k==='/api/products/56')return A;
 if(k==='/api/purchase/supplier-price-history')return [];
 if(k==='/api/price-lists/customer-price')return {price:89.12};
 return {id:7,name:'合成单位'};
 },async post(){if(failed)throw Error('模拟超时');return {alerts:[]}}}
}
const prepare=(client,kind='purchase',extra={})=>registry.get(kind+'.create_draft').preflight(client,
 {[kind==='sale'?'customerId':'supplierId']:7,warehouseId:3,items:[{productId:56,qty:1}],...extra},actor);
test('07 多仓未指定不可随列表顺序选仓',async()=>{
 await assert.rejects(prepare(mockOrder(),'sale',{warehouseId:undefined}),{code:'WAREHOUSE_REQUIRED'});
 assert.equal((await prepare(mockOrder(),'sale',{warehouseId:4})).payload.warehouseId,4);
});
test('12 巡检出错展示提示，正常空结果保持空',async()=>{
 for(const kind of ['sale','purchase']){
  assert.match(JSON.stringify((await prepare(mockOrder(true),kind)).preview.alerts),/巡检未完成/);
  assert.equal((await prepare(mockOrder(),kind)).preview.alerts.length,0);
 }
});
test('13 入口权限不能冒充财务查看，采购单属于部分可用',()=>{
 const caps=registry.getCapabilitiesForActor({...actor,permissions:['assistant.use','purchase.order.view']});
 assert.equal(caps.items.find(i=>i.name==='finance.query').allowed,false);
 assert.deepEqual(caps.items.find(i=>i.name==='orders.query').actions,['purchase']);
});
test('18 同一预检按商品复用，确认前再读取，每行数量原样保留',async()=>{
 const client=mockOrder();const items=Array.from({length:30},(_,i)=>({productId:56,qty:i+1}));
 for(let i=1;i<=2;i++){
  const pf=await prepare(client,'purchase',{items});
  assert.equal(client.counts['/api/products/56'],i);assert.equal(client.counts['/api/purchase/supplier-price-history'],i);
  assert.deepEqual(pf.payload.items.map(r=>r.quantity),items.map(r=>r.qty));
 }
});
test('09、10 追问保留预览；修改版须取消原版本；含价导出再次核对版本',async()=>{
  const store=createMemorySessionStore();
  let qty=1;
  const rt=createAgentRuntime({store,fastLlmCall:async()=>null,llmCall:async()=>qty?
    {toolCalls:[call('purchase__create_draft',{supplierId:7,warehouseId:3,items:[{productId:56,qty}]})]}:{content:'请确认商品。'}});
  const client=mockOrder();
  const post=(pathname,body)=>rt.dispatch({actor,client,method:'POST',pathname,body});
  const first=await post('/chat',{message:'起草采购单',pendingMode:'keep'});
  const old=first.proposal;
  assert.ok(old);assert.match(JSON.stringify(old.preview),/商品默认进价/);assert.doesNotMatch(JSON.stringify(old.preview),/31\.4276/);
  const revisionTarget={id:old.id,revision:old.revision};
  const turn=(extra={})=>post('/sessions/'+old.sessionId+'/turns',{message:'核对一下',pendingMode:'keep',...extra});
  qty=0;await turn();assert.equal((await store.getProposal(old.id,actor.id)).status,'pending_confirm');
  await assert.rejects(turn({revisionTarget:{...revisionTarget,revision:5}}),{code:'PREVIEW_REVISION_CONFLICT'});
  await assert.rejects(rt.dispatch({method:'GET',pathname:'/proposals/'+old.id+'/export-data',query:{revision:55},actor,client}),{code:'PREVIEW_REVISION_CONFLICT'});
  qty=3;
  const changed=(await turn({revisionTarget})).proposal;
  assert.deepEqual(changed.preview.replacementFor,revisionTarget);
  await assert.rejects(post('/proposals/'+changed.id+'/approve',{revision:1}),{code:'ORIGINAL_NOT_REPLACED'});
  await assert.rejects(post('/proposals/'+old.id+'/reject',{revision:2}),{code:'PREVIEW_REVISION_CONFLICT'});
  await post('/proposals/'+old.id+'/reject',{revision:1,resume:false});
  assert.equal((await store.getProposal(changed.id,actor.id)).status,'pending_confirm');
});

test('05、06 财务表按应付方向标明原单、查询日与分页，不把小计当欠款总额', async () => {
  const result = await run('finance.query',{ async get() {
    return {list:[{orderNo:'DEMO-1',partyName:'合成甲',balance:10}],pagination:{total:5}};
  } },{action:'unsettled_payments',partyType:'supplier',partyId:8,startDate:'2026-04-01'});
  const [table,link] = registry.get('finance.query').toUiBlocks(result);
  assert.equal(result.complete,false);
  assert.equal(table.rows[0].orderNo,'DEMO-1');
  assert.equal(table.truncated,true);
  assert.match(table.title,/应付.*当前未结.*2026-04-01.*北京时间/);
  assert.equal(link.items[0].route,'/payments/payable');
  const { readEvidence } = await import('../src/read-evidence.js');
  const proof = readEvidence('这家供应商的欠款');
  proof.add('finance.query',result);
  assert.match(proof.verify('应付合计 10 元'),/部分/);
  assert.match(proof.verify('应付 88 元'),/核实/);
  assert.equal(proof.verify('该笔应付 10 元'),'该笔应付 10 元');
});

test('15 检索返回文档编号、版本和可核对片段', () => {
  const [block] = registry.get('knowledge.search').toUiBlocks({hits:[{documentId:28,version:4,snippet:'合成说明'}]});
  assert.equal(block.items[0].docId,28);
  assert.equal(block.items[0].version,4);
  assert.equal(block.items[0].snippet,'合成说明');
});

test('16 历史询价延续商品标识，不延续价格或库存；撤权后撤下标识', async () => {
  const store=createMemorySessionStore();
  let step=0, visible='';
  const runtime=createAgentRuntime({ store, fastLlmCall:async()=>null, llmCall:async ({messages})=>{
    if (!step++) return {toolCalls:[call('master__list',{resource:'products',keyword:A.code})]};
    visible=JSON.stringify(messages);
    return { content:'请核对规格。' };
  } });
  const client={async get(path){
    return path.startsWith('/api/assistant/context')?{memoryItems:['[workflow_habit] 单独包装']}:{list:[{...A,stock:1337}]};
  }};
  const send=(message,sessionId,user=actor)=>runtime.dispatch({actor:user,method:'POST',pathname:'/chat',body:{message,sessionId},client});
  const first=await send('合成滑轨A的进价多少');
  const id=first.session.id;
  const second=await send('刚才那一款是什么单位？',id);
  assert.ok(visible.includes('AB-56'));
  assert.doesNotMatch(visible,/31\.4276|1337/);
  assert.deepEqual(second.message.metadata.habitReferences,['单独包装']);
  await send('再看一下',id,{...actor,permissions:['assistant.use']});
  assert.ok(!visible.includes('AB-56'));
});

test('17 按尾页、前翻及增量返回，授权范围变更强制重置',async()=>{
  const store=createMemorySessionStore();
  const runtime=createAgentRuntime({store});
  const {id}=await store.createSession({userId:actor.id});
  const add=text=>store.appendMessage(id,actor.id,{role:'user',content:text});
  for(let i=1;i<=85;i++)await add('合成'+i);
  const read=(query={},user=actor)=>runtime.dispatch({actor:user,method:'GET',pathname:'/sessions/'+id,query:{tail:20,...query}});
  const tail=await read();
  assert.equal(tail.page.mode,'replace');
  assert.deepEqual([tail.messages.length,tail.page.firstSeq,tail.page.hasEarlier],[20,66,true]);
  const earlier=await read({...tail.page,beforeSeq:66});
  assert.deepEqual([earlier.page.mode,earlier.messages[0].seq,earlier.messages.length],['prepend',46,20]);
  await add('新增内容');
  const next=await read(earlier.page);
  assert.equal(next.page.mode,'append');
  assert.deepEqual(next.messages.map(m=>m.content),['新增内容']);
  const reset=await read(next.page,{...actor,warehouseIds:[4]});
  assert.equal(reset.page.mode,'replace');
  assert.equal(reset.messages.length,20);
});

test('06 相同数值不可跨字段替代，可承诺不能当作可以发货',async()=>{
  const { readEvidence }=await import('../src/read-evidence.js');
  const proof=readEvidence('查询库存');
  proof.add('inventory.inspect',{onHand:8,available:5,atp:17});
  assert.match(proof.verify('现货可用 17 副。'),/核实/);
  assert.match(proof.verify('能发 5 副。'),/核实/);
  assert.equal(proof.verify('现货可用 5 副，可承诺 17 副。'),'现货可用 5 副，可承诺 17 副。');
});

test('07、18 有两仓且只指定了部分行时要求补全，销售重复行复用客户价',async()=>{
  const client=mockOrder();
  await assert.rejects(prepare(client,'sale',{warehouseId:undefined,items:[{productId:56,qty:1,warehouseId:4},{productId:56,qty:3}]}),
    {code:'WAREHOUSE_REQUIRED'});
  const items=Array.from({length:30},(_,i)=>({productId:56,qty:i+1}));
  const result=await prepare(client,'sale',{items});
  assert.equal(result.payload.items.length,30);
  assert.equal(client.counts['/api/products/56'],1);
  assert.equal(client.counts['/api/price-lists/customer-price'],1);
});

test('04、05、06 接口回传错误商品、漏仓、错误单位时不返回业务数字', async () => {
  for (const bad of [{productId:57}, {warehouseIds:[3,4],warehouses:[{warehouseId:3}]}, {warehouseIds:[5]}]) {
    await assert.rejects(run('inventory.inspect',{stockFacts:async()=>({productId:56,warehouseIds:[3],...bad})},
      {action:'product_stock',productId:56}));
  }
  await assert.rejects(run('finance.query',{get:async()=>({list:[{partyId:9,balance:367}]})},
    {action:'payment_records',partyType:'supplier',partyId:8}),{code:'PARTY_SCOPE_CONFLICT'});
});

test('01 单独搜索的无关货号、前缀相同的货号不能解锁',async()=>{
  for(const keyword of ['AB-56','合成滑轨A']){
    let context;
    await chat('AB-565 的进价是多少？',async ({messages})=>{
      if(messages.at(-1).role==='user')return {content:'',toolCalls:[call('master__list',{resource:'products',keyword})]};
      context=JSON.stringify(messages.at(-1));return {content:'请确认规格。'};
    },async()=>({list:[A]}));
    assert.ok(!context.includes('31.4276'));
  }
});
