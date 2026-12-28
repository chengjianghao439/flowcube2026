/**
 * 前端 React Query 缓存键集中工厂与实时口径常量。
 *
 * 约定：
 * - 根前缀与既有 `useInvalidate` 完全对齐，避免漏刷新或过度失效；
 * - 库存、容器、预占/ATP 预览等强实时数据统一使用 `INVENTORY_STALE_TIME`（0ms），
 *   不继承全局 5 分钟 `staleTime`。
 */

export const INVENTORY_STALE_TIME = 0

export const queryKeys = {
  inventory: {
    overviewRoot: ['inventory-overview'] as const,
    overview: (params: unknown) => ['inventory-overview', params] as const,
    logsRoot: ['inventory-logs'] as const,
    logs: (params: unknown) => ['inventory-logs', params] as const,
    containersRoot: ['inventory-containers'] as const,
    containers: (productId: number | null, warehouseId: number | null) =>
      ['inventory-containers', productId, warehouseId] as const,
  },
  sale: {
    all: ['sale'] as const,
    list: (params: object, summary = false) => ['sale', params, summary] as const,
    detail: (id: number) => ['sale', id] as const,
    scopedDetail: (id: number, companyId: number, canViewInvoices: boolean) =>
      canViewInvoices ? ['sale', id, 'company', companyId, true] as const : ['sale', id] as const,
    reservePreview: (id: number) => ['sale-reserve-preview', id] as const,
  },
  purchase: {
    all: ['purchase'] as const,
    list: (params: object) => ['purchase', params] as const,
    detail: (id: number) => ['purchase', id] as const,
  },
  payments: {
    all: ['payments'] as const,
    receipts: ['payment-receipts'] as const,
    entries: (id: number | undefined) => ['payment-entries', id] as const,
  },
  hr: {
    employeesRoot: ['hr-employees'] as const,
    payrollsRoot: ['hr-payrolls'] as const,
    payrollDetail: (id: number | null) => ['hr-payroll-detail', id] as const,
  },
} as const
