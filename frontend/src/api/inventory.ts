import type { AxiosRequestConfig } from 'axios'
import type { ProcurementSupply } from './procurement-supply'
import { payloadClient as apiClient } from './client'
import { pendingPage } from './pendingLabelPages'
import { inventoryLogQuantity } from '@/lib/inventoryLogQuantity'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData, QueryParams } from '@/types'
import type { InventoryLog, StockChangeParams, InventoryOverviewParams, InventoryOverviewResult, InventoryContainer } from '@/types/inventory'
import type { InventoryReservationParams, InventoryReservationsResult } from '@/types/inventory'
import type { InventoryReservationSnapshotParams, InventoryReservationSnapshotResult } from '@/types/inventory'

export const getInventoryReservationsApi = (params: InventoryReservationParams, config?: AxiosRequestConfig) =>
  apiClient.get<InventoryReservationsResult>('/inventory/reservations', { ...config, params, listMode: 'paged', skipGlobalError: true })

export const getInventoryReservationSnapshotApi = (params: InventoryReservationSnapshotParams, config?: AxiosRequestConfig) =>
  apiClient.get<InventoryReservationSnapshotResult>('/inventory/reservations', { ...config, params: { ...params, readMode: 'snapshot' }, listMode: 'paged', skipGlobalError: true })

export const getLogsApi     = async (p: QueryParams, signal?: AbortSignal) => apiClient.get<PaginatedData<InventoryLog>>('/inventory/logs', { params: p, signal })

interface StockCorrectionRow { productId: number; warehouseId: number; before: number; after: number }
export interface StockCorrectionReceipt {
  ok: boolean
  fixed: number
  total: number
  reservedFixed: number
  affectedDimensions: number
  rows: StockCorrectionRow[]
  reservedRows: StockCorrectionRow[]
}

// 只提交操作员已确认的版本。超时后以新对账为准，不能自动重放。
export async function resyncStockApi(reviewVersion: string, config?: AxiosRequestConfig) {
  if (typeof reviewVersion !== 'string' || !/^[a-f0-9]{64}$/.test(reviewVersion)) throw Error('对账版本无效，请重新核对')
  return apiClient.post<StockCorrectionReceipt>('/inventory/resync-stock', { reviewVersion }, {
    ...config, automaticReplay: false, skipGlobalError: true,
  })
}

// 手动出库是 changeStock 唯一还活着的分支（inbound/adjust 后端已 403 关闭，见
// inventory.service.js 的 type !== 2 分支），其幂等键由后端 extractRequestKey 消费，
// 故此处必须带 X-Request-Key，否则网络重试会重复扣减容器库存（2026-09-26 一致性审查 · 任务 4）。
export const outboundApi    = async (d: StockChangeParams, requestKey?: string, config?: AxiosRequestConfig) =>
  apiClient.post<unknown>('/inventory/outbound', d, { ...config, ...(requestKey ? { headers: { ...config?.headers, ...withRequestKeyHeaders(requestKey) } } : {}) })

export const getInventoryOverviewApi = async (p: InventoryOverviewParams, signal?: AbortSignal) =>
  apiClient.get<InventoryOverviewResult>('/inventory/overview', { params: p, signal })

export const getInventoryContainersApi = async (productId: number, warehouseId: number | null) =>
  apiClient.get<InventoryContainer[]>('/inventory/containers', {
    params: { productId, ...(warehouseId ? { warehouseId } : {}) },
  })

export interface ContainerLogItem {
  qty: number
  type: number
  moveType: number | null
  moveTypeName: string | null
  remark: string | null
  refType: string | null
  refNo: string | null
  operatorName: string | null
  productName: string | null
  createdAt: string
}

/** 单容器流水（库存条码/散件盒通用），个体条码的追溯时间线 */
export const getContainerLogsApi = async (containerId: number) => {
  const logs = await apiClient.get<ContainerLogItem[]>(`/inventory/containers/${containerId}/logs`)
  return logs.map(log => {
    const qty = inventoryLogQuantity(log.type, log.qty)
    return log.qty === qty ? log : { ...log, qty }
  })
}

export const getContainerByBarcodeApi = async (barcode: string, config?: Parameters<typeof apiClient.get>[1]) =>
  apiClient.get<{
    containerId: number; barcode: string; productId: number; productCode: string
    productName: string; productBarcode?: string | null; warehouseId: number; warehouseName: string
    allowDecimalQty?: boolean | null
    locationId: number | null; locationCode: string | null
    remainingQty: number; unit: string
    containerKind?: 'inventory' | 'plastic_box'
    containerStatus?: 'waiting_putaway' | 'stored' | 'empty'
    lockedByTaskId?: number | null   // 非空=已被拣货任务锁定，不可拆分（拆分须在拣货前完成）
    lockedByTaskNo?: string | null
    individual?: boolean             // 单件库存条码（一件一码）：不可拆分/并货
    inboundTaskId?: number | null
    transferOrderId?: number | null
    sourceType?: string | null
    sourceRefId?: number | null
  }>(`/inventory/containers/barcode/${encodeURIComponent(barcode)}`, config)

export interface InventoryProductByBarcode {
  productId: number
  productCode: string
  productName: string
  productBarcode: string | null
  unit: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
}

/** PDA 按商品条码/编码查询商品（供库内移库双扫核验使用） */
export const getInventoryProductByBarcodeApi = async (
  barcode: string,
  config?: AxiosRequestConfig,
) =>
  apiClient.get<InventoryProductByBarcode>(
    `/inventory/product-by-barcode/${encodeURIComponent(barcode)}`,
    {
      ...config,
      skipGlobalError: true,
      headers: { ...config?.headers, 'X-Client': 'pda' },
    },
  )

// ─── PDA 只读库存查询（无副作用）──────────────────────────────────────────

export interface InventoryPageParams { page: number; pageSize: number }
export interface InventoryContainerPage extends InventoryPageParams { total: number }
export interface InventoryUnitTotal {
  unit: string | null
  containerCount: number
  skuCount: number
  totalQty: number | null
}
export interface InventoryPlaceSummary {
  containerCount: number
  skuCount: number
  totalQty: number | null
  unitTotals?: InventoryUnitTotal[]
}

export const inventoryFirstPage: InventoryPageParams = Object.freeze({ page: 1, pageSize: 10 })

export interface InventoryQueryContainer {
  containerId: number
  barcode: string
  productId: number
  productCode: string
  productName: string
  warehouseId: number
  warehouseName: string
  locationId: number | null
  locationCode: string | null
  remainingQty: number
  unit: string | null
  containerKind: 'inventory' | 'plastic_box'
  containerStatus: 'waiting_putaway' | 'stored' | 'empty'
  /** 旧服务缺省。查询页只展示调拨在途状态，不读取调拨单号。 */
  inTransit?: boolean
  individual: boolean
  locked?: boolean
  lockedByTaskId: number | null
  lockedByTaskNo: string | null
  isLegacy?: boolean
  remark?: string | null
  productBindings?: InventoryProductBindingSummary[]
}

export const queryInventoryByBarcodeApi = async (barcode: string, signal?: AbortSignal) =>
  apiClient.get<InventoryQueryContainer[]>(`/inventory/query-by-barcode`, {
    params: { barcode }, signal,
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })

export interface InventoryLocationQueryResult {
  location: {
    id: number
    code: string
    barcode: string | null
    warehouseId: number
    warehouseName: string
    status: number
  }
  summary: InventoryPlaceSummary
  containerPage?: InventoryContainerPage
  containers: InventoryQueryContainer[]
}

export const queryInventoryByLocationApi = async (
  code: string, signal?: AbortSignal, paging = inventoryFirstPage, config?: AxiosRequestConfig,
) =>
  apiClient.get<InventoryLocationQueryResult>('/inventory/query-by-location', {
    ...config, params: { code, ...paging }, signal, listMode: 'paged',
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })

export interface InventoryProductBindingSummary {
  id: number
  warehouseId?: number
  warehouseName?: string | null
  rackId: number
  rackCode: string | null
  rackName: string | null
  rackBarcode?: string | null
  locationId: number | null
  locationCode: string | null
  isPrimary: boolean
}

export interface ProductInventoryContainer {
  containerId: number
  barcode: string
  warehouseId: number
  warehouseName: string
  locationCode: string | null
  remainingQty: number
  containerKind: 'inventory' | 'plastic_box'
  individual: boolean
  locked?: boolean
  lockedByTaskId: number | null
  lockedByTaskNo: string | null
}

export interface ProductInventoryQueryGroup {
  productId: number
  productCode: string
  productName: string
  productBarcode?: string | null
  unit: string | null
  articleNumber: string | null
  spec: string | null
  color: string | null
  totalQty: number
  availableQty: number
  lockedQty: number
  bindings: InventoryProductBindingSummary[]
  containerPage?: InventoryContainerPage
  hasMoreProducts?: boolean
  containers: ProductInventoryContainer[]
}

export interface InventoryRackQueryResult {
  rack: {
    id: number
    code: string
    name: string
    barcode: string | null
    zone: string
    warehouseId: number
    warehouseName: string
    activeLocationCount: number
  }
  summary: InventoryPlaceSummary & { bindingCount: number }
  containerPage?: InventoryContainerPage
  bindings: Array<{
    id: number
    productId: number
    productCode: string | null
    productName: string | null
    articleNumber: string | null
    spec: string | null
    color: string | null
    unit: string | null
    locationId: number | null
    locationCode: string | null
    isPrimary: boolean
  }>
  containers: InventoryQueryContainer[]
}

export const queryInventoryByProductKeywordApi = async (keyword: string, signal?: AbortSignal) =>
  apiClient.get<ProductInventoryQueryGroup[]>('/inventory/query-by-product', {
    params: { keyword, ...inventoryFirstPage }, signal, listMode: 'paged',
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })

export const queryInventoryProductPageApi = async (productId: number, paging: InventoryPageParams, signal: AbortSignal) =>
  apiClient.get<ProductInventoryQueryGroup | []>('/inventory/query-by-product', {
    params: { productId, ...paging }, signal, listMode: 'paged',
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })

export const queryInventoryByRackApi = async (code: string, signal?: AbortSignal, paging = inventoryFirstPage) =>
  apiClient.get<InventoryRackQueryResult>('/inventory/query-by-rack', {
    params: { code, ...paging }, signal, listMode: 'paged',
    skipGlobalError: true,
    headers: { 'X-Client': 'pda' },
  })

export interface AssignContainerLocationResult {
  containerId: number
  barcode: string
  locationCode: string
}

/** PDA 库内移库：将已上架的 ACTIVE 容器调整到同仓新库位（不改变库存数量） */
export const assignContainerLocationApi = async (
  containerId: number,
  locationId: number,
  config?: AxiosRequestConfig,
) =>
  apiClient.put<AssignContainerLocationResult>(
    `/inventory/containers/${containerId}/location`,
    { locationId },
    {
      ...config,
      skipGlobalError: true,
      headers: { ...config?.headers, 'X-Client': 'pda' },
    },
  )

export interface BatchMoveContainersBody {
  containerIds: number[]
  locationId: number
  productId?: number
}

export interface BatchMoveContainersResult {
  locationId: number
  locationCode: string
  movedCount: number
  containers: Array<{
    containerId: number
    barcode: string
    fromLocationId: number | null
  }>
}

/** PDA 批量同仓移库（移前核验 + 移后复核通过后单事务原子更新库位） */
export const batchMoveContainersApi = async (
  body: BatchMoveContainersBody,
  requestKey?: string,
  config?: AxiosRequestConfig,
) =>
  apiClient.post<BatchMoveContainersResult>(
    '/inventory/containers/batch-move',
    body,
    {
      ...config,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        'X-Client': 'pda',
        ...(requestKey ? withRequestKeyHeaders(requestKey) : {}),
      },
    },
  )

export interface SplitContainerResult {
  sourceContainerId: number
  sourceBarcode: string
  sourceRemainingAfter: number
  newContainerId: number
  newBarcode: string
  newContainerKind?: 'inventory' | 'plastic_box'
  productId: number
  warehouseId: number
  targetContainerId?: number
  targetBarcode?: string
  targetQtyAfter?: number
  remainderContainerId?: number | null
  remainderBarcode?: string | null
  remainderQty?: number
  pendingConfirmContainers?: Array<{
    containerId: number
    barcode: string
    qty: number
    containerKind: 'inventory' | 'plastic_box'
    isRemainder?: boolean
  }>
  printJobId?: number | null
  sourcePrintJobId?: number | null
  remainderPrintJobId?: number | null
  printJobIds?: number[]
  noPrinterCount?: number
  renderFailedCount?: number
}

export interface SplitContainerBody { qty: number; remark?: string; printLabel?: boolean; targetContainerId?: number }
export const splitContainerApi = async (
  containerId: number,
  body: SplitContainerBody,
  requestKey?: string,
  _client?: 'pda',
  config?: import('axios').AxiosRequestConfig,
) =>
  apiClient.post<SplitContainerResult>(`/inventory/containers/${containerId}/split`, body, { ...config, skipGlobalError: true,
    headers: { ...config?.headers, ...(requestKey ? { 'X-Request-Key': requestKey } : {}), 'X-Client': 'pda' },
  })

export interface SplitContainerCasesBody {
  perBoxQty?: number
  boxCount?: number
  items?: number[]
  remark?: string
  printLabel?: boolean
}

export interface SplitContainerCasesResult {
  sourceContainerId: number
  sourceBarcode: string
  sourceRemainingAfter: number
  remainderQty?: number
  remainderContainer?: { containerId: number; barcode: string; qty: number; isRemainder?: boolean } | null
  created: Array<{ containerId: number; barcode: string; qty: number; isRemainder?: boolean }>
  productId: number
  warehouseId: number
  sourcePrintJobId?: number | null
  printJobIds: number[]
  noPrinterCount: number
  renderFailedCount: number
}

/** 同仓一大箱拆成多个小/中箱（I → 多个新 I，不依赖散件盒） */
export const splitContainerToCasesApi = async (
  containerId: number,
  body: SplitContainerCasesBody,
  requestKey: string,
  _client?: 'pda',
  config?: AxiosRequestConfig,
) =>
  apiClient.post<SplitContainerCasesResult>(`/inventory/containers/${containerId}/split-cases`, body, {
    ...config,
    skipGlobalError: true,
    headers: { ...config?.headers, 'X-Request-Key': requestKey, 'X-Client': 'pda' },
  })

export interface MergeContainerCasesBody {
  sourceContainerIds: number[]
  locationId?: number | null
  remark?: string
  printLabel?: boolean
}

export interface MergeContainerCasesResult {
  newContainerId: number
  newBarcode: string
  totalQty: number
  productId: number
  warehouseId: number
  locationId: number | null
  sources: Array<{ containerId: number; barcode: string; qty: number }>
  printJobIds: number[]
  noPrinterCount: number
  renderFailedCount: number
}

/** 同仓多箱合并整件（多个普通整件 I → 1 个新整件 I，不依赖散件盒） */
export const mergeContainersToCasesApi = async (
  body: MergeContainerCasesBody,
  requestKey: string,
  _client?: 'pda',
  config?: AxiosRequestConfig,
) =>
  apiClient.post<MergeContainerCasesResult>('/inventory/containers/merge-cases', body, {
    ...config,
    skipGlobalError: true,
    headers: { ...config?.headers, 'X-Request-Key': requestKey, 'X-Client': 'pda' },
  })

export interface PendingConfirmContainer {
  containerId: number
  barcode: string
  containerKind: 'inventory' | 'plastic_box'
  productId: number
  productCode: string | null
  productName: string | null
  unit: string | null
  qty: number
  warehouseId: number
  warehouseName: string | null
  locationId: number | null
  locationCode: string | null
  sourceRefType: string | null
  parentBarcode: string | null
  latestPrintJobId: number | null
  latestPrintStatus: number | null
  createdAt: string
}

export interface ConfirmSplitBarcodeResult {
  alreadyConfirmed: boolean
  containerId: number
  barcode: string
  qty: number
  unit: string | null
  productId: number
  warehouseId: number
  locationId: number | null
  locationCode: string | null
  stockAfter?: number
}

export interface PendingConfirmContainerPage {
  list: PendingConfirmContainer[]
  total: number
  awaitingPrintTotal?: number
  revision?: string
  legacyLimited?: boolean
  page: number
  pageSize: number
}

/** 查询当前仓库范围内所有待扫码确认的拆合/还原新条码 */
export const getPendingConfirmContainersApi = async (config?: AxiosRequestConfig) =>
  apiClient.get<PendingConfirmContainer[]>('/inventory/containers/pending-confirm', {
    ...config,
    skipGlobalError: true,
  })

/** 分页查询当前仓库范围内待扫码确认的拆合/还原新条码（兼容旧端裸数组返回） */
export const getPendingConfirmContainersPagedApi = async (
  params?: { page?: number; pageSize?: number },
  config?: AxiosRequestConfig,
): Promise<PendingConfirmContainerPage> => {
  const page = params?.page ?? 1
  const pageSize = Math.min(params?.pageSize ?? 100, 200)
  const res = await apiClient.get<PendingConfirmContainerPage | PendingConfirmContainer[]>(
    '/inventory/containers/pending-confirm',
    {
      ...config,
      headers: { ...config?.headers, 'X-Client': 'pda' },
      params: { page, pageSize, includeRevision: 1 },
      listMode: 'paged',
      skipGlobalError: true,
    },
  )
  return pendingPage(res, page, pageSize, config?._pdaWarehouseId)
}

export interface SplitBarcodeConfirmation {
  barcode: string
  expectedContainer?: { containerId: number; productId?: number; qty?: number }
  locationId?: number | null
  expectedLocation?: { code: string; scan: string }
}

/** 扫码确认拆合/还原生成的新条码（待确认 → 正式生效在库，仅限 PDA） */
export const confirmSplitBarcodeApi = async (
  body: SplitBarcodeConfirmation,
  config?: AxiosRequestConfig,
) =>
  apiClient.post<ConfirmSplitBarcodeResult>('/inventory/containers/confirm-barcode', body, {
    ...config,
    skipGlobalError: true,
    headers: { ...config?.headers, 'X-Client': 'pda' },
  })

// ─── 散件盒作业流（批 A）：放货 / 还原整件 / 来源贡献 ─────────────────────────

export interface PlasticBoxFillResult {
  sourceContainerId: number
  sourceBarcode: string
  sourceRemainingAfter: number
  targetContainerId: number
  targetBarcode: string
  targetQtyAfter: number
}

/**
 * 放货：把来源整件的**全部实存**倒入指定散件盒（不设可选数量）。
 *
 * `client` 显式声明调用方：PDA 必须传 `'pda'`（后端按「带 X-Client: pda 或缺票即拒」
 * 校验设备与设备仓）；PC 走默认，保持普通路径（权限 + 数据范围）。
 */
export const fillPlasticBoxApi = async (
  boxId: number,
  body: { sourceContainerId: number; expectedSourceQty?: number },
  requestKey: string,
  _client?: 'pda',
  config?: AxiosRequestConfig,
) =>
  apiClient.post<PlasticBoxFillResult>(`/plastic-boxes/${boxId}/fill`, body, {
    ...config,
    skipGlobalError: true,
    headers: { ...config?.headers, 'X-Request-Key': requestKey, 'X-Client': 'pda' },
  })

export interface PlasticBoxRepackResult {
  boxId: number
  boxRemainingAfter: number
  created: Array<{ containerId: number; barcode: string; qty: number }>
  printJobIds: number[]
  /** 未打印：没有可用打印机 */
  noPrinterCount: number
  /** 未打印：标签渲染失败（与「无打印机」是两种不同降级） */
  renderFailedCount: number
}

/** 还原整件：人工逐箱 qty（等量时用 perBoxQty + boxCount 快捷），生成独立整件库存码 */
export const repackPlasticBoxApi = async (
  boxId: number,
  body: { perBoxQty?: number; boxCount?: number; items?: number[] },
  requestKey: string,
  _client?: 'pda',
  config?: AxiosRequestConfig,
) =>
  apiClient.post<PlasticBoxRepackResult>(`/plastic-boxes/${boxId}/repack`, body, {
    ...config,
    skipGlobalError: true,
    headers: { ...config?.headers, 'X-Request-Key': requestKey, 'X-Client': 'pda' },
  })

interface PlasticBoxSourcesResult {
  boxId: number
  barcode: string
  sources: Array<{
    sourceContainerId: number
    sourceBarcode: string | null
    contributedQty: number
  }>
}

/** 来源贡献：本盒各来源容器及其贡献量（历史贡献口径，不是当前余额，也不做逐批分摊） */
export const getPlasticBoxSourcesApi = async (boxId: number) =>
  apiClient.get<PlasticBoxSourcesResult>(`/plastic-boxes/${boxId}/sources`, { skipGlobalError: true })

// ─── 补货建议与补货策略（文档 01）──────────────────────────────────────────────

export interface ReplenishmentItem extends ProcurementSupply {
  id: string
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  allowDecimalQty?: boolean | null
  warehouseId: number
  warehouseName: string
  onHand: number
  reserved: number
  available: number
  inTransit: number
  safetyStock: number
  reorderPoint: number
  targetStock: number
  suggestQty: number
  costPrice?: number
  expectedArrival?: string | null
  adu: number
  leadTimeDays: number
  suggestReorderPoint: number
  triggerSource?: 'both' | 'replenishment' | 'forecast' | null
  replenishmentTriggered?: boolean
  forecastTriggered?: boolean
  replenishmentNetRequirement?: number
  replenishmentSuggestQty?: number
  forecastNetRequirement?: number
  forecastSuggestQty?: number
  forecastRawDemand?: number
  otherWarehouseAvailable?: number
  otherWarehouseStock?: Array<{
    warehouseId: number
    warehouseName: string
    available: number
    onHand: number
  }>
  coveredByOtherWarehouses?: boolean
}

export interface ReplenishmentQueryParams {
  page?: number
  pageSize?: number
  keyword?: string
  productId?: number | null
  warehouseId?: number | null
  categoryId?: number | null
  mode?: 'replenishment' | 'unified'
  source?: 'all' | 'replenishment' | 'forecast'
  window?: number
  horizon?: number
  forecastMethod?: 'sma' | 'wma'
}

export const getReplenishmentApi = async (p: ReplenishmentQueryParams) =>
  apiClient.get<PaginatedData<ReplenishmentItem> & { params?: { window: number; horizon: number; defaultLeadTime: number; forecastMethod: 'sma' | 'wma' } }>('/inventory/replenishment', { params: p })

/** 保存补货策略（warehouseId=0 表示通用默认）；采纳「建议补货点」时调用 */
export const saveStockPoliciesApi = async (items: Array<{ productId: number; warehouseId: number; safetyStock?: number; reorderPoint?: number; targetStock?: number | null }>) =>
  apiClient.put<{ saved: number; deleted: number }>('/inventory/stock-policies', { items })

// ─── 存放时长与滞销报表（文档 09）──────────────────────────────────────────────────

export interface AgingBucket {
  bucket: string
  skuCount: number
  totalQty: number | null
  totalValue: number
  unitTotals?: Array<{ unit: string | null; skuCount: number; totalQty: number | null }>
  zeroCostSkuCount?: number
}
export interface AgingItem {
  id: string
  productId: number; productCode: string; productName: string; unit: string | null
  unitCost?: number
  unitCostSource?: 'avg_cost' | 'cost_price' | 'zero_fallback'
  articleNumber: string | null; spec: string | null; color: string | null
  warehouseId: number; warehouseName: string
  qty0_30: number; qty30_60: number; qty60_90: number; qty90p: number
  totalQty: number; avgAgeDays: number; maxAgeDays: number; totalValue: number
  lastOutboundAt: string | null; daysSinceOutbound: number | null; isStale: boolean
}
interface InventoryAgingReport {
  asOfDate?: string | null
  snapshotId?: string
  truncated?: boolean
  buckets: AgingBucket[]
  list: AgingItem[]
  pagination: { page: number; pageSize: number; total: number }
  staleDays: number
}

export const getInventoryAgingApi = (p: { page?: number; pageSize?: number; keyword?: string; warehouseId?: number | null; staleDays?: number }, signal?: AbortSignal) =>
  apiClient.get<InventoryAgingReport>('/inventory/aging', {
    params: { ...p, readMode: 'snapshot' }, signal, listBatchSize: 500, skipGlobalError: true,
  })

// ─── 库存初始化导入（POST /import/stock）────────────────────────────────────────────────

// 注意：后端 importStock 返回的 errors 是字符串数组（每项已是完整文案"第N行：..."），
// 不是 {row, message} 对象——旧类型声明成对象导致前端 map(e=>e.row) 取到 undefined（静默错）。
export interface ImportStockResult {
  batchId: number
  requestKey: string
  success: number
  totalRows: number
  errors: string[]
}

export async function stockImportRequestKey(file: File): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `stock-import:${hex}`
}

export const importStockApi = (file: File, requestKey?: string) => {
  const form = new FormData()
  form.append('file', file)
  return apiClient.post<ImportStockResult>('/import/stock', form, {
    headers: { 'Content-Type': 'multipart/form-data', ...(requestKey && { 'X-Request-Key': requestKey }) },
    // 导入失败时拦截器会弹全局 toast，这里只需页面 catch 兜底一次，避免双重弹窗
    skipGlobalError: true,
    timeout: 60_000,
  })
}

export const getStockImportStatusApi = (requestKey: string) =>
  apiClient.get<ImportStockResult>('/import/stock/status', {
    headers: { 'X-Request-Key': requestKey },
    skipGlobalError: true,
  })
