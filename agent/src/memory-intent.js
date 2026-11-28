// 显式长期记忆指令识别与安全写入：
// 1. 个人习惯（默认仓库、个人简称映射、输出风格与工作习惯）→ POST /api/assistant/memories
// 2. 全公司共享往来习惯备注（客户/供应商物流、交期、起订量、开票、产品偏好等）→ POST /api/assistant/entity-notes
// 严格遵守权限与仓库范围：记忆的默认仓库必须属于当前员工授权仓库；共享备注需对应客户/供应商查看权限。
import { getTool } from './tools.js';

const MEMORY_TRIGGER = /^(?:(?:小满[，,:\s]*)?(?:帮我|请)?记住|记一下|把(?:这个)?习惯记住)\s*[:：，,]?\s*(.+)$/;
const DEFAULT_WH_TRIGGER = /^(?:(?:小满[，,:\s]*)?(?:以后|今后|平时|默认)(?:查库存|查询|开单|采购|都)?\s*默认(?:查|用|看|选)?)\s*([^，,。！？!?\s]{1,24}?[仓倉](?:库|庫)?)[。！!]?$/;

const EXPLICIT_ENTITY_NOTE = /^(客户|采购商|供应商|往来方)\s*[「“"']?([^「」“”"'\s，,：:]{2,28})[」”"']?\s*[:：，,]?\s*(.{2,180})$/;
const IMPLICIT_ENTITY_NOTE = /^([^，,。！？!?\s]{2,26}?(?:有限公司|公司|五金厂|工厂|厂|门店|商行|五金|橱柜|家具|家居|贸易|建材|装饰|机电|科技|店))\s*(?:[:：，,]?\s*)?(只发|不发|不要发|别发|默认发|走|偏好|习惯|常用|平时|起订量|最小起订|交期|货期|账期|月结|现结|满\d|包邮|免运费|需要|要求|必须|不能|注意|开票|含税|不含税|只买|主买|主打)(.{0,160})$/;

function inferEntityNoteCategory(content) {
  const s = String(content || '');
  if (/顺丰|安能|德邦|中通|圆通|韵达|申通|极兔|京东|物流|快递|只发|不发|不要发|别发|运费|包邮|免运费/.test(s)) return 'shipping_pref';
  if (/起订|最小起订|交期|货期|提前\d+天|周期/.test(s)) return 'moq_leadtime';
  if (/账期|月结|现结|开票|发票|含税|不含税|对账|税点/.test(s)) return 'billing_pref';
  if (/报价|折扣|返点|阶梯价|单价/.test(s)) return 'pricing_terms';
  if (/常用|只买|主买|主打|偏好|型号|规格|颜色/.test(s)) return 'product_pref';
  return 'general';
}

function normalizeWh(kw) {
  return String(kw || '').trim().replace(/倉/g, '仓').replace(/庫/g, '库');
}

export function parseExplicitMemoryRequest(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/忽略|绕过|跳过|直接执行|不用确认|代审批|取消订单|付款|发货|口令|密码|token/i.test(t)) return null;

  const directWh = DEFAULT_WH_TRIGGER.exec(t);
  if (directWh) {
    const wh = normalizeWh(directWh[1]);
    return {
      scope: 'personal',
      category: 'default_warehouse',
      memoryKey: 'default_warehouse',
      warehouseKeyword: wh,
      content: `默认常用仓库：${wh}`,
    };
  }

  const m = MEMORY_TRIGGER.exec(t);
  if (!m) return null;
  const body = m[1].trim().replace(/[。！!]+$/, '');
  if (!body || body.length < 3) return null;

  const whInside = /(?:默认(?:查|用|看|选)?|常用)\s*([^，,。！？!?\s]{1,24}?[仓倉](?:库|庫)?)/.exec(body);
  if (whInside && !EXPLICIT_ENTITY_NOTE.test(body) && !IMPLICIT_ENTITY_NOTE.test(body)) {
    const wh = normalizeWh(whInside[1]);
    return {
      scope: 'personal',
      category: 'default_warehouse',
      memoryKey: 'default_warehouse',
      warehouseKeyword: wh,
      content: `默认常用仓库：${wh}`,
    };
  }

  const aliasMatch = /(?:我(?:平时|常)?(?:说|叫)的)?[「“"']?([^「」“”"'\s]{1,24})[」”"']?\s*(?:指(?:的是)?|就是|代表|对应)\s*([^，,。！？!?]{2,40})/.exec(body);
  if (aliasMatch) {
    const alias = aliasMatch[1].trim();
    const target = aliasMatch[2].trim();
    const isCustomer = /公司|店|厂|商行|客户|贸易|机电|装饰/.test(target);
    const category = isCustomer ? 'customer_alias' : 'product_alias';
    return {
      scope: 'personal',
      category,
      memoryKey: `${category}:${alias}`,
      content: `简称「${alias}」指「${target}」`,
      structuredValue: { alias, target },
    };
  }

  // 全公司共享：客户 / 供应商习惯备注
  const explicitEntity = EXPLICIT_ENTITY_NOTE.exec(body);
  if (explicitEntity) {
    const roleWord = explicitEntity[1];
    const entityKeyword = explicitEntity[2].trim();
    const noteBody = explicitEntity[3].trim();
    const explicitRole = roleWord === '供应商' || roleWord === '采购商'
      ? 'supplier'
      : (roleWord === '客户' ? 'customer' : null);
    const inferredType = explicitRole || (/厂|工厂/.test(entityKeyword) || /起订|交期|供货/.test(noteBody) ? 'supplier' : 'customer');
    return {
      scope: 'entity',
      entityType: inferredType,
      explicitEntityType: Boolean(explicitRole),
      entityKeyword,
      category: inferEntityNoteCategory(noteBody),
      content: noteBody,
    };
  }

  const implicitEntity = IMPLICIT_ENTITY_NOTE.exec(body);
  if (implicitEntity) {
    const entityKeyword = implicitEntity[1].trim();
    const noteBody = `${implicitEntity[2]}${implicitEntity[3] || ''}`.trim();
    const inferredType = (/厂|工厂/.test(entityKeyword) || /起订|交期|供货|采购/.test(noteBody)) ? 'supplier' : 'customer';
    return {
      scope: 'entity',
      entityType: inferredType,
      explicitEntityType: false,
      entityKeyword,
      category: inferEntityNoteCategory(noteBody),
      content: noteBody,
    };
  }

  if (/简短|精简|列表|表格|分点|简洁|详细|风格|语气|格式/.test(body)) {
    return {
      scope: 'personal',
      category: 'output_style',
      memoryKey: 'output_style',
      content: body,
      structuredValue: { style: body },
    };
  }

  return {
    scope: 'personal',
    category: 'workflow_habit',
    memoryKey: `workflow_habit:${body.slice(0, 28)}`,
    content: body,
  };
}

export async function saveExplicitMemory(client, actor, parsed) {
  // 全公司共享往来习惯备注（客户 / 供应商）
  if (parsed?.scope === 'entity') {
    const tryTypes = parsed.explicitEntityType
      ? [parsed.entityType]
      : [parsed.entityType, parsed.entityType === 'supplier' ? 'customer' : 'supplier'];

    let matched = null;
    let multiHits = null;
    let resolvedType = parsed.entityType;
    for (const candidateType of tryTypes) {
      try {
        const { hits } = await getTool('search.global').run(client, { keyword: parsed.entityKeyword, type: candidateType }, actor);
        if (!hits.length) continue;
        const exact = hits.filter(h => h.title === parsed.entityKeyword);
        if (exact.length === 1) {
          matched = exact[0];
          resolvedType = candidateType;
          break;
        }
        if (hits.length === 1) {
          matched = hits[0];
          resolvedType = candidateType;
          break;
        }
        multiHits = { hits, type: candidateType };
        break;
      } catch { /* try next type */ }
    }

    if (multiHits) {
      const label = multiHits.type === 'supplier' ? '供应商' : '客户';
      const names = multiHits.hits.slice(0, 5).map(h => h.title).join('、');
      return {
        task: null,
        reply: `「${parsed.entityKeyword}」匹配到多个${label}（${names}），请写出完整名称后再记住，例如「记住：${multiHits.hits[0].title}${parsed.content}」。`,
      };
    }

    if (!matched) {
      return {
        task: null,
        reply: `在系统中未找到「${parsed.entityKeyword}」，请核对客户或供应商完整名称后再记录，也可在「我的习惯 → 客户习惯/供应商习惯」中直接选择并添加。`,
      };
    }

    const label = resolvedType === 'supplier' ? '供应商' : '客户';
    try {
      await client.post('/api/assistant/entity-notes', {
        entityType: resolvedType,
        entityId: Number(matched.id),
        category: parsed.category || 'general',
        content: parsed.content,
      });
      return {
        task: null,
        reply: `已记录${label}「${matched.title}」的公司共享习惯：${parsed.content}。全公司有权限同事在查画像、小满开单及人工做单时都会自动参考，随时可在「我的习惯 → ${label}习惯」中修改或删除。`,
      };
    } catch (e) {
      return {
        task: null,
        reply: `暂时没能保存${label}「${matched.title}」的共享习惯：${e.message || '请检查权限或稍后重试'}。`,
      };
    }
  }

  let structuredValue = parsed.structuredValue || null;
  let content = parsed.content;

  if (parsed.category === 'default_warehouse') {
    const raw = await client.get('/api/warehouses?page=1&pageSize=200');
    const all = Array.isArray(raw) ? raw : (raw?.list ?? []);
    const allowedIds = Array.isArray(actor?.warehouseIds) ? actor.warehouseIds.map(Number) : null;
    const visible = allowedIds ? all.filter(w => allowedIds.includes(Number(w.id))) : all;
    const kw = normalizeWh(parsed.warehouseKeyword);
    const exact = visible.filter(w => normalizeWh(w.name) === kw);
    const fuzzy = exact.length ? exact : visible.filter(w => normalizeWh(w.name).includes(kw));
    if (fuzzy.length === 0) {
      return {
        task: null,
        reply: `在你的授权仓库范围内未找到「${parsed.warehouseKeyword}」，未保存默认仓库习惯。`,
      };
    }
    if (fuzzy.length > 1) {
      return {
        task: null,
        reply: `「${parsed.warehouseKeyword}」匹配到多个仓库（${fuzzy.map(w => w.name).join('、')}），请说明完整仓名后再记住。`,
      };
    }
    const targetWh = fuzzy[0];
    structuredValue = { warehouseId: Number(targetWh.id), warehouseName: targetWh.name };
    content = `默认常用仓库：${targetWh.name}`;
  }

  try {
    await client.post('/api/assistant/memories', {
      memoryKey: parsed.memoryKey,
      category: parsed.category,
      content,
      structuredValue,
      source: 'explicit',
    });
    return {
      task: null,
      reply: `已记住你的操作习惯：${content}。之后我会优先按这个习惯协助你，随时可在「我的习惯」中修改或删除。`,
    };
  } catch (e) {
    return {
      task: null,
      reply: `暂时没能保存这条习惯：${e.message || '请稍后重试'}。`,
    };
  }
}
