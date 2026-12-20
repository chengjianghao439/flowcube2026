import { validateQty, amountCents, formatYuan, computePreflightHash } from '../guards.js';
import { qs } from './core-read.js';
import { collectWarehouseIds, assertCleanResult, documentVerification, loadOrderProduct } from './domain-write-shared.js';

export function createPurchaseWriteTools() {
  return [
    {
      name: 'purchase.create_draft',
      label: '新建采购订单草稿',
      domain: 'purchase',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'purchase.order.create',
      idempotencyAction: 'purchase.create',
      keywords: ['采购单', '采购草稿', '补货下单', '进货'],
      description: '准备新建采购订单草稿（仅保存草稿，不自动确认或审批）。按商品基本单位和数量精度填写，未指定单价时自动参考供应商最近成交价或商品采购价。',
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
      async preflight(client, args, actor) {
        if (!Array.isArray(args?.items) || !args.items.length || args.items.length > 30) {
          throw Object.assign(new Error('采购草稿必须包含 1 至 30 行明细'), { status: 400 });
        }
        const supplier = await client.get(`/api/suppliers/${Number(args.supplierId)}`);
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whName = warehouses.find(w => Number(w.id) === Number(args.warehouseId))?.name || `仓库#${args.warehouseId}`;

        const resolvedLines = [];
        const priceAlerts = [];
        let totalCents = 0;
        for (const item of args.items) {
          const prod = await loadOrderProduct(client, item.productId);
          assertCleanResult(validateQty(item.qty, { allowDecimal: prod.allowDecimalQty, label: `${prod.name || item.productId} 采购数量` }));
          const prodUnit = String(prod?.unit || '个').trim();
          let unitPrice = item.unitPrice;
          let priceSource = '指定采购价';
          if (unitPrice == null) {
            const hist = await client.get(`/api/purchase/supplier-price-history?${qs({ supplierId: args.supplierId, productId: item.productId, limit: 1 })}`).catch(() => []);
            const first = Array.isArray(hist) ? hist[0] : hist?.list?.[0];
            if (first?.unitPrice != null && Number.isFinite(Number(first.unitPrice))) {
              const histUnit = String(first.unit || '').trim();
              if (!histUnit || histUnit === prodUnit) {
                unitPrice = Number(first.unitPrice);
                priceSource = '该供应商最近成交价';
              } else {
                // 历史成交价单位与下单基本单位不同（如 100元/箱 vs 个），有换算系数则折算，否则绝不直接套用
                const unitList = Array.isArray(prod?.units) ? prod.units : [];
                const matchedUnit = unitList.find(u => String(u?.unitName ?? u?.unit_name ?? u?.unit ?? '').trim() === histUnit);
                const rate = Number(matchedUnit?.conversionRate ?? matchedUnit?.conversion_rate ?? 0);
                if (Number.isFinite(rate) && rate > 0) {
                  unitPrice = Math.round((Number(first.unitPrice) / rate) * 10000) / 10000;
                  priceSource = `该供应商最近成交价（${histUnit}折算为${prodUnit}）`;
                } else {
                  unitPrice = Number(prod?.purchasePrice ?? prod?.costPrice ?? prod?.purchase_price ?? 0);
                  priceSource = '商品默认进价';
                  priceAlerts.push({
                    severity: 'warning',
                    title: '历史采购价单位不一致，未直接套用',
                    detail: `${prod?.name || `商品#${item.productId}`} 最近成交价为 ¥${first.unitPrice}/${histUnit}，与当前下单单位「${prodUnit}」不同且无换算关系，已回退默认进价，请核对单价。`,
                  });
                }
              }
            } else {
              unitPrice = Number(prod?.purchasePrice ?? prod?.costPrice ?? prod?.purchase_price ?? 0);
              priceSource = '商品默认进价';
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
          items: resolvedLines.map(l => ({ productId: l.productId, qty: l.qty, unitPrice: l.unitPrice })),
        }).catch(() => ({ alerts: [] }));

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
              ...(habitRes?.alerts || []).map(a => ({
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
