import { collectList } from './pagination.js';
import { hasPerm } from './perms.js';
import { readWorkbench, readReturns, readReceiptStatus } from './operations-read.js';
import { readSaleHandoff } from './sale-handoff.js';
// 工具注册表（契约见《极序Agent-工具契约-MVP14》）。
// 注册表之外无接口可调；新增工具必须同步契约与评估集。
// 每个工具：{ name, level: 'L1'|'L2', run(client, args) }，run 只返回结构化事实。

const q = obj => new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

export const TASK_PROGRESS_PERMISSIONS = {
  warehouseTaskStats: 'warehouse.task.view',
  sortingBinPending: 'warehouse.task.assign',
  inboundTasks: 'inbound.order.view',
};

export const TOOLS = {
  'operations.sale_handoff': {
    level: 'L1', desc: '按授权来源核对指定销售单的交接事实',
    run: (client, { no, financeFocus, trace }, actor) => readSaleHandoff(client, actor, no, financeFocus, trace),
  },
  'operations.workbench': {
    level: 'L1', desc: '按当前权限读取岗位待办',
    run: (client, { keys, stage }, actor) => readWorkbench(client, actor, keys, stage),
  },
  'operations.returns': {
    level: 'L1', desc: '查询退货单进度与关联仓库任务', requires: 'return.order.view',
    run: (client, { no, returnType }, actor) => readReturns(client, actor, no, returnType),
  },
  'operations.receipt_status': {
    level: 'L1', desc: '按单号核对收款单登记及核销状态', requires: 'payment.view',
    run: (client, { no }) => readReceiptStatus(client, no),
  },

  'search.global': {
    level: 'L1', desc: '全局搜索：商品/客户/供应商/单据消歧定位',
    requires: 'dashboard.view',
    async run(c, { keyword, type } = {}) {
      const data = await c.get(`/api/search/?${q({ q: keyword })}`);
      const hits = Array.isArray(data) ? data : (data?.list ?? []);
      return { hits: type ? hits.filter(h => h.type === type) : hits };
    },
  },

  'inventory.query_by_product': {
    level: 'L1', desc: '按商品查库存：现存以 ACTIVE 容器实存为准',
    requires: 'inventory.view',
    async run(c, { productId, warehouseId }) {
      const data = await c.get(`/api/inventory/query-by-product?${q({ productId, warehouseId })}`);
      const containers = data?.containers ?? [];
      const active = containers; // 服务端仅返回 ACTIVE 容器，锁定信息保留
      const onHand = containers.reduce((s, x) => s + Number(x.remainingQty || 0), 0);
      return {
        productId: data?.productId ?? productId, productName: data?.productName ?? null,
        unit: data?.unit ?? null, onHand, containers: active,
        basis: 'ACTIVE容器实存合计（服务端返回明细）', asOf: new Date().toISOString(),
        raw: data,
      };
    },
  },

  'inventory.containers': {
    level: 'L1', desc: '容器明细：货在哪个容器/库位',
    requires: 'inventory.view',
    async run(c, { productId, warehouseId }) {
      const data = await c.get(`/api/inventory/containers?${q({ productId, warehouseId, page: 1, pageSize: 100 })}`);
      const list = Array.isArray(data) ? data : (data?.list ?? []);
      return { containers: list, totalQty: list.reduce((s, x) => s + Number(x.remainingQty || 0), 0) };
    },
  },

  'inventory.reservations': {
    level: 'L1', desc: '占库查询：可用量被哪些单占了',
    requires: 'inventory.view',
    async run(c, { productId, warehouseId }) {
      const data = await c.get(`/api/inventory/reservations?${q({ productId, warehouseId })}`);
      return { reservations: Array.isArray(data) ? data : (data?.list ?? data ?? []) };
    },
  },

  'inventory.replenishment': {
    level: 'L1', desc: '补货建议与低库存（与仪表盘同口径）',
    requires: 'report.view',
    async run(c, { warehouseId } = {}) {
      const [replenishment, lowStock] = await Promise.allSettled([
        collectList(c, '/api/inventory/replenishment', warehouseId == null ? {} : { warehouseId: String(warehouseId) }),
        c.get(`/api/dashboard/low-stock`),
      ]);
      // 主建议读取失败不能等同于成功的空集合；低库存仅是补充信息。
      if (replenishment.status === 'rejected') throw replenishment.reason;
      return {
        replenishment: replenishment.value,
        lowStock: lowStock.status === 'fulfilled' ? lowStock.value : null,
        errors: [replenishment, lowStock].filter(r => r.status === 'rejected').map(r => r.reason?.message),
      };
    },
  },

  'knowledge.search': {
    level: 'L1', desc: '检索商品分类知识库（依托现有大/小分类树向下继承）与公司业务规则',
    requires: 'knowledge.view',
    async run(c, { query, categoryId, productId, docType, limit = 5 } = {}) {
      const data = await c.get(`/api/knowledge/search?${q({
        q: query, categoryId, productId, docType,
        limit: Math.min(Math.max(Number(limit) || 5, 1), 10),
      })}`);
      return {
        query: data?.query ?? query,
        matchedCategories: Array.isArray(data?.matchedCategories) ? data.matchedCategories : [],
        hits: Array.isArray(data?.hits) ? data.hits : [],
        relatedProducts: Array.isArray(data?.relatedProducts) ? data.relatedProducts : [],
        asOf: new Date().toISOString(),
      };
    },
  },

  'sale.list_orders': {
    level: 'L1', desc: '按条件查询销售订单列表（客户、状态、日期、商品、仓库范围）',
    requires: 'sale.order.view',
    async run(c, { keyword, customerId, productId, warehouseId, status, startDate, endDate, focus, page = 1, pageSize = 20 } = {}) {
      const data = await c.get(`/api/sale/?${q({
        keyword, customerId, productId, warehouseId, status, startDate, endDate, focus,
        page, pageSize: Math.min(Math.max(Number(pageSize) || 20, 1), 50),
      })}`);
      const list = Array.isArray(data) ? data : (data?.list ?? []);
      return {
        list,
        total: Number(data?.total ?? list.length),
        statusCounts: data?.statusCounts ?? null,
        asOf: new Date().toISOString(),
      };
    },
  },

  'purchase.list_orders': {
    level: 'L1', desc: '按条件查询采购订单列表（供应商、状态、日期、逾期、仓库范围）',
    requires: 'purchase.order.view',
    async run(c, { keyword, supplierId, productId, warehouseId, status, startDate, endDate, overdueOnly, page = 1, pageSize = 20 } = {}) {
      const data = await c.get(`/api/purchase/?${q({
        keyword, supplierId, productId, warehouseId, status, startDate, endDate,
        overdueOnly: overdueOnly ? 'true' : undefined,
        page, pageSize: Math.min(Math.max(Number(pageSize) || 20, 1), 50),
      })}`);
      const list = Array.isArray(data) ? data : (data?.list ?? []);
      return {
        list,
        total: Number(data?.total ?? list.length),
        asOf: new Date().toISOString(),
      };
    },
  },

  'purchase.supplier_price_history': {
    level: 'L1', desc: '查询供应商对商品的历史采购成交价（排除草稿与已取消）',
    requires: 'purchase.order.view',
    async run(c, { supplierId, productId, limit = 3 }) {
      const data = await c.get(`/api/purchase/supplier-price-history?${q({ supplierId, productId, limit })}`);
      return { history: Array.isArray(data) ? data : (data?.list ?? []) };
    },
  },

  'reports.sale_trade': {
    level: 'L1', desc: '按商品/客户/日期查询销售明细、销量汇总与客户分布（不含已取消）',
    requires: 'sale.order.view',
    async run(c, { productId, customerId, warehouseId, status, startDate, endDate, keyword, limit = 50 } = {}) {
      const data = await c.get(`/api/reports/sale-trade?${q({
        productId, customerId, warehouseId, status, startDate, endDate, keyword, limit,
      })}`);
      return { ...data, asOf: new Date().toISOString() };
    },
  },

  'reports.purchase_trade': {
    level: 'L1', desc: '按商品/供应商/日期查询采购明细、采购量汇总与供应商分布（不含已取消）',
    requires: 'purchase.order.view',
    async run(c, { productId, supplierId, warehouseId, status, startDate, endDate, keyword, limit = 50 } = {}) {
      const data = await c.get(`/api/reports/purchase-trade?${q({
        productId, supplierId, warehouseId, status, startDate, endDate, keyword, limit,
      })}`);
      return { ...data, asOf: new Date().toISOString() };
    },
  },

  'reports.profit_analysis': {
    level: 'L1', desc: '查询利润/毛利分析、商品毛利榜、库存总价值与滞销库存（经营估算口径）',
    requires: 'report.view',
    async run(c, { startDate, endDate } = {}) {
      const data = await c.get(`/api/reports/profit-analysis?${q({ startDate, endDate })}`);
      return { ...data, asOf: new Date().toISOString() };
    },
  },

  'reports.purchase_price_trend': {
    level: 'L1', desc: '按商品查询已收齐采购单的月度均价波动趋势',
    requires: 'report.view',
    async run(c, { productId, startDate, endDate }) {
      const data = await c.get(`/api/reports/purchase-price-trend?${q({ productId, startDate, endDate })}`);
      return { rows: Array.isArray(data) ? data : (data?.list ?? []), asOf: new Date().toISOString() };
    },
  },

  'reports.customer_profile': {
    level: 'L1', desc: '查询客户历史业务画像与习惯（常购商品、常用仓库/承运商、复购节奏、搭配组合与公司共享备注）',
    requires: 'sale.order.view',
    async run(c, { id, customerId }) {
      const targetId = Number(id ?? customerId);
      const data = await c.get(`/api/reports/customer-profile/${targetId}`);
      return { ...data, asOf: data?.asOf || new Date().toISOString() };
    },
  },

  'reports.supplier_profile': {
    level: 'L1', desc: '查询供应商历史采购画像与履约习惯（常采商品、常用入库仓、收齐率、交期与公司共享备注）',
    requires: 'purchase.order.view',
    async run(c, { id, supplierId }) {
      const targetId = Number(id ?? supplierId);
      const data = await c.get(`/api/reports/supplier-profile/${targetId}`);
      return { ...data, asOf: data?.asOf || new Date().toISOString() };
    },
  },

  'payments.aging': {
    level: 'L1', desc: '查询应收/应付账龄分桶、逾期分布与重点往来方',
    requires: 'payment.view',
    async run(c, { topLimit = 8 } = {}) {
      return c.get(`/api/payments/aging?${q({ topLimit })}`);
    },
  },

  'returns.list': {
    level: 'L1', desc: '按条件查询销售退货或采购退货列表',
    requires: 'return.order.view',
    async run(c, { returnType = 'sale', startDate, endDate, keyword, page = 1, pageSize = 20 } = {}) {
      const base = returnType === 'purchase' ? '/api/returns/purchase' : '/api/returns/sale';
      const data = await c.get(`${base}?${q({ startDate, endDate, keyword, page, pageSize })}`);
      const list = Array.isArray(data) ? data : (data?.list ?? []);
      return { list, total: Number(data?.total ?? list.length), asOf: new Date().toISOString() };
    },
  },

  'inventory.logs': {
    level: 'L1', desc: '按商品/仓库/类型/日期查询出入库库存流水',
    requires: 'inventory.view',
    async run(c, { productId, warehouseId, type, startDate, endDate, page = 1, pageSize = 20 } = {}) {
      const data = await c.get(`/api/inventory/logs?${q({ productId, warehouseId, type, startDate, endDate, page, pageSize })}`);
      const list = Array.isArray(data) ? data : (data?.list ?? []);
      return { list, total: Number(data?.total ?? list.length), asOf: new Date().toISOString() };
    },
  },

  'sale.reserve_preview': {
    level: 'L1', desc: '已有销售单的试占库（零写入）',
    requires: 'sale.order.reserve',
    async run(c, { saleOrderId }) {
      return c.get(`/api/sale/${saleOrderId}/reserve-preview`);
    },
  },

  'payments.party_ledger': {
    level: 'L1', desc: '往来台账：type 2=客户应收 / 1=供应商应付，严禁混查',
    requires: 'payment.view',
    async run(c, { partyType, partyId }) {
      const type = partyType === 'customer' ? 2 : 1;
      const data = await c.get(`/api/payments/party-ledger?${q({ type, partyId, page: 1, pageSize: 50 })}`);
      return { partyType, partyId, ledger: data };
    },
  },

  'tasks.progress': {
    level: 'L1', desc: '作业进度与卡点：出库/收货/退货任务',
    async run(c, { warehouseId } = {}, actor) {
      const result = {
        warehouseTaskStats: null, sortingBinPending: null, inboundTasks: null, returnTasks: null,
        errors: ['当前接口不支持完整退货任务汇总，请到退货页面核对'],
      };
      const paths = {
        warehouseTaskStats: `/api/warehouse-tasks/stats?${q({ warehouseId })}`,
        sortingBinPending: `/api/warehouse-tasks/sorting-bin-pending?${q({ warehouseId })}`,
        inboundTasks: `/api/inbound-tasks/?${q({ warehouseId, page: 1, pageSize: 20 })}`,
      };
      const sources = Object.keys(paths).filter(key => hasPerm(actor, TASK_PROGRESS_PERMISSIONS[key]));
      const rows = await Promise.allSettled(sources.map(key => c.get(paths[key])));
      rows.forEach((row, index) => {
        if (row.status === 'fulfilled') result[sources[index]] = row.value;
        else result.errors.push(row.reason?.message || '取数失败');
      });
      return result;
    },
  },

  'print.diagnose': {
    level: 'L1', desc: '打印卡点诊断：绑定与任务状态（两类失败分开）',
    requires: 'print.job.view',
    async run(c, { warehouseId } = {}) {
      const [jobs, bindings] = await Promise.allSettled([
        c.get(`/api/print-jobs/?${q({ warehouseId, page: 1, pageSize: 20 })}`),
        c.get(`/api/printer-bindings/?${q({ warehouseId })}`),
      ]);
      return {
        jobs: jobs.status === 'fulfilled' ? jobs.value : null,
        bindings: bindings.status === 'fulfilled' ? bindings.value : null,
        errors: [jobs, bindings].filter(r => r.status === 'rejected').map(r => r.reason?.message),
      };
    },
  },

  'approvals.pending': {
    level: 'L1', desc: '待审批查询（只查不批）',
    requires: 'approval.task.view',
    async run(c) { return c.get(`/api/approvals/pending`); },
  },

  'logistics.track': {
    level: 'L1', desc: '查询物流运单、快递单号与签收状态',
    requires: 'logistics.view',
    async run(c, { keyword, status, page = 1, pageSize = 20 } = {}) {
      return c.get(`/api/logistics/?${q({ keyword, status, page, pageSize })}`);
    },
  },

  'transfer.list': {
    level: 'L1', desc: '查询仓库调拨单列表与在途状态',
    requires: 'transfer.order.view',
    async run(c, { keyword, status, warehouseId, page = 1, pageSize = 20 } = {}) {
      return c.get(`/api/transfer/?${q({ keyword, status, warehouseId, page, pageSize })}`);
    },
  },

  'stockcheck.list': {
    level: 'L1', desc: '查询盘点单与盘点差异列表',
    requires: 'stockcheck.view',
    async run(c, { keyword, status, warehouseId, page = 1, pageSize = 20 } = {}) {
      return c.get(`/api/stockcheck/?${q({ keyword, status, warehouseId, page, pageSize })}`);
    },
  },

  'dashboard.briefing': {
    level: 'L1', desc: '经营简报聚合：每段带口径与时点，取数失败段落标注不补位',
    requires: 'dashboard.view',
    async run(c) {
      const parts = {
        summary: c.get('/api/dashboard/summary'),
        lowStock: c.get('/api/dashboard/low-stock'),
        creditWarning: c.get('/api/dashboard/credit-warning'),
        incomingPurchases: c.get('/api/dashboard/incoming-purchases'),
        pendingApprovals: c.get('/api/approvals/pending'),
      };
      const out = { asOf: new Date().toISOString(), sections: {} };
      // 所有并行请求立即挂上拒绝处理；逐个 await 会使后段的先行拒绝终止进程。
      const results = await Promise.allSettled(Object.values(parts));
      Object.keys(parts).forEach((key, index) => {
        const result = results[index];
        out.sections[key] = result.status === 'fulfilled'
          ? { ok: true, data: result.value }
          : { ok: false, error: result.reason?.message || '取数失败' };
      });
      return out;
    },
  },

  // ---------- L2 写工具：只能经任务图的确认点调用 ----------

  'sale.create_draft': {
    level: 'L2', desc: '建销售单草稿（幂等键必传）；核验=回查单据',
    requires: 'sale.order.create',
    async run(c, { payload, requestKey }) {
      const created = await c.post('/api/sale/', payload, { requestKey });
      const id = created?.id ?? created?.order?.id;
      let verified = null, verificationError = null;
      if (id) { try { verified = await c.get(`/api/sale/${id}`); } catch (e) { verificationError = e.message; } }
      return { created, verified, verificationError };
    },
  },

  'sale.reserve': {
    level: 'L2', desc: '销售单占库（独立确认）；核验=回查预占',
    requires: 'sale.order.reserve',
    async run(c, { saleOrderId, requestKey, payload }) {
      const result = await c.post(`/api/sale/${saleOrderId}/reserve`, payload, { requestKey });
      let verified = null, verificationError = null;
      try { verified = await c.get(`/api/sale/${saleOrderId}`); } catch (e) { verificationError = e.message; }
      return { result, verified, verificationError };
    },
  },

  'purchase.create_draft': {
    level: 'L2', desc: '建采购单草稿（只到草稿，confirm/approve 不在 Agent 内）',
    requires: 'purchase.order.create',
    async run(c, { payload, requestKey }) {
      const created = await c.post('/api/purchase/', payload, { requestKey });
      const id = created?.id;
      let verified = null, verificationError = null;
      if (id) { try { verified = await c.get(`/api/purchase/${id}`); } catch (e) { verificationError = e.message; } }
      return { created, verified, verificationError };
    },
  },

  'payments.receipt_suggest': {
    level: 'L2', desc: '收款核销（图 D 两段确认）：候选=未结应收账款，登记收款与核销分配分两步',
    requires: 'payment.view',
    // 核销候选：该客户未结应收账款（status=unsettled 即 status 1/2 且 balance>0）。
    // 注：/api/payments/statements/candidates 是「月结组对账单」的候选口径（按 partyName 查月结账款），
    // 不是核销候选源；核销分配最终落到 payment_records，候选以未结账款列表为准（契约 14 已同步）。
    async candidates(c, { customerId } = {}) {
      const data = await collectList(c, '/api/payments/', { type: '2', partyId: String(customerId), status: 'unsettled' });
      if (data.list.some(r => ['totalAmount', 'paidAmount', 'balance'].some(k => r[k] != null && Math.abs(Number(r[k]) * 100 - Math.round(Number(r[k]) * 100)) > 1e-6))) throw new Error('账款含不足一分的历史金额，请到原页面核对后办理，不自动舍入或登记收款');
      if (data.summary?.balance != null && Math.abs(data.list.reduce((s, r) => s + Number(r.balance), 0) - Number(data.summary.balance)) > 0.001) throw new Error('账款明细与服务端余额不一致，请重新查询');
      return data.list;
    },
    // 该客户全部应收账款（含已结清），供核销后逐笔回查核验
    async records(c, { customerId } = {}) {
      return (await collectList(c, '/api/payments/', { type: '2', partyId: String(customerId) })).list;
    },
    // 可用资金账户（登记收款必选入账账户；无账户时上层停步引导建账）
    async accounts(c) {
      const data = await c.get('/api/finance/accounts/active');
      return Array.isArray(data) ? data : (data?.list ?? []);
    },
    async detail(c, { receiptId }) {
      return c.get(`/api/payments/receipts/${receiptId}`);
    },
    // 登记收款（图 D 第一段）：payload 不带 allocations = 先挂账，核销在第二段单独确认
    async run(c, { payload, requestKey }) {
      const created = await c.post('/api/payments/receipts', payload, { requestKey });
      return { created };
    },
    // 核销分配（图 D 第二段）：allocations [{recordId, amount}]，后端同键幂等、重放回原结果
    async settle(c, { receiptId, allocations, requestKey, expectedAllocation }) {
      const result = await c.post(`/api/payments/receipts/${receiptId}/settle`,
        expectedAllocation ? { allocations, expectedAllocation } : { allocations }, { requestKey });
      return { result };
    },
  },
};

export function getTool(name) {
  const t = TOOLS[name];
  if (!t) throw new Error(`工具未注册：${name}`);
  return t;
}
