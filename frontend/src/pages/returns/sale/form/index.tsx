import { OrderEntryUnitSelect } from '@/components/shared/OrderEntryUnitSelect'
import { Textarea } from '@/components/ui/textarea'
import { PERMISSIONS as P } from '@/lib/permission-codes'
import { usePermission } from '@/hooks/usePermission'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { ReturnToSourceOrder } from '@/pages/returns/ReturnSourceButton'
import { money, unitPrice } from '@/lib/format'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { OrderEntrySummaryBar } from '@/components/shared/OrderEntrySummaryBar'
import { ProductIdentityCells } from '@/components/shared/ProductIdentityCells'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
/**
 * SaleReturnFormPage — 销售退货单新建 / 详情页面（独立路由）
 *
 * 路由：
 *   /returns/sale/new  → 新建模式（空表单）
 *   /returns/sale/:id  → 查看模式（已有退货单详情 + 操作按钮）
 *
 * 说明：退货单没有「编辑」能力——创建后只能确认（派发到 PDA）或取消，
 * 因此本文件只有 FormView（新建）与 DetailView（详情），没有 EditView。
 */

import { useState, useRef, useEffect, useId, Fragment } from 'react'
import { useContext } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { readReturnSourceHandoff, type ReturnSourceHandoff } from '@/pages/returns/sourceHandoff'
import { Loader2, Trash2 } from 'lucide-react'
import { ActionBar } from '@/components/shared/ActionBar'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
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
import { CustomerFinder, ProductFinder, SaleSourceOrderFinder } from '@/components/finder'
import { SaleReturnSourceItemDialog, type SaleReturnSourceItemSelection } from './SaleReturnSourceItemDialog'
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
  createSaleReturnApi, confirmSaleReturnApi, cancelSaleReturnApi,
  getSaleReturnSourceOrderApi, getSaleReturnDetailApi,
} from '@/api/returns'
import type { SaleReturn, SaleReturnSourceOrder, SaleReturnSourceOrderOption, ReturnItem, SaleReturnReverseTask, ReturnSourceOrderItem, ReturnSourceLabels } from '@/api/returns'
import DataTable from '@/components/shared/DataTable'
import type { TableColumn } from '@/types'
import type { FinderResult } from '@/types/finder'
import type { ProductFinderResult, ProductUnit } from '@/types/products'
import { getProductApi } from '@/api/products'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { captureKitReadOwner, assertKitReadOwner, useKitBackup } from '@/hooks/useKits'
import { useSourceReturnFacts } from '@/hooks/useSourceReturnFacts'
import { useKitOperation } from '@/hooks/useKitOperation'
import { commercialReadConfig } from '@/api/sale-commercial'
import { SourceComponents, SourceLabel } from './SourceComponents'
import { ordinaryNetLabel, returnNet } from './returnSourcePresentation'
import { hasQuantityPrecision, qtyStep } from '@/lib/qtyStep'

interface DraftItem {
  _key: number
  dispatchComponentId?: number
  commercialComponentId?: number
  source?: ReturnSourceOrderItem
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

export default function SaleReturnFormPage() {
  const contextPath = useContext(TabPathContext)
  const location = useLocation()
  const tabPath = contextPath || (location.pathname.startsWith('/returns/sale/') ? location.pathname + location.search : '/returns/sale/new')
  const registration = buildWorkspaceTabRegistrationFromPath(tabPath)
  const pathname = tabPath.split(/[?#]/)[0]
  const navigate = useNavigate()
  const isNew = pathname === '/returns/sale/new'
  const rawId = pathname.split('/').pop() || ''
  const returnId = /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : null

  function closeTab(targetPath = '/returns/sale') {
    const { removeTab } = useWorkspaceStore.getState()
    removeTab(registration.key)
    navigate(getWorkspaceListPath(targetPath))
  }

  if (isNew && new URLSearchParams(tabPath.split('?')[1] ?? '').has('handlingSourceId')) {
    return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">处理来源参数无效，销售退货不支持此来源；原参数保留</p>
  }
  if (isNew) return <FormView key={registration.key} tabPath={tabPath} tabKey={registration.key} />
  if (!returnId) return <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">退货单路由无效，请从列表重新打开</p>
  return <DetailView key={returnId!} returnId={returnId!} closeTab={closeTab} tabPath={tabPath} />
}

// ════════════════════════════════════════════════════════════════════════════
// 新建视图
// ════════════════════════════════════════════════════════════════════════════

function FormView({ tabPath, tabKey }: { tabPath: string; tabKey: string }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const active = useActiveWorkspaceTab(), activeRef = useRef(active)
  activeRef.current = active
  const [createdReturn, setCreatedReturn] = useState<{ id: number; returnNo: string } | null>(null)
  const createdReturnRef = useRef<{ id: number; returnNo: string } | null>(null)
  const [owner] = useState(captureKitReadOwner)
  const sourceSerial = useRef(0), mounted = useRef(true), currentOrderNo = useRef('')
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const write = useKitOperation<object, { id: number; returnNo: string }>(owner, `source-return:${tabKey}`, {
    execute: (body, query, originalOwner) => createSaleReturnApi(body, query.requestKey, commercialReadConfig(originalOwner)),
    validate: data => !!data && Number.isSafeInteger(data.id) && data.id > 0 && typeof data.returnNo === 'string'
  })

  const [customerFinderOpen, setCustomerFinderOpen] = useState(false)
  const [sourceFinderOpen, setSourceFinderOpen] = useState(false)
  const [customer, setCustomer] = useState<FinderResult | null>(null)
  const [warehouseId, setWarehouseId] = useState<string>('')
  const [warehouseName, setWarehouseName] = useState('')
  const [remark, setRemark] = useState('')
  const [handoff] = useState(() => readReturnSourceHandoff(tabPath, 'sale'))
  const handoffActive = useRef(!!handoff && handoff !== 'invalid'), autoAttempted = useRef(false)
  const [orderNo, setOrderNo] = useState(handoff && handoff !== 'invalid' ? handoff.orderNo : '')
  const [loadingSource, setLoadingSource] = useState(false)
  const [boundSource, setBoundSource] = useState<SaleReturnSourceOrder | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 稳定幂等键：整个原草稿生命周期复用同一 key；确认创建后阻止重复提交，不轮换成新请求。
  const requestKeyRef = useRef(createRequestKey('sale-return'))

  const [items, setItems] = useState<DraftItem[]>([])
  // 「只能整数」的商品把退货数量框的 step 切成 1（迁移 254）
  const isKit = boundSource?.commercialModel === 'kit-v1'
  const noReturnableSourceItems = boundSource !== null && !boundSource.items.some(item => item.remainingQty > 0)
  const isOrdinaryNet = !isKit && boundSource?.moneyModel === 'ordinary-net-v1'
  const allowDecimalOf = useProductQtyPolicies(isKit ? [] : items.map(i => i.productId))
  const [sourceError, setSourceError] = useState(handoff === 'invalid' ? '原单交接参数无效，请核对来源；可清除后手动录入' : '')
  let ownerCurrent = true
  try { assertKitReadOwner(owner) } catch { ownerCurrent = false }
  const locked = write.blocked || !ownerCurrent || !!createdReturn
  const snapshot = JSON.stringify({ customer, warehouseId, warehouseName, orderNo, remark, items, revision: boundSource?.commercialRevision })
  const backup = useKitBackup(snapshot, owner)
  const [counter, setCounter] = useState(0)
  const [finderOpen, setFinderOpen] = useState(false)
  const [sourceItemDialogOpen, setSourceItemDialogOpen] = useState(false)
  const [finderItemKey, setFinderItemKey] = useState<number | null>(null)

  const formRef = useRef<HTMLDivElement>(null)
  const errorPrefix = useId()
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({})
  const [choiceError, setChoiceError] = useState<{ sourceId?: number; message: string } | null>(null)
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

  const isDirty = !createdReturn && (!!write.pending || !!(customer || warehouseId || remark || orderNo || items.length))
  useDirtyGuard(tabKey, isDirty)

  const sourceDraftSnapshot = JSON.stringify({ customer, warehouseId, warehouseName, remark, items })
  const sourceDraftRef = useRef(sourceDraftSnapshot), sourceLockedRef = useRef(locked || submitting)
  sourceDraftRef.current = sourceDraftSnapshot; sourceLockedRef.current = locked || submitting

  // 只在这个来源草稿首次挂载、未有原回执/冲突时预载；query 更新与清除不重填。
  useEffect(() => {
    if (autoAttempted.current) return
    autoAttempted.current = true
    if (!handoff || handoff === 'invalid' || sourceLockedRef.current || write.conflict) return
    void loadSourceOrder(handoff.orderNo, handoff)
  })

  function addItem() {
    if (locked || submitting || isKit) return
    if (boundSource) {
      if (noReturnableSourceItems) return
      setSourceItemDialogOpen(true)
      return
    }
    if (!customer) {
      setEntryError('customer', '请先选择客户，或先关联原销售单')
      focusOrderEntryField(formRef.current, 'customer')
      return
    }
    setFinderItemKey(null)
    setFinderOpen(true)
  }

  function handleSourceItemsConfirm(selectedRows: SaleReturnSourceItemSelection[]) {
    if (locked || submitting || isKit || !boundSource) return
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
    setItems(previous => previous.filter(item => item._key !== key))
    setEntryError(`item-${key}-quantity`)
    setEntryError(`item-${key}-product`)
    setChoiceError(null)
  }
  const updateItem = (k: number, field: string, val: string | number) =>
    setItems(p => p.map(i => (i._key === k ? { ...i, [field]: val } : i)))

  function handleCustomerConfirm(result: FinderResult) {
    if (locked || submitting || boundSource) return
    setCustomer(result)
    setEntryError('customer')
  }

  function handleFinderConfirm(product: ProductFinderResult) {
    if (!finderOpen || locked || submitting || boundSource || !Number.isSafeInteger(product.id) || product.id <= 0) return
    const k = finderItemKey ?? counter
    const fields = {
      productId: product.id, productCode: product.code, productName: product.name,
      articleNumber: product.articleNumber ?? null, spec: product.spec ?? null, color: product.color ?? null,
      unit: product.unit, entryUnit: product.unit, units: [], unitPrice: product.salePrice ?? 0,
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
    if (createdReturnRef.current || locked || submitting) return
    if (write.conflict && !backup.canReload()) return
    handoffActive.current = false
    sourceSerial.current++; currentOrderNo.current = ''; setLoadingSource(false); setSourceError(''); setSourceFinderOpen(false); setSourceItemDialogOpen(false)
    setBoundSource(null)
    setEntryErrors({})
    setChoiceError(null)
    setOrderNo('')
    setCustomer(null)
    setWarehouseId(''); setWarehouseName('')
    setItems([])
  }

  function handleSourceOrderSelect(picked: SaleReturnSourceOrderOption) {
    if (sourceLockedRef.current || (write.conflict && !!boundSource)) return
    const nextNo = picked.orderNo.trim()
    if (!nextNo) return
    setOrderNo(nextNo)
    setSourceError('')
    setEntryError('source')
    void loadSourceOrder(nextNo, undefined, { autoFillItems: false })
  }

  async function loadSourceOrder(number = orderNo, carried?: ReturnSourceHandoff, options?: { autoFillItems?: boolean }) {
    if (sourceLockedRef.current) return
    const trimmed = number.trim()
    const expected = carried ?? (handoffActive.current && handoff && handoff !== 'invalid' ? handoff : undefined)
    const autoFillItems = options?.autoFillItems ?? true
    const draftAtRead = sourceDraftRef.current
    if (!trimmed) {
      setEntryError('source', '请先选择关联原销售单')
      focusOrderEntryField(formRef.current, 'source')
      return
    }
    const serial = ++sourceSerial.current
    currentOrderNo.current = trimmed
    setLoadingSource(true); setSourceError(''); setEntryError('source')
    try {
      assertKitReadOwner(owner)
      const source = await getSaleReturnSourceOrderApi(trimmed, commercialReadConfig(owner))
      if (!mounted.current || serial !== sourceSerial.current || currentOrderNo.current.trim() !== trimmed) return
      assertKitReadOwner(owner)
      if (sourceLockedRef.current) return
      if (sourceDraftRef.current !== draftAtRead) { setSourceError('草稿已修改，来源未覆盖输入；请核对后手动载入'); return }
      if (!source || !Number.isSafeInteger(source.id) || source.id <= 0 || source.orderNo !== trimmed || (expected && (source.id !== expected.id || source.orderNo !== expected.orderNo))) throw new Error('来源身份不符，原单号和草稿已保留，请重新核对')
      setBoundSource(source)
      setCustomer({ id: source.customerId, code: '', name: source.customerName })
      const candidateList = source.candidateWarehouses ?? []
      const defaultWhId = candidateList.find(w =>
        source.items.some(it => it.remainingQty > 0 && (it.warehouseId ?? source.warehouseId) === w.warehouseId),
      )?.warehouseId ?? source.warehouseId
      const defaultWhName = candidateList.find(w => w.warehouseId === defaultWhId)?.warehouseName ?? source.warehouseName
      setWarehouseId(String(defaultWhId)); setWarehouseName(defaultWhName)
      setEntryErrors({})
      setChoiceError(null)
      const returnableSourceItems = source.items.filter(item => item.remainingQty > 0 && (candidateList.length <= 1 || (item.warehouseId ?? source.warehouseId) === defaultWhId))
      const nextItems: DraftItem[] = (source.commercialModel === 'kit-v1' || !autoFillItems ? [] : returnableSourceItems)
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
      if (!source.items.some(item => item.remainingQty > 0)) toast.warning('该原单已无剩余可退数量')
      else if (source.commercialModel === 'kit-v1') toast.success('已载入原实发来源，请明确选择本次退回的配件')
      else if (!autoFillItems) toast.success(`已关联原销售单 ${source.orderNo}，请点击「添加商品」选择退货明细`)
      else toast.success('已载入原单真实明细与成交价')
    } catch (e) { if (mounted.current && serial === sourceSerial.current) setSourceError(e instanceof Error ? e.message : '来源读取失败') }
    finally { if (mounted.current && serial === sourceSerial.current) setLoadingSource(false) }
  }

  function selectSource(item: ReturnSourceOrderItem) {
    if (locked) return
    if (items.some(row => row.dispatchComponentId === item.dispatchComponentId)) {
      setChoiceError({ sourceId: item.dispatchComponentId, message: '该原来源已选择，请直接修改本次申请量' })
      return
    }
    if (items.some(row => row.productId === item.productId || row.source?.warehouseId !== item.warehouseId)) {
      setChoiceError({ sourceId: item.dispatchComponentId, message: '相同商品的不同原来源，或不同发货仓库，需要分单退货；已填数量保持' })
      return
    }
    if (!item.dispatchComponentId || !item.commercialComponentId || !item.sourceItemId || !item.warehouseId) { setSourceError('来源身份不完整，请核对原批次'); return }
    setWarehouseId(String(item.warehouseId)); setWarehouseName(item.warehouseName || '')
    setItems(rows => [...rows, { ...item, _key: counter, quantity: Math.min(1, item.remainingQty), source: item, originalQty: item.sourceQuantity }])
    setCounter(c => c + 1)
    setSourceError('')
    setChoiceError(null)
    setEntryError('source-selection')
  }
  function openCreatedReturn(res: { id: number; returnNo: string }) {
    const workspace = useWorkspaceStore.getState()
    if (!mounted.current || !activeRef.current || workspace.activeKey !== tabKey) return
    try { assertKitReadOwner(owner) } catch { return }
    const path = `/returns/sale/${res.id}`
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
  async function created(res: { id: number; returnNo: string }) {
    if (!mounted.current || createdReturnRef.current) return
    assertKitReadOwner(owner)
    createdReturnRef.current = res; setCreatedReturn(res)
    try { await qc.invalidateQueries({ queryKey: ['returns'] }) } catch { /* 原创建已确认，列表刷新失败也不能再次提交。 */ }
    if (!mounted.current) return
    try { assertKitReadOwner(owner) } catch { return }
    toast.success(`销售退货单 ${res.returnNo} 已创建`)
    openCreatedReturn(res)
  }
  async function handleSubmit() {
    if (createdReturnRef.current || locked || submitting || loadingSource) return
    const errors: Record<string, string> = {}
    if (handoffActive.current && !boundSource) {
      errors.source = '请先载入并核对原单，或清除来源后按手工退货填写'
    } else {
      if (!customer) errors.customer = '请选择客户'
      if (!warehouseId) errors.warehouse = '请选择仓库'
      if (!items.length) {
        if (isKit) errors['source-selection'] = '请选择本次退回的原出库配件'
        else if (boundSource) errors[noReturnableSourceItems ? 'details' : 'add'] = noReturnableSourceItems ? '请保留至少一条退货明细' : '请点击「添加商品」选择退货明细'
        else errors.add = '请添加至少一条退货明细'
      }
      for (const item of items) {
        const quantityField = `item-${item._key}-quantity`
        if (!item.productId) errors[`item-${item._key}-product`] = '请选择退货商品'
        if (item.quantity <= 0) errors[quantityField] = '退货数量须大于零'
        else if (isKit || isOrdinaryNet) {
          const integerOnly = (isKit ? item.source?.allowDecimalQty : allowDecimalOf(item.productId)) === false
          if (!hasQuantityPrecision(item.quantity)) errors[quantityField] = '数量最多保留两位小数'
          else if (integerOnly && !Number.isInteger(item.quantity)) errors[quantityField] = '该商品数量只能是整数'
          else if (item.quantity > (item.remainingQty ?? 0)) errors[quantityField] = '本次申请量不能超过来源剩余额度'
        }
      }
    }
    setEntryErrors(errors)
    const invalidFields = Object.keys(errors)
    if (invalidFields.length) {
      if (!invalidFields.some(field => focusOrderEntryField(formRef.current, field))) focusOrderEntryField(formRef.current, 'source')
      return
    }

    try {
      setSubmitting(true)
      const body = {
        customerId: customer!.id, customerName: customer!.name,
        warehouseId: +warehouseId, warehouseName,
        saleOrderId: boundSource ? boundSource.id : undefined,
        saleOrderNo: boundSource?.orderNo || orderNo.trim() || undefined,
        remark: remark.trim() || undefined,
        items: items.map(({ _key, originalQty, returnedQty, remainingQty, units, source, ...r }) => isKit ? ({ sourceItemId: r.sourceItemId, dispatchComponentId: r.dispatchComponentId, commercialComponentId: r.commercialComponentId, productId: r.productId, productCode: r.productCode, productName: r.productName, articleNumber: r.articleNumber, spec: r.spec, color: r.color, quantity: r.quantity, unit: r.unit, unitPrice: r.unitPrice }) : r),
        ...(isKit ? { commercialModel: 'kit-v1', expectedRevision: boundSource!.commercialRevision } : {})
      }
      if (isKit) {
        const answer = await write.submit(body, { action: 'saleReturn.create', kind: 'source-return-create', resourceType: 'sale_return' })
        if (answer && write.canApply(answer)) await created(answer.data)
        return
      }
      assertKitReadOwner(owner)
      // 普通提交沿用全局错误反馈；只有 kit 写入由 write.error 自行呈现。
      const res = await createSaleReturnApi(body, requestKeyRef.current, { ...commercialReadConfig(owner), skipGlobalError: false })
      if (!mounted.current) return
      assertKitReadOwner(owner)
      await created(res)
    } catch (_) {
    } finally { if (mounted.current) setSubmitting(false) }
  }

  const total = items.reduce((s, i) => s + i.quantity * i.unitPrice, 0)

  return (
    <div ref={formRef} className="desktop-document-form desktop-entry-controls flex flex-col gap-3">
      <ActionBar
        title="新建销售退货单"
        description={boundSource ? `已关联原单 ${boundSource.orderNo}。${isKit ? '请按原成交行、实际出库批次和组件选择；原成交资料不随套定义改版变化。' : isOrdinaryNet ? '可点击「添加商品」选择退货明细并调整数量；原单价仅供参考，净冲减金额提交后核定。' : '可点击「添加商品」选择退货明细，退货单价默认取原单真实成交价。'}` : '本系统原单请点击选择原销售单；无本系统原单的旧系统退货，可手工选择客户、仓库与商品填写。'}
        subtitle={<UnsavedBadge show={isDirty} />}
        rightActions={
          <Button onClick={handleSubmit} disabled={submitting || locked || loadingSource || noReturnableSourceItems} className="gap-1.5">
            {submitting ? (<><Loader2 className="h-4 w-4 motion-safe:animate-spin" />创建中…</>) : '创建退货单'}
          </Button>
        }
      />

      {createdReturn && <div role="status" className="rounded-md border border-success/30 bg-success/5 p-3 space-y-2 text-sm"><p>退货单 {createdReturn.returnNo} 已创建，可查看单据。</p><Button variant="outline" disabled={!ownerCurrent} onClick={() => openCreatedReturn(createdReturn)}>查看已创建退货单</Button></div>}
      {(sourceError || write.error || !ownerCurrent) && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">{sourceError || write.error || '登录或服务器已变化，草稿保留'}</p>}
      {write.pending && <div role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 space-y-2 text-sm"><p>原创建结果待确认。刷新只保留查询身份，不会重新提交。</p><div className="flex flex-wrap gap-2"><Button disabled={write.busy} onClick={() => void write.queryOriginal().then(answer => { if (answer?.queryOnly) toast.success(`原退货单 ${answer.data.returnNo} 结果已核实，当前草稿未修改，请自行打开原单`); else if (answer && write.canApply(answer)) created(answer.data) })}>查询原创建结果</Button><Button disabled={write.busy || !write.canRetry} onClick={() => void write.retry().then(answer => { if (answer && write.canApply(answer)) created(answer.data) })}>按原创建请求重试</Button></div></div>}
      {write.conflict && <div role="alert" className="space-y-2 rounded-md border border-warning/30 bg-warning/5 p-3 text-sm"><p>原成交版本已变化，先备份当前草稿，再重读来源；不会自动合并。</p><div className="flex flex-wrap gap-2"><Button onClick={() => void backup.copy(snapshot)}>复制草稿内容</Button><Button disabled={!backup.copied} onClick={() => { if (backup.canReload()) { clearSourceBinding(); backup.invalidate() } }}>备份后清除来源</Button></div>{backup.text && <><Textarea aria-label="退货草稿备份" readOnly value={backup.text} className="min-h-28 font-mono text-xs" /><Button onClick={() => backup.acknowledge(backup.text)}>已备份草稿</Button></>}</div>}
      <fieldset disabled={locked || submitting} className="contents">
      <SectionCard title="退货信息" compact contentClassName="px-4 py-3 [&_label]:text-xs [&_label]:font-medium [&_label]:text-foreground">
        <div className="desktop-form-fields grid grid-cols-1 sm:grid-cols-3 gap-x-5 gap-y-4">
          <div data-entry-field="customer" className="space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-customer`}>客户 *</Label>
            <PickerField
              id={`${errorPrefix}-field-customer`}
              value={customer?.name ?? ''}
              placeholder="点击选择客户…"
              disabled={!!boundSource}
              onOpen={() => setCustomerFinderOpen(true)}
              onDoubleClick={() => { setCustomerFinderOpen(false); navigate('/customers') }}
              aria-invalid={!!entryErrors.customer}
              aria-describedby={errorId('customer')}
              className={cn(entryErrors.customer && 'border-destructive/60 bg-destructive/5')}
            />
            <OrderFieldError id={errorId('customer')}>{entryErrors.customer}</OrderFieldError>
          </div>
          <div data-entry-field="warehouse" className="space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-warehouse`}>退货仓库 *</Label>
            {boundSource && !isKit && (boundSource.candidateWarehouses?.length ?? 0) > 1 ? (
              <select
                id={`${errorPrefix}-field-warehouse`}
                value={warehouseId}
                onChange={(e) => {
                  const nextWhId = Number(e.target.value)
                  const wh = boundSource.candidateWarehouses?.find(w => w.warehouseId === nextWhId)
                  setWarehouseId(String(nextWhId))
                  setWarehouseName(wh?.warehouseName ?? '')
                  setEntryError('warehouse')
                  const filtered: DraftItem[] = boundSource.items
                    .filter(item => item.remainingQty > 0 && (item.warehouseId ?? boundSource.warehouseId) === nextWhId)
                    .map((item, idx) => ({
                      _key: idx + 1,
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
                  setCounter(filtered.length + 1)
                  setItems(filtered)
                }}
                aria-invalid={!!entryErrors.warehouse}
                aria-describedby={errorId('warehouse')}
                className={cn('h-9 w-full rounded-md border border-input bg-background px-3 text-sm', entryErrors.warehouse && 'border-destructive/60 bg-destructive/5')}
              >
                {(boundSource.candidateWarehouses ?? []).map(w => (
                  <option key={w.warehouseId} value={String(w.warehouseId)}>{w.warehouseName}</option>
                ))}
              </select>
            ) : (
              <WarehouseSelect
                id={`${errorPrefix}-field-warehouse`}
                value={warehouseId ? +warehouseId : null}
                onChange={(id, name) => { setWarehouseId(id ? String(id) : ''); setWarehouseName(name); setEntryError('warehouse') }}
                placeholder="选择仓库"
                disabled={!!boundSource}
                aria-invalid={!!entryErrors.warehouse}
                aria-describedby={errorId('warehouse')}
                className={cn(entryErrors.warehouse && 'border-destructive/60 bg-destructive/5')}
              />
            )}
            <OrderFieldError id={errorId('warehouse')}>{entryErrors.warehouse}</OrderFieldError>
          </div>
          <div data-entry-field="source" className="space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-source`}>关联原销售单</Label>
            <div className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <PickerField
                  id={`${errorPrefix}-field-source`}
                  value={loadingSource && orderNo ? `${orderNo}（载入中…）` : orderNo}
                  placeholder="点击选择原销售单…"
                  disabled={locked || submitting || (write.conflict && !!boundSource)}
                  onOpen={() => {
                    if (loadingSource) return
                    setSourceFinderOpen(true)
                  }}
                  onClear={(boundSource || orderNo) ? clearSourceBinding : undefined}
                  aria-invalid={!!entryErrors.source}
                  aria-describedby={errorId('source')}
                  className={cn(entryErrors.source && 'border-destructive/60 bg-destructive/5')}
                />
              </div>
              {!boundSource && !orderNo && sourceError && (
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
          <div className="desktop-field-wide sm:col-span-3 space-y-1.5">
            <Label htmlFor={`${errorPrefix}-field-remark`}>备注</Label>
            <Input id={`${errorPrefix}-field-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} placeholder="选填" />
          </div>
        </div>

      </SectionCard>

      {isKit && <SourceComponents cashProof={boundSource!} items={boundSource!.items} disabled={locked} onSelect={selectSource}
        selectionError={entryErrors['source-selection']} choiceError={choiceError} />}

      <SectionCard
        title="退货明细"
        compact
        noPadding
        actions={!isKit && (!boundSource || !noReturnableSourceItems) ? (
          <div data-entry-field="add" className="flex flex-wrap items-center gap-2">
            <OrderFieldError id={errorId('add')}>{entryErrors.add}</OrderFieldError>
            <Button type="button" size="sm" variant="outline" aria-describedby={errorId('add')} onClick={addItem}>添加商品</Button>
          </div>
        ) : undefined}
        footer={
          <OrderEntrySummaryBar
            embedded
            rowCount={items.length}
            totalLabel={isOrdinaryNet ? '净冲减金额' : '退货金额'}
            totalValue={isKit ? '本次以保存后估算为准' : isOrdinaryNet ? '提交后核定' : money(total)}
          />
        }
      >
        {items.length === 0 ? (
          <div data-entry-field="details" className="flex min-h-32 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
            {boundSource ? (
              <>
                <p className="text-sm text-muted-foreground">{noReturnableSourceItems
                  ? '原销售单暂无剩余可退数量。'
                  : isKit
                    ? '请从原成交行选择本次退回的商品。'
                    : `已关联原销售单 ${boundSource.orderNo}，请点击右上角「添加商品」查看订单明细并选择退货商品。`}</p>
                <OrderFieldError>{entryErrors.details}</OrderFieldError>
                <ReturnToSourceOrder kind="sale" sourceId={boundSource.id} sourceNo={boundSource.orderNo} />
              </>
            ) : <p className="text-sm text-muted-foreground">请先选择原销售单，或选定客户后添加本次退货的商品。</p>}
          </div>
        ) : (
          <div role="region" tabIndex={0} aria-label="销售退货商品明细" className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ResizableTable columns={[...productIdentityColumns({ compact: true }).map(col => ({ ...col, width: 440 })), { key: 'unit', title: '单位', width: 72, align: 'center' }, { key: 'quantity', title: '数量', width: 112, align: 'right' }, { key: 'unitPrice', title: isOrdinaryNet ? '原单价参考 (¥)' : '单价 (¥)', width: 120, align: 'right' }, { key: 'amount', title: isOrdinaryNet ? '净冲减金额' : '金额', width: 112, align: 'right' }, { key: 'actions', title: '操作', width: 60, align: 'center' }]} columnStorageKey="sale-return-entry-items" minWidth={820}>
              <tbody>
                {items.map(item => {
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
                            aria-label="退货数量" type="number" min="0.01" step={qtyStep(isKit ? item.source?.allowDecimalQty !== false : allowDecimalOf(item.productId))} placeholder="数量"
                            value={item.quantity}
                            max={isKit || isOrdinaryNet ? item.remainingQty : undefined}
                            disabled={!!boundSource && !isKit && !isOrdinaryNet}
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
                            aria-label="退货单价" type="number" min="0" step="0.01" placeholder="单价"
                            value={item.unitPrice}
                            disabled={!!boundSource}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateItem(item._key, 'unitPrice', +e.target.value)}
                            className="ml-auto w-28 text-right text-sm tabular-nums"
                          />
                        </td>
                        <td className="py-2.5 text-right font-medium tabular-nums">{isKit ? '保存后估算' : isOrdinaryNet ? '提交后核定' : money(item.quantity * item.unitPrice)}</td>
                        <td className="py-2.5 text-center">
                          <Button type="button" size="sm" variant="ghost" aria-label="删除退货商品行" disabled={!!boundSource && !isKit && !isOrdinaryNet} className="h-7 w-7 rounded-md p-0 text-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive-ink" onClick={() => removeItem(item._key)}><Trash2 className="h-4 w-4" aria-hidden="true" /></Button>
                        </td>
                      </tr>
                      {(item.originalQty != null || item.returnedQty != null) && (
                        <tr className="border-b border-border/40">
                          <td colSpan={6} className="pb-2.5 pt-0 text-xs text-muted-foreground tabular-nums">
                            {isKit && <><SourceLabel source={item.source as ReturnSourceLabels} /><br /></>}原单数量 {Number(item.originalQty || 0).toFixed(2)}，{isKit ? '已申请' : '已退'} {Number(item.returnedQty || 0).toFixed(2)}，剩余可退 {Number(item.remainingQty || 0).toFixed(2)}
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

      </fieldset>
      <ProductFinder
        open={finderOpen}
        warehouseName={warehouseName}
        warehouseId={warehouseId ? +warehouseId : null}
        onConfirm={handleFinderConfirm}
        onClose={() => { setFinderOpen(false); setFinderItemKey(null) }}
      />
      <CustomerFinder
        open={customerFinderOpen && !boundSource && !locked && !submitting}
        onClose={() => setCustomerFinderOpen(false)}
        onConfirm={handleCustomerConfirm}
      />
      <SaleSourceOrderFinder
        open={sourceFinderOpen && !locked && !submitting && !loadingSource && !(write.conflict && !!boundSource)}
        onClose={() => setSourceFinderOpen(false)}
        onConfirm={handleSourceOrderSelect}
        customerId={!boundSource ? (customer?.id ?? null) : null}
        customerName={!boundSource ? (customer?.name ?? null) : null}
        readConfig={commercialReadConfig(owner)}
        readKey={`${owner.baseURL ?? ''}:${owner.sessionGeneration}`}
        isCurrent={() => {
          try { assertKitReadOwner(owner); return !sourceLockedRef.current } catch { return false }
        }}
      />
      {!isKit && <SaleReturnSourceItemDialog
        open={sourceItemDialogOpen && !!boundSource && !locked && !submitting}
        source={boundSource}
        warehouseId={warehouseId ? +warehouseId : null}
        warehouseName={warehouseName}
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
  { status: 1, label: '待收货' },
  { status: 2, label: '收货中' },
  { status: 3, label: '待质检' },
  { status: 4, label: '待上架' },
  { status: 5, label: '已完成' },
]

function TaskProgressCard({ task }: { task: SaleReturn['task'] }) {
  if (!task) return null
  const currentIdx = TASK_PROGRESS_STEPS.findIndex(s => s.status === task.status)
  const isCancelled = task.status === 6
  return (
    <div className="rounded-lg border border-border bg-card p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">入库进度（PDA 收货 → 质检 → 上架）</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">退货任务：{task.taskNo}</p>
        </div>
        {isCancelled ? (
          <SoftStatusLabel label="已取消" tone="danger" />
        ) : (
          <SoftStatusLabel label={task.statusName} tone={task.status === 5 ? 'success' : 'active'} />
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
      {!!task.rejectedQty && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive-ink space-y-1">
          <p className="font-medium tabular-nums">质检发现不合格 {task.rejectedQty} 件，已隔离为待报废库存（不计入可用库存）</p>
          {(task.rejectedContainers || []).map(c => (
            <p key={c.id} className="text-muted-foreground tabular-nums">
              {c.barcode} · {c.productName} · {c.qty} 件
            </p>
          ))}
        </div>
      )}
    </div>
  )
}

const REVERSE_PROGRESS_STEPS = [
  { status: 2, label: '拣货中' },
  { status: 6, label: '待出库' },
  { status: 7, label: '已出库' },
]

/**
 * 返货出库卡片（任务 1 第二期）：退货单已有合格品入库、取消时不会直接取消，
 * 而是挂着这张出库单等仓库把货退回客户。没有这张卡片，用户点完取消只看到
 * 「退货单还是已确认」，无从知道货还在仓库里等着出、也不知道该催谁。
 */
function ReverseTaskCard({ reverse }: { reverse: SaleReturnReverseTask }) {
  const currentIdx = REVERSE_PROGRESS_STEPS.findIndex(s => s.status === reverse.status)
  return (
    <div className="rounded-lg border border-warning/30 bg-warning/5 p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">返货出库（把已入库的货退回客户）</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">返货出库单：{reverse.taskNo}</p>
        </div>
        <SoftStatusLabel label={reverse.statusName} tone={reverse.status === 7 ? 'success' : 'active'} />
      </div>
      <p className="text-xs text-muted-foreground">
        该退货单已有合格品入库，不能直接取消。请仓库按 PDA 出库流程把这批货退回客户，
        出库完成后退货单自动取消；在此之前退货单保持「已确认」。
      </p>
      {reverse.status !== 7 && (
        <div className="flex items-center gap-1">
          {REVERSE_PROGRESS_STEPS.map((step, idx) => {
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
                {idx < REVERSE_PROGRESS_STEPS.length - 1 && (
                  <div className={`h-px flex-1 min-w-[8px] ${isDone ? 'bg-primary/30' : 'bg-border'}`} />
                )}
              </div>
            )
          })}
        </div>
      )}
      {reverse.containers.length > 0 && (
        <div className="rounded-md border border-warning/30 bg-card p-3 text-xs space-y-1">
          <p className="font-medium text-foreground tabular-nums">
            待退回客户的库存条码（{reverse.containers.length} 个）
          </p>
          {reverse.containers.map(c => (
            <p key={c.id} className="text-muted-foreground tabular-nums">
              {c.barcode} · {c.productName} · {c.qty} 件
            </p>
          ))}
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
  const canRefundCreate = can(P.REFUND_ORDER_CREATE) || can(P.REFUND_ORDER_VIEW)
  const active = useSectionActive()
  const qc = useQueryClient()
  const [detailOwner] = useState(captureKitReadOwner)
  const facts = useSourceReturnFacts(returnId, detailOwner)
  const [refundGuidance, setRefundGuidance] = useState<{ saleOrderNo: string; suggestedRefundAmount?: number; message: string } | null>(null)
  const detailQuery = useQuery({
    queryKey: ['return-sale-detail', returnId, detailOwner.baseURL, detailOwner.userId, detailOwner.sessionGeneration],
    queryFn: async () => { assertKitReadOwner(detailOwner); const data = await getSaleReturnDetailApi(returnId, commercialReadConfig(detailOwner)); assertKitReadOwner(detailOwner); if (data.id !== returnId) throw new Error('原退货单身份不符'); return data },
    enabled: active && !!returnId,
    refetchInterval: active ? 8000 : false,
  })
  const ret = detailQuery.data
  const isKit = ret?.items?.some(item => item.dispatchComponentId != null) ?? false
  const isOrdinaryNet = !isKit && ret?.moneyModel === 'ordinary-net-v1' && (ret.amountBasis === 'estimated_net' || ret.amountBasis === 'executed_net')
  const netLabel = isOrdinaryNet ? ordinaryNetLabel(ret.amountBasis!, ret.status) : ''
  useWorkspaceTabTitle(ret?.returnNo)
  const isLoading = detailQuery.isLoading

  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [pending, setPending] = useState(false)

  async function handleConfirm() {
    if (!canConfirm) return
    const applyRefundGuidance = (code?: string, message?: string, payload?: { saleOrderNo?: string; suggestedRefundAmount?: number }) => {
      if (code === 'SALE_RETURN_REFUND_REQUIRED') {
        setRefundGuidance({
          saleOrderNo: payload?.saleOrderNo || ret?.saleOrderNo || '',
          suggestedRefundAmount: payload?.suggestedRefundAmount,
          message: message || '该销售单已收款超过退货后应收，请先办理客户退款后再确认退货。',
        })
      }
    }
    try {
      setPending(true)
      setRefundGuidance(null)
      if (isKit) {
        const answer = await facts.perform('confirm', ({ code, message, data }) => {
          applyRefundGuidance(code, message, data as { saleOrderNo?: string; suggestedRefundAmount?: number } | undefined)
        })
        if (!answer) return
      } else await confirmSaleReturnApi(returnId)
      assertKitReadOwner(detailOwner)
      await qc.invalidateQueries({ queryKey: ['return-sale-detail', returnId] })
      await qc.invalidateQueries({ queryKey: ['returns'] })
      toast.success('已确认，已派发到 PDA')
    } catch (e: unknown) {
      const err = e as {
        code?: string
        message?: string
        data?: { saleOrderNo?: string; suggestedRefundAmount?: number }
        response?: { code?: string; message?: string; data?: { code?: string; message?: string; saleOrderNo?: string; suggestedRefundAmount?: number; data?: { saleOrderNo?: string; suggestedRefundAmount?: number } } }
      }
      const code = err?.code ?? err?.response?.code ?? err?.response?.data?.code
      const payload = err?.data ?? err?.response?.data?.data ?? err?.response?.data
      const msg = err?.message ?? err?.response?.message ?? err?.response?.data?.message
      applyRefundGuidance(code, msg, payload)
    } finally { setPending(false); setConfirmOpen(false) }
  }
  async function handleCancel() {
    if (!canCancel) return
    try {
      setPending(true)
      const answer = isKit ? await facts.perform('cancel') : null
      if (isKit && !answer) return
      assertKitReadOwner(detailOwner)
      const res = isKit ? answer!.result : await cancelSaleReturnApi(returnId)
      await qc.invalidateQueries({ queryKey: ['return-sale-detail', returnId] })
      await qc.invalidateQueries({ queryKey: ['returns'] })
      // 已有合格品入库时后端生成返货出库单（202）而非直接取消，退货单此刻仍是已确认
      if (res?.pendingReverse) {
        toast.success(
          res.alreadyRequested
            ? `该退货单已有进行中的返货出库单 ${res.taskNo}，无需重复申请`
            : `退货单已有合格品入库，已生成返货出库单 ${res.taskNo}；请到仓库任务中完成返货出库，出库后退货单自动取消`,
          8000,
        )
      } else {
        toast.success('已取消')
      }
    } catch { /* 业务失败由原全局反馈显示，保留单据。 */ } finally { setPending(false); setCancelOpen(false) }
  }

  if (isLoading) {
    return <div role="status" className="flex h-40 items-center justify-center text-muted-body"><Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />加载中…</div>
  }
  if (detailQuery.isError && !ret) {
    return <QueryErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} title="销售退货单加载失败" />
  }
  if (!ret) {
    return <div className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground"><p className="text-sm">销售退货单不存在或已删除</p></div>
  }

  return (
    <div className="desktop-document-detail flex flex-col gap-3">
      <ActionBar
        title={ret.returnNo}
        description="查看销售退货明细与处理进度。"
        subtitle={<StatusBadge type="returns" status={ret.status} />}
        rightActions={
          <>
            {canCancel && (ret.status === 1 || ret.status === 2) && (
              <div role="group" aria-label="退货撤销操作" className="flex items-center gap-2 border-r border-border pr-2">
                <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5" disabled={pending || facts.blocked} onClick={() => setCancelOpen(true)}>
                  取消
                </Button>
              </div>
            )}
            {canConfirm && ret.status === 1 && (
              <Button disabled={pending || facts.blocked} onClick={() => setConfirmOpen(true)}>确认（派发到 PDA）</Button>
            )}
          </>
        }
      />

      {facts.error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-ink">{facts.error}</p>}
      {refundGuidance && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink">
          <span className="min-w-0 flex-1">{refundGuidance.message}</span>
          {canRefundCreate && refundGuidance.saleOrderNo && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                const params = new URLSearchParams({ saleOrderNo: refundGuidance.saleOrderNo, openCreate: '1' })
                if (refundGuidance.suggestedRefundAmount != null && refundGuidance.suggestedRefundAmount > 0) {
                  params.set('amount', String(refundGuidance.suggestedRefundAmount))
                }
                const targetPath = `/refunds?${params.toString()}`
                useWorkspaceStore.getState().addTab({ key: '/refunds', title: '退货退款单', path: targetPath })
                navigate(targetPath)
              }}
            >
              去办理客户退款
            </Button>
          )}
        </div>
      )}
      {facts.record && <div role="status" className="rounded-md border border-warning/30 bg-warning/5 p-3 space-y-2 text-sm"><p>原{facts.record.action === 'confirm' ? '确认' : '取消'}结果待核对。该操作没有可查询的原请求结果，刷新不会重新提交。</p><div className="flex flex-wrap gap-2"><Button disabled={facts.busy} onClick={() => void facts.queryFacts()}>查询当前单据</Button>{facts.fact && <Button variant="outline" disabled={!facts.fact.satisfied || facts.busy} onClick={() => void facts.acknowledge(async () => {
        const result = await detailQuery.refetch()
        // React Query can resolve refetch with an error and retain stale data.
        if (!result.isSuccess || result.isError || !result.data) throw new Error('原退货单详情读取失败')
        assertKitReadOwner(detailOwner)
        if (result.data.id !== returnId) throw new Error('原退货单身份不符')
        return result.data
      })}>已核对当前单据</Button>}</div>{facts.fact && <p className="text-sm">{facts.fact.text}</p>}</div>}

      <OrderDetailSections type="sale-return" id={ret.id} progress={ret.task ? <TaskProgressCard task={ret.task} /> : undefined}>
      {ret.reverseTask && <ReverseTaskCard reverse={ret.reverseTask} />}
      <SectionCard title="基础信息" compact contentClassName="p-3">
        <OrderFacts>
          <OrderFact label="客户">{ret.customerName}</OrderFact>
          <OrderFact label="仓库">{ret.warehouseName}</OrderFact>
          <OrderFact label="关联销售单">
            {ret.saleOrderId && ret.saleOrderNo ? (
              <ReturnToSourceOrder kind="sale" sourceId={ret.saleOrderId} sourceNo={ret.saleOrderNo} showNumber />
            ) : (ret.saleOrderNo || '—')}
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
            ...(isKit ? [{ key: 'source', title: '原成交 / 出库来源', width: 300, render: (_: unknown, item: ReturnItem) => item.dispatchComponentId != null ? <SourceLabel source={item.source} /> : '普通明细' }] : []),
            { key: 'unit', title: '单位', width: 70, render: (_, item) => <span className="text-muted-foreground">{(item.entryUnit && item.entryUnit !== item.unit) ? item.entryUnit : item.unit}</span> },
            { key: 'quantity', title: '数量', width: 120, align: 'right', render: (v, item) => (item.entryUnit && item.entryUnit !== item.unit && item.entryQty != null)
              ? <span className="tabular-nums">{item.entryQty} {item.entryUnit}<span className="ml-1 text-xs text-muted-foreground">（{Number(v)} {item.unit}）</span></span>
              : <span className="tabular-nums">{String(v)}</span> },
            { key: 'unitPrice', title: isOrdinaryNet ? '原单价参考' : '单价', width: 120, align: 'right', render: (v, item) => isOrdinaryNet
              ? <span className="tabular-nums">{unitPrice(Number(v), 8)}/{item.unit}</span>
              : (item.entryUnit && item.entryUnit !== item.unit && item.entryQty && item.entryQty > 0)
              ? <span className="tabular-nums" title={`${unitPrice(Number(v), 8)} / ${item.unit}`}>{unitPrice(item.amount / item.entryQty, 8)}/{item.entryUnit}</span>
              : <span className="tabular-nums">{unitPrice(Number(v), 8)}</span> },
            { key: 'amount', title: isKit ? (ret.status === 3 ? '实际净冲减' : '预计最多冲减') : isOrdinaryNet ? netLabel : '金额', width: 140, align: 'right', render: v => <span className="font-semibold tabular-nums">{isKit || isOrdinaryNet ? `¥${returnNet(Number(v), ret)}` : money(Number(v))}</span> },
          ] satisfies TableColumn<ReturnItem>[]}
          data={ret.items ?? []}
          rowKey="id"
          scrollLabel="销售退货商品明细"
          emptyText="暂无退货明细"
        />
        <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
          <span className="mr-auto tabular-nums">共 {ret.items?.length ?? 0} 行退货明细</span>
          <strong className="tabular-nums"><span className="mr-2 font-normal">{isKit ? (ret.status === 3 ? '本单实际净冲减' : ret.status === 4 ? '原估算（已取消，不作为冲减）' : '本单预计最多冲减') : isOrdinaryNet ? netLabel : '合计金额'}</span>{isKit || isOrdinaryNet ? `¥${returnNet(ret.totalAmount, ret)}` : money(Number(ret.totalAmount))}</strong>
          {isKit && <p className="w-full text-xs text-muted-foreground">{ret.status === 3 ? '本单已完成，金额为系统按实际合格入仓结果确定的净冲减，金额以分计；来源累计金额不是本单金额。' : '保存后为预计最多冲减；已确认、待收货或质检未完成均不代表已退款，合格入仓完成后由系统确定。'} 原分摊毛预算、实际净冲减与会计凭证金额按各自业务依据核定；净冲减为零仍可能有退库成本。资金退款需走原退款出款流程。</p>}
        </div>
      </SectionCard>

      {!!ret.refundOrders?.length && (
        <SectionCard title={`关联客户退款单（${ret.refundOrders.length}）`} compact contentClassName="p-3">
          <div className="space-y-2 text-sm">
            {ret.refundOrders.map(rf => (
              <div key={rf.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium">{rf.refundNo}</span>
                  <SoftStatusLabel label={rf.statusName} tone={rf.status === 3 ? 'success' : rf.status === 4 ? 'danger' : rf.status === 2 ? 'active' : 'draft'} />
                  {rf.accountName && <span className="text-muted-foreground">账户：{rf.accountName}</span>}
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-semibold tabular-nums">{money(rf.amount)}</span>
                  {canRefundCreate && ret.saleOrderNo && (
                    <Button
                      size="sm"
                      variant="link"
                      className="h-auto p-0 text-xs"
                      onClick={() => {
                        const targetPath = `/refunds?saleOrderNo=${encodeURIComponent(ret.saleOrderNo!)}`
                        useWorkspaceStore.getState().addTab({ key: '/refunds', title: '退货退款单', path: targetPath })
                        navigate(targetPath)
                      }}
                    >
                      查看退款单
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      )}

      </OrderDetailSections>

      <div className="h-4" />

      <ConfirmDialog
        open={canConfirm && confirmOpen}
        title="确认销售退货单"
        description="确认后将派发到 PDA，由仓库人员扫码收货、质检、上架；上架完成后自动增加库存并冲减应收账款。"
        confirmText="确认"
        loading={pending}
        onConfirm={handleConfirm}
        onCancel={() => setConfirmOpen(false)}
      />
      <ConfirmDialog
        open={canCancel && cancelOpen}
        title="取消销售退货单"
        description="取消后此退货单将无法恢复，请确认操作。若该退货单已有合格品入库，系统不会直接取消，而是生成一张返货出库单，等仓库把这批货退回客户后自动取消。"
        variant="destructive"
        confirmText="确认取消"
        loading={pending}
        onConfirm={handleCancel}
        onCancel={() => setCancelOpen(false)}
      />
    </div>
  )
}
