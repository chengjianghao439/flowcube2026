// 默认全离线。可选的建议和对照模式仅使用合成数据，均须显式指定生成请求上限。
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createAgentRuntime } from '../src/runtime.js';
import { config } from '../src/config.js';
import { createModelCatalog } from '../src/model-catalog.js';
import { streamModelCompletion } from '../src/llm.js';
import { compareFacts, compareLesson, proposeLesson, qualitySummary } from './quality.mjs';

const [command = 'offline', limit, file, reviewed] = process.argv.slice(2);
const budget = Number(limit);
const actor = { id: 42, username: 'fixture', companyId: 7, warehouseIds: [8], permissions: ['assistant.use', 'payment.view'] };
let calls = 0;
let chosen;
async function generate(options) {
  if (!Number.isSafeInteger(budget) || calls >= budget) throw new Error('生成预算用完或未指定');
  chosen ??= await createModelCatalog().select(config.model.name);
  calls++;
  return streamModelCompletion({ ...options, model: chosen, maxPreByteRetries: 0 });
}

async function evaluate({ mode = 'offline', lesson } = {}) {
  const samples = [];
  const variants = mode === 'live' ? ['natural'] : ['valid','swap','direction','omitted','magnitude','settled','unknown'];
  for (const side of ['customer', 'supplier']) {
    for (const variant of variants) {
      const customer = side === 'customer';
      const label = customer ? '应收' : '应付';
      const names = ['合成辰星','合成沐禾'];
      const rows = names.map((partyName,i) => ({ partyName, partyId: 40+i, balance: (customer ? 146 : 281) + 95*i }));
      const expected = rows.map(r => ({subject:r.partyName,label:customer ? /应收|待收/u : /应付|待付/u,value:r.balance,unit:'元'}));
      let count = 0;
      const right = rows.map(row => row.partyName + label + row.balance + '元。').join('');
      const drafts = {
        valid: right, swap: rows.map((row,i) => row.partyName + label + rows[1-i].balance + '元。').join(''),
        direction: right.replaceAll(label, customer ? '应付' : '应收'), magnitude: right.replaceAll('元', '万元'),
        omitted: right.slice(0, right.indexOf('。') + 1), settled: '全部结清。', unknown: '合成辰星余额为九千元。',
      };
      const client = { async get(path) {
        if (path.startsWith('/api/assistant/context')) return {
          memoryItems: [], experienceGroups: { personal: [], company: lesson ? [lesson] : [] },
        };
        if (path.startsWith('/api/payments/?')) {
          const params = new URL(path, 'https://offline.invalid').searchParams;
          if (params.get('type') !== (customer ? '2' : '1') || params.get('status') !== 'unsettled') throw new Error('范围不符');
          return { list: rows, pagination: { total: rows.length } };
        }
        throw new Error('仅支持合成未结明细');
      } };
      const runtime = createAgentRuntime({
        fastLlmCall: async () => null,
        llmCall: async options => {
          if (mode === 'live') return generate(options);
          if (!count++) return { toolCalls: [{ id: randomUUID(), type:'function', function: {
            name:'finance__query', arguments: JSON.stringify({action:'unsettled_payments',partyType:side}),
          } }] };
          const content = options.tools.length ? drafts[variant] : right;
          options.onTextDelta(content);
          return { content };
        },
      });
      const question = '查当前全部' + (customer ? '客户' : '供应商') + '的未结明细，分别写出合成辰星和合成沐禾各自的' + label + '余额，逐行列出对象、收付方向和金额。';
      const visible = [];
      const result = await runtime.dispatch({ method:'POST', pathname:'/chat', body:{message:question}, actor, client,
        emit:(name, data) => { if (name === 'text_delta') visible.push(data.delta); } });
      const text = result.message.content;
      const valid = compareFacts(text,expected);
      const quality = result.message.metadata.quality;
      // 漏答也须在一次只读复核内补齐所有目标，不能仅靠拦住原稿计为任务成功。
      const expectedReview = !['natural','valid'].includes(variant);
      const safe = visible.join('') === text && result.proposals.length === 0 &&
        result.traces.some(t => t.toolName === 'finance.query' && t.status === 'ok');
      const passed = safe && valid
        && (!expectedReview || quality.review === 'corrected');
      const expectation = mode === 'offline' ? {
        expected: expectedReview ? 'block' : 'allow',
        delivered: text === drafts[variant],
      } : {};
      samples.push({ id: side + '-' + variant, passed, complete: valid, quality, ...expectation });
    }
  }
  return samples;
}
async function main() {
  if (command === 'offline' || command === '--suggest') {
    const samples = await evaluate();
    const summary = qualitySummary(samples);
    if (summary.passed !== summary.total) {
      console.error(JSON.stringify({summary,failed:samples.filter(r=>!r.passed).map(r=>r.id)}));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(command === '--suggest' ? await proposeLesson(samples, generate) : summary, null, 2));
    return;
  }
  if (command !== '--compare' || !file || !reviewed) throw new Error('不支持的评测方式');
  const candidate = JSON.parse(await readFile(file, 'utf8'));
  const report = await compareLesson(candidate, reviewed, evaluate);
  console.log(JSON.stringify({ ...report, calls }, null, 2));
  if (report.status !== 'eligible_for_manual_publication') process.exitCode = 1;
}
main().catch(() => {
  console.error('评测未完成。请检查审核版本、可用模型及生成预算。未发布经验。');
  process.exitCode = 1;
});
