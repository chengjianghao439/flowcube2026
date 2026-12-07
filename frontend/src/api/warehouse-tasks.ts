import { payloadClient as client } from './client'
import type { AxiosRequestConfig } from 'axios'
import type { PaginatedData } from '@/types'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import { type WtStatus } from '@/constants/warehouseTaskStatus'

export type TaskStatus = WtStatus
export type TaskPriority = 1 | 2 | 3

export interface WarehouseTaskItem {
  id: number
  productId: number
  productCode: string
  productName: string
  unit: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  requiredQty: number
  allowDecimalQty?: boolean
  pickedQty: number
  checkedQty?: number
}

export interface WarehouseTask {
  id: number
  taskNo: string
  taskType?: 'sale_out' | 'purchase_return' | 'sale_return_out'
  saleOrderId: number
  saleOrderNo: string
  customerId: number
  customerName: string
  warehouseId: number
  warehouseName: string
  status: TaskStatus
  statusName: string
  priority: TaskPriority
  priorityName: string
  assignedTo: number | null
  assignedName: string | null
  expectedShipDate: string | null
  remark: string | null
  shippedAt: string | null
  cancelRequestedAt?: string | null
  adjustmentPending?: boolean
  adjustmentRequestedAt?: string | null
  shortageReportedAt?: string | null
  shortagePending?: boolean
  sortingBinCode?: string | null
  createdAt: string
  updatedAt: string
  packageSummary?: {
    totalPackages: number
    openPackages: number
    donePackages: number
    totalItems: number
  }
  printSummary?: {
    totalPackages: number
    noJobCount?: number
    pendingCount?: number
    successCount: number
    failedCount: number
    timeoutCount: number
    processingCount: number
    recentError: string | null
    recentPrinter: string | null
  }
  items?: WarehouseTaskItem[]
}

export interface MyTask {
  id: number
  taskNo: string
  saleOrderNo?: string | null
  customerName: string
  warehouseName: string
  status: TaskStatus
  statusName: string
  priority: TaskPriority
  priorityName: string
  assignedTo: number | null
  assignedName: string | null
  itemCount: number
  totalRequired: number
  totalPicked: number
  createdAt: string
}

export interface PdaTaskSkuSummary {
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  totalRequired: number
  totalPicked: number
  orderCount: number
  taskIds: number[]
  taskOptions: Pick<MyTask, 'id' | 'taskNo' | 'saleOrderNo' | 'customerName' | 'warehouseName' | 'status' | 'statusName'>[]
}

export const getMyTasksApi = () =>
  client.get<MyTask[]>('/warehouse-tasks/my')

export const getMyTaskSkuSummaryApi = () =>
  client.get<PdaTaskSkuSummary[]>('/warehouse-tasks/my-sku-summary')

/** 待出库的退货任务（采购退货 / 销售退货返货）：跳过打包、没有包裹与物流箱码，
 *  PDA 出库页扫不到它们，只能从这个列表点着出库。 */
export interface ReturnOutPendingTask {
  id: number
  taskNo: string
  taskType: 'purchase_return' | 'sale_return_out'
  returnId: number | null
  partyName: string | null
  warehouseId: number
  warehouseName: string
  priority: number
  itemCount: number
  totalRequired: number
  createdAt: string
}

/** 真分页：原来写死 50 条、前端 15 秒全量替换，排队超过 50 张时后面的单在界面上不存在。
 *  用 page/pageSize 而不是「加大 limit」——排队长没有上界，抬上限只是把截断点往后推。
 *  total 用于提示总量与判断是否还有下一页。 */
export interface ReturnOutPendingList {
  list: ReturnOutPendingTask[]
  total: number
  page: number
  pageSize: number
}

/** `listMode: 'paged'` 必须带：默认的自动取齐会丢掉这里的 page/pageSize，改从第 1 页重算，
 *  点「加载更多」只会再拉一次第 1 页。本接口是**自己翻页**的，不是拉全量的。 */
export const getReturnOutPendingApi = (params?: { page?: number; pageSize?: number }) =>
  client.get<ReturnOutPendingList>('/warehouse-tasks/return-out-pending', {
    ...(params ? { params } : {}),
    listMode: 'paged',
  })

export type TaskListParams = {
  page?: number; pageSize?: number; keyword?: string; status?: number; warehouseId?: number
}

export interface WarehouseTaskShortage {
  id: number
  taskId: number
  taskNo: string
  saleOrderId: number | null
  taskItemId: number
  warehouseId: number
  productId: number
  productCode: string | null
  productName: string | null
  unit: string | null
  requiredQty: number
  pickedQty: number
  shortageQty: number
  reasonType: 'missing' | 'damaged' | 'not_found'
  reasonLabel: string
  remark: string | null
  status: 1 | 2 | 3
  statusLabel: string
  reportedBy: number | null
  reportedByName: string | null
  resolvedBy: number | null
  resolvedByName: string | null
  resolvedAt: string | null
  resolutionRemark: string | null
  createdAt: string
}

export const getPendingTaskShortagesApi = (saleOrderId?: number | null) =>
  client.get<WarehouseTaskShortage[]>('/warehouse-tasks/shortages/pending', {
    params: saleOrderId ? { saleOrderId } : undefined,
    skipGlobalError: true,
  })

export const getTaskShortagesApi = (taskId: number) =>
  client.get<WarehouseTaskShortage[]>(`/warehouse-tasks/${taskId}/shortages`, { skipGlobalError: true })

export const reportTaskShortageApi = (
  taskId: number,
  payload: { itemId: number; shortageQty: number; reasonType: 'missing' | 'damaged' | 'not_found'; remark?: string },
  requestKey: string,
) =>
  client.post<WarehouseTaskShortage>(`/warehouse-tasks/${taskId}/shortage-report`, payload, {
    skipGlobalError: true,
    headers: withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' }),
  })

export const resolveTaskShortageApi = (
  shortageId: number,
  payload: { action: 'resume' | 'short_ship'; remark?: string },
  requestKey: string,
) =>
  client.post<WarehouseTaskShortage & { taskShortageCleared: boolean }>(
    `/warehouse-tasks/shortages/${shortageId}/resolve`,
    payload,
    {
      skipGlobalError: true,
      headers: withRequestKeyHeaders(requestKey),
    },
  )

export const getTasksApi = (params: TaskListParams) =>
  client.get<PaginatedData<WarehouseTask>>('/warehouse-tasks', { params })

export const getTaskByIdApi = (id: number, config?: Parameters<typeof client.get>[1]) =>
  client.get<WarehouseTask>(`/warehouse-tasks/${id}`, config)

export interface PendingSortingBinTask {
  id: number
  taskNo: string
  warehouseId: number
  warehouseName: string
  customerName: string
  status: TaskStatus
  statusName: string
  createdAt: string
}

export const getPendingSortingBinTasksApi = (params: { warehouseId?: number; taskId?: number; page?: number; pageSize?: number } = {}) =>
  client.get<PaginatedData<PendingSortingBinTask>>('/warehouse-tasks/sorting-bin-pending', { params, listMode: 'paged', skipGlobalError: true })

export const assignSortingBinApi = (taskId: number, requestKey: string) =>
  client.post<{ taskId: number; binId: number; binCode: string }>(`/warehouse-tasks/${taskId}/assign-sorting-bin`, {}, {
    skipGlobalError: true,
    headers: withRequestKeyHeaders(requestKey),
  })

export const startPickingApi = (id: number) =>
  client.put(`/warehouse-tasks/${id}/start-picking`, {}, { headers: { 'X-Client': 'pda' }, skipGlobalError: true })

export const readyToShipApi = (id: number, requestKey?: string, config?: AxiosRequestConfig) =>
  client.put<{ taskId: number; status?: TaskStatus }>(`/warehouse-tasks/${id}/ready`, {}, {
    ...config,
    skipGlobalError: true,
    headers: {
      ...config?.headers,
      ...(requestKey
        ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
        : { 'X-Client': 'pda' }),
    },
  })

/** 分拣明细项：商品码路径给 `{ itemId, sortedQty }`；取货码路径给 `{ containerId, binCode }` */
export type SortDoneItem =
  | { itemId: number; sortedQty: number }
  | { containerId: number; binCode: string }

export const sortDoneApi = (id: number, items?: SortDoneItem[], requestKey?: string, config?: AxiosRequestConfig) =>
  client.put<{ allSorted: boolean; progress?: string; warning?: string | null }>(`/warehouse-tasks/${id}/sort-done`, { items: items ?? null }, {
    ...config,
    skipGlobalError: true,
    headers: {
      ...config?.headers,
      ...(requestKey
        ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
        : { 'X-Client': 'pda' }),
    },
  })

export const packDoneApi = (id: number, requestKey?: string, config?: AxiosRequestConfig) =>
  client.put(`/warehouse-tasks/${id}/pack-done`, {}, {
    ...config,
    skipGlobalError: true,
    headers: {
      ...config?.headers,
      ...(requestKey
        ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
        : { 'X-Client': 'pda' }),
    },
  })

export const shipTaskApi = (
  id: number,
  requestKey?: string,
  config?: AxiosRequestConfig,
) =>
  client.put(`/warehouse-tasks/${id}/ship`,
    {},
    {
      ...config,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        ...(requestKey
          ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
          : { 'X-Client': 'pda' }),
      },
    })

// ── 推荐拣货容器 ─────────────────────────────────────────────────────────────

export interface PickSuggestionContainer {
  containerId: number
  barcode: string
  containerKind?: 'inventory' | 'plastic_box'
  locationCode: string | null
  remainingQty: number
  batchNo?: string | null
  expDate?: string | null
  locked: boolean
}

export interface PickSuggestionItem extends WarehouseTaskItem {
  remaining: number
  suggestions: PickSuggestionContainer[]
  blockedByTasks?: Array<{ taskId: number; taskNo: string; containerCount: number; quantity: number }>
}

export interface PickSuggestionsData {
  taskId: number
  taskNo: string
  items: PickSuggestionItem[]
}

export const getPickSuggestionsApi = (taskId: number) =>
  client.get<PickSuggestionsData>(`/warehouse-tasks/${taskId}/pick-suggestions`)

// ── 复核（须扫描容器，禁止手填明细）──────────────────────────────────────────

/** 复核扫码：确认本任务拣货时扫过的容器 */
export const submitCheckScanApi = (taskId: number, barcode: string, requestKey?: string, config?: AxiosRequestConfig) =>
  client.post<{ id: number; allChecked: boolean; itemId: number; qty: number }>(
    '/scan-logs/check',
    { taskId, barcode },
    {
      ...config,
      skipGlobalError: true,
      headers: {
        ...config?.headers,
        ...(requestKey
          ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
          : { 'X-Client': 'pda' }),
      },
    },
  )

// ── 取消逆向归还（订单在拣货中被取消，已拣容器需逐个扫码放回）──────────────────

export interface PendingCancelReturnTask {
  id: number
  taskNo: string
  customerName: string | null
  warehouseId: number
  warehouseName: string
  status: number
  cancelRequestedAt: string
  containersRemaining: number
  packagesRemaining: number
}

export const getPendingCancelReturnsApi = () =>
  client.get<PendingCancelReturnTask[]>('/warehouse-tasks/cancel-returns/pending')

export interface CancelReturnContainer {
  containerId: number
  barcode: string
  productId: number
  productName: string | null
  qty: number
  taskReturnQty?: number
  remainingQty?: number
  quantitySource?: 'active_pick'
  containerKind: 'inventory' | 'plastic_box'
  suggestedLocationCode: string | null
  zone: string | null
  aisle: string | null
  rack: string | null
  level: string | null
  position: string | null
}

export interface CancelReturnPackageItem {
  productName: string | null
  unit: string
  qty: number
}

export interface CancelReturnPackage {
  packageId: number
  barcode: string
  items: CancelReturnPackageItem[]
}

export interface CancelReturnDetail {
  id: number
  taskNo: string
  status: number
  cancelRequestedAt: string | null
  warehouseId: number
  warehouseName: string
  customerName: string | null
  containers: CancelReturnContainer[]
  packages: CancelReturnPackage[]
  handoff?: WarehouseHandoff
  confirmations?: WarehouseConfirmation[]
}

export interface WarehouseActor { id: number | null; name: string | null }
export interface WarehouseHandoff {
  reason: string | null
  requestedBy: WarehouseActor | null
  requestedAt: string | null
  phase: 'pending' | 'completed' | 'unknown'
  completedAt: string | null
}
export interface WarehouseConfirmation {
  id: string
  kind: 'container_return' | 'package_void'
  barcode: string | null
  qty: number | null
  confirmedBy: WarehouseActor | null
  confirmedAt: string | null
}

export const getCancelReturnDetailApi = (taskId: number, config?: AxiosRequestConfig) =>
  config
    ? client.get<CancelReturnDetail>(`/warehouse-tasks/${taskId}/cancel-return-detail`, config)
    : client.get<CancelReturnDetail>(`/warehouse-tasks/${taskId}/cancel-return-detail`)

/** 归还扫码：扫容器条码 + 扫目标库位条码，确认放回、解锁容器 */
export const submitCancelReturnScanApi = (
  taskId: number, containerId: number, barcode: string, locationId: number, requestKey?: string, config?: AxiosRequestConfig,
) =>
  client.post<{ id: number; remaining: number; packagesRemaining: number; finalized: boolean }>(
    '/scan-logs/cancel-return',
    { taskId, containerId, barcode, locationId },
    {
      ...config,
      skipGlobalError: true,
      headers: requestKey
        ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
        : { 'X-Client': 'pda' },
    },
  )

/** 拆箱确认扫码：扫已完成箱子的条码，确认已拆箱处理（无需第二步选位置） */
export const submitCancelReturnBoxScanApi = (
  taskId: number, packageId: number, barcode: string, requestKey?: string, config?: AxiosRequestConfig,
) =>
  client.post<{ id: number; containersRemaining: number; packagesRemaining: number; finalized: boolean }>(
    '/scan-logs/cancel-return/box',
    { taskId, packageId, barcode },
    {
      ...config,
      skipGlobalError: true,
      headers: requestKey
        ? withRequestKeyHeaders(requestKey, { 'X-Client': 'pda' })
        : { 'X-Client': 'pda' },
    },
  )

// ── 改单确认（销售单执行期改单，减量命中已拣/已打包部分需 PDA 逐项扫码确认）──────

export interface PendingAdjustmentTask {
  id: number
  taskNo: string
  customerName: string | null
  warehouseId: number
  warehouseName: string
  status: number
  adjustmentRequestedAt: string
  adjustmentId: number
  adjustmentNo: string
  containerReturnsRemaining: number
  packageVoidsRemaining: number
}

export const getPendingAdjustmentsApi = () =>
  client.get<PendingAdjustmentTask[]>('/warehouse-tasks/adjustments/pending')

export interface AdjustmentPackageVoid {
  id: number
  packageId: number
  barcode: string
  otherProductsSnapshot: { productId: number; productCode: string; productName: string; unit: string; qty: number }[]
  status: number
  confirmedBy?: WarehouseActor | null
  confirmedAt?: string | null
}

export interface AdjustmentContainerReturn {
  id: number
  containerId: number
  barcode: string
  qty: number
  suggestedLocationCode: string | null
  status: number
  confirmedBy?: WarehouseActor | null
  confirmedAt?: string | null
  /** 待归还容器当前剩余量（源容器；用于判断部分/整只归还） */
  containerRemainingQty: number | null
}

export interface AdjustmentItem {
  id: number
  productId: number
  productCode: string
  productName: string
  oldRequiredQty: number
  newRequiredQty: number
  pendingReturnQty: number
  pendingPickQty: number
  status: number
  packageVoids: AdjustmentPackageVoid[]
  containerReturns: AdjustmentContainerReturn[]
}

export interface AdjustmentDetail {
  id: number
  adjustmentNo: string
  status: number
  saleOrderId: number
  warehouseTaskId: number
  taskNo: string
  warehouseName: string
  customerName: string | null
  items: AdjustmentItem[]
  handoff?: WarehouseHandoff
}

export const getAdjustmentDetailApi = (adjustmentId: number) =>
  client.get<AdjustmentDetail>(`/warehouse-tasks/adjustments/${adjustmentId}`)

/** 拆箱确认：箱子在改单发起时已由系统作废，这里只是扫码确认物理已拆箱处理 */
export const confirmAdjustmentPackageVoidApi = (voidId: number, requestKey?: string, config?: AxiosRequestConfig) =>
  client.post<{ finalized: boolean }>(
    `/warehouse-tasks/adjustments/package-voids/${voidId}/confirm`,
    {},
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

/**
 * 归还确认：扫容器条码 + 扫目标库位条码，确认放回、解锁容器。
 */
export const confirmAdjustmentContainerReturnApi = (returnId: number, targetLocationId: number, requestKey?: string, config?: AxiosRequestConfig) =>
  client.post<{ finalized: boolean }>(
    `/warehouse-tasks/adjustments/container-returns/${returnId}/confirm`,
    { targetLocationId },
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

export interface ApproveAdjustmentRequestResult {
  id: number
  requestNo: string
  saleOrderId: number
  warehouseTaskId: number
  status: number
  adjustmentId: number | null
  adjustmentNo: string | null
  pending: boolean
}

export interface RejectAdjustmentRequestResult {
  id: number
  requestNo: string
  saleOrderId: number
  warehouseTaskId: number
  status: number
  reviewRemark: string
}

export const getPendingAdjustmentRequestsApi = () =>
  client.get<import('./sale').SaleAdjustmentRequest[]>('/warehouse-tasks/adjustment-requests/pending')

export const approveAdjustmentRequestApi = (requestId: number, remark?: string | null, requestKey?: string) =>
  client.post<ApproveAdjustmentRequestResult>(
    `/warehouse-tasks/adjustment-requests/${requestId}/approve`,
    remark ? { remark } : {},
    {
      skipGlobalError: true,
      headers: {
        'X-Client': 'pda',
        ...(requestKey ? withRequestKeyHeaders(requestKey) : {}),
      },
    },
  )

export const rejectAdjustmentRequestApi = (requestId: number, remark: string, requestKey?: string) =>
  client.post<RejectAdjustmentRequestResult>(
    `/warehouse-tasks/adjustment-requests/${requestId}/reject`,
    { remark },
    {
      skipGlobalError: true,
      headers: {
        'X-Client': 'pda',
        ...(requestKey ? withRequestKeyHeaders(requestKey) : {}),
      },
    },
  )
