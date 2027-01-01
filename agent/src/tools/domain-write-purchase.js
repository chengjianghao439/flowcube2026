import { validateQty, amountCents, formatYuan, computePreflightHash } from '../guards.js';
import { qs } from './core-read.js';
import { collectWarehouseIds, assertCleanResult, documentVerification, loadOrderProduct, orderReader, inspectionAlerts, unavailableInspection } from './domain-write-shared.js';

// 复核历史包装时用原换算。草稿按基本单位计价，不能把旧箱价除以今天的装箱量。
function verifiedBasicPrice(history, unit) {
  if (history?.conversionVerified !== true || typeof unit !== 'string' || !unit || unit !== unit.trim() || history.baseUnit !== unit) return null;
  const { unit: entry, conversionRate: rate, baseUnitPrice: base } = history;
  if (typeof entry !== 'string' || !entry || entry !== entry.trim()
    || !Number.isSafeInteger(rate) || !Number.isSafeInteger(rate * 100) || (entry === unit ? rate !== 1 : rate <= 1)
    || !Number.isFinite(base) || base <= 0 || Number(base.toFixed(8)) !== base) return null;
  // amountCents 按十进制相乘再半入，乘 100 后得到四位报价，避免先将基本价舍入到分。
  try {
    if (amountCents(base, 100 * rate) / 10000 !== history.unitPrice) return null;
    const price = amountCents(base, 100) / 10000;
    return price > 0 ? price : null;
  } catch {
    return null;
  }
}

function packagingAlert(prod, quote) {
  if (quote.unit === quote.baseUnit) return null;
  const matches = (Array.isArray(prod.units) ? prod.units : [])
    .filter(u => u && (u.unitName ?? u.unit_name ?? u.unit) === quote.unit);
  const rate = matches.length === 1 && !matches[0].isBase
    ? Number(matches[0].conversionRate ?? matches[0].conversion_rate) : null;
  if (rate === quote.conversionRate) return null;
  const now = Number.isSafeInteger(rate) && rate > 1 ? '现为 ' + rate + ' ' + quote.baseUnit : '当前包装换算无法核实';
  return {
    severity: 'warning',
    title: '请核对采购包装换算',
    detail: `${prod.name || `商品#${prod.id}`} 原来每${quote.unit}有 ${quote.conversionRate} ${quote.baseUnit}，${now}。本次按历史基本价建议，请核对单价。`,
  };
}

export function createPurchaseWriteTools() {
  return [
    {
      name: 'purchase.create_draft',
      effect: { verb: '新建', object: '采购订单草稿' },
      label: '新建采购订单草稿',
      domain: 'purchase',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'purchase.order.create',
      idempotencyAction: 'purchase.create',
      keywords: ['采购单', '采购草稿', '补货下单', '进货'],
      description: '准备新建采购订单草稿（仅保存草稿，不自动确认或审批）。按商品基本单位和数量精度填写，仅在员工明确指定单价时填写 unitPrice。否则按可核实的供应商历史基本价建议，无法核实时参考商品默认进价。',
      parameters: {
        type: 'object',
        properties: {
          supplierId: { type: 'integer' },
          warehouseId: { type: 'integer', description: '目标入库仓库 ID' },
          expectedDate: { type: 'string', description: '可选预计到货日期 YYYY-MM-DD' },
          remark: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'integer' },
                qty: { type: 'number', description: '正数，仅允许小数的商品可填至多两位小数' },
                unitPrice: { type: 'number', description: '可选采购单价' },
                remark: { type: 'string' },
              },
              required: ['productId', 'qty'],
            },
          },
        },
        required: ['supplierId', 'warehouseId', 'items'],
      },
      async preflight(client, args, actor, { verifyQuantity } = {}) {
        if (!Array.isArray(args?.items) || !args.items.length || args.items.length > 30) {
          throw Object.assign(new Error('采购草稿必须包含 1 至 30 行明细'), { status: 400 });
        }
        const supplier = await client.get(`/api/suppliers/${Number(args.supplierId)}`);
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whName = warehouses.find(w => Number(w.id) === Number(args.warehouseId))?.name || `仓库#${args.warehouseId}`;

        const reader = orderReader(client);
        const resolvedLines = [];
        const priceAlerts = [];
        let totalCents = 0;
        for (const item of args.items) {
          const prod = await loadOrderProduct(reader, item.productId);
          assertCleanResult(validateQty(item.qty, { allowDecimal: prod.allowDecimalQty, label: `${prod.name || item.productId} 采购数量` }));
          verifyQuantity?.(prod, item.qty);
          const prodUnit = prod.detailUnit;
          let unitPrice = item.unitPrice;
          let priceSource = '指定采购价';
          if (unitPrice == null) {
            const hist = await reader.get(`/api/purchase/supplier-price-history?${qs({
              supplierId: args.supplierId, productId: item.productId, limit: 1, quoteEvidence: 1,
            })}`).catch(() => null);
            const records = Array.isArray(hist) ? hist : hist?.list;
            const first = Array.isArray(records) ? records[0] : null;
            const price = verifiedBasicPrice(first, prodUnit);
            if (price != null) {
              unitPrice = price;
              priceSource = '供应商历史基本价';
              const alert = packagingAlert(prod, first);
              if (alert) priceAlerts.push(alert);
            } else {
              unitPrice = Number(prod?.purchasePrice ?? prod?.costPrice ?? prod?.purchase_price ?? 0);
              priceSource = '商品默认进价';
              if (!Array.isArray(records) || records.length) {
                const previousUnit = first?.baseUnit || first?.unit;
                const mismatch = previousUnit && previousUnit !== prodUnit;
                priceAlerts.push({
                  severity: 'warning',
                  title: mismatch ? '历史采购价单位不一致' : '历史采购价无法核实',
                  detail: `${prod.name || `商品#${item.productId}`} 已回退到商品默认进价，请核对单价。`,
                });
              }
            }
          }
          const c = amountCents(unitPrice, item.qty);
          totalCents += c;
          resolvedLines.push({
            productId: Number(item.productId),
            productCode: prod?.code || '',
            productName: prod?.name || `商品#${item.productId}`,
            spec: prod?.spec || '',
            unit: prod?.unit || '',
            qty: Number(item.qty),
            unitPrice: Number(unitPrice),
            lineAmountCents: c,
            lineAmountYuan: formatYuan(c),
            priceSource,
            remark: item.remark || '',
          });
        }

        const habitRes = await client.post('/api/assistant/order-check', {
          orderType: 'purchase',
          partyId: Number(args.supplierId),
          warehouseId: Number(args.warehouseId),
          items: resolvedLines.map(l => ({
            productId: l.productId, qty: l.qty, unitPrice: l.unitPrice,
            kind: 'ordinary', unit: l.unit, entryUnit: l.unit, conversionRate: 1,
          })),
        }).catch(unavailableInspection);

        const payload = {
          supplierId: Number(args.supplierId),
          supplierName: supplier?.name || `供应商#${args.supplierId}`,
          warehouseId: Number(args.warehouseId),
          warehouseName: whName,
          ...(args.expectedDate ? { expectedDate: args.expectedDate } : {}),
          ...(args.remark ? { remark: args.remark } : {}),
          items: resolvedLines.map(l => ({
            productId: l.productId,
            productCode: l.productCode || `P${l.productId}`,
            productName: l.productName,
            unit: l.unit || '个',
            ...(l.spec ? { spec: l.spec } : {}),
            quantity: l.qty,
            unitPrice: l.unitPrice,
            ...(l.remark ? { remark: l.remark } : {}),
          })),
        };

        return {
          payload,
          preview: {
            title: `新建采购订单草稿 · ${supplier?.name || `供应商#${args.supplierId}`}`,
            actionLabel: '确认创建采购草稿',
            summaryFields: [
              { label: '供应商', value: supplier?.name || `#${args.supplierId}` },
              { label: '入库仓库', value: whName },
              ...(payload.expectedDate ? [{ label: '预计到货日期', value: payload.expectedDate }] : []),
              ...(payload.remark ? [{ label: '备注', value: payload.remark }] : []),
              { label: '商品行数', value: `${resolvedLines.length} 行` },
              { label: '预计采购总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
            ],
            table: {
              columns: [
                { key: 'productName', label: '商品' },
                { key: 'productCode', label: '商品编码' },
                { key: 'spec', label: '规格' },
                { key: 'qty', label: '采购量', align: 'right' },
                { key: 'unit', label: '单位' },
                { key: 'unitPrice', label: '单价(元)', align: 'right' },
                { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
                { key: 'priceSource', label: '价格来源' },
                ...(resolvedLines.some(l => l.remark) ? [{ key: 'remark', label: '明细备注' }] : []),
              ],
              rows: resolvedLines.map((line, index) => ({ ...line, productCode: payload.items[index].productCode })),
            },
            alerts: [
              ...priceAlerts,
              ...inspectionAlerts(habitRes).map(a => ({
                severity: a.severity === 'warning' ? 'warning' : 'info',
                title: a.title || a.code || '采购习惯提醒',
                detail: a.message || a.detail || '',
              })),
            ],
            totalCents,
            exportable: true,
          },
          exportModel: {
            orderType: 'purchase',
            templateType: 2,
            operatorName: actor?.realName || actor?.username || '',
            grandTotalCents: totalCents,
            sections: [{
              title: '采购订单',
              expectedDate: payload.expectedDate || '',
              remark: payload.remark || '',
              counterpartyLabel: '供应商',
              counterpartyName: supplier?.name || '',
              warehouseName: whName,
              lines: resolvedLines.map(l => ({
                productCode: l.productCode,
                productName: l.productName,
                articleNumber: '',
                spec: l.spec,
                color: '',
                unit: l.unit,
                qty: l.qty,
                unitPrice: l.unitPrice,
                lineAmountCents: l.lineAmountCents,
                priceSourceLabel: l.priceSource,
                remark: l.remark,
              })),
              totalCents,
            }],
          },
          warehouseIdsSnapshot: collectWarehouseIds(args.warehouseId),
          preflightHash: computePreflightHash({ payload, totalCents, previewVersion: 2 }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/purchase/', preflightData.payload, { requestKey });
      },
      ...documentVerification({ endpoint: '/api/purchase', route: id => '/purchase/' + id }),
    },
  ];
}
