import { payloadClient as client } from './client'
import { withRequestKeyHeaders } from '@/lib/requestKey'
import type { PaginatedData } from '@/types'

export type FulfillmentType = 'sale' | 'purchase' | 'inbound' | 'transfer'

export interface FulfillmentIssue {
  id: number
  document_type: FulfillmentType
  document_id: number
  source: 'auto' | 'manual'
  source_key: string
  documentNo?: string | null
  partyName?: string | null
  warehouseName?: string | null
  title: string
  reason: string
  action_path: string
  owner_id: number | null
  ownerName: string | null
  status: 'open' | 'processing' | 'resolved'
  due_at: string | null
  result: string | null
  version: number
  overdue: number
  dueSoon: number
  conditionActive?: boolean
}

export interface FulfillmentCommitment {
  itemId: number
  promisedDate: string | null
  originalDate: string | null
  processingDays: number | null
}

export interface FulfillmentDeliverySource {
  quantity: number
  date: string | null
  orderId: number | null
  orderNo: string
  bound: boolean
  unconfirmed?: boolean
  waitingPutaway?: number
  stage: string
}

export interface FulfillmentDeliveryItem {
  id: number
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  warehouseId: number
  warehouseName: string
  orderedQty?: number
  shippedQty?: number
  reservedQty?: number
  unreservedQty?: number
  stockQty?: number
  expectedQty?: number
  physicalAvailable?: number
  expectedAvailable?: number
  availableQty?: number
  earliestExpectedDate?: string | null
  boundExpectedDate?: string | null
  remaining: number
  physical: number
  boundQty: number
  shortage: number
  unknownQuantity: number
  promisedDate: string | null
  processingDays: number | null
  firstDate: string | null
  allDate: string | null
  delayed: boolean
  state: string
  actualShipDate?: string | null
  deliveryOutcome?: string
  sources: FulfillmentDeliverySource[]
}

export interface FulfillmentDelivery {
  shipDate?: string | null
  commitments: FulfillmentCommitment[]
  items: FulfillmentDeliveryItem[]
  firstDate: string | null
  allDate: string | null
}

export interface PurchaseFulfillmentImpact {
  saleId: number
  orderNo: string
  itemId: number
  productCode: string
  productName: string
  unit: string
  quantity: number
  promisedDate?: string | null
  expectedDate?: string | null
}

export interface InboundWaitingSale {
  saleId: number
  orderNo: string
  customerName: string
  status: number
  waitingQty: number
  promisedDate: string | null
  relation: 'bound' | 'unreserved'
}

export interface FulfillmentDocument {
  type: FulfillmentType
  id: number
  canManage: boolean
  issues: FulfillmentIssue[]
  owners: { id: number; name: string }[]
  commitments: FulfillmentCommitment[]
  expectedDate: string | null
  detectedCount: number
  delivery?: FulfillmentDelivery | null
  activeIssueKinds?: string[]
  impacts: PurchaseFulfillmentImpact[]
  waitingSales?: InboundWaitingSale[]
}

export const getFulfillment = (type: FulfillmentType, id: number, signal?: AbortSignal) =>
  client.get<FulfillmentDocument>(`/fulfillment/${type}/${id}`, { signal, skipGlobalError: true })

export const listFulfillmentIssuesApi = (params?: {
  filter?: 'all' | 'mine' | 'unassigned' | 'overdue' | 'due_soon' | 'resolved'
  documentType?: FulfillmentType | ''
  keyword?: string
  page?: number
  pageSize?: number
}, signal?: AbortSignal) =>
  client.get<PaginatedData<FulfillmentIssue>>('/fulfillment/issues', { params, signal, skipGlobalError: true })

export type FulfillmentCommand =
  | { action: 'sync' }
  | { action: 'dates'; itemId: number; date: string | null; processingDays: number | null; reason: string }
  | { action: 'create'; title: string; reason: string; ownerId?: number | null; dueDate: string | null }
  | { action: 'issue'; issueId: number; operation: 'claim' | 'assign' | 'progress' | 'resolve' | 'reopen'; version: number; result?: string; ownerId?: number | null; dueDate?: string | null }

export function runFulfillmentCommand(type: FulfillmentType, id: number, command: FulfillmentCommand, requestKey: string) {
  const path = `/fulfillment/${type}/${id}`
  const config = { headers: withRequestKeyHeaders(requestKey), skipGlobalError: true }
  if (command.action === 'sync') return client.post(`${path}/sync`, {}, config)
  if (command.action === 'dates') return client.put(`${path}/dates`, command, config)
  if (command.action === 'create') return client.post(`${path}/issues`, command, config)
  return client.patch(`${path}/issues/${command.issueId}`, { ...command, action: command.operation }, config)
}
