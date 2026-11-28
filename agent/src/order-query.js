// 销售订单与采购订单条件查询模块（图 S-sale-orders / P-purchase-orders）。
// 只读正式 Flow API（GET /api/sale / GET /api/purchase），严格按当前员工权限和仓库范围查询。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';

export const SALE_ORDERS_GRAPH = 'S-sale-orders';
export const PURCHASE_ORDERS_GRAPH = 'P-purchase-orders';

const SALE_STATUS_NAME = { 1: '草稿', 2: '已占库', 3: '拣货中', 4: '已出库', 5: '已取消', 6: '部分占库' };
const PURCHASE_STATUS_NAME = { 1: '草稿', 2: '已提交', 3: '已完成', 4: '已取消', 5: '待审批' };

function beijingDateParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(now);
  const get = type => parts.find(p => p.type === type)?.value || '';
  return { year: Number(get('year')), month: Number(get('month')), day: Number(get('day')), weekday: get('weekday') };
}

function formatYmd(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function shiftDateYmd(now, deltaDays) {
  const shifted = new Date(now.getTime() + deltaDays * 86400000);
  const { year, month, day } = beijingDateParts(shifted);
  return formatYmd(year, month, day);
}

export function extractDateRange(text, now = new Date()) {
  const explicit = [...String(text || '').matchAll(/(\d{4})-(\d{2})-(\d{2})/g)].map(m => m[0]);
  if (explicit.length >= 2) return { startDate: explicit[0], endDate: explicit[1], label: `${explicit[0]} 至 ${explicit[1]}` };
  if (explicit.length === 1) return { startDate: explicit[0], endDate: explicit[0], label: explicit[0] };

  const today = shiftDateYmd(now, 0);
  if (/今天|今日/.test(text)) return { startDate: today, endDate: today, label: '今天' };
  if (/昨天|昨日/.test(text)) {
    const y = shiftDateYmd(now, -1);
    return { startDate: y, endDate: y, label: '昨天' };
  }
  const recentDays = /(?:最近|近)\s*(\d{1,2})\s*天/.exec(text);
  if (recentDays) {
    const days = Math.min(Math.max(Number(recentDays[1]), 1), 90);
    return { startDate: shiftDateYmd(now, -(days - 1)), endDate: today, label: `最近 ${days} 天` };
  }
  if (/(?:最近|近)一?周/.test(text)) return { startDate: shiftDateYmd(now, -6), endDate: today, label: '最近 7 天' };
  if (/本周|这周/.test(text)) {
    const map = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
    const { weekday } = beijingDateParts(now);
    const offset = map[weekday] ?? 0;
    return { startDate: shiftDateYmd(now, -offset), endDate: today, label: '本周' };
  }
  if (/本月|这个月/.test(text)) {
    const { year, month } = beijingDateParts(now);
    return { startDate: formatYmd(year, month, 1), endDate: today, label: '本月' };
  }
  if (/上个?月/.test(text)) {
    const { year, month } = beijingDateParts(now);
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
    return {
      startDate: formatYmd(prevYear, prevMonth, 1),
      endDate: formatYmd(prevYear, prevMonth, lastDay),
      label: '上月',
    };
  }
  const recentMonths = /(?:最近|近)\s*(?:(半年)|(\d{1,2})\s*个?月)/.exec(text);
  if (recentMonths) {
    const months = recentMonths[1] ? 6 : Math.min(Math.max(Number(recentMonths[2]), 1), 24);
    const { year, month } = beijingDateParts(now);
    const totalM = year * 12 + (month - 1) - (months - 1);
    const sYear = Math.floor(totalM / 12);
    const sMonth = (totalM % 12) + 1;
    return {
      startDate: formatYmd(sYear, sMonth, 1),
      endDate: today,
      label: recentMonths[1] ? '近半年' : `近 ${months} 个月`,
    };
  }
  if (/本季度|这季度/.test(text)) {
    const { year, month } = beijingDateParts(now);
    const qStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
    return { startDate: formatYmd(year, qStartMonth, 1), endDate: today, label: '本季度' };
  }
  if (/上季度/.test(text)) {
    const { year, month } = beijingDateParts(now);
    const curQ = Math.floor((month - 1) / 3);
    const qYear = curQ === 0 ? year - 1 : year;
    const qStartMonth = curQ === 0 ? 10 : (curQ - 1) * 3 + 1;
    const qEndMonth = qStartMonth + 2;
    const lastDay = new Date(Date.UTC(qYear, qEndMonth, 0)).getUTCDate();
    return { startDate: formatYmd(qYear, qStartMonth, 1), endDate: formatYmd(qYear, qEndMonth, lastDay), label: '上季度' };
  }
  const explicitYearMonth = /(?:(\d{4})\s*年\s*)?(1[0-2]|0?[1-9])\s*月份?/.exec(text);
  if (explicitYearMonth) {
    const { year: curYear, month: curMonth } = beijingDateParts(now);
    const m = Number(explicitYearMonth[2]);
    const y = explicitYearMonth[1] ? Number(explicitYearMonth[1]) : (m > curMonth ? curYear - 1 : curYear);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { startDate: formatYmd(y, m, 1), endDate: formatYmd(y, m, lastDay), label: `${y}年${m}月` };
  }
  if (/今年/.test(text)) {
    const { year } = beijingDateParts(now);
    return { startDate: formatYmd(year, 1, 1), endDate: today, label: '今年' };
  }
  if (/去年/.test(text)) {
    const { year } = beijingDateParts(now);
    return { startDate: formatYmd(year - 1, 1, 1), endDate: formatYmd(year - 1, 12, 31), label: '去年' };
  }
  return { startDate: undefined, endDate: undefined, label: '' };
}

function parseSaleStatus(text) {
  if (/待处理|未发货|未出库|没发货|没出库/.test(text)) return { focus: 'pending', statusLabel: '待处理/未出库' };
  if (/草稿/.test(text)) return { status: 1, statusLabel: '草稿' };
  if (/部分占库/.test(text)) return { status: 6, statusLabel: '部分占库' };
  if (/已占库/.test(text)) return { status: 2, statusLabel: '已占库' };
  if (/拣货中/.test(text)) return { status: 3, statusLabel: '拣货中' };
  if (/已出库|已发货/.test(text)) return { status: 4, statusLabel: '已出库' };
  if (/已取消/.test(text)) return { status: 5, statusLabel: '已取消' };
  return {};
}

function parsePurchaseStatus(text) {
  if (/逾期/.test(text)) return { overdueOnly: true, statusLabel: '逾期' };
  if (/草稿/.test(text)) return { status: 1, statusLabel: '草稿' };
  if (/待审批/.test(text)) return { status: 5, statusLabel: '待审批' };
  if (/已提交|待收货|在途/.test(text)) return { status: 2, statusLabel: '已提交' };
  if (/已完成|已入库/.test(text)) return { status: 3, statusLabel: '已完成' };
  if (/已取消/.test(text)) return { status: 4, statusLabel: '已取消' };
  return {};
}

function cleanCounterpartyKeyword(raw) {
  return String(raw || '')
    .replace(/^(?:一下|下|看看|看|帮我|请|给我)\s*/, '')
    .replace(/(?:今天|今日|昨天|昨日|本周|这周|本月|这个月|上个?月|(?:最近|近)\s*\d{1,2}\s*天|(?:最近|近)一?周)$/g, '')
    .replace(/(?:未发货|未出库|没发货|没出库|待处理|草稿|已占库|部分占库|拣货中|已出库|已发货|已取消|待审批|已提交|已完成|逾期)+$/g, '')
    .replace(/(?:的|所有|全部|最近|最新)+$/g, '')
    .trim();
}

function extractPartyKeyword(text, kind) {
  const label = kind === 'sale' ? '客户' : '供应商';
  const beforeLabel = new RegExp(`(?:查(?:一下|看|询)?|看(?:一下|看)?|列出|搜(?:一下)?|找(?:一下)?|给|向)?\\s*([^，,。！？!?\\s]{2,26}?)${label}(?=[\\s，,。！？!?]|今天|今日|昨天|本周|本月|最近|近|逾期|草稿|待|已|未|没|销售|采购)`).exec(text);
  if (beforeLabel) {
    const cleaned = cleanCounterpartyKeyword(beforeLabel[1]);
    if (cleaned && !/^(?:销售|采购|订单|草稿|今天|本周|本月|最近|查|看)$/.test(cleaned)) return cleaned;
  }
  const explicit = new RegExp(`${label}(?:是|为|[:：])\\s*([^，,。！？!?\\s]{2,30})`).exec(text);
  if (explicit) {
    const cleaned = cleanCounterpartyKeyword(explicit[1]);
    if (cleaned && !/^(?:销售|采购|订单|草稿|今天|本周|本月|最近)$/.test(cleaned)) return cleaned;
  }
  const orderWord = kind === 'sale' ? '(?:销售单|销售订单|订单)' : '(?:采购单|采购订单)';
  const before = new RegExp(`(?:查(?:一下|看|询)?|看(?:一下|看)?|列出|搜(?:一下)?|找(?:一下)?)\\s*([^，,。！？!?\\s]{2,26}?)\\s*(?:今天|今日|昨天|昨日|本周|这周|本月|这个月|上个?月|(?:最近|近)\\s*\\d{1,2}\\s*天|(?:最近|近)一?周)?(?:的)?(?:未发货|未出库|没发货|没出库|待处理|草稿|已占库|部分占库|拣货中|已出库|已发货|已取消|待审批|已提交|已完成|逾期)?(?:的)?${orderWord}`).exec(text);
  if (before) {
    const candidate = cleanCounterpartyKeyword(before[1].replace(/(?:客户|供应商)$/, ''));
    if (candidate && !/^(?:所有|全部|今天|今日|昨天|昨日|本周|这周|本月|这个月|上个?月|最近|近\d+天|有哪些|有什么|一下|下|未发货|未出库|草稿|待处理|逾期|待审批)$/.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

const SINGLE_ORDER_NO = /\b(?:SL|PC|SO|PO)[-_]?\d{6,}\b/i;
const CREATE_OR_WRITE_VERBS = /(?:开|建|做|新建|创建|生成|准备|起|下)(?:一?[个张份])?(?:销售|采购)?(?:单|草稿|订单)|占库|核销|交接|追查|退货|补录|取消|作废|删除|改价|(?<![待已])审批|(?<![未没待已])(?:发货|出库)/;
const QUERY_VERBS = /(?:查(?:一下|询|看)?|看(?:一下|看)?|列出|汇总|统计|搜(?:一下)?|找(?:一下)?|导出|下载|有哪些|有什么|多少张|几张)/;

/**
 * 识别“按条件查询销售订单列表 / 采购订单列表”的请求。
 * 避让单号交接、追查、开单、占库、补货等既有业务图。
 */
export function orderQueryRequest(text) {
  const t = String(text || '').trim();
  if (!t || SINGLE_ORDER_NO.test(t) || CREATE_OR_WRITE_VERBS.test(t)) return null;
  if (/补货|简报|卡点|应收|应付|欠款|账款|台账|收款|付款|退款|对账|跨月/.test(t)) return null;
  if (/怎么|如何|是什么|什么意思|设计|状态机|区别/.test(t)) return null;

  const isSale = /销售(?:订单|单)/.test(t);
  const isPurchase = /采购(?:订单|单)/.test(t);
  if (isSale === isPurchase) return null;
  if (!QUERY_VERBS.test(t) && !/(?:今天|今日|昨天|本周|本月|最近|近\d+天|草稿|未发货|未出库|待处理|逾期|待审批)/.test(t)) return null;

  const kind = isSale ? 'sale' : 'purchase';
  const dateRange = extractDateRange(t);
  const statusInfo = isSale ? parseSaleStatus(t) : parsePurchaseStatus(t);
  const partyKeyword = extractPartyKeyword(t, kind);

  return {
    kind,
    graph: isSale ? SALE_ORDERS_GRAPH : PURCHASE_ORDERS_GRAPH,
    partyKeyword,
    ...dateRange,
    ...statusInfo,
  };
}

function moneyText(amount) {
  const n = Number(amount);
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '-';
}

function shortDate(value) {
  if (!value) return '';
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  if (str.includes('T') || str.endsWith('Z')) {
    const dt = new Date(str);
    if (!Number.isNaN(dt.getTime())) {
      const { year, month, day } = beijingDateParts(dt);
      return formatYmd(year, month, day);
    }
  }
  return str.slice(0, 10);
}

export async function runOrderQuery(store, client, actor, text, params = {}) {
  const kind = params.kind || (params.graph === PURCHASE_ORDERS_GRAPH ? 'purchase' : 'sale');
  const graph = kind === 'purchase' ? PURCHASE_ORDERS_GRAPH : SALE_ORDERS_GRAPH;
  const requiredPerm = kind === 'purchase' ? 'purchase.order.view' : 'sale.order.view';
  const task = store.create({ graph, userText: text, actor });
  task.transition('DISAMBIGUATING');

  if (!hasPerm(actor, requiredPerm)) {
    const err = new PermissionDeniedError(requiredPerm, graph);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  if (Array.isArray(actor?.warehouseIds) && actor.warehouseIds.length === 0) {
    task.error = '当前账号没有可访问的仓库范围';
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: '当前账号没有可访问的仓库范围，无法查询订单列表。' };
  }

  const parsed = {
    ...extractDateRange(text),
    ...(kind === 'sale' ? parseSaleStatus(text) : parsePurchaseStatus(text)),
    ...params,
  };

  let resolvedPartyId = parsed.customerId ?? parsed.supplierId;
  let resolvedPartyName = parsed.partyName;
  const partyKeyword = parsed.partyKeyword || parsed.customerKeyword || parsed.supplierKeyword;

  if (!resolvedPartyId && partyKeyword && hasPerm(actor, 'dashboard.view')) {
    try {
      const { hits } = await getTool('search.global').run(client, {
        keyword: partyKeyword,
        type: kind === 'sale' ? 'customer' : 'supplier',
      }, actor);
      const exact = hits.filter(h => h.title === partyKeyword);
      if (exact.length === 1) {
        resolvedPartyId = Number(exact[0].id);
        resolvedPartyName = exact[0].title;
      } else if (hits.length === 1) {
        resolvedPartyId = Number(hits[0].id);
        resolvedPartyName = hits[0].title;
      }
    } catch {
      // 全局搜索不可用时退回列表 keyword 过滤，不阻断主查询。
    }
  }

  task.transition('DRY_RUNNING');
  const toolName = kind === 'sale' ? 'sale.list_orders' : 'purchase.list_orders';
  const queryArgs = {
    page: 1,
    pageSize: 20,
    ...(resolvedPartyId ? (kind === 'sale' ? { customerId: resolvedPartyId } : { supplierId: resolvedPartyId }) : {}),
    ...(!resolvedPartyId && partyKeyword ? { keyword: partyKeyword } : {}),
    ...(parsed.warehouseId ? { warehouseId: parsed.warehouseId } : {}),
    ...(parsed.status != null ? { status: parsed.status } : {}),
    ...(parsed.focus ? { focus: parsed.focus } : {}),
    ...(parsed.overdueOnly ? { overdueOnly: true } : {}),
    ...(parsed.startDate ? { startDate: parsed.startDate } : {}),
    ...(parsed.endDate ? { endDate: parsed.endDate } : {}),
  };

  let data;
  try {
    data = await getTool(toolName).run(client, queryArgs, actor);
  } catch (e) {
    task.error = e.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `查询${kind === 'sale' ? '销售' : '采购'}订单失败：${e.message}` };
  }

  const list = Array.isArray(data.list) ? data.list : [];
  const total = Number(data.total ?? list.length);
  const statusMap = kind === 'sale' ? SALE_STATUS_NAME : PURCHASE_STATUS_NAME;
  const scopeText = actor?.unrestrictedWarehouseScope ? '全部授权仓库' : `当前授权的 ${actor?.warehouseIds?.length ?? 0} 个仓库`;
  const conditions = [
    resolvedPartyName || partyKeyword ? `${kind === 'sale' ? '客户' : '供应商'}「${resolvedPartyName || partyKeyword}」` : '',
    parsed.label || (parsed.startDate ? `${parsed.startDate}${parsed.endDate && parsed.endDate !== parsed.startDate ? ` 至 ${parsed.endDate}` : ''}` : ''),
    parsed.statusLabel || (parsed.status != null ? statusMap[parsed.status] : ''),
  ].filter(Boolean);

  const conditionText = conditions.length ? `（条件：${conditions.join(' · ')}）` : '';
  const orders = list.slice(0, 10).map(row => ({
    orderId: Number(row.id),
    orderNo: row.orderNo || row.order_no || `#${row.id}`,
    partyName: kind === 'sale' ? (row.customerName || row.customer_name || '') : (row.supplierName || row.supplier_name || ''),
    warehouseName: row.warehouseName || row.warehouse_name || '',
    warehouseId: Number(row.warehouseId ?? row.warehouse_id) || undefined,
    status: Number(row.status),
    statusName: statusMap[Number(row.status)] || String(row.status ?? ''),
    totalAmount: Number(row.totalAmount ?? row.total_amount ?? 0),
    createdAt: shortDate(row.createdAt || row.created_at),
  }));

  const exportParams = {};
  for (const [k, v] of Object.entries(queryArgs)) {
    if (k === 'page' || k === 'pageSize') continue;
    if (v !== undefined && v !== null && v !== '') exportParams[k] = String(v);
  }
  const exportsList = [
    {
      label: kind === 'sale' ? '导出销售单 Excel' : '导出采购单 Excel',
      path: kind === 'sale' ? '/export/sale' : '/export/purchase',
      params: exportParams,
      permission: requiredPerm,
    },
  ];

  task.accessWarehouseIds = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : undefined;
  task.result = { kind, total, shown: orders.length, orders, exports: exportsList, asOf: data.asOf, conditions };
  task.transition('DONE');
  store.save(task);

  const menuLink = kind === 'sale' ? '[[销售订单|/sale]]' : '[[采购订单|/purchase]]';
  if (!orders.length) {
    return {
      task,
      result: task.result,
      reply: `按${scopeText}查询${conditionText}，目前没有匹配的${kind === 'sale' ? '销售' : '采购'}订单。也可以到 ${menuLink} 查看完整列表。`,
    };
  }

  const lines = orders.map((o, idx) =>
    `${idx + 1}. ${o.orderNo}｜${o.partyName || '未标注'}${o.warehouseName ? `｜${o.warehouseName}` : ''}｜${o.statusName}｜${moneyText(o.totalAmount)}${o.createdAt ? `｜${o.createdAt}` : ''}`,
  );
  const more = total > orders.length ? `\n以上展示前 ${orders.length} 条，共 ${total} 条；完整筛选请打开 ${menuLink}。` : `\n共 ${total} 条（范围：${scopeText}），可在 ${menuLink} 查看详情。`;
  return {
    task,
    result: task.result,
    reply: `查到 ${total} 张${kind === 'sale' ? '销售' : '采购'}订单${conditionText}：\n${lines.join('\n')}${more}`,
  };
}
