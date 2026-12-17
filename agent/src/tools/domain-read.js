// Tier-2 按需解锁的扩展只读原语（通过 tools.discover 按需装载，不常驻污染上下文）。
import { qs } from './core-read.js';
import { EXPORT_ALLOWLIST, assertToolActionAuthorized } from './action-permissions.js';

const clampPageSize = (v, def = 20, max = 50) => Math.min(Math.max(Number(v) || def, 1), max);

function resolveEffectiveCompanyId(explicitCompanyId, client, actor) {
  const raw = Number(explicitCompanyId ?? client?.companyId ?? actor?.companyId ?? 1);
  return Number.isInteger(raw) && raw > 0 ? raw : 1;
}

export function createDomainReadTools() {
  return [
    {
      name: 'accounting.query',
      label: '发票与开票台账只读查询',
      domain: 'accounting',
      tier: 'extended',
      riskTier: 'R0',
      keywords: ['发票', '进项', '销项', '开票', '收票', '税额'],
      description: '用 invoices 查询发票台账，可传 companyId 指定账套。按开票日期筛选，返回的 invoiceDate 时间戳按北京时间换算日期。默认含进项、销项和红冲。仅返回当前页，汇总时需查全各页并区分票种和红冲状态。原总账、凭证、期末结账和税务申报模块已退役，仅保留轻量发票工作台。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['invoices'],
          },
          companyId: { type: 'integer', description: '可选账套 ID（省略时默认使用当前所选账套）' },
          keyword: { type: 'string' },
          startDate: { type: 'string', description: '开票日期起（含当天），YYYY-MM-DD，可单独传入' },
          endDate: { type: 'string', description: '开票日期止（含当天），YYYY-MM-DD，可单独传入' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, companyId, keyword, startDate, endDate, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 30, 100);
        const effectiveCompanyId = resolveEffectiveCompanyId(companyId, client, actor);
        const opts = { companyId: effectiveCompanyId };
        assertToolActionAuthorized(actor, 'accounting.query', { action });
        if (action !== 'invoices') {
          throw new Error(`不支持或已下线的会计查询：${action}（当前仅支持 invoices 发票查询）`);
        }
        const data = await client.get(`/api/accounting/invoices?${qs({ keyword, startDate, endDate, page, pageSize })}`, opts);
        return { action, companyId: effectiveCompanyId, data, asOf: new Date().toISOString() };
      },
    },

    {
      name: 'operations.extended_query',
      label: '扩展业务域只读查询（报废/拣货波次/HR/调价/授信特批/操作日志/套件）',
      domain: 'operations',
      tier: 'extended',
      riskTier: 'R0',
      keywords: ['报废', '滞销处置', '波次', '拣货波次', '人事', '员工', '工资', '薪酬', '操作日志', '审计日志', '调价', '授信特批', '套件'],
      description: '按需查询长尾业务模块：disposals（滞销/库存处置）、picking_waves（拣货波次）、hr_employees（员工档案）、hr_payroll（工资单）、oplogs（操作审计日志）、price_changes（调价申请）、credit_overrides（授信特批记录）、kits（组合套件）。',
      parameters: {
        type: 'object',
        properties: {
          resource: {
            type: 'string',
            enum: ['disposals', 'picking_waves', 'hr_employees', 'hr_payroll', 'oplogs', 'price_changes', 'credit_overrides', 'kits'],
          },
          keyword: { type: 'string' },
          warehouseId: { type: 'integer' },
          status: { type: 'string' },
          companyId: { type: 'integer', description: 'HR 可选账套 ID（省略时默认使用当前所选账套）' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['resource'],
      },
      async run(client, args = {}, actor) {
        const { resource, keyword, warehouseId, status, companyId, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 20, 50);
        const effectiveCompanyId = resolveEffectiveCompanyId(companyId, client, actor);
        const companyScoped = ['hr_employees', 'hr_payroll'].includes(resource);
        assertToolActionAuthorized(actor, 'operations.extended_query', { resource });
        const map = {
          disposals: () => client.get(`/api/disposals/?${qs({ keyword, warehouseId, status, page, pageSize })}`),
          picking_waves: () => client.get(`/api/picking-waves/?${qs({ keyword, warehouseId, status, page, pageSize })}`),
          hr_employees: () => client.get(`/api/hr/employees?${qs({ keyword, status, page, pageSize })}`, { companyId: effectiveCompanyId }),
          hr_payroll: () => client.get(`/api/hr/payrolls?${qs({ keyword, status, page, pageSize })}`, { companyId: effectiveCompanyId }),
          oplogs: () => client.get(`/api/oplogs/?${qs({ keyword, page, pageSize })}`),
          price_changes: () => client.get(`/api/price-change/?${qs({ keyword, status, page, pageSize })}`),
          credit_overrides: () => client.get(`/api/credit-overrides/?${qs({ keyword, status, page, pageSize })}`),
          kits: () => client.get(`/api/kits/?${qs({ keyword, page, pageSize })}`),
        };
        const fn = map[resource];
        if (!fn) throw new Error(`不支持的扩展资源：${resource}`);
        return {
          resource,
          ...(companyScoped ? { companyId: effectiveCompanyId } : {}),
          data: await fn(),
          asOf: new Date().toISOString(),
        };
      },
    },

    {
      name: 'sale.reserve_preview',
      label: '销售单试占库预览（零写入）',
      domain: 'sale',
      tier: 'extended',
      riskTier: 'R0',
      requires: 'sale.order.reserve',
      keywords: ['试占库', '占库预览', '预占模拟', 'ATP'],
      description: '对已有草稿或部分占库的销售单执行零写入试占库，查看每行可占数量、缺口与预计到货（ATP）分配。',
      parameters: {
        type: 'object',
        properties: {
          saleOrderId: { type: 'integer', description: '销售单 ID' },
        },
        required: ['saleOrderId'],
      },
      async run(client, { saleOrderId }) {
        return {
          saleOrderId: Number(saleOrderId),
          preview: await client.get(`/api/sale/${Number(saleOrderId)}/reserve-preview`),
          asOf: new Date().toISOString(),
        };
      },
    },

    {
      name: 'export.build_link',
      label: '生成极序正式报表导出下载入口',
      domain: 'export',
      tier: 'extended',
      riskTier: 'R0',
      keywords: ['导出', 'Excel', '下载', '表格导出'],
      description: '根据筛选条件生成极序后端正式导出按钮（仅在白名单内，且前端按权限校验后点击下载）。',
      parameters: {
        type: 'object',
        properties: {
          exportType: { type: 'string', enum: Object.keys(EXPORT_ALLOWLIST) },
          startDate: { type: 'string' },
          endDate: { type: 'string' },
          keyword: { type: 'string' },
          warehouseId: { type: 'integer' },
        },
        required: ['exportType'],
      },
      async run(_client, args = {}, actor) {
        const meta = EXPORT_ALLOWLIST[args.exportType];
        if (!meta) throw new Error(`不支持的导出类型：${args.exportType}`);
        assertToolActionAuthorized(actor, 'export.build_link', { exportType: args.exportType });
        const extra = qs({
          startDate: args.startDate,
          endDate: args.endDate,
          keyword: args.keyword,
          warehouseId: args.warehouseId,
        });
        const sep = meta.path.includes('?') ? '&' : '?';
        const url = extra ? `${meta.path}${sep}${extra}` : meta.path;
        return { label: meta.label, url, permission: meta.perm, format: 'xlsx' };
      },
      toUiBlocks(result) {
        if (!result?.url) return [];
        return [{
          type: 'export_actions',
          items: [{ label: result.label, url: result.url, format: result.format || 'xlsx', permission: result.permission }],
        }];
      },
    },
  ];
}
