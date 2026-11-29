// 小满 6 项体验升级专项测试：
// 1. 个人习惯（默认仓库/客户简称/商品简称）自动应用到高频规则图并严守仓库范围；
// 2. 查询类连续追问（换时间/按天月/跨图查库存）+ 规划器多轮历史上下文；
// 3. 交易明细与经营分析多命中商品/客户返回可点选候选并在 choiceId 后完成查询；
// 4. 手工采购草稿对话改量/改价/改仓 + 作废；
// 5. 多轮 turns 持久化回放 + 批量清空已完成记录 + onProgress 进度回调。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TaskStore } from '../src/tasks.js';
import { handleMessage, cancelDraftTask, deleteCompletedTasks } from '../src/agent.js';
import { createAgentRuntime } from '../src/runtime.js';
import { safeTaskView } from '../src/task-access.js';

const ACTOR = {
  id: 301,
  username: 'xm_upgrade_tester',
  realName: '小满测试员',
  permissions: [
    'assistant.use', 'inventory.view', 'dashboard.view', 'product.view', 'warehouse.view',
    'sale.order.view', 'sale.order.create', 'customer.view', 'price.list.view',
    'purchase.order.view', 'purchase.order.create', 'supplier.view', 'report.view',
  ],
  warehouseIds: [1, 2],
};

function makeMockClient({ memories = [], multiProductSearch = false } = {}) {
  const calls = [];
  return {
    calls,
    get: async (path) => {
      calls.push(path);
      if (path.startsWith('/api/assistant/context')) {
        return { memoryItems: memories, experienceItems: [] };
      }
      if (path.startsWith('/api/warehouses')) {
        return { list: [{ id: 1, name: '一仓' }, { id: 2, name: '二仓' }] };
      }
      if (path.startsWith('/api/search')) {
        const q = decodeURIComponent((path.split('q=')[1] || '').split('&')[0] || '');
        const rows = [];
        if (q.includes('宏达橱柜')) rows.push({ id: 11, type: 'customer', title: '宏达橱柜有限公司' });
        if (q.includes('大一多五金厂')) rows.push({ id: 21, type: 'supplier', title: '大一多五金厂' });
        if (multiProductSearch && q === '铰链') {
          rows.push(
            { id: 1, type: 'product', title: '百隆快装阻尼铰链直弯', subtitle: 'BL-71B3550' },
            { id: 2, type: 'product', title: '百隆快装阻尼铰链中弯', subtitle: 'BL-71B3650' },
          );
        } else {
          if (q.includes('百隆') || q.includes('直弯')) rows.push({ id: 1, type: 'product', title: '百隆快装阻尼铰链直弯', subtitle: 'BL-71B3550' });
          if (q.includes('滑轨')) rows.push({ id: 3, type: 'product', title: '大一多三节阻尼滑轨', subtitle: 'DYD-450-3S' });
        }
        return rows;
      }
      if (path.startsWith('/api/inventory/stock')) {
        return { list: [{ productId: 1, warehouseId: 1, quantity: 120, reserved: 10, available: 110, productCode: 'BL-71B3550', unit: '个' }] };
      }
      if (path.startsWith('/api/inventory/query-by-product')) {
        return { totalQty: 120, containers: [{ barcode: 'CTN-01', locationCode: 'A-01', remainingQty: 120 }] };
      }
      if (path.startsWith('/api/inventory/containers')) {
        return { list: [{ barcode: 'CTN-01', locationCode: 'A-01', remainingQty: 120 }] };
      }
      if (path === '/api/products/1') {
        return { id: 1, code: 'BL-71B3550', name: '百隆快装阻尼铰链直弯', unit: '个', allowDecimalQty: false, costPrice: 14.5 };
      }
      if (path === '/api/products/2') {
        return { id: 2, code: 'BL-71B3650', name: '百隆快装阻尼铰链中弯', unit: '个', allowDecimalQty: false, costPrice: 15.5 };
      }
      if (path === '/api/products/3') {
        return { id: 3, code: 'DYD-450-3S', name: '大一多三节阻尼滑轨', unit: '个', allowDecimalQty: false, costPrice: 18 };
      }
      if (path === '/api/customers/11') {
        return { id: 11, name: '宏达橱柜有限公司', priceLevel: 'A', creditLimit: null };
      }
      if (path.startsWith('/api/price-lists/customer-price')) {
        return { salePrice: 22, priceLevel: 'A', source: 'price_list' };
      }
      if (path.startsWith('/api/purchase/supplier-price-history')) {
        return { history: [{ unitPrice: 18, orderNo: 'PC20261101001', orderDate: '2026-11-01' }] };
      }
      if (path.startsWith('/api/reports/sale-trade')) {
        return {
          direction: 'sale',
          summary: { orderCount: 2, lineCount: 2, partyCount: 1, productCount: 1, totalQty: 25, completedQty: 20, totalAmount: 550, completedAmount: 440 },
          byParty: [{ partyId: 11, partyName: '宏达橱柜有限公司', orderCount: 2, totalQty: 25, completedQty: 20, totalAmount: 550, lastDate: '2026-11-29' }],
          byProduct: [{ productId: 1, productCode: 'BL-71B3550', productName: '百隆快装阻尼铰链直弯', unit: '个', orderCount: 2, totalQty: 25, completedQty: 20, totalAmount: 550 }],
          byDay: [{ day: '2026-11-29', orderCount: 2, totalQty: 25, completedQty: 20, totalAmount: 550 }],
          byMonth: [{ month: '2026-11', orderCount: 2, totalQty: 25, completedQty: 20, totalAmount: 550 }],
          details: [],
        };
      }
      if (path.startsWith('/api/reports/purchase-price-trend')) {
        return [{ month: '2026-11', avgPrice: 14.5, orderCount: 3 }];
      }
      throw new Error(`unexpected GET ${path}`);
    },
  };
}

test('1. 个人习惯自动应用：默认仓库生效于查库存与手工采购，客户/商品简称生效于销售草稿', async () => {
  const store = new TaskStore(null);
  const client = makeMockClient({
    memories: [
      { category: 'default_warehouse', content: '默认常用仓库：一仓', structuredValue: { warehouseId: 1, warehouseName: '一仓' }, isActive: true, outOfScope: false },
      { category: 'customer_alias', content: '我平时说的「宏达」指宏达橱柜有限公司', structuredValue: { alias: '宏达', target: '宏达橱柜有限公司' }, isActive: true, outOfScope: false },
      { category: 'product_alias', content: '「直弯」指百隆快装阻尼铰链直弯', structuredValue: { alias: '直弯', target: '百隆快装阻尼铰链直弯' }, isActive: true, outOfScope: false },
    ],
  });

  // 查库存：未写仓库 + 用简称「直弯」 -> 自动走一仓 + 百隆快装阻尼铰链直弯
  const inv = await handleMessage(store, client, ACTOR, '查直弯库存', { parseIntent: async () => null });
  assert.equal(inv.task.state, 'DONE');
  assert.equal(inv.result.warehouseId, 1);
  assert.match(inv.reply, /已按个人习惯应用/);
  assert.match(inv.reply, /默认仓库「一仓」/);
  assert.match(inv.reply, /商品简称「直弯」/);

  // 销售草稿：用客户简称「宏达」+ 商品简称「直弯」
  const sale = await handleMessage(store, client, ACTOR, '给宏达开单，直弯 5 个', { parseIntent: async () => null });
  assert.equal(sale.task.state, 'AWAITING_CONFIRM');
  assert.equal(sale.preview.customer.name, '宏达橱柜有限公司');
  assert.equal(sale.preview.lines[0].productName, '百隆快装阻尼铰链直弯');
  assert.match(sale.reply, /客户简称「宏达」/);

  // 手工采购草稿：未写仓库时自动采用默认仓库「一仓」，不需二次选仓
  const pur = await handleMessage(store, client, ACTOR, '找大一多五金厂采购大一多三节阻尼滑轨10个', { parseIntent: async () => null });
  assert.equal(pur.task.state, 'AWAITING_CONFIRM');
  assert.equal(pur.preview.warehouseName, '一仓');
  assert.match(pur.reply, /默认仓库「一仓」/);

  // 越权保护：若默认仓库不在 actor.warehouseIds，则绝不越仓应用
  const restrictedActor = { ...ACTOR, warehouseIds: [2] };
  const purRestricted = await handleMessage(store, client, restrictedActor, '找大一多五金厂采购大一多三节阻尼滑轨10个', { parseIntent: async () => null });
  assert.equal(purRestricted.preview.warehouseName, '二仓');
});

test('2 & 3. 交易明细与进价趋势多命中出可点击候选按钮，点选后完成查询并支持连续追问', async () => {
  const store = new TaskStore(null);
  const client = makeMockClient({ multiProductSearch: true });

  // 交易明细多命中 -> DISAMBIGUATING + candidates
  const tradeAmb = await handleMessage(store, client, ACTOR, '铰链卖了多少', { parseIntent: async () => null });
  assert.equal(tradeAmb.task.state, 'DISAMBIGUATING');
  assert.equal(tradeAmb.candidates.length, 2);

  // 点击第一个候选 -> DONE 并带出结果与导出
  const tradeDone = await handleMessage(store, client, ACTOR, '选择百隆快装阻尼铰链直弯', {
    taskId: tradeAmb.task.id,
    choiceId: 1,
    parseIntent: async () => null,
  });
  assert.equal(tradeDone.task.state, 'DONE');
  assert.equal(tradeDone.result.productId, 1);
  assert.equal(tradeDone.result.exports[0].path, '/export/sale-trade');

  // 连续追问 1：按天展开
  const dayFollow = await handleMessage(store, client, ACTOR, '按天看看', {
    taskId: tradeDone.task.id,
    parseIntent: async () => null,
  });
  assert.equal(dayFollow.task.graph, 'Q-trade-stats');
  assert.equal(dayFollow.result.granularity, 'day');
  assert.equal(dayFollow.result.productId, 1);

  // 连续追问 2：跨图追问库存
  const stockFollow = await handleMessage(store, client, ACTOR, '顺便查下它库存', {
    taskId: dayFollow.task.id,
    parseIntent: async () => null,
  });
  assert.equal(stockFollow.task.graph, 'A-inventory');
  assert.equal(stockFollow.task.state, 'DONE');
  assert.equal(stockFollow.result.productId, 1);

  // 进价趋势多命中 -> DISAMBIGUATING + candidates -> 点选完成
  const trendAmb = await handleMessage(store, client, ACTOR, '铰链历史进价趋势', { parseIntent: async () => null });
  assert.equal(trendAmb.task.state, 'DISAMBIGUATING');
  assert.equal(trendAmb.candidates.length, 2);

  const trendDone = await handleMessage(store, client, ACTOR, '选择百隆快装阻尼铰链直弯', {
    taskId: trendAmb.task.id,
    choiceId: 1,
    parseIntent: async () => null,
  });
  assert.equal(trendDone.task.state, 'DONE');
  assert.equal(trendDone.result.productId, 1);
  assert.equal(trendDone.result.rows.length, 1);
});

test('4. 手工采购草稿支持对话改数量/改单价/改仓库并推进版本，支持按钮作废', async () => {
  const store = new TaskStore(null);
  const client = makeMockClient();

  const created = await handleMessage(store, client, ACTOR, '找大一多五金厂采购大一多三节阻尼滑轨10个，发到一仓', { parseIntent: async () => null });
  assert.equal(created.task.state, 'AWAITING_CONFIRM');
  assert.equal(created.task.revision, 1);
  assert.equal(created.preview.lines[0].qty, 10);

  const qtyEdited = await handleMessage(store, client, ACTOR, '把数量改成 20 个', { taskId: created.task.id, parseIntent: async () => null });
  assert.equal(qtyEdited.task.revision, 2);
  assert.equal(qtyEdited.preview.lines[0].qty, 20);
  assert.equal(qtyEdited.preview.totalCents, 36000);

  const priceEdited = await handleMessage(store, client, ACTOR, '单价改成 15.5 元', { taskId: created.task.id, parseIntent: async () => null });
  assert.equal(priceEdited.task.revision, 3);
  assert.equal(priceEdited.preview.lines[0].unitPrice, 15.5);
  assert.equal(priceEdited.preview.totalCents, 31000);

  const whEdited = await handleMessage(store, client, ACTOR, '仓库改成二仓', { taskId: created.task.id, parseIntent: async () => null });
  assert.equal(whEdited.task.revision, 4);
  assert.equal(whEdited.preview.warehouseName, '二仓');

  // turns 记录完整多轮历史
  const view = safeTaskView(store.get(created.task.id), store, false);
  assert.ok(Array.isArray(view.turns) && view.turns.length >= 6);

  // 作废采购草稿
  const cancelled = await cancelDraftTask(store, created.task.id, ACTOR, { revision: 4 });
  assert.equal(cancelled.task.state, 'CANCELLED');
  assert.equal(cancelled.task.preview, null);
});

test('5. 批量清空已完成记录保留待确认/执行中任务，且 runtime 支持 onProgress 回调与多轮历史传递', async () => {
  const store = new TaskStore(null);
  const client = makeMockClient();
  const progressLabels = [];
  const runtime = createAgentRuntime({ store, messageOptions: { parseIntent: async () => null } });

  const doneOut = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '查百隆快装阻尼铰链直弯库存' },
    actor: ACTOR,
    client,
    onProgress: label => progressLabels.push(label),
  });
  assert.equal(doneOut.task.state, 'DONE');
  assert.ok(progressLabels.length >= 1);

  const draftOut = await runtime.dispatch({
    method: 'POST',
    pathname: '/chat',
    body: { message: '找大一多五金厂采购大一多三节阻尼滑轨10个，发到一仓' },
    actor: ACTOR,
    client,
  });
  assert.equal(draftOut.task.state, 'AWAITING_CONFIRM');

  const cleared = await deleteCompletedTasks(store, ACTOR);
  assert.equal(cleared.deletedCount, 1);

  const listed = await runtime.dispatch({ method: 'GET', pathname: '/tasks', actor: ACTOR, client });
  assert.deepEqual(listed.tasks.map(t => t.id), [draftOut.task.id]);
});

test('6. 泛指占位词（查一下某个商品库存 / 查下某个商品库存 / 帮我查客户平时买什么）先追问具体对象，不字面搜索占位词', async () => {
  const store = new TaskStore(null);
  const client = makeMockClient();
  const origGet = client.get;
  client.get = async (path) => {
    if (path.startsWith('/api/reports/customer-profile/11')) {
      return {
        customer: { id: 11, name: '宏达橱柜有限公司' },
        summary: { orderCount: 5, totalAmount: 12000, lastOrderDate: '2026-11-28' },
        topProducts: [{ productName: '百隆快装阻尼铰链直弯', orderCount: 5, totalQty: 100, unit: '个', avgQtyPerOrder: 20, lastUnitPrice: 22 }],
        warehouses: [{ warehouseName: '一仓', orderCount: 5, ratio: 1 }],
        carriers: [],
        notes: [],
      };
    }
    return origGet(path);
  };

  for (const phrase of ['查一下某个商品库存', '查下某个商品库存']) {
    const ask = await handleMessage(store, client, ACTOR, phrase, { parseIntent: async () => null });
    assert.equal(ask.task?.graph, 'A-inventory');
    assert.equal(ask.task?.state, 'DISAMBIGUATING');
    assert.match(ask.reply, /请给出要查的商品名称或编号/);
    assert.doesNotMatch(ask.reply, /未找到商品/);
    assert.equal(client.calls.some(p => p.includes(encodeURIComponent('某个商品'))), false);

    // 紧接着回复具体商品名即可完成同一任务的查询
    const follow = await handleMessage(store, client, ACTOR, '百隆快装阻尼铰链直弯', {
      taskId: ask.task.id,
      parseIntent: async () => null,
    });
    assert.equal(follow.task?.id, ask.task.id);
    assert.equal(follow.task?.state, 'DONE');
    assert.match(follow.reply, /百隆快装阻尼铰链直弯/);
  }

  const profileAsk = await handleMessage(store, client, ACTOR, '帮我查客户平时买什么', { parseIntent: async () => null });
  assert.equal(profileAsk.task?.graph, 'P-profile');
  assert.equal(profileAsk.task?.state, 'DISAMBIGUATING');
  assert.match(profileAsk.reply, /请告诉我具体客户名称/);

  const profileDone = await handleMessage(store, client, ACTOR, '宏达橱柜有限公司', {
    taskId: profileAsk.task.id,
    parseIntent: async () => null,
  });
  assert.equal(profileDone.task?.id, profileAsk.task.id);
  assert.equal(profileDone.task?.state, 'DONE');
  assert.match(profileDone.reply, /宏达橱柜有限公司/);
});
