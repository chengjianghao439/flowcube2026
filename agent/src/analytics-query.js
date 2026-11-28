// 经营分析、账龄、退货列表、出入库流水与采购进价趋势查询导出模块（图 R-analytics）。
// 全量只读既有 Flow API，导出按钮全部直连系统原有 /api/export/* 端点（保持原格式）。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';
import { extractDateRange } from './order-query.js';
import { loadActorHabits, resolveAliasKeyword, formatAppliedHabitsNote } from './habits-apply.js';

export const ANALYTICS_GRAPH = 'R-analytics';

export const ANALYTICS_REQUIRED_PERM = {
  profit: 'report.view',
  aging: 'payment.view',
  returns: 'return.order.view',
  'inventory-logs': 'inventory.view',
  'price-trend': 'report.view',
};

const SINGLE_ORDER_NO = /\b(?:SL|PC|WT|IT|RT|TR|SC|PR|SR|RC|RF|SO|PO)[-_]?\d{6,}\b/i;
const BLOCKED_OR_WRITE = /(?:(?:开|建|做|新建|创建|生成|准备|起|下)(?:一?[个张份])?(?:销售|采购)?(?:单|草稿|订单)|占库|核销|补录|取消|作废|删除|改价|(?<![待已])审批|(?<![未没待已])(?:发货|出库)|页面设计|状态机|天气|苹果公司)/;

const PROFIT_SIGNAL = /(?:利润|毛利|毛利率|赚了多少|滞销(?:库存|商品)?|压仓|库存价值|库存金额|库存占了多少钱|库存占用)/;
const AGING_SIGNAL = /(?:账龄|应收账龄|应付账龄|逾期欠款|超期欠款|欠款(?:超|超过)\s*\d+\s*天)/;
const RETURNS_LIST_SIGNAL = /(?:(?:销售|采购)?退货(?:记录|明细|列表|汇总|统计|情况|最多)|导出.{0,8}(?:销售|采购)?退货|退过(?:哪些|什么)货)/;
const INVENTORY_LOGS_SIGNAL = /(?:出入库流水|库存流水|入库流水|出库流水|出入库记录|出库记录|入库记录|什么时候(?:出|入)过库|谁(?:出|入)过库|导出.{0,6}(?:库存|出入库)流水)/;
const PRICE_TREND_SIGNAL = /(?:进价趋势|采购价(?:格)?趋势|采购均价|进价(?:涨|跌|波动|变化)|历史进价|采购价格波动)/;

function cleanProductKeyword(raw) {
  return String(raw || '')
    .replace(/^(?:小满[，,:\s]*)?(?:请|帮我|麻烦|给我|帮忙)?\s*(?:查(?:一下|询|看)?|看看|看一下|统计(?:一下)?|导出(?:一下)?|把)?\s*/g, '')
    .replace(/(?:今天|今日|昨天|昨日|本周|这周|本月|这个月|上个?月|近半年|近一年|今年|(?:最近|近)\s*\d{1,2}\s*[天月]|(?:最近|近)一?周|\d{4}-\d{2}-\d{2})/g, '')
    .replace(/(?:并|然后|再|顺便)?(?:导出|下载)(?:excel|表格|明细|报表|流水|出来)?/gi, '')
    .replace(/(?:的|这个|这款|那个|那款|产品|商品|货品)+$/g, '')
    .trim();
}

function extractProductBefore(text, tailRe) {
  const m = tailRe.exec(text);
  if (!m) return undefined;
  const kw = cleanProductKeyword(m[1]);
  if (!kw || /^(?:全部|所有|哪些|什么|最近|今年|本月|这个月|商品|产品|库存|仓库)$/.test(kw)) return undefined;
  return kw;
}

/**
 * 识别利润/滞销、账龄、退货明细、出入库流水、采购进价趋势等分析查询与导出需求。
 */
export function analyticsQueryRequest(text) {
  const t = String(text || '').trim();
  if (!t || SINGLE_ORDER_NO.test(t) || BLOCKED_OR_WRITE.test(t)) return null;
  if (/怎么|如何|是什么|什么意思|概念|原理|区别|知识库|选型|配型/.test(t) && !/导出|多少|哪些|涨|跌|查|看|统计/.test(t)) return null;

  const dateRange = extractDateRange(t);

  if (PROFIT_SIGNAL.test(t)) {
    const focus = /滞销|压仓/.test(t) ? 'slowMoving' : (/库存价值|库存金额|库存占/.test(t) ? 'stockValue' : 'profit');
    return { graph: ANALYTICS_GRAPH, kind: 'profit', focus, ...dateRange };
  }

  if (AGING_SIGNAL.test(t)) {
    const side = /应付/.test(t) && !/应收/.test(t) ? 'payable' : (/应收/.test(t) && !/应付/.test(t) ? 'receivable' : 'both');
    return { graph: ANALYTICS_GRAPH, kind: 'aging', side };
  }

  if (PRICE_TREND_SIGNAL.test(t)) {
    const productKeyword = extractProductBefore(t, /([^，,。！？!?]{2,36}?)(?:的)?(?:进价趋势|采购价(?:格)?趋势|采购均价|进价(?:涨|跌|波动|变化)|历史进价|采购价格波动)/);
    return { graph: ANALYTICS_GRAPH, kind: 'price-trend', productKeyword, ...dateRange };
  }

  if (INVENTORY_LOGS_SIGNAL.test(t)) {
    const productKeyword = extractProductBefore(t, /([^，,。！？!?]{2,36}?)(?:的)?(?:出入库流水|库存流水|入库流水|出库流水|出入库记录|出库记录|入库记录|什么时候(?:出|入)过库|谁(?:出|入)过库)/);
    const logType = /出入库/.test(t)
      ? undefined
      : (/入库/.test(t) && !/出库/.test(t) ? 1 : (/出库/.test(t) && !/入库/.test(t) ? 2 : undefined));
    const wh = /(?:在|从|查|按)?([^，,；;。！？!?\s]{1,20}?[仓倉](?:库|庫)?)/.exec(t);
    const warehouseKeyword = wh && !/^(?:哪个|哪些|什么|全部|所有)/.test(wh[1]) ? wh[1].trim() : undefined;
    return { graph: ANALYTICS_GRAPH, kind: 'inventory-logs', productKeyword, logType, warehouseKeyword, ...dateRange };
  }

  if (RETURNS_LIST_SIGNAL.test(t) && !/卡点|卡住|进度|状态/.test(t)) {
    const returnType = /采购退货/.test(t) ? 'purchase' : 'sale';
    return { graph: ANALYTICS_GRAPH, kind: 'returns', returnType, ...dateRange };
  }

  return null;
}

function money(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '¥0.00';
}

function cleanParams(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null && v !== '') out[k] = String(v);
  }
  return out;
}

async function resolveProductMatches(client, actor, productKeyword) {
  if (!productKeyword || !hasPerm(actor, 'dashboard.view')) return { picked: null, candidates: [] };
  try {
    const { hits } = await getTool('search.global').run(client, { keyword: productKeyword, type: 'product' }, actor);
    const exact = hits.filter(h => h.title === productKeyword);
    if (exact.length === 1) return { picked: { id: Number(exact[0].id), name: exact[0].title }, candidates: [] };
    if (hits.length === 1) return { picked: { id: Number(hits[0].id), name: hits[0].title }, candidates: [] };
    return {
      picked: null,
      candidates: hits.slice(0, 6).map(h => ({ id: Number(h.id), name: h.title, subtitle: h.subtitle || '' })),
    };
  } catch {
    return { picked: null, candidates: [] };
  }
}

async function resolveSingleWarehouse(client, actor, warehouseKeyword) {
  if (!warehouseKeyword || !hasPerm(actor, 'warehouse.view')) return null;
  try {
    const raw = await client.get('/api/warehouses?page=1&pageSize=200');
    const list = Array.isArray(raw) ? raw : (raw?.list ?? []);
    const allowed = Array.isArray(actor?.warehouseIds) ? actor.warehouseIds.map(Number) : null;
    const visible = allowed ? list.filter(w => allowed.includes(Number(w.id))) : list;
    const norm = warehouseKeyword.replace(/倉/g, '仓').replace(/庫/g, '库');
    const matched = visible.find(w => w.name === norm) || visible.find(w => String(w.name || '').includes(norm));
    return matched ? { id: Number(matched.id), name: matched.name } : null;
  } catch {
    return null;
  }
}

export function checkAnalyticsPermission(actor, kind, returnType) {
  if (kind === 'price-trend') {
    if (hasPerm(actor, 'report.view') || hasPerm(actor, 'purchase.order.view')) return null;
    return 'purchase.order.view';
  }
  if (kind === 'returns') {
    if (!hasPerm(actor, 'return.order.view')) return 'return.order.view';
    const dirPerm = returnType === 'purchase' ? 'purchase.order.view' : 'sale.order.view';
    if (!hasPerm(actor, dirPerm)) return dirPerm;
    return null;
  }
  const req = ANALYTICS_REQUIRED_PERM[kind] || 'report.view';
  return hasPerm(actor, req) ? null : req;
}

export async function runAnalyticsQuery(store, client, actor, text, params = {}) {
  const kind = params.kind || 'profit';
  const task = params.task || store.create({ graph: ANALYTICS_GRAPH, userText: text, actor });
  if (['CREATED', 'PAUSED'].includes(task.state)) task.transition('DISAMBIGUATING');

  const missingPerm = checkAnalyticsPermission(actor, kind, params.returnType);
  if (missingPerm) {
    const err = new PermissionDeniedError(missingPerm, ANALYTICS_GRAPH);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  if (kind !== 'aging' && Array.isArray(actor?.warehouseIds) && actor.warehouseIds.length === 0) {
    task.error = '当前账号没有可访问的仓库范围';
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: '当前账号没有可访问的仓库范围，无法查询或导出该报表。' };
  }

  const habits = await loadActorHabits(client, actor, params);
  const appliedHabitNotes = [];
  const effectiveProductKeyword = resolveAliasKeyword(params.productKeyword, habits.productAliases, appliedHabitNotes, '商品简称');
  const habitNote = formatAppliedHabitsNote(appliedHabitNotes);

  task.intent = {
    graph: ANALYTICS_GRAPH,
    kind,
    focus: params.focus,
    side: params.side,
    returnType: params.returnType,
    logType: params.logType,
    productKeyword: effectiveProductKeyword,
    productId: params.productId ? Number(params.productId) : undefined,
    productName: params.productName,
    warehouseKeyword: params.warehouseKeyword,
    warehouseId: params.warehouseId ? Number(params.warehouseId) : undefined,
    warehouseName: params.warehouseName,
    startDate: params.startDate,
    endDate: params.endDate,
    label: params.label,
  };

  const scopeIds = Array.isArray(actor?.warehouseIds) ? [...actor.warehouseIds] : undefined;

  async function resolveSelectedOrSearchProduct() {
    if (params.productId) return { picked: { id: Number(params.productId), name: params.productName || effectiveProductKeyword || `#${params.productId}` }, candidates: [] };
    if (task.selections?.product != null) {
      const id = Number(task.selections.product);
      const chosen = (task.candidates || []).find(c => String(c.id) === String(id));
      if (chosen) return { picked: { id, name: chosen.title }, candidates: [] };
      try {
        const detail = await client.get(`/api/products/${id}`);
        if (detail?.id) return { picked: { id: Number(detail.id), name: detail.name || `#${id}` }, candidates: [] };
      } catch { /* fallback below */ }
    }
    return resolveProductMatches(client, actor, effectiveProductKeyword);
  }

  try {
    if (kind === 'profit') {
      params.onProgress?.('正在统计利润、毛利与滞销库存…');
      if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
      const data = await getTool('reports.profit_analysis').run(client, {
        startDate: params.startDate, endDate: params.endDate,
      }, actor);
      const s = data?.summary || {};
      const margin = Number(s.saleAmount) > 0 ? ((Number(s.grossProfit) / Number(s.saleAmount)) * 100).toFixed(1) : '0.0';
      const periodText = params.label || (params.startDate ? `${params.startDate} 至 ${params.endDate || '今天'}` : '默认统计期');
      const costNote = (Number(s.missingCostLineCount) > 0 || Number(s.estimatedCostAmount) > 0)
        ? `\n（成本口径提醒：经营估算口径，含估算成本 ${money(s.estimatedCostAmount)}、缺成本行 ${Number(s.missingCostLineCount || 0)} 条，不等同凭证记账成本）`
        : '\n（成本口径：经营估算口径，以出库成本快照优先）';

      const lines = [
        `利润与库存分析（${periodText}）：`,
        `- 销售额：**${money(s.saleAmount)}**｜成本：**${money(s.costAmount)}**｜毛利：**${money(s.grossProfit)}**（毛利率 ${margin}%）`,
        `- 当前库存总价值：**${money(s.stockValue)}**｜滞销商品：**${Number(s.slowMovingCount || 0)} 种**（滞销金额 ${money(s.slowMovingValue)}）`,
      ];

      if (params.focus === 'slowMoving' && Array.isArray(data?.slowMoving) && data.slowMoving.length) {
        lines.push('\n滞销库存（前 5 项）：');
        data.slowMoving.slice(0, 5).forEach((r, i) => {
          lines.push(`${i + 1}. ${r.name}（${r.code}）：现存 ${r.currentQty}${r.unit || ''}｜占用 ${money(r.stockValue)}｜90天出库 ${r.outbound90d}`);
        });
      } else if (Array.isArray(data?.products) && data.products.length) {
        lines.push('\n商品毛利排行（前 5 项）：');
        data.products.slice(0, 5).forEach((p, i) => {
          lines.push(`${i + 1}. ${p.name}（${p.code}）：销量 ${p.totalQty}${p.unit || ''}｜收入 ${money(p.revenueAmount)}｜毛利 ${money(p.grossProfit)}（${Number(p.marginRate || 0).toFixed(1)}%）`);
        });
      }
      lines.push(costNote);
      lines.push('点击下方按钮可按系统原有 4 表格式（销售毛利/商品毛利/库存金额/滞销库存）导出 Excel。');

      const exportParams = cleanParams({ startDate: params.startDate, endDate: params.endDate });
      task.accessWarehouseIds = scopeIds;
      task.result = {
        kind: 'profit',
        focus: params.focus || 'profit',
        startDate: params.startDate || null,
        endDate: params.endDate || null,
        label: params.label || null,
        summary: s,
        products: Array.isArray(data?.products) ? data.products.slice(0, 10) : [],
        slowMoving: Array.isArray(data?.slowMoving) ? data.slowMoving.slice(0, 10) : [],
        exports: [{ label: '导出利润与库存分析 Excel', path: '/export/profit-analysis', params: exportParams, permission: 'report.view' }],
        asOf: data?.asOf,
      };
      task.transition('DONE');
      store.save(task);
      return { task, result: task.result, reply: lines.join('\n') };
    }

    if (kind === 'aging') {
      params.onProgress?.('正在统计应收与应付账龄…');
      if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
      const data = await getTool('payments.aging').run(client, { topLimit: 8 }, actor);
      const ar = data?.receivable || {};
      const ap = data?.payable || {};
      const lines = [`应收/应付账龄统计（截至 ${data?.asOf || '今日'}）：`];
      if (params.side !== 'payable') {
        lines.push(`- 应收未结总额：**${money(ar.totalAmount)}**（${Number(ar.totalCount || 0)} 笔）`);
        if (Array.isArray(ar.dueDistribution)) {
          const overdue = ar.dueDistribution.find(b => b.key === 'overdue');
          if (overdue) lines.push(`  - 其中已逾期：**${money(overdue.amount)}**（${overdue.count} 笔）`);
        }
        if (Array.isArray(ar.topParties) && ar.topParties.length) {
          lines.push('  - 应收重点客户：' + ar.topParties.slice(0, 5).map(p => `${p.partyName} ${money(p.amount)}${p.overdueAmount > 0 ? `（逾期 ${money(p.overdueAmount)}/${p.maxOverdueDays}天）` : ''}`).join('；'));
        }
      }
      if (params.side !== 'receivable') {
        lines.push(`- 应付未结总额：**${money(ap.totalAmount)}**（${Number(ap.totalCount || 0)} 笔）`);
        if (Array.isArray(ap.topParties) && ap.topParties.length) {
          lines.push('  - 应付重点供应商：' + ap.topParties.slice(0, 5).map(p => `${p.partyName} ${money(p.amount)}`).join('；'));
        }
      }
      lines.push('\n点击下方按钮可按系统原有账龄多表格式导出 Excel。');
      task.result = {
        kind: 'aging',
        side: params.side || 'both',
        asOf: data?.asOf,
        receivableTop: Array.isArray(ar.topParties) ? ar.topParties.slice(0, 8) : [],
        payableTop: Array.isArray(ap.topParties) ? ap.topParties.slice(0, 8) : [],
        exports: [{ label: '导出应收应付账龄 Excel', path: '/export/aging', params: {}, permission: 'payment.view' }],
      };
      task.transition('DONE');
      store.save(task);
      return { task, result: task.result, reply: lines.join('\n') };
    }

    if (kind === 'returns') {
      const returnType = params.returnType === 'purchase' ? 'purchase' : 'sale';
      params.onProgress?.(`正在查询${returnType === 'purchase' ? '采购' : '销售'}退货单…`);
      if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
      const data = await getTool('returns.list').run(client, {
        returnType, startDate: params.startDate, endDate: params.endDate, page: 1, pageSize: 20,
      }, actor);
      const list = Array.isArray(data?.list) ? data.list : [];
      const total = Number(data?.total ?? list.length);
      const label = returnType === 'purchase' ? '采购退货' : '销售退货';
      const exportPath = returnType === 'purchase' ? '/export/purchase-returns' : '/export/sale-returns';
      const exportParams = cleanParams({ startDate: params.startDate, endDate: params.endDate });
      const totalAmt = list.reduce((sum, r) => sum + Number(r.totalAmount ?? r.total_amount ?? 0), 0);
      const cond = params.label || (params.startDate ? `${params.startDate} 至 ${params.endDate || '今天'}` : '全部期间');

      const lines = list.length
        ? [
          `查到 **${total} 张${label}单**（条件：${cond}；当前页合计 ${money(totalAmt)}）：`,
          ...list.slice(0, 8).map((r, i) => `${i + 1}. ${r.returnNo || r.return_no || `#${r.id}`}｜${r.customerName || r.supplierName || r.customer_name || r.supplier_name || '未标注'}｜${money(r.totalAmount ?? r.total_amount)}`),
          '\n点击下方按钮可按系统原有退货表格式导出 Excel。',
        ]
        : [`按当前授权范围查询（${cond}），暂未查到${label}单。`];

      task.accessWarehouseIds = scopeIds;
      task.result = {
        kind: 'returns',
        returnType,
        startDate: params.startDate || null,
        endDate: params.endDate || null,
        label: params.label || null,
        total,
        rows: list.slice(0, 10).map(r => ({
          returnNo: r.returnNo || r.return_no || `#${r.id}`,
          partyName: r.customerName || r.supplierName || r.customer_name || r.supplier_name || '未标注',
          totalAmount: Number(r.totalAmount ?? r.total_amount ?? 0),
          statusName: r.statusName || r.status_name || '',
        })),
        exports: [{ label: `导出${label} Excel`, path: exportPath, params: exportParams, permission: 'return.order.view' }],
        asOf: data?.asOf,
      };
      task.transition('DONE');
      store.save(task);
      return { task, result: task.result, reply: lines.join('\n') };
    }

    if (kind === 'inventory-logs') {
      params.onProgress?.('正在检索商品并查询库存流水…');
      const { picked: product, candidates } = await resolveSelectedOrSearchProduct();
      if (!product && candidates.length > 1) {
        task.selection = { keyword: effectiveProductKeyword, type: 'product', slot: 'product' };
        task.candidates = candidates.map(c => ({ id: c.id, type: 'product', title: c.name, subtitle: c.subtitle || '' }));
        store.save(task);
        return {
          task,
          candidates: task.candidates,
          reply: `「${effectiveProductKeyword}」匹配到 ${candidates.length} 个商品，请点击选择具体商品查看库存流水：`,
        };
      }
      task.selection = null;
      task.candidates = null;
      if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
      const warehouse = params.warehouseId
        ? { id: Number(params.warehouseId), name: params.warehouseName || '' }
        : await resolveSingleWarehouse(client, actor, params.warehouseKeyword);
      const queryArgs = {
        ...(product ? { productId: product.id } : {}),
        ...(warehouse ? { warehouseId: warehouse.id } : {}),
        ...(params.logType ? { type: params.logType } : {}),
        ...(params.startDate ? { startDate: params.startDate } : {}),
        ...(params.endDate ? { endDate: params.endDate } : {}),
        page: 1,
        pageSize: 20,
      };
      const data = await getTool('inventory.logs').run(client, queryArgs, actor);
      const list = Array.isArray(data?.list) ? data.list : [];
      const total = Number(data?.total ?? list.length);
      const typeName = { 1: '入库', 2: '出库', 3: '盘点调整' };
      const condParts = [
        product ? `商品「${product.name}」` : (effectiveProductKeyword ? `关键词「${effectiveProductKeyword}」` : ''),
        warehouse ? `仓库「${warehouse.name}」` : '',
        params.logType ? typeName[params.logType] : '',
        params.label || (params.startDate ? `${params.startDate} 至 ${params.endDate || '今天'}` : ''),
      ].filter(Boolean);

      const exportParams = cleanParams({
        productId: product?.id,
        warehouseId: warehouse?.id,
        type: params.logType,
        startDate: params.startDate,
        endDate: params.endDate,
      });

      const lines = list.length
        ? [
          `查到 **${total} 条库存流水**${condParts.length ? `（条件：${condParts.join(' · ')}）` : ''}${habitNote}：`,
          ...list.slice(0, 8).map((r, i) => `${i + 1}. ${String(r.createdAt || r.created_at || '').slice(0, 16)}｜${typeName[Number(r.type)] || '其他'}｜${r.productName || r.product_name || ''}｜${r.warehouseName || r.warehouse_name || ''}｜数量 ${r.quantity}（${r.beforeQty ?? r.before_qty ?? '?'}→${r.afterQty ?? r.after_qty ?? '?'}）${r.operatorName || r.operator_name ? `｜${r.operatorName || r.operator_name}` : ''}`),
          '\n点击下方按钮可按系统原有库存流水格式导出 Excel。',
        ]
        : [`按当前授权范围查询${condParts.length ? `（${condParts.join(' · ')}）` : ''}${habitNote}，暂未查到匹配的库存流水。`];

      task.accessWarehouseIds = scopeIds;
      task.result = {
        kind: 'inventory-logs',
        productId: product?.id || null,
        productName: product?.name || null,
        warehouseId: warehouse?.id || null,
        warehouseName: warehouse?.name || null,
        logType: params.logType || null,
        startDate: params.startDate || null,
        endDate: params.endDate || null,
        label: params.label || null,
        total,
        rows: list.slice(0, 10).map(r => ({
          time: String(r.createdAt || r.created_at || '').slice(0, 16),
          type: typeName[Number(r.type)] || '其他',
          productName: r.productName || r.product_name || '',
          warehouseName: r.warehouseName || r.warehouse_name || '',
          quantity: Number(r.quantity ?? 0),
          change: `${r.beforeQty ?? r.before_qty ?? '?'}→${r.afterQty ?? r.after_qty ?? '?'}`,
          operatorName: r.operatorName || r.operator_name || '',
        })),
        exports: [{ label: '导出库存流水 Excel', path: '/export/inventory-logs', params: exportParams, permission: 'inventory.view' }],
        asOf: data?.asOf,
      };
      task.transition('DONE');
      store.save(task);
      return { task, result: task.result, reply: lines.join('\n') };
    }

    if (kind === 'price-trend') {
      params.onProgress?.('正在查询商品历史采购进价趋势…');
      const { picked: product, candidates } = await resolveSelectedOrSearchProduct();
      if (!product) {
        if (candidates.length > 1) {
          task.selection = { keyword: effectiveProductKeyword, type: 'product', slot: 'product' };
          task.candidates = candidates.map(c => ({ id: c.id, type: 'product', title: c.name, subtitle: c.subtitle || '' }));
          store.save(task);
          return {
            task,
            candidates: task.candidates,
            reply: `「${effectiveProductKeyword}」匹配到 ${candidates.length} 个商品，请点击选择具体型号查看采购进价趋势：`,
          };
        }
        task.transition('DONE');
        store.save(task);
        return {
          task,
          result: { kind: 'price-trend', missingProduct: true, ambiguousProducts: [] },
          reply: '查询采购进价趋势需要指定具体商品，请告诉我商品名称或编码，例如「查一下百隆快装阻尼铰链直弯的进价趋势」。',
        };
      }
      task.selection = null;
      task.candidates = null;
      if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
      const data = await getTool('reports.purchase_price_trend').run(client, {
        productId: product.id, startDate: params.startDate, endDate: params.endDate,
      }, actor);
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      const exportParams = cleanParams({ productId: product.id, startDate: params.startDate, endDate: params.endDate });
      const lines = rows.length
        ? [
          `商品「${product.name}」采购进价月度趋势${habitNote}（口径：已收齐采购单均价，共 ${rows.length} 个月）：`,
          ...rows.map((r, i) => `${i + 1}. ${r.month}：均价 **${money(r.avgPrice)}**（${r.orderCount} 笔明细）`),
          '\n点击下方按钮可按系统原有格式导出采购进价趋势 Excel。',
        ]
        : [`商品「${product.name}」在所选期间内暂无已收齐的采购记录（草稿与未收货单据不计入进价趋势）。`];

      const exportPerm = hasPerm(actor, 'report.view') ? 'report.view' : 'purchase.order.view';
      task.accessWarehouseIds = scopeIds;
      task.result = {
        kind: 'price-trend',
        productId: product.id,
        productName: product.name,
        startDate: params.startDate || null,
        endDate: params.endDate || null,
        label: params.label || null,
        rows,
        exports: [{ label: '导出采购进价趋势 Excel', path: '/export/purchase-price-trend', params: exportParams, permission: exportPerm }],
        asOf: data?.asOf,
      };
      task.transition('DONE');
      store.save(task);
      return { task, result: task.result, reply: lines.join('\n') };
    }

    throw new Error(`不支持的分析类型：${kind}`);
  } catch (e) {
    task.error = e.message;
    if (['DISAMBIGUATING', 'DRY_RUNNING'].includes(task.state)) task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: `查询失败：${e.message}` };
  }
}
