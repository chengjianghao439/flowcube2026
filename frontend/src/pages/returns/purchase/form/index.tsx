import { OrderEntryUnitSelect } from '@/components/shared/OrderEntryUnitSelect'
import { usePermission } from '@/hooks/usePermission'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { ReturnToSourceOrder } from '@/pages/returns/ReturnSourceButton'
import { readHandlingSourceId, handlingConfig, mayHandle, handlingQty } from '@/lib/disposalHandlingRecovery'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { useDisposalHandlingSource } from '@/hooks/useDisposalHandlingSource'
import { useDisposalHandlingOperation } from '@/hooks/useDisposalHandlingOperation'
import { HandlingOperationPanel } from '@/pages/disposal/HandlingOperationPanel'
import { ApiClientError } from '@/api/client'
import { captureRefundOwner, refundOwnerCurrent, refundConfig, refundActivityEpoch, subscribeRefund, refundRevision, refundId } from '@/lib/supplierRefundRecovery'
import { SupplierRefundSourceButton } from '@/pages/supplier-refunds/SupplierRefundSourceButton'
import { SUPPLIER_REFUND_STATUS_NAME } from '@/generated/status'
import { money } from '@/lib/format'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { OrderEntrySummaryBar } from '@/components/shared/OrderEntrySummaryBar'
import { QueryErrorState, QueryRefreshError } from '@/components/shared/QueryErrorState'
import { ProductIdentityCells } from '@/components/shared/ProductIdentityCells'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
/**
 * PurchaseReturnFormPage — 采购退货单新建 / 详情页面（独立路由）
 *
 * 路由：
 *   /returns/purchase/new  → 新建模式（空表单）
 *   /returns/purchase/:id  → 查看模式（已有退货单详情 + 操作按钮）
 *
 * 说明：退货单没有「编辑」能力——创建后只能确认（派发到 PDA）或取消，
 * 因此本文件只有 FormView（新建）与 DetailView（详情），没有 EditView。
 */

import { useState, useRef, useEffect, useSyncExternalStore, useId, Fragment } from 'react'
import { useContext } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { readReturnSourceHandoff, type ReturnSourceHandoff } from '@/pages/returns/sourceHandoff'
import { Loader2, Trash2 } from 'lucide-react'
import { ActionBar } from '@/components/shared/ActionBar'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { UnsavedBadge } from '@/components/shared/EditModeBadge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { SectionCard } from '@/components/shared/SectionCard'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { SupplierFinder, ProductFinder, PurchaseSourceOrderFinder } from '@/components/finder'
import { PurchaseReturnSourceItemDialog, type PurchaseReturnSourceItemSelection } from './PurchaseReturnSourceItemDialog'
import { PickerField } from '@/components/shared/PickerField'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MAX_WORKSPACE_TABS, useWorkspaceStore } from '@/store/workspaceStore'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { toast } from '@/lib/toast'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { createRequestKey } from '@/lib/requestKey'
import { cn } from '@/lib/utils'
import {
  createPurchaseReturnApi, confirmPurchaseReturnApi, cancelPurchaseReturnApi,
  getPurchaseReturnSourceOrderApi, getPurchaseReturnDetailApi,
} from '@/api/returns'
import type { PurchaseReturn, PurchaseReturnSourceOrder, PurchaseReturnSourceOrderOption, ReturnItem } from '@/api/returns'
import type { FinderResult } from '@/types/finder'
import type { ProductFinderResult, ProductUnit } from '@/types/products'
import { getProductApi } from '@/api/products'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { captureKitReadOwner, assertKitReadOwner } from '@/hooks/useKits'
import { commercialReadConfig } from '@/api/sale-commercial'
import { useAuthStore } from '@/store/authStore'
import { qtyStep } from '@/lib/qtyStep'
import DataTable from '@/components/shared/DataTable'
import type { TableColumn } from '@/types'

interface DraftItem {
  _key: number
  sourceItemId?: number | null
  productId: number
  productCode: string
  productName: string
  articleNumber?: string | null
  spec?: string | null
  color?: string | null
  unit: string
  entryUnit?: string        // 录入单位（多单位，文档03 Phase4a；无源手工退货可按箱录入）
  units?: ProductUnit[]     // UI-only：该商品多计量单位（供单位下拉），提交前 strip，不发后端
  quantity: number
  unitPrice: number
  originalQty?: number
  returnedQty?: number
  remainingQty?: number
}

export default function PurchaseReturnFormPage() {
  const contextPath = useContext(TabPathContext)
  const location = useLocation()
  const tabPath = contextPath || (location.pathname.startsWith('/returns/purchase/') ? location.pathname + location.search : '/returns/purchase/new')
  const registration = buildWorkspaceTabRegistrationFromPath(tabPath)
  const pathname = tabPath.split(/[?#]/)[0]
  const navigate = useNavigate()
  const isNew = pathname === '/returns/purchase/new'
  const rawId = pathname.split('/').pop() || ''
  const returnId = /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : null

  function closeTab(targetPath = '/returns/purchase') {
    const { removeTab } = useWorkspaceStore.getState()
    removeTab(registration.key)
    navigate(getWorkspaceListPath(targetPath))
  }

  const handlingId = readHandlingSourceId(tabPath)
  if (handlingId === 'invalid' || (handlingId !== null && !isNew)) return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">处理来源参数无效，请从来源列表重新打开；原参数保留</p>
  if (isNew && typeof handlingId === 'number') return <HandlingReturnView sourceId={handlingId} tabPath={tabPath} tabKey={registration.key} />
  if (isNew) return <FormView key={registration.key} tabPath={tabPath} tabKey={registration.key} />
  if (!returnId) return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">退货单路由无效，请从列表重新打开</p>
  return <DetailView returnId={returnId!} closeTab={closeTab} tabPath={tabPath} />
}

// ════════════════════════════════════════════════════════════════════════════
// 新建视图
// ════════════════════════════════════════════════════════════════════════════

interface HandlingReturnProps { source: ReturnType<typeof useDisposalHandlingSource>; write: ReturnType<typeof useDisposalHandlingOperation>; operationUuid: string; requestKey: string }
function HandlingReturnView({ sourceId, tabPath, tabKey }: { sourceId: number; tabPath: string; tabKey: string }) {
  const source = useDisposalHandlingSource(sourceId, 2), [operationUuid] = useState(() => crypto.randomUUID()), [requestKey] = useState(() => createRequestKey('handling-return'))
  const write = useDisposalHandlingOperation(tabKey, source.active, () => source.isCurrent() && mayHandle(P.INVENTORY_DISPOSAL_VIEW, P.RETURN_ORDER_CREATE))
  return <FormView tabPath={tabPath} tabKey={tabKey} handling={{ source, write, operationUuid, requestKey }} />
}
function FormView({ tabPath, tabKey, handling }: { tabPath: string; tabKey: string; handling?: HandlingReturnProps }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const active = useActiveWorkspaceTab(), activeRef = useRef(active)
  activeRef.current = active
  const [createdReturn, setCreatedReturn] = useState<{ id: number; returnNo: string } | null>(null)
  const createdReturnRef = useRef<{ id: number; returnNo: string } | null>(null)
  const [owner] = useState(captureKitReadOwner)
  const sourceSerial = useRef(0), mounted = useRef(true), currentOrderNo = useRef('')
  useAuthStore(state => state.sessionGeneration)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const [supplierFinderOpen, setSupplierFinderOpen] = useState(false)
  const [sourceFinderOpen, setSourceFinderOpen] = useState(false)
  const [supplier, setSupplier] = useState<FinderResult | null>(null)
  const [warehouseId, setWarehouseId] = useState<string>('')
  const [warehouseName, setWarehouseName] = useState('')
  const [remark, setRemark] = useState('')
  const [handoff] = useState(() => readReturnSourceHandoff(tabPath, 'purchase'))
  const handoffActive = useRef(!!handoff && handoff !== 'invalid'), autoAttempted = useRef(false)
  const [orderNo, setOrderNo] = useState(handoff && handoff !== 'invalid' ? handoff.orderNo : '')
  const [loadingSource, setLoadingSource] = useState(false)
  const handlingActivityGeneration = handling?.source.activityGeneration
  useEffect(() => {
    if (handlingActivityGeneration === undefined) return
    // Cancel only this opt-in read's progress; keep the PO text, selected rows and employee inputs.
    sourceSerial.current++
    setLoadingSource(false)
    setSourceFinderOpen(false)
  }, [handlingActivityGeneration])
  const [boundSource, setBoundSource] = useState<PurchaseReturnSourceOrder | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [sourceError, setSourceError] = useState(handoff === 'invalid' ? '原单交接参数无效，请核对来源；可清除后手动录入' : '')
  let ownerCurrent = true
  try { assertKitReadOwner(owner) } catch { ownerCurrent = false }
  const locked = !ownerCurrent || !!createdReturn || !!handling && (handling.write.blocked || !handling.source.current)
  const handlingCurrent = () => !!handling && handling.source.isCurrent() && !handling.write.blocked && activeRef.current && mayHandle(P.INVENTORY_DISPOSAL_VIEW, P.RETURN_ORDER_CREATE)
  // 稳定幂等键：整个原草稿生命周期复用同一 key；确认创建后阻止重复提交，不轮换成新请求。
  const requestKeyRef = useRef(createRequestKey('purchase-return'))

  const [items, setItems] = useState<DraftItem[]>([])
  // 「只能整数」的商品把退货数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies(handling && (!handling.source.current || handling.write.blocked) ? [] : items.map(i => i.productId), handling ? { owner: handling.source.owner, isCurrent: () => handlingCurrent() && mayHandle(P.PRODUCT_VIEW) } : undefined)
  const [counter, setCounter] = useState(0)
  const [finderOpen, setFinderOpen] = useState(false)
  const [sourceItemDialogOpen, setSourceItemDialogOpen] = useState(false)
  const [finderItemKey, setFinderItemKey] = useState<number | null>(null)

  const formRef = useRef<HTMLDivElement>(null)
  const errorPrefix = useId()
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({})
  const errorId = (field: string) => entryErrors[field] ? `${errorPrefix}-${field}` : undefined

  function setEntryError(field: string, message?: string) {
    setEntryErrors(previous => {
      if (previous[field] === message) return previous
      const next = { ...previous }
      if (message) next[field] = message
      else delete next[field]
      return next
    })
  }

  const isDirty = !createdReturn && !!(supplier || warehouseId || remark || orderNo || items.length)
  useDirtyGuard(tabKey, isDirty)

  const sourceDraftSnapshot = JSON.stringify({ supplier, warehouseId, warehouseName, remark, items })
  const sourceDraftRef = useRef(sourceDraftSnapshot), sourceLockedRef = useRef(locked || submitting)
  sourceDraftRef.current = sourceDraftSnapshot; sourceLockedRef.current = locked || submitting

  // 只在这个来源草稿首次挂载、未有原回执/冲突时预载；query 更新与清除不重填。
  useEffect(() => {
    if (handling || autoAttempted.current) return
    autoAttempted.current = true
    if (!handoff || handoff === 'invalid' || sourceLockedRef.current) return
    void loadSourceOrder(handoff.orderNo, handoff)
  })

  function addItem() {
    if (locked || submitting || handling) return
    if (boundSource) {
      if (noReturnableSourceItems) return
      setSourceItemDialogOpen(true)
      return
    }
    if (!supplier) {
      setEntryError('supplier', '请先选择供应商，或先关联原采购单')
      focusOrderEntryField(formRef.current, 'supplier')
      return
    }
    setFinderItemKey(null)
    setFinderOpen(true)
  }

  function handleSourceItemsConfirm(selectedRows: PurchaseReturnSourceItemSelection[]) {
    if (locked || submitting || handling || !boundSource) return
    const nextItems: DraftItem[] = selectedRows.map(({ item, quantity }, index) => ({
      _key: index + 1,
      sourceItemId: item.sourceItemId,
      productId: item.productId,
      productCode: item.productCode,
      productName: item.productName,
      articleNumber: item.articleNumber ?? null,
      spec: item.spec ?? null,
      color: item.color ?? null,
      unit: item.unit,
      quantity,
      unitPrice: item.unitPrice,
      originalQty: item.quantity,
      returnedQty: item.returnedQty,
      remainingQty: item.remainingQty,
    }))
    setCounter(nextItems.length + 1)
    setItems(nextItems)
    setEntryErrors({})
  }
  function removeItem(key: number) {
    if (handling) return
    setItems(previous => previous.filter(item => item._key !== key))
    setEntryError(`item-${key}-quantity`)
    setEntryError(`item-${key}-product`)
  }
  const updateItem = (k: number, field: string, val: string | number) => {
    if ((boundSource && field !== 'quantity') || (handling && (!handlingCurrent() || field !== 'quantity'))) return
    setItems(p => p.map(i => (i._key === k ? { ...i, [field]: val } : i)))
  }

  function handleSupplierConfirm(result: FinderResult) {
    if (locked || submitting || boundSource) return
    setSupplier(result)
    setEntryError('supplier')
  }

  function handleFinderConfirm(product: ProductFinderResult) {
    if (!finderOpen || locked || submitting || handling || boundSource || !Number.isSafeInteger(product.id) || product.id <= 0) return
    const k = finderItemKey ?? counter
    const fields = {
      productId: product.id, productCode: product.code, productName: product.name,
      articleNumber: product.articleNumber ?? null, spec: product.spec ?? null, color: product.color ?? null,
      unit: product.unit, entryUnit: product.unit, units: [], unitPrice: product.costPrice ?? 0,
    }
    if (finderItemKey === null) {
      setCounter(c => c + 1)
      setItems(prev => [...prev, { _key: k, quantity: 1, ...fields }])
    } else {
      setItems(prev => prev.map(item => item._key === k ? { ...item, ...fields } : item))
    }
    // 拉多计量单位供单位下拉（无辅助单位则下拉不出现、按基本单位录入）
    getProductApi(product.id)
      .then(full => { const units = full?.units ?? []; setItems(prev => prev.map(i => (i._key === k && i.productId === product.id ? { ...i, units } : i))) })
      .catch(() => { /* 拉取失败：按基本单位录入 */ })
    setEntryError('add')
    setEntryError(`item-${k}-product`)
    setEntryError(`item-${k}-quantity`)
  }

  const clearSourceBinding = () => {
    if (handling || createdReturnRef.current || locked || submitting) return
    handoffActive.current = false
    sourceSerial.current++; currentOrderNo.current = ''; setLoadingSource(false); setSourceError(''); setSourceFinderOpen(false); setSourceItemDialogOpen(false)
    setBoundSource(null)
    setEntryErrors({})
    setOrderNo('')
    setSupplier(null)
    setWarehouseId(''); setWarehouseName('')
    setItems([])
  }

  function handleSourceOrderSelect(picked: PurchaseReturnSourceOrderOption) {
    if (sourceLockedRef.current || (handling && (!handlingCurrent() || !handling.source.data || boundSource))) return
    const nextNo = picked.orderNo.trim()
    if (!nextNo) return
    setOrderNo(nextNo)
    setSourceError('')
    setEntryError('source')
    void loadSourceOrder(nextNo, undefined, { autoFillItems: false })
  }

  async function loadSourceOrder(number = orderNo, carried?: ReturnSourceHandoff, options?: { autoFillItems?: boolean }) {
    if (sourceLockedRef.current || (handling && (!handlingCurrent() || !handling.source.data || boundSource))) return
    const trimmed = number.trim()
    const expected = carried ?? (handoffActive.current && handoff && handoff !== 'invalid' ? handoff : undefined)
    const autoFillItems = options?.autoFillItems ?? true
    const draftAtRead = sourceDraftRef.current
    if (!trimmed) {
      setEntryError('source', '请先选择关联原采购单')
      focusOrderEntryField(formRef.current, 'source')
      return
    }
    const serial = ++sourceSerial.current
    currentOrderNo.current = trimmed
    setLoadingSource(true); setSourceError(''); setEntryError('source')
    try {
      assertKitReadOwner(owner)
      const source = await getPurchaseReturnSourceOrderApi(trimmed, handling ? handlingConfig(handling.source.owner) : commercialReadConfig(owner))
      if (!mounted.current || serial !== sourceSerial.current || currentOrderNo.current.trim() !== trimmed) return
      assertKitReadOwner(owner)
      if (sourceLockedRef.current || (handling && !handlingCurrent())) return
      if (sourceDraftRef.current !== draftAtRead) { setSourceError('草稿已修改，来源未覆盖输入；请核对后手动载入'); return }
      if (!source || !Number.isSafeInteger(source.id) || source.id <= 0 || source.orderNo !== trimmed || (expected && (source.id !== expected.id || source.orderNo !== expected.orderNo))) throw new Error('来源身份不符，原单号和草稿已保留，请重新核对')
      if (handling) {
        const origin = handling.source.data!.source
        if (source.warehouseId !== origin.warehouseId || !source.items.some(i => i.productId === origin.productId && i.unit === origin.unit && Number.isSafeInteger(i.sourceItemId) && i.sourceItemId > 0 && i.remainingQty > 0)) throw Error('该原采购单没有本来源商品、原仓、基本单位的准确可退行；不会降级手工退货')
      }
      setBoundSource(source)
      setSupplier({ id: source.supplierId, code: '', name: source.supplierName })
      setWarehouseId(String(source.warehouseId)); setWarehouseName(source.warehouseName)
      setEntryErrors({})
      const returnableSourceItems = source.items.filter(item => item.remainingQty > 0)
      const nextItems: DraftItem[] = (handling || !autoFillItems ? [] : returnableSourceItems)
        .map((item, index) => ({
          _key: index + 1,
          sourceItemId: item.sourceItemId,
          productId: item.productId,
          productCode: item.productCode,
          productName: item.productName,
          articleNumber: item.articleNumber ?? null,
          spec: item.spec ?? null,
          color: item.color ?? null,
          unit: item.unit,
          quantity: item.remainingQty,
          unitPrice: item.unitPrice,
          originalQty: item.quantity,
          returnedQty: item.returnedQty,
          remainingQty: item.remainingQty,
        }))
      setCounter(nextItems.length + 1)
      setItems(nextItems)
      if (handling) toast.success('已载入原采购单，请明确选择对应的可退行')
      else if (!returnableSourceItems.length) toast.warning('该原单已无剩余可退数量')
      else if (!autoFillItems) toast.success(`已关联原采购单 ${source.orderNo}，请点击「添加商品」选择退货明细`)
      else toast.success('已载入原单真实明细与成交价')
    } catch (e) { if (mounted.current && serial === sourceSerial.current && (!handling || handlingCurrent())) setSourceError(e instanceof Error ? e.message : '来源读取失败，输入已保留') }
    finally { if (mounted.current && serial === sourceSerial.current && (!handling || handlingCurrent())) setLoadingSource(false) }
  }

  function openCreatedReturn(res: { id: number; returnNo: string }) {
    if (handling && !handling.write.canApply(res)) return
    const workspace = useWorkspaceStore.getState()
    if (!mounted.current || !activeRef.current || workspace.activeKey !== tabKey) return
    try { assertKitReadOwner(owner) } catch { return }
    const path = `/returns/purchase/${res.id}`
    const hasOriginal = workspace.tabs.some(tab => tab.key === tabKey)
    const hasDetail = workspace.tabs.some(tab => tab.key === path)
    if (!hasDetail && workspace.tabs.length - (hasOriginal ? 1 : 0) >= MAX_WORKSPACE_TABS) {
      toast.warning('工作区标签已满，请先关闭不需要的页面，再查看已创建退货单')
      return
    }
    // 已确认的原草稿先腾自己的位置，不能让 addTab 的 LRU 驱逐另一份草稿。
    if (hasOriginal) workspace.removeTab(tabKey)
    if (workspace.addTab({ key: path, title: res.returnNo, path })) navigate(path)
  }

  async function handleSubmit() {
    if (createdReturnRef.current || locked || submitting || loadingSource) return
    const handlingBudget = handling?.source.data?.source.budget
    if (handling && (!handlingCurrent() || !handlingBudget)) return
    const selectedItems = boundSource && !handling ? items.filter(item => item.quantity !== 0) : items
    const errors: Record<string, string> = {}
    if (handling && !boundSource) {
      errors.source = '请先载入准确的原采购单'
    } else if (handoffActive.current && !boundSource) {
      errors.source = '请先载入并核对原单，或清除来源后按手工退货填写'
    } else if (handlingBudget && (items.length !== 1 || !items[0].sourceItemId)) {
      errors['source-selection'] = '请选择准确的原采购行'
    } else {
      if (!supplier) errors.supplier = '请选择供应商'
      if (!warehouseId) errors.warehouse = '请选择仓库'
      if (!selectedItems.length) {
        const target = items.length ? `item-${items[0]._key}-quantity` : boundSource ? (noReturnableSourceItems ? 'details' : 'add') : 'add'
        errors[target] = boundSource ? (items.length ? '请填写至少一条正数退货明细' : '请点击「添加商品」选择退货明细') : '请添加至少一条退货明细'
      }
      for (const item of selectedItems) {
        const quantityField = `item-${item._key}-quantity`
        if (!item.productId) errors[`item-${item._key}-product`] = '请选择退货商品'
        if (!Number.isFinite(item.quantity) || item.quantity <= 0) errors[quantityField] = '退货数量须大于零'
        else if (handlingBudget && item.quantity > Math.min(item.remainingQty ?? 0, handlingBudget.availableQuantity)) errors[quantityField] = '不得超过可关联及剩余可退数量'
        else if (handlingBudget && !handlingQty(item.quantity)) errors[quantityField] = '请填写有效的基本数量，最多两位小数'
        else if (boundSource && item.quantity > (item.remainingQty ?? 0)) errors[quantityField] = '不得超过原行剩余可退数量'
      }
    }
    setEntryErrors(errors)
    const invalidFields = Object.keys(errors)
    if (invalidFields.length) {
      if (!invalidFields.some(field => focusOrderEntryField(formRef.current, field))) focusOrderEntryField(formRef.current, 'source')
      return
    }

    try {
      assertKitReadOwner(owner)
      setSubmitting(true)
      const payload = {
        supplierId: supplier!.id, supplierName: supplier!.name,
        warehouseId: +warehouseId, warehouseName,
        purchaseOrderId: boundSource ? boundSource.id : undefined,
        purchaseOrderNo: boundSource?.orderNo || orderNo.trim() || undefined,
        remark: remark.trim() || undefined,
        items: selectedItems.map(({ _key, originalQty, returnedQty, remainingQty, units, ...r }) => r),
        ...(handling?.source.data ? { disposalSource: { sourceId: handling.source.data.source.id, expectedRevision: handling.source.data.source.revision, operationUuid: handling.operationUuid } } : {}),
      }
      const res = handling?.source.data
        ? await handling.write.submit({ kind: 'purchase_return', draftIdentity: tabKey, sourceId: handling.source.data.source.id, intentUuid: handling.source.data.source.intentUuid, operationUuid: handling.operationUuid, requestKey: handling.requestKey, path: '/returns/purchase', action: 'disposal.handling.purchase_return.create', body: payload }, (body, key, config) => createPurchaseReturnApi(body, key, config))
        : await createPurchaseReturnApi(payload, requestKeyRef.current)
      if (!mounted.current || !res || !('returnNo' in res) || (handling && !handling.write.canApply(res))) return
      assertKitReadOwner(owner)
      createdReturnRef.current = res; setCreatedReturn(res)
      try { await qc.invalidateQueries({ queryKey: ['returns'] }) } catch { /* 原创建已确认，列表刷新失败也不能再次提交。 */ }
      if (!mounted.current || (handling && !handling.write.canApply(res))) return
      assertKitReadOwner(owner)
      toast.success(`采购退货单 ${res.returnNo} 已创建`)
      openCreatedReturn(res)
    } catch (_) {
    } finally { if (mounted.current) setSubmitting(false) }
  }

  const total = items.reduce((s, i) => s + i.quantity * i.unitPrice, 0)
  const noReturnableSourceItems = boundSource !== null && !boundSource.items.some(item => item.remainingQty > 0)

  return (
    <div ref={formRef} className="desktop-document-form desktop-entry-controls flex flex-col gap-3">
      <ActionBar
        title="新建采购退货单"
        description={`${handling ? `处理来源：${handling.source.data?.source.productName ?? '核对中'}；可关联基本量 ${handling.source.data?.source.budget.availableQuantity ?? '—'}。请选择准确采购单并明确选择原采购行。` : ''}${boundSource ? `已锚定原单 ${boundSource.orderNo}。商品、单位和原成交价只读；可按行填写本次退货数量，填 0 或移除表示本次不退，数量不得超过剩余可退量。` : '本系统原单请点击选择原采购单；无本系统原单的旧系统退货，可手工选择供应商、仓库与商品填写。'}`}
        subtitle={<UnsavedBadge show={isDirty} />}
        rightActions={
          <Button onClick={handleSubmit} disabled={submitting || locked || loadingSource || noReturnableSourceItems} className="gap-1.5">
            {submitting ? (<><Loader2 className="h-4 w-4 motion-safe:animate-spin" />创建中…</>) : '创建退货单'}
          </Button>
        }
      />

      {handling && <>{handling.source.error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">{handling.source.error}</p>}<HandlingOperationPanel write={handling.write} />
      {boundSource && handling.source.data && <section aria-label="选择原采购行" className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
        <p className="font-medium">匹配来源的原采购行（同商品多行须明确选择）</p>
        <OrderFieldError id={errorId('source-selection')}>{entryErrors['source-selection']}</OrderFieldError>
        <div className="flex flex-wrap items-start gap-2">
          {boundSource.items.filter(item => item.productId === handling.source.data!.source.productId && item.unit === handling.source.data!.source.unit && item.remainingQty > 0).map((item, index) => {
            const choiceField = `source-choice-${item.sourceItemId}`
            return <div key={item.sourceItemId}>
              <Button data-entry-field="source-selection" variant="outline" disabled={locked || submitting} aria-describedby={errorId(choiceField) ?? errorId('source-selection')} onClick={() => {
                if (!handlingCurrent()) return
                if (remark || items.length) { setEntryError(choiceField, '已有输入，未覆盖；请保留并核对'); return }
                setEntryErrors({})
                setItems([{ _key: 1, sourceItemId: item.sourceItemId, productId: item.productId, productCode: item.productCode, productName: item.productName, articleNumber: item.articleNumber, spec: item.spec, color: item.color, unit: item.unit, quantity: 0, unitPrice: item.unitPrice, entryUnit: item.unit, units: [], originalQty: item.quantity, returnedQty: item.returnedQty, remainingQty: item.remainingQty }])
                setCounter(2)
              }}>选择原采购第 {index + 1} 行（剩余 {item.remainingQty} {item.unit}，原价 {money(item.unitPrice)}）</Button>
              <OrderFieldError id={errorId(choiceField)} className="mt-1">{entryErrors[choiceField]}</OrderFieldError>
            </div>
          })}
        </div>
      </section>}
      </>}
      {createdReturn && <div role="status" className="rounded-md border border-success/30 bg-success/5 p-3 space-y-2 text-sm"><p>退货单 {createdReturn.returnNo} 已创建，可查看单据。</p><Button variant="outline" disabled={!ownerCurrent} onClick={() => openCreatedReturn(createdReturn)}>查看已创建退货单</Button></div>}
      {(sourceError || !ownerCurrent) && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">{sourceError || '登录或服务器已变化，草稿保留'}</p>}
      <fieldset disabled={locked || submitting} className="contents">
      <SectionCard title="退货信息" compact contentClassName="px-4 py-3 [&_label]:text-xs [&_label]:font-medium [&_label]:text-foreground">
        <div className="desktop-form-fields flex flex-wrap items-start gap-4">
          <div data-entry-field="supplier" className="w-[272px] shrink-0 space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-supplier`}>供应商 *</Label>
            {handling ? <p className="py-2">{supplier?.name || '由准确原采购单确定'}</p> : <PickerField
              id={`${errorPrefix}-field-supplier`}
              value={supplier?.name ?? ''}
              placeholder="点击选择供应商…"
              disabled={!!boundSource}
              onOpen={() => setSupplierFinderOpen(true)}
              onDoubleClick={() => { setSupplierFinderOpen(false); navigate('/suppliers') }}
              aria-invalid={!!entryErrors.supplier}
              aria-describedby={errorId('supplier')}
              className={cn(entryErrors.supplier && 'border-destructive/60 bg-destructive/5')}
            />}
            <OrderFieldError id={errorId('supplier')}>{entryErrors.supplier}</OrderFieldError>
          </div>
          <div data-entry-field="warehouse" className="w-56 shrink-0 space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-warehouse`}>退货仓库 *</Label>
            {handling ? <p className="py-2">{warehouseName || handling.source.data?.source.warehouseName || '原仓核对中'}</p> : <WarehouseSelect
              id={`${errorPrefix}-field-warehouse`}
              value={warehouseId ? +warehouseId : null}
              onChange={(id, name) => { setWarehouseId(id ? String(id) : ''); setWarehouseName(name); setEntryError('warehouse') }}
              placeholder="选择仓库"
              disabled={!!boundSource || !!handling}
              aria-invalid={!!entryErrors.warehouse}
              aria-describedby={errorId('warehouse')}
              className={cn(entryErrors.warehouse && 'border-destructive/60 bg-destructive/5')}
            />}
            <OrderFieldError id={errorId('warehouse')}>{entryErrors.warehouse}</OrderFieldError>
          </div>
          <div data-entry-field="source" className="w-64 shrink-0 space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-source`}>关联原采购单</Label>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <PickerField
                  id={`${errorPrefix}-field-source`}
                  value={loadingSource && orderNo ? `${orderNo}（载入中…）` : orderNo}
                  placeholder="点击选择原采购单…"
                  disabled={locked || submitting || (!!handling && !!boundSource)}
                  onOpen={() => {
                    if (loadingSource) return
                    if (handling && !handlingCurrent()) return
                    setSourceFinderOpen(true)
                  }}
                  onClear={!handling && (boundSource || orderNo) ? clearSourceBinding : undefined}
                  aria-invalid={!!entryErrors.source}
                  aria-describedby={errorId('source')}
                  className={cn(entryErrors.source && 'border-destructive/60 bg-destructive/5')}
                />
              </div>
              {!handling && !boundSource && !orderNo && sourceError && (
                <Button type="button" variant="ghost" size="sm" onClick={clearSourceBinding}>清除</Button>
              )}
              {!boundSource && orderNo.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void loadSourceOrder()}
                  disabled={loadingSource || locked || submitting}
                >
                  {loadingSource ? '载入中…' : '载入'}
                </Button>
              )}
            </div>
            <OrderFieldError id={errorId('source')}>{entryErrors.source}</OrderFieldError>
          </div>
          <div className="desktop-field-wide flex-1 space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-remark`}>备注</Label>
            <Input id={`${errorPrefix}-field-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} placeholder="选填" />
          </div>
        </div>

      </SectionCard>

      <SectionCard
        title="退货明细"
        compact
        noPadding
        actions={!handling && (!boundSource || !noReturnableSourceItems) ? (
          <div data-entry-field="add" className="flex flex-wrap items-center gap-2">
            <OrderFieldError id={errorId('add')}>{entryErrors.add}</OrderFieldError>
            <Button type="button" size="sm" variant="outline" aria-describedby={errorId('add')} onClick={addItem}>添加商品</Button>
          </div>
        ) : undefined}
        footer={
          <OrderEntrySummaryBar
            embedded
            rowCount={items.length}
            totalLabel="退货金额"
            totalValue={money(total)}
          />
        }
      >
        {items.length === 0 ? (
          <div data-entry-field="details" className="flex min-h-32 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
            {boundSource ? (
              <>
                <p className="text-sm text-muted-foreground">
                  {noReturnableSourceItems
                    ? '原采购单暂无剩余可退数量。'
                    : handling
                      ? '请先选择本次退货的原采购行。'
                      : `已关联原采购单 ${boundSource.orderNo}，请点击右上角「添加商品」查看订单明细并选择退货商品。`}
                </p>
                <OrderFieldError>{entryErrors.details}</OrderFieldError>
                <ReturnToSourceOrder kind="purchase" sourceId={boundSource.id} sourceNo={boundSource.orderNo} />
              </>
            ) : <p className="text-sm text-muted-foreground">{handling ? '请载入原采购单并选择准确的来源。' : '请先选择原采购单，或直接添加本次退货的商品。'}</p>}
          </div>
        ) : (
          <div role="region" tabIndex={0} aria-label="采购退货商品明细" className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ResizableTable columns={[...productIdentityColumns({ compact: true }).map(col => ({ ...col, width: 440 })), { key: 'unit', title: '单位', width: 72, align: 'center' }, { key: 'quantity', title: '数量', width: 112, align: 'right' }, { key: 'unitPrice', title: '单价 (¥)', width: 120, align: 'right' }, { key: 'amount', title: '金额', width: 112, align: 'right' }, { key: 'actions', title: '操作', width: 60, align: 'center' }]} columnStorageKey="purchase-return-entry-items" minWidth={820}>
              <tbody>
                {items.map((item, index) => {
                  const productField = `item-${item._key}-product`
                  const quantityField = `item-${item._key}-quantity`
                  return (
                    <Fragment key={item._key}>
                      <tr className={cn('border-border/40 transition-colors hover:bg-muted/20', (item.originalQty == null && item.returnedQty == null) && 'border-b')}>
                        <ProductIdentityCells compact product={item} nameContent={
                          <div data-entry-field={productField} className="space-y-1">
                            <button
                              aria-invalid={!!entryErrors[productField]}
                              aria-describedby={errorId(productField)}
                              type="button"
                              disabled={!!boundSource}
                              onClick={() => { setFinderItemKey(item._key); setFinderOpen(true) }}
                              onDoubleClick={() => { setFinderOpen(false); setFinderItemKey(null); navigate('/products') }}
                              className={cn(
                                'max-w-full text-left font-medium text-foreground underline-offset-2 hover:text-primary hover:underline disabled:cursor-default disabled:no-underline disabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]',
                                entryErrors[productField] && 'text-destructive-ink',
                              )}
                            >
                              {item.productName
                                ? <span className="break-words">{item.productName}</span>
                                : <span className="font-normal text-muted-foreground">点击选择商品…</span>}
                            </button>
                            <OrderFieldError id={errorId(productField)}>{entryErrors[productField]}</OrderFieldError>
                          </div>
                        } />
                        <td className="py-2.5 text-center text-muted-body">
                          {(!boundSource && item.units && item.units.filter(u => !u.isBase).length > 0) ? (
                            <OrderEntryUnitSelect
                              label={`${item.productName || '商品'}录入单位`}
                              value={item.entryUnit || item.unit || ''}
                              units={item.units || []}
                              onChange={value => updateItem(item._key, 'entryUnit', value)}
                            />
                          ) : ((item.entryUnit && item.entryUnit !== item.unit) ? item.entryUnit : (item.unit || '—'))}
                        </td>
                        <td data-entry-field={quantityField} className="py-2.5 text-right">
                          <Input quantity
                            aria-invalid={!!entryErrors[quantityField]}
                            aria-describedby={errorId(quantityField)}
                            onQuantityError={message => setEntryError(quantityField, message ?? undefined)}
                            type="number" min={boundSource && !handling ? '0' : '0.01'} max={boundSource ? item.remainingQty : undefined} step={qtyStep(allowDecimalOf(item.productId))} placeholder="数量"
                            aria-label={`第 ${index + 1} 行退货数量`}
                            value={item.quantity}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateItem(item._key, 'quantity', +e.target.value)}
                            className="ml-auto w-24 text-right text-sm tabular-nums"
                          />
                          <OrderFieldError id={errorId(quantityField)} className="mt-1 text-right">{entryErrors[quantityField]}</OrderFieldError>
                          {item.entryUnit && item.entryUnit !== item.unit && (() => {
                            const rate = Number((item.units || []).find(u => u.unitName === item.entryUnit)?.conversionRate ?? 1)
                            return <p className="mt-1 text-right text-xs text-muted-foreground tabular-nums">= {(item.quantity * rate).toLocaleString()} {item.unit}</p>
                          })()}
                        </td>
                        <td className="py-2.5 text-right">
                          <Input
                            type="number" min="0" step="0.01" placeholder="单价"
                            aria-label={`第 ${index + 1} 行退货单价`}
                            value={item.unitPrice}
                            disabled={!!boundSource}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateItem(item._key, 'unitPrice', +e.target.value)}
                            className="ml-auto w-28 text-right text-sm tabular-nums"
                          />
                        </td>
                        <td className="py-2.5 text-right font-medium tabular-nums">{money(item.quantity * item.unitPrice)}</td>
                        <td className="py-2.5 text-center">
                          <Button type="button" size="sm" variant="ghost" disabled={!!handling} aria-label={`移除第 ${index + 1} 行退货明细`} className="h-7 w-7 rounded-md p-0 text-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive-ink" onClick={() => removeItem(item._key)}><Trash2 className="h-4 w-4" aria-hidden="true" /></Button>
                        </td>
                      </tr>
                      {(item.originalQty != null || item.returnedQty != null) && (
                        <tr className="border-b border-border/40">
                          <td colSpan={6} className="pb-2.5 pt-0 text-xs text-muted-foreground tabular-nums">
                            原单数量 {Number(item.originalQty || 0).toFixed(2)}，已退 {Number(item.returnedQty || 0).toFixed(2)}，剩余可退 {Number(item.remainingQty || 0).toFixed(2)}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </ResizableTable>
          </div>
        )}
      </SectionCard>

      {!handling && <ProductFinder
        open={finderOpen}
        warehouseName={warehouseName}
        warehouseId={warehouseId ? +warehouseId : null}
        onConfirm={handleFinderConfirm}
        onClose={() => { setFinderOpen(false); setFinderItemKey(null) }}
      />}
      </fieldset>
      {!handling && <SupplierFinder
        open={supplierFinderOpen && !boundSource && !locked && !submitting}
        onClose={() => setSupplierFinderOpen(false)}
        onConfirm={handleSupplierConfirm}
      />}
      <PurchaseSourceOrderFinder
        open={sourceFinderOpen && !locked && !submitting && !loadingSource && !(handling && !!boundSource)}
        onClose={() => setSourceFinderOpen(false)}
        onConfirm={handleSourceOrderSelect}
        supplierId={!handling && !boundSource ? (supplier?.id ?? null) : null}
        supplierName={!handling && !boundSource ? (supplier?.name ?? null) : null}
        warehouseId={handling?.source.data?.source.warehouseId ?? null}
        productId={handling?.source.data?.source.productId ?? null}
        unit={handling?.source.data?.source.unit ?? null}
        readConfig={handling ? handlingConfig(handling.source.owner) : commercialReadConfig(owner)}
        readKey={handling ? `${handling.source.owner.epoch}:${handling.source.activityGeneration}` : `${owner.baseURL ?? ''}:${owner.sessionGeneration}`}
        isCurrent={handling ? handlingCurrent : () => {
          try { assertKitReadOwner(owner); return !sourceLockedRef.current } catch { return false }
        }}
      />
      {!handling && <PurchaseReturnSourceItemDialog
        open={sourceItemDialogOpen && !!boundSource && !locked && !submitting}
        source={boundSource}
        initialQuantities={Object.fromEntries(items.filter(i => i.sourceItemId != null && i.quantity > 0).map(i => [i.sourceItemId!, i.quantity]))}
        onConfirm={handleSourceItemsConfirm}
        onClose={() => setSourceItemDialogOpen(false)}
      />}
      <div className="h-4" />
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 详情视图
// ════════════════════════════════════════════════════════════════════════════

const TASK_PROGRESS_STEPS = [
  { status: 2, label: '拣货中' },
  { status: 6, label: '待出库' },
  { status: 7, label: '已出库' },
]

function TaskProgressCard({ task }: { task: PurchaseReturn['task'] }) {
  if (!task) return null
  const currentIdx = TASK_PROGRESS_STEPS.findIndex(s => s.status === task.status)
  const isCancelled = task.status === 8
  return (
    <div className="rounded-lg border border-border bg-card p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">出库进度（PDA 拣货 → 出库）</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">仓库任务：{task.taskNo}</p>
        </div>
        {isCancelled ? (
          <SoftStatusLabel label="已取消" tone="danger" />
        ) : (
          <SoftStatusLabel label={task.statusName} tone={task.status === 7 ? 'success' : 'active'} />
        )}
      </div>
      {!isCancelled && (
        <div className="flex items-center gap-1">
          {TASK_PROGRESS_STEPS.map((step, idx) => {
            const isDone = currentIdx >= 0 && idx < currentIdx
            const isCurrent = idx === currentIdx
            return (
              <div key={step.status} className="flex items-center gap-1 flex-1 last:flex-none">
                <div className={`flex items-center gap-1.5 px-2 py-1 rounded-[8px] text-xs font-medium whitespace-nowrap ${
                  isDone ? 'bg-accent text-accent-foreground'
                    : isCurrent ? 'bg-warning/10 text-warning-ink border border-warning/30'
                    : 'bg-muted/30 text-muted-foreground'
                }`}>
                  <span>{isDone ? '✓' : isCurrent ? '●' : '○'}</span>
                  <span>{step.label}</span>
                </div>
                {idx < TASK_PROGRESS_STEPS.length - 1 && (
                  <div className={`h-px flex-1 min-w-[8px] ${isDone ? 'bg-primary/30' : 'bg-border'}`} />
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function DetailView({ returnId }: { returnId: number; closeTab: () => void; tabPath: string }) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const canConfirm = can(P.RETURN_ORDER_CONFIRM)
  const canCancel = can(P.RETURN_ORDER_CANCEL)
  const canViewRefunds = can(P.SUPPLIER_REFUND_VIEW)
  useSyncExternalStore(subscribeRefund, refundRevision)
  const [confirmOwner] = useState(captureRefundOwner), active = useActiveWorkspaceTab(), confirmActive = useRef({active,generation:0})
  if (confirmActive.current.active !== active) confirmActive.current.generation++
  confirmActive.current.active = active
  const [confirmError, setConfirmError] = useState<{message:string;purchaseReturnId?:number;current:()=>boolean} | null>(null)
  const qc = useQueryClient()
  const detailQuery = useQuery({
    queryKey: ['return-purchase-detail', returnId],
    queryFn: () => getPurchaseReturnDetailApi(returnId),
    enabled: active && !!returnId,
    refetchInterval: active ? 8000 : false,
  })
  const ret = detailQuery.data
  useWorkspaceTabTitle(ret?.returnNo)
  const isLoading = detailQuery.isLoading

  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [pending, setPending] = useState(false)

  async function handleConfirm() {
    if (!canConfirm) return
    const generation = confirmActive.current.generation, activity = refundActivityEpoch()
    const current = () => confirmActive.current.active && confirmActive.current.generation === generation && refundActivityEpoch() === activity && refundOwnerCurrent(confirmOwner)
    if (!current() || !ret || ret.id !== returnId || ret.status !== 1) return
    const purchaseOrderId = ret.purchaseOrderId
    try {
      setPending(true)
      await confirmPurchaseReturnApi(returnId, { ...refundConfig(confirmOwner), skipGlobalError: true })
      if (!current()) return
      await qc.invalidateQueries({ queryKey: ['return-purchase-detail', returnId] })
      if (!current()) return
      await qc.invalidateQueries({ queryKey: ['returns'] })
      if (!current()) return
      toast.success('已确认，已派发到 PDA')
    } catch (error) {
      if (!current()) return
      const data = error instanceof ApiClientError ? error.data : null
      const source = data && typeof data === 'object' ? data as Record<string,unknown> : null
      const exact = error instanceof ApiClientError && error.status === 409 && error.code === 'PURCHASE_RETURN_REFUND_REQUIRED'
        && refundId(purchaseOrderId) && source?.purchaseReturnId === returnId && source?.purchaseOrderId === purchaseOrderId
      setConfirmError({ message: error instanceof Error ? error.message : '采购退货确认失败，请核对原单', purchaseReturnId: exact ? returnId : undefined, current })
    } finally { if (current()) { setPending(false); setConfirmOpen(false) } }
  }
  async function handleCancel() {
    if (!canCancel) return
    try {
      setPending(true)
      const result = await cancelPurchaseReturnApi(returnId)
      await qc.invalidateQueries({ queryKey: ['return-purchase-detail', returnId] })
      await qc.invalidateQueries({ queryKey: ['returns'] })
      if (result?.pendingCancel) toast.warning('取消处理中，请先按原任务完成实物归还，完成后再次确认取消')
      else toast.success('已取消')
    } finally { setPending(false); setCancelOpen(false) }
  }

  if (isLoading) {
    return <div role="status" className="flex h-40 items-center justify-center text-muted-body"><Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />加载中…</div>
  }
  if (!ret) {
    return (
      <div className="desktop-document-detail flex flex-col gap-3">
        <ActionBar title="采购退货单" description="查看采购退货明细与执行进度。" />
        {detailQuery.isError ? (
          <QueryErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} title="采购退货单加载失败" />
        ) : (
          <p className="flex h-40 items-center justify-center text-sm text-muted-foreground">采购退货单不存在或已删除</p>
        )}
      </div>
    )
  }

  return (
    <div className="desktop-document-detail flex flex-col gap-3">
      <ActionBar
        title={ret.returnNo}
        description="查看采购退货明细与执行进度。"
        subtitle={<StatusBadge type="returns" status={ret.status} />}
        rightActions={
          <>
            {canCancel && (ret.status === 1 || ret.status === 2) && (
              <div role="group" aria-label="退货撤销操作" className="flex items-center gap-2 border-r border-border pr-2">
                <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5" disabled={pending} onClick={() => setCancelOpen(true)}>
                  取消
                </Button>
              </div>
            )}
            {canConfirm && ret.status === 1 && (
              <Button disabled={pending} onClick={() => setConfirmOpen(true)}>确认（派发到 PDA）</Button>
            )}
          </>
        }
      />

      {detailQuery.isError && <QueryRefreshError label="采购退货单" fetching={detailQuery.isFetching} onRetry={() => void detailQuery.refetch()} />}
      {confirmError?.current() && <section data-pr-refund-error role="alert" className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">
        <p>{confirmError.message}</p>
        {confirmError.purchaseReturnId && (ret.status === 1 || ret.status === 2) && <SupplierRefundSourceButton purchaseReturnId={confirmError.purchaseReturnId} disabled={detailQuery.isFetching || detailQuery.isError || detailQuery.isPaused}/>}
      </section>}
      {ret.purchaseOrderId && (ret.status === 1 || ret.status === 2) && (
        <section className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
          <p>供应商退款与实物退货分别办理。若原采购应付已付并形成负余额，可从本采购退货核对原付款分配并登记供应商退款。</p>
          <SupplierRefundSourceButton purchaseReturnId={ret.id} disabled={detailQuery.isFetching || detailQuery.isError || detailQuery.isPaused} />
        </section>
      )}
      {ret.supplierRefunds && ret.supplierRefunds.length > 0 && (
        <SectionCard title={`关联供应商退款（${ret.supplierRefunds.length}）`} compact contentClassName="p-3">
          <div className="space-y-2">
            {ret.supplierRefunds.map(rf => (
              <div key={rf.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-doc-code">{rf.refundNo}</span>
                  <SoftStatusLabel
                    label={(SUPPLIER_REFUND_STATUS_NAME as Record<number, string>)[rf.status] || `状态 ${rf.status}`}
                    tone={rf.status === 3 ? 'success' : rf.status === 4 ? 'danger' : rf.status === 2 ? 'active' : 'draft'}
                  />
                  <span className="tabular-nums font-medium">{money(rf.amount)}</span>
                  {rf.refundDate && <span className="text-xs text-muted-foreground tabular-nums">回款日 {rf.refundDate}</span>}
                </div>
                {canViewRefunds && (
                  <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs"
                    onClick={() => navigate('/supplier-refunds')}>
                    前往供应商退款台账
                  </Button>
                )}
              </div>
            ))}
          </div>
        </SectionCard>
      )}
      <OrderDetailSections type="purchase-return" id={ret.id} progress={ret.task ? <TaskProgressCard task={ret.task} /> : undefined}>
      <SectionCard title="基础信息" compact contentClassName="p-3">
        <OrderFacts>
          <OrderFact label="供应商">{ret.supplierName}</OrderFact>
          <OrderFact label="仓库">{ret.warehouseName}</OrderFact>
          <OrderFact label="关联采购单">
            {ret.purchaseOrderId && ret.purchaseOrderNo
              ? <ReturnToSourceOrder kind="purchase" sourceId={ret.purchaseOrderId} sourceNo={ret.purchaseOrderNo} showNumber />
              : ret.purchaseOrderNo || '—'}
          </OrderFact>
          <OrderFact label="经办人">{ret.operatorName}</OrderFact>
          <OrderFact label="创建时间"><span className="tabular-nums">{formatDisplayDateTime(ret.createdAt)}</span></OrderFact>
          {ret.remark && <OrderFact label="备注" className="sm:col-span-2">{ret.remark}</OrderFact>}
        </OrderFacts>
      </SectionCard>

      <SectionCard title="退货明细" compact noPadding
        contentClassName="[&>.desktop-table]:!rounded-none [&>.desktop-table]:!border-0 [&>.desktop-table]:!shadow-none">
        <DataTable
          columns={[
            ...productIdentityColumns({ compact: true }),
            { key: 'unit', title: '单位', width: 70, render: (_, item) => <span className="text-muted-foreground">{(item.entryUnit && item.entryUnit !== item.unit) ? item.entryUnit : item.unit}</span> },
            { key: 'quantity', title: '数量', width: 120, align: 'right', render: (v, item) => (item.entryUnit && item.entryUnit !== item.unit && item.entryQty != null)
              ? <span className="tabular-nums">{item.entryQty} {item.entryUnit}<span className="ml-1 text-xs text-muted-foreground">（{Number(v)} {item.unit}）</span></span>
              : <span className="tabular-nums">{String(v)}</span> },
            { key: 'unitPrice', title: '单价', width: 120, align: 'right', render: (v, item) => (item.entryUnit && item.entryUnit !== item.unit && item.entryQty && item.entryQty > 0)
              ? <span className="tabular-nums" title={`¥${Number(v).toFixed(4)} / ${item.unit}`}>{money(item.amount / item.entryQty)}/{item.entryUnit}</span>
              : <span className="tabular-nums">{money(Number(v))}</span> },
            { key: 'amount', title: '金额', width: 110, align: 'right', render: v => <span className="font-semibold tabular-nums">{money(Number(v))}</span> },
          ] satisfies TableColumn<ReturnItem>[]}
          data={ret.items ?? []}
          rowKey="id"
          scrollLabel="采购退货商品明细"
          emptyText="暂无退货明细"
        />
        <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
          <span className="mr-auto tabular-nums">共 {ret.items?.length ?? 0} 行退货明细</span>
          <strong className="tabular-nums"><span className="mr-2 font-normal">合计金额</span>{money(Number(ret.totalAmount))}</strong>
        </div>
      </SectionCard>

      </OrderDetailSections>

      <div className="h-4" />

      <ConfirmDialog
        open={canConfirm && confirmOpen}
        title="确认采购退货单"
        description="确认后将派发到 PDA，由仓库人员扫码拣货、出库；出库完成后自动扣减库存并冲减应付账款。"
        confirmText="确认"
        loading={pending}
        onConfirm={handleConfirm}
        onCancel={() => setConfirmOpen(false)}
      />
      <ConfirmDialog
        open={canCancel && cancelOpen}
        title="取消采购退货单"
        description="取消后此退货单将无法恢复，请确认操作。"
        variant="destructive"
        confirmText="确认取消"
        loading={pending}
        onConfirm={handleCancel}
        onCancel={() => setCancelOpen(false)}
      />
    </div>
  )
}
