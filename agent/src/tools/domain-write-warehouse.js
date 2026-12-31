import { validateQty, computePreflightHash } from '../guards.js';
import { collectWarehouseIds, assertCleanResult, documentVerification, loadOrderProduct } from './domain-write-shared.js';

export function createWarehouseWriteTools() {
  return [
    {
      name: 'transfer.create_draft',
      effect: { verb: '新建', object: '仓库调拨单草稿' },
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
      async preflight(client, args, _actor, { verifyQuantity } = {}) {
        if (Number(args.fromWarehouseId) === Number(args.toWarehouseId)) {
          throw Object.assign(new Error('调出仓库与调入仓库不能相同'), { status: 400 });
        }
        if (!Array.isArray(args.items) || !args.items.length) {
          throw Object.assign(new Error('调拨草稿至少需要一行商品明细'), { status: 400, code: 'INVALID_ITEMS' });
        }
        const warehousesRes = await client.get('/api/warehouses/?page=1&pageSize=100').catch(() => []);
        const warehouses = Array.isArray(warehousesRes) ? warehousesRes : (warehousesRes?.list ?? []);
        const whName = id => warehouses.find(w => Number(w.id) === Number(id))?.name || `仓库#${id}`;
        const rows = [];
        for (const i of args.items || []) {
          const p = await loadOrderProduct(client, i.productId);
          assertCleanResult(validateQty(i.quantity, { allowDecimal: p.allowDecimalQty, label: `商品#${i.productId} 调拨量` }));
          verifyQuantity?.(p, i.quantity);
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
              ...(payload.remark ? [{ label: '备注', value: payload.remark }] : []),
              { label: '商品行数', value: `${rows.length} 行` },
            ],
            table: {
              columns: [
                { key: 'productName', label: '商品' },
                { key: 'productCode', label: '商品编码' },
                { key: 'quantity', label: '调拨数量', align: 'right' },
                { key: 'unit', label: '单位' },
              ],
              rows,
            },
            alerts: [],
          },
          warehouseIdsSnapshot: collectWarehouseIds(payload.fromWarehouseId, payload.toWarehouseId),
          preflightHash: computePreflightHash({ payload, previewVersion: 2 }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/transfer/', preflightData.payload, { requestKey });
      },
      ...documentVerification({ endpoint: '/api/transfer', route: id => '/transfer/' + id }),
    },

    {
      name: 'stockcheck.create_draft',
      effect: { verb: '下发', object: '盘点任务' },
      label: '下发盘点任务到 PDA',
      domain: 'warehouse',
      tier: 'extended',
      riskTier: 'R2',
      requires: 'stockcheck.create',
      idempotencyAction: 'stockcheck.create',
      keywords: ['盘点', '新建盘点单', '库存盘点'],
      description: '仅在员工明确要求下发时准备盘点任务。确认后直接进入进行中并下发本仓 PDA。普通盘点不支持只存草稿，要求保存草稿或意愿不明时先说明并询问，不调用本工具。',
      parameters: {
        type: 'object',
        properties: {
          warehouseId: { type: 'integer' },
          issueToPda: { type: 'boolean', enum: [true], description: '员工已明确要求下发盘点任务时才可为 true' },
          remark: { type: 'string' },
          productIds: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 }, description: '抽盘必须指定商品 ID，全仓盘点时省略' },
        },
        required: ['warehouseId', 'issueToPda'],
      },
      validateProposalArgs(args) {
        if (args.issueToPda !== true) {
          throw Object.assign(new Error('普通盘点无法单独保存草稿。请先问清是否要下发到本仓 PDA。'), {
            status: 400, code: 'STOCKCHECK_ISSUE_REQUIRED',
          });
        }
      },
      async preflight(client, args) {
        if (args.productIds !== undefined && (!Array.isArray(args.productIds) || !args.productIds.length
          || args.productIds.some(id => !Number.isSafeInteger(id) || id < 1))) {
          throw Object.assign(new Error('请列出抽盘商品，范围不明时无法下发盘点。'), {
            status: 400, code: 'STOCKCHECK_PRODUCT_SCOPE_REQUIRED',
          });
        }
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
            title: `下发盘点任务 · ${whName}`,
            actionLabel: '确认下发至 PDA',
            issueToPda: true,
            summaryFields: [
              { label: '盘点仓库', value: whName },
              { label: '盘点范围', value: payload.productIds ? `抽盘商品编号 ${payload.productIds.join('、')}` : '全仓盘点' },
              ...(payload.remark ? [{ label: '备注', value: payload.remark }] : []),
            ],
            alerts: [{
              severity: 'warning',
              title: '确认后立即下发',
              detail: '盘点任务将进入“进行中”，本仓人员可在 PDA 上扫码盘点。普通盘点无法只存草稿。',
            }],
          },
          warehouseIdsSnapshot: collectWarehouseIds(payload.warehouseId),
          // 旧卡标为草稿，必须先刷新为明确的下发预览并再次核对。
          preflightHash: computePreflightHash({ payload, issueToPda: true }),
        };
      },
      async execute(client, _args, requestKey, preflightData) {
        return client.post('/api/stockcheck/', preflightData.payload, { requestKey });
      },
      ...documentVerification({ endpoint: '/api/stockcheck', route: '/stockcheck', numberField: 'checkNo' }),
    },
  ];
}
