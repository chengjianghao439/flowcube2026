// 单一声明式工具注册表：Schema、权限、风险级别、预检/执行/回查与前端能力清单全部唯一事实源。
import { evaluateToolActionAuthorization } from './action-permissions.js';
import { canViewPurchasePrice } from '../purchase-price.js';
import { checkToolAuthorization } from '../perms.js';

export const R3_FORBIDDEN_CAPABILITIES = [
  { key: 'physical_delete', label: '物理删除业务单据或批量清理数据', reason: '不可逆破坏性操作，须在正式页面按内控流程执行' },
  { key: 'rbac_and_scope_mutation', label: '修改用户角色、权限或仓库授权范围', reason: '权限边界变更禁止由 AI 代办' },
  { key: 'final_business_approval', label: '代为点击高危业务最终审批（如采购审批、授信特批、报废审批）', reason: '审批决策需有权人本人于审批中心完成，确认卡不等于业务审批' },
  { key: 'direct_warehouse_ship_or_pda_scan', label: '直接发货出库、PDA 扫码拣货/复核/调拨出入库', reason: '仓库现场实物作业需在 PDA 或发货台现场核验执行' },
  { key: 'cash_settlement_and_refund', label: '资金收付款登记、应收核销与退款出账', reason: '涉及真实资金入账、账款核销与退款打款，须在财务收付款或退款页核对完整上下文后亲自操作' },
  { key: 'in_flight_sale_adjustment', label: '已占库/执行期销售单在线改单', reason: '涉及在途拣货与预占联动，须在销售订单详情页核对履约状态后改单' },
];

export const safeFnName = name => String(name).replace(/\./g, '__');
export const restoreToolName = fnName => String(fnName).replace(/__/g, '.');

export function createToolRegistry() {
  const tools = new Map();

  function register(def) {
    if (!def || !def.name) throw new Error('工具定义缺少 name');
    if (def.riskTier === 'R3') throw new Error(`禁止注册 R3 高危工具：${def.name}`);
    const normalized = {
      tier: 'core', // 'core' (Tier-1 常驻) | 'extended' (Tier-2 按需解锁)
      riskTier: 'R0', // 'R0' | 'R1' | 'R2'
      domain: 'general',
      label: def.name,
      description: '',
      parameters: { type: 'object', properties: {} },
      ...def,
    };
    tools.set(normalized.name, normalized);
    return normalized;
  }

  function registerAll(list = []) {
    for (const item of list) register(item);
  }

  function get(name) {
    return tools.get(name) || tools.get(restoreToolName(name)) || null;
  }

  function listAll() {
    return [...tools.values()];
  }

  function capability(actor, tool) {
    const auth = checkToolAuthorization(actor, tool);
    const props = tool.parameters?.properties;
    const selector = ['action','resource','domain','docType','orderType','exportType','type'].find(k=>props?.[k]?.enum);
    if (!selector || tool.internalOnly) return auth;
    const all = props[selector].enum;
    const denied = new Set(auth.missing);
    const actions = all.filter(value=>{
      const verdict = evaluateToolActionAuthorization(actor, tool.name, {[selector]:value});
      for (const key of verdict.missing || []) denied.add(key);
      return auth.allowed && verdict.allowed;
    });
    return {allowed:actions.length>0,missing:[...denied],selector,actions,actionCount:all.length};
  }

  function toOpenAiSpec(tool, cap, compact = false) {
    const brief = compact && tool.brief && tool.riskTier === 'R0';
    const parameters = cap?.selector ? { ...tool.parameters, properties: { ...tool.parameters.properties,
      [cap.selector]: { ...tool.parameters.properties[cap.selector], enum: cap.actions } } } : tool.parameters;
    // 只压缩展示文案，参数结构、必填项、权限枚举和写入约束全程保留。
    const summary = brief ? JSON.parse(JSON.stringify(parameters, (key, value) => key === 'description' && typeof value === 'string' ? undefined : value)) : parameters;
    return {
      type: 'function',
      function: {
        name: safeFnName(tool.name),
        description: `[${tool.riskTier}${tool.riskTier === 'R2' ? '·需用户确认' : ''}] ${brief ? tool.brief : tool.description}`,
        parameters: summary,
      },
    };
  }

  /**
   * 返回当前员工有权且已装配的工具清单：
   * Tier-1 核心原语 + 按权限自动预装的高频写原语（preloadByPerm）+ 已通过 tools.discover 解锁的 Tier-2 工具。
   */
  function getActiveToolSpecs(actor, unlockedNames = []) {
    const unlockedSet = new Set(Array.isArray(unlockedNames) ? unlockedNames : []);
    const specs = [];
    const names = [];
    const catalog = [];
    for (const tool of tools.values()) {
      if (tool.tier !== 'core' && !tool.preloadByPerm && !unlockedSet.has(tool.name)) continue;
      const cap = capability(actor,tool);
      if (!cap.allowed) continue;
      if (tool.onDemand && !unlockedSet.has(tool.name)) {
        catalog.push(tool.name + ' ' + tool.label.split('（')[0]);
        continue;
      }
      names.push(tool.name);
      specs.push(toOpenAiSpec(tool, cap, !unlockedSet.has(tool.name)));
    }
    return { specs, names, catalog };
  }

  /**
   * 按领域或关键词检索并解锁 Tier-2 工具（严格按当前员工 RBAC 过滤，无权工具不可见）。
   */
  function discover(actor, { query = '', domain = '', includeCore = false } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const d = String(domain || '').trim().toLowerCase();
    const tokens = q ? q.split(/[\s,，、/]+/).filter(Boolean) : [];
    const domainPool = [];
    const matched = [];
    for (const tool of tools.values()) {
      if (!includeCore && tool.tier === 'core' && !tool.onDemand) continue;
      const cap = capability(actor,tool);
      if (!cap.allowed) continue;
      if (d && tool.domain.toLowerCase() !== d) continue;
      const summary = {
        name: tool.name,
        label: tool.label,
        domain: tool.domain,
        riskTier: tool.riskTier,
        description: tool.description,
      };
      domainPool.push(summary);
      const haystack = `${tool.name} ${tool.label} ${tool.domain} ${tool.description} ${(tool.keywords || []).join(' ')}`.toLowerCase();
      if (!tokens.length || tokens.some(t => haystack.includes(t) || (t.length >= 2 && [...t.matchAll(/[\u4e00-\u9fa5]{2}/g)].some(m => haystack.includes(m[0]))))) {
        matched.push(summary);
      }
    }
    return matched.length ? matched : (d ? domainPool : matched);
  }

  /**
   * 动态生成前端「我的小满能力与权限」视图（零前端硬编码漂移）。
   */
  function getCapabilitiesForActor(actor) {
    const items = listAll()
      .filter(t => !t.internalOnly)
      .map(t => {
        const auth = capability(actor,t);
        return {
          name: t.name,
          label: t.label,
          domain: t.domain,
          riskTier: t.riskTier,
          description: t.description,
          allowed: auth.allowed,
          actions: auth.actions, actionCount: auth.actionCount,
          missingPermissions: auth.missing,
        };
      });
    return {
      purchasePrice: canViewPurchasePrice(actor),
      allowedCount: items.filter(i => i.allowed).length,
      totalCount: items.length,
      items,
      forbidden: R3_FORBIDDEN_CAPABILITIES,
    };
  }

  return {
    register,
    registerAll,
    get,
    listAll,
    toOpenAiSpec,
    capability,
    getActiveToolSpecs,
    discover,
    getCapabilitiesForActor,
  };
}
