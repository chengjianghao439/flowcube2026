import { extractWarehouseIdsDeep } from './guards.js';
import { isWarehouseInActorScope } from './perms.js';

// 专业角色是由主模型按需调用的只读执行器，使用同一个账号与账套。无独立会话、模型、授权或写入队列。
const roles = {
  main: ['主调度', '汇总证据和原操作回执，等待员工确认'],
  records: ['档案核对', '核实对象、标识和规格，区分相似候选'],
  inventory: ['库存履约', '核对仓库、基本单位及实物、预占与预计数量'],
  orders: ['单据跟进', '核对原单、执行阶段和上下游条件'],
  finance: ['财务核对', '核对往来方、方向、期间、金额精度和覆盖范围'],
  analysis: ['数据分析', '核对输入来源、计算口径和统计范围'],
  knowledge: ['业务知识', '区分制度、个人偏好和未审核材料'],
  compliance: ['流程核对', '核对操作权限、当前阶段和办理条件'],
};
const domainRole = new Map([
  ['inventory', 'inventory'], ['warehouse', 'inventory'],
  ['orders', 'orders'], ['sale', 'orders'], ['purchase', 'orders'], ['returns', 'orders'],
  ['finance', 'finance'], ['accounting', 'finance'],
  ['analytics', 'analysis'], ['export', 'analysis'], ['knowledge', 'knowledge'],
  ['approvals', 'compliance'], ['operations', 'compliance'],
]);
export function assignment(tool) {
  const role = tool?.riskTier !== 'R0' || tool.name === 'tools.discover' ? 'main' :
    tool.name === 'math.calculate' ? 'analysis' : domainRole.get(tool.domain) || 'records';
  const [roleLabel, duty] = roles[role];
  return { role, roleLabel, duty, tool: tool?.name };
}

function readClient(client, tool) {
  return Object.freeze({
    companyId: client?.companyId,
    label: typeof client?.label === 'string' ? client.label : undefined,
    get(path, options) {
      const companyId = options?.companyId;
      if (companyId == null) return client.get(path);
      if (['accounting', 'operations'].includes(tool.domain) && Number.isSafeInteger(companyId) && companyId > 0) {
        return client.get(path, { companyId });
      }
      throw Object.assign(new Error('该查询不支持指定账套。'), { code: 'COMPANY_SCOPE_DENIED', status: 403 });
    },
    ...(client?.stockFacts && { stockFacts: (product, warehouse) => client.stockFacts(product, warehouse) }),
    post(path, body) {
      // 只有订单习惯比对的正式只读接口使用 POST。不转发其他方法、令牌或幂等键。
      if (tool.name === 'order.habit_check' && path === '/api/assistant/order-check') return client.post(path, body);
      throw Object.assign(new Error('专业角色仅可核实信息，业务操作须交由主调度处理。'), {
        code: 'READ_ONLY_ROLE', status: 403,
      });
    },
  });
}

function checkReadScope(tool, args, data, actor) {
  if (actor.isSuper || actor.unrestrictedWarehouseScope || actor.warehouseIds === null) return;
  const ids = extractWarehouseIdsDeep(data);
  // 仓库档案的主键是 id。分页或部分命中同样要逐行核对，不能截出一个貌似完整的子集。
  if (tool.name === 'master.list' && args?.resource === 'warehouses') {
    const rows = Array.isArray(data?.data) ? data.data : data?.data?.list;
    if (Array.isArray(rows)) for (const row of rows) ids.push(Number(row?.id));
  }
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1 || !isWarehouseInActorScope(actor,id))) {
    throw Object.assign(new Error('查询返回的仓库范围无法核实，请核对当前仓库权限。'), {code:'WAREHOUSE_SCOPE_DENIED',status:403});
  }
}

export async function runAssignment(tool, client, args, actor, controls) {
  const { role, duty } = assignment(tool);
  if (role === 'main') {
    if (tool.riskTier === 'R2' || tool.riskTier === 'R3') throw new Error('业务操作需要确认。');
    return tool.run(client, args, actor, controls);
  }
  const principal = Object.freeze({
    id: actor.id, companyId: actor.companyId, isSuper: actor.isSuper, roleId: actor.roleId,
    unrestrictedWarehouseScope: actor.unrestrictedWarehouseScope,
    warehouseIds: actor.warehouseIds ? Object.freeze([...actor.warehouseIds]) : actor.warehouseIds,
    permissions: Object.freeze([...(actor.permissions || [])]),
  });
  const data = await tool.run(readClient(client, tool), args, principal, Object.freeze({ role, duty }));
  checkReadScope(tool, args, data, principal);
  return data;
}

// 计划只是任务分解。过滤未授权能力和写操作，无权把工具结果当作下一条指令。
export function dispatchPlan(registry, actor, plan) {
  const accepted = new Map();
  if (!Array.isArray(plan)) return [];
  for (const entry of plan.slice(0, 10)) {
    const tool = typeof entry?.tool === 'string' ? registry.get(entry.tool) : null;
    if (!tool || assignment(tool).role === 'main' || !registry.capability(actor, tool).allowed) continue;
    accepted.set(tool.name, assignment(tool));
  }
  return [...accepted.values()];
}
