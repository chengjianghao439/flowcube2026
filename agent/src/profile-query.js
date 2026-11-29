// 客户与供应商（采购商）习惯画像查询图（P-profile）。
// 读取正式 /api/reports/customer-profile/:id 与 /api/reports/supplier-profile/:id，
// 返回常购/常采商品表、常用仓库/承运商、下单节奏、履约指标与全公司共享人工习惯备注。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';
import { loadActorHabits, resolveAliasKeyword, formatAppliedHabitsNote } from './habits-apply.js';

export const PROFILE_GRAPH = 'P-profile';

const SINGLE_ORDER_NO = /\b(?:SL|PC|WT|IT|RT|TR|SC|PR|SR|RC|RF|SO|PO)[-_]?\d{6,}\b/i;
const WRITE_SIGNAL = /(?:(?:开|建|做|新建|创建|生成|准备|起|下)(?:一?[个张份])?(?:销售|采购)?(?:单|草稿|订单)|占库|核销|取消|作废|删除|改价|审批|付款|发货|出库|记住|记一下)/;

const CUSTOMER_PROFILE_HINT = /(?:客户(?:画像|习惯|偏好)|业务画像|常买(?:什么|哪些)?|平时(?:都)?买(?:什么|哪些)|经常买(?:什么|哪些)|爱买(?:什么|哪些)|复购|多久下一次单|常用(?:仓库|快递|物流|承运商))/;
const SUPPLIER_PROFILE_HINT = /(?:(?:供应商|采购商)(?:画像|习惯|条款)|常采(?:什么|哪些)?|平时(?:都)?供(?:什么|哪些)|平时(?:都)?(?:向|找).{0,16}(?:采|进)|供(?:哪些|什么)货|交期(?:稳不稳|怎么样|多久)|到货率|供应商履约)/;
const GENERIC_HABIT_WORD = /(?:画像|习惯|偏好)/;
const BUSINESS_PARTY_CONTEXT = /(?:客户|供应商|采购商|有限公司|公司|五金厂|工厂|厂|门店|商行|五金|橱柜|家具|家居|贸易|建材|装饰|机电|科技|店|买|采|供|物流|快递|承运商|发货仓|入库仓)/;
const ORDER_LIST_QUERY = /(?:采购|进货|销售)(?:订单|单据|单列表)|(?:哪些|有哪些|查|看看).{0,8}(?:逾期|未到货|待审批|草稿).{0,8}(?:采购|进货|销售)?(?:订单|单)|(?:采购|进货|销售)单.{0,6}(?:逾期|未到货|待审批|草稿)/;
const NON_BUSINESS_CHAT = /(?:聊聊|谈谈|阅读|作息|饮食|生活|睡眠|运动|学习)/;

function cleanName(raw) {
  return String(raw || '')
    .replace(/^(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我|帮忙)?\s*(?:查(?:一下|询|看)?|看看|看一下|了解(?:一下)?|介绍(?:一下)?|说说)?\s*/, '')
    .replace(/^(?:客户|供应商|采购商)\s*[:：是为]?\s*/, '')
    .replace(/(?:的|平时|经常|一般|通常|大概|都|有什么|有哪些)+$/g, '')
    .trim();
}

export function profileQueryRequest(text) {
  const t = String(text || '').trim();
  if (!t || SINGLE_ORDER_NO.test(t) || WRITE_SIGNAL.test(t)) return null;
  if (/我的习惯|个人习惯|记忆/.test(t)) return null;
  if (ORDER_LIST_QUERY.test(t) || NON_BUSINESS_CHAT.test(t)) return null;

  const isSupSignal = SUPPLIER_PROFILE_HINT.test(t)
    || (GENERIC_HABIT_WORD.test(t) && /供应商|采购商|五金厂|工厂|厂/.test(t));
  const isCustSignal = CUSTOMER_PROFILE_HINT.test(t)
    || (GENERIC_HABIT_WORD.test(t) && BUSINESS_PARTY_CONTEXT.test(t) && !isSupSignal);
  if (!isCustSignal && !isSupSignal) return null;

  // 若用户明确问「采购了多少 / 卖了多少 / 导出 Excel」而不含画像/习惯/交期，则交给 Q-trade-stats
  if (/(?:卖了多少|卖出多少|采购了多少|销量|天销量|月销量)/.test(t) && !/画像|习惯|偏好|交期|履约|复购/.test(t)) {
    return null;
  }

  const entityType = (isSupSignal && !/客户|常买|爱买|复购/.test(t)) ? 'supplier' : 'customer';

  const stripped = t.replace(/^(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我|帮忙)?\s*(?:查(?:一下|询|看)?|看看|看一下|了解(?:一下)?|介绍(?:一下)?|说说)\s*/, '').trim();
  const patterns = entityType === 'supplier'
    ? [
      /(?:供应商|采购商)\s*[:：是为]?\s*(?!的|平时|经常|一般|通常|常采|供(?:什么|哪些|货)|交期|画像|习惯|条款|履约|到货率)([^，,。！？!?\s]{2,30}?)(?=的|平时|经常|常采|供|交期|画像|习惯|履约|$)/,
      /([^，,。！？!?\s]{2,30}?)(?:平时|经常|一般|通常|的)?(?:常采|供(?:哪些|什么)货|供货|交期|画像|习惯|条款|履约|到货率)/,
    ]
    : [
      /(?:客户)\s*[:：是为]?\s*(?!的|平时|经常|一般|通常|都?买(?:什么|哪些)|常买|爱买|画像|习惯|偏好|复购|常用)([^，,。！？!?\s]{2,30}?)(?=的|平时|经常|常买|爱买|画像|习惯|偏好|复购|$)/,
      /([^，,。！？!?\s]{2,30}?)(?:平时|经常|一般|通常|的)?(?:都?买(?:什么|哪些)|常买|爱买|画像|习惯|偏好|复购|常用(?:仓库|快递|物流))/,
    ];

  let keyword;
  for (const re of patterns) {
    const m = re.exec(stripped);
    if (!m) continue;
    const candidate = cleanName(m[1]);
    if (
      candidate
      && !/^(?:哪个|哪些|什么|某(?:个|家|位)?(?:客户|供应商|采购商)?|一个(?:客户|供应商|采购商)|客户|供应商|采购商|所有|全部|这个|那个|采购订单|进货订单|销售订单|订单|单据|逾期)$/.test(candidate)
      && !/(?:平时|买什么|买哪些|常买|常采|供什么|供哪些|画像|习惯|偏好|交期|履约)/.test(candidate)
    ) {
      keyword = candidate;
      break;
    }
  }

  if (!keyword) {
    if (/(?:怎么|如何|是什么|什么意思|概念|区别|原理|解释)/.test(t)) return null;
    if (/^(?:(?:小满|请|帮我|麻烦|给我)[，,:：\s]*)*(?:查|看|了解)|平时(?:都)?买|常买|常采/.test(t)) {
      return {
        graph: PROFILE_GRAPH,
        entityType,
        missingKeyword: true,
      };
    }
    return null;
  }
  return {
    graph: PROFILE_GRAPH,
    entityType,
    keyword,
  };
}

const REPEAT_ORDER_PATTERN = /^(?:(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我)?\s*)?(?:给|帮|替)?\s*([^，,。！？!?\s]{2,26}?)\s*(?:按上次|照上次|照着上次|老样子|按老规矩|跟上次一样|按之前|照旧)\s*(?:再)?(?:开一单|来一单|做一单|下一单|开个单|做个单|下个单|下单|开单|建(?:一?[个张份])?销售(?:单|草稿)?)[。！!]?$/;
const REPEAT_ORDER_ALT = /^(?:(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我)?\s*)?(?:给|帮|替)\s*([^，,。！？!?\s]{2,26}?)\s*(?:再来一单|再开一单|复购一单)[。！!]?$/;

export function repeatOrderRequest(text) {
  const t = String(text || '').trim();
  if (!t || SINGLE_ORDER_NO.test(t) || /记住|记一下|采购|进货|取消|作废|删除/.test(t)) return null;
  const m = REPEAT_ORDER_PATTERN.exec(t) || REPEAT_ORDER_ALT.exec(t);
  if (!m) return null;
  const keyword = cleanName(m[1]);
  if (!keyword || /^(?:他|她|它|这个|那个|客户|上次)$/.test(keyword)) return null;
  return { customerKeyword: keyword };
}

function money(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '¥0.00';
}

export function checkProfilePermission(actor, entityType) {
  if (entityType === 'supplier') {
    if (!hasPerm(actor, 'supplier.view')) return 'supplier.view';
    if (!hasPerm(actor, 'purchase.order.view')) return 'purchase.order.view';
    return null;
  }
  if (!hasPerm(actor, 'customer.view')) return 'customer.view';
  if (!hasPerm(actor, 'sale.order.view')) return 'sale.order.view';
  return null;
}

export async function runProfileQuery(store, client, actor, text, params = {}) {
  const entityType = params.entityType === 'supplier' ? 'supplier' : 'customer';
  const task = params.task || store.create({ graph: PROFILE_GRAPH, userText: text, actor });
  if (['CREATED', 'PAUSED'].includes(task.state)) task.transition('DISAMBIGUATING');

  const missingPerm = checkProfilePermission(actor, entityType);
  if (missingPerm) {
    const err = new PermissionDeniedError(missingPerm, PROFILE_GRAPH);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  if (Array.isArray(actor?.warehouseIds) && actor.warehouseIds.length === 0) {
    task.error = '当前账号没有可访问的仓库范围';
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: '当前账号没有可访问的仓库范围，无法查看往来交易画像。' };
  }

  const habits = await loadActorHabits(client, actor, params);
  const appliedNotes = [];
  const effectiveKeyword = entityType === 'customer'
    ? resolveAliasKeyword(params.keyword, habits.customerAliases, appliedNotes, '客户简称')
    : params.keyword;
  const habitNote = formatAppliedHabitsNote(appliedNotes);

  task.intent = {
    graph: PROFILE_GRAPH,
    entityType,
    keyword: effectiveKeyword,
    entityId: params.entityId ? Number(params.entityId) : undefined,
  };

  let entityId = params.entityId ? Number(params.entityId) : undefined;
  if (!entityId && task.selections?.entity != null) {
    entityId = Number(task.selections.entity);
  }

  const labelText = entityType === 'supplier' ? '供应商' : '客户';
  if (params.missingKeyword || (!entityId && !effectiveKeyword)) {
    task.intent = { graph: PROFILE_GRAPH, entityType, intake: true };
    store.save(task);
    return {
      task,
      reply: entityType === 'supplier'
        ? '请告诉我具体供应商名称，我可以帮你查常采商品、履约交期和合作习惯备注。'
        : '请告诉我具体客户名称，我可以帮你查他平时常买的商品、常用发货仓和历史习惯备注。',
    };
  }
  if (!entityId && effectiveKeyword) {
    params.onProgress?.(`正在查找${labelText}「${effectiveKeyword}」…`);
    try {
      const { hits } = await getTool('search.global').run(client, { keyword: effectiveKeyword, type: entityType }, actor);
      const exact = hits.filter(h => h.title === effectiveKeyword);
      const picked = exact.length === 1 ? exact[0] : (hits.length === 1 ? hits[0] : null);
      if (picked) {
        entityId = Number(picked.id);
      } else if (hits.length > 1) {
        task.selection = { keyword: effectiveKeyword, type: entityType, slot: 'entity' };
        task.candidates = hits.slice(0, 6).map(h => ({ id: Number(h.id), type: entityType, title: h.title, subtitle: h.subtitle || '' }));
        store.save(task);
        return {
          task,
          candidates: task.candidates,
          reply: `「${effectiveKeyword}」命中 ${hits.length} 个${labelText}，请点击选择其中一个查看习惯画像：`,
        };
      }
    } catch { /* fall through */ }
  }

  if (!entityId) {
    task.error = `未找到${labelText}「${effectiveKeyword || ''}」`;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `未找到${labelText}「${effectiveKeyword || ''}」，请核对完整名称后再查。` };
  }

  task.selection = null;
  task.candidates = null;
  if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
  params.onProgress?.(`正在聚合${labelText}交易习惯与公司备注…`);

  let data;
  try {
    const toolName = entityType === 'supplier' ? 'reports.supplier_profile' : 'reports.customer_profile';
    data = await getTool(toolName).run(client, { id: entityId }, actor);
  } catch (e) {
    task.error = e.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `查询${labelText}画像失败：${e.message}` };
  }

  const info = entityType === 'supplier' ? data?.supplier : data?.customer;
  const name = info?.name || effectiveKeyword || `#${entityId}`;
  const s = data?.summary || {};
  const topProducts = Array.isArray(data?.topProducts) ? data.topProducts : [];
  const warehouses = Array.isArray(data?.warehouses) ? data.warehouses : [];
  const carriers = Array.isArray(data?.carriers) ? data.carriers : [];
  const pairedProducts = Array.isArray(data?.pairedProducts) ? data.pairedProducts : [];
  const notes = Array.isArray(data?.notes) ? data.notes : [];

  const lines = [];
  if (entityType === 'customer') {
    lines.push(`**客户「${name}」业务画像与习惯**${habitNote}：`);
    lines.push(`- 交易概览：有效销售 **${s.orderCount || 0} 单**（近 90 天 ${s.orderCount90d || 0} 单），累计 **${money(s.totalAmount)}**，平均客单价 ${money(s.avgOrderAmount)}${s.lastOrderDate ? `，最近下单 ${s.lastOrderDate}${s.daysSinceLastOrder != null ? `（距今 ${s.daysSinceLastOrder} 天）` : ''}` : ''}${s.avgIntervalDays ? `，平均复购间隔约 ${s.avgIntervalDays} 天` : ''}`);
    if (warehouses.length) {
      lines.push(`- 常用发货仓：${warehouses.slice(0, 3).map(w => `${w.warehouseName}（${Math.round(w.ratio * 100)}% / ${w.orderCount}单）`).join('、')}`);
    }
    if (carriers.length) {
      lines.push(`- 常用承运商：${carriers.slice(0, 3).map(c => `${c.carrier}（${Math.round(c.ratio * 100)}%）`).join('、')}`);
    }
    if (pairedProducts.length) {
      lines.push(`- 常见搭配组合：${pairedProducts.slice(0, 3).map(p => `「${p.productAName}」+「${p.productBName}」（同单 ${p.coCount} 次）`).join('；')}`);
    }
  } else {
    lines.push(`**供应商「${name}」采购画像与履约习惯**${habitNote}：`);
    lines.push(`- 采购概览：有效采购 **${s.orderCount || 0} 单**（近 90 天 ${s.orderCount90d || 0} 单），累计 **${money(s.totalAmount)}**，收齐率 **${s.completionRate ?? 0}%**${s.avgLeadDays != null ? `，平均收货周期约 ${s.avgLeadDays} 天` : ''}${s.overdueCount > 0 ? `，当前逾期未到货 **${s.overdueCount} 单**` : '，当前无逾期未到货'}`);
    if (warehouses.length) {
      lines.push(`- 常用入库仓：${warehouses.slice(0, 3).map(w => `${w.warehouseName}（${Math.round(w.ratio * 100)}% / ${w.orderCount}单）`).join('、')}`);
    }
  }

  if (notes.length) {
    lines.push(`\n**公司共享习惯备注（${notes.length} 条）**：`);
    notes.slice(0, 6).forEach((n, idx) => {
      lines.push(`${idx + 1}. ${n.content}${n.createdByName ? `（${n.createdByName} 维护）` : ''}`);
    });
  } else {
    lines.push(`\n暂未登记公司共享习惯备注，可直接说「记住：${name}…」补充，全公司有权限员工均可见并在做单时自动提醒。`);
  }

  if (!topProducts.length) {
    lines.push('\n当前授权仓库范围内暂无有效历史单据明细。');
  }

  const exportsList = entityType === 'supplier'
    ? [{ label: '导出该供应商采购明细 Excel', path: '/export/purchase-trade', params: { supplierId: String(entityId) }, permission: 'purchase.order.view' }]
    : [{ label: '导出该客户销售明细 Excel', path: '/export/sale-trade', params: { customerId: String(entityId) }, permission: 'sale.order.view' }];

  task.accessWarehouseIds = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : undefined;
  task.result = {
    entityType,
    entityId,
    entityName: name,
    summary: s,
    topProducts: topProducts.slice(0, 10),
    warehouses,
    carriers,
    pairedProducts,
    notes,
    exports: exportsList,
    asOf: data?.asOf || new Date().toISOString(),
  };
  task.transition('DONE');
  store.save(task);

  return {
    task,
    result: task.result,
    reply: lines.join('\n'),
  };
}
