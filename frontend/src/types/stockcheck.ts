export interface CheckItem {
  id: number
  productId: number
  productCode: string
  productName: string
  unit: string
  bookQty: number
  actualQty: number | null
  diffQty: number | null
  /** 是否已有 PDA 现场盘点依据。电脑端所有行只读。 */
  scanDriven?: boolean
  scannedContainerCount?: number
  mismatchCount?: number
}

export interface StockCheckScopeLocation {
  id: number
  code: string
  name: string | null
}

export interface StockCheckMismatchRecord {
  id: number
  checkItemId: number
  containerId: number
  barcode: string
  productId: number
  productCode: string
  productName: string
  unit: string
  countedQty: number
  expectedLocationId: number | null
  expectedLocationCode: string | null
  scannedLocationId: number | null
  scannedLocationCode: string | null
  scannedByName: string | null
  createdAt: string
}

export interface StockCheck {
  id: number
  checkNo: string
  warehouseId: number
  warehouseName: string
  checkType: 1 | 2
  scopeType: 'abc' | 'zone' | 'manual' | 'location' | null
  scopeValue: string | null
  sourceType?: 'manual' | 'cycle' | 'shortage_review' | string
  status: 0 | 1 | 2 | 3 | 4 | 5
  statusName: string
  remark?: string
  operatorId: number
  operatorName: string
  approvalRequestedAt?: string | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  createdAt: string
  scopeLocations?: StockCheckScopeLocation[]
  mismatchRecords?: StockCheckMismatchRecord[]
  items?: CheckItem[]
}
export interface CreateCheckParams {
  warehouseId: number; warehouseName: string; remark?: string
  checkType?: 1 | 2; scopeType?: 'abc' | 'zone' | 'manual' | 'location' | null; scopeValue?: string | null; productIds?: number[]; locationIds?: number[]
}
export interface CreatedStockcheck {
  id: number
  checkNo: string
  status: 1
  warehouseId: number
  requestFingerprint: string
}
export interface AbcClassRow {
  id?: number
  warehouseId: number; warehouseName: string; productId: number; productCode: string; productName: string
  articleNumber: string | null; spec: string | null; color: string | null
  abcClass: 'A' | 'B' | 'C'; metricType: string; metricValue: number; cumulativePct: number; windowDays: number; computedAt: string
}
export interface AbcBasis {
  warehouseId: number
  metricType: 'sold_value' | 'stock_value' | null
  windowDays: number | null
  mixed: boolean
  version: string
}
export interface CycleCandidate { productIds: number[]; scopeType: string; scopeValue: string; enabled?: boolean }
export interface CycleRule {
  abcClass: 'A' | 'B' | 'C'
  intervalDays: number
  batchLimit: number
  enabled: boolean
  isOverride: boolean   // 该行是本仓覆盖(true)还是继承全局默认(false)
}
export interface CycleRulesResult { warehouseId: number; rules: CycleRule[]; version?: string }

/** 按期盘点率（文档08）：各仓各 档位的应盘/到期未盘/按期盘点率 */
export interface CoverageRow {
  rowKey: string
  warehouseId: number
  warehouseName: string
  abcClass: string
  enabled?: boolean
  intervalDays?: number
  totalItems: number
  dueItems: number
  coverageRate: number
}

/** PDA 扫码盘点（文档13 §4.3）：任务池行 */
export interface PendingScanCheck {
  id: number
  checkNo: string
  warehouseId: number
  warehouseName: string
  status?: number
  statusName?: string
  checkType?: 1 | 2
  scopeType?: 'abc' | 'zone' | 'manual' | 'location' | null
  scopeValue?: string | null
  sourceType?: 'manual' | 'cycle' | 'shortage_review' | string
  operatorName?: string | null
  remark?: string | null
  approvedByName?: string | null
  approvedAt?: string | null
  rejectReason?: string | null
  createdAt: string
  itemCount: number
  pendingCount: number
  totalBookQty?: number
  firstProductName?: string | null
}

/** 某行已扫的一个容器 */
interface ScanEntry {
  formalVersion?: string
  containerId: number
  barcode: string
  containerBookQty?: number | null
  countedQty: number
  /** 单件库存条码（一件一码）：扫到即计 1，无数量录入 */
  individual: boolean
  /** 条码类型：plastic_box=散件盒（盘点必须现场清点手动输入），inventory=整件库存条码 */
  containerKind?: 'inventory' | 'plastic_box'
  containerLocationId?: number | null
  locationCode?: string | null
  scannedLocationId?: number | null
  scannedLocationCode?: string | null
  expectedLocationId?: number | null
  expectedLocationCode?: string | null
  locationMismatch?: boolean
}

export interface ScopeLocationExpectedContainer {
  containerId: number
  barcode: string
  productId: number
  productCode: string
  productName: string
  unit: string
  remainingQty: number
  individual: boolean
  containerKind: 'inventory' | 'plastic_box'
}

export interface ScanCheckScopeLocation {
  id: number
  code: string
  name: string | null
  formalVersion?: string
  counted?: boolean
  hasLockedContainers?: boolean
  expectedContainers: ScopeLocationExpectedContainer[]
}

export interface SaveLocationScansResult {
  locationId: number
  locationCode: string
  savedCount: number
  affectedItems: number
  mismatchCount: number
  mismatches: Array<{
    barcode: string
    productCode: string
    productName: string
    expectedLocationCode: string | null
    scannedLocationCode: string
    countedQty: number
  }>
  outOfScopeContainers: Array<{
    containerId: number
    barcode: string
    productId: number
    productCode: string
    productName: string
    expectedLocationCode: string | null
    locationMismatch: boolean
  }>
}

export const SURPLUS_REQUEST_VERSION = 1

export interface SurplusEntry {
  id: number
  locationId: number
  locationCode: string
  qty: number
  containerId: number
  barcode: string
  printJobId: number | null
  labelConfirmedAt: string | null
  remark?: string | null
}

/** PDA 扫码盘点作业页：某盘点单的明细行 */
export interface ScanCheckItem {
  id: number
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  bookQty: number
  actualQty: number | null
  bookContainerCount: number
  hasLockedContainers?: boolean
  hasUnlocatedContainers?: boolean
  /** 原箱已核对的账面库位。0 表示无库位的原箱已按商品核对。 */
  countedLocationIds?: number[]
  bookLooseBoxCount?: number
  scannedContainerCount: number
  formalVersion?: string
  locations?: string[]
  scans: ScanEntry[]
  surplusEntries?: SurplusEntry[]
}
export interface ScanCheckDetail {
  id: number
  checkNo: string
  warehouseId: number
  warehouseName: string
  status: number
  reviewVersion?: string
  checkType?: 1 | 2
  scopeType?: 'abc' | 'zone' | 'manual' | 'location' | null
  scopeValue?: string | null
  sourceType?: 'manual' | 'cycle' | 'shortage_review' | string
  remark?: string | null
  mismatchCount?: number
  scopeLocations?: ScanCheckScopeLocation[]
  supportsSurplusReceipts?: boolean
  emptyLocationVersion?: string
  items: ScanCheckItem[]
}
