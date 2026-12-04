import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { registry } from '../src/tools.js';

// 零 DB 契约校验：仅加载路由层 Zod Schema，提供测试占位环境变量满足 env.js 启动检查
process.env.NODE_ENV ||= 'test';
process.env.JWT_SECRET ||= 'contract-guard-dummy-jwt-secret-32chars-minimum';
process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_PORT ||= '3306';
process.env.DB_USER ||= 'contract_test';
process.env.DB_PASSWORD ||= 'contract_test';
process.env.DB_NAME ||= 'flowcube_contract_test';

const require = createRequire(import.meta.url);

// 加载真实后端路由表，直接抽取 validateBody(schema) 挂载的线上 Zod Schema，
// 零 DB 依赖，确保 12 个 R2 写工具出站载荷与后端接口契约 100% 同步。
const ROUTER_MAP = {
  sale: () => require('../../backend/src/modules/sale/sale.routes.js'),
  purchase: () => require('../../backend/src/modules/purchase/purchase.routes.js'),
  payments: () => require('../../backend/src/modules/payments/payments.routes.js'),
  refunds: () => require('../../backend/src/modules/refunds/refund-orders.routes.js'),
  backfills: () => require('../../backend/src/modules/accounting/finance-backfills.routes.js'),
  returns: () => require('../../backend/src/modules/returns/returns.routes.js'),
  transfer: () => require('../../backend/src/modules/transfer/transfer.routes.js'),
  stockcheck: () => require('../../backend/src/modules/stockcheck/stockcheck.routes.js'),
  finance: () => require('../../backend/src/modules/finance/finance.routes.js'),
};

function extractZodSchema(routerKey, method, routePath) {
  const router = ROUTER_MAP[routerKey]();
  const targetMethod = method.toLowerCase();
  for (const layer of router.stack || []) {
    if (!layer.route) continue;
    if (layer.route.path !== routePath) continue;
    if (!layer.route.methods?.[targetMethod]) continue;
    for (const sub of layer.route.stack || []) {
      if (sub.handle?.__zodSchema) return sub.handle.__zodSchema;
    }
  }
  throw new Error(`未在 ${routerKey} 路由中找到 ${method} ${routePath} 的 Zod Schema`);
}

function createContractClient() {
  const calls = [];
  const capture = (method, path, body) => {
    calls.push({ method, path, body });
    return { id: 888, orderNo: 'TEST20261130001', status: 1 };
  };
  return {
    calls,
    async get(path) {
      if (path.startsWith('/api/customers/')) return { id: 18, name: '远山装饰', code: 'C18' };
      if (path.startsWith('/api/suppliers/')) return { id: 31, name: '海螺五金厂', code: 'S31' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '华东主仓' }, { id: 2, name: '华南二仓' }];
      if (path.startsWith('/api/products/101')) return { id: 101, code: 'P101', name: '缓冲铰链165度', unit: '个', salePrice: 12.5, purchasePrice: 7.2, allowDecimalQty: false };
      if (path.startsWith('/api/products/')) return { id: 102, code: 'P102', name: '三节静音导轨', unit: '副', salePrice: 38, purchasePrice: 22, allowDecimalQty: false };
      if (path.startsWith('/api/price-lists/customer-price')) return { salePrice: 12.5, priceLevelName: '客户协议价', source: 'price_list' };
      if (path.startsWith('/api/purchase/supplier-price-history')) return [{ unitPrice: 7.2, unit: '个' }];
      if (path === '/api/sale/501/reserve-preview') {
        return {
          orderId: 501,
          warehouseId: 1,
          warehouseName: '华东主仓',
          reserveFingerprint: 'a'.repeat(64),
          reservationEventId: 9,
          items: [{
            itemId: 11,
            allowDecimalQty: false,
            productId: 101,
            productName: '缓冲铰链165度',
            quantity: 10,
            reservedQty: 0,
            remainToReserve: 10,
            currentWarehouseId: 1,
            currentWarehouseName: '华东主仓',
            warehouses: [{ warehouseId: 1, warehouseName: '华东主仓', available: 25 }],
          }],
        };
      }
      if (path === '/api/sale/501') {
        return {
          id: 501, orderNo: 'SL20261101001', customerId: 18, customerName: '远山装饰',
          warehouseId: 1, warehouseName: '华东主仓', status: 2, totalAmount: 125,
          items: [{ id: 11, productId: 101, productCode: 'P101', productName: '缓冲铰链165度', unit: '个', quantity: 10, unitPrice: 12.5, warehouseId: 1, warehouseName: '华东主仓' }],
        };
      }
      if (path === '/api/finance/accounts/active') return [{ id: 1, name: '招行基本户' }];
      if (path.startsWith('/api/payments/receipts/601')) return { id: 601, receiptNo: 'RC20261101001', partyId: 18, partyName: '远山装饰', amount: 500, balance: 500, status: 1 };
      if (path.startsWith('/api/payments/')) return { list: [{ id: 901, orderNo: 'SL20261101001', totalAmount: 500, paidAmount: 0, balance: 500 }] };
      if (path === '/api/refunds/701' || path === '/api/refunds/701?trace=1') return { id: 701, refundNo: 'RF20261101001', customerName: '远山装饰', amount: 120, status: 2, updatedAt: '2026-11-30 10:00:00', trace: { warehouseIds: [1] } };
      if (path === '/api/refunds/701/execute-preview') return { refundOrderId: 701, amount: 120, accountId: 1, accountName: '招行基本户', refundDate: '2026-11-30', previewToken: 'tok-1' };
      if (path === '/api/accounting/backfills/801') return { id: 801, status: 'pending', targetPeriod: '202610', bizType: 'receipt', amount: 500, updatedAt: '2026-11-30 10:00:00' };
      if (path.startsWith('/api/returns/sale/source-order')) {
        const u = new URL(`http://local${path}`);
        assert.equal(u.searchParams.get('orderNo'), 'SL20261101001', '销售退货查询原单必须携带 orderNo 参数');
        return {
          id: 501, orderNo: 'SL20261101001', customerId: 18, customerName: '远山装饰', warehouseId: 1, warehouseName: '华东主仓',
          items: [{ sourceItemId: 11, productId: 101, productCode: 'P101', productName: '缓冲铰链165度', unit: '个', allowDecimalQty: false, shippedQty: 10, returnedQty: 0, remainingQty: 10, unitPrice: 12.5 }],
        };
      }
      if (path === '/api/finance/expense-categories') return [{ id: 3, name: '差旅交通' }];
      return { list: [] };
    },
    async post(path, body) {
      if (path === '/api/assistant/order-check') return { alerts: [] };
      return capture('POST', path, body);
    },
    async put(path, body) {
      return capture('PUT', path, body);
    },
  };
}

const SUPER_ACTOR = {
  id: 1, username: 'admin', realName: '测试超管', roleId: 1,
  permissions: [], warehouseIds: null, unrestrictedWarehouseScope: true, isSuper: true,
};

const R2_CONTRACT_CASES = [
  {
    toolName: 'sale.create_draft',
    routerKey: 'sale', method: 'POST', routePath: '/',
    args: { customerId: 18, warehouseId: 1, items: [{ productId: 101, qty: 10, unitPrice: 12.5 }], remark: '契约测试' },
    invalidBody: {},
  },
  {
    toolName: 'sale.reserve',
    routerKey: 'sale', method: 'POST', routePath: '/:id/reserve',
    args: { saleOrderId: 501, items: [{ id: 11, warehouseId: 1, qty: 10 }] },
    invalidBody: { expectedReserveFingerprint: 'not-a-64-hex-sha256' },
  },
  {
    toolName: 'sale.adjust_items',
    routerKey: 'sale', method: 'PUT', routePath: '/:id/adjust',
    args: { saleOrderId: 501, items: [{ productId: 101, quantity: 12, unitPrice: 12.5 }], remark: '客户增购 2 个' },
    invalidBody: {},
  },
  {
    toolName: 'purchase.create_draft',
    routerKey: 'purchase', method: 'POST', routePath: '/',
    args: { supplierId: 31, warehouseId: 1, items: [{ productId: 101, qty: 50, unitPrice: 7.2 }], remark: '契约测试' },
    invalidBody: {},
  },
  {
    toolName: 'payments.record_receipt',
    routerKey: 'payments', method: 'POST', routePath: '/receipts',
    args: { customerId: 18, amount: 500, accountId: 1, paymentDate: '2026-11-30', remark: '货款' },
    invalidBody: {},
  },
  {
    toolName: 'payments.settle_allocations',
    routerKey: 'payments', method: 'POST', routePath: '/receipts/:id/settle',
    args: { receiptId: 601, allocations: [{ recordId: 901, amount: 500 }] },
    invalidBody: { allocations: 'not-an-array' },
  },
  {
    toolName: 'refunds.execute',
    routerKey: 'refunds', method: 'POST', routePath: '/:id/execute',
    args: { refundOrderId: 701 },
    invalidBody: { backfillRequest: 'not-a-boolean' },
  },
  {
    toolName: 'finance.backfill_action',
    routerKey: 'backfills', method: 'POST', routePath: '/:id/approve',
    args: { backfillId: 801, action: 'approve', remark: '核对无误' },
    invalidBody: { expected: 'not-an-object' },
  },
  {
    toolName: 'returns.sale_create_draft',
    routerKey: 'returns', method: 'POST', routePath: '/sale',
    args: { saleOrderId: 501, warehouseId: 1, items: [{ productId: 101, quantity: 2, unitPrice: 12.5 }], remark: '少部分规格不符' },
    invalidBody: {},
  },
  {
    toolName: 'transfer.create_draft',
    routerKey: 'transfer', method: 'POST', routePath: '/',
    args: { fromWarehouseId: 1, toWarehouseId: 2, items: [{ productId: 101, quantity: 5 }], remark: '华东调华南' },
    invalidBody: {},
  },
  {
    toolName: 'stockcheck.create_draft',
    routerKey: 'stockcheck', method: 'POST', routePath: '/',
    args: { warehouseId: 1, remark: '月末抽盘', productIds: [101] },
    invalidBody: {},
  },
  {
    toolName: 'expense.create_draft',
    routerKey: 'finance', method: 'POST', routePath: '/expense-claims',
    args: { title: '出差报销', items: [{ categoryId: 3, amount: 280.5, happenedAt: '2026-11-30', description: '高铁票' }], remark: '华东客户拜访' },
    invalidBody: {},
  },
];

test('全部已注册 R2 写工具必须 100% 纳入后端 Zod 契约守卫（防止新增工具漏测）', () => {
  const registeredR2 = registry.listAll().filter(t => t.riskTier === 'R2').map(t => t.name).sort();
  const covered = R2_CONTRACT_CASES.map(c => c.toolName).sort();
  assert.deepEqual(covered, registeredR2);
});

for (const c of R2_CONTRACT_CASES) {
  test(`R2 契约守卫：${c.toolName} 出站请求体严格通过后端真实 ${c.method} ${c.routePath} Zod Schema`, async () => {
    const tool = registry.get(c.toolName);
    assert.ok(tool, `工具 ${c.toolName} 未注册`);
    const schema = extractZodSchema(c.routerKey, c.method, c.routePath);
    const client = createContractClient();

    const preflight = await tool.preflight(client, c.args, SUPER_ACTOR);
    assert.ok(preflight && typeof preflight === 'object', 'preflight 必须返回预览与载荷');
    await tool.execute(client, c.args, `prop-contract-${c.toolName}`, preflight);

    assert.equal(client.calls.length, 1, `${c.toolName} 应发出 1 次写请求`);
    const outbound = client.calls[0];
    assert.equal(outbound.method, c.method);

    // 核心正向验证：出站 body 直接喂给后端真实 Zod Schema 必须零错误通过
    assert.doesNotThrow(
      () => schema.parse(outbound.body),
      `${c.toolName} 出站 body 未通过后端 Zod Schema`,
    );

    // 反向验证：破坏必填或字段类型时 Zod 守卫确实会拦下（防止空壳守卫）
    assert.throws(() => schema.parse(c.invalidBody), `${c.toolName} 对应的 Zod Schema 应拒绝非法载荷`);
  });
}
