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
      label: '会计核算与财务报表查询（支持多账套）',
      domain: 'accounting',
      tier: 'extended',
      riskTier: 'R0',
      keywords: ['会计', '凭证', '科目', '总账', '试算平衡', '利润表', '资产负债表', '现金流量表', '发票', '税务', '账期', '账套', '结账状态'],
      description: '查询会计核算数据（支持传入 companyId 切换多账套）：companies（账套列表）、accounts（科目表）、vouchers（凭证列表）、voucher_reconciliation（凭证对账）、trial_balance（试算平衡表）、account_ledger（科目明细账）、income_statement（利润表）、balance_sheet（资产负债表）、cash_flow（现金流量表）、periods（会计期间及结账状态）、invoices（发票列表）、tax_vat（增值税）、tax_income（企业所得税）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['companies', 'accounts', 'vouchers', 'voucher_reconciliation', 'trial_balance', 'account_ledger', 'income_statement', 'balance_sheet', 'cash_flow', 'periods', 'invoices', 'tax_vat', 'tax_income'],
          },
          companyId: { type: 'integer', description: '可选账套 ID（省略时默认使用当前所选账套）' },
          period: { type: 'string', description: '会计期间 YYYYMM，如 202611' },
          accountId: { type: 'integer', description: 'account_ledger 时必填' },
          keyword: { type: 'string' },
          startDate: { type: 'string' },
          endDate: { type: 'string' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['action'],
      },
      async run(client, args = {}, actor) {
        const { action, companyId, period, accountId, keyword, startDate, endDate, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 30, 100);
        const effectiveCompanyId = resolveEffectiveCompanyId(companyId, client, actor);
        const opts = { companyId: effectiveCompanyId };
        assertToolActionAuthorized(actor, 'accounting.query', { action });
        const map = {
          companies: () => client.get('/api/accounting/companies', opts),
          accounts: () => client.get('/api/accounting/accounts/flat', opts),
          vouchers: () => client.get(`/api/accounting/vouchers?${qs({ period, keyword, startDate, endDate, page, pageSize })}`, opts),
          voucher_reconciliation: () => client.get(`/api/accounting/vouchers/reconciliation?${qs({ period })}`, opts),
          trial_balance: () => client.get(`/api/accounting/ledger/trial-balance?${qs({ period })}`, opts),
          account_ledger: () => {
            if (!accountId) throw new Error('account_ledger 需要 accountId');
            return client.get(`/api/accounting/ledger/account/${Number(accountId)}?${qs({ period, startDate, endDate })}`, opts);
          },
          income_statement: () => client.get(`/api/accounting/reports/income?${qs({ period })}`, opts),
          balance_sheet: () => client.get(`/api/accounting/reports/balance-sheet?${qs({ period })}`, opts),
          cash_flow: () => client.get(`/api/accounting/reports/cash-flow?${qs({ period })}`, opts),
          periods: () => client.get('/api/accounting/periods', opts),
          invoices: () => client.get(`/api/accounting/invoices?${qs({ keyword, startDate, endDate, page, pageSize })}`, opts),
          tax_vat: () => client.get(`/api/accounting/tax/vat?${qs({ period })}`, opts),
          tax_income: () => client.get(`/api/accounting/tax/income?${qs({ period })}`, opts),
        };
        const fn = map[action];
        if (!fn) throw new Error(`不支持的会计查询：${action}`);
        return { action, companyId: effectiveCompanyId, data: await fn(), asOf: new Date().toISOString() };
      },
    },

    {
      name: 'operations.extended_query',
      label: '扩展业务域只读查询（报废/拣货波次/固定资产/HR/调价/授信特批/操作日志）',
      domain: 'operations',
      tier: 'extended',
      riskTier: 'R0',
      keywords: ['报废', '滞销处置', '波次', '拣货波次', '固定资产', '人事', '员工', '工资', '薪酬', '操作日志', '审计日志', '调价', '授信特批', '套件'],
      description: '按需查询长尾业务模块：disposals（滞销/库存处置）、picking_waves（拣货波次）、fixed_assets（固定资产）、hr_employees（员工档案）、hr_payroll（工资单）、oplogs（操作审计日志）、price_changes（调价申请）、credit_overrides（授信特批记录）、kits（组合套件）。',
      parameters: {
        type: 'object',
        properties: {
          resource: {
            type: 'string',
            enum: ['disposals', 'picking_waves', 'fixed_assets', 'hr_employees', 'hr_payroll', 'oplogs', 'price_changes', 'credit_overrides', 'kits'],
          },
          keyword: { type: 'string' },
          warehouseId: { type: 'integer' },
          status: { type: 'string' },
          companyId: { type: 'integer', description: 'fixed_assets 可选账套 ID' },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
        },
        required: ['resource'],
      },
      async run(client, args = {}, actor) {
        const { resource, keyword, warehouseId, status, companyId, page = 1 } = args;
        const pageSize = clampPageSize(args.pageSize, 20, 50);
        const effectiveCompanyId = resolveEffectiveCompanyId(companyId, client, actor);
        const companyScoped = ['fixed_assets', 'hr_employees', 'hr_payroll'].includes(resource);
        assertToolActionAuthorized(actor, 'operations.extended_query', { resource });
        const map = {
          disposals: () => client.get(`/api/disposals/?${qs({ keyword, warehouseId, status, page, pageSize })}`),
          picking_waves: () => client.get(`/api/picking-waves/?${qs({ keyword, warehouseId, status, page, pageSize })}`),
          fixed_assets: () => client.get(`/api/fixed-assets/?${qs({ keyword, status, page, pageSize })}`, { companyId: effectiveCompanyId }),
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
