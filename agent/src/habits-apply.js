// 个人习惯自动应用层：将当前账号在「我的习惯」中保存的默认仓库、客户简称、商品简称
// 安全地应用到高频确定性规则图（查库存、销售开单、手工采购、交易明细、经营分析）。
// 红线：
// 1. 默认仓库必须与 actor.warehouseIds 取交集，绝不越仓；
// 2. 只有用户本句未显式指定仓库时才兜底默认仓库；
// 3. 别名仅做精确/词边界替换，并如实记录 appliedNotes 供回复透明告知用户。
import { hasPerm } from './perms.js';

const EMPTY_HABITS = Object.freeze({
  defaultWarehouse: null,
  customerAliases: new Map(),
  productAliases: new Map(),
  rawMemories: [],
});

function parseAliasPair(item) {
  const sv = item?.structuredValue && typeof item.structuredValue === 'object' ? item.structuredValue : null;
  if (sv?.alias && sv?.target) {
    return { alias: String(sv.alias).trim(), target: String(sv.target).trim() };
  }
  const content = String(item?.content || '').trim();
  const quoted = /[「『“"'‘]([^「『“"'’」』”]{1,24})[」』”"'’]\s*(?:指(?:的是)?|就是|是指|代表|叫|为|=|＝|→)\s*[「『“"'‘]?([^，,。！？!\s」』”"'’]{2,40})/.exec(content);
  if (quoted) return { alias: quoted[1].trim(), target: quoted[2].trim() };
  const plain = /^(?:客户简称|商品简称|产品简称)?[:：]?\s*([^\s，,。！？!:：=＝→]{1,24})\s*(?:指(?:的是)?|就是|是指|代表|=|＝|→)\s*([^，,。！？!\s]{2,40})/.exec(content);
  if (plain) return { alias: plain[1].trim(), target: plain[2].trim() };
  return null;
}

function parseDefaultWarehouse(item, actor) {
  if (item?.outOfScope) return null;
  const sv = item?.structuredValue && typeof item.structuredValue === 'object' ? item.structuredValue : null;
  const allowed = Array.isArray(actor?.warehouseIds) ? actor.warehouseIds.map(Number) : null;
  if (sv?.warehouseId != null && Number.isSafeInteger(Number(sv.warehouseId)) && Number(sv.warehouseId) > 0) {
    const id = Number(sv.warehouseId);
    if (allowed && !allowed.includes(id)) return null;
    return {
      warehouseId: id,
      warehouseName: String(sv.warehouseName || '').trim() || undefined,
    };
  }
  const content = String(item?.content || '').trim();
  const m = /(?:默认(?:常用)?仓库|常用仓库|查库存默认查)\s*[:：是为]?\s*([^，,。！？!\s]{1,24}?[仓倉](?:库|庫)?)/.exec(content);
  if (m) {
    return { warehouseId: null, warehouseName: m[1].trim() };
  }
  return null;
}

export function compileActorHabits(memoryItems, actor) {
  if (!Array.isArray(memoryItems) || !memoryItems.length) return EMPTY_HABITS;
  let defaultWarehouse = null;
  const customerAliases = new Map();
  const productAliases = new Map();

  for (const item of memoryItems) {
    if (!item || item.isActive === false || item.outOfScope) continue;
    if (item.category === 'default_warehouse' && !defaultWarehouse) {
      defaultWarehouse = parseDefaultWarehouse(item, actor);
    } else if (item.category === 'customer_alias') {
      const pair = parseAliasPair(item);
      if (pair?.alias && pair?.target && pair.alias !== pair.target) {
        customerAliases.set(pair.alias, pair.target);
      }
    } else if (item.category === 'product_alias') {
      const pair = parseAliasPair(item);
      if (pair?.alias && pair?.target && pair.alias !== pair.target) {
        productAliases.set(pair.alias, pair.target);
      }
    }
  }

  return {
    defaultWarehouse,
    customerAliases,
    productAliases,
    rawMemories: memoryItems,
  };
}

export async function loadActorHabits(client, actor, opts = {}) {
  if (opts?.habits) return opts.habits;
  if (!client?.get || !actor) return EMPTY_HABITS;
  // 仅显式持有 assistant.use 权限或正式 FlowClient 下的超管会话才拉取 /api/assistant/context，
  // 避免未挂该端点的离线规则测试产生多余 GET 请求。
  const hasExplicitAssistantPerm = Array.isArray(actor.permissions) && actor.permissions.includes('assistant.use');
  if (!hasExplicitAssistantPerm && !(actor.isSuper && typeof client.baseUrl === 'string')) return EMPTY_HABITS;
  try {
    const ctx = await client.get('/api/assistant/context?q=');
    // 优先消费后端返回的结构化对象数组 structuredMemories；兼容旧单测直接传对象数组到 memoryItems。
    const rawItems = Array.isArray(ctx?.structuredMemories)
      ? ctx.structuredMemories
      : Array.isArray(ctx?.memoryItems)
        ? ctx.memoryItems.filter(item => item && typeof item === 'object')
        : [];
    return compileActorHabits(rawItems, actor);
  } catch {
    return EMPTY_HABITS;
  }
}

export function resolveAliasKeyword(keyword, aliasMap, notes, labelPrefix) {
  const raw = String(keyword || '').trim();
  if (!raw || !aliasMap || aliasMap.size === 0) return keyword;
  if (aliasMap.has(raw)) {
    const target = aliasMap.get(raw);
    if (Array.isArray(notes)) notes.push(`${labelPrefix}「${raw}」→「${target}」`);
    return target;
  }
  return keyword;
}

export function formatAppliedHabitsNote(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const uniq = [...new Set(notes)];
  return `（已按个人习惯应用：${uniq.join('；')}）`;
}

export async function attachOrderHabitAlerts(client, actor, payload) {
  if (!client?.post || !actor || !payload?.partyId || !Array.isArray(payload?.items) || !payload.items.length) {
    return [];
  }
  const hasExplicitAssistantPerm = Array.isArray(actor.permissions) && actor.permissions.includes('assistant.use');
  if (!hasExplicitAssistantPerm && !(actor.isSuper && typeof client.baseUrl === 'string')) {
    return [];
  }
  try {
    const res = await client.post('/api/assistant/order-check', {
      orderType: payload.orderType,
      partyId: Number(payload.partyId),
      ...(payload.warehouseId != null ? { warehouseId: Number(payload.warehouseId) } : {}),
      ...(payload.carrier ? { carrier: String(payload.carrier) } : {}),
      items: payload.items.map(it => ({
        productId: Number(it.productId),
        productName: it.productName || '',
        quantity: Number(it.quantity ?? it.qty ?? 0),
        unitPrice: it.unitPrice != null ? Number(it.unitPrice) : undefined,
        ...(it.warehouseId != null ? { warehouseId: Number(it.warehouseId) } : {}),
      })),
    });
    return Array.isArray(res?.alerts) ? res.alerts : [];
  } catch {
    return [];
  }
}

export function formatHabitAlertsSuffix(alerts) {
  if (!Array.isArray(alerts) || !alerts.length) return '';
  const top = alerts.slice(0, 4).map(a => `${a.severity === 'warning' ? '⚠' : 'ℹ'} ${a.title}：${a.detail}`);
  const more = alerts.length > 4 ? `（另有 ${alerts.length - 4} 条见预览卡片）` : '';
  return `\n小满习惯与防错提醒（${alerts.length}条，仅供参考不阻断提交）：\n${top.join('\n')}${more}`;
}
