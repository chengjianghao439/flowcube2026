import { validateQty, computePreflightHash } from '../guards.js';
import { collectWarehouseIds, assertCleanResult } from './domain-write-shared.js';

export function createWarehouseWriteTools() {
  return [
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
  ];
}
