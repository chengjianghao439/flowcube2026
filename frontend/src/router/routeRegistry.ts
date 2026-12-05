import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import * as definitions from './routeDefinitions'
import { hasInboundEditRecoveryForPath } from '@/hooks/useInboundTaskEditRecovery'
export * from './routeDefinitions'

type RouteComponent = LazyExoticComponent<ComponentType>
type RouteComponentLoader = () => Promise<{ default: ComponentType }>
export type RouteRegistryEntry = definitions.RouteRegistryEntry & { component: RouteComponent }
export type AuthenticationRouteEntry = definitions.AuthenticationRouteEntry & { component: RouteComponent }
export type RoutePatternEntry = definitions.RoutePatternEntry & { component: RouteComponent }

// 仅 ERP 渲染入口加载页面；工作区元数据不再把所有页面带入 PDA。
const componentLoaders: Record<definitions.RouteComponentKey, RouteComponentLoader> = {
  HrPayrollPage: () => import('@/pages/hr/payroll'),
  WarehouseShippingPage: () => import('@/pages/warehouse-shipping'),
  SupplierRefundPage: () => import('@/pages/supplier-refunds'),
  SupplierRefundCreatePage: () => import('@/pages/supplier-refunds/CreateRefundPage'),
  RefundRecoveryPage: () => import('@/pages/supplier-refunds/RefundRecoveryPage'),
  HandlingScrapPage: () => import('@/pages/disposal/HandlingScrapPage'),
  DisposalRecoveryPage: () => import('@/pages/disposal/DisposalRecoveryPage'),
  RepeatSaleRecoveryPage: () => import('@/pages/sale/RepeatSaleRecoveryPage'),
  AssistantPage: () => import('@/pages/assistant'),
  KnowledgePage: () => import('@/pages/knowledge'),
  DashboardPage: () => import('@/pages/dashboard'),
  SalePage: () => import('@/pages/sale'),
  SaleFormPage: () => import('@/pages/sale/form'),
  PurchasePage: () => import('@/pages/purchase'),
  PurchaseFormPage: () => import('@/pages/purchase/form'),
  ProductPage: () => import('@/pages/products'),
  KitsPage: () => import('@/pages/kits'),
  PriceChangePage: () => import('@/pages/price-change'),
  ProductFormPage: () => import('@/pages/products/form'),
  CategoryPage: () => import('@/pages/categories'),
  WarehouseStructurePage: () => import('@/pages/warehouse-structure'),
  InventoryPage: () => import('@/pages/inventory'),
  InventoryTracePage: () => import('@/pages/inventory/trace'),
  PlasticBoxesPage: () => import('@/pages/plastic-boxes'),
  StockcheckPage: () => import('@/pages/stockcheck'),
  AbcClassPage: () => import('@/pages/stockcheck/abc'),
  DisposalPage: () => import('@/pages/disposal'),
  ProcurementPlanListPage: () => import('@/pages/procurement'),
  ProcurementPlanDetailPage: () => import('@/pages/procurement/detail'),
  TransferPage: () => import('@/pages/transfer'),
  TransferFormPage: () => import('@/pages/transfer/form'),
  InboundTasksPage: () => import('@/pages/inbound-tasks'),
  InboundTaskCreatePage: () => import('@/pages/inbound-tasks/create'),
  InboundTaskEditPage: () => import('@/pages/inbound-tasks/edit'),
  InboundTaskDetailPage: () => import('@/pages/inbound-tasks/detail'),
  PickingWavesPage: () => import('@/pages/picking-waves'),
  CustomersPage: () => import('@/pages/customers'),
  CarriersPage: () => import('@/pages/carriers'),
  CarrierAccountsPage: () => import('@/pages/carrier-accounts'),
  LogisticsPage: () => import('@/pages/logistics'),
  LogisticsDetailPage: () => import('@/pages/logistics/detail'),
  FreightReconciliationPage: () => import('@/pages/logistics/freight-reconciliation'),
  SuppliersPage: () => import('@/pages/suppliers'),
  ReturnsPage: () => import('@/pages/returns'),
  PurchaseReturnFormPage: () => import('@/pages/returns/purchase/form'),
  SaleReturnFormPage: () => import('@/pages/returns/sale/form'),
  PartyLedgerPage: () => import('@/pages/payments/party-ledger'),
  PayablePage: () => import('@/pages/payments/payable'),
  ReceivablePage: () => import('@/pages/payments/receivable'),
  UsersPage: () => import('@/pages/users'),
  DepartmentsPage: () => import('@/pages/departments'),
  ApprovalFlowsPage: () => import('@/pages/approvals/flows'),
  ApprovalPendingPage: () => import('@/pages/approvals/pending'),
  PermissionsPage: () => import('@/pages/permissions'),
  CompanyInfoPage: () => import('@/pages/settings/company'),
  SettingsPage: () => import('@/pages/settings'),
  BarcodePrintQueryPage: () => import('@/pages/settings/barcode-print-query'),
  OplogsPage: () => import('@/pages/oplogs'),
  ReportsPage: () => import('@/pages/reports'),
  RoleWorkbenchPage: () => import('@/pages/reports/role-workbench'),
  FinanceDashboardPage: () => import('@/pages/finance/dashboard'),
  FinanceAccountsPage: () => import('@/pages/finance/accounts'),
  FinanceTransactionsPage: () => import('@/pages/finance/transactions'),
  ExpenseClaimsPage: () => import('@/pages/finance/expenses'),
  ExpenseCategoriesPage: () => import('@/pages/finance/expense-categories'),
  AcctAccountsPage: () => import('@/pages/accounting/accounts'),
  AcctVouchersPage: () => import('@/pages/accounting/vouchers'),
  AcctLedgerPage: () => import('@/pages/accounting/ledger'),
  AcctReportsPage: () => import('@/pages/accounting/reports'),
  AcctInvoicesPage: () => import('@/pages/accounting/invoices'),
  InvoiceTrackingPage: () => import('@/pages/accounting/invoices/InvoiceTrackingPage'),
  RefundsPage: () => import('@/pages/refunds'),
  CreditOverridesPage: () => import('@/pages/credit-overrides'),
  AcctPeriodsPage: () => import('@/pages/accounting/periods'),
  AcctBackfillsPage: () => import('@/pages/accounting/backfills'),
  AcctConsolidationPage: () => import('@/pages/accounting/consolidation'),
  AcctTaxPage: () => import('@/pages/accounting/tax'),
  FixedAssetsPage: () => import('@/pages/fixed-assets'),
  AvgCostReconciliationPage: () => import('@/pages/reports/avg-cost-reconciliation'),
  ReconciliationPayablePage: () => import('@/pages/reports/reconciliation-payable'),
  ReconciliationReceivablePage: () => import('@/pages/reports/reconciliation-receivable'),
  ProfitAnalysisPage: () => import('@/pages/reports/profit-analysis'),
  KpiPage: () => import('@/pages/reports/kpi'),
  ReplenishmentPage: () => import('@/pages/reports/replenishment'),
  InventoryAgingPage: () => import('@/pages/reports/inventory-aging'),
  WavePerformancePage: () => import('@/pages/reports/wave-performance'),
  PdaAnomalyPage: () => import('@/pages/reports/pda-anomaly'),
  WarehouseOpsPage: () => import('@/pages/reports/warehouse-ops'),
  PrintTemplatesPage: () => import('@/pages/settings/print-templates'),
  PrintTemplateEditorPage: () => import('@/pages/settings/print-templates/editor'),
  PrintersPage: () => import('@/pages/settings/printers'),
  PdaDevicesPage: () => import('@/pages/settings/pda-devices'),
  PortalStatementsPage: () => import('@/pages/portal/statements'),
}

const components = Object.fromEntries(
  (Object.entries(componentLoaders) as [definitions.RouteComponentKey, RouteComponentLoader][])
    .map(([key, loader]) => [key, lazy(loader)])
) as Record<definitions.RouteComponentKey, RouteComponent>

export const routeRegistry: RouteRegistryEntry[] = definitions.routeRegistry.map(entry => ({ ...entry, component: components[entry.componentKey] }))
export const routePatterns: RoutePatternEntry[] = definitions.routePatterns.map(entry => ({ ...entry, component: components[entry.componentKey] }))
export const authenticationRoutes: AuthenticationRouteEntry[] = definitions.authenticationRoutes.map(entry => ({ ...entry, component: components[entry.componentKey] }))
const authenticationByPath = new Map(authenticationRoutes.map(entry => [entry.path, entry]))
const byPath = new Map(routeRegistry.map(entry => [entry.path, entry]))
export function getRouteByPath(path: string): RouteRegistryEntry | undefined { return byPath.get(path) }
export function getRoutePatternByPath(path: string): RoutePatternEntry | undefined { return routePatterns.find(entry => entry.pattern.test(path)) }

export function resolveRouteComponent(path: string): RouteComponent | undefined {
  return getRouteByPath(path)?.component ?? authenticationByPath.get(path)?.component ?? getRoutePatternByPath(path)?.component
}

export function resolveRouteComponentKey(rawPath: string): definitions.RouteComponentKey | undefined {
  const path = rawPath.split(/[?#]/)[0]
  return getRouteByPath(path)?.componentKey ?? authenticationByPath.get(path)?.componentKey ?? getRoutePatternByPath(path)?.componentKey
}

/** 构造幂等的路由分包预加载函数；加载失败时静默清理缓存以便后续重试。 */
export function createRouteComponentPreloader<K extends string>(
  loaders: Record<K, () => Promise<unknown>>,
  resolveKey: (path: string) => K | undefined,
) {
  const inFlightOrDone = new Map<K, Promise<void>>()
  return function preload(rawPath: string): Promise<void> {
    const key = resolveKey(rawPath)
    if (!key) return Promise.resolve()
    const existing = inFlightOrDone.get(key)
    if (existing) return existing
    const loader = loaders[key]
    if (!loader) return Promise.resolve()
    const task = Promise.resolve()
      .then(() => loader())
      .then(() => undefined)
      .catch(() => {
        inFlightOrDone.delete(key)
      })
    inFlightOrDone.set(key, task)
    return task
  }
}

export const preloadRouteComponent = createRouteComponentPreloader(componentLoaders, resolveRouteComponentKey)

/** 编辑权限声明保持不变；完整本人原请求只解除恢复壳的入口拦截。 */
export function resolveRoutePermission(path: string) {
  return hasInboundEditRecoveryForPath(path) ? undefined : definitions.resolveRoutePermission(path)
}
