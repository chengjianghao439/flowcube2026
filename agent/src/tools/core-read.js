// Tier-1 核心正交原语（常驻上下文，覆盖跨模块检索、单据读取、库存、订单、作业、财务、报表、知识、精确计算与按需工具发现）。
import { dispatchPlan } from '../specialists.js';
import { completeStock } from '../stock-evidence.js';
import { calculatePrecise, redactSensitiveText } from '../guards.js';
import { listPlaybooks, getPlaybook } from '../playbooks/index.js';
import { hasPerm, isWarehouseInActorScope } from '../perms.js';
import {
  DOC_ENDPOINT_MAP,
  MASTER_RESOURCE_PERMS,
  ORDER_DOMAIN_PERMS,
  SEARCH_ENTITY_PERMS,
  assertToolActionAuthorized,
} from './action-permissions.js';

export const qs = obj => new URLSearchParams(
  Object.entries(obj || {}).filter(([, v]) => v !== undefined && v !== null && v !== ''),
).toString();

const clampPageSize = (v, def = 20, max = 50) => Math.min(Math.max(Number(v) || def, 1), max);

function financeCreatedRange(startDate, endDate) {
  const day = value => {
    if (value == null || (typeof value === 'string' && !value.trim())) return undefined;
    const text = typeof value === 'string' ? value.trim() : '';
    const [year, month, date] = text.split('-').map(Number);
    if (!/^[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(text)
      || date > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
      throw Object.assign(new Error('请用 YYYY-MM-DD 提供有效的创建日期'), { status: 400 });
    }
    return text;
  };
  const start = day(startDate), end = day(endDate);
  if (start && end && start > end) {
    throw Object.assign(new Error('创建起始日期不得晚于结束日期'), { status: 400 });
  }
  return { startDate: start, endDate: end };
}

export function createCoreReadTools(registry) {
  return [
    {
      name: 'tools.discover',
      label: '发现并加载扩展业务工具',
      domain: 'system',
      tier: 'core',
      riskTier: 'R0',
      internalOnly: true,
      description: '按领域或关键词发现授权能力。用 plan 分配只读任务并加载完整定义，查询和写入另行调用。',
      parameters: {
        type: 'object',
        properties: {
          plan: { type: 'array', maxItems: 10, description: '可选。跨域任务按目标列出所需只读工具，分派专业职责。此步不执行查询。',
            items: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'] } },
          query: { type: 'string', description: '意图或关键词，例如 "销售草稿"、"收款"、"会计"、"调拨"、"导出"' },
          domain: {
            type: 'string',
            enum: ['general','system','master','orders','analytics','knowledge','approvals','sale', 'purchase', 'inventory', 'finance', 'accounting', 'returns', 'warehouse', 'operations', 'export'],
            description: '可选业务域过滤',
          },
        },
      },
      async run(_client, args, actor, ctx) {
        const dispatch = dispatchPlan(registry, actor, args?.plan);
        const found = Array.isArray(args?.plan) && !args.query && !args.domain
          ? dispatch : registry.discover(actor, { query: args?.query, domain: args?.domain });
        // 只提供当前领域、当前身份可读的指南索引，不把参考材料当成计划，也不据此执行任何业务。
        const manual = registry.get('playbooks.read');
        const guides = args?.domain && manual && registry.capability(actor,manual).allowed
          ? listPlaybooks().filter(p => p.domain === args.domain) : [];
        if (ctx?.unlockTools && (found.length || dispatch.length || guides.length)) {
          ctx.unlockTools([...new Set([...found.map(f => f.name || f.tool), ...dispatch.map(f => f.tool),
            ...(guides.length ? [manual.name] : [])])]);
        }
        return {
          ...(guides.length && { guides, guidance: '可用 playbooks__read 核对必要条件，未指定的必选档案应先查询可见选项再交接。' }),
          ...(Array.isArray(args?.plan) && { dispatch }),
          unlocked: found,
          count: found.length,
          note: found.length
            ? '以上工具已装载至当前对话，下一轮可直接按其参数规范调用。'
            : '当前账号权限下没有更多匹配的扩展工具（请确认是否已在常驻工具中，或当前角色缺少对应权限）。',
        };
      },
    },

    {
      name: 'math.calculate',
      brief: '精确运算。金额用 sum_cents、diff_cents，明细用 line_totals。业务合计按输入顺序列出 sourceRefs。',
      label: '精确十进制与整数分计算器',
      domain: 'system',
      tier: 'core',
      riskTier: 'R0',
      internalOnly: true,
      description: '高精度金额/数量计算工具（基于 BigInt 整数分算术）。涉及多行金额合计、差额、占比、增长率、均价核算时优先调用本工具，严禁口算大数或浮点金额。',
      parameters: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: ['sum_cents', 'diff_cents', 'line_totals', 'ratio', 'growth_rate', 'sum', 'avg', 'min', 'max'],
            description: 'sum_cents=金额求和(按分), diff_cents=金额相减, line_totals=逐行单价×数量并汇总, ratio=分子/分母占比, growth_rate=(现期-基期)/基期',
          },
          sourceRefs: { type: 'array', items: { type: 'string' }, description: '按 values 顺序列出本轮 _facts 的字段编号，计算业务合计时使用' },
          values: { type: 'array', items: { type: 'number' }, description: '数值数组（sum_cents/diff_cents/sum/avg/min/max 用）' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                qty: { type: 'number' },
                unitPrice: { type: 'number' },
              },
              required: ['qty', 'unitPrice'],
            },
            description: '明细行数组（line_totals 用）',
          },
          numerator: { type: 'number', description: '分子 / 现期值（ratio / growth_rate 用）' },
          denominator: { type: 'number', description: '分母 / 基期值（ratio / growth_rate 用）' },
          decimals: { type: 'integer', description: '保留小数位，默认 2' },
        },
        required: ['operation'],
      },
      async run(_client, args) {
        return calculatePrecise(args || {});
      },
    },

    {
      name: 'playbooks.read',
      onDemand: true,
      label: '查阅极序业务规则与 SOP 手册',
      domain: 'knowledge',
      tier: 'core',
      riskTier: 'R0',
      internalOnly: true,
      description: '查阅极序内置业务 SOP 与口径指南（销售交接与欠款、收款核销两阶段、退货与返货不动账、库存 ACTIVE 容器与 ATP、月结对账）。不传 id 时列出所有手册目录。',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            enum: [
              'sale-handoff-and-ar',
              'receipt-and-settlement',
              'returns-and-refunds',
              'inventory-atp-and-containers',
              'monthly-reconciliation',
            ],
            description: '可选 Playbook ID；省略则返回完整目录',
          },
        },
      },
      async run(_client, { id } = {}) {
        if (!id) return { playbooks: listPlaybooks() };
        const pb = getPlaybook(id);
        if (!pb) return { error: `未找到手册 ${id}`, available: listPlaybooks() };
        return pb;
      },
    },

    {
      name: 'erp.search',
      label: '全局实体与单据消歧搜索',
      domain: 'general',
      tier: 'core',
      riskTier: 'R0',
      requires: 'dashboard.view',
      description: '按关键词搜索商品、客户、供应商、销售单、采购单等对象，用于名称消歧并获取稳定 ID 与单号。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '商品名称/货号/条码、客户名、供应商名或单号关键词' },
          type: { type: 'string', enum: Object.keys(SEARCH_ENTITY_PERMS), description: '可选对象类型过滤' },
        },
        required: ['keyword'],
      },
      async run(client, { keyword, type } = {}, actor) {
        if (type) {
          assertToolActionAuthorized(actor, 'erp.search', { type });
        }
        const data = await client.get(`/api/search/?${qs({ q: keyword, type })}`);
        const hits = Array.isArray(data) ? data : (data?.list ?? data?.data ?? []);
        const filtered = type ? hits.filter(h => h.type === type) : hits;
        return { keyword, ...(type ? { type } : {}), hits: filtered.slice(0, 30), total: filtered.length, asOf: new Date().toISOString() };
      },
    },

    {
      name: 'erp.get_document',
      label: '读取任意单据完整详情与动态时间线',
      domain: 'general',
      tier: 'core',
      riskTier: 'R0',
      description: '按单据类型与 ID（或先由单号定位）读取单据完整详情、行项目与可选单据动态操作记录。',
      parameters: {
        type: 'object',
        properties: {
          docType: {
            type: 'string',
            enum: Object.keys(DOC_ENDPOINT_MAP),
            description: '单据类型',
          },
          id: { type: 'integer', description: '单据整数 ID' },
          includeActivity: { type: 'boolean', description: '是否同时附带单据动态时间线（默认 false）' },
        },
        required: ['docType', 'id'],
      },
      async run(client, { docType, id, includeActivity = false } = {}, actor) {
        const meta = DOC_ENDPOINT_MAP[docType];
        if (!meta) throw new Error(`不支持的单据类型：${docType}`);
        assertToolActionAuthorized(actor, 'erp.get_document', { docType });
        const detail = await client.get(meta.path(Number(id)));
        let activity = null;
        let activityUnavailable = false;
        if (includeActivity && meta.activityType) {
          try {
            activity = await client.get(`/api/document-activity/${meta.activityType}/${Number(id)}`);
          } catch {
            activityUnavailable = true;
          }
        }
        return {
          docType,
          id: Number(id),
          route: meta.route ? meta.route(Number(id)) : null,
          detail,
          ...(includeActivity ? { activity, activityUnavailable: activityUnavailable || !meta.activityType } : {}),
          asOf: new Date().toISOString(),
        };
      },
      toUiBlocks(result) {
        if (!result?.route) return [];
        const docNo = result?.detail?.orderNo || result?.detail?.returnNo || result?.detail?.receiptNo || result?.detail?.transferNo || `#${result.id}`;
        return [{
          type: 'entity_links',
          items: [{ label: `打开单据 ${docNo}`, route: result.route }],
        }];
      },
    },

    {
      name: 'master.list',
      brief: '核实必选档案与选项。finance_accounts 为可用资金账户，warehouses 为可用仓库。products 按货号或名称查公开售价、规格、单位和数量精度。customer_price 仅查指定客户价格，必传 customerId 与 productId。进价须本轮明确询问并有权限。',
      label: '查询主数据与报价（商品/客户/供应商/仓库/账户/承运商）',
      domain: 'master',
      tier: 'core',
      riskTier: 'R0',
      description: '查询基础档案与客户价目表：warehouses（仓库）、products（商品）、categories（商品分类）、customers（客户）、suppliers（供应商）、carriers（承运商）、finance_accounts（可用资金账户）、expense_categories（费用报销类别）、price_lists（价格表）、customer_price（查询指定客户对指定商品的实时报价）。',
      parameters: {
        type: 'object',
        properties: {
          resource: {
            type: 'string',
            enum: ['warehouses', 'products', 'categories', 'customers', 'suppliers', 'carriers', 'finance_accounts', 'expense_categories', 'price_lists', 'customer_price'],
          },
          keyword: { type: 'string', description: '可选搜索关键词' },
          customerId: { type: 'integer', description: 'customer_price 时必填' },
          productId: { type: 'integer', description: 'customer_price 时必填' },
          categoryId: { type: 'integer', description: 'products 可选分类过滤' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['resource'],
      },
      async run(client, args = {}, actor) {
        const { resource, keyword, customerId, productId, categoryId, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 30, 100);
        if (!MASTER_RESOURCE_PERMS[resource]) {
          throw new Error(`不支持的主数据资源：${resource}`);
        }
        assertToolActionAuthorized(actor, 'master.list', { resource });
        if (resource === 'customer_price' && ![customerId, productId].every(id => Number.isSafeInteger(id) && id > 0)) {
          throw Object.assign(new Error('客户价格需同时指定客户和商品。'), { code:'MISSING_PRICE_SCOPE', status:400 });
        }
        const endpointMap = {
          warehouses: () => `/api/warehouses/?${qs({ keyword, page, pageSize })}`,
          products: () => `/api/products/?${qs({ keyword, categoryId, page, pageSize })}`,
          categories: () => `/api/categories/flat`,
          customers: () => `/api/customers/?${qs({ keyword, page, pageSize })}`,
          suppliers: () => `/api/suppliers/?${qs({ keyword, page, pageSize })}`,
          carriers: () => `/api/carriers/?${qs({ keyword })}`,
          finance_accounts: () => `/api/finance/accounts/active`,
          expense_categories: () => `/api/finance/expense-categories`,
          price_lists: () => `/api/price-lists/?${qs({ keyword })}`,
          customer_price: () => `/api/price-lists/customer-price?${qs({ customerId, productId })}`,
        };
        const data = await client.get(endpointMap[resource]());
        return { resource, data, asOf: new Date().toISOString() };
      },
    },

    {
      name: 'inventory.inspect',
      brief: '库存按仓核实。product_stock 必传 productId，指定仓时传 warehouseId。实存、预占、现货、在途与可承诺不可混用。',
      label: '库存全维核查（现存容器/预占/补货/流水/库龄）',
      domain: 'inventory',
      tier: 'core',
      riskTier: 'R0',
      requires: 'inventory.view',
      description: '统一核查实时库存：product_stock（按商品一次返回授权范围内全部分仓实存、预占、现货可用、预计到货和可承诺量，查库存无需再按仓重复调用）、containers（容器条码/库位/锁定明细）、reservations（预占明细）、replenishment（补货建议与低库存，需 report.view）、logs（出入库流水）、aging（库龄/效期预警，需 report.view）、stock_overview（库存汇总）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['product_stock', 'containers', 'reservations', 'replenishment', 'logs', 'aging', 'stock_overview'],
          },
          productId: { type: 'integer', description: '商品 ID' },
          warehouseId: { type: 'integer', description: '可选仓库 ID（用户指定仓库时务必传入）' },
          barcode: { type: 'string', description: '可选容器条码（containers 时有效）' },
          logType: { type: 'integer', description: 'logs 可选：1入库 2出库 3盘点调整' },
          startDate: { type: 'string', description: 'YYYY-MM-DD' },
          endDate: { type: 'string', description: 'YYYY-MM-DD' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, productId, warehouseId, barcode, logType, startDate, endDate, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 30, 100);
        assertToolActionAuthorized(actor, 'inventory.inspect', { action });
        if (action === 'product_stock') {
          if (!productId) throw new Error('product_stock 需要提供 productId');
          if (client.stockFacts) {
            const facts = await client.stockFacts(productId, warehouseId);
            if (Number(facts?.productId) !== Number(productId) || !facts.warehouseIds?.length ||
              (warehouseId != null && (facts.warehouseIds.length !== 1 || Number(facts.warehouseIds[0]) !== Number(warehouseId))) ||
              !facts.warehouseIds.every(id => isWarehouseInActorScope(actor,id)) ||
              (Array.isArray(facts.warehouses) && (facts.warehouses.length !== facts.warehouseIds.length ||
                !facts.warehouses.every((w, i) => Number(w.warehouseId) === Number(facts.warehouseIds[i]))))) throw reservationReadError();
            return { action, ...facts };
          }
          const data = await client.get(`/api/inventory/query-by-product?${qs({ productId, warehouseId })}`);
          const containers = Array.isArray(data) && !data.length ? data : data?.containers;
          if (!Array.isArray(containers)) throw reservationReadError();
          const onHand = containers.reduce((s, x) => s + stockQuantity(x?.remainingQty), 0);
          // /api/inventory/reservations 要求单个合法正整数 warehouseId；未指定仓库时按在库容器涉及仓库并行查询
          const targetWhIds = warehouseId != null
            ? [Number(warehouseId)]
            : [...new Set(containers.map(c => Number(c.warehouseId ?? c.warehouse_id)))];
          if (targetWhIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw reservationReadError();
          const resvSettled = await Promise.allSettled(
            targetWhIds.map(async wid => client.get(`/api/inventory/reservations?${qs({ productId, warehouseId: wid })}`)),
          );
          const failed = resvSettled.find(r => r.status === 'rejected' && [401, 403].includes(r.reason?.status))
            ?? resvSettled.find(r => r.status === 'rejected');
          if (failed) throw reservationReadError(failed.reason);
          const reservations = [];
          const atpWarehouseIds = [];
          let reservedQty = 0;
          let expectedQty = 0;
          let atpQty = 0;
          for (const [i, { value }] of resvSettled.entries()) {
            const items = Array.isArray(value) ? value : value?.list;
            if ((value?.productId != null && Number(value.productId) !== Number(productId))
              || (value?.warehouseId != null && Number(value.warehouseId) !== targetWhIds[i])) {
              throw reservationReadError();
            }
            if (value?.summary !== undefined) {
              const summary = value.summary;
              reservedQty += stockQuantity(summary?.reserved);
              if (summary.atp != null && summary.expected != null) {
                expectedQty += stockQuantity(summary.expected);
                atpQty += stockQuantity(summary.atp);
                atpWarehouseIds.push(targetWhIds[i]);
              }
            } else {
              // 旧接口返回完整数组或无分页的 list。分页明细受原单权限过滤，不能替代汇总。
              if (!Array.isArray(items) || value.pagination != null || value.total != null) throw reservationReadError();
              for (const item of items) {
                reservedQty += stockQuantity(item?.reservationQuantity ?? item?.quantity ?? item?.reservedQty);
              }
            }
            if (Array.isArray(items)) reservations.push(...items);
          }
          const partialAtp = atpWarehouseIds.length > 0 && atpWarehouseIds.length < targetWhIds.length;
          reservedQty = Number(reservedQty.toFixed(2));
          expectedQty = Number(expectedQty.toFixed(2));
          return {
            action,
            productId: data?.productId ?? productId,
            productName: data?.productName ?? null,
            unit: data?.unit ?? null,
            warehouseId: warehouseId ?? null,
            // 合计涉及的仓库可能不在前 50 个展示容器中。
            warehouseIds: targetWhIds,
            onHand,
            reservedQty,
            available: Math.max(0, Number((onHand - reservedQty).toFixed(2))),
            ...(atpWarehouseIds.length ? { expectedQty, atp: Math.max(0, Number(atpQty.toFixed(2))) } : {}),
            ...(partialAtp ? { atpWarehouseIds } : {}),
            basis: 'ACTIVE容器实存合计；列表可用=max(0, 现存-预占)'
              + (partialAtp ? '。预计量和可承诺量仅汇总部分仓库，不能代表全部仓库。' : ''),
            containers: containers.slice(0, 50),
            reservations: reservations.slice(0, 30),
            asOf: new Date().toISOString(),
          };
        }
        if (action === 'containers') {
          if (barcode && !productId) {
            const byBc = await client.get(`/api/inventory/containers/barcode/${encodeURIComponent(barcode)}`);
            return { action, containers: byBc ? [byBc] : [], asOf: new Date().toISOString() };
          }
          const data = await client.get(`/api/inventory/containers?${qs({ productId, warehouseId, barcode, page, pageSize })}`);
          const list = Array.isArray(data) ? data : (data?.list ?? []);
          return { action, containers: list, total: Number(data?.pagination?.total ?? data?.total ?? list.length), asOf: new Date().toISOString() };
        }
        if (action === 'reservations') {
          if (!productId || !warehouseId) {
            throw Object.assign(new Error('reservations 查询必须同时提供 productId 与 warehouseId'), { status: 400 });
          }
          const data = await client.get(`/api/inventory/reservations?${qs({ productId, warehouseId })}`);
          const list = Array.isArray(data) ? data : (data?.list ?? []);
          const summary = data && !Array.isArray(data) ? (data.summary ?? null) : null;
          return { action, summary, reservations: list, asOf: new Date().toISOString() };
        }
        if (action === 'replenishment') {
          if (!hasPerm(actor, 'report.view')) {
            throw Object.assign(new Error('查看补货建议需要 report.view 权限'), { status: 403, code: 'PERMISSION_DENIED' });
          }
          const [rep, low] = await Promise.allSettled([
            client.get(`/api/inventory/replenishment?${qs({ warehouseId, page, pageSize })}`),
            client.get('/api/dashboard/low-stock'),
          ]);
          if (rep.status === 'rejected') throw rep.reason;
          return {
            action,
            replenishment: rep.value,
            lowStock: low.status === 'fulfilled' ? low.value : null,
            asOf: new Date().toISOString(),
          };
        }
        if (action === 'logs') {
          const data = await client.get(`/api/inventory/logs?${qs({ productId, warehouseId, type: logType, startDate, endDate, page, pageSize })}`);
          return { action, data, asOf: new Date().toISOString() };
        }
        if (action === 'aging') {
          if (!hasPerm(actor, 'report.view')) {
            throw Object.assign(new Error('查看库龄分析需要 report.view 权限'), { status: 403, code: 'PERMISSION_DENIED' });
          }
          const data = await client.get(`/api/inventory/aging?${qs({ warehouseId, page, pageSize })}`);
          return { action, data, asOf: new Date().toISOString() };
        }
        const data = await client.get(`/api/inventory/stock?${qs({ warehouseId, page, pageSize })}`);
        return { action, data, asOf: new Date().toISOString() };
      },
      toUiBlocks(result) {
        if (!result?.action) return [];
        if (result.action === 'product_stock' && result.warehouses?.length) {
          const time = new Date(result.asOf).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', hour12:false });
          return [{type:'data_table',title: result.productName + '（' + result.unit + '） · ' + time + ' 北京时间',
            columns:[['warehouseName','仓库'],['onHand','实存'],['reservedQty','预占'],['available','现货可用'],
              ['expectedQty','预计到货'],['atp','可承诺'],['pickableQty','未锁实物']].map(([key,label])=>({key,label,align:key==='warehouseName'?'left':'right'})),
            rows:result.warehouses, total:result.warehouses.length,
            ...(completeStock(result) ? { stock:{
              productName:result.productName, productCode:result.productCode, unit:result.unit, asOf:result.asOf,
              allowDecimalQty:result.allowDecimalQty === true, warehouseId:result.warehouseId ?? null,
              available:result.available, expectedQty:result.expectedQty, atp:result.atp,
            } } : {}) },
            {type:'entity_links',items:[{label:'查看库存与预占',route:'/inventory',permission:'inventory.view'}]}];
        }
        if (result.action === 'replenishment') {
          return [{ type: 'entity_links', items: [{ label: '打开补货建议页', route: '/reports/replenishment', permission: 'report.view' }] }];
        }
        return [{ type: 'entity_links', items: [{ label: '打开库存管理', route: '/inventory', permission: 'inventory.view' }] }];
      },
    },

    {
      name: 'orders.query',
      label: '查询业务单据列表（销售/采购/退货/调拨/盘点/采购计划）',
      domain: 'orders',
      tier: 'core',
      riskTier: 'R0',
      description: '统一按条件分页查询各类核心业务单据列表。',
      parameters: {
        type: 'object',
        properties: {
          domain: {
            type: 'string',
            enum: ['sale', 'purchase', 'sale_return', 'purchase_return', 'transfer', 'stockcheck', 'procurement_plan'],
          },
          keyword: { type: 'string', description: '单号/客户/供应商/商品关键词' },
          customerId: { type: 'integer' },
          supplierId: { type: 'integer' },
          productId: { type: 'integer' },
          warehouseId: { type: 'integer' },
          status: { type: 'integer', description: '状态枚举值（销售:1草稿2已占库3拣货中4已出库5已取消6部分占库；采购:1草稿2已提交3已完成4已取消5待审批）' },
          focus: { type: 'string', description: '销售单可选 pending 只看待处理' },
          overdueOnly: { type: 'boolean', description: '采购单仅看逾期' },
          startDate: { type: 'string', description: 'YYYY-MM-DD' },
          endDate: { type: 'string', description: 'YYYY-MM-DD' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['domain'],
      },
      async run(client, args = {}, actor) {
        const { domain, keyword, customerId, supplierId, productId, warehouseId, status, focus, overdueOnly, startDate, endDate, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 20, 50);
        const cfg = {
          sale: { perm: ORDER_DOMAIN_PERMS.sale, url: `/api/sale/?${qs({ keyword, customerId, productId, warehouseId, status, focus, startDate, endDate, page, pageSize })}` },
          purchase: { perm: ORDER_DOMAIN_PERMS.purchase, url: `/api/purchase/?${qs({ keyword, supplierId, productId, warehouseId, status, overdueOnly: overdueOnly ? 'true' : undefined, startDate, endDate, page, pageSize })}` },
          sale_return: { perm: ORDER_DOMAIN_PERMS.sale_return, url: `/api/returns/sale?${qs({ keyword, customerId, warehouseId, status, startDate, endDate, page, pageSize })}` },
          purchase_return: { perm: ORDER_DOMAIN_PERMS.purchase_return, url: `/api/returns/purchase?${qs({ keyword, supplierId, warehouseId, status, startDate, endDate, page, pageSize })}` },
          transfer: { perm: ORDER_DOMAIN_PERMS.transfer, url: `/api/transfer/?${qs({ keyword, warehouseId, status, page, pageSize })}` },
          stockcheck: { perm: ORDER_DOMAIN_PERMS.stockcheck, url: `/api/stockcheck/?${qs({ keyword, warehouseId, status, page, pageSize })}` },
          procurement_plan: { perm: ORDER_DOMAIN_PERMS.procurement_plan, url: `/api/procurement/plans?${qs({ keyword, status, page, pageSize })}` },
        }[domain];
        if (!cfg) throw new Error(`不支持的订单域：${domain}`);
        assertToolActionAuthorized(actor, 'orders.query', { domain });
        const data = await client.get(cfg.url);
        const list = Array.isArray(data) ? data : (data?.list ?? []);
        return {
          domain,
          list,
          total: Number(data?.pagination?.total ?? data?.total ?? list.length),
          statusCounts: data?.statusCounts ?? null,
          asOf: new Date().toISOString(),
        };
      },
      toUiBlocks(result) {
        const list = Array.isArray(result?.list) ? result.list : [];
        if (!list.length) return [];
        const routePrefix = {
          sale: { prefix: '/sale', noKey: 'orderNo', perm: 'sale.order.view' },
          purchase: { prefix: '/purchase', noKey: 'orderNo', perm: 'purchase.order.view' },
          sale_return: { prefix: '/returns/sale', noKey: 'returnNo', perm: 'return.order.view' },
          purchase_return: { prefix: '/returns/purchase', noKey: 'returnNo', perm: 'return.order.view' },
          transfer: { prefix: '/transfer', noKey: 'transferNo', perm: 'transfer.order.view' },
          stockcheck: { listOnly: '/stockcheck', noKey: 'checkNo', perm: 'stockcheck.view' },
          procurement_plan: { prefix: '/procurement', noKey: 'planNo', perm: 'procurement.plan.view' },
        }[result.domain];
        if (!routePrefix) return [];
        const links = list
          .filter(row => row?.id)
          .slice(0, 5)
          .map(row => ({
            label: row[routePrefix.noKey] || row.orderNo || `#${row.id}`,
            route: routePrefix.listOnly || `${routePrefix.prefix}/${row.id}`,
            permission: routePrefix.perm,
          }));
        return links.length ? [{ type: 'entity_links', items: links }] : [];
      },
    },

    {
      name: 'warehouse.ops_query',
      brief: '仓储作业、履约、物流与打印诊断。',
      label: '仓储作业、履约、物流与打印诊断查询',
      domain: 'warehouse',
      tier: 'core',
      riskTier: 'R0',
      description: '查询仓库执行现场与卡点：task_stats（出库作业统计）、sorting_bin_pending（分拣暂存位积压）、warehouse_tasks（出库任务列表）、inbound_tasks（收货入库任务）、sale_fulfillment（某销售单履约与预占快照）、logistics（物流运单与签收状态）、print_diagnose（打印任务与打印机绑定诊断）、overdue_containers（超期滞留容器）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['task_stats', 'sorting_bin_pending', 'warehouse_tasks', 'inbound_tasks', 'sale_fulfillment', 'logistics', 'print_diagnose', 'overdue_containers'],
          },
          warehouseId: { type: 'integer' },
          saleOrderId: { type: 'integer', description: 'sale_fulfillment 时必填' },
          keyword: { type: 'string' },
          status: { type: 'integer' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, warehouseId, saleOrderId, keyword, status, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 20, 50);
        assertToolActionAuthorized(actor, 'warehouse.ops_query', { action });
        if (action === 'task_stats') {
          return { action, data: await client.get(`/api/warehouse-tasks/stats?${qs({ warehouseId })}`), asOf: new Date().toISOString() };
        }
        if (action === 'sorting_bin_pending') {
          return { action, data: await client.get(`/api/warehouse-tasks/sorting-bin-pending?${qs({ warehouseId })}`), asOf: new Date().toISOString() };
        }
        if (action === 'warehouse_tasks') {
          return { action, data: await client.get(`/api/warehouse-tasks/?${qs({ warehouseId, keyword, status, page, pageSize })}`), asOf: new Date().toISOString() };
        }
        if (action === 'inbound_tasks') {
          return { action, data: await client.get(`/api/inbound-tasks/?${qs({ warehouseId, keyword, status, page, pageSize })}`), asOf: new Date().toISOString() };
        }
        if (action === 'sale_fulfillment') {
          if (!saleOrderId) throw new Error('sale_fulfillment 需要 saleOrderId');
          return { action, data: await client.get(`/api/fulfillment/sale/${Number(saleOrderId)}`), asOf: new Date().toISOString() };
        }
        if (action === 'logistics') {
          return { action, data: await client.get(`/api/logistics/?${qs({ keyword, status, page, pageSize })}`), asOf: new Date().toISOString() };
        }
        if (action === 'print_diagnose') {
          const [jobs, bindings, stats] = await Promise.allSettled([
            client.get(`/api/print-jobs/?${qs({ warehouseId, page: 1, pageSize: 20 })}`),
            hasPerm(actor, 'print.printer.view')
              ? client.get(`/api/printer-bindings/?${qs({ warehouseId })}`)
              : Promise.resolve(null),
            client.get(`/api/print-jobs/stats?${qs({ warehouseId })}`),
          ]);
          return {
            action,
            jobs: jobs.status === 'fulfilled' ? jobs.value : null,
            bindings: bindings.status === 'fulfilled' ? bindings.value : null,
            stats: stats.status === 'fulfilled' ? stats.value : null,
            asOf: new Date().toISOString(),
          };
        }
        if (action === 'overdue_containers') {
          return { action, data: await client.get(`/api/containers/overdue?${qs({ warehouseId })}`), asOf: new Date().toISOString() };
        }
        throw new Error(`不支持的仓储操作查询：${action}`);
      },
    },

    {
      name: 'finance.query',
      brief: 'customer 应收，supplier 应付。unsettled_payments 当前未结明细和欠款（按创建日），payment_records 账款明细，party_ledger 按发生日的往来流水净额（含预收预付，不等于未结），receipts 收付款单。定向查询同时传 partyType 和 partyId。',
      label: '往来账款、收款、对账单、退款与报销查询',
      domain: 'finance',
      tier: 'core',
      riskTier: 'R0',
      description: '查询往来账款，customer 为客户应收，supplier 为供应商应付。party_ledger 按往来事件发生日，unsettled_payments（当前未结）、payment_records（账款）、statement_candidates（月结候选）按账款创建日，receipts（收付款单）按汇款日，statements 按对账单创建日，对账期间另看单据，refunds 按客户退款单创建日，实际退款日另看单据，expense_claims 按报销单创建日。aging 查账龄与逾期排行，supplier_refunds 查供应商退款单。日期按北京时间。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['party_ledger', 'unsettled_payments', 'payment_records', 'receipts', 'statements', 'statement_candidates', 'aging', 'refunds', 'supplier_refunds', 'expense_claims'],
          },
          partyType: { type: 'string', enum: ['customer', 'supplier'], description: 'customer=客户应收(type=2), supplier=供应商应付(type=1)' },
          partyId: { type: 'integer' },
          partyName: { type: 'string', description: '定向查询先确认方向和编号。账款、对账单、收付款单可传名称筛选。账龄排行只支持 topLimit。' },
          keyword: { type: 'string' },
          status: { type: 'string', description: 'receipts 可传 1 待核销、2 部分核销、3 已核销。supplier_refunds 仅支持阶段和分页，1 草稿、2 待收退款、3 已收退款、4 已取消。以上省略状态查全部阶段。unsettled_payments 固定为未结。' },
          startDate: { type: 'string', description: '起始日（含当天），YYYY-MM-DD，可单独传入' },
          endDate: { type: 'string', description: '结束日（含当天），YYYY-MM-DD，可单独传入' },
          topLimit: { type: 'integer' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, partyType, partyId, partyName, keyword, status, startDate, endDate, topLimit = 10, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 30, 100);
        const typeNum = partyType === 'supplier' ? 1 : (partyType === 'customer' ? 2 : undefined);
        assertToolActionAuthorized(actor, 'finance.query', { action });
        const describe = data => {
          const list = Array.isArray(data) ? data : data?.list;
          if (Array.isArray(list) && partyId != null && list.some(row => row.partyId != null && Number(row.partyId) !== partyId)) {
            throw Object.assign(new Error('往来单位与指定编号不一致，未展示账款。'), { status: 409, code: 'PARTY_SCOPE_CONFLICT' });
          }
          const total = Number(data?.pagination?.total ?? data?.total ?? list?.length);
          const side = partyType || (action === 'unsettled_payments' ? 'customer' : undefined);
          return { action, partyType: side, partyId, partyName, startDate, endDate, data, asOf: new Date().toISOString(),
            complete: Array.isArray(list) && page === 1 && list.length >= total,
            ...(action === 'unsettled_payments' && { basis: '创建期内发生、截至查询时未结，不能还原历史期末余额' }) };
        };
        const invalid = message => { throw Object.assign(new Error(message), {status:400}); };
        if (['refunds', 'expense_claims'].includes(action) && (partyId || partyName || partyType)) invalid('该动作不支持指定往来单位，请改查原单。');
        if (action === 'aging' && [partyType,partyId,partyName,keyword,startDate,endDate,status,args.page,args.pageSize].some(x=>x!=null && x!=='')) {
          invalid('账龄排行只反映今天全部往来方。指定单位或期间请改查往来明细，不能用排行替代。');
        }
        if (['unsettled_payments','statement_candidates','statements','payment_records','receipts','party_ledger'].includes(action)) {
          if ((partyId != null || partyName || partyType || action === 'statement_candidates') && !typeNum) invalid('请先确认是客户应收还是供应商应付。');
          if (partyId != null && (!Number.isSafeInteger(partyId) || partyId < 1)) invalid('请提供有效的往来单位编号。');
          if (action === 'party_ledger' && (partyName || keyword || status)) invalid('往来流水只支持按方向、单位编号和发生日期查询。');
          if (action === 'statement_candidates' && status) invalid('月结候选只查询尚未对账的未结记录。');
          financeCreatedRange(startDate,endDate);
        }
        if (action === 'party_ledger') {
          if (!typeNum || !partyId) throw new Error('party_ledger 必须提供 partyType 与 partyId');
          const data = await client.get(`/api/payments/party-ledger?${qs({ type: typeNum, partyId, startDate, endDate, page, pageSize })}`);
          if (data?.party?.id !== partyId || data.type !== typeNum) {
            throw Object.assign(new Error('往来流水与指定单位或收付方向不一致，未展示账款。'),
              { status:409, code:'PARTY_SCOPE_CONFLICT' });
          }
          return { ...describe(data), partyName:data.party.name, basis: '期末净额含预收预付，不能据此判断单据未结余额或是否结清。' };
        }
        if (action === 'unsettled_payments') {
          const dates = financeCreatedRange(startDate, endDate);
          const data = await client.get(`/api/payments/?${qs({ type: typeNum ?? 2, partyId, partyName, status: 'unsettled', keyword, ...dates, page, pageSize })}`);
          return describe(data);
        }
        if (action === 'payment_records') {
          const data = await client.get(`/api/payments/?${qs({ type: typeNum, partyId, partyName, status, keyword, startDate, endDate, page, pageSize })}`);
          return describe(data);
        }
        if (action === 'receipts') {
          const stage = typeof status === 'string' ? status.trim() : status;
          if (stage != null && stage !== '' && !['1', '2', '3', 1, 2, 3].includes(stage)) {
            throw Object.assign(new Error('收付款单状态请传 1 待核销、2 部分核销或 3 已核销'), { status: 400 });
          }
          const data = await client.get(`/api/payments/receipts?${qs({ type: typeNum, partyId, partyName, keyword, status: stage, startDate, endDate, page, pageSize })}`);
          return describe(data);
        }
        if (action === 'statements') {
          const dates = financeCreatedRange(startDate, endDate);
          const data = await client.get(`/api/payments/statements?${qs({ type: typeNum, partyId, partyName, keyword, status, ...dates, page, pageSize })}`);
          return describe(data);
        }
        if (action === 'statement_candidates') {
          let resolvedPartyName = String(partyName || keyword || '').trim();
          if (partyId && typeNum) {
            const masterPath = typeNum === 1 ? `/api/suppliers/${Number(partyId)}` : `/api/customers/${Number(partyId)}`;
            const masterDoc = await client.get(masterPath).catch(() => null);
            const actualName = String(masterDoc?.name || '').trim();
            if (resolvedPartyName && actualName && actualName !== resolvedPartyName) invalid('名称与编号不一致，请重新核对往来单位。');
            resolvedPartyName = actualName || resolvedPartyName;
          }
          if (!resolvedPartyName && !partyId) {
            throw Object.assign(new Error('statement_candidates 必须提供 partyName（或 partyType + partyId）'), { status: 400 });
          }
          const data = await client.get(`/api/payments/statements/candidates?${qs({ type: typeNum ?? 2, partyId, partyName: resolvedPartyName || undefined, startDate, endDate })}`);
          return describe(data);
        }
        if (action === 'aging') {
          const data = await client.get(`/api/payments/aging?${qs({ topLimit })}`);
          return describe(data);
        }
        if (action === 'refunds') {
          const dates = financeCreatedRange(startDate, endDate);
          const data = await client.get(`/api/refunds?${qs({ keyword, status, ...dates, page, pageSize })}`);
          return describe(data);
        }
        if (action === 'supplier_refunds') {
          const unsupported = Object.entries(args).some(([field, value]) =>
            !['action', 'status', 'page', 'pageSize'].includes(field)
            && !(field === 'partyType' && value === 'supplier')
            && value != null && !(typeof value === 'string' && !value.trim()));
          if (unsupported) {
            throw Object.assign(new Error('供应商退款单仅支持按业务阶段和分页查询，暂不支持关键字、日期或指定往来方等条件。'), { status: 400 });
          }
          const stage = typeof status === 'string' ? status.trim() : status;
          if (stage != null && stage !== '' && !['1', '2', '3', '4', 1, 2, 3, 4].includes(stage)) {
            throw Object.assign(new Error('供应商退款阶段请传 1 草稿、2 待收退款、3 已收退款或 4 已取消'), { status: 400 });
          }
          const data = await client.get(`/api/supplier-refunds?${qs({ status: stage, page, pageSize })}`);
          if (stage && (!Array.isArray(data?.list) || data.list.some(row =>
            row?.status !== Number(stage) && row?.status !== String(stage)))) {
            throw new Error('返回的供应商退款单与筛选阶段不符，请在供应商退款页核对。');
          }
          return describe(data);
        }
        if (action === 'expense_claims') {
          const data = await client.get(`/api/finance/expense-claims?${qs({ keyword, status, startDate, endDate, page, pageSize })}`);
          return describe(data);
        }
        throw new Error(`不支持的财务查询：${action}`);
      },
      toUiBlocks(result) {
        if (!result?.action) return [];
        const map = {
          party_ledger: result.partyType === 'supplier'
            ? { label: '打开供应商往来', route: '/payments/payable', permission: 'payment.view' }
            : { label: '打开客户往来', route: '/payments/receivable', permission: 'payment.view' },
          unsettled_payments: { label: '打开应收/应付管理', route: '/payments/receivable', permission: 'payment.view' },
          receipts: { label: '查看收款记录', route: '/payments/receivable', permission: 'payment.view' },
          statements: { label: '查看月结对账单', route: '/payments/receivable', permission: 'payment.view' },
          refunds: { label: '打开客户退款单', route: '/refunds', permission: 'refund.order.view' },
          supplier_refunds: { label: '打开供应商退款', route: '/supplier-refunds', permission: 'supplier.refund.view' },
          expense_claims: { label: '打开费用报销', route: '/finance/expenses', permission: 'finance.expense.view' },
        };
        const payment = ['party_ledger', 'unsettled_payments', 'payment_records', 'receipts', 'statements', 'statement_candidates'].includes(result.action);
        const item = payment && result.partyType === 'supplier'
          ? { label: '打开供应商往来', route: '/payments/payable', permission: 'payment.view' } : map[result.action];
        const blocks = item ? [{ type: 'entity_links', items: [item] }] : [];
        const rows = Array.isArray(result.data) ? result.data : result.data?.list;
        if (payment && rows?.length) {
          const columns = [['partyName','往来单位'], ['orderNo','原单'], ['receiptNo','收付单号'], ['statementNo','对账单号'],
            ['totalAmount','金额（元）'], ['amount','发生额（元）'], ['paidAmount','已收付（元）'], ['balance','余额（元）']]
            .filter(([key]) => rows.some(row => row[key] != null)).map(([key, label]) => ({ key, label }));
          const time = new Date(result.asOf).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', hour12:false });
          const range = result.startDate || result.endDate
            ? (result.startDate || '不限') + ' 至 ' + (result.endDate || '不限') : '全部日期';
          const side = result.partyType === 'supplier' ? '应付' : result.partyType === 'customer' ? '应收' : '往来';
          const basis = result.action === 'unsettled_payments' ? ' · 创建于所选期间且当前未结' : '';
          if (columns.length) blocks.unshift({
            type:'data_table', columns, total:Number(result.data?.pagination?.total ?? result.data?.total ?? rows.length),
            rows:rows.slice(0,20).map(row => Object.fromEntries(columns.map(c => [c.key, row[c.key]]))),
            truncated:!result.complete || rows.length > 20, asOf:result.asOf,
            title:side + basis + ' · ' + range + ' · 截至 ' + time + ' 北京时间',
          });
        }
        return blocks;
      },
    },

    {
      name: 'analytics.query',
      brief: '按统计范围读取经营分析、交易或趋势报表。',
      label: '经营分析、销采统计与客户/供应商画像',
      domain: 'analytics',
      tier: 'core',
      riskTier: 'R0',
      description: '查询经营报表与画像：sale_trade（销售统计与客户分布）、purchase_trade（采购统计与供应商分布）、profit_analysis（毛利/利润/库存价值/滞销商品）、purchase_price_trend（商品采购月度均价波动）、supplier_price_history（供应商历史采购价，conversionVerified 非真时仅供核对，不能将占位零价当成交价。unitPrice 为按历史基本价及原单位折算的参考价）、customer_profile（客户交易画像与共享备注）、supplier_profile（供应商画像与交期/备注）、dashboard_briefing（当日经营简报汇总）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['sale_trade', 'purchase_trade', 'profit_analysis', 'purchase_price_trend', 'supplier_price_history', 'customer_profile', 'supplier_profile', 'dashboard_briefing'],
          },
          productId: { type: 'integer' },
          customerId: { type: 'integer' },
          supplierId: { type: 'integer' },
          warehouseId: { type: 'integer' },
          keyword: { type: 'string' },
          startDate: { type: 'string', description: 'YYYY-MM-DD' },
          endDate: { type: 'string', description: 'YYYY-MM-DD' },
          limit: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, productId, customerId, supplierId, warehouseId, keyword, startDate, endDate, limit = 50 } = args;
        assertToolActionAuthorized(actor, 'analytics.query', { action });
        if (action === 'sale_trade') {
          return { action, data: await client.get(`/api/reports/sale-trade?${qs({ productId, customerId, warehouseId, keyword, startDate, endDate, limit })}`), asOf: new Date().toISOString() };
        }
        if (action === 'purchase_trade') {
          return { action, data: await client.get(`/api/reports/purchase-trade?${qs({ productId, supplierId, warehouseId, keyword, startDate, endDate, limit })}`), asOf: new Date().toISOString() };
        }
        if (action === 'profit_analysis') {
          return { action, data: await client.get(`/api/reports/profit-analysis?${qs({ startDate, endDate })}`), asOf: new Date().toISOString() };
        }
        if (action === 'purchase_price_trend') {
          if (!productId) throw new Error('purchase_price_trend 需要提供 productId');
          return { action, data: await client.get(`/api/reports/purchase-price-trend?${qs({ productId, startDate, endDate })}`), asOf: new Date().toISOString() };
        }
        if (action === 'supplier_price_history') {
          return { action, data: await client.get(`/api/purchase/supplier-price-history?${qs({ supplierId, productId, limit: Math.min(Number(limit) || 5, 20), quoteEvidence: 1 })}`), asOf: new Date().toISOString() };
        }
        if (action === 'customer_profile') {
          if (!customerId) throw new Error('customer_profile 需要提供 customerId');
          return { action, data: await client.get(`/api/reports/customer-profile/${Number(customerId)}`), asOf: new Date().toISOString() };
        }
        if (action === 'supplier_profile') {
          if (!supplierId) throw new Error('supplier_profile 需要提供 supplierId');
          return { action, data: await client.get(`/api/reports/supplier-profile/${Number(supplierId)}`), asOf: new Date().toISOString() };
        }
        if (action === 'dashboard_briefing') {
          const parts = {
            summary: client.get('/api/dashboard/summary'),
            lowStock: client.get('/api/dashboard/low-stock'),
            creditWarning: hasPerm(actor, 'sale.credit.view') ? client.get('/api/dashboard/credit-warning') : Promise.resolve(null),
            incomingPurchases: client.get('/api/dashboard/incoming-purchases'),
            pendingApprovals: hasPerm(actor, 'approval.task.view') ? client.get('/api/approvals/pending') : Promise.resolve(null),
          };
          const settled = await Promise.allSettled(Object.values(parts));
          const sections = {};
          Object.keys(parts).forEach((k, idx) => {
            sections[k] = settled[idx].status === 'fulfilled'
              ? { ok: true, data: settled[idx].value }
              : { ok: false, error: settled[idx].reason?.message || '取数失败' };
          });
          return { action, sections, asOf: new Date().toISOString() };
        }
        throw new Error(`不支持的分析查询：${action}`);
      },
    },

    {
      name: 'approvals.query',
      brief: '查询审批任务及进度，不代审批。',
      label: '查询待审批队列与单据审批进度',
      domain: 'approvals',
      tier: 'core',
      riskTier: 'R0',
      requires: 'approval.task.view',
      description: '查询当前账号待处理的审批任务队列，或查询某张具体业务单据的审批流实例状态（只读不批）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pending', 'biz_status'] },
          bizType: {
            type: 'string',
            enum: ['sale_credit_override', 'expense_claim', 'purchase_order', 'inventory_disposal', 'product_price'],
            description: 'biz_status 时必填',
          },
          bizId: { type: 'integer', description: 'biz_status 时必填' },
        },
        required: ['action'],
      },
      async run(client, { action, bizType, bizId } = {}, actor) {
        if (action === 'pending') {
          assertToolActionAuthorized(actor, 'approvals.query', { action });
          return { action, data: await client.get('/api/approvals/pending'), asOf: new Date().toISOString() };
        }
        if (!bizType || !bizId) throw new Error('biz_status 需要 bizType 与 bizId');
        assertToolActionAuthorized(actor, 'approvals.query', { action, bizType });
        return { action, data: await client.get(`/api/approvals/biz/${encodeURIComponent(bizType)}/${Number(bizId)}`), asOf: new Date().toISOString() };
      },
    },

    {
      name: 'knowledge.search',
      onDemand: true,
      label: '检索商品分类知识库与公司业务文档',
      domain: 'knowledge',
      tier: 'core',
      riskTier: 'R0',
      requires: 'knowledge.view',
      description: '检索依托商品大/小分类树维护的产品技术参数、配型选型资料、SOP 与公司业务规则文档。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题' },
          categoryId: { type: 'integer' },
          productId: { type: 'integer' },
          docType: { type: 'string', enum: ['product_knowledge', 'business_rule', 'sop'] },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
      async run(client, { query, categoryId, productId, docType, limit = 5 } = {}) {
        const data = await client.get(`/api/knowledge/search?${qs({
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
      toUiBlocks(result) {
        const hits = Array.isArray(result?.hits) ? result.hits : [];
        if (!hits.length) return [];
        return [{
          type: 'citations',
          items: hits.slice(0, 5).map(h => ({
            docId: h.documentId ?? h.id ?? null, version: h.version,
            title: h.title || '知识库文档',
            categoryPath: Array.isArray(h.categories)
              ? h.categories.map(c => (typeof c === 'string' ? c : (c?.fullPath || c?.name || ''))).filter(Boolean).join(' / ')
              : '',
            snippet: String(h.snippet || '').slice(0, 220),
          })),
        }];
      },
    },

    {
      name: 'order.habit_check',
      onDemand: true,
      label: '订单习惯与往来备注异常巡检',
      domain: 'orders',
      tier: 'core',
      riskTier: 'R0',
      description: '根据客户/供应商历史成交习惯与全公司共享备注，巡检拟开销售单/采购单是否存在异常仓库、异常数量、异常单价、低于成本、漏配关联商品、承运商禁忌或未满包邮门槛。',
      parameters: {
        type: 'object',
        properties: {
          orderType: { type: 'string', enum: ['sale', 'purchase'] },
          customerId: { type: 'integer' },
          supplierId: { type: 'integer' },
          warehouseId: { type: 'integer' },
          carrierName: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'integer' },
                unit: { type: 'string', description: '商品档案的基本单位，不清楚时先查询，不能猜测' },
                entryUnit: { type: 'string', description: '数量和单价对应的录入单位，默认同基本单位' },
                conversionRate: { type: 'number', description: '每个录入单位包含的基本数量，由服务端核对' },
                kind: { type: 'string', enum: ['ordinary', 'kit'], description: '套装组件用 kit，不按普通商品比价' },
                qty: { type: 'number' },
                unitPrice: { type: 'number' },
              },
              required: ['productId', 'qty'],
            },
          },
        },
        required: ['orderType', 'items'],
      },
      async run(client, args = {}, actor) {
        assertToolActionAuthorized(actor, 'order.habit_check', { orderType: args.orderType });
        const partyId = args.partyId ?? (args.orderType === 'purchase' ? args.supplierId : args.customerId);
        const carrier = args.carrier ?? args.carrierName;
        return client.post('/api/assistant/order-check', {
          orderType: args.orderType,
          ...(partyId != null ? { partyId: Number(partyId) } : {}),
          ...(args.warehouseId != null ? { warehouseId: Number(args.warehouseId) } : {}),
          ...(carrier ? { carrier } : {}),
          items: Array.isArray(args.items) ? args.items : [],
        });
      },
    },

    {
      name: 'memory.manage',
      onDemand: true,
      label: '读写个人习惯记忆与查阅往来备注',
      domain: 'knowledge',
      tier: 'core',
      riskTier: 'R1',
      description: '仅当员工明确要求“记住某个人习惯/别名/默认仓库”或查看/删除已存个人习惯、查看往来备注时调用（全公司共享往来备注请在客户/供应商/商品详情页由有权人员维护，不经免确认 R1 自动写入）。所有文本自动过滤敏感口令/手机号。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list_memories', 'save_memory', 'delete_memory', 'list_entity_notes'] },
          memoryId: { type: 'integer', description: 'delete_memory 时必填（先通过 list_memories 查出 id）' },
          category: { type: 'string', description: '记忆分类（default_warehouse/customer_alias/product_alias/output_style/workflow_habit）' },
          memoryKey: { type: 'string', description: 'save_memory 唯一键，如 default_warehouse 或 alias:大客户A' },
          content: { type: 'string', description: '要记住的内容' },
          structuredValue: { type: 'object', description: '可选结构化数据，如 { warehouseId, warehouseName }' },
          entityType: { type: 'string', enum: ['customer', 'supplier', 'product'], description: 'list_entity_notes 用' },
          entityId: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}) {
        const { action } = args;
        if (action === 'list_memories') return client.get('/api/assistant/memories');
        if (action === 'save_memory') {
          return client.post('/api/assistant/memories', {
            category: args.category || 'workflow_habit',
            memoryKey: args.memoryKey || `habit:${Date.now()}`,
            content: redactSensitiveText(String(args.content || '').trim()),
            structuredValue: args.structuredValue ?? null,
            source: 'explicit',
          });
        }
        if (action === 'delete_memory') {
          const mid = Number(args.memoryId);
          if (!Number.isInteger(mid) || mid <= 0) throw Object.assign(new Error('delete_memory 必须提供有效的 memoryId'), { status: 400 });
          return client.delete(`/api/assistant/memories/${mid}`);
        }
        if (action === 'list_entity_notes') {
          return client.get(`/api/assistant/entity-notes?${qs({ entityType: args.entityType, entityId: args.entityId })}`);
        }
        throw new Error(`不支持的记忆操作：${action}`);
      },
    },
  ];
}

function reservationReadError(reason) {
  if (reason?.name === 'AbortError') return reason;
  const status = reason?.status || 502;
  const denied = status === 401 || status === 403;
  const message = denied ? '当前登录或仓库权限不允许核查预占，请刷新权限后重试。'
    : '库存预占读取不完整，暂时无法核实可用量和可承诺量，请重新查询。';
  // 只带回上游状态和错误码，不把某一仓的原始错误、单据或部分查询结果送入回复。
  const code = /^[A-Z0-9_]{1,64}$/.test(reason?.code) ? reason.code
    : denied ? 'PERMISSION_DENIED' : 'INVENTORY_RESERVATIONS_INCOMPLETE';
  return Object.assign(new Error(message), { status, code });
}

function stockQuantity(raw) {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (!Number.isFinite(n) || n < 0) throw reservationReadError();
  return n;
}
