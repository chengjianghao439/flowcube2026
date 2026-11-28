// 商品/往来交易明细查询与原生格式 Excel 导出回归测试。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { TaskStore } from '../src/tasks.js';
import { handleMessage } from '../src/agent.js';
import { tradeQueryRequest } from '../src/trade-query.js';
import { analyticsQueryRequest } from '../src/analytics-query.js';
import { extractDateRange } from '../src/order-query.js';
import { assertTaskAccess } from '../src/task-access.js';

const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const ExcelJS = backendRequire('exceljs');
const { exportMultiSheetXlsx } = backendRequire('./src/utils/excelExport');

const FULL_ACTOR = {
  id: 201,
  username: 'ops_export',
  realName: '林晓',
  permissions: ['sale.order.view', 'purchase.order.view', 'inventory.view', 'dashboard.view', 'warehouse.view'],
  warehouseIds: [1],
};

test('自然语言识别：商品销量、客户出货去向、供应商采购内容与导出要求', () => {
  const q1 = tradeQueryRequest('百隆快装阻尼铰链直弯卖了多少？');
  assert.equal(q1?.graph, 'Q-trade-stats');
  assert.equal(q1?.direction, 'sale');
  assert.equal(q1?.productKeyword, '百隆快装阻尼铰链直弯');

  const q2 = tradeQueryRequest('百隆铰链给哪个客户出过？');
  assert.equal(q2?.direction, 'sale');
  assert.equal(q2?.productKeyword, '百隆铰链');

  const q3 = tradeQueryRequest('宏达橱柜有限公司买过什么？');
  assert.equal(q3?.direction, 'sale');
  assert.equal(q3?.partyKeyword, '宏达橱柜有限公司');

  const q4 = tradeQueryRequest('向大一多五金厂采购过什么东西，导出 Excel');
  assert.equal(q4?.direction, 'purchase');
  assert.equal(q4?.partyKeyword, '大一多五金厂');
  assert.equal(q4?.wantsExport, true);

  const q5 = tradeQueryRequest('大一多三节阻尼滑轨本月采购了多少');
  assert.equal(q5?.direction, 'purchase');
  assert.equal(q5?.productKeyword, '大一多三节阻尼滑轨');
  assert.ok(q5?.startDate && q5?.endDate);

  // 不抢占既有开单、库存、欠款、单号查询
  assert.equal(tradeQueryRequest('给宏达橱柜有限公司开销售单，百隆铰链5个'), null);
  assert.equal(tradeQueryRequest('百隆铰链还剩多少库存'), null);
  assert.equal(tradeQueryRequest('查一下 SL20261129001'), null);
  assert.equal(tradeQueryRequest('查一下宏达橱柜的欠款'), null);
});

test('销售与采购明细查询：返回汇总、客户/供应商分布与原生 /export/* 导出动作，并受权限与仓库范围约束', async () => {
  const store = new TaskStore(null);
  const requests = [];
  const client = {
    get: async (path) => {
      requests.push(path);
      if (path.startsWith('/api/search')) {
        const q = decodeURIComponent(path.split('q=')[1] || '');
        if (q.includes('百隆')) return [{ id: 1, type: 'product', title: '百隆快装阻尼铰链直弯' }];
        if (q.includes('大一多五金厂')) return [{ id: 1, type: 'supplier', title: '大一多五金厂' }];
        return [];
      }
      if (path.startsWith('/api/reports/sale-trade')) {
        return {
          direction: 'sale',
          summary: { orderCount: 2, lineCount: 2, partyCount: 1, productCount: 1, totalQty: 15, completedQty: 10, totalAmount: 330, completedAmount: 220 },
          byParty: [{ partyId: 1, partyName: '宏达橱柜有限公司', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330, lastDate: '2026-11-29' }],
          byProduct: [{ productId: 1, productCode: 'BL-71B3550', productName: '百隆快装阻尼铰链直弯', spec: '110°全盖', unit: '个', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330 }],
          details: [{ orderId: 1, orderNo: 'SL20261129001', partyName: '宏达橱柜有限公司', warehouseName: '一仓', status: 1, statusName: '草稿', productId: 1, productCode: 'BL-71B3550', productName: '百隆快装阻尼铰链直弯', quantity: 5, completedQty: 0, unitPrice: 22, amount: 110 }],
        };
      }
      if (path.startsWith('/api/reports/purchase-trade')) {
        return {
          direction: 'purchase',
          summary: { orderCount: 1, lineCount: 1, partyCount: 1, productCount: 1, totalQty: 10, completedQty: 0, totalAmount: 180, completedAmount: 0 },
          byParty: [{ partyId: 1, partyName: '大一多五金厂', orderCount: 1, totalQty: 10, completedQty: 0, totalAmount: 180, lastDate: '2026-11-29' }],
          byProduct: [{ productId: 2, productCode: 'DYD-450-3S', productName: '大一多三节阻尼滑轨', spec: '450mm', unit: '个', orderCount: 1, totalQty: 10, completedQty: 0, totalAmount: 180 }],
          details: [{ orderId: 1, orderNo: 'PC20261129001', partyName: '大一多五金厂', warehouseName: '一仓', status: 1, statusName: '草稿', productId: 2, productCode: 'DYD-450-3S', productName: '大一多三节阻尼滑轨', quantity: 10, completedQty: 0, unitPrice: 18, amount: 180 }],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    },
  };

  // 1. 商品卖出多少 + 给哪个客户出过
  const saleOut = await handleMessage(store, client, FULL_ACTOR, '百隆快装阻尼铰链直弯卖了多少，给哪个客户出过？');
  assert.equal(saleOut.task.graph, 'Q-trade-stats');
  assert.equal(saleOut.task.state, 'DONE');
  assert.match(saleOut.reply, /15/);
  assert.match(saleOut.reply, /宏达橱柜有限公司/);
  assert.equal(saleOut.result.exports[0].path, '/export/sale-trade');
  assert.equal(saleOut.result.exports[0].params.productId, '1');
  assert.equal(saleOut.result.exports[1].path, '/export/sale');

  // 2. 向供应商采购过什么并导出
  const purOut = await handleMessage(store, client, FULL_ACTOR, '向大一多五金厂采购过什么东西，导出 Excel');
  assert.equal(purOut.task.graph, 'Q-trade-stats');
  assert.equal(purOut.task.state, 'DONE');
  assert.match(purOut.reply, /大一多三节阻尼滑轨/);
  assert.equal(purOut.result.exports[0].path, '/export/purchase-trade');
  assert.equal(purOut.result.exports[0].params.supplierId, '1');
  assert.equal(purOut.result.exports[1].path, '/export/purchase');

  // 3. 权限撤回后不可重开旧任务；无权账号不可查询
  assert.throws(() => assertTaskAccess(saleOut.task, { ...FULL_ACTOR, permissions: [] }, store), err => err.status === 403);
  assert.throws(() => assertTaskAccess(saleOut.task, { ...FULL_ACTOR, warehouseIds: [2] }, store), err => err.status === 403);

  const noPermActor = { ...FULL_ACTOR, permissions: ['dashboard.view'] };
  const denied = await handleMessage(store, client, noPermActor, '百隆铰链卖了多少');
  assert.equal(denied.task.state, 'FAILED_FINAL');
  assert.match(denied.reply, /缺少|权限/);
});

test('原生多 sheet Excel 导出格式对齐系统原有 excelExport 样式（蓝色表头 + 顶部汇总块 + 3 个工作表）', async () => {
  const chunks = [];
  const res = {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    end() {},
    on() {}, once() {}, emit() {}, removeListener() {},
    writable: true,
    write(c) { chunks.push(Buffer.from(c)); return true; },
  };
  await exportMultiSheetXlsx(res, '商品销售明细_20261129', [
    {
      sheetName: '销售明细',
      summaryRows: [['报表类型', '商品销售明细与客户分布（不含已取消）'], ['单据数 / 明细行', '1 单 / 1 行']],
      columns: [
        { header: '单号', key: 'order_no', width: 22 },
        { header: '客户', key: 'customer_name', width: 20, wrapText: true },
        { header: '商品名称', key: 'product_name', width: 24 },
        { header: '数量', key: 'quantity', width: 12 },
        { header: '金额', key: 'amount', width: 14 },
      ],
      rows: [{ order_no: 'SL20261129001', customer_name: '宏达橱柜有限公司', product_name: '百隆快装阻尼铰链直弯', quantity: 5, amount: 110 }],
    },
    {
      sheetName: '按客户汇总',
      columns: [{ header: '客户', key: 'party_name', width: 24 }, { header: '总数量', key: 'total_qty', width: 14 }],
      rows: [{ party_name: '宏达橱柜有限公司', total_qty: 5 }],
    },
    {
      sheetName: '按商品汇总',
      columns: [{ header: '商品名称', key: 'product_name', width: 24 }, { header: '总数量', key: 'total_qty', width: 14 }],
      rows: [{ product_name: '百隆快装阻尼铰链直弯', total_qty: 5 }],
    },
  ]);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks));
  assert.deepEqual(wb.worksheets.map(s => s.name), ['销售明细', '按客户汇总', '按商品汇总']);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell('A1').value, '报表类型');
  // 2 行汇总 + 1 空行 -> 第 4 行为表头（蓝色填充 FF4472C4）
  assert.equal(ws.getRow(4).getCell(1).value, '单号');
  assert.equal(ws.getRow(4).getCell(1).fill?.fgColor?.argb, 'FF4472C4');
  assert.equal(ws.getRow(5).getCell(1).value, 'SL20261129001');
  assert.equal(ws.getRow(5).getCell(4).value, 5);
  assert.match(res.headers['Content-Disposition'], /%E5%95%86%E5%93%81%E9%94%80%E5%94%AE%E6%98%8E%E7%BB%86_20261129\.xlsx/);
});

test('经营分析 4 大场景 + 天/月销量识别与原生导出动作', async () => {
  assert.equal(tradeQueryRequest('本月天销量多少')?.granularity, 'day');
  const monthlyParsed = tradeQueryRequest('查一下月销量');
  assert.equal(monthlyParsed?.granularity, 'month');
  assert.equal(monthlyParsed?.productKeyword, undefined);
  assert.equal(tradeQueryRequest('近半年月销量趋势导出')?.granularity, 'month');
  assert.equal(analyticsQueryRequest('本月利润多少，导出 Excel')?.kind, 'profit');
  assert.equal(analyticsQueryRequest('哪些商品滞销压仓了')?.focus, 'slowMoving');
  assert.equal(analyticsQueryRequest('查一下应收账龄并导出')?.kind, 'aging');
  assert.equal(analyticsQueryRequest('导出本月销售退货明细')?.kind, 'returns');
  const logParsed = analyticsQueryRequest('查一下百隆快装阻尼铰链直弯的出入库流水');
  assert.equal(logParsed?.kind, 'inventory-logs');
  assert.equal(logParsed?.logType, undefined);
  assert.equal(logParsed?.productKeyword, '百隆快装阻尼铰链直弯');
  assert.equal(analyticsQueryRequest('百隆铰链历史进价趋势')?.kind, 'price-trend');

  const store = new TaskStore(null);
  const full = {
    ...FULL_ACTOR,
    permissions: [...FULL_ACTOR.permissions, 'report.view', 'payment.view', 'return.order.view'],
  };
  const client = {
    get: async (path) => {
      if (path.startsWith('/api/search')) return [{ id: 1, type: 'product', title: '百隆快装阻尼铰链直弯' }];
      if (path.startsWith('/api/reports/sale-trade')) {
        return {
          direction: 'sale',
          summary: { orderCount: 2, lineCount: 2, partyCount: 1, productCount: 1, totalQty: 15, completedQty: 10, totalAmount: 330, completedAmount: 220 },
          byParty: [{ partyId: 1, partyName: '宏达橱柜有限公司', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330, lastDate: '2026-11-29' }],
          byProduct: [{ productId: 1, productCode: 'BL-71B3550', productName: '百隆快装阻尼铰链直弯', unit: '个', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330 }],
          byDay: [{ day: '2026-11-29', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330 }],
          byMonth: [{ month: '2026-11', orderCount: 2, totalQty: 15, completedQty: 10, totalAmount: 330 }],
          details: [],
        };
      }
      if (path.startsWith('/api/reports/profit-analysis')) {
        return {
          summary: { saleAmount: 1000, costAmount: 650, grossProfit: 350, estimatedCostAmount: 0, missingCostLineCount: 0, stockValue: 12000, slowMovingValue: 800, slowMovingCount: 2 },
          products: [{ code: 'BL-71B3550', name: '百隆快装阻尼铰链直弯', unit: '个', totalQty: 15, revenueAmount: 330, costAmount: 217.5, grossProfit: 112.5, marginRate: 34.1 }],
          slowMoving: [],
        };
      }
      if (path.startsWith('/api/payments/aging')) {
        return {
          asOf: '2026-11-29',
          receivable: { totalAmount: 5000, totalCount: 3, dueDistribution: [{ key: 'overdue', amount: 1200, count: 1 }], topParties: [{ partyName: '宏达橱柜有限公司', amount: 5000, overdueAmount: 1200, maxOverdueDays: 15 }] },
          payable: { totalAmount: 2000, totalCount: 1, topParties: [{ partyName: '大一多五金厂', amount: 2000 }] },
        };
      }
      if (path.startsWith('/api/returns/sale')) {
        return { list: [{ id: 1, returnNo: 'SR20261129001', customerName: '宏达橱柜有限公司', totalAmount: 44 }], total: 1 };
      }
      if (path.startsWith('/api/inventory/logs')) {
        return { list: [{ createdAt: '2026-11-29 01:00', type: 2, productName: '百隆快装阻尼铰链直弯', warehouseName: '一仓', quantity: 5, beforeQty: 120, afterQty: 115, operatorName: '林晓' }], total: 1 };
      }
      if (path.startsWith('/api/reports/purchase-price-trend')) {
        return [{ month: '2026-11', avgPrice: 14.5, orderCount: 2 }];
      }
      throw new Error(`unexpected GET ${path}`);
    },
  };

  const dayOut = await handleMessage(store, client, full, '本月天销量统计');
  assert.match(dayOut.reply, /按天销量汇总/);
  assert.match(dayOut.reply, /2026-11-29/);

  const monthOut = await handleMessage(store, client, full, '查一下月销量');
  assert.match(monthOut.reply, /按月销量汇总/);
  assert.match(monthOut.reply, /2026-11/);

  const profitOut = await handleMessage(store, client, full, '本月利润和毛利多少？');
  assert.equal(profitOut.task.graph, 'R-analytics');
  assert.match(profitOut.reply, /350\.00/);
  assert.equal(profitOut.result.exports[0].path, '/export/profit-analysis');

  const agingOut = await handleMessage(store, client, full, '查一下应收账龄');
  assert.match(agingOut.reply, /5000\.00/);
  assert.equal(agingOut.result.exports[0].path, '/export/aging');

  const retOut = await handleMessage(store, client, full, '查一下本月销售退货记录');
  assert.match(retOut.reply, /SR20261129001/);
  assert.equal(retOut.result.exports[0].path, '/export/sale-returns');

  const logOut = await handleMessage(store, client, full, '查一下百隆铰链的出入库流水');
  assert.match(logOut.reply, /120→115/);
  assert.equal(logOut.result.exports[0].path, '/export/inventory-logs');

  const priceOut = await handleMessage(store, client, full, '查一下百隆铰链的进价趋势');
  assert.match(priceOut.reply, /14\.50/);
  assert.equal(priceOut.result.exports[0].path, '/export/purchase-price-trend');

  // 权限撤回后不可重开旧分析记录
  assert.throws(() => assertTaskAccess(profitOut.task, { ...full, permissions: [] }, store), e => e.status === 403);

  // 采购岗（无 report.view，有 purchase.order.view）可查进价趋势，但不可查利润
  const buyer = { id: 202, username: 'buyer', roleName: '采购员', permissions: ['assistant.use', 'purchase.order.view', 'dashboard.view'], warehouseIds: [1] };
  const buyerPrice = await handleMessage(store, client, buyer, '查一下百隆铰链的进价趋势');
  assert.equal(buyerPrice.task.state, 'DONE');
  assert.equal(buyerPrice.result.exports[0].permission, 'purchase.order.view');
  const buyerProfit = await handleMessage(store, client, buyer, '本月利润多少？');
  assert.equal(buyerProfit.task.state, 'FAILED_FINAL');
  assert.match(buyerProfit.reply, /报表查看/);

  // 销售岗（有 return.order.view + sale.order.view，无 purchase.order.view）不可查采购退货
  const seller = { id: 203, username: 'seller', roleName: '销售员', permissions: ['assistant.use', 'sale.order.view', 'return.order.view'], warehouseIds: [1] };
  const sellerPr = await handleMessage(store, client, seller, '导出本月采购退货明细');
  assert.equal(sellerPr.task.state, 'FAILED_FINAL');
  assert.match(sellerPr.reply, /采购单查看/);

  // 扩展自然语言时间词解析
  const refNow = new Date('2026-11-29T02:00:00+08:00');
  assert.equal(extractDateRange('今年销量', refNow).startDate, '2026-01-01');
  assert.equal(extractDateRange('近半年进价趋势', refNow).startDate, '2026-06-01');
  assert.equal(extractDateRange('本季度利润', refNow).startDate, '2026-10-01');
  assert.deepEqual(extractDateRange('10月份销量', refNow), { startDate: '2026-10-01', endDate: '2026-10-31', label: '2026年10月' });
});
