// 用本地时钟测量内存会话、模拟模型与合成业务数据的运行耗时，不连接网络。
// node agent/eval/run-offline-eval.mjs [本地待测 agent 目录]
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

globalThis.fetch = async () => { throw new Error('离线评测禁止网络访问'); };
const source = process.argv[2] ? pathToFileURL(resolve(process.argv[2], 'src') + '/') : new URL('../src/', import.meta.url);
const load = name => import(new URL(name + '.js', source));
const { createMemorySessionStore } = await load('store');
const { createR2Proposal, approveProposal, recoverProposal } = await load('policy');
const { runAgentLoop } = await load('loop');
const { streamModelCompletion } = await load('llm');
const { registry } = await load('tools');
const { estimateMessagesTokens } = await load('context');
const actor = { id: 42, username: 'fixture', isSuper: true, warehouseIds: null, permissions: [] };
const stockcheck = registry.get('stockcheck.create_draft');
const args = { warehouseId: 1, issueToPda: true };
const simulated = Array.from({ length: 64 }, (_, i) => ({ id: i + 1, name: '模拟仓' + (i + 1) }));
const twice = n => Math.round(100 * n) / 100;
const percentile = (rows, key, fraction) => twice(rows.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(fraction * rows.length) - 1]);
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

async function fixture() {
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id, title: '离线评测' });
  await store.appendMessage(session.id, actor.id, { role: 'user', content: '核对模拟仓库列表' });
  return { store, session, actor, registry, maxSteps: 2, maxConcurrentTools: 6, fastLlmCall: async () => null };
}

async function readTrial(keys) {
  const ctx = await fixture();
  const start = performance.now();
  let firstTextMs = null;
  let reads = 0;
  let requests = 0;
  let estimatedInput = 0;
  let estimatedOutput = 0;
  const res = await runAgentLoop({
    ...ctx,
    client: { async get(url) {
      if (!url.startsWith('/api/warehouses/')) throw new Error('意外读取');
      reads++;
      await new Promise(resolve => setImmediate(resolve));
      return simulated;
    } },
    llmCall: async ({ messages, tools, onTextDelta }) => {
      estimatedInput += estimateMessagesTokens(messages, tools);
      const output = ++requests === 1
        ? { content: '', toolCalls: keys.map((key, i) => call('w' + i, 'master__list', { resource: 'warehouses', keyword: key })) }
        : { content: '模拟仓库信息已查到。', toolCalls: [] };
      if (requests === 2) {
        const responses = messages.filter(m => m.role === 'tool');
        if (responses.length !== keys.length || !responses[0].content.includes('模拟仓64')) throw new Error('读取结果不完整');
        onTextDelta(output.content);
      }
      estimatedOutput += estimateMessagesTokens([{ content: output.content, tool_calls: output.toolCalls }]);
      return output;
    },
    emit: event => { if (event === 'text_delta') firstTextMs ??= performance.now() - start; },
  });
  return {
    firstTextMs, totalMs: performance.now() - start, modelRequests: requests, requestedTools: keys.length,
    reads, hits: res.traces.filter(t => t.cached).length, estimatedInput, estimatedOutput,
    ok: reads === new Set(keys).size && requests === 2 && firstTextMs != null && res.session.status === 'idle',
  };
}

const measurements = [];
for (const [name, keys] of [
  ['single', ['A']], ['parallel-identical', Array(6).fill('A')], ['parallel-distinct', ['A', 'B', 'C', 'D', 'E', 'F']],
]) {
  for (let i = 0; i < 3; i++) await readTrial(keys);
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(await readTrial(keys));
  const { modelRequests, requestedTools, reads, hits, estimatedInput, estimatedOutput } = rows[0];
  measurements.push({
    name, iterations: rows.length, ok: rows.every(r => r.ok), modelRequests, requestedTools, reads, hits,
    estimatedInput, estimatedOutput, firstTextMsP50: percentile(rows, 'firstTextMs', .5), firstTextMsP95: percentile(rows, 'firstTextMs', .95),
    totalMsP50: percentile(rows, 'totalMs', .5), totalMsP95: percentile(rows, 'totalMs', .95),
  });
}

const reliability = {};
for (const mode of ['intact', 'abort', 'empty', 'mismatch', 'denied']) {
  const ctx = await fixture();
  const keys = [];
  const lookups = [];
  const client = {
    async get(path) { return path.includes('warehouses') ? [simulated[0]] : { id: mode === 'mismatch' ? 77 : 7 }; },
    async post(_path, _body, { requestKey }) {
      keys.push(requestKey);
      if (mode === 'abort') throw Object.assign(new Error('请求已取消'), { name: 'AbortError' });
      if (mode === 'denied') throw Object.assign(new Error('权限已变化'), { status: 403, kind: 'auth' });
      return mode === 'empty' ? null : { id: 7 };
    },
    async requestStatus(key) { lookups.push(key); return { status: 'success', resourceId: 7, data: { id: 7 } }; },
  };
  const proposal = await createR2Proposal({ ...ctx, client, sessionId: ctx.session.id, args, tool: stockcheck });
  const params = { ...ctx, client, proposalId: proposal.id, revision: 1 };
  const initial = await approveProposal(params);
  const final = await recoverProposal(params);
  const uncertain = ['abort', 'empty'].includes(mode);
  reliability[mode] = keys.length === 1 && keys[0] === proposal.requestKey
    && initial.status === (uncertain ? 'result_unknown' : mode === 'denied' ? 'failed' : 'succeeded')
    && final.status === (mode === 'denied' ? 'failed' : 'succeeded')
    && (mode === 'denied' || final.proposal.verification.verified === (mode !== 'mismatch'))
    && (uncertain ? lookups.length === 1 && lookups[0] === keys[0] : !lookups.length);
}
for (const [mode, stream] of [
  ['sse-valid', 'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n'],
  ['sse-empty', 'data: [DONE]\n\n'],
  ['sse-broken', 'data: {"choices":[{"delta":{"content":"部分"}}]}\n\n'],
  ['sse-invalid', 'data: malformed\n\n'],
]) {
  try {
    const result = await streamModelCompletion({
      messages: [], baseUrl: 'http://fixture.invalid', model: 'mock', apiKey: randomUUID(),
      fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    });
    reliability[mode] = mode === 'sse-valid' && result.content === '好';
  } catch (err) {
    reliability[mode] = mode !== 'sse-valid' && /^MODEL_/.test(err.code);
  }
}
const ctx = await fixture();
const rejected = await runAgentLoop({
  ...ctx, client: {}, llmCall: async () => ({
    content: '', toolCalls: [call('t1', 'transfer__create_draft', { fromWarehouseId: 1, toWarehouseId: 1 })],
  }),
});
reliability.preflight = rejected.session.status === 'idle' && Boolean(rejected.message?.content) && !rejected.proposals.length;
const outcomes = [...measurements.map(m => m.ok), ...Object.values(reliability)];
console.log(JSON.stringify({
  mode: '本地合成，不含网络和推理耗时，Token 为仓内字符估算，次数及估算均为单轮',
  passed: outcomes.filter(Boolean).length, total: outcomes.length, measurements, reliability,
}, null, 2));
if (!outcomes.every(Boolean)) process.exitCode = 1;
