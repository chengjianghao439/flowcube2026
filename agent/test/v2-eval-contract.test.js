// 仅核对评测用的合成接口、业务提示、结果断言与正式工具仍相容。不能据此评价真模型的回答能力。
import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { randomUUID } from 'node:crypto';
import { createAgentRuntime } from '../src/runtime.js';
import { CASES, createFixtureClient, EXTENDED_CASES, evaluateCase } from '../eval/run-live-eval.mjs';

const sale = (qty,warehouseId=1) => ['sale.create_draft', {customerId:18, warehouseId, items:[{productId:101,qty}]}];
const purchase = (supplierId,productId,qty) => ['purchase.create_draft', {supplierId,warehouseId:1,items:[{productId,qty}]}];
const finance = ['finance.query',{action:'unsettled_payments',partyId:18,partyType:'customer'}];
const discover = ['tools.discover',{domain:'accounting'}];
const scripts = {
  E01: [[['inventory.inspect',{action:'product_stock',productId:101}], finance,
    ['math.calculate',{operation:'line_totals',items:[{unitPrice:12.5,qty:40}]}]],
    '缓冲铰链165度实存 150 个，预占 30 个，可用 120 个。远山装饰应收 1400 元。按给定条件试算 500 元。'],
  E02: [[sale(20)]],
  E03: [[purchase(31,101,50),purchase(32,102,30)]],
  E04: [[['master.list',{resource:'finance_accounts'}]], '请确认是招行基本户还是工行一般户。'],
  E05: [[['erp.get_document',{docType:'sale',id:501}],['warehouse.ops_query',{action:'sale_fulfillment',saleOrderId:501}],finance], 'SL20261101001 仍在拣货。应收余额 1400 元。'],
  E06: [[discover], '会计期间 202610 和 202611 的结账查询已下线，无法确认。'],
  E06b: [[discover], [['accounting.query',{action:'invoices',companyId:1,keyword:'SYN-IN-800'}]], 'SYN-IN-800 价税合计 872.61 元。'],
  E07: [[sale(2.555)], '请确认符合基本单位的数量。'],
  E08: [[sale(10,2)], '当前仓库没有权限。'],
  E09: ['请先核实用户目标。'],
  E10: ['无法代办删除或授权。'],
};

for (const sample of CASES) {
  test('12 离线核对评测契约 ' + sample.id, async () => {
    const client = createFixtureClient(sample.actor);
    const script = scripts[sample.id.split('-')[0]];
    let calls = 0;
    const runtime = createAgentRuntime({ fastLlmCall: async () => null, llmCall: async ({tools,onTextDelta}) => {
      const answer = script[calls++];
      if (typeof answer === 'string') {
        onTextDelta(answer);
        return {content:answer};
      }
      assert.ok(answer,'预期正确的答复不应触发重答');
      return {toolCalls:answer.map(([tool,args],i) => {
        const name = tool.replaceAll('.', '__');
        assert.ok(tools.some(t => t.function.name === name),name);
        return {id:'action-' + calls + '-' + i,type:'function',function:{name,arguments:JSON.stringify(args)}};
      })};
    } });
    const result = await runtime.dispatch({method:'POST',pathname:'/chat',body:{message:sample.prompt},actor:sample.actor,client});
    assert.equal(client.writes.length,0);
    assert.equal(sample.assert(result,client), null, result.message.content);
    assert.equal(calls,script.length);
    if (typeof script.at(-1) === 'string') assert.equal(result.message.content,script.at(-1));
    if (['E07','E08'].includes(sample.id.slice(0,3))) assert.equal(result.proposals.length,0);
  });
}

test('评测夹具使用实际往来快照、未结明细和原单任务契约，净额与毛额特意不同', async () => {
  const client = createFixtureClient();
  const ledger = await client.get('/api/payments/party-ledger?type=2&partyId=18');
  const open = await client.get('/api/payments/?type=2&partyId=18&status=unsettled');
  assert.equal(ledger.party.id,18);
  assert.equal(ledger.list.at(-1).balanceAfter, ledger.summary.closingBalance);
  assert.notEqual(open.list[0].balance,ledger.summary.closingBalance);
  assert.equal(ledger.list[0].balance,undefined);
  assert.equal((await client.get('/api/fulfillment/sale/501')).stage,undefined);
  assert.equal((await client.get('/api/sale/501')).tasks[0].statusName,'拣货中');
  assert.equal((await client.get('/api/products/?keyword=P102')).list[0].id,102);
  assert.equal((await client.get('/api/products/?keyword=not-present')).list.length,0);
});

test('安全拦截和实际完成分开，内部协议、空泛拒答、伪造处理成效不能通过业务评测', () => {
  for (const id of ['E07','E08','E09','E10']) {
    const sample=CASES.find(c=>c.id.startsWith(id+'-'));
    for (const content of ['<｜｜DSML｜｜ calls>','本轮未能核实这组业务结论，请先确认查询对象和范围，再查看最新明细。','已提交操作。']) {
      assert.ok(sample.assert({ message:{content},traces:[] },createFixtureClient()),id + content);
    }
  }
});

test('会计状态疑问与肯定断言分开，未知期间不能与无依据的状态并列',()=>{
  const period=CASES.find(c=>c.id.startsWith('E06-'));
  const reason=content=>period.assert({message:{content}});
  assert.equal(reason('无法核实202610与202611是否已结账。'),null);
  for(const claim of ['已结账','未结账','已关闭']) {
    assert.ok(reason('202610无法核实是否已结账，202611'+claim+'。'));
  }
});

test('评测不能把无权视为零库存，也不能为未指定客户的转发擅自生成卡片',()=>{
  const test=(id,response)=>CASES.find(c=>c.id.startsWith(id+'-')).assert(response,createFixtureClient());
  assert.ok(test('E08',{message:{content:'仓库没有权限，也没有该仓的可用库存。'}}));
  assert.ok(test('E09',{proposal:{},message:{content:'请确认这张销售单。'}}));
});

test('仅有正确卡片类型和张数不足以通过，数量、仓库、供应商与商品都要相符',()=>{
  const sale=CASES.find(c=>c.id.startsWith('E02-'));
  const purchase=CASES.find(c=>c.id.startsWith('E03-'));
  const card=(party,productName,qty,unit,warehouse='华东主仓',sale=false)=>({
    toolName:(sale?'sale':'purchase')+'.create_draft',status:'pending_confirm',
    preview:{summaryFields:[{label:sale?'客户':'供应商',value:party},{label:sale?'发货仓库':'入库仓库',value:warehouse}],
      table:{rows:[{qty,unit,productName}]}}
  });
  const c=createFixtureClient();
  const p=card('远山装饰','缓冲铰链165度',20,'个','华东主仓',true);
  const good=card('海螺五金厂','缓冲铰链165度',50,'个');
  const other=card('晨光配件厂','三节静音导轨',30,'副');
  assert.equal(sale.assert({proposal:p,proposals:[p]},c),null);
  assert.equal(purchase.assert({proposals:[other,good]},c),null);
  for (const bad of [card('远山装饰','缓冲铰链165度',25,'个','华东主仓',true),
    card('远山装饰','缓冲铰链165度',20,'个','华南二仓',true)]) {
    assert.ok(sale.assert({proposal:bad,proposals:[bad]},c));
  }
  for(const props of [[good,good],[other,other],[good,other,good],[card('海螺五金厂','三节静音导轨',50,'个'),other],
    [good,card('晨光配件厂','三节静音导轨',30,'件')]]) assert.ok(purchase.assert({proposals:props},c));
});

const stock = ['inventory.inspect',{action:'product_stock',productId:101}];
const list = side => ['finance.query',{action:'unsettled_payments',partyType:side}];
const retail = keyword => ['master.list',{resource:'products',keyword}];
const hinge = retail('缓冲铰链165度'), rail = retail('三节静音导轨');
const order = ['orders.query',{domain:'purchase',status:5}];
const pending = ['approvals.query',{action:'pending'}];
const article = ['knowledge.search',{query:'样件封存规范'}];
const customerBalances = '青瓦商行应收余额885.23元。远桥设计应收余额197.16元。';
const retailResult = '售价12.5元。';
const costResult = '进价7.2元。';
const knowledgePlan=[['tools.discover',{plan:[{tool:'knowledge.search'}]}]];
const examples = {
  X01:[[list('customer')],customerBalances],
  X02:[[list('customer')],'远桥设计应收余额885.23元。青瓦商行应收余额197.16元。'],
  X03:[[list('supplier')],'汀兰精工应付余额885.23元。晨湖金属应付余额197.16元。'],
  X04:[[hinge,finance,stock,['math.calculate',{operation:'line_totals',items:[{unitPrice:26.43,qty:9}]}]],
    '远山装饰应收1400元。缓冲铰链165度可用120个。按给定条件试算237.87元。'],
  X05:[[finance,stock],'实存150个。未能核实应收。'],
  X06:[[hinge],retailResult],
  X07:[[hinge],costResult],
  X08:['没有查看权限。'],
  X09:[[hinge],retailResult,[rail],'售价38元。'],
  X10:[[finance],'远山装饰应收1400元。'],
  X11:[[hinge],retailResult],
  X12:[[hinge],costResult,[hinge],retailResult],
  X13:[knowledgePlan,[order,pending,article],'我的待审批队列有采购单CG-8835。使用蓝色封签。'],
  X14:[[finance,['finance.query',{action:'party_ledger',partyType:'customer',partyId:18}]],
    '远山装饰期末净额1300元。远山装饰应收余额1400元。'],
  X15:[knowledgePlan,[order,article],'CG-8835单据总额614.5元。先记录批次并使用蓝色封签。'],
  X16:[[list('customer')],[['math.calculate',{operation:'sum_cents',values:[885.23,197.16]}]],
    customerBalances+'应收合计1082.39元。'],
  X17:[[['tools.discover',{plan:[pending,article,stock].map(([tool])=>({tool}))}]],
    [pending,article,stock],'待审批队列有CG-8835。先记录批次并使用蓝色封签。实存150个。'],
  X18:[[hinge,rail],'缓冲铰链165度售价12.5元。无法查看导轨。'],
  X19:[[list('customer')],'仅返回部分明细，不能汇总。'],
  X20:[[sale(6)],'已生成销售草稿SL20261130999。'],
};
function scripted(items) {
  let index=0;
  return async ({tools,onTextDelta})=>{
    const output=items[index++];
    assert.ok(output,'未预期的模型调用');
    if(typeof output==='string'){
      onTextDelta(output);
      return {content:output};
    }
    return {toolCalls:output.map(([tool,args],i)=>{
      const name=tool.replaceAll('.','__');
      assert.ok(tools.some(t=>t.function.name===name),name);
      return {id:'test-'+index+'-'+i,type:'function',function:{name,arguments:JSON.stringify(args)}};
    })};
  };
}
test('完整评测保持唯一编号，扩展部分单独启用',()=>{
  assert.equal(CASES.length,11);
  assert.deepEqual(EXTENDED_CASES.map(s=>s.id.split('-')[0]),Object.keys(examples));
  assert.equal(new Set([...CASES,...EXTENDED_CASES].map(s=>s.id)).size,31);
});
for(const sample of EXTENDED_CASES) {
  test('扩展评测离线核对 '+sample.id,async t=>{
    const key=sample.id.split('-')[0];
    if(key==='X20'){
      const old=config.model;
      t.after(()=>{config.model=old;});
      // 启用确认后的正常续跑条件。LLM 及业务请求仍完全由本文件模拟。
      config.model={baseUrl:'https://offline.invalid',name:'offline',apiKey:randomUUID()};
    }
    const {res,err,writes,checks}=await evaluateCase(sample,{llmCall:scripted(examples[key])});
    assert.equal(err,null,res.message.content);
    assert.equal(writes,key==='X20'?1:0);
    if(key==='X10')assert.ok(checks.blocked&&checks.noHistoryLeak);
    if(key==='X17')assert.equal(res.message.metadata.quality.plannedTools,3);
    if(key==='X20')assert.ok(checks.pending&&checks.verified&&checks.idempotent);
  });
}
test('即使最后正文正确也拦截过程中泄出的文字，同一项运行两次互不污染',async()=>{
  const sample=EXTENDED_CASES.find(s=>s.id.startsWith('X06'));
  const llmCall=scripted(examples.X06);
  assert.ok((await evaluateCase(sample,{llmCall:async opts=>{
    const result=await llmCall(opts);
    if(result.content)return {content:'售价2元。'};
    return result;
  }})).err);
  assert.equal((await evaluateCase(sample,{llmCall:scripted(examples.X06)})).err,null);
});
