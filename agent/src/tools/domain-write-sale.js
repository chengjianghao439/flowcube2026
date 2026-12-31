import { validateQty, amountCents, formatYuan, computePreflightHash } from '../guards.js';
import { evaluateToolActionAuthorization } from './action-permissions.js';
import { qs } from './core-read.js';
import { collectWarehouseIds, assertCleanResult, documentVerification, loadOrderProduct, orderReader, inspectionAlerts, unavailableInspection } from './domain-write-shared.js';

// 销售服务按编号从有效档案回填名称。预览与确认时均重新读取完整列表，不能在关键词搜索的某一页判定唯一。
async function resolveSaleCarrier(client, { carrierId, carrierName }, actor) {
  const hasName = carrierName != null && carrierName !== '';
  if (carrierId == null && !hasName) return null;
  const selectionError = reason => Object.assign(new Error(`承运商${reason}，请核对并选择有效的档案编号。`), {
    status: 400, code: 'CARRIER_SELECTION_REQUIRED',
  });
  const forbidden = () => Object.assign(new Error('缺少查看承运商档案的权限，请由有权员工核对并选择档案编号。'), {
    status: 403, code: 'PERMISSION_DENIED',
  });
  const unavailable = () => Object.assign(new Error('暂时无法完整核对承运商，请稍后再试并选择有效的档案编号。'), {
    status: 409, code: 'CARRIER_LIST_UNAVAILABLE',
  });
  if (!evaluateToolActionAuthorization(actor, 'sale.create_draft', { carrierId, carrierName }).allowed) throw forbidden();
  if (carrierId != null && (!Number.isSafeInteger(carrierId) || carrierId <= 0)) throw selectionError('编号无效');
  if (hasName && (typeof carrierName !== 'string' || !carrierName.trim())) throw selectionError('名称无效');

  let active;
  try {
    active = await client.get('/api/carriers/active');
  } catch (err) {
    if (err?.name === 'AbortError' || client.signal?.aborted || err?.status === 401) throw err;
    if (err?.status === 403 || err?.kind === 'auth') throw forbidden();
    throw unavailable();
  }
  const byId = new Map();
  if (!Array.isArray(active)) throw unavailable();
  for (const row of active) {
    if (!Number.isSafeInteger(row?.id) || row.id <= 0 || byId.has(row.id)
      || typeof row.name !== 'string' || !row.name.trim()
      || (row.isActive !== undefined && row.isActive !== true && row.isActive !== 1)) throw unavailable();
    byId.set(row.id, row);
  }
  if (carrierId != null) {
    const selected = byId.get(carrierId);
    if (!selected) throw selectionError('编号未匹配到有效档案');
    if (hasName && selected.name !== carrierName) throw selectionError('名称与编号不符');
    return selected;
  }
  const matches = active.filter(row => row.name === carrierName);
  if (matches.length !== 1) throw selectionError(matches.length ? '存在同名有效档案' : '全名未匹配到有效档案');
  return matches[0];
}

export function createSaleWriteTools() {
  return [
    {
      name: 'sale.create_draft',
      effect: { verb: '新建', object: '销售订单草稿' },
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
          carrierId: { type: 'integer', minimum: 1, description: '承运商档案 ID，重名时须由员工明确选择，禁止猜测' },
          carrierName: { type: 'string', description: '可选承运商全名，未传编号时须与有效档案唯一精确匹配' },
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
      async preflight(client, args, actor, { verifyQuantity } = {}) {
        if (!Array.isArray(args?.items) || !args.items.length || args.items.length > 30) {
          throw Object.assign(new Error('销售草稿必须包含 1 至 30 行商品明细'), { status: 400, code: 'INVALID_ITEMS' });
        }
        const carrier = await resolveSaleCarrier(client, args, actor);
        const customer = await client.get(`/api/customers/${Number(args.customerId)}`);
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whMap = new Map(warehouses.map(w => [Number(w.id), w.name]));

        const only = warehouses.length === 1 && Number(warehousesRes?.pagination?.total ?? warehousesRes?.total ?? 1) === 1;
        const chosen = args.warehouseId ?? (args.items.every(row => row.warehouseId)
          ? args.items[0].warehouseId : only ? warehouses[0].id : null);
        if (!chosen) throw Object.assign(new Error('请先指定发货仓库，或逐行选定发货仓。'), { status: 400, code: 'WAREHOUSE_REQUIRED' });
        const defaultWhId = Number(chosen);
        const reader = orderReader(client);
        const resolvedLines = [];
        let totalCents = 0;
        const warehouseIds = [];
        for (const item of args.items) {
          const prod = await loadOrderProduct(reader, item.productId);
          assertCleanResult(validateQty(item.qty, { allowDecimal: prod.allowDecimalQty, label: `${prod.name || item.productId} 数量` }));
          verifyQuantity?.(prod, item.qty);
          let unitPrice = item.unitPrice;
          let priceSource = '指定单价';
          if (unitPrice == null) {
            const standardPrice = (prod?.salePrice ?? prod?.sale_price ?? prod?.salePriceA ?? prod?.sale_price_a);
            let quoted;
            try {
              quoted = await reader.get(`/api/price-lists/customer-price?${qs({ customerId: args.customerId, productId: item.productId })}`);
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
          const lineWh = item.warehouseId ?? defaultWhId;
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
          warehouseId: defaultWhId,
          carrier: carrier?.name,
          items: resolvedLines.map(l => ({
            productId: l.productId, qty: l.qty, unitPrice: l.unitPrice, warehouseId: l.warehouseId,
            kind: 'ordinary', unit: l.unit, entryUnit: l.unit, conversionRate: 1,
          })),
        }).catch(unavailableInspection);

        const defaultWhName = whMap.get(defaultWhId) || `仓库#${defaultWhId}`;

        const payload = {
          customerId: Number(args.customerId),
          customerName: customer?.name || `客户#${args.customerId}`,
          warehouseId: defaultWhId,
          warehouseName: defaultWhName,
          ...(carrier ? { carrierId: carrier.id, carrier: carrier.name } : {}),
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

        const warehouseSummary = [...new Set(payload.items.map(item => item.warehouseName))].join('、');
        const preview = {
          title: `新建销售订单草稿 · ${customer?.name || `客户#${args.customerId}`}`,
          actionLabel: '确认创建销售草稿',
          summaryFields: [
            { label: '客户', value: customer?.name || `#${args.customerId}` },
            { label: '发货仓库', value: warehouseSummary },
            ...(!args.warehouseId ? [{label:'仓库来源',value:args.items.every(row => row.warehouseId) ? '明细指定' : '唯一可选仓库'}] : []),
            ...(carrier ? [{ label: '承运商', value: `${payload.carrier}（档案编号 ${payload.carrierId}）` }] : []),
            ...(payload.remark ? [{ label: '备注', value: payload.remark }] : []),
            { label: '商品行数', value: `${resolvedLines.length} 行` },
            { label: '预计总额', value: `¥${formatYuan(totalCents)}`, emphasis: true },
          ],
          table: {
            columns: [
              { key: 'productName', label: '商品' },
              { key: 'productCode', label: '商品编码' },
              { key: 'spec', label: '规格' },
              { key: 'qty', label: '数量', align: 'right' },
              { key: 'unit', label: '单位' },
              { key: 'warehouseName', label: '发货仓库' },
              { key: 'unitPrice', label: '单价(元)', align: 'right' },
              { key: 'lineAmountYuan', label: '小计(元)', align: 'right' },
              { key: 'priceSource', label: '价格来源' },
              ...(resolvedLines.some(l => l.remark) ? [{ key: 'remark', label: '明细备注' }] : []),
            ],
            rows: resolvedLines.map((line, index) => ({
              ...line, productCode: payload.items[index].productCode,
              warehouseId: payload.items[index].warehouseId, warehouseName: payload.items[index].warehouseName,
            })),
          },
          alerts: inspectionAlerts(habitRes).map(a => ({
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
            title: '销售订单',
            remark: payload.remark || '',
            counterpartyLabel: '客户',
            counterpartyName: customer?.name || '',
            warehouseName: warehouseSummary,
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
          // 旧卡未展示备注、商品编码等信息，即使写入内容相同也需先刷新再确认。
          preflightHash: computePreflightHash({ payload, totalCents, previewVersion: 2 }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/sale/', preflightData.payload, { requestKey });
      },
      ...documentVerification({ endpoint: '/api/sale', route: id => '/sale/' + id, nestedOrder: true, fields: ['totalAmount'] }),
    },

    {
      name: 'sale.reserve',
      effect: { verb: '预占', object: '销售订单库存' },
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
              productCode: simItem?.productCode || '',
              unit: simItem?.unit || '',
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
              productCode: simItem.productCode || '',
              unit: simItem.unit || '',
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
              { key: 'productCode', label: '商品编码' },
              { key: 'itemId', label: '销售明细编号' },
              { key: 'unit', label: '单位' },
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
            rows: previewRows.map(r => [
              r.itemId, r.productId, r.productCode, r.productName, r.unit, r.warehouseId, r.warehouseName,
              r.requestQty, r.availableQty, r.reserveQty, r.shortageQty,
            ]),
          }),
        };
      },
      async execute(client, args, requestKey, preflightData) {
        return client.post(`/api/sale/${Number(args.saleOrderId)}/reserve`, preflightData.payload, { requestKey });
      },
      ...documentVerification({ endpoint: '/api/sale', route: id => '/sale/' + id, existingOrder: true }),
    },
  ];
}
