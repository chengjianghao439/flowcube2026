export interface PackingListUnitTotal {
  unit: string
  qty: number
}

export interface PackingListBoxItem {
  productId: number
  productCode: string
  productName: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  unit: string
  qty: number
}

export interface PackingListBox {
  id: number
  boxNo: number
  totalBoxes: number
  boxNoInBatch: number
  batchTotalBoxes: number
  batchNo: number
  batchLabel: string
  barcode: string
  warehouseTaskId: number
  taskNo: string
  warehouseName: string
  shippedAt: string | null
  remark: string | null
  carrierName: string | null
  trackingNos: string[]
  skuCount: number
  qtyByUnit: PackingListUnitTotal[]
  items: PackingListBoxItem[]
}

export interface PackingListSkuBoxDistribution {
  boxNo: number
  batchNo: number
  batchLabel: string
  barcode: string
  qty: number
}

export interface PackingListSkuSummary {
  productId: number
  productCode: string
  productName: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  unit: string
  totalQty: number
  boxes: PackingListSkuBoxDistribution[]
}

export interface PackingListShippedTask {
  taskId: number
  taskNo: string
  batchNo: number
  batchLabel: string
  warehouseId: number | null
  warehouseName: string
  shippedAt: string | null
  boxCount: number
}

export interface PackingListBatch {
  taskId: number
  taskNo: string
  batchNo: number
  batchLabel: string
  warehouseName: string
  shippedAt: string | null
  boxCount: number
  qtyByUnit: PackingListUnitTotal[]
  trackingNos: string[]
}

export interface PackingListUnshippedItem {
  productId: number
  productCode: string
  productName: string
  articleNumber: string | null
  spec: string | null
  color: string | null
  unit: string
  orderedQty: number
  shippedQty: number
  unshippedQty: number
}

export interface SalePackingList {
  order: {
    id: number
    orderNo: string
    status: number
    customerName: string
    saleDate: string | null
    shippedAt: string | null
    warehouseName: string
    receiverName: string
    receiverPhone: string
    receiverAddress: string
    carrierName: string
    trackingNos: string[]
    remark: string
    commercialModel: 'kit-v1' | null
    isPartialShipment: boolean
    isMultiBatch: boolean
    currentBatchLabel: string
  }
  sender: {
    companyName: string
    contact: string
    phone: string
    address: string
  }
  shippedTasks: PackingListShippedTask[]
  batches: PackingListBatch[]
  selectedTaskId: number | null
  packages: PackingListBox[]
  skuSummary: PackingListSkuSummary[]
  unshippedItems: PackingListUnshippedItem[]
  summary: {
    totalBoxes: number
    totalSkuCount: number
    qtyByUnit: PackingListUnitTotal[]
    shippedTaskCount: number
    selectedTaskCount: number
    unshippedSkuCount: number
    unshippedQtyByUnit: PackingListUnitTotal[]
  }
  emptyReason: 'NO_PACKAGE_RECORDS' | null
}
