export interface Rack {
  id: number
  warehouseId: number
  warehouseName: string | null
  /** 唯一条码 Hxxxxxx */
  barcode: string | null
  areaId?: number | null
  zone: string
  code: string
  name: string
  maxLevels: number
  maxPositions: number
  status: number
  remark: string | null
  createdAt: string
}

export const RACK_STATUS_OPTIONS = [
  { value: 1, label: '启用' },
  { value: 2, label: '停用' },
] as const

export interface CreateRackParams {
  warehouseId: number
  areaId?: number | null
  zone?: string
  code: string
  name?: string
  maxLevels?: number
  maxPositions?: number
  remark?: string
}

export interface UpdateRackParams {
  areaId?: number | null
  zone?: string
  code?: string
  name?: string
  maxLevels?: number
  maxPositions?: number
  status?: number
  remark?: string
}

export interface ProductRackBinding {
  id: number
  warehouseId: number
  warehouseName: string | null
  productId: number
  productCode: string | null
  productName: string | null
  productBarcode: string | null
  articleNumber: string | null
  spec: string | null
  color: string | null
  unit: string | null
  rackId: number
  rackCode: string | null
  rackName: string | null
  rackBarcode: string | null
  rackZone: string | null
  locationId: number | null
  locationCode: string | null
  locationBarcode: string | null
  isPrimary: boolean
  createdByName: string | null
  updatedByName: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface RackBindingTarget {
  targetType: 'rack' | 'location'
  warehouseId: number
  warehouseName: string | null
  rack: {
    id: number
    code: string
    name: string
    barcode: string | null
    zone: string
    activeLocationCount: number
  }
  location: {
    id: number
    code: string
    barcode: string | null
    name: string
  } | null
  bindings: ProductRackBinding[]
}

export interface CreateRackBindingResult {
  binding: ProductRackBinding
  alreadyBound: boolean
  promotedToPrimary: boolean
  targetBindings: ProductRackBinding[]
}
