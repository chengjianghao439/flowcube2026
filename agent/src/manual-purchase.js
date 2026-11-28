// 自由采购单草稿模块（图 C2-manual-purchase-draft）。
// 支持按明确供应商、商品、正整数数量（可选仓库与单价）试算采购草稿，
// 优先带出历史采购价（supplier-price-history）兜底商品成本价，确认前支持导出 Excel/PDF，确认后幂等写入正式采购单。
import { hasPerm, PermissionDeniedError, denialReply } from './perms.js';
import { getTool } from './tools.js';
import { validateQty, toCents, amountCents } from './guards.js';
import { FlowError } from './flow.js';
import { loadActorHabits, resolveAliasKeyword, formatAppliedHabitsNote, attachOrderHabitAlerts, formatHabitAlertsSuffix } from './habits-apply.js';

export const MANUAL_PURCHASE_GRAPH = 'C2-manual-purchase-draft';
export const MANUAL_PURCHASE_PERMISSIONS = ['purchase.order.create', 'purchase.order.view', 'supplier.view', 'product.view', 'warehouse.view', 'dashboard.view'];

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 仨: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseCnOrArabicNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (/^[零一二两俩三仨四五六七八九十百千]+$/.test(s)) {
    let total = 0;
    let current = 0;
    const units = { 十: 10, 百: 100, 千: 1000 };
    for (const ch of s) {
      if (Object.hasOwn(CN_DIGITS, ch)) {
        current = CN_DIGITS[ch];
      } else if (Object.hasOwn(units, ch)) {
        const unit = units[ch];
        total += (current || 1) * unit;
        current = 0;
      }
    }
    return total + current;
  }
  return NaN;
}

const MANUAL_PURCHASE_TRIGGER = /(?:(?:给|向|找|跟|从)\s*[^，,。！？!?\s]{2,26}\s*(?:供应商)?.*(?:采购|进货|下采购单|建采购(?:单|草稿)|做采购(?:单|草稿)|采购草稿))|(?:(?:建|做|开|下|新建|创建|准备)(?:一?[个张份])?采购(?:单|草稿|订单)\s*[:：])|(?:采购(?:单|草稿)\s*[:：].*(?:供应商|商品))/;
const REPLENISHMENT_HINT = /补货|按建议|缺货建议/;
const PURCHASE_HISTORY_QUERY_HINT = /(?:采购|进货)(?:过|了)(?:什么|哪些|多少)|(?:什么|哪些)(?:东西|货|商品|产品)|(?:采购|进货)(?:明细|记录|统计|历史)/;

/**
 * 从自然语言中提取自由采购草稿输入（供应商、仓库、商品行与可选单价）。
 * 若命中“按补货建议建采购草稿”或历史采购查询，返回 null 交给对应任务图。
 */
export function parseManualPurchaseRequest(text) {
  const t = String(text || '').trim();
  if (!t || REPLENISHMENT_HINT.test(t) || PURCHASE_HISTORY_QUERY_HINT.test(t)) return null;
  if (!MANUAL_PURCHASE_TRIGGER.test(t)) return null;

  let supplierKeyword;
  let supplierFragment = '';
  const supByLabel = /供应商\s*[:：是为]\s*([^，,；;。！？!?\s]{2,30})/.exec(t);
  if (supByLabel) {
    supplierKeyword = supByLabel[1].trim();
    supplierFragment = supByLabel[0];
  } else {
    const supByPrep = /(?:给|向|找|跟|从)\s*([^，,；;。！？!?\s]{2,26}?)(?:供应商)?(?=(?:采购|进货|下(?:一?[个张份])?采购|建(?:一?[个张份])?采购|做(?:一?[个张份])?采购|开(?:一?[个张份])?采购))/.exec(t);
    if (supByPrep) {
      supplierKeyword = supByPrep[1].trim();
      supplierFragment = supByPrep[0];
    }
  }

  let warehouseKeyword;
  let warehouseFragment = '';
  const whMatch = /(?:发到|送到|入库到|发往|入|到|放|进|仓库\s*[:：是为]?)\s*([^，,；;。！？!?\s]{1,24}?[仓倉](?:库|庫)?)/.exec(t);
  if (whMatch) {
    warehouseKeyword = whMatch[1].trim();
    warehouseFragment = whMatch[0];
  }

  // 解析单行或多行商品：支持「缓冲铰链 50 个 @8.5」「缓冲铰链50个」「50个缓冲铰链，单价8.5」「长款铰链*20」
  let explicitPrice;
  const globalPrice = /(?:单价|价格|每[个件套支箱盒只])\s*[:：是为@]?\s*(\d+(?:\.\d{1,4})?)\s*元?|@\s*(\d+(?:\.\d{1,4})?)/.exec(t);
  if (globalPrice) explicitPrice = Number(globalPrice[1] ?? globalPrice[2]);

  let cleanedForLines = t.replace(/^(?:小满[，,:\s]*)?(?:帮我|请|麻烦|给我)?/, '');
  if (supplierFragment) cleanedForLines = cleanedForLines.replace(supplierFragment, '，');
  if (warehouseFragment) cleanedForLines = cleanedForLines.replace(warehouseFragment, '，');
  cleanedForLines = cleanedForLines
    .replace(/(?:建|做|开|下|新建|创建|准备)(?:一?[个张份])?采购(?:单|草稿|订单)\s*[:：]?/g, '，')
    .replace(/(?:单价|价格|每[个件套支箱盒只])\s*[:：是为@]?\s*\d+(?:\.\d{1,4})?\s*元?|@\s*\d+(?:\.\d{1,4})?/g, '');

  const lines = extractManualPurchaseLines(cleanedForLines, explicitPrice);

  return {
    graph: MANUAL_PURCHASE_GRAPH,
    supplierKeyword,
    warehouseKeyword,
    lines,
  };
}

export function extractManualPurchaseLines(rawText, explicitPrice) {
  const lines = [];
  const segments = String(rawText || '').split(/[，,；;。\n]+/).map(s => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const cleaned = seg.replace(/^(?:采购|进货|商品\s*[:：]?|买|要|订)\s*/, '').trim();
    if (!cleaned || /^(?:采购|采购单|采购草稿|进货)$/.test(cleaned)) continue;

    // 形式 A: 数量 + 量词 + 商品名（如「50个缓冲铰链」）
    const qtyFirst = /^([+-]?\d+(?:\.\d+)?|[零一二两俩三仨四五六七八九十百千]+)\s*(?:个|件|套|支|箱|盒|只|把|付|副|米|根|条|张|卷|包|袋|组)\s*(?:的)?\s*([^\s]{1,40})$/.exec(cleaned);
    if (qtyFirst) {
      const qty = parseCnOrArabicNumber(qtyFirst[1]);
      const kw = qtyFirst[2].trim();
      if (kw && Number.isFinite(qty)) {
        lines.push({ productKeyword: kw, qty, ...(explicitPrice != null ? { unitPrice: explicitPrice } : {}) });
        continue;
      }
    }

    // 形式 B1: 商品名 + 可选分隔符 + 数量 + 明确量词（如「大一多三节阻尼滑轨10个」「缓冲铰链 50 个」「缓冲铰链×20个」）
    const nameWithUnit = /^([^\d×*xX\s]{1,40}|[A-Za-z]{1,4}\d{2,20})\s*(?:[×*xX]|数量\s*[:：]?\s*)?\s*([+-]?\d+(?:\.\d+)?|[零一二两俩三仨四五六七八九十百千]+)\s*(?:个|件|套|支|箱|盒|只|把|付|副|米|根|条|张|卷|包|袋|组)$/.exec(cleaned);
    if (nameWithUnit) {
      const qty = parseCnOrArabicNumber(nameWithUnit[2]);
      const kw = nameWithUnit[1].trim();
      if (kw && Number.isFinite(qty)) {
        lines.push({ productKeyword: kw, qty, ...(explicitPrice != null ? { unitPrice: explicitPrice } : {}) });
        continue;
      }
    }

    // 形式 B2: 商品名 + 明确分隔符 + 数量（无量词，如「缓冲铰链 50」「缓冲铰链*20」）
    const nameWithSep = /^([^\d×*xX\s]{1,40}|[A-Za-z]{1,4}\d{2,20})\s*(?:[×*xX]|数量\s*[:：]?\s*|\s+)\s*([+-]?\d+(?:\.\d+)?|[零一二两俩三仨四五六七八九十百千]+)$/.exec(cleaned);
    if (nameWithSep) {
      const qty = parseCnOrArabicNumber(nameWithSep[2]);
      const kw = nameWithSep[1].trim();
      if (kw && Number.isFinite(qty)) {
        lines.push({ productKeyword: kw, qty, ...(explicitPrice != null ? { unitPrice: explicitPrice } : {}) });
        continue;
      }
    }
  }
  return lines;
}

export function mergeManualPurchaseFollowUp(text, prevIntent = {}) {
  const t = String(text || '').trim();
  const next = {
    supplierKeyword: prevIntent.supplierKeyword,
    supplierId: prevIntent.supplierId,
    warehouseKeyword: prevIntent.warehouseKeyword,
    warehouseId: prevIntent.warehouseId,
    lines: Array.isArray(prevIntent.lines) ? [...prevIntent.lines] : [],
  };
  const supByLabel = /供应商\s*[:：是为]\s*([^，,；;。！？!?\s]{2,30})/.exec(t);
  let rest = t;
  if (supByLabel) {
    next.supplierKeyword = supByLabel[1].trim();
    rest = rest.replace(supByLabel[0], '，');
  }
  const whMatch = /(?:发到|送到|入库到|发往|入|到|放|进|仓库\s*[:：是为]?)?\s*([^，,；;。！？!?\s]{1,24}?[仓倉](?:库|庫)?)/.exec(rest);
  if (whMatch) {
    next.warehouseKeyword = whMatch[1].trim();
    rest = rest.replace(whMatch[0], '，');
  }
  let explicitPrice;
  const globalPrice = /(?:单价|价格|每[个件套支箱盒只])\s*[:：是为@]?\s*(\d+(?:\.\d{1,4})?)\s*元?|@\s*(\d+(?:\.\d{1,4})?)/.exec(rest);
  if (globalPrice) {
    explicitPrice = Number(globalPrice[1] ?? globalPrice[2]);
    rest = rest.replace(globalPrice[0], '');
  }
  const extracted = extractManualPurchaseLines(rest, explicitPrice);
  if (extracted.length) next.lines = extracted;
  else if (!next.supplierKeyword && !next.warehouseKeyword && rest.trim() && !/\d/.test(rest)) {
    next.supplierKeyword = rest.replace(/[，,；;。！？!?]+$/g, '').trim();
  }
  return next;
}

function manualPurchaseSignature(preview) {
  return JSON.stringify((preview?.drafts || []).map(d => [
    d.supplierId, d.warehouseId,
    d.lines.map(l => [l.productId, l.qty, l.unitPrice]),
  ]));
}

function normalizeWarehouseKeyword(kw) {
  return String(kw || '').trim().replace(/倉/g, '仓').replace(/庫/g, '库');
}

async function resolveWarehouse(client, actor, warehouseKeyword, selectedWarehouseId) {
  const raw = await client.get('/api/warehouses?page=1&pageSize=200');
  const all = Array.isArray(raw) ? raw : (raw?.list ?? []);
  const allowedIds = Array.isArray(actor?.warehouseIds) ? actor.warehouseIds.map(Number) : null;
  const visible = allowedIds ? all.filter(w => allowedIds.includes(Number(w.id))) : all;

  if (!visible.length) {
    throw Object.assign(new Error('当前账号没有可用的仓库范围，无法准备采购草稿。'), { code: 'NO_WAREHOUSE_SCOPE' });
  }
  if (selectedWarehouseId != null) {
    const found = visible.find(w => Number(w.id) === Number(selectedWarehouseId));
    if (!found) throw Object.assign(new Error('原选定仓库已不在当前授权范围内，请重新选择仓库。'), { code: 'WAREHOUSE_SCOPE_DENIED' });
    return found;
  }
  if (warehouseKeyword) {
    const kw = normalizeWarehouseKeyword(warehouseKeyword);
    const exact = visible.filter(w => normalizeWarehouseKeyword(w.name) === kw);
    if (exact.length === 1) return exact[0];
    const fuzzy = visible.filter(w => normalizeWarehouseKeyword(w.name).includes(kw));
    if (fuzzy.length === 1) return fuzzy[0];
    if (fuzzy.length > 1) {
      throw Object.assign(new Error(`仓库「${warehouseKeyword}」命中 ${fuzzy.length} 个候选，请选择入库仓库后继续`), {
        code: 'CHOICE_REQUIRED',
        candidates: fuzzy.map(w => ({ id: w.id, type: 'warehouse', title: w.name, subtitle: w.code || '' })),
        selection: { keyword: warehouseKeyword, type: 'warehouse', slot: 'warehouse' },
      });
    }
    throw Object.assign(new Error(`在你的授权范围内未找到仓库「${warehouseKeyword}」，不会改用其他仓库。`), { code: 'WAREHOUSE_NOT_FOUND' });
  }
  if (visible.length === 1) return visible[0];
  throw Object.assign(new Error('当前有多个可选入库仓库，请先选择采购入库仓库'), {
    code: 'CHOICE_REQUIRED',
    candidates: visible.map(w => ({ id: w.id, type: 'warehouse', title: w.name, subtitle: w.code || '' })),
    selection: { keyword: '', type: 'warehouse', slot: 'warehouse' },
  });
}

async function resolvePurchaseUnitPrice(client, supplierId, product, explicitPrice) {
  if (explicitPrice != null) {
    const p = Number(explicitPrice);
    if (!Number.isFinite(p) || p < 0) {
      throw Object.assign(new Error(`商品「${product.name}」的指定单价无效，请核对后重试`), { code: 'INVALID_PRICE' });
    }
    return { unitPrice: p, priceSource: { level: '指定单价', source: 'user_specified' } };
  }
  try {
    const { history } = await getTool('purchase.supplier_price_history').run(client, {
      supplierId, productId: product.id, limit: 1,
    });
    const latest = Array.isArray(history) ? history[0] : null;
    if (latest && Number.isFinite(Number(latest.unitPrice)) && Number(latest.unitPrice) > 0) {
      return {
        unitPrice: Number(latest.unitPrice),
        priceSource: {
          level: `历史采购价${latest.orderNo ? `(${latest.orderNo})` : ''}`,
          source: 'supplier_price_history',
          orderNo: latest.orderNo,
          orderDate: latest.orderDate,
        },
      };
    }
  } catch {
    // 历史价查询异常时回退商品成本价。
  }
  if (product?.costPrice != null && Number.isFinite(Number(product.costPrice)) && Number(product.costPrice) >= 0) {
    return {
      unitPrice: Number(product.costPrice),
      priceSource: { level: '商品成本价', source: 'product_cost' },
    };
  }
  throw Object.assign(new Error(`商品「${product.name}」没有历史采购价也没有维护成本价，我不编价，请指定单价或先维护成本价。`), { code: 'NO_PRICE' });
}

export async function buildManualPurchasePreview(client, actor, { supplier, warehouse, resolvedLines }) {
  const builtLines = [];
  for (const item of resolvedLines) {
    const qty = Number(item.qty);
    const qtyErr = validateQty(qty, { label: `商品「${item.product.name}」采购数量`, allowDecimal: false });
    if (qtyErr) throw Object.assign(new Error(qtyErr.message), { code: qtyErr.code });
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(new Error(`商品「${item.product.name}」采购数量 ${qty} 必须为正整数（采购单接口不支持小数数量），请修改为整数后再试。`), { code: 'QTY_INT' });
    }
    const { unitPrice, priceSource } = await resolvePurchaseUnitPrice(client, supplier.id, item.product, item.unitPrice);
    const unitPriceCents = toCents(unitPrice);
    const lineAmountCents = amountCents(unitPrice, qty);
    builtLines.push({
      productId: Number(item.product.id),
      productCode: item.product.code || item.product.productCode || '',
      productName: item.product.name,
      spec: item.product.spec || '',
      articleNumber: item.product.articleNumber || item.product.article_number || '',
      color: item.product.color || '',
      unit: item.product.unit || '个',
      qty,
      unitPrice,
      unitPriceCents,
      lineAmountCents,
      priceSource,
    });
  }

  const totalCents = builtLines.reduce((sum, l) => sum + l.lineAmountCents, 0);
  const draft = {
    supplierId: Number(supplier.id),
    supplierName: supplier.name,
    warehouseId: Number(warehouse.id),
    warehouseName: warehouse.name,
    lines: builtLines,
    totalCents,
    payload: {
      supplierId: Number(supplier.id),
      supplierName: supplier.name,
      warehouseId: Number(warehouse.id),
      warehouseName: warehouse.name,
      items: builtLines.map(l => ({
        productId: l.productId,
        productCode: l.productCode,
        productName: l.productName,
        unit: l.unit,
        ...(l.spec ? { spec: l.spec } : {}),
        ...(l.articleNumber ? { articleNumber: l.articleNumber } : {}),
        ...(l.color ? { color: l.color } : {}),
        quantity: l.qty,
        unitPrice: l.unitPrice,
      })),
    },
  };

  return {
    empty: false,
    manual: true,
    exportable: true,
    title: '采购草稿',
    confirmLabel: '确认保存采购草稿',
    supplier: { id: draft.supplierId, name: draft.supplierName },
    warehouseId: draft.warehouseId,
    warehouseName: draft.warehouseName,
    drafts: [draft],
    lines: builtLines,
    totalCents,
    grandTotalCents: totalCents,
  };
}

export async function runManualPurchaseDraft(store, client, actor, text, preset, { resolveEntity }) {
  const existingTask = preset?.task;
  const task = existingTask || store.create({ graph: MANUAL_PURCHASE_GRAPH, userText: text, actor });
  if (task.state === 'CREATED') task.transition('DISAMBIGUATING');

  const missingPerm = MANUAL_PURCHASE_PERMISSIONS.find(code => !hasPerm(actor, code));
  if (missingPerm) {
    const err = new PermissionDeniedError(missingPerm, MANUAL_PURCHASE_GRAPH);
    task.error = err.message;
    task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: denialReply(actor, err) };
  }

  const parsed = preset?.lines || preset?.supplierKeyword ? preset : parseManualPurchaseRequest(text);
  const supplierKeyword = parsed?.supplierKeyword ?? task.intent?.supplierKeyword;
  let warehouseKeyword = parsed?.warehouseKeyword ?? task.intent?.warehouseKeyword;
  let lines = (parsed?.lines?.length ? parsed.lines : task.intent?.lines) || [];

  task.intent = { graph: MANUAL_PURCHASE_GRAPH, intake: !supplierKeyword || !lines.length, supplierKeyword, warehouseKeyword, lines };

  if (!supplierKeyword || !lines.length) {
    const missing = [];
    if (!supplierKeyword) missing.push('供应商名称');
    if (!lines.length) missing.push('商品名称与正整数数量');
    store.save(task);
    return {
      task,
      reply: `准备采购草稿还需要补充：${missing.join('、')}。例如「给大一多供应商采购缓冲铰链 50 个，入一仓」。`,
    };
  }

  const habits = await loadActorHabits(client, actor, preset);
  const appliedHabitNotes = [];
  if (!warehouseKeyword && !task.selections?.warehouse && habits.defaultWarehouse?.warehouseName) {
    warehouseKeyword = habits.defaultWarehouse.warehouseName;
    appliedHabitNotes.push(`默认仓库「${warehouseKeyword}」`);
  }
  lines = lines.map(line => ({
    ...line,
    productKeyword: resolveAliasKeyword(line.productKeyword, habits.productAliases, appliedHabitNotes, '商品简称'),
  }));
  task.intent = { graph: MANUAL_PURCHASE_GRAPH, intake: false, supplierKeyword, warehouseKeyword, lines };
  const habitNote = formatAppliedHabitsNote(appliedHabitNotes);

  try {
    const supplierHit = await resolveEntity(client, task, actor, supplierKeyword, 'supplier', 'supplier');
    const warehouse = await resolveWarehouse(client, actor, warehouseKeyword, task.selections?.warehouse);
    const resolvedLines = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const productHit = await resolveEntity(client, task, actor, line.productKeyword, 'product', `line_${i}`);
      const detail = await client.get(`/api/products/${productHit.id}`);
      resolvedLines.push({
        product: {
          id: Number(detail?.id ?? productHit.id),
          code: detail?.code || detail?.productCode || productHit.subtitle || '',
          name: detail?.name || productHit.title,
          unit: detail?.unit || '个',
          spec: detail?.spec || '',
          articleNumber: detail?.articleNumber || detail?.article_number || '',
          color: detail?.color || '',
          costPrice: detail?.costPrice ?? detail?.cost_price ?? null,
        },
        qty: line.qty,
        unitPrice: line.unitPrice,
      });
    }

    if (task.state !== 'DRY_RUNNING') task.transition('DRY_RUNNING');
    const preview = await buildManualPurchasePreview(client, actor, {
      supplier: { id: Number(supplierHit.id), name: supplierHit.title },
      warehouse,
      resolvedLines,
    });
    const habitAlerts = await attachOrderHabitAlerts(client, actor, {
      orderType: 'purchase',
      partyId: preview.supplier.id,
      warehouseId: preview.warehouseId,
      items: preview.lines.map(l => ({
        productId: l.productId,
        productName: l.productName,
        quantity: l.qty,
        unitPrice: l.unitPrice,
      })),
    });
    if (habitAlerts.length) preview.habitAlerts = habitAlerts;
    task.accessWarehouseIds = [Number(warehouse.id)];
    task.candidates = null;
    task.selection = null;
    task.setPreview(preview);
    task.transition('AWAITING_CONFIRM');
    store.save(task);

    const summaryLines = preview.lines.map(l =>
      `${l.productName} ×${l.qty}${l.unit}（${l.priceSource?.level || '单价'} ¥${l.unitPrice}，小计 ¥${(l.lineAmountCents / 100).toFixed(2)}）`,
    ).join('；');
    return {
      task,
      preview: task.preview,
      reply: `采购草稿已试算完成（第 ${task.revision} 版，待确认）${habitNote}：供应商「${preview.supplier.name}」，入库「${preview.warehouseName}」，${summaryLines}，合计 ¥${(preview.totalCents / 100).toFixed(2)}。可先导出 Excel/PDF 核对，确认无误后点击「确认保存采购草稿」写入系统。${formatHabitAlertsSuffix(habitAlerts)}`,
    };
  } catch (e) {
    if (e.code === 'CHOICE_REQUIRED') {
      task.candidates = e.candidates;
      task.selection = e.selection;
      store.save(task);
      return { task, candidates: e.candidates, reply: e.message };
    }
    task.error = e.message;
    if (['DISAMBIGUATING', 'DRY_RUNNING'].includes(task.state)) task.transition('FAILED_FINAL');
    store.save(task);
    return { task, reply: e.message };
  }
}

function verifyCreatedManualPurchase(draft, id, detail) {
  const orderId = Number(id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || orderId !== Number(detail?.id)
    || Number(draft.supplierId) !== Number(detail.supplierId) || Number(draft.warehouseId) !== Number(detail.warehouseId)
    || typeof detail.orderNo !== 'string' || !detail.orderNo.trim()) return null;
  try {
    if (toCents(detail.totalAmount) !== draft.totalCents) return null;
  } catch {
    return null;
  }
  return { supplierName: draft.supplierName, orderId, orderNo: detail.orderNo, totalCents: draft.totalCents };
}

export async function recoverManualPurchaseDraft(store, client, task) {
  const draft = task.preview?.drafts?.[0];
  if (!draft) return { task, reply: '无法读取原采购草稿预览，请到采购订单页核对。' };
  try {
    const receipt = await client.requestStatus(task.requestKey, 'purchase.create');
    if (receipt?.resourceType === 'purchase_order' && Number.isSafeInteger(receipt.resourceId) && receipt.resourceId > 0) {
      const detail = await client.get(`/api/purchase/${receipt.resourceId}`);
      const order = verifyCreatedManualPurchase(draft, receipt.resourceId, detail);
      if (order) {
        task.result = { orders: [order], orderId: order.orderId, orderNo: order.orderNo, recoveredViaReceipt: true };
        if (task.state !== 'DONE') {
          if (task.state !== 'VERIFYING') task.transition('VERIFYING');
          task.transition('DONE');
        }
        store.save(task);
        return { task, result: task.result, reply: `已按原请求回执核实采购草稿 ${order.orderNo}（${order.supplierName}，¥${(order.totalCents / 100).toFixed(2)}），未重复创建。` };
      }
    }
  } catch {
    // 回执暂不可读时保留任务与请求键。
  }
  return { task, reply: '原采购草稿提交结果暂未核实，已保留原任务与请求键，请稍后重试核对或到采购订单页确认，不会重复提交。' };
}

export async function verifyManualPurchaseFreshness(client, actor, task) {
  const draft = task.preview?.drafts?.[0];
  if (!draft?.payload) throw new Error('缺少有效的采购草稿预览，请重新发起试算。');
  if (Array.isArray(actor?.warehouseIds) && !actor.warehouseIds.map(Number).includes(Number(draft.warehouseId))) {
    throw Object.assign(new Error('当前仓库授权已变化，无法向该仓库创建采购草稿。'), { status: 403 });
  }
  const resolvedLines = [];
  for (const line of draft.lines) {
    const detail = await client.get(`/api/products/${line.productId}`);
    resolvedLines.push({
      product: {
        id: Number(detail?.id ?? line.productId),
        code: detail?.code || detail?.productCode || line.productCode,
        name: detail?.name || line.productName,
        unit: detail?.unit || line.unit,
        spec: detail?.spec || line.spec || '',
        articleNumber: detail?.articleNumber || detail?.article_number || line.articleNumber || '',
        color: detail?.color || line.color || '',
        costPrice: detail?.costPrice ?? detail?.cost_price ?? null,
      },
      qty: line.qty,
      unitPrice: line.priceSource?.source === 'user_specified' ? line.unitPrice : undefined,
    });
  }
  const fresh = await buildManualPurchasePreview(client, actor, {
    supplier: { id: draft.supplierId, name: draft.supplierName },
    warehouse: { id: draft.warehouseId, name: draft.warehouseName },
    resolvedLines,
  });
  return { unchanged: manualPurchaseSignature(fresh) === manualPurchaseSignature(task.preview), fresh };
}

export async function confirmManualPurchaseDraft(store, client, task, actor) {
  for (const code of MANUAL_PURCHASE_PERMISSIONS) {
    if (!hasPerm(actor, code)) {
      return { task, reply: denialReply(actor, new PermissionDeniedError(code, task.graph)) + '（未执行）' };
    }
  }
  const draft = task.preview?.drafts?.[0];
  if (!draft?.payload) return { task, reply: '缺少有效的采购草稿预览，请重新发起试算。' };

  // 确认前重新核验商品状态、仓库范围与数量/价格新鲜度
  try {
    const { unchanged } = await verifyManualPurchaseFreshness(client, actor, task);
    if (!unchanged) {
      task.transition('EXPIRED');
      store.save(task);
      return { task, reply: '确认时发现商品价格或信息已变化，已拦截执行，请重新试算新版草稿后再确认保存。' };
    }
  } catch (e) {
    return { task, preview: task.preview, reply: `未能复核采购预览，本次未提交采购单。${e.message}` };
  }

  task.transition('CONFIRMED');
  task.transition('EXECUTING');
  store.save(task);
  try {
    const { created, verified } = await getTool('purchase.create_draft').run(client, {
      payload: draft.payload,
      requestKey: task.requestKey,
    }, actor);
    const order = verifyCreatedManualPurchase(draft, created?.id, verified);
    if (!order) {
      task.transition('ESCALATED');
      store.save(task);
      return { task, reply: `供应商「${draft.supplierName}」的采购单未能完成金额与抬头回查，请到采购订单页核实。` };
    }
    task.recordStep('create', 'purchase.create_draft', order);
    task.result = { orders: [order], orderId: order.orderId, orderNo: order.orderNo };
    task.transition('VERIFYING');
    task.transition('DONE');
    store.save(task);
    return {
      task,
      result: task.result,
      reply: `已保存采购草稿 ${order.orderNo}（${order.supplierName} · ${draft.warehouseName}，¥${(order.totalCents / 100).toFixed(2)}），回查金额对平。草稿仍需在采购页提交/审批后生效。`,
    };
  } catch (e) {
    if (e instanceof FlowError && e.kind === 'unknown') {
      task.transition('RESULT_UNKNOWN');
      store.save(task);
      return recoverManualPurchaseDraft(store, client, task);
    }
    task.error = e.message;
    task.transition('FAILED_FINAL');
    store.save(task);
  return {
    task,
    reply: `保存采购草稿被系统拒绝：${e.message}（原样转述）。`,
  };
  }
}

/**
 * 在待确认的手工采购草稿上支持对话修改数量、单价或入库仓库，重新试算并推进版本。
 */
export async function reviseManualPurchasePreview(store, client, actor, task, text) {
  if (task.state !== 'AWAITING_CONFIRM' || task.previewExpired()) return null;
  const t = String(text || '').trim();
  const qtyMatch = /(?:把|将)?(?:第\s*([\d一二两三四五六七八九十]+)\s*行)?(?:数量|采购数量|刚才数量)?\s*(?:改成|改为|调整为|换成|改)\s*([+-]?\d+(?:\.\d+)?|[零一二两俩三仨四五六七八九十百千]+)\s*(?:个|件|套|支|箱|盒|只|把|付|副|米|根|条|张|卷|包|袋|组)?[。！!]?$/.exec(t);
  const priceMatch = /(?:把|将)?(?:第\s*([\d一二两三四五六七八九十]+)\s*行)?(?:单价|采购价|价格)\s*(?:改成|改为|调整为|换成|改)\s*(\d+(?:\.\d{1,4})?)\s*元?[。！!]?$/.exec(t);
  const whMatch = /(?:把|将)?(?:入库)?(?:仓库|入库仓)?\s*(?:改成|改为|换到|改到|发到|入库到)\s*([^，,；;。！？!?\s]{1,24}?[仓倉](?:库|庫)?)[。！!]?$/.exec(t);
  if (!qtyMatch && !priceMatch && !whMatch) return null;

  if (!hasPerm(actor, 'purchase.order.create')) {
    throw Object.assign(new Error('当前没有采购单新建权限，未修改采购草稿预览'), { status: 403 });
  }
  const draft = task.preview?.drafts?.[0];
  if (!draft?.lines?.length) return null;

  let targetWarehouse = { id: draft.warehouseId, name: draft.warehouseName };
  if (whMatch) {
    try {
      targetWarehouse = await resolveWarehouse(client, actor, whMatch[1].trim(), undefined);
    } catch (e) {
      return { task, preview: task.preview, reply: `入库仓库未修改：${e.message}` };
    }
  }

  let lineIndex = 0;
  const rawRow = qtyMatch?.[1] || priceMatch?.[1];
  if (rawRow) {
    const parsedIdx = parseCnOrArabicNumber(rawRow) - 1;
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= draft.lines.length) {
      return { task, preview: task.preview, reply: `当前草稿共 ${draft.lines.length} 行商品，请指明正确的行号。原草稿未修改。` };
    }
    lineIndex = parsedIdx;
  } else if ((qtyMatch || priceMatch) && draft.lines.length > 1) {
    return { task, preview: task.preview, reply: '当前采购草稿有多行商品，请明确说明「第几行数量/单价改成多少」，原草稿未修改。' };
  }

  const nextQty = qtyMatch ? parseCnOrArabicNumber(qtyMatch[2]) : undefined;
  const nextPrice = priceMatch ? Number(priceMatch[2]) : undefined;

  const resolvedLines = [];
  for (let i = 0; i < draft.lines.length; i++) {
    const line = draft.lines[i];
    const detail = await client.get(`/api/products/${line.productId}`).catch(() => null);
    resolvedLines.push({
      product: {
        id: Number(detail?.id ?? line.productId),
        code: detail?.code || detail?.productCode || line.productCode,
        name: detail?.name || line.productName,
        unit: detail?.unit || line.unit,
        spec: detail?.spec || line.spec || '',
        articleNumber: detail?.articleNumber || detail?.article_number || line.articleNumber || '',
        color: detail?.color || line.color || '',
        costPrice: detail?.costPrice ?? detail?.cost_price ?? null,
      },
      qty: i === lineIndex && nextQty != null ? nextQty : line.qty,
      unitPrice: i === lineIndex && nextPrice != null
        ? nextPrice
        : (line.priceSource?.source === 'user_specified' ? line.unitPrice : undefined),
    });
  }

  let fresh;
  try {
    fresh = await buildManualPurchasePreview(client, actor, {
      supplier: { id: draft.supplierId, name: draft.supplierName },
      warehouse: targetWarehouse,
      resolvedLines,
    });
  } catch (e) {
    return { task, preview: task.preview, reply: `采购草稿未修改：${e.message}` };
  }

  const habitAlerts = await attachOrderHabitAlerts(client, actor, {
    orderType: 'purchase',
    partyId: fresh.supplier.id,
    warehouseId: fresh.warehouseId,
    items: fresh.lines.map(l => ({
      productId: l.productId,
      productName: l.productName,
      quantity: l.qty,
      unitPrice: l.unitPrice,
    })),
  });
  if (habitAlerts.length) fresh.habitAlerts = habitAlerts;
  task.accessWarehouseIds = [Number(targetWarehouse.id)];
  task.setPreview(fresh);
  task.intent = {
    ...(task.intent || { graph: MANUAL_PURCHASE_GRAPH }),
    warehouseKeyword: targetWarehouse.name,
    lines: fresh.lines.map(l => ({
      productKeyword: l.productName,
      qty: l.qty,
      ...(l.priceSource?.source === 'user_specified' ? { unitPrice: l.unitPrice } : {}),
    })),
  };
  task.error = null;
  store.save(task);

  const edited = fresh.lines[lineIndex];
  const changeDesc = whMatch
    ? `入库仓库已改为「${fresh.warehouseName}」`
    : priceMatch
      ? `第 ${lineIndex + 1} 行「${edited.productName}」单价已改为 ¥${edited.unitPrice}`
      : `第 ${lineIndex + 1} 行「${edited.productName}」数量已改为 ${edited.qty}${edited.unit}`;
  return {
    task,
    preview: task.preview,
    reply: `${changeDesc}，已重新试算（第 ${task.revision} 版预览），合计 ¥${(fresh.totalCents / 100).toFixed(2)}。请核对后点击「确认保存采购草稿」，尚未写入系统。${formatHabitAlertsSuffix(habitAlerts)}`,
  };
}
