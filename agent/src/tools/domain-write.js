// Tier-2 标准化 R2 业务写入原语：
// 所有 R2 工具绝不直接由模型落库；均经 Policy Gate 走「预检 → 通用确认卡 → 复核新鲜度 → 稳定 X-Request-Key 执行 → 写后回查 → 续跑」闭环。
import { createSaleWriteTools } from './domain-write-sale.js';
import { createPurchaseWriteTools } from './domain-write-purchase.js';
import { createReturnsWriteTools } from './domain-write-returns.js';
import { createWarehouseWriteTools } from './domain-write-warehouse.js';
import { createFinanceWriteTools } from './domain-write-finance.js';

export function createDomainWriteTools() {
  return [
    ...createSaleWriteTools(),
    ...createPurchaseWriteTools(),
    ...createReturnsWriteTools(),
    ...createWarehouseWriteTools(),
    ...createFinanceWriteTools(),
  ];
}
