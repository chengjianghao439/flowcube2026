// 小满 2.0 统一工具注册入口。
// 同时保留 getTool('sale.create_draft') / getTool('payments.receipt_suggest') 的底层契约接口，
// 确保现有 ERP 写入幂等契约测试（erp-xiaoman-write-contract.smoke.test.js / erp-xiaoman-writes.contract.test.ts）无缝通过。
import { createToolRegistry } from './tools/registry.js';
import { createCoreReadTools } from './tools/core-read.js';
import { createDomainReadTools } from './tools/domain-read.js';
import { createDomainWriteTools } from './tools/domain-write.js';

export const registry = createToolRegistry();
registry.registerAll(createCoreReadTools(registry));
registry.registerAll(createDomainReadTools());
registry.registerAll(createDomainWriteTools());

// 兼容 ERP 写入幂等契约测试的直接工具句柄
const CONTRACT_COMPAT_TOOLS = {
  'sale.create_draft': {
    level: 'L2',
    requires: 'sale.order.create',
    async run(c, { payload, requestKey }) {
      const created = await c.post('/api/sale/', payload, { requestKey });
      const id = created?.id ?? created?.order?.id;
      let verified = null;
      let verificationError = null;
      if (id) {
        try { verified = await c.get(`/api/sale/${id}`); } catch (e) { verificationError = e.message; }
      }
      return { created, verified, verificationError };
    },
  },
  'payments.receipt_suggest': {
    level: 'L2',
    requires: 'payment.view',
    async detail(c, { receiptId }) {
      return c.get(`/api/payments/receipts/${receiptId}`);
    },
    async run(c, { payload, requestKey }) {
      const created = await c.post('/api/payments/receipts', payload, { requestKey });
      return { created };
    },
    async settle(c, { receiptId, allocations, requestKey, expectedAllocation }) {
      const result = await c.post(
        `/api/payments/receipts/${receiptId}/settle`,
        expectedAllocation ? { allocations, expectedAllocation } : { allocations },
        { requestKey },
      );
      return { result };
    },
  },
};

export const TOOLS = Object.fromEntries(registry.listAll().map(t => [t.name, t]));

export function getTool(name) {
  if (Object.hasOwn(CONTRACT_COMPAT_TOOLS, name)) return CONTRACT_COMPAT_TOOLS[name];
  const found = registry.get(name);
  if (!found) throw new Error(`工具未注册：${name}`);
  return found;
}
