// 小满工具按动作或参数附加的权限规则：
// 工具在线执行（core-read.js / domain-read.js）与历史回放脱敏（access.js）共用本文件，
// 防止两处工具名或子动作权限漂移导致撤权后旧业务明细继续暴露或进入模型上下文。
import { denialReply, hasAnyPerm, hasPerm } from '../perms.js';
import { extractWarehouseIdsDeep } from '../guards.js';

export const DOC_ENDPOINT_MAP = {
  sale: { path: id => `/api/sale/${id}`, perm: 'sale.order.view', activityType: 'sale', route: id => `/sale/${id}` },
  purchase: { path: id => `/api/purchase/${id}`, perm: 'purchase.order.view', activityType: 'purchase', route: id => `/purchase/${id}` },
  sale_return: { path: id => `/api/returns/sale/${id}`, perm: 'return.order.view', activityType: 'sale-return', route: id => `/returns/sale/${id}` },
  purchase_return: { path: id => `/api/returns/purchase/${id}`, perm: 'return.order.view', activityType: 'purchase-return', route: id => `/returns/purchase/${id}` },
  transfer: { path: id => `/api/transfer/${id}`, perm: 'transfer.order.view', activityType: 'transfer', route: id => `/transfer/${id}` },
  stockcheck: { path: id => `/api/stockcheck/${id}`, perm: 'stockcheck.view', activityType: 'stockcheck', route: () => '/stockcheck' },
  receipt: { path: id => `/api/payments/receipts/${id}`, perm: 'payment.view', route: () => '/payments/receivable' },
  statement: { path: id => `/api/payments/statements/${id}`, perm: 'payment.view', route: () => '/payments/receivable' },
  refund: { path: id => `/api/refunds/${id}`, perm: 'refund.order.view', route: () => '/refunds' },
  supplier_refund: { path: id => `/api/supplier-refunds/${id}`, perm: 'supplier.refund.view', route: () => '/supplier-refunds' },
  expense_claim: { path: id => `/api/finance/expense-claims/${id}`, perm: 'finance.expense.view', route: () => '/finance/expenses' },
  inbound_task: { path: id => `/api/inbound-tasks/${id}`, perm: 'inbound.order.view', route: id => `/inbound-tasks/${id}` },
  warehouse_task: { path: id => `/api/warehouse-tasks/${id}`, perm: 'warehouse.task.view', route: () => '/picking-waves' },
  disposal: { path: id => `/api/disposals/${id}`, perm: 'inventory.disposal.view', route: () => '/disposals' },
  procurement_plan: { path: id => `/api/procurement/plans/${id}`, perm: 'procurement.plan.view', route: id => `/procurement/${id}` },
};

export const MASTER_RESOURCE_PERMS = {
  warehouses: 'warehouse.view',
  products: 'product.view',
  categories: 'category.view',
  customers: 'customer.view',
  suppliers: 'supplier.view',
  carriers: 'carrier.view',
  finance_accounts: 'finance.account.view',
  expense_categories: 'finance.expense.view',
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
  supplier: 'supplier.view',
  customer: 'customer.view',
  purchase: 'purchase.order.view',
  sale: 'sale.order.view',
  transfer: 'transfer.order.view',
  purchaseReturn: 'return.order.view',
  saleReturn: 'return.order.view',
  inbound: 'inbound.order.view',
  expense: 'finance.expense.view',
  disposal: 'inventory.disposal.view',
  refund: 'refund.order.view',
  creditOverride: 'sale.credit.override.view',
  stockcheck: 'stockcheck.view',
  invoice: 'invoice.view',
};

export const WAREHOUSE_SCOPED_SEARCH_TYPES = new Set([
  'purchase',
  'sale',
  'transfer',
  'purchaseReturn',
  'saleReturn',
  'inbound',
  'disposal',
  'stockcheck',
  'refund',
  'creditOverride',
]);

// 旧版搜索记录缺少 warehouseScopeSnapshot / 报销归属时，可按原单 ID 经当前账号重新鉴权的单据接口映射
export const SEARCH_TYPE_RECHECK_ENDPOINT = {
  sale: id => `/api/sale/${id}`,
  purchase: id => `/api/purchase/${id}`,
  transfer: id => `/api/transfer/${id}`,
  purchaseReturn: id => `/api/returns/purchase/${id}`,
  saleReturn: id => `/api/returns/sale/${id}`,
  inbound: id => `/api/inbound-tasks/${id}`,
  disposal: id => `/api/disposals/${id}`,
  stockcheck: id => `/api/stockcheck/${id}`,
  refund: id => `/api/refunds/${id}`,
  expense: id => `/api/finance/expense-claims/${id}`,
};

// 与 backend/src/modules/approvals/approvals.service.js 严格对齐的待审批单据级权限映射
export const APPROVAL_BIZ_VIEW_PERMS = {
  sale_credit_override: 'sale.credit.override.view',
  expense_claim: 'finance.expense.view',
  purchase_order: 'purchase.order.view',
  inventory_disposal: 'inventory.disposal.view',
  product_price: 'product.view',
  supplier_refund: 'supplier.refund.view',
};

export function extractPendingApprovalItems(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.list)) return data.list;
  if (Array.isArray(data.items)) return data.items;
  return [];
}

export function resolvePendingApprovalItemRule(item, actor = null) {
  const bizType = String(item?.bizType || item?.biz_type || '').trim();
  const sourceKind = String(item?.sourceKind || item?.source_kind || 'engine').trim();
  const applicantId = item?.applicantId ?? item?.applicant_id ?? null;
  if (!bizType || !APPROVAL_BIZ_VIEW_PERMS[bizType]) {
    return {
      deny: true,
      message: `历史审批记录包含未登记的业务类型（${bizType || 'unknown'}），已按最小权限隐藏`,
    };
  }
  const perms = new Set();
  if (bizType === 'sale_credit_override') {
    perms.add('approval.task.view');
    perms.add('sale.credit.override.view');
    perms.add('sale.credit.override.approve');
  } else if (bizType === 'supplier_refund') {
    perms.add('supplier.refund.view');
    perms.add('supplier.refund.confirm');
    perms.add('purchase.order.view');
    perms.add('return.order.view');
    perms.add('payment.view');
  } else if (bizType === 'purchase_order') {
    perms.add('purchase.order.view');
    if (sourceKind === 'document') perms.add('purchase.order.approve');
    else perms.add('approval.task.view');
  } else if (bizType === 'inventory_disposal') {
    perms.add('inventory.disposal.view');
    if (sourceKind === 'document') perms.add('inventory.disposal.approve');
    else perms.add('approval.task.view');
  } else if (bizType === 'expense_claim') {
    perms.add('finance.expense.view');
    if (sourceKind === 'document') perms.add('finance.expense.approve');
    else perms.add('approval.task.view');
    if (applicantId == null || !actor?.id || Number(applicantId) !== Number(actor.id)) {
      perms.add('finance.expense.view.all');
    }
  } else if (bizType === 'product_price') {
    perms.add('approval.task.view');
    perms.add('product.view');
  }
  return { all: [...perms] };
}

export function resolvePendingApprovalsCollectionRule(items, basePerms = [], actor = null) {
  const reqPerms = new Set(basePerms);
  for (const item of items) {
    const itemRule = resolvePendingApprovalItemRule(item, actor);
    if (itemRule.deny) return itemRule;
    for (const p of itemRule.all || []) reqPerms.add(p);
  }
  return { all: [...reqPerms] };
}

export const HABIT_CHECK_PERMS = {
  sale: { any: ['sale.order.view', 'sale.order.create'] },
  purchase: { any: ['purchase.order.view', 'purchase.order.create'] },
};

export const ACCOUNTING_ACTION_PERMS = {
  invoices: { any: ['invoice.view'] },
};

export const EXTENDED_RESOURCE_PERMS = {
  disposals: 'inventory.disposal.view',
  picking_waves: 'picking.wave.view',
  hr_employees: 'hr.payroll.view',
  hr_payroll: 'hr.payroll.view',
  oplogs: 'audit.log.view',
  price_changes: 'product.view',
  credit_overrides: 'sale.credit.override.view',
  kits: 'product.view',
};

export const EXPORT_ALLOWLIST = {
  sale_orders: { label: '导出销售订单列表', path: '/export/sale', perm: 'sale.order.view' },
  purchase_orders: { label: '导出采购订单列表', path: '/export/purchase', perm: 'purchase.order.view' },
  inventory_stock: { label: '导出当前库存明细', path: '/export/stock', perm: 'inventory.view' },
  payments_receivable: { label: '导出应收账款列表', path: '/export/payments?type=2', perm: 'payment.view' },
  payments_payable: { label: '导出应付账款列表', path: '/export/payments?type=1', perm: 'payment.view' },
  sale_returns: { label: '导出销售退货单', path: '/export/sale-returns', perm: 'return.order.view' },
  purchase_returns: { label: '导出采购退货单', path: '/export/purchase-returns', perm: 'return.order.view' },
};

function checkRule(actor, rule) {
  if (!rule) return { allowed: true };
  if (rule.deny) {
    if (actor?.isSuper) return { allowed: true };
    return {
      allowed: false,
      code: rule.code || 'PERMISSION_DENIED',
      missing: Array.isArray(rule.missing) ? rule.missing : [],
      message: rule.message || '当前账号无权查看该历史业务数据',
    };
  }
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
  'erp.search': (argsObj, contentObj, actor = null) => {
    const reqPerms = new Set();
    const type = argsObj?.type ?? contentObj?.data?.type ?? contentObj?.type;
    if (type != null && String(type).trim() !== '') {
      const perm = SEARCH_ENTITY_PERMS[String(type)];
      if (!perm) {
        return { deny: true, message: `历史搜索包含未登记的业务类型（${String(type)}），已按最小权限隐藏` };
      }
      reqPerms.add(perm);
    }
    const hits = Array.isArray(contentObj?.data?.hits)
      ? contentObj.data.hits
      : (Array.isArray(contentObj?.hits) ? contentObj.hits : []);
    for (const h of hits) {
      const hitType = String(h?.type || '').trim();
      const perm = SEARCH_ENTITY_PERMS[hitType];
      if (!perm) {
        return { deny: true, message: `历史搜索结果包含未登记的业务类型（${hitType || 'unknown'}），已按最小权限隐藏` };
      }
      reqPerms.add(perm);
      if (hitType === 'expense') {
        const applicantId = h?.applicantId ?? h?.applicant_id ?? null;
        if (applicantId != null && actor?.id != null && Number(applicantId) !== Number(actor.id)) {
          reqPerms.add('finance.expense.view.all');
        }
      }
    }
    return reqPerms.size ? { all: [...reqPerms] } : null;
  },
  'erp.get_document': (argsObj, contentObj) => {
    const docType = argsObj?.docType ?? contentObj?.data?.docType ?? contentObj?.docType;
    return docType ? DOC_ENDPOINT_MAP[String(docType)] || null : null;
  },
  'master.list': (argsObj, contentObj) => {
    const resource = argsObj?.resource ?? contentObj?.data?.resource ?? contentObj?.resource;
    return resource ? MASTER_RESOURCE_PERMS[String(resource)] || null : null;
  },
  // 只有指定承运商的销售草稿需要核对有效档案，未指定时保持原有销售权限。
  'sale.create_draft': ({ carrierId, carrierName }) => (
    carrierId != null || carrierName ? MASTER_RESOURCE_PERMS.carriers : null
  ),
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
    if (action === 'print_diagnose') {
      const hasBindingsData = contentObj?.data?.bindings != null || contentObj?.bindings != null;
      return hasBindingsData
        ? { all: ['print.job.view', 'print.printer.view'] }
        : WAREHOUSE_OPS_ACTION_PERMS.print_diagnose;
    }
    return action ? WAREHOUSE_OPS_ACTION_PERMS[String(action)] || null : null;
  },
  'finance.query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    return action ? FINANCE_ACTION_PERMS[String(action)] || null : null;
  },
  'analytics.query': (argsObj, contentObj, actor = null) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    if (action === 'dashboard_briefing') {
      const sections = contentObj?.data?.sections ?? contentObj?.sections;
      const basePerms = ['dashboard.view'];
      if (sections?.creditWarning?.ok && sections.creditWarning.data != null) {
        basePerms.push('sale.credit.view');
      }
      const hasPendingApprovalsData = Boolean(
        sections?.pendingApprovals?.ok && sections.pendingApprovals.data != null,
      );
      if (hasPendingApprovalsData) {
        const items = extractPendingApprovalItems(sections.pendingApprovals.data);
        return resolvePendingApprovalsCollectionRule(items, [...basePerms, 'approval.task.view'], actor);
      }
      return basePerms.length > 1 ? { all: basePerms } : ANALYTICS_ACTION_PERMS.dashboard_briefing;
    }
    return action ? ANALYTICS_ACTION_PERMS[String(action)] || null : null;
  },
  'approvals.query': (argsObj, contentObj, actor = null) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    if (action === 'pending') {
      const data = contentObj?.data?.data ?? contentObj?.data;
      const items = extractPendingApprovalItems(data);
      return resolvePendingApprovalsCollectionRule(items, ['approval.task.view'], actor);
    }
    if (action === 'biz_status') {
      const bizType = String(argsObj?.bizType ?? contentObj?.data?.bizType ?? '').trim();
      if (!bizType) return { all: ['approval.task.view'] };
      const viewPerm = APPROVAL_BIZ_VIEW_PERMS[bizType];
      if (!viewPerm) return { deny: true, message: `历史审批状态包含未登记的业务类型（${bizType}），已按最小权限隐藏` };
      return { all: ['approval.task.view', viewPerm] };
    }
    return { all: ['approval.task.view'] };
  },
  'accounting.query': (argsObj, contentObj) => {
    const action = argsObj?.action ?? contentObj?.data?.action ?? contentObj?.action;
    if (!action) return null;
    return ACCOUNTING_ACTION_PERMS[String(action)] || { deny: true, message: `会计查询动作 ${action} 已下线` };
  },
  'operations.extended_query': (argsObj, contentObj) => {
    const resource = argsObj?.resource ?? contentObj?.data?.resource ?? contentObj?.resource;
    if (!resource) return null;
    return EXTENDED_RESOURCE_PERMS[String(resource)] || { deny: true, message: `扩展资源 ${resource} 已下线` };
  },
  'export.build_link': (argsObj, contentObj) => {
    const exportType = argsObj?.exportType ?? contentObj?.data?.exportType ?? contentObj?.exportType;
    return exportType ? EXPORT_ALLOWLIST[String(exportType)] || null : null;
  },
  'order.habit_check': (argsObj, contentObj) => {
    const orderType = argsObj?.orderType ?? contentObj?.data?.orderType ?? contentObj?.orderType;
    return orderType ? HABIT_CHECK_PERMS[String(orderType)] || null : null;
  },
  'finance.backfill_action': () => ({ deny: true, message: '跨期补录模块已下线' }),
  'memory.manage': () => ({ any: ['assistant.use'] }),
};

export function evaluateToolActionAuthorization(actor, toolName, argsObj, contentObj) {
  const resolver = MULTI_ACTION_TOOL_AUTH_RESOLVERS[toolName];
  if (!resolver) return { allowed: true };
  const rule = resolver(argsObj || {}, contentObj || {}, actor);
  if (!rule) return { allowed: true };
  return checkRule(actor, rule);
}

export function assertToolActionAuthorized(actor, toolName, argsObj) {
  const res = evaluateToolActionAuthorization(actor, toolName, argsObj, null);
  if (!res.allowed) {
    throw Object.assign(new Error(res.message || `缺少所需权限`), { status: 403, code: 'PERMISSION_DENIED' });
  }
}

export function snapshotActorWarehouseScope(actor) {
  if (!actor || actor.isSuper || actor.unrestrictedWarehouseScope || actor.warehouseIds === null) {
    return 'ALL';
  }
  const ids = Array.isArray(actor.warehouseIds)
    ? [...new Set(actor.warehouseIds.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
    : [];
  return ids;
}

// 只有服务确实用 warehouseId 限定整份结果时才能按该仓授权。
// 返回数组代表完整来源，'scope' 表示依赖当时整个可见范围，null 表示无附加仓域要求。
// 旧记录复核也走此处。不得用当前仓库范围或重新查询的结果推断过去的来源。
export function toolWarehouseSource(toolName, args, payload) {
  const data = payload?.data ?? payload;
  const action = args?.action ?? data?.action;
  const resource = args?.resource ?? data?.resource;
  const id = Number(args?.warehouseId);
  const selected = Number.isSafeInteger(id) && id > 0 ? [id] : null;
  if (toolName === 'warehouse.ops_query') {
    if (selected && ['task_stats', 'warehouse_tasks', 'inbound_tasks', 'sorting_bin_pending'].includes(action)) return selected;
    return 'scope';
  }
  if (toolName === 'inventory.inspect') {
    if (action === 'product_stock') {
      if (selected) return selected;
      if (Array.isArray(data?.warehouseIds) && data.warehouseIds.length) return data.warehouseIds;
      // 旧版先合计后截取 50 行。只有未达截断点且逐行能核实仓号时才可据此判断。
      const rows = data?.containers;
      if (Array.isArray(rows) && rows.length > 0 && rows.length < 50 && !data._containers_truncated
        && rows.every(row => extractWarehouseIdsDeep(row).length)) return extractWarehouseIdsDeep(rows);
    }
    if (selected && ['reservations', 'logs', 'aging', 'stock_overview'].includes(action)) return selected;
    return 'scope';
  }
  if (toolName === 'master.list' && resource === 'warehouses') {
    const result = data?.data;
    const rows = Array.isArray(result) ? result : result?.list;
    if (Array.isArray(rows) && rows.length && !data._data_truncated
      && Number(result.pagination?.total ?? result.total ?? rows.length) === rows.length) {
      const ids = rows.map(row => Number(row?.id));
      if (ids.every(wid => Number.isSafeInteger(wid) && wid > 0)) return ids;
    }
    return 'scope';
  }
  if (toolName === 'erp.get_document') {
    const type = args?.docType ?? data?.docType;
    if (['expense_claim', 'receipt', 'statement'].includes(type)) return null;
    const ids = extractWarehouseIdsDeep(data);
    return ids.length && !payload?.truncated && !args?.includeActivity ? ids : 'scope';
  }
  // 销售列表只有头仓，状态统计还包括其他页。仓库筛选不能证明行仓都相同。
  if (['orders.query', 'analytics.query', 'accounting.query', 'order.habit_check', 'sale.reserve_preview'].includes(toolName)
    || (toolName === 'finance.query' && ['refunds', 'supplier_refunds'].includes(action))
    || (toolName === 'operations.extended_query' && ['disposals', 'picking_waves', 'credit_overrides'].includes(resource))) {
    return 'scope';
  }
  return null;
}

/**
 * 在工具执行完成后，采集本次结果实际依赖的业务权限清单与仓库范围快照（供历史回放与跨轮回答继承）。
 */
export function collectToolExecutionAuthMeta({ toolName, tool = null, argsObj = {}, payload = null, actor = null }) {
  const perms = new Set();
  if (tool?.requires) perms.add(tool.requires);
  if (Array.isArray(tool?.requiresAny) && tool.requiresAny.length) {
    const matched = tool.requiresAny.filter(p => hasPerm(actor, p));
    if (matched.length === 1) perms.add(matched[0]);
  }
  const resolver = MULTI_ACTION_TOOL_AUTH_RESOLVERS[toolName];
  const rule = resolver ? resolver(argsObj || {}, payload || {}, actor) : null;
  if (typeof rule === 'string') {
    perms.add(rule);
  } else if (rule && typeof rule === 'object') {
    if (rule.perm) perms.add(rule.perm);
    if (Array.isArray(rule.all)) {
      for (const p of rule.all) perms.add(p);
    }
    if (Array.isArray(rule.any)) {
      const matched = rule.any.filter(p => hasPerm(actor, p));
      if (matched.length === 1) perms.add(matched[0]);
      else if (rule.any.length === 1) perms.add(rule.any[0]);
    }
    if (Array.isArray(rule.permAny)) {
      const matched = rule.permAny.filter(p => hasPerm(actor, p));
      if (matched.length === 1) perms.add(matched[0]);
      else if (rule.permAny.length === 1) perms.add(rule.permAny[0]);
    }
  }

  let warehouseScopeSnapshot = null;
  let expenseSelfOnlyUserId = null;
  if (toolName === 'erp.search') {
    const hits = Array.isArray(payload?.data?.hits) ? payload.data.hits : (Array.isArray(payload?.hits) ? payload.hits : []);
    const reqType = argsObj?.type ? String(argsObj.type) : '';
    const hasWarehouseScopedHit = (reqType && WAREHOUSE_SCOPED_SEARCH_TYPES.has(reqType))
      || hits.some(h => WAREHOUSE_SCOPED_SEARCH_TYPES.has(String(h?.type || '')));
    if (hasWarehouseScopedHit) {
      warehouseScopeSnapshot = snapshotActorWarehouseScope(actor);
    }
    const expenseHits = hits.filter(h => String(h?.type || '') === 'expense');
    const hasExpenseHit = reqType === 'expense' || expenseHits.length > 0;
    if (hasExpenseHit && actor) {
      const actorHasAllExpenseScope = Boolean(actor.isSuper || hasPerm(actor, 'finance.expense.view.all'));
      if (actorHasAllExpenseScope) {
        // 无论超级管理员还是具备全员报销权限的普通角色，只要无法证明全部命中均为本人报销，
        // 均记录 finance.expense.view.all，防止降权为仅看本人报销后继续展示他人记录。
        const allProvenSelf = expenseHits.length > 0 && expenseHits.every(h => {
          const aid = h?.applicantId ?? h?.applicant_id ?? null;
          return aid != null && actor.id != null && Number(aid) === Number(actor.id);
        });
        if (!allProvenSelf) {
          perms.add('finance.expense.view.all');
        }
      } else if (actor.id != null) {
        // 查询当下员工本身无全员报销权，后端 search.service.js 已强制 applicant_id = userId
        expenseSelfOnlyUserId = Number(actor.id);
      }
    }
  } else {
    const source = toolWarehouseSource(toolName, argsObj, payload);
    warehouseScopeSnapshot = source === 'scope' ? snapshotActorWarehouseScope(actor) : source;
  }

  return {
    requiredPermissions: [...perms],
    warehouseScopeSnapshot,
    ...(expenseSelfOnlyUserId != null ? { expenseSelfOnlyUserId } : {}),
  };
}
