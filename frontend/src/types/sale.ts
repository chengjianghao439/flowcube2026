import type { CommercialGroup, CommercialDispatchFact } from './sale-commercial'
interface ScanLog {
  barcode: string
  qty: number
  operatorName: string | null
  scannedAt: string
}

export interface SaleOrderItem {
  /** 原单出货数量规则；旧单未提供时允许按原事实履约。 */
  allowDecimalQty?: boolean
  id: number
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  entryUnit?: string        // 录入单位（文档03 Phase3）；缺省=基本单位 unit。quantity/unitPrice 视作该单位下的量/价
  entryQty?: number         // 录入单位下的数量（回显用）
  conversionRate?: number   // 1 录入单位 = N 基本单位（回显用）
  /** 行级发货仓库（分仓）：不填则继承订单头「默认仓库」 */
  warehouseId?: number | null
  warehouseName?: string | null
  /** 已发数量（分批累加）；shippedQty < quantity 表示该行还有未发部分 */
  shippedQty?: number
  /** 已占数量（按数量占库）；reservedQty < quantity 表示该行还有未占部分 */
  reservedQty?: number
  /** 已派发到仓库任务的数量（替代 dispatched 布尔）；dispatchedQty < reservedQty 表示还有已占未发 */
  dispatchedQty?: number
  /** 是否已派发到仓库任务（历史兼容字段，业务判断改读 dispatchedQty） */
  dispatched?: boolean
  quantity: number
  unitPrice: number
  amount: number
  remark?: string
  priceSource?: 'list' | 'default' | 'manual'
  resolvedPrice?: number | null
  resolvedPriceLevel?: string | null
  costPrice?: number | null
  belowCost?: boolean
  scans?: ScanLog[]
}

/** 销售单关联的仓库任务（分仓：一个订单可能有多个） */
export interface SaleOrderTask {
  taskId: number
  taskNo: string
  warehouseId: number | null
  warehouseName: string | null
  status: number
  statusName: string | null
  priority?: number
  sortingBinId?: number | null
  sortingBinCode?: string | null
  cancelRequestedAt?: string | null
  adjustmentRequestedAt?: string | null
  shippedAt?: string | null
}
interface SaleOrderTimelineEvent {
  id: number | string
  eventType: string
  title: string
  description?: string | null
  createdBy?: number | null
  createdByName?: string | null
  createdAt: string
  payload?: Record<string, unknown> | null
}
export interface PackageItem {
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  qty: number
  packedAt?: string | null
}

export interface Package {
  id: number
  barcode: string
  status: number
  items: PackageItem[]
}

export interface SaleQuantitySummary { unit: string; ordered: number; reserved: number; dispatched: number; shipped: number }

export interface SaleOrder {
  editFingerprint?: string
  commercialModel?: 'kit-v1' | null
  commercialRevision?: number | null
  commercialGroups?: CommercialGroup[]
  commercialDispatches?: CommercialDispatchFact[]
  quantitySummary?: SaleQuantitySummary[]
  pendingAdjustment?: boolean
  pendingReturn?: boolean
  pendingCredit?: boolean
  id: number
  orderNo: string
  customerId: number
  customerName: string
  warehouseId: number
  warehouseName: string
  status: 1 | 2 | 3 | 4 | 5 | 6
  statusName: string
  isUrgent?: boolean
  shipDate?: string | null
  /** 已发送库房且已打印箱贴/面单或已提交直连运单时为 true，禁止直接修改发货与物流信息 */
  deliveryInfoLocked?: boolean
  deliveryInfoLockReason?: string | null
  warehouseTaskStatus?: number | null
  warehouseTaskStatusName?: string | null
  /** 非空表示仓库任务正在「拣货退回中」，已拣容器还没逐个扫码归还完，不算真正完成取消 */
  warehouseTaskCancelRequestedAt?: string | null
  /** 非空表示有改单正在等待仓库确认（拆箱/归还库位），确认完成前不能推进拣货/分拣/复核/打包/出库 */
  warehouseTaskAdjustmentRequestedAt?: string | null
  /** 发货进度汇总（分仓/分批）：老单/未发货订单 shipped=0，isMultiWarehouse=false */
  orderedTotalQty?: number | null
  shippedTotalQty?: number | null
  warehouseCount?: number | null
  isMultiWarehouse?: boolean
  executionAdjustmentBlocked?: boolean
  /** 仍有未派发到仓库任务的明细行 → 履约中可「继续发货」 */
  hasUndispatchedItems?: boolean
  /** 原需求仍有未占部分；执行中补占只增加该差额，不回退订单阶段 */
  hasUnreservedItems?: boolean
  /** partial_ship_close 表示部分发货后取消剩余、以实发结案 */
  closedReason?: string | null
  /** 回款（应收）：独立于订单状态展示，月结/现结账期不同不能混进状态徽章。
   *  为 null 表示还没生成应收记录（订单还没发过货）。 */
  receivableStatus?: 1 | 2 | 3 | null
  receivableStatusName?: string | null
  receivableDueDate?: string | null
  receivableBalance?: number | null
  receivableOverdue?: boolean
  /** 应收结算方式快照（1现结 2月结），出库后才有；未出库为 null */
  receivableSettlementType?: 1 | 2 | null
  saleDate?: string
  totalAmount: number
  /** 原折扣输入。首发后调量时，实际成交净额由冻结预算确定。 */
  discountAmount?: number
  /** 普通销售单按原成交依据计算的当前净额，含已发与未发两部分。 */
  frozenNetAmount?: number
  shippedNetAmount?: number
  unshippedNetAmount?: number
  remark?: string
  taskId?: number | null
  taskNo?: string | null
  /** 分仓：一个订单的多个仓库任务（详情页返回，多仓时用它而非单个 taskId） */
  tasks?: SaleOrderTask[]
  shippingProduct?: string | null
  carrierId?: number | null
  carrier?: string | null
  freightType?: 1 | 2 | 3 | null
  freightTypeName?: string | null
  receiverName?: string | null
  receiverPhone?: string | null
  receiverAddress?: string | null
  operatorId: number
  operatorName: string
  createdAt: string
  items?: SaleOrderItem[]
  timeline?: SaleOrderTimelineEvent[]
  packages?: Package[]
  /** 下游财务/售后闭环汇总（详情接口返回） */
  receivableSummary?: {
    id: number
    totalAmount: number
    paidAmount: number
    balance: number
    status: number
    dueDate: string | null
    settlementType: number | null
  } | null
  saleReturns?: Array<{
    id: number
    returnNo: string
    status: number
    totalAmount: number
    warehouseName: string | null
    createdAt: string
  }>
  invoices?: Array<{
    id: number
    invoiceNo: string | null
    status: number
    amountWithTax: number
    taxAmount: number
    invoiceDate: string | null
  }>
  refundOrders?: Array<{
    id: number
    refundNo: string
    status: number
    amount: number
    refundDate: string | null
    createdAt: string
  }>
}
export interface CreateSaleParams {
  changeReason?: string | null
  expectedEditFingerprint?: string
  disposalSource?: import('./disposal-handling').DisposalSourceInput
  customerId: number
  customerName: string
  warehouseId: number
  warehouseName: string
  remark?: string
  /** 整单折扣金额（P2-4） */
  discountAmount?: number
  isUrgent?: boolean
  shipDate?: string | null
  /** 已发送库房且已打印箱贴/面单或已提交直连运单时为 true，禁止直接修改发货与物流信息 */
  deliveryInfoLocked?: boolean
  deliveryInfoLockReason?: string | null
  shippingProduct?: string | null
  carrierId?: number | null
  carrier?: string
  freightType?: number | null
  receiverName?: string
  receiverPhone?: string
  receiverAddress?: string
  items: Omit<SaleOrderItem, 'id' | 'amount' | 'belowCost'>[]
}
export interface UpdateSaleParams extends CreateSaleParams {
  id: number
  targetTaskId?: number
}
export interface AdjustSaleResult {
  adjustmentId: number | null
  adjustmentNo: string | null
  /** true 表示涉及已拣/已打包实物的归还，需 PDA 逐项扫码确认后才真正生效 */
  pending: boolean
}

/** 占库弹窗：某产品在某仓库的可用量。expected=已提交采购单预计到货量（在途，支撑占库） */
interface ReserveWarehouseOption {
  warehouseId: number
  warehouseName: string
  /** 总可用库存（ATP = 现货可用 + 在途可占），占库上限。 */
  available: number
  /** ACTIVE 容器现货总数。 */
  quantity?: number
  /** 当前没有被其他任务整容器独占的 ACTIVE 容器现货；仅供拣货可执行性参考。 */
  pickableQuantity?: number
  /** 所有有效订单已预占数量。 */
  reserved?: number
  /** 已提交采购未上架总数。 */
  expected?: number
  /** 现货可用（已扣减现货预占，不含采购在途）。 */
  physicalAvailable?: number
  /** 在途可占（已提交采购未上架且未被其他单绑定）。 */
  expectedAvailable?: number
  /** 最早可占采购单预计到货日（YYYY-MM-DD）。 */
  earliestExpectedDate?: string | null
}

/** 仅用于本次提交与原键重试，事件号为 0 表示尚无占用记录。 */
export interface ReserveBasis {
  expectedReserveFingerprint: string
  expectedReservationEventId?: number
}

/** 占库预览（GET /sale/:id/reserve-preview）：逐行商品 + 各仓可用量，供占库面板选仓库/数量 */
interface ReservePreviewItem {
  allowDecimalQty?: boolean
  itemId: number
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  quantity: number
  /** 已占数量 */
  reservedQty: number
  /** 未占余量 = quantity - reservedQty */
  remainToReserve: number
  /** 当前明细行已绑定的采购在途数量 */
  boundQty?: number
  /** 当前明细行已绑定采购最早预计到货日 */
  boundExpectedDate?: string | null
  currentWarehouseId: number
  currentWarehouseName: string
  warehouses: ReserveWarehouseOption[]
}
export interface ReservePreview {
  orderId: number
  reserveFingerprint?: string
  reservationEventId?: number
  /** 普通销售已冻结成交依据，只允许按原行原仓补占。 */
  warehouseChangesLocked?: boolean
  warehouseId: number
  warehouseName: string
  items: ReservePreviewItem[]
  /** 信用预检（文档05，提示非判定；客户未设额度时为 null） */
  credit?: {
    customerId: number
    creditLimit: number
    used: number
    thisOrder: number
    willExceed: boolean
    overAmount: number
    /** 本次超额放行只覆盖原单的商品行和发货仓。 */
    originalWarehouseOnly?: boolean
  } | null
}

/** POST /sale/:id/reserve 的按行占库：逐行指定发货仓库 + 本次占库数量 */
export interface ReserveItemOverride {
  id: number
  warehouseId: number
  warehouseName: string
  /** 本次要占的数量（可 < 需求，未传/0 表示不占该行） */
  qty: number
}

/** POST /sale/:id/reserve 的分仓拆行占库：从原明细行拆出部分数量到另一仓库并占库 */
export interface ReserveSplitRequest {
  sourceItemId: number
  warehouseId: number
  warehouseName: string
  qty: number
}

/** POST /sale/:id/ship 的按行发货数量。 */
export interface ShipItemRequest {
  id: number
  qty: number
}
