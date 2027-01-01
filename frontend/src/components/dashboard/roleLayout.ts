import type { PermissionRequirement } from '@/lib/permissions'

export type DashboardCan = (requirement: PermissionRequirement) => boolean

const sales = ['board-sales-actions', 'board-alerts', 'list-pending-approvals']
const purchase = ['board-incoming', 'board-sales-actions', 'board-business-risk', 'list-pending-approvals']
const warehouse = ['board-warehouse', 'board-alerts', 'board-checks', 'list-pending-approvals']
const inventory = ['board-checks', 'board-business-risk', 'board-alerts']
const finance = ['chart-receivable-due', 'list-pay-top', 'list-pending-approvals', 'chart-account-balance']
const management = ['board-workbench', 'board-business-risk', 'list-pending-approvals', 'chart-sale-trend']

// 岗位编码只决定优先顺序。系统岗位也可能被调权，最终逐卡校验。
const byRole = new Map<string, string[]>([
  ['admin', management], ['warehouse', warehouse], ['warehouse_manager', warehouse],
  ['preset_warehouse_operator', warehouse], ['preset_warehouse_reviewer', warehouse],
  ['preset_stock_controller', inventory], ['purchaser', purchase], ['preset_purchase_manager', purchase],
  ['sales', sales], ['preset_sales_manager', [...sales, 'board-business-risk']],
  ['preset_customer_service', sales], ['preset_finance_specialist', finance],
  ['preset_accountant', ['chart-receivable-due', 'list-pay-top', 'chart-aging', 'chart-account-balance']],
  ['viewer', ['board-sales-actions', 'board-incoming', 'board-business-risk', 'board-alerts']],
])

export function recommendedIds(code: string, roleId: number | undefined, allowed: (id: string) => boolean) {
  const preset = roleId === 1 ? management : byRole.get(code)
  const preferred = preset?.filter(allowed) ?? []
  // 自建岗位、旧会话或原岗位失去业务权限时，从仍能访问的业务推导。
  if (preferred.length && preferred.some(id => !['list-pending-approvals', 'board-business-risk', 'board-alerts'].includes(id))) {
    return preferred
  }
  const choices = [
    'board-incoming',
    'board-sales-actions', 'chart-receivable-due', 'list-pay-top', 'board-warehouse', 'board-checks',
    'board-workbench', 'list-pending-approvals', 'board-alerts', 'chart-account-balance',
    ...(!allowed('chart-receivable-due') ? ['board-business-risk'] : []),
  ]
  return choices.filter(allowed).slice(0, 4)
}
