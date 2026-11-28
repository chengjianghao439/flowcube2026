import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { handleMessage } from '../src/agent.js';
import { TaskStore } from '../src/tasks.js';
import { profileQueryRequest, repeatOrderRequest, PROFILE_GRAPH } from '../src/profile-query.js';
import { parseExplicitMemoryRequest, saveExplicitMemory } from '../src/memory-intent.js';

const require = createRequire(import.meta.url);
const { evaluateOrderHabits, extractStructuredHints } = require('../../backend/src/modules/assistant/order-habit-rules.js');

describe('往来对象习惯画像、公司共享备注与做单防错巡检', () => {
  it('extractStructuredHints 自动提取承运商偏好、禁用承运商、包邮门槛与起订量', () => {
    const hints = extractStructuredHints('只发顺丰，不要发安能，满2000元包邮，起订量50个');
    assert.equal(hints.preferredCarrier, '顺丰');
    assert.equal(hints.avoidCarrier, '安能');
    assert.equal(hints.minFreeShippingAmount, 2000);
    assert.equal(hints.minOrderQty, 50);
  });

  it('evaluateOrderHabits 允许同一商品多行重复录入，并识别数量异常、单价偏离、低于进价、非常用仓、漏配搭配品与共享备注冲突', () => {
    const profile = {
      customer: { id: 12, name: '宏达橱柜有限公司' },
      summary: { orderCount: 8 },
      topProducts: [
        { productId: 101, productName: '百隆阻尼铰链直弯', categoryId: 1, unit: '个', orderCount: 6, avgQtyPerOrder: 20, minQty: 10, maxQty: 30, lastUnitPrice: 12.5, avgUnitPrice: 12.5 },
        { productId: 102, productName: '百隆快装底座', categoryId: 1, unit: '个', orderCount: 5, avgQtyPerOrder: 20, minQty: 10, maxQty: 30, lastUnitPrice: 3.0, avgUnitPrice: 3.0 },
      ],
      warehouses: [{ warehouseId: 1, warehouseName: '一仓', orderCount: 7, ratio: 0.88 }],
      carriers: [{ carrier: '顺丰', orderCount: 6, ratio: 0.86 }],
      pairedProducts: [
        { productAId: 101, productAName: '百隆阻尼铰链直弯', productBId: 102, productBName: '百隆快装底座', coCount: 5, ratioFromA: 0.83, ratioFromB: 1 },
      ],
      notes: [
        { id: 1, category: 'shipping_pref', content: '只发顺丰，不要发安能', structuredValue: { preferredCarrier: '顺丰', avoidCarrier: '安能' } },
        { id: 2, category: 'shipping_pref', content: '满2000元包邮', structuredValue: { minFreeShippingAmount: 2000 } },
      ],
    };
    const productsMeta = new Map([
      [101, { id: 101, name: '百隆阻尼铰链直弯', categoryId: 1, costPrice: 10, avgCost: 10 }],
      [205, { id: 205, name: '百隆阻尼铰链大弯', categoryId: 1, costPrice: 11, avgCost: 11 }],
    ]);

    const { alerts } = evaluateOrderHabits({
      orderType: 'sale',
      profile,
      warehouseId: 2,
      carrier: '安能物流',
      items: [
        { productId: 101, productName: '百隆阻尼铰链直弯', quantity: 100, unitPrice: 8.5 },
        { productId: 101, productName: '百隆阻尼铰链直弯', quantity: 5, unitPrice: 12.5 },
        { productId: 205, productName: '百隆阻尼铰链大弯', quantity: 10, unitPrice: 14 },
      ],
      productsMeta,
      allowCostAlert: true,
    });

    const codes = new Set(alerts.map(a => a.code));
    assert.ok(!codes.has('DUPLICATE_PRODUCT'), '系统支持同商品多行重复录入，不应误报 DUPLICATE_PRODUCT');
    assert.ok(codes.has('QTY_DEVIATION'), '应按同商品合计数量识别显著偏高');
    assert.ok(codes.has('PRICE_DEVIATION'), '应识别单价偏离历史价');
    assert.ok(codes.has('BELOW_COST'), '应识别成交价低于成本价');
    assert.ok(codes.has('WAREHOUSE_DEVIATION'), '应识别非常用仓库');
    assert.ok(codes.has('CARRIER_CONFLICT'), '应识别禁用承运商冲突');
    assert.ok(codes.has('FREE_SHIPPING_GAP'), '应提示凑单包邮差额');
    assert.ok(codes.has('MISSING_PAIRED_PRODUCT'), '应提示漏配高频搭配品');
    assert.ok(codes.has('FIRST_TIME_PRODUCT'), '应提示同品类首次下单商品');
    assert.ok(alerts.every(a => a.severity === a.level), '每条提醒应同时包含 severity 与 level');

    // 同商品拆两行（10 + 10 = 20）贴合历史均量 20 时，不应误报数量异常
    const { alerts: splitAlerts } = evaluateOrderHabits({
      orderType: 'sale',
      profile,
      warehouseId: 1,
      carrier: '顺丰',
      items: [
        { productId: 101, productName: '百隆阻尼铰链直弯', quantity: 10, unitPrice: 12.5 },
        { productId: 101, productName: '百隆阻尼铰链直弯', quantity: 10, unitPrice: 12.5 },
      ],
      productsMeta,
      allowCostAlert: true,
    });
    assert.ok(!splitAlerts.some(a => a.code === 'DUPLICATE_PRODUCT'));
    assert.ok(!splitAlerts.some(a => a.code === 'QTY_DEVIATION'));

    // 无成本查看权限时不应泄露成本价
    const { alerts: alertsNoCost } = evaluateOrderHabits({
      orderType: 'sale',
      profile,
      warehouseId: 1,
      carrier: '顺丰',
      items: [{ productId: 101, productName: '百隆阻尼铰链直弯', quantity: 20, unitPrice: 8.5 }],
      productsMeta,
      allowCostAlert: false,
    });
    assert.ok(!alertsNoCost.some(a => a.code === 'BELOW_COST'), '无成本查看权限时不得提示成本价');
  });

  it('profileQueryRequest 与 repeatOrderRequest 正确识别往来画像与按上次再开一单，不误拦闲聊与订单列表', () => {
    assert.deepEqual(
      profileQueryRequest('宏达橱柜有限公司平时都买什么，有什么习惯？'),
      { graph: PROFILE_GRAPH, entityType: 'customer', keyword: '宏达橱柜有限公司' },
    );
    assert.deepEqual(
      profileQueryRequest('看看大一多五金厂的交期和常采商品'),
      { graph: PROFILE_GRAPH, entityType: 'supplier', keyword: '大一多五金厂' },
    );
    assert.deepEqual(
      repeatOrderRequest('给宏达橱柜有限公司按上次再开一单'),
      { customerKeyword: '宏达橱柜有限公司' },
    );

    // 回归守卫：不误判个人习惯、无关闲聊、订单列表
    assert.equal(profileQueryRequest('看看我的习惯'), null);
    assert.equal(profileQueryRequest('聊聊阅读习惯'), null);
    assert.equal(profileQueryRequest('查看逾期采购订单'), null);
    assert.equal(profileQueryRequest('进货订单有哪些逾期未到货'), null);
  });

  it('parseExplicitMemoryRequest + saveExplicitMemory 区分全公司客户/供应商习惯与个人习惯', async () => {
    const parsedEntity = parseExplicitMemoryRequest('记住：宏达橱柜有限公司只发顺丰，不要发安能');
    assert.equal(parsedEntity.scope, 'entity');
    assert.equal(parsedEntity.entityType, 'customer');
    assert.equal(parsedEntity.entityKeyword, '宏达橱柜有限公司');
    assert.equal(parsedEntity.category, 'shipping_pref');

    const posted = [];
    const client = {
      async get(path) {
        if (path.startsWith('/api/search/')) {
          return { list: [{ id: 12, type: 'customer', title: '宏达橱柜有限公司', subtitle: 'CUST012' }] };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      async post(path, body) {
        posted.push({ path, body });
        return { id: 99, ...body };
      },
    };
    const actor = { id: 1, username: 'tester', permissions: ['assistant.use', 'customer.view', 'dashboard.view'], warehouseIds: [1] };
    const out = await saveExplicitMemory(client, actor, parsedEntity);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].path, '/api/assistant/entity-notes');
    assert.equal(posted[0].body.entityType, 'customer');
    assert.equal(posted[0].body.entityId, 12);
    assert.match(out.reply, /全公司/);

    const parsedPersonal = parseExplicitMemoryRequest('记住：以后回复尽量简短一点');
    assert.equal(parsedPersonal.scope, 'personal');
    assert.equal(parsedPersonal.category, 'output_style');
  });

  it('P-profile 完整执行并返回常购商品表与公司共享备注，缺权限时拒绝', async () => {
    const store = new TaskStore();
    const client = {
      async get(path) {
        if (path.startsWith('/api/search/')) {
          return { list: [{ id: 12, type: 'customer', title: '宏达橱柜有限公司', subtitle: 'CUST012' }] };
        }
        if (path === '/api/reports/customer-profile/12') {
          return {
            customer: { id: 12, name: '宏达橱柜有限公司' },
            summary: { orderCount: 6, orderCount90d: 4, totalAmount: 8500, avgOrderAmount: 1416.67, lastOrderDate: '2026-11-20', daysSinceLastOrder: 9, avgIntervalDays: 14 },
            topProducts: [{ productId: 101, productName: '百隆快装阻尼铰链直弯', unit: '个', orderCount: 5, totalQty: 120, avgQty: 24, lastPrice: 12.5, lastOrderDate: '2026-11-20' }],
            warehouses: [{ warehouseId: 1, warehouseName: '一仓', orderCount: 6, ratio: 1 }],
            carriers: [{ carrier: '顺丰', orderCount: 5, ratio: 0.83 }],
            pairedProducts: [],
            notes: [{ id: 1, content: '只发顺丰，不要发安能', createdByName: '张主管' }],
          };
        }
        if (path.startsWith('/api/assistant/context')) return { memoryItems: [] };
        throw new Error(`unexpected GET ${path}`);
      },
    };
    const actor = { id: 1, username: 'sales1', permissions: ['assistant.use', 'customer.view', 'sale.order.view', 'dashboard.view'], warehouseIds: [1] };
    const out = await handleMessage(store, client, actor, '宏达橱柜有限公司平时都买什么，有什么习惯？');
    assert.equal(out.task.graph, PROFILE_GRAPH);
    assert.equal(out.task.state, 'DONE');
    assert.equal(out.task.result.topProducts.length, 1);
    assert.match(out.reply, /宏达橱柜有限公司/);
    assert.match(out.reply, /只发顺丰/);

    // 缺少 sale.order.view 权限时拒绝
    const noPermActor = { id: 2, username: 'viewer', permissions: ['assistant.use', 'customer.view'], warehouseIds: [1] };
    const denied = await handleMessage(store, client, noPermActor, '宏达橱柜有限公司平时都买什么，有什么习惯？');
    assert.equal(denied.task.state, 'FAILED_FINAL');
  });

  it('销售草稿试算在持有 assistant.use 时自动挂载 habitAlerts 并在回复中提醒', async () => {
    const store = new TaskStore();
    const client = {
      async get(path) {
        if (path.startsWith('/api/assistant/context')) return { memoryItems: [] };
        if (path.startsWith('/api/search/')) {
          if (path.includes(encodeURIComponent('宏达'))) return { list: [{ id: 12, type: 'customer', title: '宏达橱柜有限公司' }] };
          return { list: [{ id: 101, type: 'product', title: '百隆快装阻尼铰链直弯', subtitle: 'BL001' }] };
        }
        if (path.startsWith('/api/warehouses')) return { list: [{ id: 1, name: '一仓' }], total: 1 };
        if (path.startsWith('/api/inventory/stock')) return { list: [{ productId: 101, warehouseId: 1, available: 500, quantity: 500, productCode: 'BL001', unit: '个' }], total: 1 };
        if (path === '/api/customers/12') return { id: 12, name: '宏达橱柜有限公司', priceLevel: 'A', creditLimit: null };
        if (path === '/api/products/101') return { id: 101, code: 'BL001', name: '百隆快装阻尼铰链直弯', unit: '个', allowDecimalQty: false };
        if (path.startsWith('/api/price-lists/customer-price')) return { salePrice: 12.5, priceLevel: 'A', source: 'price_list' };
        throw new Error(`unexpected GET ${path}`);
      },
      async post(path, body) {
        if (path === '/api/assistant/order-check') {
          assert.equal(body.orderType, 'sale');
          assert.equal(body.partyId, 12);
          return {
            alerts: [{ code: 'QTY_DEVIATION', level: 'warning', severity: 'warning', title: '下单数量显著偏高', detail: '「百隆快装阻尼铰链直弯」本次 200，远高于该客户历史均量 20' }],
          };
        }
        throw new Error(`unexpected POST ${path}`);
      },
    };
    const actor = {
      id: 1, username: 'sales1', warehouseIds: [1],
      permissions: ['assistant.use', 'sale.order.create', 'sale.order.view', 'customer.view', 'price.list.view', 'product.view', 'inventory.view', 'warehouse.view', 'dashboard.view'],
    };
    const out = await handleMessage(store, client, actor, '给宏达橱柜有限公司开单，百隆快装阻尼铰链直弯200个');
    assert.equal(out.task.state, 'AWAITING_CONFIRM');
    assert.equal(out.preview.habitAlerts.length, 1);
    assert.equal(out.preview.habitAlerts[0].code, 'QTY_DEVIATION');
    assert.match(out.reply, /小满习惯与防错提醒/);
  });
});
