// 有界多步推理规划器（基于 OpenAI 兼容 Tool-Calling）。
// 严格边界：
// 1. 仅暴露当前登录员工有权调用的 L1 只读工具；
// 2. 每次执行工具前复核权限，工具报错如实回传，绝不静默伪造数据；
// 3. 最终自然语言回复必须通过 verifyFactGroundedReply 事实守卫，防止编造单号/数字或谎称已落库。
import { TOOLS } from './tools.js';
import { hasPerm } from './perms.js';
import { callModelWithTools } from './llm.js';
import { buildAgentSystemPrompt } from './prompt-builder.js';
import { verifyFactGroundedReply } from './persona.js';

const PLANNER_TOOL_SCHEMAS = {
  'knowledge.search': {
    description: '检索依托现有商品大/小分类树维护的专业产品知识（如百隆、大一多选型配型、安装参数）及公司业务规则库',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或员工问题' },
        categoryId: { type: 'integer', description: '可选现有商品分类 ID（大分类或小分类）' },
        productId: { type: 'integer', description: '可选商品 ID（自动按其所属分类及上级大分类继承检索）' },
        docType: { type: 'string', enum: ['product_knowledge', 'business_rule', 'sop'], description: '可选知识类型' },
        limit: { type: 'integer', description: '最多返回条数，默认 5' },
      },
      required: ['query'],
    },
  },
  'search.global': {
    description: '按关键词搜索商品、客户、供应商或单据，用于消歧并获取稳定 ID',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索关键词' },
        type: { type: 'string', enum: ['product', 'customer', 'supplier', 'sale', 'purchase'], description: '可选对象类型过滤' },
      },
      required: ['keyword'],
    },
  },
  'inventory.query_by_product': {
    description: '按商品 ID（可选仓库 ID）查询 ACTIVE 容器实时现存',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
      required: ['productId'],
    },
  },
  'inventory.reservations': {
    description: '按商品 ID 查询当前预占明细',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
      required: ['productId'],
    },
  },
  'sale.list_orders': {
    description: '按条件查询销售订单列表（客户、状态、日期、关键字）',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '单号/客户关键词' },
        customerId: { type: 'integer', description: '客户 ID' },
        status: { type: 'integer', description: '1草稿 2已占库 3拣货中 4已出库 5已取消 6部分占库' },
        focus: { type: 'string', enum: ['pending'], description: '只看待处理/未出库订单' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        pageSize: { type: 'integer', description: '返回条数，最多 20' },
      },
    },
  },
  'purchase.list_orders': {
    description: '按条件查询采购订单列表（供应商、状态、日期、是否逾期）',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '单号/供应商关键词' },
        supplierId: { type: 'integer', description: '供应商 ID' },
        status: { type: 'integer', description: '1草稿 2已提交 3已完成 4已取消 5待审批' },
        overdueOnly: { type: 'boolean', description: '仅看逾期采购单' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        pageSize: { type: 'integer', description: '返回条数，最多 20' },
      },
    },
  },
  'reports.sale_trade': {
    description: '查询某商品卖出多少、给哪些客户出过、或某客户买过什么（销售明细与汇总，不含已取消）',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        customerId: { type: 'integer', description: '客户 ID' },
        warehouseId: { type: 'integer', description: '仓库 ID' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        keyword: { type: 'string', description: '关键词' },
      },
    },
  },
  'reports.purchase_trade': {
    description: '查询某商品采购了多少、向哪些供应商采购过、或向某供应商采购过什么（采购明细与按天/按月汇总，不含已取消）',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        supplierId: { type: 'integer', description: '供应商 ID' },
        warehouseId: { type: 'integer', description: '仓库 ID' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        keyword: { type: 'string', description: '关键词' },
      },
    },
  },
  'reports.profit_analysis': {
    description: '查询利润/毛利分析、商品毛利榜、库存价值与滞销库存',
    parameters: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      },
    },
  },
  'reports.purchase_price_trend': {
    description: '按商品 ID 查询历史采购进价月度均价波动趋势',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      },
      required: ['productId'],
    },
  },
  'reports.customer_profile': {
    description: '按客户 ID 查询客户交易画像、常买商品、常用发货仓与全公司共享客户习惯备注',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '客户 ID' },
      },
      required: ['id'],
    },
  },
  'reports.supplier_profile': {
    description: '按供应商 ID 查询供应商采购画像、常采商品、履约交期与全公司共享供应商习惯备注',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: '供应商 ID' },
      },
      required: ['id'],
    },
  },
  'payments.aging': {
    description: '查询应收/应付账龄分布与逾期欠款重点往来方',
    parameters: {
      type: 'object',
      properties: {
        topLimit: { type: 'integer', description: 'Top 往来方数量，默认 8' },
      },
    },
  },
  'returns.list': {
    description: '查询销售退货单或采购退货单列表',
    parameters: {
      type: 'object',
      properties: {
        returnType: { type: 'string', enum: ['sale', 'purchase'], description: 'sale=销售退货 purchase=采购退货' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      },
    },
  },
  'inventory.logs': {
    description: '按商品/仓库/出入库类型/日期查询库存流水',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '商品 ID' },
        warehouseId: { type: 'integer', description: '仓库 ID' },
        type: { type: 'integer', description: '1入库 2出库 3盘点调整' },
        startDate: { type: 'string', description: '开始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '结束日期 YYYY-MM-DD' },
      },
    },
  },
  'inventory.replenishment': {
    description: '查询补货建议与低库存摘要',
    parameters: {
      type: 'object',
      properties: {
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
    },
  },
  'payments.party_ledger': {
    description: '查询客户应收或供应商应付往来台账',
    parameters: {
      type: 'object',
      properties: {
        partyType: { type: 'string', enum: ['customer', 'supplier'] },
        partyId: { type: 'integer', description: '客户或供应商 ID' },
      },
      required: ['partyType', 'partyId'],
    },
  },
  'dashboard.briefing': {
    description: '读取当日经营简报（汇总、低库存、授信预警、预计到货、待审批）',
    parameters: { type: 'object', properties: {} },
  },
  'approvals.pending': {
    description: '查询当前账号待处理的审批任务队列（只读不批）',
    parameters: { type: 'object', properties: {} },
  },
  'tasks.progress': {
    description: '查询仓库作业进度与卡点（出库任务统计、分拣暂存位积压、收货订单）',
    parameters: {
      type: 'object',
      properties: {
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
    },
  },
  'print.diagnose': {
    description: '诊断条码与面单打印卡点（打印任务状态与工作站绑定状态）',
    parameters: {
      type: 'object',
      properties: {
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
    },
  },
  'operations.sale_handoff': {
    description: '按完整销售单号核对销售单交接状态（占库、出库、退货、收款进度）',
    parameters: {
      type: 'object',
      properties: {
        no: { type: 'string', description: '完整销售单号' },
        financeFocus: { type: 'boolean', description: '是否重点核对财务收款与差异' },
      },
      required: ['no'],
    },
  },
  'operations.returns': {
    description: '查询指定退货单进度与关联仓库任务',
    parameters: {
      type: 'object',
      properties: {
        no: { type: 'string', description: '退货单号或原单号' },
        returnType: { type: 'string', enum: ['sale', 'purchase'], description: 'sale=销售退货 purchase=采购退货' },
      },
    },
  },
  'operations.receipt_status': {
    description: '按完整收款单号核对收款登记、已核销额与余款状态',
    parameters: {
      type: 'object',
      properties: {
        no: { type: 'string', description: '完整收款单号' },
      },
      required: ['no'],
    },
  },
  'inventory.containers': {
    description: '查询指定商品或仓库的在库容器条码、库位与锁定明细',
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'integer', description: '可选商品 ID' },
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
        barcode: { type: 'string', description: '可选容器条码' },
      },
    },
  },
  'logistics.track': {
    description: '按销售单号、快递单号或客户关键词查询物流运单与签收状态',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '单号/快递单号/收件关键词' },
        status: { type: 'integer', description: '可选物流状态' },
      },
    },
  },
  'transfer.list': {
    description: '查询仓库调拨单列表与在途调拨状态',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '调拨单号关键词' },
        status: { type: 'integer', description: '可选调拨状态' },
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
    },
  },
  'stockcheck.list': {
    description: '查询盘点单及盘点差异列表',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '盘点单号关键词' },
        status: { type: 'integer', description: '可选盘点状态' },
        warehouseId: { type: 'integer', description: '可选仓库 ID' },
      },
    },
  },
};

const safeToolName = name => name.replace(/\./g, '__');
const restoreToolName = fnName => fnName.replace(/__/g, '.');

export function authorizedPlannerTools(actor) {
  const specs = [];
  const names = [];
  for (const [toolName, schema] of Object.entries(PLANNER_TOOL_SCHEMAS)) {
    const tool = TOOLS[toolName];
    if (!tool || tool.level !== 'L1') continue;
    if (tool.requires && !hasPerm(actor, tool.requires)) continue;
    if (Array.isArray(tool.requiresAny) && !tool.requiresAny.some(code => hasPerm(actor, code))) continue;
    names.push(toolName);
    specs.push({
      type: 'function',
      function: {
        name: safeToolName(toolName),
        description: schema.description,
        parameters: schema.parameters,
      },
    });
  }
  return { specs, names };
}

function compactFactForModel(data) {
  const serialized = JSON.stringify(data ?? null);
  if (serialized.length <= 6000) return serialized;
  return `${serialized.slice(0, 6000)}...(已截断，完整明细请到对应业务页查看)`;
}

function summarizeFactsFallback(facts) {
  if (!facts.length) return null;
  const parts = facts.map(f => `${f.tool}：${f.ok ? '已取得实时数据' : `查询失败（${f.error}）`}`);
  return `已完成以下实时查询，但当前未能生成安全摘要，请直接核对关键结果或打开对应业务页面：${parts.join('；')}。`;
}

/**
 * 判断该业务提问是否适合直接进入多步推理规划器（跳过旧单轮意图分类，避免同一句话调两次模型）。
 * 含明确写单/草稿/核销动作倾向的语句仍先交给结构化单据槽位解析。
 */
const STRUCTURED_ACTION_HINT = /(?:开单|做单|建单|下单|草稿|占库|核销|收款|到账|补货|采购单|销售单|采购草稿|销售草稿|(?:订|来|要|买)\s*(?:\d|[一二两三四五六七八九十]))/;

export function isAnalyticalBusinessQuestion(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  return /(?:分析|对比|比较|汇总|总结|评估|梳理|结合|顺便|同时|哪些.{0,12}(?:风险|问题|缺口|异常|重点|优先))/.test(t);
}

export function prefersDirectPlanner(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (isAnalyticalBusinessQuestion(t)) return true;
  return !STRUCTURED_ACTION_HINT.test(t);
}

/**
 * 运行有界多步 Tool-Calling 规划器。
 * 返回 { reply, facts, steps } 或 null（表示模型未启用、未调用成功或无法可靠回答，交由规则回退）。
 */
const TOOL_PROGRESS_LABELS = {
  'knowledge.search': '正在检索知识库…',
  'search.global': '正在定位商品与往来对象…',
  'inventory.query_by_product': '正在核对实时库存…',
  'inventory.reservations': '正在查看库存预占…',
  'sale.list_orders': '正在查询销售订单…',
  'purchase.list_orders': '正在查询采购订单…',
  'reports.sale_trade': '正在统计销售明细与销量…',
  'reports.purchase_trade': '正在统计采购明细…',
  'reports.profit_analysis': '正在计算利润与滞销库存…',
  'reports.purchase_price_trend': '正在分析采购进价趋势…',
  'payments.aging': '正在核对应收应付账龄…',
  'returns.list': '正在查询退货记录…',
  'inventory.logs': '正在查询库存流水…',
  'inventory.replenishment': '正在生成补货建议…',
  'payments.party_ledger': '正在查询往来对账台账…',
  'dashboard.briefing': '正在汇总经营简报…',
};

export async function runAgentPlanner({
  client,
  actor,
  text,
  modelCall = callModelWithTools,
  maxSteps = 4,
  knowledgeItems = [],
  memoryItems,
  experienceItems,
  history = [],
  onProgress,
} = {}) {
  onProgress?.('正在读取你的权限与工作习惯…');
  let resolvedMemories = Array.isArray(memoryItems) ? memoryItems : [];
  let resolvedExperiences = Array.isArray(experienceItems) ? experienceItems : [];
  if (memoryItems === undefined && experienceItems === undefined && client?.get) {
    try {
      const ctx = await client.get(`/api/assistant/context?q=${encodeURIComponent(String(text || '').slice(0, 300))}`);
      if (Array.isArray(ctx?.memoryItems)) resolvedMemories = ctx.memoryItems;
      if (Array.isArray(ctx?.experienceItems)) resolvedExperiences = ctx.experienceItems;
    } catch {
      // 上下文端点不可用时不阻断主推理流程。
    }
  }
  const { specs, names } = authorizedPlannerTools(actor);
  const systemPrompt = buildAgentSystemPrompt({
    actor,
    allowedToolNames: names,
    knowledgeItems,
    memoryItems: resolvedMemories,
    experienceItems: resolvedExperiences,
  });

  const recentTurns = Array.isArray(history)
    ? history
      .filter(h => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
      .slice(-6)
      .map(h => ({ role: h.role, content: h.content.slice(0, 600) }))
    : [];

  const messages = [
    { role: 'system', content: systemPrompt },
    ...recentTurns,
    { role: 'user', content: String(text || '').slice(0, 2000) },
  ];
  const facts = [];

  for (let step = 0; step < maxSteps; step++) {
    onProgress?.(step === 0 ? '正在理解问题并规划查询…' : '正在综合数据并整理回答…');
    const response = await modelCall({ messages, tools: specs });
    if (!response) return null;

    const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    if (!toolCalls.length) {
      const reply = String(response.content || '').trim();
      if (!reply) return null;
      const check = verifyFactGroundedReply(reply, facts);
      if (!check.ok) {
        const fallback = summarizeFactsFallback(facts);
        return fallback ? { reply: fallback, facts, guardedFallback: true, reason: check.reason } : null;
      }
      return { reply, facts, steps: step + 1 };
    }

    messages.push({
      role: 'assistant',
      content: response.content || '',
      tool_calls: toolCalls,
    });

    const batchCalls = toolCalls.slice(0, 4);
    if (batchCalls.length === 1) {
      const onlyName = restoreToolName(batchCalls[0]?.function?.name || '');
      onProgress?.(TOOL_PROGRESS_LABELS[onlyName] || '正在调用业务工具核对数据…');
    } else if (batchCalls.length > 1) {
      onProgress?.(`正在并行核对 ${batchCalls.length} 项业务数据…`);
    }

    const executed = await Promise.all(batchCalls.map(async (call) => {
      const rawName = call?.function?.name || '';
      const toolName = restoreToolName(rawName);
      const tool = TOOLS[toolName];
      let output;
      let fact = null;

      if (!tool || tool.level !== 'L1' || !Object.hasOwn(PLANNER_TOOL_SCHEMAS, toolName)) {
        output = { ok: false, error: `工具不可用或非只读：${toolName}` };
      } else if (tool.requires && !hasPerm(actor, tool.requires)) {
        output = { ok: false, error: `当前账号缺少 ${tool.requires} 权限` };
      } else if (Array.isArray(tool.requiresAny) && !tool.requiresAny.some(code => hasPerm(actor, code))) {
        output = { ok: false, error: `当前账号缺少 ${tool.requiresAny.join(' 或 ')} 权限` };
      } else {
        let args = {};
        try {
          args = typeof call?.function?.arguments === 'string'
            ? JSON.parse(call.function.arguments || '{}')
            : (call?.function?.arguments || {});
        } catch {
          args = {};
        }
        try {
          const data = await tool.run(client, args, actor);
          output = { ok: true, data };
          fact = { tool: toolName, ok: true, data };
        } catch (err) {
          output = { ok: false, error: err?.message || '查询失败' };
          fact = { tool: toolName, ok: false, error: output.error };
        }
      }

      return { call, toolName, output, fact };
    }));

    for (const { call, toolName, output, fact } of executed) {
      if (fact) facts.push(fact);
      messages.push({
        role: 'tool',
        tool_call_id: call.id || `${toolName}-${step}`,
        content: compactFactForModel(output),
      });
    }
  }

  const fallback = summarizeFactsFallback(facts);
  return fallback ? { reply: fallback, facts, steps: maxSteps, truncated: true } : null;
}
