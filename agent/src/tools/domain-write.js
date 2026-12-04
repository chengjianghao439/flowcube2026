// Tier-2 标准化 R2 业务写入原语：
// 所有 R2 工具绝不直接由模型落库；均经 Policy Gate 走「预检 → 通用确认卡 → 复核新鲜度 → 稳定 X-Request-Key 执行 → 写后回查 → 续跑」闭环。
import { validateQty, validateMoneyCents, amountCents, toCents, formatYuan, computePreflightHash } from '../guards.js';
import { qs } from './core-read.js';

function todayBeijing() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function collectWarehouseIds(...ids) {
  return [...new Set(ids.flat().map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
}

function assertCleanResult(err) {
  if (err) {
    const e = new Error(err.message);
    e.code = err.code;
    e.status = 400;
    throw e;
  }
}

const BACKFILL_ACTION_MAP = Object.freeze({
  approve: {
    routeSuffix: 'approve',
    titlePrefix: '跨期补录批准',
    actionLabel: '确认批准补录',
    idempotencyPrefix: 'finance.backfill.approve',
  },
  execute: {
    routeSuffix: 'execute',
    titlePrefix: '跨期补录执行',
    actionLabel: '确认执行补录',
    idempotencyPrefix: 'finance.backfill.execute',
  },
});

function resolveBackfillActionSpec(rawAction) {
  const key = String(rawAction ?? '').trim();
  if (!Object.prototype.hasOwnProperty.call(BACKFILL_ACTION_MAP, key)) {
    throw Object.assign(
      new Error('跨期补录动作仅支持 approve（批准）或 execute（执行）'),
      { status: 400, code: 'INVALID_BACKFILL_ACTION' },
    );
  }
  return { key, ...BACKFILL_ACTION_MAP[key] };
}

export function createDomainWriteTools() {
  return [
    {
      name: 'sale.create_draft',
      label: '新建销售订单草稿',
      domain: 'sale',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'sale.order.create',
      idempotencyAction: 'sale.create',
      keywords: ['销售单', '销售草稿', '开单', '下单', '新建销售'],
      description: '准备新建销售订单草稿（仅保存草稿，不自动占库/发货）。调用前请先确认客户 ID、商品 ID、发货仓库 ID 与明确数量。执行前系统自动查实时报价、校验精度与习惯巡检，并弹出确认卡给员工核对。',
      parameters: {
        type: 'object',
        properties: {
          customerId: { type: 'integer', description: '客户 ID' },
          warehouseId: { type: 'integer', description: '默认发货仓库 ID' },
          carrierName: { type: 'string', description: '可选承运商名称' },
          remark: { type: 'string', description: '可选备注' },
          items: {
            type: 'array',
            description: '商品明细行（至少 1 行，最多 30 行）',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'integer' },
                qty: { type: 'number', description: '正数，允许小数商品最多两位小数' },
                unitPrice: { type: 'number', description: '可选单价；不传时自动取客户实时报价/默认售价' },
                warehouseId: { type: 'integer', description: '可选行级发货仓库 ID' },
                remark: { type: 'string' },
              },
              required: ['productId', 'qty'],
            },
          },
        },
        required: ['customerId', 'items'],
      },
      async preflight(client, args, actor) {
        if (!Array.isArray(args?.items) || !args.items.length || args.items.length > 30) {
          throw Object.assign(new Error('销售草稿必须包含 1 至 30 行商品明细'), { status: 400, code: 'INVALID_ITEMS' });
        }
        const customer = await client.get(`/api/customers/${Number(args.customerId)}`);
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whMap = new Map(warehouses.map(w => [Number(w.id), w.name]));

        const resolvedLines = [];
        let totalCents = 0;
        const warehouseIds = [];
        for (const item of args.items) {
          const prod = await client.get(`/api/products/${Number(item.productId)}`);
          assertCleanResult(validateQty(item.qty, { allowDecimal: Boolean(prod?.allowDecimalQty ?? prod?.allow_decimal_qty ?? false), label: `${prod?.name || item.productId} 数量` }));
          let unitPrice = item.unitPrice;
          let priceSource = '指定单价';
          if (unitPrice == null) {
            const standardPrice = (prod?.salePrice ?? prod?.sale_price ?? prod?.salePriceA ?? prod?.sale_price_a);
            let quoted;
            try {
              quoted = await client.get(`/api/price-lists/customer-price?${qs({ customerId: args.customerId, productId: item.productId })}`);
            } catch (priceErr) {
              const prodLabel = prod?.name || `商品#${item.productId}`;
              const isAuthErr = priceErr?.status === 403 || priceErr?.status === 401 || priceErr?.kind === 'auth';
              throw Object.assign(
                new Error(
                  isAuthErr
                    ? `无法核实客户对「${prodLabel}」的定价（缺少价格表查看权限）：价格待核，请由有权员工重新取价或明确指定单价后再创建销售草稿。`
                    : `无法取得客户对「${prodLabel}」的实时报价（${priceErr?.message || '报价服务异常'}）：价格待核，请稍后重试取价或由员工明确指定单价后再提交。`,
                ),
                {
                  status: isAuthErr ? 403 : 503,
                  code: isAuthErr ? 'CUSTOMER_PRICE_QUERY_FORBIDDEN' : 'CUSTOMER_PRICE_UNAVAILABLE',
                  data: {
                    productId: Number(item.productId),
                    productName: prodLabel,
                    priceStatus: 'unverified',
                    standardPrice: standardPrice != null ? Number(standardPrice) : null,
                  },
                },
              );
            }
            const quotedPrice = quoted?.salePrice ?? quoted?.price;
            if (quotedPrice != null && Number.isFinite(Number(quotedPrice))) {
              unitPrice = Number(quotedPrice);
              priceSource = quoted.sourceLabel || quoted.priceLevelName || quoted.level || '客户价目表';
            } else if (standardPrice != null && Number.isFinite(Number(standardPrice))) {
              unitPrice = Number(standardPrice);
              priceSource = '商品标准售价（无客户专属价）';
            } else {
              unitPrice = 0;
              priceSource = '待补价';
            }
          }
          const lineCents = amountCents(unitPrice, item.qty);
          totalCents += lineCents;
          const lineWh = item.warehouseId ?? args.warehouseId ?? null;
          if (lineWh) warehouseIds.push(Number(lineWh));
          resolvedLines.push({
            productId: Number(item.productId),
            productCode: prod?.code || '',
            productName: prod?.name || `商品#${item.productId}`,
            spec: prod?.spec || '',
            unit: prod?.unit || '',
            qty: Number(item.qty),
            unitPrice: Number(unitPrice),
            lineAmountCents: lineCents,
            lineAmountYuan: formatYuan(lineCents),
            priceSource,
            warehouseId: lineWh ? Number(lineWh) : null,
            warehouseName: lineWh ? (whMap.get(Number(lineWh)) || `仓库#${lineWh}`) : '',
            remark: item.remark || '',
          });
        }

        const habitRes = await client.post('/api/assistant/order-check', {
          orderType: 'sale',
          partyId: Number(args.customerId),
          warehouseId: args.warehouseId ? Number(args.warehouseId) : undefined,
          carrier: args.carrierName || undefined,
          items: resolvedLines.map(l => ({ productId: l.productId, qty: l.qty, unitPrice: l.unitPrice })),
        }).catch(() => ({ alerts: [] }));

        const defaultWhId = args.warehouseId ? Number(args.warehouseId) : (resolvedLines[0]?.warehouseId ?? Number(warehouses[0]?.id || 0));
        if (!defaultWhId) {
          throw Object.assign(new Error('销售草稿必须指定发货仓库 warehouseId'), { status: 400, code: 'WAREHOUSE_REQUIRED' });
        }
        const defaultWhName = whMap.get(defaultWhId) || `仓库#${defaultWhId}`;

        const payload = {
          customerId: Number(args.customerId),
          customerName: customer?.name || `客户#${args.customerId}`,
          warehouseId: defaultWhId,
          warehouseName: defaultWhName,
          ...(args.carrierName ? { carrier: args.carrierName } : {}),
          ...(args.remark ? { remark: args.remark } : {}),
          items: resolvedLines.map(l => ({
            productId: l.productId,
            productCode: l.productCode || `P${l.productId}`,
            productName: l.productName,
            unit: l.unit || '个',
            ...(l.spec ? { spec: l.spec } : {}),
            quantity: l.qty,
            unitPrice: l.unitPrice,
            warehouseId: l.warehouseId || defaultWhId,
            warehouseName: l.warehouseName || defaultWhName,
            ...(l.remark ? { remark: l.remark } : {}),
          })),
        };

        const preview = {
          title: `新建销售订单草稿 · ${customer?.name || `客户#${args.customerId}`}`,
          actionLabel: '确认创建销售草稿',
          summaryFields: [
            { label: '客户', value: customer?.name || `#${args.customerId}` },
            { label: '发货仓库', value: args.warehouseId ? (whMap.get(Number(args.warehouseId)) || `#${args.warehouseId}`) : '按行指定/默认' },
            { label: '商品行数', value: `${resolvedLines.length} 行` },
            { label: '预计总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
          ],
          table: {
            columns: [
              { key: 'productName', label: '商品' },
              { key: 'spec', label: '规格' },
              { key: 'qty', label: '数量', align: 'right' },
              { key: 'unitPrice', label: '单价(元)', align: 'right' },
              { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
              { key: 'priceSource', label: '价格来源' },
            ],
            rows: resolvedLines,
          },
          alerts: (habitRes?.alerts || []).map(a => ({
            severity: a.severity === 'warning' ? 'warning' : 'info',
            title: a.title || a.code || '习惯提醒',
            detail: a.message || a.detail || '',
          })),
          totalCents,
          exportable: true,
        };

        const exportModel = {
          orderType: 'sale',
          templateType: 1,
          operatorName: actor?.realName || actor?.username || '',
          grandTotalCents: totalCents,
          sections: [{
            title: '销售草稿',
            counterpartyLabel: '客户',
            counterpartyName: customer?.name || '',
            warehouseName: args.warehouseId ? (whMap.get(Number(args.warehouseId)) || '') : '',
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
        };

        return {
          payload,
          preview,
          exportModel,
          warehouseIdsSnapshot: collectWarehouseIds(defaultWhId, args.warehouseId, warehouseIds),
          preflightHash: computePreflightHash({
            customerId: payload.customerId,
            warehouseId: payload.warehouseId ?? null,
            totalCents,
            lines: resolvedLines.map(l => ({ productId: l.productId, qty: l.qty, unitPrice: l.unitPrice, warehouseId: l.warehouseId })),
          }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/sale/', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id ?? execResult?.order?.id;
        if (!id) return { verified: false, reason: '返回结果缺少订单 ID' };
        const doc = await client.get(`/api/sale/${id}`);
        return {
          verified: true,
          id: doc?.id ?? id,
          orderNo: doc?.orderNo ?? execResult?.orderNo ?? null,
          status: doc?.status ?? null,
          totalAmount: doc?.totalAmount ?? null,
          route: `/sale/${id}`,
        };
      },
    },

    {
      name: 'sale.reserve',
      label: '销售订单占库（预占可承诺库存）',
      domain: 'sale',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'sale.order.reserve',
      idempotencyAction: args => `sale.reserve.${Number(args.saleOrderId)}`,
      keywords: ['占库', '预占', '销售占库', '锁库存'],
      description: '对已有草稿或部分占库的销售单执行占库操作。系统先运行零写入试占库并展示预占结果供确认。',
      parameters: {
        type: 'object',
        properties: {
          saleOrderId: { type: 'integer', description: '销售单 ID' },
          items: {
            type: 'array',
            description: '可选按行指定占库明细（省略时按单据默认仓库全量尝试占库）',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer', description: '销售单明细行 ID' },
                warehouseId: { type: 'integer' },
                qty: { type: 'number' },
              },
              required: ['id', 'warehouseId', 'qty'],
            },
          },
        },
        required: ['saleOrderId'],
      },
      async preflight(client, args) {
        const order = await client.get(`/api/sale/${Number(args.saleOrderId)}`);
        const sim = await client.get(`/api/sale/${Number(args.saleOrderId)}/reserve-preview`);
        const simItems = Array.isArray(sim?.items) ? sim.items : (Array.isArray(sim?.lines) ? sim.lines : []);
        const simById = new Map(simItems.map(it => [Number(it.itemId ?? it.id), it]));

        const payload = {};
        const commercialModel = sim?.commercialModel ?? order?.commercialModel ?? null;
        const isKit = commercialModel === 'kit-v1';
        const rawRevision = sim?.commercialRevision ?? order?.commercialRevision ?? null;
        const expectedRevision = rawRevision != null ? Number(rawRevision) : null;
        if (isKit) {
          if (!Number.isSafeInteger(expectedRevision) || expectedRevision <= 0) {
            throw Object.assign(
              new Error('成套销售单缺少有效商业版本号，请刷新销售单后再占库'),
              { status: 400, code: 'SALE_COMMERCIAL_VERSION_REQUIRED' },
            );
          }
          payload.commercialModel = 'kit-v1';
          payload.expectedRevision = expectedRevision;
        }
        if (sim?.reserveFingerprint) {
          payload.expectedReserveFingerprint = sim.reserveFingerprint;
        }
        if (sim?.reservationEventId != null) {
          payload.expectedReservationEventId = Number(sim.reservationEventId);
        }

        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whMap = new Map(warehouses.map(w => [Number(w.id), w.name]));
        const alerts = (sim?.warnings || []).map(w => ({ severity: 'warning', title: '占库提醒', detail: String(w) }));
        const previewRows = [];

        const availableInWarehouse = (simItem, whId) => {
          const whList = Array.isArray(simItem?.warehouses) ? simItem.warehouses : [];
          const hit = whList.find(w => Number(w.warehouseId ?? w.id) === Number(whId));
          if (hit && hit.available != null) return Number(hit.available);
          return null;
        };

        if (Array.isArray(args.items) && args.items.length) {
          const explicitShortages = [];
          payload.items = args.items.map(i => {
            const itemId = Number(i.id);
            const whId = Number(i.warehouseId);
            const simItem = simById.get(itemId) || null;
            if (simItems.length > 0 && !simItem) {
              throw Object.assign(new Error(`销售单明细行 #${itemId} 不存在或无需占库`), { status: 400, code: 'INVALID_RESERVE_ITEM' });
            }
            const existingWhId = Number(simItem?.currentWarehouseId ?? order?.warehouseId ?? 0);
            if (isKit && existingWhId > 0 && whId !== existingWhId) {
              throw Object.assign(
                new Error(`成套销售单明细行 #${itemId} 不允许更换发货仓库（原发货仓 #${existingWhId}，请求仓 #${whId}）`),
                { status: 400, code: 'RESERVE_WAREHOUSE_CHANGE_NOT_ALLOWED' },
              );
            }
            const allowDecimal = simItem ? (simItem.allowDecimalQty !== false) : true;
            assertCleanResult(validateQty(i.qty, { allowDecimal, label: `行#${itemId} 占库量` }));
            const plannedQty = Number(i.qty);
            const whName = whMap.get(whId)
              || simItem?.warehouses?.find(w => Number(w.warehouseId ?? w.id) === whId)?.warehouseName
              || `仓库#${whId}`;
            const remainQty = simItem
              ? Number(simItem.remainToReserve ?? Math.max(0, Number(simItem.quantity ?? 0) - Number(simItem.reservedQty ?? 0)))
              : plannedQty;
            const avail = availableInWarehouse(simItem, whId);
            const availableQty = avail != null ? avail : Number(simItem?.reserveQty ?? simItem?.canReserveQty ?? 0);
            const shortageQty = Number(Math.max(0, plannedQty - availableQty).toFixed(2));
            if (simItem && plannedQty > remainQty + 1e-9) {
              throw Object.assign(
                new Error(`${simItem.productName || `行#${itemId}`} 本次申请占库 ${plannedQty} 超过待占余量 ${remainQty}`),
                { status: 400, code: 'RESERVE_QTY_EXCEEDED' },
              );
            }
            if (simItem && shortageQty > 0) {
              explicitShortages.push(`${simItem.productName || `行#${itemId}`}（${whName}：可用 ${availableQty}，申请 ${plannedQty}，缺口 ${shortageQty}）`);
            }
            previewRows.push({
              itemId,
              productId: Number(simItem?.productId ?? 0),
              productName: simItem?.productName || `明细行#${itemId}`,
              warehouseId: whId,
              warehouseName: whName,
              requestQty: remainQty,
              availableQty,
              reserveQty: plannedQty,
              shortageQty,
            });
            return {
              id: itemId,
              warehouseId: whId,
              warehouseName: whName,
              qty: plannedQty,
            };
          });
          if (explicitShortages.length) {
            throw Object.assign(
              new Error(`所选仓库可用库存不足，无法按申请量占库：${explicitShortages.join('；')}。请改选其他仓库或调小本次占库数量。`),
              { status: 409, code: 'STOCK_SHORTAGE', data: { previewRows } },
            );
          }
        } else {
          const autoItems = [];
          for (const simItem of simItems) {
            const remainQty = Number(simItem.remainToReserve ?? simItem.requestQty ?? Math.max(0, Number(simItem.quantity ?? 0) - Number(simItem.reservedQty ?? 0)));
            if (remainQty <= 0) continue;
            const itemId = Number(simItem.itemId ?? simItem.id ?? 0);
            const whId = Number(simItem.currentWarehouseId ?? sim?.warehouseId ?? order?.warehouseId ?? 0);
            const whName = simItem.currentWarehouseName || whMap.get(whId) || (whId ? `仓库#${whId}` : '');
            const avail = availableInWarehouse(simItem, whId);
            const availableQty = avail != null ? avail : Number(simItem.reserveQty ?? simItem.canReserveQty ?? 0);
            const rawPlanned = Math.min(remainQty, Math.max(0, availableQty));
            const plannedQty = simItem.allowDecimalQty === false
              ? Math.floor(rawPlanned + 1e-9)
              : Number(rawPlanned.toFixed(2));
            const shortageQty = Number(Math.max(0, remainQty - plannedQty).toFixed(2));
            previewRows.push({
              itemId,
              productId: Number(simItem.productId ?? 0),
              productName: simItem.productName || `商品#${simItem.productId}`,
              warehouseId: whId,
              warehouseName: whName,
              requestQty: remainQty,
              availableQty,
              reserveQty: plannedQty,
              shortageQty,
            });
            if (plannedQty > 0 && itemId > 0 && whId > 0) {
              autoItems.push({
                id: itemId,
                warehouseId: whId,
                warehouseName: whName,
                qty: plannedQty,
              });
            }
          }
          if (!previewRows.length) {
            throw Object.assign(new Error('该销售单当前没有待占库存明细'), { status: 400, code: 'NO_REMAINING_RESERVE_ITEMS' });
          }
          const allowPartial = sim?.allowPartialReserve !== false;
          const anyShortage = previewRows.some(r => r.shortageQty > 0);
          if (!autoItems.length) {
            const details = previewRows.map(r => `${r.productName}（${r.warehouseName}：待占 ${r.requestQty}，可用 ${r.availableQty}）`).join('；');
            throw Object.assign(
              new Error(`当前所有待占明细均无可用库存，无法占库：${details}`),
              { status: 409, code: 'STOCK_SHORTAGE', data: { previewRows } },
            );
          }
          if (!allowPartial && anyShortage) {
            const details = previewRows
              .filter(r => r.shortageQty > 0)
              .map(r => `${r.productName}（${r.warehouseName}：待占 ${r.requestQty}，可用 ${r.availableQty}，缺口 ${r.shortageQty}）`)
              .join('；');
            throw Object.assign(
              new Error(`该销售单不允许部分占库，存在库存缺口无法提交：${details}`),
              { status: 409, code: 'PARTIAL_RESERVE_NOT_ALLOWED', data: { previewRows } },
            );
          }
          // 显式写入本次批准的精确行、仓、量，避免后端将缺省 items 解释为占满全部未占余量导致缺货报错或超批占库
          payload.items = autoItems;
          if (anyShortage) {
            alerts.push({
              severity: 'warning',
              title: '部分占库提醒',
              detail: '部分明细当前可用库存不足，确认后将仅按确认卡「本次拟占」数量提交部分占库，缺口行暂不强占。',
            });
          }
        }

        const totalPlanned = previewRows.reduce((s, r) => s + r.reserveQty, 0);
        const totalShortage = previewRows.reduce((s, r) => s + r.shortageQty, 0);
        const reserveSummaryLabel = !previewRows.length
          ? '无待占明细'
          : totalShortage <= 0
            ? '所选仓库库存充足，可按计划占库'
            : totalPlanned > 0
              ? '部分缺口，请核对各仓可用量'
              : '所选仓库可用库存不足，存在缺口';

        const preview = {
          title: `销售单占库 · ${order?.orderNo || `#${args.saleOrderId}`}`,
          actionLabel: '确认执行占库',
          summaryFields: [
            { label: '销售单号', value: order?.orderNo || `#${args.saleOrderId}` },
            { label: '客户', value: order?.customerName || '' },
            { label: '当前状态', value: String(order?.status ?? '') },
            { label: '试占结果', value: reserveSummaryLabel },
          ],
          table: previewRows.length ? {
            columns: [
              { key: 'productName', label: '商品' },
              { key: 'warehouseName', label: '占库仓库' },
              { key: 'requestQty', label: '待占余量', align: 'right' },
              { key: 'availableQty', label: '该仓可用', align: 'right' },
              { key: 'reserveQty', label: '本次拟占', align: 'right' },
              { key: 'shortageQty', label: '缺口', align: 'right' },
            ],
            rows: previewRows,
          } : null,
          alerts,
        };
        return {
          payload,
          preview,
          warehouseIdsSnapshot: collectWarehouseIds(order?.warehouseId, previewRows.map(r => r.warehouseId)),
          preflightHash: computePreflightHash({
            saleOrderId: Number(args.saleOrderId),
            status: order?.status,
            commercialModel,
            expectedRevision: isKit ? expectedRevision : null,
            reserveFingerprint: sim?.reserveFingerprint ?? null,
            reservationEventId: sim?.reservationEventId ?? null,
            rows: previewRows.map(r => [r.itemId, r.warehouseId, r.requestQty, r.availableQty, r.reserveQty, r.shortageQty]),
          }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        return client.post(`/api/sale/${Number(args.saleOrderId)}/reserve`, preflightData.payload, { requestKey });
      },
      async verify(client, _execResult, args) {
        const doc = await client.get(`/api/sale/${Number(args.saleOrderId)}`);
        return { verified: true, id: doc?.id, orderNo: doc?.orderNo, status: doc?.status, route: `/sale/${doc?.id}` };
      },
    },

    {
      name: 'sale.adjust_items',
      label: '调整已占库/执行期销售单明细（仅改商品明细，不动单头）',
      domain: 'sale',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'sale.order.update',
      idempotencyAction: args => `sale.adjust.${Number(args.saleOrderId)}`,
      keywords: ['改单', '调整销售单', '修改销售明细'],
      description: '调用 PUT /api/sale/:id/adjust 修改销售单商品明细与金额（严格遵循单头只读红线：不更改客户、出库仓、承运商或收货信息）。',
      parameters: {
        type: 'object',
        properties: {
          saleOrderId: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'integer' },
                quantity: { type: 'number' },
                unitPrice: { type: 'number' },
                warehouseId: { type: 'integer' },
                remark: { type: 'string' },
              },
              required: ['productId', 'quantity', 'unitPrice'],
            },
          },
          remark: { type: 'string' },
        },
        required: ['saleOrderId', 'items'],
      },
      async preflight(client, args) {
        const order = await client.get(`/api/sale/${Number(args.saleOrderId)}`);
        if (!Array.isArray(args.items) || !args.items.length) throw Object.assign(new Error('改单至少保留一行商品明细'), { status: 400 });
        if (order?.commercialModel === 'kit-v1') {
          throw Object.assign(new Error('成套销售单暂不支持通过本工具直接改单，请在销售单详情页操作'), { status: 400, code: 'KIT_SALE_ADJUST_UNSUPPORTED' });
        }
        if (![2, 3, 6].includes(Number(order?.status))) {
          throw Object.assign(new Error('仅已占库、部分占库或执行中的销售单允许执行改单'), { status: 400, code: 'SALE_ADJUST_STATUS_INVALID' });
        }
        let totalCents = 0;
        const resolvedItems = await Promise.all(args.items.map(async i => {
          const p = await client.get(`/api/products/${Number(i.productId)}`).catch(() => null);
          const orig = (order.items || []).find(oi => Number(oi.productId) === Number(i.productId));
          const allowDecimal = Boolean(p?.allowDecimalQty ?? orig?.allowDecimalQty ?? false);
          assertCleanResult(validateQty(i.quantity, { allowDecimal, label: `${p?.name || orig?.productName || `商品#${i.productId}`} 数量` }));
          const c = amountCents(i.unitPrice, i.quantity);
          totalCents += c;
          return {
            productId: Number(i.productId),
            productCode: p?.code || orig?.productCode || `P${i.productId}`,
            productName: p?.name || orig?.productName || `商品#${i.productId}`,
            unit: p?.unit || orig?.unit || '个',
            quantity: Number(i.quantity),
            unitPrice: Number(i.unitPrice),
            lineAmountYuan: formatYuan(c),
            ...(i.warehouseId ? { warehouseId: Number(i.warehouseId) } : {}),
            ...(i.remark ? { remark: i.remark } : {}),
          };
        }));
        const payload = {
          customerId: Number(order.customerId),
          customerName: order.customerName || `客户#${order.customerId}`,
          warehouseId: Number(order.warehouseId),
          warehouseName: order.warehouseName || `仓库#${order.warehouseId}`,
          remark: args.remark ?? order.remark ?? undefined,
          ...(order.editFingerprint ? { expectedEditFingerprint: order.editFingerprint } : {}),
          items: resolvedItems.map(({ lineAmountYuan: _omit, ...rest }) => rest),
        };
        return {
          payload,
          preview: {
            title: `销售单改单（仅明细） · ${order.orderNo}`,
            actionLabel: '确认提交改单',
            summaryFields: [
              { label: '销售单号', value: order.orderNo },
              { label: '客户（锁定不变）', value: order.customerName || `#${order.customerId}` },
              { label: '调整后总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
            ],
            table: {
              columns: [
                { key: 'productName', label: '商品名称' },
                { key: 'quantity', label: '数量', align: 'right' },
                { key: 'unitPrice', label: '单价(元)', align: 'right' },
                { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
              ],
              rows: resolvedItems,
            },
            alerts: [{ severity: 'info', title: '单头只读约束', detail: '改单仅修改商品明细与订单金额，客户、发货仓库与收货信息保持原值不变。' }],
          },
          warehouseIdsSnapshot: collectWarehouseIds(order.warehouseId, args.items.map(i => i.warehouseId)),
          preflightHash: computePreflightHash({
            saleOrderId: order.id,
            status: order.status,
            editFingerprint: order.editFingerprint || null,
            totalCents,
            items: payload.items,
          }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        return client.put(`/api/sale/${Number(args.saleOrderId)}/adjust`, preflightData.payload, { requestKey });
      },
      async verify(client, _execResult, args) {
        const doc = await client.get(`/api/sale/${Number(args.saleOrderId)}`);
        return { verified: true, id: doc?.id, orderNo: doc?.orderNo, status: doc?.status, totalAmount: doc?.totalAmount, route: `/sale/${doc?.id}` };
      },
    },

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
      description: '准备新建采购订单草稿（仅保存草稿，不自动确认或审批；采购数量必须为正整数）。未指定单价时自动参考供应商最近成交价或商品采购价。',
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
                qty: { type: 'integer', description: '正整数' },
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
          const prod = await client.get(`/api/products/${Number(item.productId)}`);
          assertCleanResult(validateQty(item.qty, { allowDecimal: false, label: `${prod?.name || item.productId} 采购数量` }));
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
              { label: '商品行数', value: `${resolvedLines.length} 行` },
              { label: '预计采购总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
            ],
            table: {
              columns: [
                { key: 'productName', label: '商品' },
                { key: 'spec', label: '规格' },
                { key: 'qty', label: '采购量', align: 'right' },
                { key: 'unitPrice', label: '单价(元)', align: 'right' },
                { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
                { key: 'priceSource', label: '价格来源' },
              ],
              rows: resolvedLines,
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
              title: '采购草稿',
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
          preflightHash: computePreflightHash({
            supplierId: payload.supplierId,
            warehouseId: payload.warehouseId,
            totalCents,
            items: payload.items,
          }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/purchase/', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少采购单 ID' };
        const doc = await client.get(`/api/purchase/${id}`);
        return { verified: true, id: doc?.id ?? id, orderNo: doc?.orderNo ?? null, status: doc?.status ?? null, route: `/purchase/${id}` };
      },
    },

    {
      name: 'payments.record_receipt',
      label: '登记客户收款入账（挂账第一阶段）',
      domain: 'finance',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'payment.execute',
      idempotencyAction: 'payment.receipt.create',
      keywords: ['登记收款', '客户回款', '到账', '收款单', '入账'],
      description: '登记客户收款入账并挂账（不直接一步混写核销；如需核销请在收款确认后再调用 payments.settle_allocations）。若存在多个资金账户且用户未指定，请先询问员工选择账户。',
      parameters: {
        type: 'object',
        properties: {
          customerId: { type: 'integer', description: '客户 ID' },
          amount: { type: 'number', description: '准确到账金额（元，最多两位小数，不四舍五入）' },
          accountId: { type: 'integer', description: '入账资金账户 ID' },
          paymentDate: { type: 'string', description: '收款日期 YYYY-MM-DD（默认今天）' },
          remark: { type: 'string' },
        },
        required: ['customerId', 'amount', 'accountId'],
      },
      async preflight(client, args) {
        assertCleanResult(validateMoneyCents(args.amount, { label: '收款金额' }));
        const customer = await client.get(`/api/customers/${Number(args.customerId)}`);
        const accountsRes = await client.get('/api/finance/accounts/active');
        const accounts = Array.isArray(accountsRes) ? accountsRes : (accountsRes?.list ?? []);
        const account = accounts.find(a => Number(a.id) === Number(args.accountId));
        if (!account) throw Object.assign(new Error(`未找到可用资金账户 #${args.accountId}`), { status: 400 });
        const paymentDate = args.paymentDate || todayBeijing();
        const cents = toCents(args.amount);
        const payload = {
          type: 2,
          partyId: Number(args.customerId),
          partyName: customer.name,
          amount: Number(formatYuan(cents)),
          accountId: Number(args.accountId),
          paymentDate,
          ...(args.remark ? { remark: args.remark } : {}),
        };
        return {
          payload,
          preview: {
            title: `登记客户收款 · ${customer.name}`,
            actionLabel: '确认登记收款',
            summaryFields: [
              { label: '付款客户', value: customer.name },
              { label: '到账金额', value: `¥${formatYuan(cents)}`, emphasis: true },
              { label: '入账账户', value: account.name },
              { label: '收款日期', value: paymentDate },
              { label: '处理方式', value: '先登记挂账（核销将在下一步独立确认）' },
            ],
            alerts: [],
          },
          warehouseIdsSnapshot: [],
          preflightHash: computePreflightHash({ customerId: payload.partyId, cents, accountId: payload.accountId, paymentDate }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/payments/receipts', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少收款单 ID' };
        const detail = await client.get(`/api/payments/receipts/${id}`);
        return {
          verified: true,
          id: detail?.id ?? id,
          receiptNo: detail?.receiptNo ?? execResult?.receiptNo,
          amount: detail?.amount,
          balance: detail?.balance,
          route: '/payments/receivable',
        };
      },
    },

    {
      name: 'payments.settle_allocations',
      label: '将收款单余额核销分配至未结应收账款或月结对账单',
      domain: 'finance',
      tier: 'extended',
      preloadByPerm: true,
      riskTier: 'R2',
      requires: 'payment.execute',
      idempotencyAction: args => `payment.receipt.settle.${Number(args.receiptId)}`,
      keywords: ['核销', '收款核销', '应收核销', '分配核销'],
      description: '将已有收款单的可用余额核销分配到指定未结应收账款（recordId）或月结对账单（statementId），每行只能二选一。',
      parameters: {
        type: 'object',
        properties: {
          receiptId: { type: 'integer', description: '收款单 ID' },
          allocations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                recordId: { type: 'integer', description: '未结应收账款记录 ID（现结，与 statementId 二选一）' },
                statementId: { type: 'integer', description: '月结对账单 ID（月结，与 recordId 二选一）' },
                amount: { type: 'number', description: '本次核销金额（元，按分精确）' },
              },
              required: ['amount'],
            },
          },
        },
        required: ['receiptId', 'allocations'],
      },
      async preflight(client, args) {
        if (!Array.isArray(args.allocations) || !args.allocations.length) {
          throw Object.assign(new Error('至少需要一条核销分配明细'), { status: 400 });
        }
        const receipt = await client.get(`/api/payments/receipts/${Number(args.receiptId)}`);
        let totalAllocCents = 0;
        const rows = [];
        for (const a of args.allocations) {
          const hasRec = a.recordId != null && Number(a.recordId) > 0;
          const hasStmt = a.statementId != null && Number(a.statementId) > 0;
          if (hasRec === hasStmt) {
            throw Object.assign(new Error('每条核销明细必须且只能指定 recordId 或 statementId 其中之一'), { status: 400 });
          }
          assertCleanResult(validateMoneyCents(a.amount, { label: `${hasRec ? `账款#${a.recordId}` : `对账单#${a.statementId}`} 核销额` }));
          const c = toCents(a.amount);
          totalAllocCents += c;
          rows.push({
            ...(hasRec ? { recordId: Number(a.recordId) } : { statementId: Number(a.statementId) }),
            targetLabel: hasRec ? `账款 #${Number(a.recordId)}` : `对账单 #${Number(a.statementId)}`,
            amount: Number(formatYuan(c)),
            amountYuan: formatYuan(c),
          });
        }
        const receiptBalanceCents = toCents(receipt?.balance ?? 0);
        if (totalAllocCents > receiptBalanceCents) {
          throw Object.assign(new Error(`拟核销总额 ¥${formatYuan(totalAllocCents)} 超过收款单可用余额 ¥${formatYuan(receiptBalanceCents)}`), { status: 400 });
        }
        return {
          payload: {
            allocations: rows.map(r => (r.recordId ? { recordId: r.recordId, amount: r.amount } : { statementId: r.statementId, amount: r.amount })),
          },
          preview: {
            title: `收款核销分配 · ${receipt?.receiptNo || `#${args.receiptId}`}`,
            actionLabel: '确认核销分配',
            summaryFields: [
              { label: '收款单号', value: receipt?.receiptNo || `#${args.receiptId}` },
              { label: '收款单可用余额', value: `¥${formatYuan(receiptBalanceCents)}` },
              { label: '本次拟核销总额', value: `¥${formatYuan(totalAllocCents)}`, emphasis: true },
              { label: '核销后预计余款', value: `¥${formatYuan(receiptBalanceCents - totalAllocCents)}` },
            ],
            table: {
              columns: [
                { key: 'targetLabel', label: '核销目标' },
                { key: 'amountYuan', label: '核销金额(元)', align: 'right' },
              ],
              rows,
            },
            alerts: [],
          },
          warehouseIdsSnapshot: [],
          preflightHash: computePreflightHash({
            receiptId: Number(args.receiptId),
            receiptBalanceCents,
            allocations: rows.map(r => [r.targetLabel, r.amountYuan]),
          }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        return client.post(`/api/payments/receipts/${Number(args.receiptId)}/settle`, preflightData.payload, { requestKey });
      },
      async verify(client, _execResult, args) {
        const detail = await client.get(`/api/payments/receipts/${Number(args.receiptId)}`);
        return {
          verified: true,
          id: detail?.id,
          receiptNo: detail?.receiptNo,
          settledAmount: detail?.settledAmount,
          balance: detail?.balance,
          route: '/payments/receivable',
        };
      },
    },

    {
      name: 'refunds.execute',
      label: '执行已审批客户退款单出账',
      domain: 'finance',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'refund.order.execute',
      idempotencyAction: args => `refund.execute.${Number(args.refundOrderId)}`,
      keywords: ['退款执行', '退款打款', '客户退款出账'],
      description: '执行已审批通过的客户退款单出账（沿用退款单已登记的出账账户与日期；若目标日期处于已结账期间可按权限申请跨期补录）。',
      parameters: {
        type: 'object',
        properties: {
          refundOrderId: { type: 'integer', description: '退款单 ID' },
          backfillRequest: { type: 'boolean', description: '可选：遇已结账期间时是否转为提交跨期补录申请' },
          backfillReason: { type: 'string', description: '可选：跨期补录原因说明' },
        },
        required: ['refundOrderId'],
      },
      async preflight(client, args) {
        const refund = await client.get(`/api/refunds/${Number(args.refundOrderId)}?trace=1`);
        if (Number(refund?.status) !== 2) {
          throw Object.assign(new Error('仅已确认待出账状态的客户退款单可以执行出账'), { status: 400, code: 'REFUND_STATUS_INVALID' });
        }
        const payload = {
          ...(args.backfillRequest ? { backfillRequest: true } : {}),
          ...(args.backfillReason ? { backfillReason: String(args.backfillReason).slice(0, 300) } : {}),
        };
        return {
          payload,
          preview: {
            title: `执行客户退款 · ${refund?.refundNo || `#${args.refundOrderId}`}`,
            actionLabel: args.backfillRequest ? '确认提交退款跨期补录' : '确认执行退款出账',
            summaryFields: [
              { label: '退款单号', value: refund?.refundNo || `#${args.refundOrderId}` },
              { label: '关联销售单', value: refund?.saleOrderNo || '' },
              { label: '退款金额', value: `¥${formatYuan(toCents(refund?.amount ?? 0))}`, emphasis: true },
              { label: '退款日期', value: String(refund?.refundDate || todayBeijing()) },
            ],
            alerts: [],
          },
          warehouseIdsSnapshot: collectWarehouseIds(refund?.warehouseId, refund?.trace?.warehouseIds),
          preflightHash: computePreflightHash({ id: refund?.id, status: refund?.status, amount: refund?.amount, backfillRequest: Boolean(args.backfillRequest) }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        return client.post(`/api/refunds/${Number(args.refundOrderId)}/execute`, preflightData.payload, { requestKey });
      },
      async verify(client, _execResult, args) {
        const doc = await client.get(`/api/refunds/${Number(args.refundOrderId)}`);
        return { verified: true, id: doc?.id, refundNo: doc?.refundNo, status: doc?.status, route: '/refunds' };
      },
    },

    {
      name: 'finance.backfill_action',
      label: '审批或执行已提交的跨期补录申请',
      domain: 'accounting',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'finance.period.backfill.approve',
      idempotencyAction: args => {
        const spec = resolveBackfillActionSpec(args?.action);
        return `${spec.idempotencyPrefix}.${Number(args?.backfillId)}`;
      },
      keywords: ['跨期补录', '补录审批', '补录执行'],
      description: '对已提交的跨期补录申请单执行批准（approve）或落账执行（execute），严格遵循双人分离与确认卡审批。',
      parameters: {
        type: 'object',
        properties: {
          backfillId: { type: 'integer' },
          action: { type: 'string', enum: ['approve', 'execute'] },
          companyId: { type: 'integer', description: '可选账套 ID（省略时自动使用当前选中账套）' },
          remark: { type: 'string', description: 'approve 时可选审批备注' },
        },
        required: ['backfillId', 'action'],
      },
      async preflight(client, args, actor) {
        const spec = resolveBackfillActionSpec(args?.action);
        const backfillId = Number(args?.backfillId);
        if (!Number.isSafeInteger(backfillId) || backfillId <= 0) {
          throw Object.assign(new Error('补录申请 ID 必须为正整数'), { status: 400, code: 'INVALID_BACKFILL_ID' });
        }
        const rawActiveCompanyId = Number(client?.companyId ?? actor?.companyId ?? 1);
        const activeCompanyId = Number.isInteger(rawActiveCompanyId) && rawActiveCompanyId > 0 ? rawActiveCompanyId : 1;
        const rawTargetCompanyId = args?.companyId != null ? Number(args.companyId) : activeCompanyId;
        if (!Number.isSafeInteger(rawTargetCompanyId) || rawTargetCompanyId <= 0) {
          throw Object.assign(new Error('账套 ID 必须为正整数'), { status: 400, code: 'INVALID_COMPANY_ID' });
        }
        const companyId = rawTargetCompanyId;
        const doc = await client.get(`/api/accounting/backfills/${backfillId}`, { companyId });
        if (doc?.companyId != null && Number(doc.companyId) !== companyId) {
          throw Object.assign(
            new Error(`补录申请 #${backfillId} 属于账套 #${doc.companyId}，与目标账套 #${companyId} 不一致`),
            { status: 409, code: 'BACKFILL_COMPANY_MISMATCH' },
          );
        }
        const companyLabel = doc?.companyName ? `${doc.companyName}（#${companyId}）` : `账套 #${companyId}`;
        const alerts = [{ severity: 'warning', title: '跨期凭证提示', detail: '资金流水保留原业务日期，补录凭证将记入审批当天所属开放会计期间。' }];
        if (args?.companyId != null && activeCompanyId !== companyId) {
          alerts.push({
            severity: 'warning',
            title: '跨账套操作提示',
            detail: `当前界面选中账套 #${activeCompanyId}，本次补录将作用于账套 #${companyId}，请核对后再确认。`,
          });
        }
        const payload = spec.key === 'approve' && args.remark ? { remark: String(args.remark).slice(0, 300) } : {};
        return {
          actionSpec: spec,
          companyId,
          payload,
          preview: {
            title: `${spec.titlePrefix} · #${backfillId}`,
            actionLabel: spec.actionLabel,
            companyId,
            summaryFields: [
              { label: '申请编号', value: doc?.applicationNo || doc?.backfillNo || `#${backfillId}` },
              { label: '所属账套', value: companyLabel },
              { label: '执行动作', value: spec.key === 'approve' ? '批准申请（approve）' : '执行补录（execute）' },
              { label: '业务类型', value: String(doc?.bizType || '') },
              { label: '业务日期', value: String(doc?.businessDate || '') },
              { label: '当前状态', value: String(doc?.status ?? '') },
            ],
            alerts,
          },
          warehouseIdsSnapshot: [],
          preflightHash: computePreflightHash({
            id: doc?.id,
            status: doc?.status,
            companyId,
            activeCompanyId,
            action: spec.key,
            routeSuffix: spec.routeSuffix,
          }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        const spec = preflightData?.actionSpec || resolveBackfillActionSpec(args?.action);
        const companyId = Number(preflightData?.companyId ?? args?.companyId ?? client?.companyId ?? 1);
        return client.post(
          `/api/accounting/backfills/${Number(args.backfillId)}/${spec.routeSuffix}`,
          preflightData.payload,
          { requestKey, companyId },
        );
      },
      async verify(client, _execResult, args, actor, contextData) {
        const rawCompanyId = Number(contextData?.companyId ?? contextData?.preview?.companyId ?? args?.companyId ?? client?.companyId ?? actor?.companyId ?? 1);
        const companyId = Number.isInteger(rawCompanyId) && rawCompanyId > 0 ? rawCompanyId : 1;
        const doc = await client.get(`/api/accounting/backfills/${Number(args.backfillId)}`, { companyId });
        return { verified: true, id: doc?.id, companyId, status: doc?.status, route: '/accounting/backfills' };
      },
    },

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

    {
      name: 'transfer.create_draft',
      label: '新建仓库调拨单草稿',
      domain: 'warehouse',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'transfer.order.create',
      idempotencyAction: 'transfer.create',
      keywords: ['调拨', '移仓', '仓库调拨', '跨仓调货'],
      description: '准备新建仓库间调拨单草稿（仅草稿，实际调出调入须在仓库 PDA 现场扫码完成）。',
      parameters: {
        type: 'object',
        properties: {
          fromWarehouseId: { type: 'integer' },
          toWarehouseId: { type: 'integer' },
          remark: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'integer' },
                quantity: { type: 'number' },
              },
              required: ['productId', 'quantity'],
            },
          },
        },
        required: ['fromWarehouseId', 'toWarehouseId', 'items'],
      },
      async preflight(client, args) {
        if (Number(args.fromWarehouseId) === Number(args.toWarehouseId)) {
          throw Object.assign(new Error('调出仓库与调入仓库不能相同'), { status: 400 });
        }
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whName = id => warehouses.find(w => Number(w.id) === Number(id))?.name || `仓库#${id}`;
        const rows = [];
        for (const i of args.items || []) {
          assertCleanResult(validateQty(i.quantity, { allowDecimal: true, label: `商品#${i.productId} 调拨量` }));
          const p = await client.get(`/api/products/${Number(i.productId)}`).catch(() => null);
          rows.push({
            productId: Number(i.productId),
            productCode: p?.code || `P${i.productId}`,
            productName: p?.name || `商品#${i.productId}`,
            unit: p?.unit || '个',
            quantity: Number(i.quantity),
          });
        }
        const payload = {
          fromWarehouseId: Number(args.fromWarehouseId),
          fromWarehouseName: whName(args.fromWarehouseId),
          toWarehouseId: Number(args.toWarehouseId),
          toWarehouseName: whName(args.toWarehouseId),
          ...(args.remark ? { remark: args.remark } : {}),
          items: rows.map(r => ({
            productId: r.productId,
            productCode: r.productCode,
            productName: r.productName,
            unit: r.unit,
            quantity: r.quantity,
          })),
        };
        return {
          payload,
          preview: {
            title: `新建调拨单草稿 · ${whName(payload.fromWarehouseId)} → ${whName(payload.toWarehouseId)}`,
            actionLabel: '确认创建调拨草稿',
            summaryFields: [
              { label: '调出仓', value: whName(payload.fromWarehouseId) },
              { label: '调入仓', value: whName(payload.toWarehouseId) },
              { label: '商品行数', value: `${rows.length} 行` },
            ],
            table: {
              columns: [
                { key: 'productName', label: '商品' },
                { key: 'quantity', label: '调拨数量', align: 'right' },
              ],
              rows,
            },
            alerts: [],
          },
          warehouseIdsSnapshot: collectWarehouseIds(payload.fromWarehouseId, payload.toWarehouseId),
          preflightHash: computePreflightHash(payload),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/transfer/', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少调拨单 ID' };
        const doc = await client.get(`/api/transfer/${id}`);
        return { verified: true, id: doc?.id ?? id, orderNo: doc?.orderNo ?? execResult?.orderNo ?? null, status: doc?.status ?? null, route: `/transfer/${id}` };
      },
    },

    {
      name: 'stockcheck.create_draft',
      label: '新建盘点单草稿',
      domain: 'warehouse',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'stockcheck.create',
      idempotencyAction: 'stockcheck.create',
      keywords: ['盘点', '新建盘点单', '库存盘点'],
      description: '准备新建仓库盘点单草稿（实际扫码盘点在 PDA 执行）。',
      parameters: {
        type: 'object',
        properties: {
          warehouseId: { type: 'integer' },
          remark: { type: 'string' },
          productIds: { type: 'array', items: { type: 'integer' }, description: '可选指定盘点商品 ID 列表' },
        },
        required: ['warehouseId'],
      },
      async preflight(client, args) {
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whName = warehouses.find(w => Number(w.id) === Number(args.warehouseId))?.name || `仓库#${args.warehouseId}`;
        const payload = {
          warehouseId: Number(args.warehouseId),
          warehouseName: whName,
          ...(args.remark ? { remark: args.remark } : {}),
          ...(Array.isArray(args.productIds) && args.productIds.length ? { checkType: 2, scopeType: 'manual', productIds: args.productIds.map(Number) } : {}),
        };
        return {
          payload,
          preview: {
            title: `新建盘点单草稿 · ${whName}`,
            actionLabel: '确认创建盘点草稿',
            summaryFields: [
              { label: '盘点仓库', value: whName },
              { label: '盘点范围', value: payload.productIds ? `指定 ${payload.productIds.length} 个商品` : '全仓 / 默认范围' },
            ],
            alerts: [],
          },
          warehouseIdsSnapshot: collectWarehouseIds(payload.warehouseId),
          preflightHash: computePreflightHash(payload),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/stockcheck/', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少盘点单 ID' };
        const doc = await client.get(`/api/stockcheck/${id}`);
        return { verified: true, id: doc?.id ?? id, checkNo: doc?.checkNo ?? null, status: doc?.status ?? null, route: '/stockcheck' };
      },
    },

    {
      name: 'expense.create_draft',
      label: '新建费用报销单草稿',
      domain: 'finance',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'finance.expense.create',
      idempotencyAction: 'finance.expense.create',
      keywords: ['报销', '费用报销', '费用单'],
      description: '准备新建费用报销单草稿（支持多条费用明细，不自动审批或付款）。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '报销单标题' },
          remark: { type: 'string' },
          items: {
            type: 'array',
            description: '费用明细行（至少 1 条）',
            items: {
              type: 'object',
              properties: {
                categoryId: { type: 'integer', description: '费用科目/类别 ID' },
                amount: { type: 'number', description: '金额（元，按分精确）' },
                happenedAt: { type: 'string', description: '发生日期 YYYY-MM-DD（默认今天）' },
                description: { type: 'string', description: '事由说明' },
              },
              required: ['categoryId', 'amount'],
            },
          },
        },
        required: ['items'],
      },
      async preflight(client, args) {
        if (!Array.isArray(args.items) || !args.items.length) {
          throw Object.assign(new Error('费用报销至少需要一条明细'), { status: 400 });
        }
        const catRes = await client.get('/api/finance/expense-categories').catch(() => null);
        const categories = Array.isArray(catRes) ? catRes : (Array.isArray(catRes?.list) ? catRes.list : null);
        const catMap = categories ? new Map(categories.map(c => [Number(c.id), c])) : null;
        let totalCents = 0;
        const rows = args.items.map(it => {
          const cid = Number(it.categoryId);
          const cat = catMap ? catMap.get(cid) : null;
          if (catMap && !cat) {
            throw Object.assign(new Error(`费用类别 #${cid} 不存在，请先通过 master.list(resource='expense_categories') 查询有效类别`), { status: 400 });
          }
          if (cat && cat.isActive === false) {
            throw Object.assign(new Error(`费用类别「${cat.name}」已停用，请选择其他类别`), { status: 400 });
          }
          assertCleanResult(validateMoneyCents(it.amount, { label: '报销明细金额' }));
          const c = toCents(it.amount);
          totalCents += c;
          return {
            categoryId: cid,
            categoryName: cat?.name || `类别#${cid}`,
            amount: Number(formatYuan(c)),
            amountYuan: formatYuan(c),
            happenedAt: it.happenedAt || todayBeijing(),
            description: String(it.description || '').trim(),
          };
        });
        const payload = {
          ...(args.title ? { title: String(args.title).slice(0, 100) } : {}),
          ...(args.remark ? { remark: String(args.remark).slice(0, 300) } : {}),
          items: rows.map(r => ({
            categoryId: r.categoryId,
            amount: r.amount,
            happenedAt: r.happenedAt,
            description: r.description,
          })),
        };
        return {
          payload,
          preview: {
            title: `新建费用报销草稿 · ¥${formatYuan(totalCents)}`,
            actionLabel: '确认创建报销草稿',
            summaryFields: [
              { label: '报销总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
              { label: '明细条数', value: `${rows.length} 条` },
              ...(payload.title ? [{ label: '标题', value: payload.title }] : []),
            ],
            table: {
              columns: [
                { key: 'categoryName', label: '费用类别' },
                { key: 'happenedAt', label: '发生日期' },
                { key: 'amountYuan', label: '金额(元)', align: 'right' },
                { key: 'description', label: '说明' },
              ],
              rows,
            },
            alerts: [],
          },
          warehouseIdsSnapshot: [],
          preflightHash: computePreflightHash(payload),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/finance/expense-claims', preflightData.payload, { requestKey });
      },
      async verify(client, execResult) {
        const id = execResult?.id;
        if (!id) return { verified: false, reason: '返回缺少报销单 ID' };
        const doc = await client.get(`/api/finance/expense-claims/${id}`);
        return { verified: true, id: doc?.id ?? id, claimNo: doc?.claimNo ?? null, status: doc?.status ?? null, route: '/finance/expenses' };
      },
    },
  ];
}
