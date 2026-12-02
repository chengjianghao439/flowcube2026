// 小满多动作只读工具的单一权限真源（R1）：
// 工具在线执行（core-read.js / domain-read.js）与历史回放脱敏（access.js）共用本文件，
// 防止两处工具名或子动作权限漂移导致撤权后旧业务明细继续暴露或进入模型上下文。
import { denialReply, hasAnyPerm, hasPerm } from '../perms.js';

export const DOC_ENDPOINT_MAP = {
  sale: { path: id => `/api/sale/${id}`, perm: 'sale.order.view', activityType: 'sale_order', route: id => `/sale/${id}` },
  purchase: { path: id => `/api/purchase/${id}`, perm: 'purchase.order.view', activityType: 'purchase_order', route: id => `/purchase/${id}` },
  sale_return: { path: id => `/api/returns/sale/${id}`, perm: 'return.order.view', activityType: 'sale_return', route: id => `/returns/sale/${id}` },
  purchase_return: { path: id => `/api/returns/purchase/${id}`, perm: 'return.order.view', activityType: 'purchase_return', route: id => `/returns/purchase/${id}` },
  transfer: { path: id => `/api/transfer/${id}`, perm: 'transfer.order.view', activityType: 'transfer_order', route: id => `/transfer/${id}` },
  stockcheck: { path: id => `/api/stockcheck/${id}`, perm: 'stockcheck.view', activityType: 'stockcheck', route: id => `/stockcheck/${id}` },
  receipt: { path: id => `/api/payments/receipts/${id}`, perm: 'payment.view', route: () => '/payments/receivable' },
  statement: { path: id => `/api/payments/statements/${id}`, perm: 'payment.view', route: () => '/payments/receivable' },
  refund: { path: id => `/api/refunds/${id}`, perm: 'refund.order.view', route: () => '/refunds' },
  supplier_refund: { path: id => `/api/supplier-refunds/${id}`, perm: 'supplier.refund.view', route: () => '/supplier-refunds' },
  expense_claim: { path: id => `/api/finance/expense-claims/${id}`, perm: 'finance.expense.view', route: () => '/finance/expenses' },
  backfill: { path: id => `/api/accounting/backfills/${id}`, permAny: ['finance.period.backfill', 'finance.period.backfill.approve'], route: () => '/accounting/backfills' },
  inbound_task: { path: id => `/api/inbound-tasks/${id}`, perm: 'inbound.order.view', route: id => `/inbound-tasks/${id}` },
  warehouse_task: { path: id => `/api/warehouse-tasks/${id}`, perm: 'warehouse.task.view', route: id => `/warehouse-tasks/${id}` },
  disposal: { path: id => `/api/disposals/${id}`, perm: 'inventory.disposal.view', route: id => `/disposals/${id}` },
  procurement_plan: { path: id => `/api/procurement/plans/${id}`, perm: 'procurement.plan.view', route: id => `/procurement/plans/${id}` },
};

export const MASTER_RESOURCE_PERMS = {
  warehouses: 'warehouse.view',
  products: 'product.view',
  categories: 'product.view',
  customers: 'customer.view',
  suppliers: 'supplier.view',
  carriers: 'logistics.view',
  finance_accounts: 'finance.account.view',
  price_lists: 'price.list.view',
  customer_price: 'price.list.view',
};

export const ORDER_DOMAIN_PERMS = {
  sale: 'sale.order.view',
  purchase: 'purchase.order.view',
  sale_return: 'return.order.view',
  purchase_return: 'return.order.view',
  transfer: 'transfer.order.view',
  stockcheck: 'stockcheck.view',
  procurement_plan: 'procurement.plan.view',
};

export const WAREHOUSE_OPS_ACTION_PERMS = {
  task_stats: { any: ['warehouse.task.view'] },
  sorting_bin_pending: { any: ['warehouse.task.assign'] },
  warehouse_tasks: { any: ['warehouse.task.view'] },
  inbound_tasks: { any: ['inbound.order.view'] },
  sale_fulfillment: { any: ['sale.order.view', 'warehouse.task.view'] },
  logistics: { any: ['logistics.view'] },
  print_diagnose: { any: ['print.job.view'] },
  overdue_containers: { any: ['inventory.view'] },
};

export const FINANCE_ACTION_PERMS = {
  party_ledger: { any: ['payment.view'] },
  unsettled_payments: { any: ['payment.view'] },
  payment_records: { any: ['payment.view'] },
  receipts: { any: ['payment.view'] },
  statements: { any: ['payment.view'] },
  statement_candidates: { any: ['payment.view'] },
  aging: { any: ['payment.view'] },
  refunds: { any: ['refund.order.view'] },
  supplier_refunds: { any: ['supplier.refund.view'] },
  expense_claims: { any: ['finance.expense.view'] },
  backfills: { any: ['finance.period.backfill', 'finance.period.backfill.approve'] },
};

export const ANALYTICS_ACTION_PERMS = {
  sale_trade: { any: ['sale.order.view'] },
  purchase_trade: { any: ['purchase.order.view'] },
  profit_analysis: { any: ['report.view'] },
  purchase_price_trend: { any: ['report.view'] },
  supplier_price_history: { any: ['purchase.order.view'] },
  customer_profile: { any: ['sale.order.view'] },
  supplier_profile: { any: ['purchase.order.view'] },
  dashboard_briefing: { any: ['dashboard.view'] },
};

export const INVENTORY_ACTION_PERMS = {
  product_stock: { all: ['inventory.view'] },
  containers: { all: ['inventory.view'] },
  reservations: { all: ['inventory.view'] },
  replenishment: { all: ['inventory.view', 'report.view'] },
  logs: { all: ['inventory.view'] },
  aging: { all: ['inventory.view', 'report.view'] },
  stock_overview: { all: ['inventory.view'] },
};

export const SEARCH_ENTITY_PERMS = {
  product: 'product.view',
  customer: 'customer.view',
  supplier: 'supplier.view',
  sale: 'sale.order.view',
  purchase: 'purchase.order.view',
};

export const HABIT_CHECK_PERMS = {
  sale: { any: ['sale.order.view', 'sale.order.create'] },
  purchase: { any: ['purchase.order.view', 'purchase.order.create'] },
};

export const BACKFILL_ACTION_PERMS = {
  approve: 'finance.period.backfill.approve',
  execute: 'finance.period.backfill',
};

export const ACCOUNTING_ACTION_PERMS = {
  companies: { any: ['accounting.ledger.view'] },
  accounts: { any: ['accounting.account.view'] },
  vouchers: { any: ['accounting.voucher.view'] },
  voucher_reconciliation: { any: ['accounting.voucher.view'] },
  trial_balance: { any: ['accounting.ledger.view'] },
  account_ledger: { any: ['accounting.ledger.view'] },
  income_statement: { any: ['accounting.ledger.view'] },
  balance_sheet: { any: ['accounting.ledger.view'] },
  cash_flow: { any: ['accounting.ledger.view'] },
  periods: { any: ['accounting.ledger.view'] },
  invoices: { any: ['invoice.view'] },
  tax_vat: { any: ['accounting.ledger.view'] },
  tax_income: { any: ['accounting.ledger.view'] },
};

export const EXTENDED_RESOURCE_PERMS = {
  disposals: 'inventory.disposal.view',
  picking_waves: 'picking.wave.view',
  fixed_assets: 'accounting.ledger.view',
  hr_employees: 'accounting.ledger.view',
  hr_payroll: 'accounting.ledger.view',
  oplogs: 'audit.log.view',
  price_changes: 'price.list.view',
  credit_overrides: 'sale.credit.override.view',
  kits: 'product.view',
};

export const EXPORT_ALLOWLIST = {
  sale_orders: { label: '导出销售订单列表', path: '/export/sale', perm: 'sale.order.view' },
  purchase_orders: { label: '导出采购订单列表', path: '/export/purchase', perm: 'purchase.order.view' },
  inventory_stock: { label: '导出当前库存明细', path: '/export/inventory', perm: 'inventory.view' },
  payments_receivable: { label: '导出应收账款列表', path: '/export/payments?type=2', perm: 'payment.view' },
  payments_payable: { label: '导出应付账款列表', path: '/export/payments?type=1', perm: 'payment.view' },
  sale_returns: { label: '导出销售退货单', path: '/export/sale-returns', perm: 'return.order.view' },
  purchase_returns: { label: '导出采购退货单', path: '/export/purchase-returns', perm: 'return.order.view' },
};

function checkRule(actor, rule) {
  if (!rule) return { allowed: true };
  if (typeof rule === 'string') {
    return hasPerm(actor, rule)
      ? { allowed: true }
      : { allowed: false, code: 'PERMISSION_DENIED', missing: [rule], message: denialReply(actor, [rule]) };
  }
  if (Array.isArray(rule.all) && rule.all.length) {
    const missing = rule.all.filter(p => !hasPerm(actor, p));
    if (missing.length) {
      return { allowed: false, code: 'PERMISSION_DENIED', missing, message: denialReply(actor, missing) };
    }
  }
  if (Array.isArray(rule.any) && rule.any.length) {
    if (!hasAnyPerm(actor, rule.any)) {
      const missing = [rule.any.join(' 或 ')];
      return { allowed: false, code: 'PERMISSION_DENIED', missing, message: denialReply(actor, missing) };
    }
  }
  if (rule.perm && !hasPerm(actor, rule.perm)) {
    return { allowed: false, code: 'PERMISSION_DENIED', missing: [rule.perm], message: denialReply(actor, [rule.perm]) };
  }
  if (Array.isArray(rule.permAny) && rule.permAny.length && !hasAnyPerm(actor, rule.permAny)) {
    const missing = [rule.permAny.join(' 或 ')];
    return { allowed: false, code: 'PERMISSION_DENIED', missing, message: denialReply(actor, missing) };
  }
  return { allowed: true };
}

export const MULTI_ACTION_TOOL_AUTH_RESOLVERS = {
  'erp.search': (argsObj, contentObj) => {
    const type = argsObj?.type ?? contentObj?.data?.type ?? contentObj?.type;
    if (type && SEARCH_ENTITY_PERMS[String(type)]) {
      return SEARCH_ENTITY_PERMS[String(type)];
    }
    const hits = Array.isArray(contentObj?.data?.hits)
      ? contentObj.data.hits
      : (Array.isArray(contentObj?.hits) ? contentObj.hits : []);
    const hitPerms = [...new Set(
      hits
        .map(h => SEARCH_ENTITY_PERMS[String(h?.type || '')])
        .filter(Boolean),
    )];
    return hitPerms.length ? { all: hitPerms } : null;
  },
  'erp.get_document': (argsObj, contentObj) => {
    const docType = argsObj?.docType ?? contentObj?.data?.docType ?? contentObj?.docType;
    return docType ? DOC_ENDPOINT_MAP[String(docType)] || null : null;
  },
  'master.list': (argsObj, contentObj) => {
    const resource = argsObj?.resource ?? contentObj?.data?.resource ?? contentObj?.resource;
    return resource ? MASTER_RESOURCE_PERMS[String(resource)] || null : null;
  },
  'inventory.inspect': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? INVENTORY_ACTION_PERMS[String(action)] || { all: ['inventory.view'] } : { all: ['inventory.view'] };
  },
  'orders.query': (argsObj, contentObj) => {
    const domain = argsObj?.domain ?? argsObj?.orderType ?? contentObj?.data?.domain ?? contentObj?.data?.orderType ?? contentObj?.domain;
    return domain ? ORDER_DOMAIN_PERMS[String(domain)] || null : null;
  },
  'warehouse.ops_query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? WAREHOUSE_OPS_ACTION_PERMS[String(action)] || null : null;
  },
  'finance.query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? FINANCE_ACTION_PERMS[String(action)] || null : null;
  },
  'analytics.query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? ANALYTICS_ACTION_PERMS[String(action)] || null : null;
  },
  'accounting.query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? ACCOUNTING_ACTION_PERMS[String(action)] || null : null;
  },
  'operations.extended_query': (argsObj, contentObj) => {
    const resource = argsObj?.resource ?? contentObj?.data?.resource ?? contentObj?.resource;
    return resource ? EXTENDED_RESOURCE_PERMS[String(resource)] || null : null;
  },
  'export.build_link': (argsObj, contentObj) => {
    const exportType = argsObj?.exportType ?? contentObj?.data?.exportType ?? contentObj?.exportType;
    return exportType ? EXPORT_ALLOWLIST[String(exportType)] || null : null;
  },
  'order.habit_check': (argsObj, contentObj) => {
    const orderType = argsObj?.orderType ?? contentObj?.data?.orderType ?? contentObj?.orderType;
    return orderType ? HABIT_CHECK_PERMS[String(orderType)] || null : null;
  },
  'finance.backfill_action': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? BACKFILL_ACTION_PERMS[String(action)] || null : null;
  },
  'memory.manage': () => ({ any: ['assistant.use'] }),
};

export function evaluateToolActionAuthorization(actor, toolName, argsObj, contentObj) {
  const resolver = MULTI_ACTION_TOOL_AUTH_RESOLVERS[toolName];
  if (!resolver) return { allowed: true };
  const rule = resolver(argsObj || {}, contentObj || {});
  if (!rule) return { allowed: true };
  return checkRule(actor, rule);
}

export function assertToolActionAuthorized(actor, toolName, argsObj) {
  const res = evaluateToolActionAuthorization(actor, toolName, argsObj, null);
  if (!res.allowed) {
    throw Object.assign(new Error(res.message || `缺少所需权限`), { status: 403, code: 'PERMISSION_DENIED' });
  }
}
