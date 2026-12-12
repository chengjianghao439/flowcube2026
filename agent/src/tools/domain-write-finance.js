import { validateMoneyCents, toCents, formatYuan, computePreflightHash } from '../guards.js';
import { assertCleanResult } from './domain-write-shared.js';

function todayBeijing() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

export function createFinanceWriteTools() {
  return [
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
