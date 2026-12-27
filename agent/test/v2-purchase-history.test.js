import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/tools.js';
import { createMemorySessionStore } from '../src/store.js';
import { createR2Proposal, approveProposal } from '../src/policy.js';

const actor = { id: 3, username: '合成采购', isSuper: true, warehouseIds: [1], permissions: [] };
const tool = registry.get('purchase.create_draft');
const args = { supplierId: 9, warehouseId: 1, items: [{ productId: 101, qty: 24 }] };
const original = {
  orderId: 7, orderNo: 'TEST7', orderDate: '2026-01-01', unit: '箱', quantity: 1,
  unitPrice: 120, baseUnit: '件', baseUnitPrice: 10, conversionRate: 12, conversionVerified: true,
};

function fixture(history = [original], rate = 24) {
  return {
    history, rate, unit: '件', reads: [], checks: [], writes: [],
    async get(path) {
      if (path === '/api/suppliers/9') return { id: 9, name: '合成供货商' };
      if (path.startsWith('/api/warehouses/')) return [{ id: 1, name: '合成仓' }];
      if (path === '/api/products/101') return {
        id: 101, name: '合成商品', code: 'M101', unit: this.unit, costPrice: 8.88,
        units: [{ unitName: '件', conversionRate: 1, isBase: true },
          ...(this.rate ? [{ unitName: '箱', conversionRate: this.rate, isBase: false }] : [])],
      };
      if (path.startsWith('/api/purchase/supplier-price-history?')) {
        this.reads.push(Object.fromEntries(new URLSearchParams(path.split('?')[1])));
        if (this.history instanceof Error) throw this.history;
        return this.history;
      }
      throw new Error('未约定读取');
    },
    async post(path, body) {
      if (path === '/api/assistant/order-check') { this.checks.push(body); return { alerts: [] }; }
      this.writes.push({ path, body });
      throw new Error('预检阶段不应写入');
    },
  };
}

async function quote(client, expectedPrice, input = args) {
  const result = await tool.preflight(client, input, actor);
  const { payload, preview, exportModel } = result;
  for (const key of ['unitPrice', 'priceSource', 'unit']) assert.ok(preview.table.columns.some(c => c.key === key));
  assert.equal(payload.items[0].unit, '件');
  assert.equal(payload.items[0].unitPrice, expectedPrice);
  assert.equal(preview.table.rows[0].unitPrice, expectedPrice);
  assert.equal(exportModel.sections[0].lines[0].unitPrice, expectedPrice);
  assert.equal(client.checks.at(-1).items[0].unitPrice, expectedPrice);
  assert.deepEqual(client.writes, []);
  return result;
}

test('采购建议按原基本价，包装 12 改 24 或移除时提示，原单和导出不套现箱率', async () => {
  for (const rate of [24, null, 12]) {
    const client = fixture([original], rate);
    const { preview } = await quote(client, 10);
    assert.equal(preview.totalCents, 24000);
    assert.match(preview.table.rows[0].priceSource, /历史基本价/);
    assert.deepEqual(client.reads, [{ supplierId: '9', productId: '101', limit: '1', quoteEvidence: '1' }]);
    if (rate === 12) assert.deepEqual(preview.alerts, []);
    else {
      assert.match(preview.alerts[0].detail, /12.*件/);
      assert.match(preview.alerts[0].detail, rate ? /24.*件/ : /无法核实/);
    }
  }
});

test('采购仅在四位基本建议价舍入一次，保留基本行、半入和高倍包装可核的基本价', async () => {
  for (const [history, expected] of [
    [{ unit: '件', conversionRate: 1, unitPrice: 7, baseUnitPrice: 7 }, 7],
    [{ unit: '件', conversionRate: 1, unitPrice: 1.2345, baseUnitPrice: 1.2345 }, 1.2345],
    [{ unit: '箱', conversionRate: 2, unitPrice: 0.0003, baseUnitPrice: 0.00015 }, 0.0002],
    [{ unit: '箱', conversionRate: 8, unitPrice: 9.5011, baseUnitPrice: 1.1876375 }, 1.1876],
    [{ unit: '箱', conversionRate: 30000, unitPrice: 300000, baseUnitPrice: 10 }, 10],
  ]) {
    const client = fixture([{ ...original, ...history }], history.conversionRate);
    const { preview } = await quote(client, expected, { ...args, items: [{ productId: 101, qty: 10000 }] });
    assert.equal(preview.totalCents, Math.round(expected * 1000000));
  }
});

test('历史缺依据、旧接口同名价、基本单位变更或读取失败时回退并提示，不取下一条代替', async () => {
  for (const item of [
    { unitPrice: 7.2, unit: '件' },
    { ...original, conversionVerified: undefined },
    { ...original, conversionVerified: false, conversionRate: 0, unitPrice: 0 },
    { ...original, baseUnit: '包' },
    { ...original, baseUnit: '' },
    { ...original, conversionRate: 1, unitPrice: 10 },
    { ...original, conversionRate: 1.5, unitPrice: 15 },
    { ...original, baseUnitPrice: 0 },
    { ...original, unitPrice: 119 },
    { ...original, unit: '件', conversionRate: 1, unitPrice: 0, baseUnitPrice: 0.00001 },
    new Error('合成读取失败'),
  ]) {
    const client = fixture(item instanceof Error ? item : [item, original]);
    const { preview } = await quote(client, 8.88);
    assert.equal(preview.table.rows[0].priceSource, '商品默认进价');
    assert.match(preview.alerts[0].detail, /默认进价.*核对/);
  }
  const { preview } = await quote(fixture([]), 8.88);
  assert.equal(preview.table.rows[0].priceSource, '商品默认进价');
});

test('商品详情没给基本单位时，不能把展示用的默认“个”当成历史匹配依据', async () => {
  for (const unit of [undefined, null, '', ' 个']) {
    const client = fixture([{ ...original, baseUnit: '个', unit: '个', conversionRate: 1, unitPrice: 10 }]);
    client.unit = unit;
    const { payload, preview } = await tool.preflight(client, args, actor);
    assert.equal(payload.items[0].unitPrice, 8.88);
    assert.equal(preview.table.rows[0].priceSource, '商品默认进价');
    assert.match(preview.alerts[0].detail, /默认进价.*核对/);
    assert.equal(client.writes.length, 0);
  }
});

test('采购指定价包括明确零价不再取历史，历史查询原样提供不可靠行用于核对', async () => {
  for (const unitPrice of [0, 2.3456]) {
    const client = fixture();
    const { preview } = await quote(client, unitPrice, { ...args, items: [{ productId: 101, qty: 24, unitPrice }] });
    assert.equal(preview.table.rows[0].priceSource, '指定采购价');
    assert.deepEqual(client.reads, []);
  }
  const entries = [{ ...original, conversionVerified: false, unitPrice: 0 }, original];
  const client = fixture(entries);
  const read = await registry.get('analytics.query').run(client, {
    action: 'supplier_price_history', supplierId: 9, productId: 101, limit: 5,
  }, actor);
  assert.deepEqual(client.reads, [{ supplierId: '9', productId: '101', limit: '5', quoteEvidence: '1' }]);
  assert.deepEqual(read.data, entries);
});

test('只产生换算提示时基本价及确认指纹不变，建议单价变化时原卡刷新等待重新确认', async () => {
  const client = fixture([original], 12);
  const store = createMemorySessionStore();
  const session = await store.createSession({ userId: actor.id });
  const proposal = await createR2Proposal({ store, actor, sessionId: session.id, tool, args, client });
  assert.equal(proposal.status, 'pending_confirm');
  client.rate = 24;
  const fresh = await quote(client, 10);
  assert.equal(fresh.preflightHash, proposal.preflightHash);
  assert.match(fresh.preview.alerts[0].detail, /24.*件/);
  client.history = [{ ...original, baseUnitPrice: 10.0001, unitPrice: 120.0012 }];
  const result = await approveProposal({ store, actor, client, registry, proposalId: proposal.id, revision: 1 });
  assert.equal(result.status, 'refreshed');
  assert.equal(result.proposal.status, 'pending_confirm');
  assert.equal(result.proposal.revision, 2);
  assert.equal(result.proposal.preview.table.rows[0].unitPrice, 10.0001);
  assert.deepEqual(client.writes, []);
});
