// P2 回归测试：依托现有商品大/小分类树的知识库解析、批量分类导入、
// 小满 knowledge.search 检索权限与问答，以及知识+实时库存联动推理。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { FlowClient } from '../src/flow.js';
import { TaskStore } from '../src/tasks.js';
import { handleMessage } from '../src/agent.js';
import { runAgentPlanner } from '../src/planner.js';

const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const ExcelJS = backendRequire('exceljs');
const {
  chunkMarkdownText,
  parseUploadedFile,
  resolveCategoryByMajorMinor,
  parseCategoryImportWorkbook,
  buildCategoryImportTemplateBuffer,
} = backendRequire('./src/modules/knowledge/knowledge.parser');

const CATEGORIES = [
  { id: 1, name: '百隆', parentId: null, level: 1, status: 1, path: '' },
  { id: 2, name: '铰链', parentId: 1, level: 2, status: 1, path: '1' },
  { id: 3, name: '缓冲铰链', parentId: 2, level: 3, status: 1, path: '1/2' },
  { id: 10, name: '大一多', parentId: null, level: 1, status: 1, path: '' },
  { id: 11, name: '三节缓冲滑轨', parentId: 10, level: 2, status: 1, path: '10' },
];

test('知识库分类解析：支持大分类挂接、小分类精准匹配、路径匹配，拒绝不存在的野分类', () => {
  const majorOnly = resolveCategoryByMajorMinor(CATEGORIES, '百隆', '');
  assert.equal(majorOnly.scopeType, 'category');
  assert.equal(majorOnly.category.id, 1);

  const minorDirect = resolveCategoryByMajorMinor(CATEGORIES, '百隆', '缓冲铰链');
  assert.equal(minorDirect.category.id, 3);

  const minorPath = resolveCategoryByMajorMinor(CATEGORIES, '百隆', '铰链/缓冲铰链');
  assert.equal(minorPath.category.id, 3);

  const globalScope = resolveCategoryByMajorMinor(CATEGORIES, '', '');
  assert.equal(globalScope.scopeType, 'global');
  assert.equal(globalScope.category, null);

  const missingMajor = resolveCategoryByMajorMinor(CATEGORIES, '不存在的品牌', '');
  assert.match(missingMajor.error, /不存在/);

  const wrongParent = resolveCategoryByMajorMinor(CATEGORIES, '大一多', '缓冲铰链');
  assert.match(wrongParent.error, /未找到小分类/);
});

test('按大/小分类批量导入模板生成与解析：严守现有分类树，拒绝写死野分类', async () => {
  const tplBuf = await buildCategoryImportTemplateBuffer(CATEGORIES);
  const wbRead = new ExcelJS.Workbook();
  await wbRead.xlsx.load(tplBuf);
  assert.equal(wbRead.worksheets.length, 2);
  assert.match(wbRead.worksheets[1].name, /现有商品分类参考/);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('导入');
  ws.addRow(['大分类', '小分类', '知识类型', '知识标题', '知识内容', '标签']);
  ws.addRow(['百隆', '', '产品知识', '百隆通用品牌说明', '百隆全系阻尼铰链采用快装结构，支持免工具拆装。', '百隆,通用']);
  ws.addRow(['百隆', '缓冲铰链', '产品知识', '110度直弯配型指南', '直弯全盖适用16-19mm门板，常规配0mm十字底座。', '配型,底座']);
  ws.addRow(['未知大类', '', '产品知识', '错误分类行', '不应导入', '']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const { validEntries, errors } = await parseCategoryImportWorkbook('分类知识.xlsx', buf, CATEGORIES);
  assert.equal(validEntries.length, 2);
  assert.deepEqual(validEntries[0].categoryIds, [1]);
  assert.deepEqual(validEntries[1].categoryIds, [3]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].rowNo, 4);
  assert.match(errors[0].message, /不存在/);
});

test('文件解析与切块：Markdown 按标题切块、伪造魔数拦截', async () => {
  const md = '# 选型原则\n百隆铰链按门板遮盖分全盖/半盖/内嵌。\n\n# 底座配型\n常用 0mm、3mm 底座。';
  const parsed = await parseUploadedFile('百隆选型.md', Buffer.from(md, 'utf8'));
  assert.equal(parsed.parseStatus, 'ready');
  assert.equal(parsed.chunks.length, 2);
  assert.equal(parsed.chunks[0].heading, '选型原则');
  assert.equal(parsed.chunks[1].heading, '底座配型');

  assert.equal(chunkMarkdownText('# 标题\n内容').length, 1);
  await assert.rejects(
    () => parseUploadedFile('fake.pdf', Buffer.from('not-a-pdf', 'utf8')),
    err => err.code === 'KB_FILE_MAGIC_INVALID',
  );
});

test('小满知识库问答（K2-knowledge）与知识+实时库存联动推理', async t => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const ok = data => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data }));
    };
    if (url.pathname === '/api/knowledge/search') {
      return ok({
        query: url.searchParams.get('q') || '',
        matchedCategories: ['百隆', '百隆 / 铰链 / 缓冲铰链'],
        hits: [
          {
            chunkId: 11,
            documentId: 5,
            title: '百隆缓冲铰链选型与底座配型指南',
            docType: 'product_knowledge',
            scopeType: 'category',
            categories: [{ categoryId: 3, level: 3, name: '缓冲铰链', fullPath: '百隆 / 铰链 / 缓冲铰链' }],
            heading: '底座配型',
            snippet: '110度直弯全盖铰链常规配 0mm 十字快装底座，门板厚 16-19mm。',
            score: 6.5,
          },
        ],
        relatedProducts: [
          { productId: 51, code: 'P1001', name: '百隆110度直弯缓冲铰链', spec: '直弯/全盖', unit: '个', categoryPath: '百隆 / 铰链 / 缓冲铰链' },
        ],
      });
    }
    if (url.pathname === '/api/inventory/query-by-product') {
      return ok({ productId: 51, productName: '百隆110度直弯缓冲铰链', unit: '个', containers: [{ id: 1, warehouseId: 1, remainingQty: 88 }] });
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, message: 'nf' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));

  const client = new FlowClient(`http://127.0.0.1:${server.address().port}`, 'tok');
  const store = new TaskStore(null);
  const actor = {
    id: 1, username: 'sales_kb', realName: '张敏', roleId: 2, roleName: '销售',
    permissions: ['dashboard.view', 'knowledge.view', 'inventory.view', 'product.view'],
    warehouseIds: [1], unrestrictedWarehouseScope: false, isSuper: false,
  };

  // 直接知识库提问 → K2-knowledge 返回带分类引用和联动现有商品
  const out = await handleMessage(store, client, actor, '百隆 110 度直弯铰链配什么底座？', { parseIntent: async () => null });
  assert.equal(out.task.graph, 'K2-knowledge');
  assert.equal(out.task.state, 'DONE');
  assert.match(out.reply, /0mm 十字快装底座/);
  assert.match(out.reply, /P1001/);
  assert.equal(out.result.citations.length, 1);

  // 无 knowledge.view 权限拒绝
  const noKbActor = { ...actor, permissions: ['dashboard.view'] };
  const denied = await handleMessage(store, client, noKbActor, '查知识库：百隆铰链配型', { parseIntent: async () => null });
  assert.equal(denied.task.state, 'FAILED_FINAL');
  assert.match(denied.reply, /权限/);

  // 推理规划器联合调用 knowledge.search + inventory.query_by_product
  let step = 0;
  const planned = await runAgentPlanner({
    client,
    actor,
    text: '结合知识库帮我对比百隆直弯铰链的底座配型并看一仓现存',
    modelCall: async () => {
      step++;
      if (step === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'k1', function: { name: 'knowledge__search', arguments: JSON.stringify({ query: '百隆直弯铰链底座' }) } },
            { id: 'i1', function: { name: 'inventory__query_by_product', arguments: JSON.stringify({ productId: 51, warehouseId: 1 }) } },
          ],
        };
      }
      return {
        content: '结论：百隆 110 度直弯缓冲铰链（P1001）常规配 0mm 十字快装底座；当前一仓实存 88 个。',
        toolCalls: [],
      };
    },
  });
  assert.equal(planned.steps, 2);
  assert.equal(planned.facts.length, 2);
  assert.match(planned.reply, /0mm 十字快装底座/);
  assert.match(planned.reply, /88/);
});
