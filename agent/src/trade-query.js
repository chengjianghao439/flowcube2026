// 商品/往来交易统计与原生格式导出模块（图 Q-trade-stats）。
// 只读正式 Flow API（/api/reports/sale-trade 与 /api/reports/purchase-trade），
// 导出直接复用系统原有 /api/export/sale-trade、/api/export/purchase-trade、/api/export/sale、/api/export/purchase。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';
import { extractDateRange } from './order-query.js';
import { loadActorHabits, resolveAliasKeyword, formatAppliedHabitsNote } from './habits-apply.js';

export const TRADE_QUERY_GRAPH = 'Q-trade-stats';

const SINGLE_ORDER_NO = /\b(?:SL|PC|WT|IT|RT|TR|SC|PR|SR|RC|RF|SO|PO)[-_]?\d{6,}\b/i;
const WRITE_OR_OTHER_INTENT = /(?:(?:开|建|做|新建|创建|生成|准备|起|下)(?:一?[个张份])?(?:销售|采购)?(?:单|草稿|订单)|占库|核销|补货|交接|追查|退货|补录|取消|作废|删除|改价|(?<![待已])审批|(?<![未没待已])(?:发货|出库)|还剩|库存|现存|可用量|应收|应付|欠款|账款|台账|收款|付款|退款|对账|简报|卡点|页面设计|状态机|天气|苹果公司)/;

const SALE_TRADE_SIGNAL = /(?:卖了多少|卖出(?:了)?多少|售出(?:了)?多少|销了多少|销量|天销量|日销量|月销量|每天(?:卖|卖出|销|出货)|每日(?:卖|销量|出货)|每月(?:卖|销量|出货)|销售(?:数量|明细|记录|情况|统计|趋势)|出过(?:哪些|什么|给谁|几个|多少)|给(?:哪个|哪些|什么|哪家)?客户(?:出过|卖过|发过)|卖给(?:过)?(?:谁|哪个|哪些|什么)|谁买过|买过(?:什么|哪些|多少)|买了(?:什么|哪些)|出过货)/;
const PURCHASE_TRADE_SIGNAL = /(?:采购(?:了|过)(?:多少|什么|哪些)|采购(?:数量|明细|记录|情况|统计|量)|进货(?:了|过)?(?:多少|什么|哪些)|进过(?:什么|哪些|多少)|向(?:哪个|哪些|什么|哪家)?供应商(?:采购|进货)|从(?:哪家|哪个|哪些).{0,8}(?:采购|进货)|买进(?:了|过)?(?:多少|什么|哪些))/;
const EXPORT_SIGNAL = /导出|下载(?:表格|excel|明细|报表)?|拉(?:个|一份)?(?:表|表格|明细|excel)/i;
const DAILY_GRANULARITY_SIGNAL = /天销量|日销量|每天|每日|按天|按日|逐日/;
const MONTHLY_GRANULARITY_SIGNAL = /月销量|每月|月度销量|按月|逐月|各月/;

function cleanEntityPhrase(raw) {
  return String(raw || '')
    .replace(/^(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我|帮忙)?\s*(?:查(?:一下|询|看)?|看看|看一下|统计(?:一下)?|汇总(?:一下)?|列出|导出(?:一下)?|把)?\s*/g, '')
    .replace(/(?:今天|今日|昨天|昨日|本周|这周|本月|这个月|上个?月|(?:最近|近)\s*\d{1,2}\s*天|(?:最近|近)一?周|\d{4}-\d{2}-\d{2})/g, '')
    .replace(/(?:并|然后|再|顺便)?(?:导出|下载)(?:excel|表格|明细|报表|出来)?/gi, '')
    .replace(/(?:的|这个|这款|那个|那款|产品|商品|货品|东西|记录|明细|数据|情况|统计|列表)+$/g, '')
    .replace(/^(?:给|向|从|在|对|关于)\s*/, '')
    .trim();
}

function extractEntityHints(text, direction) {
  const t = String(text || '').trim();
  let partyKeyword;
  let productKeyword;

  // 1. 显式“客户 XXX”或“给 XXX 出过 / XXX 买过什么”
  if (direction === 'sale') {
    const custExplicit = /(?:客户\s*[:：是为]?\s*([^，,。！？!?\s]{2,28}?))(?=[，,。！？!?\s]|买过|买了|出过|卖过|的|销售|导出|$)/.exec(t);
    const custBeforeVerb = /(?:给|向)?([^，,。！？!?\s]{2,28}?)(?:客户)?(?:买过|买了|出过哪些|出过什么)/.exec(t);
    const candidate = custExplicit?.[1] || custBeforeVerb?.[1];
    if (candidate) {
      const cleaned = cleanEntityPhrase(candidate);
      if (cleaned && !/^(?:哪个|哪些|什么|谁|哪家|客户|所有|全部|销售|出过|卖过|这个|那个)$/.test(cleaned)) {
        partyKeyword = cleaned;
      }
    }
  } else {
    const supExplicit = /(?:供应商\s*[:：是为]?\s*([^，,。！？!?\s]{2,28}?))(?=[，,。！？!?\s]|采购|进货|买过|的|导出|$)/.exec(t);
    const supByPrep = /(?:向|从|在|找|跟)\s*([^，,。！？!?\s]{2,28}?)(?:供应商)?(?:采购|进货|买过)/.exec(t);
    const candidate = supExplicit?.[1] || supByPrep?.[1];
    if (candidate) {
      const cleaned = cleanEntityPhrase(candidate);
      if (cleaned && !/^(?:哪个|哪些|什么|谁|哪家|供应商|所有|全部|采购|进货|这个|那个)$/.test(cleaned)) {
        partyKeyword = cleaned;
      }
    }
  }

  // 2. 商品关键词：先剥离前导查/统计/导出动词，避免 `查一下月销量` 回溯成 `一下月`
  const strippedForProd = t
    .replace(/^(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我|帮忙)?\s*(?:查(?:一下|询|看)?|看看|看一下|统计(?:一下)?|汇总(?:一下)?|列出|导出(?:一下)?|把)\s*/, '')
    .trim();
  const prodPatterns = direction === 'sale'
    ? [
      /(?:商品|产品)\s*[:：是为]\s*([^，,。！？!?\s]{2,36})/,
      /([^，,。！？!?]{2,36}?)(?:卖了多少|卖出(?:了)?多少|售出(?:了)?多少|销了多少|天销量|日销量|月销量|销量|销售明细|销售记录|销售情况|销售趋势|给哪个客户|给哪些客户|出过哪些客户|卖给过?谁|出过多少)/,
    ]
    : [
      /(?:商品|产品)\s*[:：是为]\s*([^，,。！？!?\s]{2,36})/,
      /([^，,。！？!?]{2,36}?)(?:采购了多少|采购过多少|采购明细|采购记录|采购情况|进货了多少|向哪个供应商|从哪家供应商)/,
    ];

  for (const re of prodPatterns) {
    const m = re.exec(strippedForProd);
    if (!m) continue;
    let candidate = cleanEntityPhrase(m[1]);
    if (partyKeyword && candidate.includes(partyKeyword)) {
      candidate = cleanEntityPhrase(candidate.replace(partyKeyword, ''));
    }
    if (candidate && !/^(?:哪个|哪些|什么|多少|全部|所有|销售|采购|订单|客户|供应商|东西|货|这个|那个|天|日|月|每天|每日|每月|按天|按月|月度|近半年|今年)$/.test(candidate)) {
      productKeyword = candidate;
      break;
    }
  }

  let warehouseKeyword;
  const wh = /(?:在|从|查|按)?([^，,；;。！？!?\s]{1,20}?[仓倉](?:库|庫)?)/.exec(t);
  if (wh && !/^(?:哪个|哪些|什么|全部|所有)/.test(wh[1])) warehouseKeyword = wh[1].trim();

  return { partyKeyword, productKeyword, warehouseKeyword };
}

/**
 * 识别商品销量/客户出货去向/供应商采购内容及查询导出意图。
 */
export function tradeQueryRequest(text) {
  const t = String(text || '').trim();
  if (!t || SINGLE_ORDER_NO.test(t) || WRITE_OR_OTHER_INTENT.test(t)) return null;
  if (/怎么|如何|是什么|什么意思|设计|状态机|区别|知识库|选型|配型|门板|底座/.test(t) && !EXPORT_SIGNAL.test(t)) return null;

  const isSaleTrade = SALE_TRADE_SIGNAL.test(t);
  const isPurchaseTrade = PURCHASE_TRADE_SIGNAL.test(t);
  const wantsExport = EXPORT_SIGNAL.test(t);

  // 如果用户明确问“销售订单/采购订单列表”而非商品明细/出货去向，让给 order-query
  if (!isSaleTrade && !isPurchaseTrade) {
    if (wantsExport && /销售明细|出货明细|卖了|卖出/.test(t)) {
      // fall through as sale
    } else if (wantsExport && /采购明细|进货明细|采购过/.test(t)) {
      // fall through as purchase
    } else {
      return null;
    }
  }

  const direction = isPurchaseTrade && !isSaleTrade
    ? 'purchase'
    : (!isSaleTrade && wantsExport && /采购|进货/.test(t) ? 'purchase' : 'sale');

  const dateRange = extractDateRange(t);
  const hints = extractEntityHints(t, direction);
  const granularity = DAILY_GRANULARITY_SIGNAL.test(t)
    ? 'day'
    : (MONTHLY_GRANULARITY_SIGNAL.test(t) ? 'month' : undefined);

  return {
    graph: TRADE_QUERY_GRAPH,
    direction,
    wantsExport,
    granularity,
    ...dateRange,
    ...hints,
  };
}

function moneyText(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '¥0.00';
}

function cleanExportParams(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null && v !== '') out[k] = String(v);
  }
  return out;
}

export async function runTradeQuery(store, client, actor, text, params = {}) {
  const direction = params.direction === 'purchase' ? 'purchase' : 'sale';
  const requiredPerm = direction === 'purchase' ? 'purchase.order.view' : 'sale.order.view';
  const task = params.task || store.create({ graph: TRADE_QUERY_GRAPH, userText: text, actor });
  if (['CREATED', 'PAUSED'].includes(task.state)) task.transition('DISAMBIGUATING');

  if (!hasPerm(actor, requiredPerm)) {
    const err = new PermissionDeniedError(requiredPerm, TRADE_QUERY_GRAPH);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  if (Array.isArray(actor?.warehouseIds) && actor.warehouseIds.length === 0) {
    task.error = '当前账号没有可访问的仓库范围';
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: '当前账号没有可访问的仓库范围，无法查询或导出交易明细。' };
  }

  params.onProgress?.(`正在解析${direction === 'purchase' ? '采购' : '销售'}查询条件…`);
  const habits = await loadActorHabits(client, actor, params);
  const appliedHabitNotes = [];
  const effectiveProductKeyword = resolveAliasKeyword(params.productKeyword, habits.productAliases, appliedHabitNotes, '商品简称');
  const effectivePartyKeyword = direction === 'sale'
    ? resolveAliasKeyword(params.partyKeyword, habits.customerAliases, appliedHabitNotes, '客户简称')
    : params.partyKeyword;

  const cleanIntent = {
    graph: TRADE_QUERY_GRAPH,
    direction,
    wantsExport: Boolean(params.wantsExport),
    granularity: params.granularity,
    startDate: params.startDate,
    endDate: params.endDate,
    label: params.label,
    status: params.status,
    productKeyword: effectiveProductKeyword,
    partyKeyword: effectivePartyKeyword,
    warehouseKeyword: params.warehouseKeyword,
    productId: params.productId ? Number(params.productId) : undefined,
    productName: params.productName,
    customerId: params.customerId ? Number(params.customerId) : undefined,
    supplierId: params.supplierId ? Number(params.supplierId) : undefined,
    partyName: params.partyName,
    warehouseId: params.warehouseId ? Number(params.warehouseId) : undefined,
    warehouseName: params.warehouseName,
  };
  task.intent = cleanIntent;

  let productId = cleanIntent.productId;
  let productName = cleanIntent.productName;
  let partyId = direction === 'purchase' ? cleanIntent.supplierId : cleanIntent.customerId;
  let partyName = cleanIntent.partyName;
  let warehouseId = cleanIntent.warehouseId;
  let warehouseName = cleanIntent.warehouseName;

  if (task.selections?.product != null && !productId) {
    productId = Number(task.selections.product);
    const chosen = (task.candidates || []).find(c => String(c.id) === String(productId));
    if (chosen) productName = chosen.title;
  }
  if (task.selections?.party != null && !partyId) {
    partyId = Number(task.selections.party);
    const chosen = (task.candidates || []).find(c => String(c.id) === String(partyId));
    if (chosen) partyName = chosen.title;
  }

  if (hasPerm(actor, 'dashboard.view')) {
    if (!productId && effectiveProductKeyword) {
      try {
        const { hits } = await getTool('search.global').run(client, { keyword: effectiveProductKeyword, type: 'product' }, actor);
        const exact = hits.filter(h => h.title === effectiveProductKeyword);
        const picked = exact.length === 1 ? exact[0] : (hits.length === 1 ? hits[0] : null);
        if (picked) {
          productId = Number(picked.id);
          productName = picked.title;
        } else if (hits.length > 1) {
          task.selection = { keyword: effectiveProductKeyword, type: 'product', slot: 'product' };
          task.candidates = hits.slice(0, 6).map(h => ({ id: Number(h.id), type: 'product', title: h.title, subtitle: h.subtitle || '' }));
          store.save(task);
          return {
            task,
            candidates: task.candidates,
            reply: `「${effectiveProductKeyword}」命中 ${hits.length} 个商品，请点击选择其中一个后继续查询：`,
          };
        }
      } catch { /* 搜索异常时退回 keyword 模糊筛选 */ }
    }
    if (!partyId && effectivePartyKeyword) {
      try {
        const partyType = direction === 'purchase' ? 'supplier' : 'customer';
        const partyLabelText = direction === 'purchase' ? '供应商' : '客户';
        const { hits } = await getTool('search.global').run(client, { keyword: effectivePartyKeyword, type: partyType }, actor);
        const exact = hits.filter(h => h.title === effectivePartyKeyword);
        const picked = exact.length === 1 ? exact[0] : (hits.length === 1 ? hits[0] : null);
        if (picked) {
          partyId = Number(picked.id);
          partyName = picked.title;
        } else if (hits.length > 1) {
          task.selection = { keyword: effectivePartyKeyword, type: partyType, slot: 'party' };
          task.candidates = hits.slice(0, 6).map(h => ({ id: Number(h.id), type: partyType, title: h.title, subtitle: h.subtitle || '' }));
          store.save(task);
          return {
            task,
            candidates: task.candidates,
            reply: `「${effectivePartyKeyword}」命中 ${hits.length} 个${partyLabelText}，请点击选择其中一个后继续查询：`,
          };
        }
      } catch { /* 搜索异常时退回 keyword 模糊筛选 */ }
    }
  }
  task.selection = null;
  task.candidates = null;

  if (!warehouseId && params.warehouseKeyword && hasPerm(actor, 'warehouse.view')) {
    try {
      const raw = await client.get('/api/warehouses?page=1&pageSize=200');
      const list = Array.isArray(raw) ? raw : (raw?.list ?? []);
      const allowed = Array.isArray(actor?.warehouseIds) ? actor.warehouseIds.map(Number) : null;
      const visible = allowed ? list.filter(w => allowed.includes(Number(w.id))) : list;
      const norm = params.warehouseKeyword.replace(/倉/g, '仓').replace(/庫/g, '库');
      const matched = visible.find(w => w.name === norm) || visible.find(w => String(w.name || '').includes(norm));
      if (matched) {
        warehouseId = Number(matched.id);
        warehouseName = matched.name;
      }
    } catch { /* 忽略仓库解析失败 */ }
  }

  // 若未解析出精确 ID，但用户说了商品名或往来方名，仍透传 keyword 让后端匹配
  const fallbackKeyword = (!productId && effectiveProductKeyword)
    ? effectiveProductKeyword
    : (!partyId && effectivePartyKeyword ? effectivePartyKeyword : undefined);

  const queryArgs = {
    ...(productId ? { productId } : {}),
    ...(partyId ? (direction === 'purchase' ? { supplierId: partyId } : { customerId: partyId }) : {}),
    ...(warehouseId ? { warehouseId } : {}),
    ...(params.startDate ? { startDate: params.startDate } : {}),
    ...(params.endDate ? { endDate: params.endDate } : {}),
    ...(params.status ? { status: params.status } : {}),
    ...(fallbackKeyword ? { keyword: fallbackKeyword } : {}),
  };

  params.onProgress?.(`正在查询${direction === 'purchase' ? '采购' : '销售'}明细与汇总…`);
  if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
  const toolName = direction === 'purchase' ? 'reports.purchase_trade' : 'reports.sale_trade';
  let data;
  try {
    data = await getTool(toolName).run(client, queryArgs, actor);
  } catch (e) {
    task.error = e.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `查询${direction === 'purchase' ? '采购' : '销售'}明细失败：${e.message}` };
  }

  const summary = data?.summary || { orderCount: 0, lineCount: 0, totalQty: 0, completedQty: 0, totalAmount: 0, completedAmount: 0, partyCount: 0, productCount: 0 };
  const byParty = Array.isArray(data?.byParty) ? data.byParty : [];
  const byProduct = Array.isArray(data?.byProduct) ? data.byProduct : [];
  const byDay = Array.isArray(data?.byDay) ? data.byDay : [];
  const byMonth = Array.isArray(data?.byMonth) ? data.byMonth : [];
  const details = Array.isArray(data?.details) ? data.details : [];

  const exportParams = cleanExportParams(queryArgs);
  const exportsList = direction === 'purchase'
    ? [
      { label: '导出采购明细 Excel', path: '/export/purchase-trade', params: exportParams, permission: 'purchase.order.view' },
      { label: '导出采购单列表 Excel', path: '/export/purchase', params: exportParams, permission: 'purchase.order.view' },
    ]
    : [
      { label: '导出销售明细 Excel', path: '/export/sale-trade', params: exportParams, permission: 'sale.order.view' },
      { label: '导出销售单列表 Excel', path: '/export/sale', params: exportParams, permission: 'sale.order.view' },
    ];

  const uniqueOrders = [];
  const seenOrders = new Set();
  for (const row of details) {
    if (row.orderId && !seenOrders.has(row.orderId)) {
      seenOrders.add(row.orderId);
      uniqueOrders.push({ orderId: row.orderId, orderNo: row.orderNo });
    }
    if (uniqueOrders.length >= 5) break;
  }

  task.accessWarehouseIds = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : undefined;
  task.result = {
    direction,
    granularity: params.granularity || null,
    productId: productId || null,
    productName: productName || effectiveProductKeyword || null,
    partyId: partyId || null,
    partyName: partyName || effectivePartyKeyword || null,
    warehouseId: warehouseId || null,
    warehouseName: warehouseName || null,
    startDate: params.startDate || null,
    endDate: params.endDate || null,
    label: params.label || null,
    summary,
    byParty: byParty.slice(0, 10),
    byProduct: byProduct.slice(0, 10),
    byDay: byDay.slice(0, 31),
    byMonth: byMonth.slice(0, 12),
    orders: uniqueOrders,
    exports: exportsList,
    asOf: data?.asOf || new Date().toISOString(),
  };
  task.transition('DONE');
  store.save(task);

  const partyLabel = direction === 'purchase' ? '供应商' : '客户';
  const doneLabel = direction === 'purchase' ? '已收货' : '已出库';
  const scopeText = actor?.unrestrictedWarehouseScope ? '全部授权仓库' : `当前授权的 ${actor?.warehouseIds?.length ?? 0} 个仓库`;
  const condParts = [
    productName || effectiveProductKeyword ? `商品「${productName || effectiveProductKeyword}」` : '',
    partyName || effectivePartyKeyword ? `${partyLabel}「${partyName || effectivePartyKeyword}」` : '',
    warehouseName ? `仓库「${warehouseName}」` : '',
    params.label || (params.startDate ? `${params.startDate}${params.endDate && params.endDate !== params.startDate ? ` 至 ${params.endDate}` : ''}` : ''),
  ].filter(Boolean);
  const condText = condParts.length ? `（条件：${condParts.join(' · ')}，不含已取消）` : '（不含已取消）';
  const habitNote = formatAppliedHabitsNote(appliedHabitNotes);

  if (!summary.lineCount) {
    return {
      task,
      result: task.result,
      reply: `按${scopeText}查询${condText}${habitNote}，暂未查到匹配的${direction === 'purchase' ? '采购' : '销售'}记录。`,
    };
  }

  const lines = [
    `共查到 **${summary.orderCount} 张${direction === 'purchase' ? '采购' : '销售'}单 / ${summary.lineCount} 条明细**${condText}${habitNote}：`,
    `- 数量合计：**${summary.totalQty}**（其中${doneLabel} ${summary.completedQty}）｜金额合计：**${moneyText(summary.totalAmount)}**（其中${doneLabel} ${moneyText(summary.completedAmount)}）`,
  ];

  if (params.granularity === 'day' && byDay.length) {
    lines.push(`\n按天销量汇总（最近 ${Math.min(byDay.length, 10)} 天，共 ${byDay.length} 天有单）：`);
    byDay.slice(0, 10).forEach((d, idx) => {
      lines.push(`${idx + 1}. ${d.day}：${d.orderCount} 单｜数量 ${d.totalQty}（${doneLabel} ${d.completedQty}）｜${moneyText(d.totalAmount)}`);
    });
  } else if (params.granularity === 'month' && byMonth.length) {
    lines.push(`\n按月销量汇总（最近 ${Math.min(byMonth.length, 12)} 个月，共 ${byMonth.length} 个月有单）：`);
    byMonth.slice(0, 12).forEach((m, idx) => {
      lines.push(`${idx + 1}. ${m.month}：${m.orderCount} 单｜数量 ${m.totalQty}（${doneLabel} ${m.completedQty}）｜${moneyText(m.totalAmount)}`);
    });
  }

  if (byParty.length) {
    lines.push(`\n按${partyLabel}分布（前 ${Math.min(byParty.length, 5)} 位，共 ${summary.partyCount} 家）：`);
    byParty.slice(0, 5).forEach((p, idx) => {
      lines.push(`${idx + 1}. ${p.partyName || '未标注'}：${p.orderCount} 单｜数量 ${p.totalQty}（${doneLabel} ${p.completedQty}）｜${moneyText(p.totalAmount)}${p.lastDate ? `｜最近 ${p.lastDate}` : ''}`);
    });
  }

  if (byProduct.length && (!productId || byProduct.length > 1)) {
    lines.push(`\n涉及商品（前 ${Math.min(byProduct.length, 5)} 项，共 ${summary.productCount} 种）：`);
    byProduct.slice(0, 5).forEach((p, idx) => {
      lines.push(`${idx + 1}. ${p.productName}${p.productCode ? `（${p.productCode}）` : ''}：数量 ${p.totalQty}${p.unit || ''}（${doneLabel} ${p.completedQty}）｜${moneyText(p.totalAmount)}`);
    });
  }

  lines.push('\n已按系统原有 Excel 导出格式准备好筛选条件，点击下方「导出明细 Excel」或「导出单据列表 Excel」即可直接下载。');

  return {
    task,
    result: task.result,
    reply: lines.join('\n'),
  };
}
