import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createModelCatalog } from '../src/model-catalog.js';
import { streamModelCompletion, callFastModel } from '../src/llm.js';
import { createAgentRuntime } from '../src/runtime.js';

const cfg = {baseUrl:'https://api.deepseek.com/v1',apiKey:randomUUID(),name:'test-flash'};
const actor = {id:19,username:'synthetic',permissions:['assistant.use'],warehouseIds:[]};
const item = {id:'test-flash',name:'Flash',client_metadata:{'deepseek-harness':{badge:{text:'1214'}}},internal:'private'};
const messages = [{role:'user',content:'测试'}];
const tools = [{type:'function',function:{name:'test'}}];

test('每次打开模型目录都重新取名，丢弃额外字段和重复项，刷新后旧编号不可发起请求',async()=>{
  let hits=0;
  const catalog=createModelCatalog(cfg,async(url,opts)=>{
    assert.equal(url,'https://api.deepseek.com/v1/models');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Bearer '+cfg.apiKey);
    hits++;
    return Response.json({data:[item,item,{id:'../not-model'},{id:'test-chat'},...(hits===1?[{id:'test-pro',name:'Pro'}]:[])]});
  });
  const result=await catalog.list();
  assert.deepEqual(result,{defaultId:'test-flash',items:[{id:item.id,name:'Flash',version:'1214'},{id:'test-pro',name:'Pro',version:''}]});
  assert.equal(await catalog.select('test-pro'),'test-pro');
  await assert.rejects(catalog.select('test-chat'),{code:'MODEL_UNAVAILABLE'});
  assert.equal(hits,1);
  await catalog.list();
  assert.equal(hits,2);
  await assert.rejects(catalog.select('test-pro'),{code:'MODEL_UNAVAILABLE'});
  await assert.rejects(catalog.select({id:item.id}),{code:'MODEL_UNAVAILABLE'});
});
test('模型选择限本次对话，撤权或不可用时在创建会话前拒绝，工具续跑和辅助任务按同一模型',async()=>{
  const catalog=createModelCatalog(cfg,async()=>Response.json({data:[item,{id:'test-pro'}]}));
  const calls=[];
  const runtime=createAgentRuntime({modelCatalog:catalog,fastLlmCall:async opts=>{calls.push(opts.model);return null},
    llmCall:async opts=>{calls.push(opts.model);return {content:'已核对',reasoningContent:'内部过程'}}});
  const run=(modelId,extra={})=>runtime.dispatch({actor,method:'POST',pathname:'/chat',body:{message:'你好',modelId},client:{},...extra});
  await assert.rejects(run('bad'),{code:'MODEL_UNAVAILABLE'});
  await assert.rejects(runtime.dispatch({actor:{...actor,permissions:[]},method:'GET',pathname:'/models'}),{status:403});
  assert.equal(calls.length,0);
  for (const key of ['test-pro','test-flash']) {
    const r=await run(key);
    assert.equal(r.message.reasoningContent,null);
    const detail=await runtime.dispatch({actor,method:'GET',pathname:'/sessions/'+r.session.id});
    assert.doesNotMatch(JSON.stringify(detail),/内部过程/);
  }
  assert.deepEqual(calls,['test-pro','test-pro','test-flash','test-flash']);
});
test('非官方地址不转交密钥取目录，异常不输出原始报文，旧选择不静默切换',async()=>{
  const other=createModelCatalog({...cfg,baseUrl:'https://api.deepseek.com.example.test'},async()=>assert.fail());
  assert.equal((await other.list()).items.length,1);
  await assert.rejects(other.select('test-pro'),{code:'MODEL_UNAVAILABLE'});
  for(const response of [new Response('private',{status:401}),Response.json({data:[]}),new Response('private')] ){
    const cat=createModelCatalog(cfg,async()=>response);
    await assert.rejects(cat.list(),e=>e.code==='MODEL_CATALOG_UNAVAILABLE'&&!e.message.includes('private'));
  }
});
test('官方低思考强度与辅助非思考分离，历史缺失时不伪造思考内容，其他服务保留原协议',async()=>{
  const bodies=[];
  const invoke={ ...cfg,model:cfg.name,messages,tools,fetchImpl:async (_url,opts)=>{
    bodies.push(JSON.parse(opts.body));
    return Response.json({choices:[{message:{content:'已核对'},finish_reason:'stop'}]});
  }};
  await streamModelCompletion(invoke);
  await callFastModel(invoke);
  await streamModelCompletion({...invoke,messages:[...messages,{role:'assistant',content:'部分数据已遮盖'},...messages]});
  await streamModelCompletion({...invoke,baseUrl:'https://other.example.invalid/v1'});
  assert.equal(bodies[0].reasoning_effort,'low');
  assert.equal(bodies[0].thinking.type,'enabled');
  assert.equal(bodies[0].temperature,undefined);
  assert.equal(bodies[1].thinking.type,'disabled');
  assert.equal(bodies[2].thinking.type,'disabled');
  assert.equal(bodies[3].thinking,undefined);
  assert.equal(bodies[3].temperature,0.2);
});

test('重试前遇到取消立即停止，官方鉴权错误不当作员工登录失效',async()=>{
  const options={...cfg,model:cfg.name,messages};
  await assert.rejects(streamModelCompletion({...options,fetchImpl:async()=>new Response('private',{status:401})}),
    e=>e.status===503 && e.code==='MODEL_UPSTREAM_ERROR' && !e.message.includes('private'));
  const ctrl=new AbortController();
  let attempts=0;
  await assert.rejects(streamModelCompletion({...options,signal:ctrl.signal,fetchImpl:async()=>{
    attempts++;
    setTimeout(()=>ctrl.abort(),5);
    return new Response('',{status:429});
  }}),{name:'AbortError'});
  assert.equal(attempts,1);
});

test('同一轮工具和后续问答携带原模型，模型切换只作用于新的输入，界面不含内部过程',async()=>{
  const catalog=createModelCatalog(cfg,async()=>Response.json({data:[item,{id:'test-pro'}]}));
  const calls=[];
  const runtime=createAgentRuntime({modelCatalog:catalog,fastLlmCall:async()=>null,
    llmCall:async opts=>{
      calls.push(opts.model);
      opts.onReasoningDelta('内部过程');
      return calls.length===1 ? {reasoningContent:'内部过程',toolCalls:[{
        id:'tc',type:'function',function:{name:'master__list',arguments:JSON.stringify({resource:'products',keyword:'模拟'})},
      }]} : {content:'已核实。',reasoningContent:'内部过程'};
    }});
  const events=[];
  const post=(modelId,sessionId)=>runtime.dispatch({actor:{...actor,permissions:['assistant.use','product.view']},
    method:'POST', pathname:sessionId?'/sessions/'+sessionId+'/turns':'/chat',
    body:{message:'请核对',modelId},client:{get:async()=>({list:[]})},emit:(name,evt)=>events.push({name,evt})});
  const one = await post('test-pro');
  assert.equal((await runtime.store.getLatestUserMessage(one.session.id,actor.id)).metadata.modelId,'test-pro');
  await post('test-flash',one.session.id);
  assert.deepEqual(calls,['test-pro','test-pro','test-flash']);
  assert.doesNotMatch(JSON.stringify(events),/内部过程/);
});
