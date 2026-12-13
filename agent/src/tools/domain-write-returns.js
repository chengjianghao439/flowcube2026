import { validateQty, amountCents, formatYuan, computePreflightHash } from '../guards.js';
import { qs } from './core-read.js';
import { collectWarehouseIds, assertCleanResult } from './domain-write-shared.js';

export function createReturnsWriteTools() {
  return [
    {
      name: 'returns.sale_create_draft',
      label: '新建销售退货单草稿',
      domain: 'returns',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'return.order.create',
      idempotencyAction: 'saleReturn.create',
      keywords: ['销售退货', '退货草稿', '客户退货'],
      description: '基于已出库销售单准备销售退货单草稿（自动按原发货仓核验可退量与商品档案）。',
      parameters: {
        type: 'object',
        properties: {
          saleOrderId: { type: 'integer' },
          saleOrderNo: { type: 'string', description: '可选原销售单号（省略时自动按 saleOrderId 查询）' },
          warehouseId: { type: 'integer', description: '退货入库仓库 ID' },
          remark: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sourceItemId: { type: 'integer', description: '可选原销售明细行 ID' },
                dispatchComponentId: { type: 'integer', description: '成套单退货时指定原出库批次组件 ID（跨多批次/多套组时必填）' },
                commercialComponentId: { type: 'integer', description: '可选成套单商业组件 ID（与 dispatchComponentId 配套校验）' },
                productId: { type: 'integer' },
                quantity: { type: 'number' },
                unitPrice: { type: 'number' },
              },
              required: ['productId', 'quantity'],
            },
          },
        },
        required: ['saleOrderId', 'warehouseId', 'items'],
      },
      async preflight(client, args) {
        if (!Array.isArray(args?.items) || !args.items.length) {
          throw Object.assign(new Error('销售退货单至少需要一条明细'), { status: 400, code: 'INVALID_ITEMS' });
        }
        let orderNo = String(args.saleOrderNo || '').trim();
        if (!orderNo) {
          const saleOrder = await client.get(`/api/sale/${Number(args.saleOrderId)}`);
          orderNo = String(saleOrder?.orderNo || '').trim();
        }
        if (!orderNo) {
          throw Object.assign(new Error(`无法解析原销售单 #${args.saleOrderId} 的单号`), { status: 400, code: 'SALE_ORDER_NO_REQUIRED' });
        }
        const src = await client.get(`/api/returns/sale/source-order?${qs({ orderNo })}`);
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whMap = new Map(warehouses.map(w => [Number(w.id), w.name]));
        if (src?.warehouseId != null && src?.warehouseName && !whMap.has(Number(src.warehouseId))) {
          whMap.set(Number(src.warehouseId), src.warehouseName);
        }
        if (Array.isArray(src?.candidateWarehouses)) {
          for (const cw of src.candidateWarehouses) {
            if (cw?.warehouseId != null && cw?.warehouseName && !whMap.has(Number(cw.warehouseId))) {
              whMap.set(Number(cw.warehouseId), cw.warehouseName);
            }
          }
        }
        const whName = whMap.get(Number(args.warehouseId)) || `仓库#${args.warehouseId}`;
        const srcItems = Array.isArray(src?.items) ? src.items : [];
        const isOrdinaryNet = src?.moneyModel === 'ordinary-net-v1' || src?.netAmountStatus === 'save_to_determine';
        const isKit = src?.commercialModel === 'kit-v1';
        const expectedRevision = isKit ? Number(src?.commercialRevision ?? 0) : null;
        if (isKit && (!Number.isSafeInteger(expectedRevision) || expectedRevision <= 0)) {
          throw Object.assign(
            new Error(`成套销售单 ${orderNo} 缺少有效商业版本号，请刷新来源单后重试`),
            { status: 400, code: 'SALE_COMMERCIAL_VERSION_REQUIRED' },
          );
        }
        const resolveLineWhLabel = l => (
          l.warehouseName
          || (l.warehouseId != null ? (whMap.get(Number(l.warehouseId)) || `仓库#${l.warehouseId}`) : '默认仓')
        );
        let totalCents = 0;
        const rows = [];
        const usedSourceKeys = new Set();
        const kitSkuBatchMap = new Map();
        for (const i of args.items) {
          let srcLine = null;
          if (isKit) {
            if (i.dispatchComponentId != null) {
              srcLine = srcItems.find(l => Number(l.dispatchComponentId) === Number(i.dispatchComponentId)) || null;
              if (!srcLine) {
                throw Object.assign(
                  new Error(`原成套销售单 ${orderNo} 中未找到指定的原出库批次组件 #${i.dispatchComponentId}`),
                  { status: 400, code: 'SALE_RETURN_SOURCE_INVALID' },
                );
              }
              if (
                (i.commercialComponentId != null && Number(srcLine.commercialComponentId) !== Number(i.commercialComponentId))
                || (i.sourceItemId != null && Number(srcLine.sourceItemId ?? srcLine.id) !== Number(i.sourceItemId))
                || (i.productId != null && Number(srcLine.productId) !== Number(i.productId))
              ) {
                throw Object.assign(
                  new Error(`退货组件与原出库批次 #${i.dispatchComponentId} 的商品或商业组件身份不一致，请核对来源后再提交`),
                  { status: 400, code: 'SALE_RETURN_SOURCE_INVALID' },
                );
              }
            } else {
              const matchedAll = srcItems.filter(l => (
                Number(l.productId) === Number(i.productId)
                && (i.sourceItemId == null || Number(l.sourceItemId ?? l.id) === Number(i.sourceItemId))
                && (i.commercialComponentId == null || Number(l.commercialComponentId) === Number(i.commercialComponentId))
              ));
              const candidates = matchedAll.filter(l => l.remainingQty == null || Number(l.remainingQty) > 0);
              if (candidates.length > 1) {
                const options = candidates.map(l => {
                  const whText = resolveLineWhLabel(l);
                  const kitTag = l.kitName ? `套组「${l.kitName}」` : '普通行';
                  const taskTag = l.taskNo ? `出库单 ${l.taskNo}` : '';
                  return `批次组件#${l.dispatchComponentId}（${[whText, kitTag, taskTag].filter(Boolean).join(' / ')}，可退 ${l.remainingQty ?? l.shippedQty ?? '?'}）`;
                });
                throw Object.assign(
                  new Error(`原成套销售单 ${orderNo} 中商品 #${i.productId} 存在 ${candidates.length} 个可退原出库批次，请明确指定 dispatchComponentId：${options.join('；')}`),
                  {
                    status: 409,
                    code: 'SALE_RETURN_AMBIGUOUS_SOURCE_ITEM',
                    data: {
                      candidates: candidates.map(l => ({
                        dispatchComponentId: Number(l.dispatchComponentId),
                        commercialComponentId: Number(l.commercialComponentId),
                        sourceItemId: Number(l.sourceItemId ?? l.id),
                        productId: Number(l.productId),
                        warehouseId: l.warehouseId ?? null,
                        warehouseName: resolveLineWhLabel(l),
                        kitName: l.kitName ?? null,
                        taskNo: l.taskNo ?? null,
                        unitPrice: l.unitPrice != null ? Number(l.unitPrice) : null,
                        remainingQty: l.remainingQty != null ? Number(l.remainingQty) : null,
                      })),
                    },
                  },
                );
              }
              srcLine = candidates[0] || matchedAll[0] || null;
            }
            const dispatchComponentId = Number(srcLine?.dispatchComponentId ?? 0);
            const commercialComponentId = Number(srcLine?.commercialComponentId ?? 0);
            const resolvedSourceItemId = Number(srcLine?.sourceItemId ?? srcLine?.id ?? 0);
            if (
              !srcLine
              || !Number.isSafeInteger(dispatchComponentId) || dispatchComponentId <= 0
              || !Number.isSafeInteger(commercialComponentId) || commercialComponentId <= 0
              || !Number.isSafeInteger(resolvedSourceItemId) || resolvedSourceItemId <= 0
            ) {
              throw Object.assign(
                new Error(`原成套销售单 ${orderNo} 中未找到商品 #${i.productId} 对应的完整原出库批次组件`),
                { status: 400, code: 'SALE_RETURN_SOURCE_INVALID' },
              );
            }
            if (srcLine.warehouseId != null && Number(args.warehouseId) !== Number(srcLine.warehouseId)) {
              throw Object.assign(
                new Error(`成套销售退货仓库须为原实际发货仓库（${resolveLineWhLabel(srcLine)}，仓库#${srcLine.warehouseId}）`),
                { status: 400, code: 'SALE_RETURN_SOURCE_WAREHOUSE' },
              );
            }
            const sourceKey = `kit:${dispatchComponentId}`;
            if (usedSourceKeys.has(sourceKey)) {
              throw Object.assign(
                new Error(`原出库批次组件 #${dispatchComponentId} 在同一退货草稿中重复提交，请合并数量后再提交`),
                { status: 400, code: 'SALE_RETURN_DUPLICATE_SOURCE_ITEM' },
              );
            }
            usedSourceKeys.add(sourceKey);
            const skuWhPair = `${Number(srcLine.productId)}:${Number(srcLine.warehouseId ?? args.warehouseId)}`;
            const batchKey = `${commercialComponentId}:${dispatchComponentId}`;
            if (kitSkuBatchMap.has(skuWhPair) && kitSkuBatchMap.get(skuWhPair) !== batchKey) {
              throw Object.assign(
                new Error('同一退货单同款商品仅允许一个原出库批次，跨批次请分单退货'),
                { status: 400, code: 'SALE_RETURN_SAME_SKU_SOURCE_SPLIT_REQUIRED' },
              );
            }
            kitSkuBatchMap.set(skuWhPair, batchKey);
          } else if (i.sourceItemId != null) {
            srcLine = srcItems.find(l => Number(l.sourceItemId ?? l.id) === Number(i.sourceItemId)) || null;
            if (!srcLine) {
              throw Object.assign(
                new Error(`原销售单 ${orderNo} 中未找到指定的原销售明细行 #${i.sourceItemId}`),
                { status: 400, code: 'SALE_RETURN_SOURCE_ITEM_NOT_FOUND' },
              );
            }
            if (i.productId != null && Number(srcLine.productId) !== Number(i.productId)) {
              throw Object.assign(
                new Error(`退货商品 #${i.productId} 与指定原销售明细 #${i.sourceItemId} 的商品（#${srcLine.productId} ${srcLine.productName || ''}）不一致，请核对来源明细行后再提交`),
                { status: 400, code: 'SALE_RETURN_PRODUCT_MISMATCH' },
              );
            }
          } else {
            const matchedAll = srcItems.filter(l => Number(l.productId) === Number(i.productId));
            const candidates = matchedAll.filter(l => l.remainingQty == null || Number(l.remainingQty) > 0);
            if (candidates.length > 1) {
              const options = candidates.map(l => {
                const sid = Number(l.sourceItemId ?? l.id);
                const whText = resolveLineWhLabel(l);
                return `明细#${sid}（${whText}，单价 ¥${Number(l.unitPrice ?? 0).toFixed(2)}，可退 ${l.remainingQty ?? l.quantity ?? '?'}）`;
              });
              throw Object.assign(
                new Error(`原销售单 ${orderNo} 中商品 #${i.productId} 存在 ${candidates.length} 条可退明细，请明确指定 sourceItemId：${options.join('；')}`),
                {
                  status: 409,
                  code: 'SALE_RETURN_AMBIGUOUS_SOURCE_ITEM',
                  data: {
                    candidates: candidates.map(l => ({
                      sourceItemId: Number(l.sourceItemId ?? l.id),
                      productId: Number(l.productId),
                      warehouseId: l.warehouseId ?? null,
                      warehouseName: l.warehouseName ?? (l.warehouseId != null ? (whMap.get(Number(l.warehouseId)) || null) : null),
                      unitPrice: l.unitPrice != null ? Number(l.unitPrice) : null,
                      remainingQty: l.remainingQty != null ? Number(l.remainingQty) : null,
                    })),
                  },
                },
              );
            }
            srcLine = candidates[0] || matchedAll[0] || null;
          }
          const resolvedSourceItemId = Number(srcLine?.sourceItemId ?? srcLine?.id ?? 0);
          if (!srcLine || !Number.isSafeInteger(resolvedSourceItemId) || resolvedSourceItemId <= 0) {
            throw Object.assign(
              new Error(`原销售单 ${orderNo} 中未找到商品 #${i.productId} 对应的可退明细`),
              { status: 400, code: 'SALE_RETURN_SOURCE_ITEM_NOT_FOUND' },
            );
          }
          if (!isKit) {
            const sourceKey = `ord:${resolvedSourceItemId}`;
            if (usedSourceKeys.has(sourceKey)) {
              throw Object.assign(
                new Error(`原销售明细 #${resolvedSourceItemId} 在同一退货草稿中重复提交，请合并数量后再提交`),
                { status: 400, code: 'SALE_RETURN_DUPLICATE_SOURCE_ITEM' },
              );
            }
            usedSourceKeys.add(sourceKey);
          }
          assertCleanResult(validateQty(i.quantity, {
            allowDecimal: srcLine.allowDecimalQty !== false,
            label: `${srcLine.productName || `商品#${i.productId}`} 退货数`,
          }));
          if (srcLine.remainingQty != null && Number(i.quantity) > Number(srcLine.remainingQty) + 1e-9) {
            throw Object.assign(
              new Error(`商品 ${srcLine.productName || `#${i.productId}`} 退货数量 ${i.quantity} 超出剩余可退量 ${srcLine.remainingQty}`),
              { status: 409, code: 'SALE_RETURN_QTY_EXCEEDED' },
            );
          }
          // 后端以原销售明细单价为准，预览与提交严格采用来源单价，避免金额不一致
          const price = srcLine.unitPrice != null ? Number(srcLine.unitPrice) : Number(i.unitPrice ?? 0);
          const c = amountCents(price, i.quantity);
          totalCents += c;
          rows.push({
            sourceItemId: resolvedSourceItemId,
            ...(isKit ? {
              commercialComponentId: Number(srcLine.commercialComponentId),
              dispatchComponentId: Number(srcLine.dispatchComponentId),
            } : {}),
            warehouseId: srcLine.warehouseId != null ? Number(srcLine.warehouseId) : null,
            productId: Number(srcLine.productId),
            productCode: srcLine.productCode || `P${srcLine.productId}`,
            productName: srcLine.productName || `商品#${srcLine.productId}`,
            unit: srcLine.unit || '个',
            quantity: Number(i.quantity),
            unitPrice: Number(price),
            lineReferenceAmountYuan: formatYuan(c),
            lineAmountYuan: isKit ? '保存后估算' : isOrdinaryNet ? '提交后核定' : formatYuan(c),
          });
        }
        const payload = {
          customerId: Number(src?.customerId),
          customerName: src?.customerName || `客户#${src?.customerId}`,
          warehouseId: Number(args.warehouseId),
          warehouseName: whName,
          saleOrderId: Number(src?.id ?? args.saleOrderId),
          saleOrderNo: src?.orderNo || orderNo,
          ...(isKit ? { commercialModel: 'kit-v1', expectedRevision } : {}),
          ...(args.remark ? { remark: args.remark } : {}),
          items: rows.map(r => (isKit ? {
            sourceItemId: r.sourceItemId,
            commercialComponentId: r.commercialComponentId,
            dispatchComponentId: r.dispatchComponentId,
            productId: r.productId,
            productCode: r.productCode,
            productName: r.productName,
            unit: r.unit,
            quantity: r.quantity,
            unitPrice: r.unitPrice,
          } : {
            sourceItemId: r.sourceItemId,
            productId: r.productId,
            productCode: r.productCode,
            productName: r.productName,
            unit: r.unit,
            quantity: r.quantity,
            unitPrice: r.unitPrice,
          })),
        };
        const returnAlerts = [];
        if (isOrdinaryNet) {
          returnAlerts.push({
            severity: 'info',
            title: '整单折扣净额退货口径',
            detail: '原销售单采用净额分摊模型（ordinary-net-v1），原价小计仅供参考；部分退货与多次退货的实际净冲减金额将在保存草稿时由系统按原单成交净额正式核定。',
          });
        } else if (isKit) {
          returnAlerts.push({
            severity: 'info',
            title: '成套单退货口径',
            detail: '原销售单为成套单，退货金额以保存草稿后的正式核算结果为准。',
          });
        }
        const summaryFields = [
          { label: '原销售单', value: src?.orderNo || `#${args.saleOrderId}` },
          { label: '客户', value: payload.customerName },
          { label: '退货入库仓', value: whName },
        ];
        if (isOrdinaryNet) {
          summaryFields.push({ label: '原价小计（参考）', value: `¥${formatYuan(totalCents)}` });
          summaryFields.push({ label: '净冲减金额', value: '提交后核定', emphasis: true });
        } else if (isKit) {
          summaryFields.push({ label: '退货金额', value: '保存后估算', emphasis: true });
        } else {
          summaryFields.push({ label: '退货总额', value: `¥${formatYuan(totalCents)}`, emphasis: true });
        }
        return {
          payload,
          preview: {
            title: `新建销售退货单草稿 · 原单 ${src?.orderNo || `#${args.saleOrderId}`}`,
            actionLabel: '确认创建销售退货草稿',
            moneyModel: src?.moneyModel || (isKit ? 'kit-v1' : null),
            netAmountStatus: src?.netAmountStatus || null,
            summaryFields,
            table: {
              columns: isOrdinaryNet
                ? [
                    { key: 'productName', label: '商品' },
                    { key: 'quantity', label: '退货量', align: 'right' },
                    { key: 'unitPrice', label: '原单单价(参考)', align: 'right' },
                    { key: 'lineReferenceAmountYuan', label: '原价小计(参考)', align: 'right' },
                    { key: 'lineAmountYuan', label: '净冲减金额', align: 'right' },
                  ]
                : [
                    { key: 'productName', label: '商品' },
                    { key: 'quantity', label: '退货量', align: 'right' },
                    { key: 'unitPrice', label: '单价(元)', align: 'right' },
                    { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
                  ],
              rows,
            },
            alerts: returnAlerts,
          },
          warehouseIdsSnapshot: collectWarehouseIds(args.warehouseId, src?.warehouseId, rows.map(r => r.warehouseId)),
          preflightHash: computePreflightHash({
            saleOrderId: payload.saleOrderId,
            warehouseId: payload.warehouseId,
            commercialModel: isKit ? 'kit-v1' : null,
            expectedRevision: isKit ? expectedRevision : null,
            moneyModel: src?.moneyModel ?? null,
            netAmountStatus: src?.netAmountStatus ?? null,
            totalCents,
            items: payload.items,
          }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/returns/sale', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少退货单 ID' };
        const doc = await client.get(`/api/returns/sale/${id}`);
        return {
          verified: true,
          id: doc?.id ?? id,
          returnNo: doc?.returnNo ?? null,
          status: doc?.status ?? null,
          totalAmount: doc?.totalAmount ?? null,
          cashPolicy: doc?.cashPolicy ?? null,
          route: `/returns/sale/${id}`,
        };
      },
    },
  ];
}
