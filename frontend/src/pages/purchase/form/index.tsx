import { SecondaryActions } from '@/components/shared/CompactDisclosure'
import { progressPercent } from '@/lib/progressPercent'
import { TableScrollArea } from '@/components/shared/TableScrollArea'
import { OrderEntryUnitSelect } from '@/components/shared/OrderEntryUnitSelect'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { ReturnSourceButton } from '@/pages/returns/ReturnSourceButton'
import { money, qty, unitPrice } from '@/lib/format'
import { quantityInputError, roundQuantity } from '@/lib/qtyStep'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { OrderXiaomanGuard } from '@/components/shared/OrderXiaomanGuard'
import { collectOrderIssues } from '@/lib/orderEntry'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { useGridKeyboardNav } from '@/hooks/useGridKeyboardNav'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { OrderEntrySummaryBar } from '@/components/shared/OrderEntrySummaryBar'
import { PurchaseProductIdentity } from './PurchaseProductIdentity'
import { PurchaseEntryTable } from './PurchaseEntryTable'
import { useSupplierPriceHistory } from './useSupplierPriceHistory'
import { CustomerPriceHistoryHint } from '@/pages/sale/form/components/CustomerPriceHistoryHint'
import { purchaseQuote, type QuoteState } from './purchaseQuote'
import type { SupplierPurchasePriceHistoryItem } from '@/api/purchase'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { PurchaseQuantitySummary } from './PurchaseQuantitySummary'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { convertPurchaseEntryPrice, groupPurchaseQuantities, purchaseDraftLineAmount, restorePurchaseEntryPrice, summarizePurchaseDraft } from './purchaseSummary'
import { usePurchaseEditEntry } from './usePurchaseEditEntry'
import { VirtualTableBody, VIRTUAL_TABLE_THRESHOLD } from '@/components/shared/VirtualTableBody'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
/**
 * PurchaseFormPage — 采购单新建 / 查看页面（独立路由）
 *
 * 路由：
 *   /purchase/new  → 新建模式（空表单）
 *   /purchase/:id  → 查看模式（已有订单详情 + 操作按钮）
 *
 * 路径由 TabPathContext 提供，不依赖 useLocation，
 * 确保 keep-alive 多标签场景下路径隔离正确。
 */

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { getFulfillment, type PurchaseFulfillmentImpact } from '@/api/fulfillment'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { CreatePurchaseDemandLinkInput } from '@/types/purchase'
import { Loader2, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { UnsavedBadge } from '@/components/shared/EditModeBadge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DatePicker } from '@/components/shared/DatePicker'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { toast } from '@/lib/toast'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { dirtyItems } from '@/lib/editMode'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { confirmDirtyLeave } from '@/lib/unsavedChanges'
import { ActionBar } from '@/components/shared/ActionBar'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { SectionCard } from '@/components/shared/SectionCard'
import { SupplierFinder, ProductFinder } from '@/components/finder'
import { PickerField } from '@/components/shared/PickerField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { formatDisplayDateTime, formatDisplayDate } from '@/lib/dateTime'
import { cn } from '@/lib/utils'
import DataTable from '@/components/shared/DataTable'
import type { TableColumn } from '@/types'
import {
  useCreatePurchase,
  useUpdatePurchase,
  usePurchaseDetail,
  useConfirmPurchase,
  useWithdrawConfirmPurchase,
  useApprovePurchase,
  useRejectPurchase,
  useCancelPurchase,
  useClosePurchase,
  useUpdatePurchaseExpectedDate,
} from '@/hooks/usePurchase'
import { useQuickInbound } from '../useQuickInbound'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import type { PurchaseOrder, PurchaseOrderItem } from '@/types/purchase'
import type { ProductFinderResult, ProductUnit } from '@/types/products'
import type { FinderResult } from '@/types/finder'
import { INBOUND_STATUS_LABEL, type InboundTaskStatus } from '@/types/inbound-tasks'
import { getProductApi } from '@/api/products'

interface DraftItem extends Omit<PurchaseOrderItem, 'id' | 'amount' | 'quantity'> {
  _key: number
  quantityInput: string
  units?: ProductUnit[]   // UI-only：该商品多计量单位（供单位下拉），不发后端；后端按 product_units 折算权威
  priceWarning?: string | null
  originalAmount?: number
  unitReadFailed?: boolean
  quoteState?: QuoteState
}

async function loadPurchaseUnits(id: number) {
  try {
    const product = await getProductApi(id)
    if (product && (product.id == null || product.id === id)) {
      return { units: product.units ?? [], currentBase: product.unit, failed: false }
    }
  } catch { /* 表单保留原输入，历史报价暂不可用。 */ }
  return { units: [], currentBase: undefined, failed: true }
}

function withPurchaseUnits(item: DraftItem, data: Awaited<ReturnType<typeof loadPurchaseUnits>>): DraftItem {
  const changed = data.currentBase && data.currentBase !== item.unit
  return {
    ...item, units: changed ? [] : data.units, unitReadFailed: data.failed || !data.currentBase?.trim(),
    quoteState: { ...item.quoteState, currentBase: data.currentBase },
  }
}

type ParsedDraftItem = DraftItem & { quantity: number }

function purchaseQuantity(input: string, allowDecimal = false): number {
  const parsed = Number(input)
  if (!Number.isFinite(parsed) || parsed <= 0 || quantityInputError(input, !allowDecimal)) return Number.NaN
  return parsed
}

function unitRateOf(item: Pick<DraftItem, 'unit' | 'units' | 'conversionRate'>, targetUnit: string): number | null {
  if (!targetUnit || targetUnit === item.unit) return 1
  const found = (item.units || []).find(u => u.unitName === targetUnit)
  const rate = found ? Number(found.conversionRate) : (item.conversionRate ?? null)
  return rate != null && Number.isFinite(rate) && rate > 0 ? rate : null
}

/** 录入单位下的数量折算成基本单位量（仅前端呈现；权威折算在后端）。 */
function baseQtyOf(item: ParsedDraftItem): number | null {
  const rate = unitRateOf(item, item.entryUnit || item.unit)
  if (rate == null) return null
  return roundQuantity(item.quantity * rate)
}

/**
 * 明细行内「可编辑单元」的统一内联外观。
 * 商品选择按钮 / 数量 / 单价三处共用，让"能改的格子"成为同一视觉族——
 * 默认淡边框、hover 边框加深、focus 显主色描边 + ring；只读列则保持纯文本无边框，
 * 这样"哪些格子能改"一眼可辨，同一行里不再是三种边框各说各话。
 */
const EDIT_CELL_CLASS =
  'h-9 w-full rounded-md border border-border/70 bg-background px-3 text-sm transition-colors hover:border-border focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0'

const PURCHASE_COPY_PREFIX = 'purchase-copy-draft:'

function readCopyDraft(key: string): Partial<PurchaseOrder> | undefined {
  if (!key.startsWith(PURCHASE_COPY_PREFIX)) return undefined
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return undefined
    const draft: Partial<PurchaseOrder> | null = JSON.parse(raw)
    return Array.isArray(draft?.items) ? draft : undefined
  } catch {
    return undefined
  }
}

function clearCopyDraft(key: string) {
  if (!key.startsWith(PURCHASE_COPY_PREFIX)) return
  try { sessionStorage.removeItem(key) } catch { /* 暂存不可用时保留已经打开的表单 */ }
}

function CopiedPurchaseForm({ copyKey, tabPath, closeTab }: {
  copyKey: string
  tabPath: string
  closeTab: (targetPath?: string) => void
}) {
  // 首次渲染可能因路由或组件加载而中断。只在表单成功挂载后消费本次交接。
  const [draft] = useState(() => readCopyDraft(copyKey))
  useEffect(() => {
    if (draft) clearCopyDraft(copyKey)
  }, [copyKey, draft])
  if (!draft) return (
    <div className="space-y-3">
      <p role="alert" className="text-sm">未读取到复制内容，请从原采购单重新复制。</p>
      <Button variant="outline" onClick={() => closeTab()}>返回采购列表</Button>
    </div>
  )
  return <FormView closeTab={closeTab} tabPath={tabPath} copyOrder={draft} />
}

export default function PurchaseFormPage() {
  const tabPath = useContext(TabPathContext)
  const navigate = useNavigate()
  const basePath = tabPath.split('?')[0]
  const isNew = basePath === '/purchase/new' || tabPath === ''
  const purchaseId = isNew ? null : Number(basePath.split('/').pop())
  const copyKeys = isNew ? new URLSearchParams(tabPath.split('?')[1] || '').getAll('copy') : []

  function closeTab(targetPath = '/purchase') {
    const { removeTab } = useWorkspaceStore.getState()
    removeTab(buildWorkspaceTabRegistrationFromPath(tabPath || '/purchase/new').key)
    navigate(getWorkspaceListPath(targetPath))
  }

  if (copyKeys.length) {
    const copyKey = copyKeys.length === 1 ? copyKeys[0] : ''
    return <CopiedPurchaseForm key={copyKey} copyKey={copyKey} closeTab={closeTab} tabPath={tabPath} />
  }
  if (isNew) return <FormView closeTab={closeTab} tabPath={tabPath} />
  return <DetailView key={purchaseId} purchaseId={purchaseId!} closeTab={closeTab} tabPath={tabPath} />
}

function FormView({ closeTab, tabPath, editOrder, copyOrder, onSaved, onEditConflict, paused = false }: {
  closeTab: (targetPath?: string) => void
  tabPath: string
  editOrder?: PurchaseOrder
  copyOrder?: Partial<PurchaseOrder>
  onSaved?: () => void
  onEditConflict?: () => void
  paused?: boolean
}) {
  const navigate = useNavigate()
  const { can } = usePermission()
  const createMutate = useCreatePurchase()
  const updateMutate = useUpdatePurchase()
  const isEdit = !!editOrder
  const [editConflict, setEditConflict] = useState(false)
  const missingVersion = isEdit && (typeof editOrder.editFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(editOrder.editFingerprint))
  const editBlocked = missingVersion || editConflict
  const seedOrder = editOrder ?? copyOrder
  const submitting = createMutate.isPending || updateMutate.isPending
  const formId = useId()
  const fieldId = (field: string) => `${formId}-purchase-${field}`

  const [supplierId, setSupplierId] = useState(seedOrder?.supplierId ? String(seedOrder.supplierId) : '')
  const [supplierName, setSupplierName] = useState(seedOrder?.supplierName ?? '')
  const [warehouseId, setWarehouseId] = useState(seedOrder?.warehouseId ? String(seedOrder.warehouseId) : '')
  const [warehouseName, setWarehouseName] = useState(seedOrder?.warehouseName ?? '')
  const [expectedDate, setExpectedDate] = useState(() => {
    const storedDate = editOrder?.expectedDate ?? ''
    return /^\d{4}-\d{2}-\d{2}$/.test(storedDate) ? storedDate : formatDisplayDate(storedDate, storedDate)
  })
  const [taxIncluded, setTaxIncluded] = useState<boolean>(Boolean(seedOrder?.taxIncluded))
  const [taxRate, setTaxRate] = useState<string>(() => {
    if (seedOrder?.taxIncluded && seedOrder.taxRate != null) return String(Number(seedOrder.taxRate))
    const rate = Number(seedOrder?.taxRate || 0)
    return rate > 0 ? String(rate) : '0.13'
  })
  const [demandLinks] = useState<CreatePurchaseDemandLinkInput[] | undefined>(
    () => (copyOrder as (Partial<PurchaseOrder> & { demandLinks?: CreatePurchaseDemandLinkInput[] }) | undefined)?.demandLinks,
  )
  const [remark, setRemark] = useState(seedOrder?.remark ?? '')
  const [items, setItems] = useState<DraftItem[]>(() =>
    (seedOrder?.items ?? []).map((it, idx) => {
      // 新开表单时逐行核对一次原报价。编辑期间不再从旧快照重复还原。
      const price = restorePurchaseEntryPrice(it)
      return {
        _key: idx, productId: it.productId, productCode: it.productCode, productName: it.productName,
        unit: it.unit, entryUnit: it.entryUnit ?? it.unit, units: [], conversionRate: it.conversionRate,
        quantityInput: String(it.entryQty ?? it.quantity),
        unitPrice: price.verified && price.entryUnitPrice != null ? price.entryUnitPrice : Number.NaN,
        priceWarning: price.warning, originalAmount: it.amount,
        remark: it.remark ?? '',
        articleNumber: it.articleNumber ?? null, spec: it.spec ?? null, color: it.color ?? null,
      }
    }),
  )
  const [counter, setCounter] = useState(seedOrder?.items?.length ?? 0)
  const unitReadId = useRef(0)
  const [finderOpen, setFinderOpen] = useState(false)
  const [finderItemKey, setFinderItemKey] = useState<number | null>(null)
  const [supplierFinderOpen, setSupplierFinderOpen] = useState(false)
  useEffect(() => {
    if (paused) { setFinderOpen(false); setFinderItemKey(null); setSupplierFinderOpen(false) }
  }, [paused])
  const [submitLocked, setSubmitLocked] = useState(false)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const entryRef = useRef<HTMLDivElement>(null)
  const scrollToIndex = useRef<((index: number) => void) | null>(null)
  const focusEpoch = useRef(0)
  const pendingFocus = useRef<string | null>(null)
  const registerScroll = useCallback((scroll: ((index: number) => void) | null) => { scrollToIndex.current = scroll }, [])
  const rowKey = useCallback((item: DraftItem) => item._key, [])
  const active = useActiveWorkspaceTab(), activeRef = useRef(active)
  activeRef.current = active
  useEffect(() => () => { focusEpoch.current++ }, [])
  // 编辑态：初始值本就非空，"是否非空"不能代表"是否改过"；改成与编辑开始时的快照比较
  // 明细行只比对用户可改字段（units 是多计量单位投影，编辑态由接口异步回填）
  const dirtyComparable = () => JSON.stringify({ supplierId, warehouseId, expectedDate, taxIncluded, taxRate: taxIncluded ? taxRate : '0', remark, items: dirtyItems(items.map(({ priceWarning: _warning, originalAmount: _amount, unitReadFailed: _unitError, quoteState: _quote, ...item }) => item)) })
  const editSnapshotRef = useRef(isEdit ? dirtyComparable() : null)
  const isDirty = isEdit
    ? dirtyComparable() !== editSnapshotRef.current
    : !!(supplierId || warehouseId || expectedDate || taxIncluded || remark || items.length)
  const dirtyKey = buildWorkspaceTabRegistrationFromPath(tabPath).key
  useDirtyGuard(dirtyKey, isDirty)

  // 编辑与复制都核对当前基本单位。仅更新仍来自原单的行，不覆盖之后重新选择的同一商品。
  useEffect(() => {
    const src = editOrder?.items ?? copyOrder?.items ?? []
    const productIds = [...new Set(src.filter(i => i.productId > 0).map(i => i.productId))]
    if (!productIds.length) return
    let cancelled = false
    // 一起到达的单位资料只遍历一次明细，慢行不影响已返回的商品。
    let batch = new Map<number, Awaited<ReturnType<typeof loadPurchaseUnits>>>()
    function applyBatch() {
      if (cancelled) return
      const ready = batch
      batch = new Map()
      setItems(prev => prev.map(i => {
        const data = ready.get(i.productId)
        return data && !i.quoteState?.readId ? withPurchaseUnits(i, data) : i
      }))
    }
    for (const id of productIds) {
      void loadPurchaseUnits(id).then(data => {
        if (cancelled) return
        if (!batch.size) queueMicrotask(applyBatch)
        batch.set(id, data)
      })
    }
    return () => { cancelled = true }
  }, [editOrder, copyOrder])

  function requestLeave(proceed: () => void) {
    confirmDirtyLeave({
      dirtyKeys: [dirtyKey],
      proceed,
    })
  }

  const focusField = useCallback((target: string) => {
    const epoch = ++focusEpoch.current
    const focus = () => activeRef.current && focusOrderEntryField(entryRef.current, target)
    if (!activeRef.current || focus()) return
    const index = items.findIndex(i => target.startsWith(`item-${i._key}-`))
    if (index < 0 || !scrollToIndex.current) return
    scrollToIndex.current(index)
    let tries = 0
    const retry = () => {
      if (epoch !== focusEpoch.current || !activeRef.current || !entryRef.current?.isConnected || focus() || ++tries > 30) return
      requestAnimationFrame(retry)
    }
    requestAnimationFrame(retry)
  }, [items])
  useEffect(() => { if (pendingFocus.current) { const target = pendingFocus.current; pendingFocus.current = null; focusField(target) } }, [items, focusField])

  function handleEntryKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return
    const input = event.target
    if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-entry-input')) return
    const fields = items.flatMap(i => [`item-${i._key}-quantity`, `item-${i._key}-price`])
    const index = fields.indexOf(input.dataset.entryField ?? '')
    if (index < 0) return
    event.preventDefault()
    const target = fields[index + (event.shiftKey ? -1 : 1)] ?? (!event.shiftKey ? 'add' : null)
    if (target) focusField(target)
  }

  const addItem = () => {
    const key = counter
    setCounter(c => c + 1)
    setFinderItemKey(key)
    setFinderOpen(true)
  }

  const removeItem = (k: number) => setItems(p => p.filter(i => i._key !== k))
  const updateItem = (k: number, field: string, val: string | number) => {
    setItems(p => p.map(i => {
      if (i._key !== k) return i
      if (field === 'entryUnit' && typeof val === 'string') {
        const oldUnit = i.entryUnit || i.unit
        const oldRate = unitRateOf(i, oldUnit)
        const nextRate = val === i.unit ? 1 : (i.units?.find(u => u.unitName === val)?.conversionRate ?? null)
        const next = { ...i, entryUnit: val, conversionRate: nextRate ?? undefined }
        const source = i.quoteState?.source
        if (source) return applyQuotedPrice(next, source)
        if (Number.isFinite(i.unitPrice) && i.unitPrice > 0 && oldRate && nextRate && oldRate !== nextRate) {
          const unitPrice = convertPurchaseEntryPrice(i.unitPrice, oldRate, nextRate)
          const notice = `换算后单价为 ¥${unitPrice}/${val}，请核对`
          return { ...next, unitPrice, quoteState: { ...i.quoteState, notice } }
        }
        return { ...next, quoteState: { ...i.quoteState, notice: undefined } }
      }
      if (field === 'unitPrice') return {
        ...i, unitPrice: Number(val), priceWarning: null,
        quoteState: { ...i.quoteState, source: undefined, notice: undefined },
      }
      return { ...i, [field]: val }
    }))
  }

  function applyQuotedPrice(item: DraftItem, source: SupplierPurchasePriceHistoryItem): DraftItem {
    const { price, notice } = purchaseQuote(item, source)
    return {
      ...item, unitPrice: price ?? Number.NaN, priceWarning: null,
      quoteState: { ...item.quoteState, source, notice: price == null ? notice + '，请手工输入单价' : notice },
    }
  }

  function retryUnits(item: DraftItem) {
    const readId = ++unitReadId.current
    setItems(prev => prev.map(i => i._key === item._key && i.productId === item.productId && i.unitReadFailed
      ? { ...i, unitReadFailed: false, quoteState: { ...i.quoteState, readId } } : i))
    readLineUnits(item._key, item.productId, readId)
  }

  function readLineUnits(key: number, productId: number, readId: number) {
    void loadPurchaseUnits(productId).then(data => {
      setItems(prev => prev.map(i => i._key === key && i.productId === productId && i.quoteState?.readId === readId
        ? withPurchaseUnits(i, data) : i))
    })
  }

  function handleFinderConfirm(product: ProductFinderResult) {
    if (finderItemKey === null) return
    const k = finderItemKey
    const readId = ++unitReadId.current
    pendingFocus.current = `item-${k}-quantity`
    setItems(prev => {
      const replacement = {
              ...(prev.find(i => i._key === k) ?? { _key: k, quantityInput: '1', remark: '' }),
              productId: product.id,
              productCode: product.code,
              productName: product.name,
              unit: product.unit,
              entryUnit: product.unit,   // 默认按基本单位录入；有辅助单位时可在单位下拉切换
              conversionRate: 1, priceWarning: null, originalAmount: undefined, unitReadFailed: false, quoteState: { readId },
              units: [],
              unitPrice: product.costPrice ?? 0,
              articleNumber: product.articleNumber,
              spec: product.spec,
              color: product.color,
            }
      return prev.some(i => i._key === k) ? prev.map(i => i._key === k ? replacement : i) : [...prev, replacement]
    })
    // 拉该商品多计量单位，供单位下拉（无辅助单位则只保留基本单位、下拉不出现）
    readLineUnits(k, product.id, readId)
  }

  function handleSupplierConfirm(result: FinderResult) {
    if (supplierId !== String(result.id)) {
      setItems(cur => cur.map(i => i.quoteState?.source
        ? { ...i, quoteState: { ...i.quoteState, source: undefined, notice: undefined } } : i))
    }
    setSupplierId(String(result.id))
    setSupplierName(result.name)
  }

  const productIds = useMemo(() => items.map(i => i.productId), [items])
  const allowDecimalFor = useProductQtyPolicies(productIds)
  const invalidExpectedDate = expectedDate !== '' && formatDisplayDate(expectedDate, '') !== expectedDate
  const parsedItems = items.map(item => {
    const allowDecimal = allowDecimalFor(item.productId)
    return { ...item, allowDecimal, quantity: purchaseQuantity(item.quantityInput, allowDecimal) }
  })
  const allIssues = collectOrderIssues({ kind: 'purchase', partyId: supplierId, partyName: supplierName, warehouseId, warehouseName, items: parsedItems })
  const issues = new Map((validationAttempted ? allIssues : []).map(issue => [issue.target, issue.message]))
  const supplierError = issues.get('party')
  const warehouseError = issues.get('warehouse')
  const addError = issues.get('add')

  async function handleSubmit() {
    if (submitLocked || submitting || paused || editBlocked) return
    setValidationAttempted(true)
    const headerIssue = allIssues.find(issue => issue.target === 'party' || issue.target === 'warehouse')
    const target = headerIssue?.target ?? (invalidExpectedDate ? 'expected-date' : allIssues[0]?.target)
    if (target) {
      focusField(target)
      return
    }
    const parsedTaxRate = taxIncluded ? Math.max(0, Math.min(1, Number(taxRate) || 0)) : 0
    const submittedProductIds = new Set(parsedItems.map(it => Number(it.productId)))
    const filteredDemandLinks = (!isEdit && demandLinks?.length)
      ? demandLinks
        .filter(l => submittedProductIds.has(Number(l.productId)) && Number(l.warehouseId || warehouseId) === +warehouseId)
        .map(l => ({ ...l, warehouseId: +warehouseId }))
      : undefined
    const payload = {
      supplierId: +supplierId,
      supplierName,
      warehouseId: +warehouseId,
      warehouseName,
      expectedDate: expectedDate || undefined,
      taxIncluded,
      taxRate: parsedTaxRate,
      remark: remark || undefined,
      ...(filteredDemandLinks?.length ? { demandLinks: filteredDemandLinks } : {}),
      items: parsedItems.map(({ _key, units, priceWarning, originalAmount, unitReadFailed, quoteState, conversionRate, quantityInput, allowDecimal: _allowDecimal, ...rest }) => rest),
    }
    try {
      setSubmitLocked(true)
      if (isEdit && editOrder) {
        const saved = await updateMutate.mutateAsync({
          id: editOrder.id, data: { ...payload, expectedEditFingerprint: editOrder.editFingerprint },
        })
        toast.success('已保存')
        if (saved?.priceWarnings?.length) {
          const summaryText = saved.priceWarnings.slice(0, 2).map(w => `${w.productName}（偏离近${w.count}次均价 ¥${w.avgPrice} 达 ${w.deviationPct > 0 ? '+' : ''}${w.deviationPct}%）`).join('；')
          toast.warning(`采购价偏差提示：${summaryText}`)
        }
        onSaved?.()
      } else {
        const res = await createMutate.mutateAsync(payload)
        const id = res?.id
        toast.success('采购单已创建')
        if (res?.priceWarnings?.length) {
          const summaryText = res.priceWarnings.slice(0, 2).map(w => `${w.productName}（偏离近${w.count}次均价 ¥${w.avgPrice} 达 ${w.deviationPct > 0 ? '+' : ''}${w.deviationPct}%）`).join('；')
          toast.warning(`采购价偏差提示：${summaryText}`)
        }
        closeTab(id ? `/purchase/${id}` : '/purchase')
      }
    } catch (error) {
      if (isEdit && (error as { code?: string })?.code === 'PURCHASE_EDIT_BASELINE_CONFLICT') {
        setEditConflict(true)
        onEditConflict?.()
      }
    } finally {
      setSubmitLocked(false)
    }
  }

  const summary = summarizePurchaseDraft(parsedItems)
  const historyByProduct = useSupplierPriceHistory(
    Number(supplierId) || 0,
    productIds,
    !paused && can(PERMISSIONS.PURCHASE_ORDER_VIEW) && Number(supplierId) > 0,
  )

  const handleGridKeyDown = useGridKeyboardNav({ enter: false })
  function renderItem(item: ParsedDraftItem & { allowDecimal: boolean }, rowIndex: number) {
    const baseChanged = item.quoteState?.currentBase && item.quoteState.currentBase !== item.unit
    const history = historyByProduct.get(item.productId)
    const latest = history?.[0]
    const offer = latest && purchaseQuote(item, latest)
    const currentRate = item.units?.find(u => u.unitName === item.entryUnit)?.conversionRate
    const changedRate = item.entryUnit !== item.unit && item.conversionRate != null && currentRate != null && currentRate !== item.conversionRate
    const targetUnit = item.entryUnit || item.unit
    const useQuote = () => {
      if (!latest || paused) return
      setItems(prev => prev.map(i => i._key === item._key && i.productId === item.productId
        && i.quoteState?.readId === item.quoteState?.readId ? applyQuotedPrice(i, latest) : i))
    }
    const quantityError = Number.isNaN(item.quantity)
      ? (item.quantityInput.trim() ? (item.allowDecimal ? '采购数量须为正数且最多两位小数' : '采购数量必须是正整数') : '请输入采购数量')
      : null
    const quantityErrorId = fieldId(`item-${item._key}-quantity-error`)
    const priceError = issues.get(`item-${item._key}-price`)
    const priceErrorId = fieldId(`item-${item._key}-price-error`)
    const productError = issues.get(`item-${item._key}-product`)
    const productErrorId = fieldId(`item-${item._key}-product-error`)
    const baseQty = !quantityError && item.entryUnit && item.entryUnit !== item.unit ? baseQtyOf(item) : null
    return <tr key={item._key} className="border-b border-border/40 transition-colors hover:bg-muted/20">
      <td><PurchaseProductIdentity item={item} name={<button type="button" data-entry-field={`item-${item._key}-product`}
        aria-invalid={!!productError} aria-describedby={productError ? productErrorId : undefined}
        onClick={() => { setFinderItemKey(item._key); setFinderOpen(true) }}
        className="max-w-full text-left font-medium text-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]">{item.productName || '选择商品'}</button>} />
        <OrderFieldError id={productErrorId} className="mt-1">{productError}</OrderFieldError>
        {baseChanged && <p role="alert" className="mt-1 text-xs text-warning-ink">基本单位已变，原为「{item.unit}」，当前为「{item.quoteState?.currentBase}」。{isEdit ? '如需变更本行，请重新选择商品。' : '请重新选择商品。'}</p>}
        {item.quoteState?.notice && <p role="status" className="mt-1 text-xs text-warning-ink [overflow-wrap:anywhere]">{item.quoteState.notice}</p>}
      </td>
      <td className="text-right"><Input type="text" inputMode={item.allowDecimal ? 'decimal' : 'numeric'} data-entry-input data-entry-field={`item-${item._key}-quantity`} data-grid-row={rowIndex} data-grid-col="quantity"
        aria-label={`${item.productName}数量`} aria-invalid={!!quantityError} aria-describedby={quantityError ? quantityErrorId : undefined}
        value={item.quantityInput} onChange={e => updateItem(item._key, 'quantityInput', e.target.value)}
        className={cn(EDIT_CELL_CLASS, 'ml-auto max-w-24 text-right tabular-nums', quantityError && 'border-destructive/60 bg-destructive/5')} />
        <OrderFieldError id={quantityErrorId} className="mt-1 text-right">{quantityError}</OrderFieldError>
        {!quantityError && item.entryUnit && item.entryUnit !== item.unit && <div className="mt-0.5 text-right text-xs text-muted-foreground tabular-nums">{baseQty == null ? '换算待确认' : `= ${qty(baseQty)} ${item.unit}`}</div>}
      </td>
      <td>{item.units?.some(u => !u.isBase)
        ? <OrderEntryUnitSelect
          label={`${item.productName || '商品'}录入单位`}
          value={item.entryUnit || item.unit || ''}
          units={item.units || []}
          onChange={value => updateItem(item._key, 'entryUnit', value)}
        /> : <span className="text-muted-body">{targetUnit}</span>}
        {item.productId > 0 && !item.unitReadFailed && !item.quoteState?.currentBase && (
          <span aria-busy="true" className="block whitespace-normal text-xs text-muted-foreground">核对单位中</span>
        )}
        {item.unitReadFailed && <button type="button" disabled={paused} onClick={() => retryUnits(item)}
          title="单位资料读取失败，重新读取会保留本行输入"
          className="block min-h-8 whitespace-normal text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring">重查单位</button>}
      </td>
      <td className="text-right">
        {latest && offer?.price === null ? (
          <div className="whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]" title={latest.orderNo + ' · ' + latest.orderDate}>
            {offer.reference}
            <p className="text-warning-ink">仅供核对，{offer.notice}</p>
          </div>
        ) : latest && offer && (offer.derived || offer.price !== latest.unitPrice || targetUnit !== latest.unit) ? (
          <div className="whitespace-normal text-xs tabular-nums [overflow-wrap:anywhere]">
            <div className="text-muted-foreground">{offer.derived ? '按原基本价折算' : '原 ' + offer.reference}</div>
            <button type="button" disabled={paused} onClick={useQuote}
              title={latest.orderNo + ' · ' + latest.orderDate + ' · ' + offer.reference
                + (targetUnit === item.unit ? '' : ' · 1 ' + targetUnit + ' = ' + currentRate + ' ' + item.unit) + '（点击填入单价）'}
              className="min-h-8 rounded font-semibold text-primary underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
              填 {offer.price} 元/{targetUnit}
            </button>
          </div>
        ) : (
          <CustomerPriceHistoryHint history={history} lookup={historyByProduct.lookup(item.productId)}
            disabled={paused} showUnit onSelect={useQuote} />
        )}
      </td>
      <td className="text-right"><Input type="number" min="0" step="0.0001" data-entry-input data-entry-field={`item-${item._key}-price`} data-grid-row={rowIndex} data-grid-col="price"
        aria-label={`${item.productName}单价`} aria-invalid={!!priceError} aria-describedby={priceError ? priceErrorId : undefined}
        value={Number.isFinite(item.unitPrice) ? item.unitPrice : ''} onChange={e => updateItem(item._key, 'unitPrice', e.target.value === '' ? Number.NaN : +e.target.value)} className={cn(EDIT_CELL_CLASS, 'ml-auto max-w-28 text-right tabular-nums', priceError && 'border-destructive/60 bg-destructive/5')} />
        <OrderFieldError id={priceErrorId} className="mt-1 text-right">{priceError}</OrderFieldError>
        {item.priceWarning && <p role="alert" className="mt-1 text-xs text-warning-ink">{item.priceWarning}；原行金额 {money(item.originalAmount)}</p>}
        {changedRate && <p role="alert" className="mt-1 text-xs text-warning-ink">换算已变化：当前 1 {item.entryUnit} = {currentRate} {item.unit}，保存按当前换算。</p>}
        {item.unitReadFailed && item.entryUnit !== item.unit && <p role="alert" className="mt-1 text-xs text-warning-ink">当前单位资料读取失败，请核对换算后再保存。</p>}
      </td>
      <td className="text-right font-medium tabular-nums">{money(purchaseDraftLineAmount(item.quantity, item.unitPrice, item))}</td>
      <td>
        <Input
          data-grid-row={rowIndex}
          data-grid-col="remark"
          aria-label={`${item.productName || '商品'}备注`}
          maxLength={200}
          value={item.remark}
          placeholder="选填"
          onChange={e => updateItem(item._key, 'remark', e.target.value)}
          className="w-full text-sm"
        />
      </td>
      <td className="text-center"><Button type="button" size="sm" variant="ghost" aria-label="删除该行商品" className="h-7 w-7 rounded-md p-0 text-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive-ink" onClick={() => removeItem(item._key)}><Trash2 className="h-4 w-4" aria-hidden="true" /></Button></td>
    </tr>
  }

  return (
    <div ref={entryRef} data-order-entry onKeyDown={handleEntryKeyDown} className="desktop-purchase-form desktop-entry-controls flex min-w-0 flex-col gap-3">
      <ActionBar
        title={isEdit ? `${editOrder.orderNo} · 编辑` : '新建采购单'}
        description="填写供应商、仓库与采购明细。"
        subtitle={<UnsavedBadge show={isDirty} />}
        rightActions={
          <>
            <Button variant="outline" disabled={submitting || submitLocked} onClick={() => requestLeave(() => isEdit ? onSaved?.() : closeTab())}>
              {isEdit ? '取消编辑' : '取消'}
            </Button>
            <Button onClick={handleSubmit} disabled={submitting || submitLocked || paused || editBlocked} className="gap-1.5">
              {submitting || submitLocked ? (
                <>
                  <Loader2 className="h-4 w-4 motion-safe:animate-spin" />
                  保存中…
                </>
              ) : (
                isEdit ? '保存修改' : '保存草稿'
              )}
            </Button>
          </>
        }
      />

      {editBlocked && (
        <div role="alert" className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm">
          {missingVersion ? '未读取到采购单版本，暂时无法保存。' : '采购单已更新，本次未保存。'}
          请先复制需要保留的内容，再取消编辑，重新读取最新采购单后核对。
        </div>
      )}
      <SectionCard title="订单信息" compact contentClassName="px-4 py-3 [&_label]:text-xs [&_label]:font-medium [&_label]:text-foreground">
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2 lg:grid-cols-4 [&>*]:min-w-0">
          <div data-entry-field="party" className="space-y-1.5">
            <Label htmlFor={fieldId('supplier')}>供应商 *</Label>
            <PickerField
              id={fieldId('supplier')}
              value={supplierName}
              placeholder="点击选择供应商…"
              aria-invalid={!!supplierError}
              aria-describedby={supplierError ? fieldId('supplier-error') : undefined}
              onOpen={() => setSupplierFinderOpen(true)}
              onDoubleClick={() => {
                setSupplierFinderOpen(false)
                requestLeave(() => navigate('/suppliers'))
              }}
              className={cn(supplierError && 'border-destructive/60 bg-destructive/5')}
            />
            <OrderFieldError id={fieldId('supplier-error')}>{supplierError}</OrderFieldError>
          </div>

          <div data-entry-field="warehouse" className="space-y-1.5">
            <Label htmlFor={fieldId('warehouse')}>入库仓库 *</Label>
            <WarehouseSelect
              id={fieldId('warehouse')}
              value={warehouseId ? +warehouseId : null}
              onChange={(id, name) => { setWarehouseId(id ? String(id) : ''); setWarehouseName(name) }}
              placeholder="选择仓库"
              aria-invalid={!!warehouseError}
              aria-describedby={warehouseError ? fieldId('warehouse-error') : undefined}
              className={cn(warehouseError && 'border-destructive/60 bg-destructive/5')}
            />
            <OrderFieldError id={fieldId('warehouse-error')}>{warehouseError}</OrderFieldError>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={fieldId('expected-date')}>预计到货日期</Label>
            <div data-entry-field="expected-date">
              <DatePicker id={fieldId('expected-date')} value={expectedDate} onChange={setExpectedDate}
                aria-invalid={invalidExpectedDate} aria-describedby={invalidExpectedDate ? fieldId('expected-date-error') : undefined} />
            </div>
            <OrderFieldError id={fieldId('expected-date-error')}>{invalidExpectedDate && '请重新选择预计到货日期，或清空此选填项。'}</OrderFieldError>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={fieldId('remark')}>备注</Label>
            <Input
              id={fieldId('remark')}
              maxLength={50}
              value={remark}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)}
              placeholder="选填"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-4">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={taxIncluded}
                  onChange={e => setTaxIncluded(e.target.checked)}
                  className="h-4 w-4 accent-primary"
                />
                <span className="text-sm font-normal">采购报价含进项税</span>
              </label>
              {taxIncluded && (
                <div className="flex items-center gap-2">
                  <Label htmlFor={fieldId('tax-rate')} className="text-xs text-muted-foreground">税率</Label>
                  <Select value={taxRate} onValueChange={setTaxRate}>
                    <SelectTrigger id={fieldId('tax-rate')} className="h-8 w-28"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {!['0.13', '0.09', '0.06', '0.03', '0.01'].includes(taxRate) && (
                        <SelectItem value={taxRate}>{Math.round(Number(taxRate) * 10000) / 100}%</SelectItem>
                      )}
                      <SelectItem value="0.13">13%</SelectItem>
                      <SelectItem value="0.09">9%</SelectItem>
                      <SelectItem value="0.06">6%</SelectItem>
                      <SelectItem value="0.03">3%</SelectItem>
                      <SelectItem value="0.01">1%</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
              <span className="text-xs text-muted-foreground">
                {taxIncluded
                  ? '上架时自动按不含税成本入库存均价；应付账款按合同含税总额结算，采购运费不计入商品成本。'
                  : '默认不含税报价，上架直接按单价入库存成本；采购运费不计入商品成本。'}
              </span>
            </div>
          </div>
        </div>
      </SectionCard>

      <OrderXiaomanGuard
        orderType="purchase"
        enabled={!paused}
        partyId={supplierId}
        warehouseId={warehouseId}
        items={parsedItems.map(it => ({
          productId: it.productId,
          productName: it.productName,
          kind: 'ordinary',
          unit: it.unit,
          entryUnit: it.entryUnit || it.unit,
          conversionRate: it.conversionRate ?? (it.entryUnit && it.entryUnit !== it.unit ? 0 : 1),
          quantity: Number.isFinite(it.quantity) ? it.quantity : 0,
          unitPrice: Number.isFinite(it.unitPrice) ? it.unitPrice : undefined,
        }))}
      />

      <SectionCard
        title="商品明细"
        compact
        noPadding
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <OrderFieldError id={fieldId('add-error')}>{addError}</OrderFieldError>
            <Button data-entry-add data-entry-field="add" type="button" size="sm" variant="outline" onClick={addItem}
              aria-describedby={addError ? fieldId('add-error') : undefined}>
              添加商品
            </Button>
          </div>
        }
        footer={
          <OrderEntrySummaryBar
            embedded
            rowCount={items.length}
            note={
              <>
                {summary.invalidLineCount > 0 && <span className="text-xs text-warning-ink">金额仅含有效明细</span>}
                {parsedItems.some(it => it.productId > 0 && Number.isFinite(it.quantity) && it.quantity > 0 && baseQtyOf(it) == null) && (
                  <span className="text-xs text-warning-ink">含换算待确认行</span>
                )}
              </>
            }
            totalLabel="采购金额"
            totalValue={money(summary.amount)}
          />
        }
      >
        {items.length === 0 ? (
          <div className="flex min-h-32 items-center justify-center px-4 py-6 text-sm text-muted-foreground">尚未添加商品</div>
        ) : (
          <TableScrollArea aria-label="采购商品录入" className="overflow-x-auto" data-table-scroll onKeyDown={handleGridKeyDown}>
            <PurchaseEntryTable rowCount={items.length + 1} stickyHeader={items.length >= VIRTUAL_TABLE_THRESHOLD}>
              {items.length >= VIRTUAL_TABLE_THRESHOLD
                ? <VirtualTableBody data={parsedItems} columns={8} getRowKey={rowKey} renderRow={renderItem} onScrollToIndexReady={registerScroll} />
                : <tbody>{parsedItems.map((item, idx) => renderItem(item, idx))}</tbody>}
            </PurchaseEntryTable>
          </TableScrollArea>
        )}
      </SectionCard>

      <ProductFinder
        compact context="purchase" dialogId="purchase-product-finder"
        mode="purchase"
        warehouseName={warehouseName}
        open={finderOpen && !paused}
        warehouseId={warehouseId ? +warehouseId : null}
        onConfirm={handleFinderConfirm}
        onClose={() => {
          setFinderOpen(false)
          setFinderItemKey(null)
        }}
      />

      <SupplierFinder
        compact context="purchase" dialogId="purchase-supplier-finder"
        open={supplierFinderOpen && !paused}
        onClose={() => setSupplierFinderOpen(false)}
        onConfirm={handleSupplierConfirm}
      />

      <div className="h-4" />
    </div>
  )
}

function DetailView({ purchaseId, closeTab, tabPath }: { purchaseId: number; closeTab: (targetPath?: string) => void; tabPath: string }) {
  const navigate = useNavigate()
  const isActiveTab = useActiveWorkspaceTab()
  const { data: order, isLoading, isFetching, error, refetch } = usePurchaseDetail(purchaseId, {
    visible: isActiveTab,
    refetchInterval: isActiveTab ? 20_000 : false,
  })
  useWorkspaceTabTitle(order?.orderNo)
  const confirmMutate = useConfirmPurchase()
  const withdrawConfirmMutate = useWithdrawConfirmPurchase()
  const approveMutate = useApprovePurchase()
  const rejectMutate = useRejectPurchase()
  const cancelMutate  = useCancelPurchase()
  const closePurchase = useClosePurchase()
  const updateExpectedDateMutate = useUpdatePurchaseExpectedDate()
  const inbound = useQuickInbound(isActiveTab ? purchaseId : null, order ? [order] : [], navigate)
  const [expectedDateDialogOpen, setExpectedDateDialogOpen] = useState(false)
  const [nextExpectedDate, setNextExpectedDate] = useState('')
  const [expectedDateReason, setExpectedDateReason] = useState('')
  const [bindingConflict, setBindingConflict] = useState<{ message: string; bindings: { saleOrderId: number; orderNo: string; boundQty: number }[] } | null>(null)
  const { can } = usePermission()
  const [waitingImpacts, setWaitingImpacts] = useState<PurchaseFulfillmentImpact[]>([])
  const [fulfillmentTick, setFulfillmentTick] = useState(0)
  const orderStatus = order?.status
  useEffect(() => {
    if (!isActiveTab || orderStatus == null || ![2, 5].includes(orderStatus) || !(purchaseId > 0)) {
      setWaitingImpacts(prev => (prev.length ? [] : prev))
      return
    }
    const controller = new AbortController()
    let alive = true
    getFulfillment('purchase', purchaseId, controller.signal)
      .then(doc => { if (alive) setWaitingImpacts(Array.isArray(doc?.impacts) ? doc.impacts : []) })
      .catch(() => { if (alive) setWaitingImpacts(prev => (prev.length ? [] : prev)) })
    return () => { alive = false; controller.abort() }
  }, [isActiveTab, orderStatus, purchaseId, fulfillmentTick])
  function handleBindingConflictError(err: unknown) {
    const e = err as { code?: string; message?: string; data?: { bindings?: { saleOrderId: number; orderNo: string; boundQty: number }[] }; response?: { data?: { code?: string; message?: string; data?: { bindings?: { saleOrderId: number; orderNo: string; boundQty: number }[] } } } }
    const code = e?.code ?? e?.response?.data?.code
    const bindings = e?.data?.bindings ?? e?.response?.data?.data?.bindings
    if (code === 'BINDING_SALE_DEPENDENCY' && Array.isArray(bindings) && bindings.length) {
      setBindingConflict({ message: e?.message ?? e?.response?.data?.message ?? '采购单已被销售单占用在途预计量', bindings })
    }
  }
  const canApprove = can(PERMISSIONS.PURCHASE_ORDER_APPROVE)
  const canEdit = can(PERMISSIONS.PURCHASE_ORDER_CREATE)
  // 轮询仍用于判断状态和权限。编辑内容与提交版本始终来自打开时的同一次详情读取。
  const [editing, setEditing] = useState<PurchaseOrder | null>(null)
  function startEdit() {
    if (order?.status === 1 && canEdit) setEditing(current => current ?? order)
  }
  usePurchaseEditEntry(tabPath, !!order && !isLoading && !isFetching && !error, startEdit)

  const [confirmState, setConfirmState] = useState<{
    open: boolean
    title: string
    description: string
    variant: 'default' | 'destructive'
    confirmText?: string
    onConfirm: () => void
  }>({ open: false, title: '', description: '', variant: 'default', onConfirm: () => {} })

  // 审批驳回弹窗（审计 4.7）
  const rejectReasonId = useId()
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectReason, setRejectReason] = useState('')

  function ask(
    title: string, description: string,
    variant: 'default' | 'destructive',
    onConfirm: () => void,
    confirmText?: string,
  ) {
    setConfirmState({ open: true, title, description, variant, onConfirm, confirmText })
  }

  if (isLoading && !order) {
    return (
      <div role="status" className="flex h-40 items-center justify-center text-muted-body">
        <Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />加载中…
      </div>
    )
  }

  const status = (error as { status?: number; response?: { status?: number } } | null)?.status ?? (error as { response?: { status?: number } } | null)?.response?.status
  const accessUnavailable = status === 403 || status === 404
  if (accessUnavailable && !(order && editing)) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground">
        <p className="text-sm">{status === 403 ? '没有权限查看采购单' : '采购单不存在或已删除'}</p>
        <Button variant="outline" onClick={() => closeTab()}>返回采购列表</Button>
      </div>
    )
  }
  if (!order) {
    return <QueryErrorState error={error} title="采购单加载失败" description="请重试读取采购单" onRetry={() => { void refetch() }} />
  }

  const showApproval = order.status === 5 && canApprove
  const canConfirm = order.status === 1 && can(PERMISSIONS.PURCHASE_ORDER_CONFIRM)
  const hasActiveInboundTask = (order.inboundTasks ?? []).some(t => t.status !== 5)
  const canWithdrawConfirm = (order.status === 2 || order.status === 5) && !hasActiveInboundTask && can(PERMISSIONS.PURCHASE_ORDER_CONFIRM)
  const canCancel = [1, 2, 5].includes(order.status) && can(PERMISSIONS.PURCHASE_ORDER_CANCEL)
  const canCloseRemaining = order.status === 2 && !!order.canCloseRemaining && can(PERMISSIONS.PURCHASE_ORDER_CONFIRM)
  const canAdjustExpectedDate = order.status === 2 && can(PERMISSIONS.PURCHASE_ORDER_CONFIRM)
  const isPending = confirmMutate.isPending || withdrawConfirmMutate.isPending || cancelMutate.isPending || approveMutate.isPending || rejectMutate.isPending || inbound.busy || closePurchase.isPending || updateExpectedDateMutate.isPending

  const editPaused = !!editing && (accessUnavailable || !canEdit || order.status !== 1)
  const pauseReason = status === 403 ? '没有权限查看采购单' : status === 404 ? '采购单不存在或已删除' : !canEdit ? '当前没有采购编辑权限' : '采购单已不是草稿，无法继续编辑'

  return (
    <div className="desktop-purchase-detail flex flex-col gap-3">
      <div hidden={!editPaused} role={editPaused ? 'alert' : undefined} className="flex h-40 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <p>{pauseReason}</p><p>未保存编辑内容已保留，恢复后再继续。</p>
        <div className="flex gap-2"><Button variant="outline" onClick={() => closeTab()}>返回采购列表</Button><Button variant="outline" onClick={() => { void refetch() }}>重试</Button></div>
      </div>
      <div hidden={!error || editPaused} role={error && !editPaused ? 'alert' : undefined} className="flex items-center justify-between gap-3 rounded-md border border-warning/30 px-3 py-2 text-sm">
        <span>刷新失败，当前显示上次读取的数据{editing ? '；编辑内容已保留' : ''}。</span>
        <Button size="sm" variant="outline" onClick={() => { void refetch() }}>重试</Button>
      </div>
      <div hidden={editPaused} className="flex min-w-0 flex-col gap-3">
      {editing ? <FormView editOrder={editing} closeTab={closeTab} tabPath={tabPath} paused={editPaused}
        onEditConflict={() => { void refetch() }} onSaved={() => setEditing(null)} /> : <>
      <ActionBar
        title={order.orderNo}
        description="核对采购明细、金额与收货进度。"
        subtitle={<StatusBadge type="purchase" status={order.status} />}
        rightActions={
          <>
            {(canCancel || showApproval) && (
              <div role="group" aria-label="采购撤销与驳回操作" className="flex items-center gap-2 border-r border-border pr-2">
                {canCancel && (
                  <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5" disabled={isPending}
                    onClick={() => ask('取消采购单', '取消后此采购单将无法恢复，请确认操作。', 'destructive', () => {
                      setConfirmState(s => ({ ...s, open: false }))
                      cancelMutate.mutate(order.id, { onError: handleBindingConflictError })
                    })}>
                    取消
                  </Button>
                )}
                {showApproval && (
                  <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5" disabled={isPending}
                    onClick={() => setRejectOpen(true)}>
                    驳回
                  </Button>
                )}
              </div>
            )}
            <ReturnSourceButton kind="purchase" sourceId={order.id} sourceNo={order.orderNo} />
            {can(PERMISSIONS.PURCHASE_ORDER_CREATE) && <SecondaryActions label="更多">
              <Button variant="outline" disabled={isPending} onClick={() => {
                const key = `${PURCHASE_COPY_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
                try {
                  sessionStorage.setItem(key, JSON.stringify({
                    supplierId: order.supplierId,
                    supplierName: order.supplierName,
                    warehouseId: order.warehouseId,
                    warehouseName: order.warehouseName,
                    taxIncluded: order.taxIncluded,
                    taxRate: order.taxRate,
                    remark: `复制自 ${order.orderNo}`,
                    items: order.items ?? [],
                  }))
                } catch {
                  toast.error('暂存复制数据失败，请重试')
                  return
                }
                const rawPath = `/purchase/new?copy=${encodeURIComponent(key)}`
                const reg = buildWorkspaceTabRegistrationFromPath(rawPath)
                const workspace = useWorkspaceStore.getState()
                const taken = new Set(workspace.tabs.map(tab => tab.title))
                const baseTitle = `复制 ${order.orderNo}`
                let title = baseTitle
                for (let n = 2; taken.has(title); n++) title = `${baseTitle}（${n}）`
                if (!workspace.addTab({ ...reg, title })) {
                  clearCopyDraft(key)
                  return
                }
                navigate(reg.path)
              }}>
                复制采购单
              </Button>
            </SecondaryActions>}
            {inbound.actions(order).map(action => (
              <Button key={action.label} disabled={isPending || action.disabled} onClick={action.onClick}>
                {action.label}
              </Button>
            ))}
            {canCloseRemaining && (
              <Button variant="outline" disabled={isPending}
                onClick={() => ask('结束剩余采购', '将把当前采购单标记为已完成（短装结案），剩余未收部分不再收货。已入库部分的应付不受影响。', 'default', () => {
                  setConfirmState(s => ({ ...s, open: false }))
                  void closePurchase.submit(order.id).then(() => { void refetch() })
                }, '确认结束剩余')}>
                结束剩余采购
              </Button>
            )}
            {canWithdrawConfirm && (
              <Button variant="outline" disabled={isPending}
                onClick={() => ask('撤回确认', '撤回后采购单将恢复为草稿状态，可重新编辑后再次提交。', 'default', () => {
                  setConfirmState(s => ({ ...s, open: false }))
                  withdrawConfirmMutate.mutate(order.id, { onError: handleBindingConflictError })
                }, '撤回确认')}>
                撤回确认
              </Button>
            )}
            {order.status === 1 && canEdit && (
              <Button variant={canConfirm ? 'outline' : 'default'} disabled={isPending} onClick={startEdit}>
                编辑
              </Button>
            )}
            {showApproval && (
              <Button disabled={isPending}
                onClick={() => ask('审批通过', '通过后该采购单可创建收货订单。', 'default', () => {
                  setConfirmState(s => ({ ...s, open: false }))
                  approveMutate.mutate(order.id)
                }, '通过')}>
                审批通过
              </Button>
            )}
            {canConfirm && (() => {
              const zeroPriceCount = (order.items ?? []).filter(i => Number(i.unitPrice) <= 0).length
              return (
                <Button
                  disabled={isPending || zeroPriceCount > 0}
                  title={zeroPriceCount > 0 ? `存在 ${zeroPriceCount} 条 0 元单价明细，请先点击「编辑」补填单价后再提交` : undefined}
                  onClick={() => ask(
                    '提交采购单',
                    '提交后采购单将进入待收货/审批阶段，后续由收货订单承接到货。',
                    'default',
                    () => {
                      setConfirmState(s => ({ ...s, open: false }))
                      confirmMutate.mutate(order.id)
                    },
                  )}>
                  {zeroPriceCount > 0 ? '请先补填单价' : '提交'}
                </Button>
              )
            })()}
          </>
        }
      />

      <OrderDetailSections type="purchase" id={order.id}>
      <SectionCard title="基础信息" compact contentClassName="p-3">
        <OrderFacts>
          <OrderFact label="供应商">{order.supplierName}</OrderFact>
          <OrderFact label="仓库">{order.warehouseName}</OrderFact>
          <OrderFact label="预计到货">
            <span className="inline-flex items-center gap-2">
              <span>{formatDisplayDate(order.expectedDate)}</span>
              {canAdjustExpectedDate && (
                <button
                  type="button"
                  className="text-xs text-primary underline underline-offset-2 hover:text-primary/80"
                  onClick={() => {
                    const stored = order.expectedDate ?? ''
                    setNextExpectedDate(/^\d{4}-\d{2}-\d{2}$/.test(stored) ? stored : formatDisplayDate(stored, ''))
                    setExpectedDateReason('')
                    setExpectedDateDialogOpen(true)
                  }}
                >
                  调整
                </button>
              )}
            </span>
          </OrderFact>
          <OrderFact label="报价含税">
            {order.taxIncluded ? `含税（${Math.round((order.taxRate ?? 0) * 100)}%，入库自动转不含税成本）` : '不含税'}
          </OrderFact>
          <OrderFact label="经办人">{order.operatorName}</OrderFact>
          <OrderFact label="创建时间">{formatDisplayDateTime(order.createdAt)}</OrderFact>
          {order.sourcePlanId != null && (
            <OrderFact label="来源计划">
              <button
                type="button"
                className="text-primary underline underline-offset-2"
                onClick={() => {
                  const path = `/procurement/${order.sourcePlanId}`
                  useWorkspaceStore.getState().addTab({ key: path, path, title: `采购计划 #${order.sourcePlanId}` })
                  navigate(path)
                }}
              >
                采购计划 #{order.sourcePlanId}
              </button>
            </OrderFact>
          )}
          {!!order.items?.length && (() => {
            const totalLines = order.items.length
            const doneLines = order.items.filter(i => (i.receivedQty ?? 0) >= i.quantity).length
            const sameUnit = order.items.every(i => i.unit === order.items![0].unit)
            const ordered = order.totalOrderedQty ?? 0
            const received = order.totalReceivedQty ?? 0
            const pct = sameUnit && ordered > 0
              ? progressPercent(received, ordered)
              : progressPercent(doneLines, totalLines)
            const fullyReceived = doneLines >= totalLines
            return (
              <OrderFact label="收货进度">
                <span className={cn('font-medium tabular-nums', fullyReceived && 'text-success-ink')}>
                  {sameUnit ? `${qty(received)} / ${qty(ordered)} ${order.items[0].unit}` : `${doneLines} / ${totalLines} 行已收齐`}
                </span>
                <div className="mt-1.5 h-1.5 w-full max-w-32 rounded-full bg-muted">
                  <div
                    className="h-1.5 rounded-full transition-all"
                    style={{ width: `${pct}%`, background: fullyReceived ? 'hsl(var(--success))' : 'hsl(var(--primary))' }}
                  />
                </div>
              </OrderFact>
            )
          })()}
          {order.payableSummary && (
            <OrderFact label="应付账款">
              <span className="inline-flex flex-wrap items-center gap-2 tabular-nums">
                <span>应付 {money(order.payableSummary.totalAmount)} · 已付 {money(order.payableSummary.paidAmount)} · 余 {money(order.payableSummary.balance)}</span>
                {can(PERMISSIONS.PAYMENT_VIEW) && (
                  <button
                    type="button"
                    className="text-xs text-primary underline underline-offset-2"
                    onClick={() => {
                      const path = `/payments/payable?keyword=${encodeURIComponent(order.orderNo)}`
                      useWorkspaceStore.getState().addTab({ key: '/payments/payable', path, title: '供应商账款' })
                      navigate(path)
                    }}
                  >
                    查看账款
                  </button>
                )}
              </span>
            </OrderFact>
          )}
          {order.remark && (
            <OrderFact label="备注" className="col-span-full"><span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{order.remark}</span></OrderFact>
          )}
          {waitingImpacts.length > 0 && (
            <OrderFact label={`等待本单的销售单（${new Set(waitingImpacts.map(i => i.saleId)).size} 单）`} className="col-span-full">
              <span className="inline-flex flex-wrap items-center gap-2 align-middle">
                {waitingImpacts.map((imp, idx) => {
                  const breached = Boolean(imp.promisedDate && imp.expectedDate && imp.expectedDate > imp.promisedDate)
                  return (
                    <button
                      key={`${imp.saleId}-${imp.itemId}-${idx}`}
                      type="button"
                      onClick={() => {
                        const path = `/sale/${imp.saleId}?focus=fulfillment`
                        useWorkspaceStore.getState().addTab({ key: `/sale/${imp.saleId}`, path, title: imp.orderNo })
                        navigate(path)
                      }}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors hover:border-primary hover:bg-muted/30',
                        breached ? 'border-destructive/40 bg-destructive/5 text-destructive-ink' : 'border-border text-foreground',
                      )}
                    >
                      <span className="font-mono">{imp.orderNo}</span>
                      <span className="text-muted-foreground">等 {imp.quantity}{imp.unit}</span>
                      {imp.promisedDate && <span className={breached ? 'font-semibold text-destructive-ink' : 'text-muted-foreground'}>承诺 {imp.promisedDate}</span>}
                    </button>
                  )
                })}
              </span>
            </OrderFact>
          )}
          {!!order.demandSales?.length && (
            <OrderFact label="需求来源销售单" className="col-span-full">
              <span className="inline-flex flex-wrap items-center gap-2 align-middle">
                {order.demandSales.map(ds => (
                  can(PERMISSIONS.SALE_ORDER_VIEW) ? (
                    <button
                      key={ds.saleOrderId}
                      type="button"
                      onClick={() => {
                        const path = `/sale/${ds.saleOrderId}`
                        useWorkspaceStore.getState().addTab({ key: path, path, title: ds.orderNo })
                        navigate(path)
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary hover:bg-muted/30"
                    >
                      <span className="font-mono">{ds.orderNo}</span>
                      <span className="text-muted-foreground">{ds.customerName} · 需求 {ds.demandQty}</span>
                    </button>
                  ) : (
                    <span
                      key={ds.saleOrderId}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground"
                    >
                      <span className="font-mono">{ds.orderNo}</span>
                      <span className="text-muted-foreground">需求 {ds.demandQty}</span>
                    </span>
                  )
                ))}
              </span>
            </OrderFact>
          )}
          {!!order.purchaseReturns?.length && (
            <OrderFact label="关联采购退货" className="col-span-full">
              <span className="inline-flex flex-wrap items-center gap-2 align-middle">
                {order.purchaseReturns.map(pr => (
                  <button
                    key={pr.id}
                    type="button"
                    onClick={() => {
                      const path = `/returns/purchase/${pr.id}`
                      useWorkspaceStore.getState().addTab({ key: path, path, title: pr.returnNo })
                      navigate(path)
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary hover:bg-muted/30"
                  >
                    {pr.returnNo}
                    <span className="text-muted-foreground tabular-nums">{money(pr.totalAmount)}</span>
                  </button>
                ))}
              </span>
            </OrderFact>
          )}
          {!!order.inboundTasks?.length && (
            <OrderFact label="关联收货入库单" className="col-span-full">
              <span className="inline-flex flex-wrap items-center gap-2 align-middle">
                {order.inboundTasks.map(t => {
                  // 跟收货订单详情页保持一致：不能只看 status（4=已完成）字段，还要看
                  // receiptStatus——打印超时/上架超期等异常也会让它显示"异常中"，
                  // 不然这里显示"已完成"，点进去却是异常，会让人confused
                  const label = t.receiptStatus?.label ?? INBOUND_STATUS_LABEL[t.status as InboundTaskStatus] ?? '未知'
                  const toneClass = t.receiptStatus?.key === 'exception'
                    ? 'text-destructive-ink'
                    : t.receiptStatus?.key === 'audited'
                      ? 'text-success-ink'
                      : 'text-muted-foreground'
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => navigate(`/inbound-tasks/${t.id}`)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary hover:bg-muted/30"
                    >
                      {t.taskNo}
                      <span className={toneClass}>{label}</span>
                    </button>
                  )
                })}
              </span>
            </OrderFact>
          )}
        </OrderFacts>
      </SectionCard>

      <SectionCard title="商品明细" compact noPadding>
        <TableScrollArea data-workspace-scroll tabIndex={0} aria-label="采购商品明细" className="max-h-[min(60vh,36rem)] overflow-auto [&>div]:rounded-none [&>div]:border-0 [&>div]:overflow-visible [&_[data-table-scroll]]:overflow-visible [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10">
        <DataTable columns={[
          { key: 'productName', title: '商品', width: 32, minWidth: 200, render: (_, item) => <PurchaseProductIdentity item={item} /> },
          { key: 'quantity', title: '订购量', width: 13, minWidth: 92, align: 'right', render: (_, item) => <div className="tabular-nums">{qty(item.entryQty ?? (item.entryUnit === item.unit || !item.entryUnit ? item.quantity : null))}
            {!!item.entryUnit && item.entryUnit !== item.unit && <div className="text-xs text-muted-foreground">= {qty(item.quantity)} {item.unit}</div>}
          </div> },
          { key: 'entryUnit', title: '单位', width: 7, minWidth: 56, render: (_, item) => item.entryUnit || item.unit },
          { key: 'receivedQty', title: '已收 / 上架', width: 14, minWidth: 105, align: 'right', render: (_, item) => (
            <span className="tabular-nums text-xs">
              {qty(item.receivedQty ?? 0)} / {qty(item.putawayQty ?? 0)} {item.unit}
            </span>
          ) },
          { key: 'remainingUnreceivedQty', title: '未收', width: 10, minWidth: 76, align: 'right', render: (_, item) => {
            const rem = item.remainingUnreceivedQty ?? Math.max(0, item.quantity - (item.receivedQty ?? 0))
            return <span className={cn('tabular-nums text-xs', rem === 0 ? 'text-success-ink' : 'text-muted-foreground')}>{qty(rem)} {item.unit}</span>
          } },
          { key: 'unitPrice', title: '单价', width: 12, minWidth: 96, align: 'right', render: (v, item) => {
            const restored = restorePurchaseEntryPrice(item)
            return <span className="tabular-nums" title={`基本单位单价 ${unitPrice(Number(v), 8)} / ${item.unit}`}>{restored.verified ? unitPrice(restored.entryUnitPrice) : `${unitPrice(Number(v), 8)}/${item.unit}`}</span>
          } },
          { key: 'amount', title: '金额', width: 12, minWidth: 92, align: 'right', render: v => <span className="font-medium tabular-nums">{money(Number(v))}</span> },
        ] satisfies TableColumn<PurchaseOrderItem>[]}
          data={order.items ?? []} rowKey="id" emptyText="暂无商品明细" fluid virtualized columnStorageKey="purchase-detail-items" />
        </TableScrollArea>
        <div aria-label="采购商品明细汇总" className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t border-border px-4 py-3 text-sm">
          <span className="mr-auto tabular-nums"><span className="text-muted-foreground">明细</span> {order.items?.length ?? 0} 行</span>
          <PurchaseQuantitySummary groups={groupPurchaseQuantities(order.items ?? [], 'saved')} />
          <strong className="tabular-nums"><span className="mr-2 font-normal">采购金额合计</span>{money(order.totalAmount)}</strong>
        </div>
      </SectionCard>

      </OrderDetailSections>

      <div className="h-4" />

      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.variant}
        confirmText={
          confirmState.confirmText
            ?? (confirmState.variant === 'destructive' ? '确认取消' : '确认')
        }
        loading={isPending}
        onConfirm={confirmState.onConfirm}
        onCancel={() => setConfirmState(s => ({ ...s, open: false }))}
      />

      {/* 调整预计到货日弹窗（仅已提交采购单） */}
      <Dialog open={expectedDateDialogOpen} onOpenChange={(v) => { if (!v && !updateExpectedDateMutate.isPending) setExpectedDateDialogOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-md">
          <DialogHeader><DialogTitle>调整预计到货日 · {order.orderNo}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-3">
            <div className="space-y-1.5">
              <Label>新预计到货日</Label>
              <DatePicker value={nextExpectedDate} onChange={setNextExpectedDate} placeholder="留空表示清除预计到货日" />
            </div>
            <div className="space-y-1.5">
              <Label>改期原因（选填，将记入履约日志）</Label>
              <Input maxLength={200} value={expectedDateReason} onChange={e => setExpectedDateReason(e.target.value)} placeholder="如：供应商排产延期" />
            </div>
            {waitingImpacts.length > 0 && (
              <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5 text-xs">
                <p className="font-medium">受影响的在途绑定销售单（{waitingImpacts.length} 条）：</p>
                <ul className="space-y-1">
                  {waitingImpacts.map((imp, idx) => {
                    const willBreach = Boolean(imp.promisedDate && nextExpectedDate && nextExpectedDate > imp.promisedDate)
                    return (
                      <li key={idx} className="flex items-center justify-between gap-2">
                        <span className="font-mono">{imp.orderNo} · {imp.productName} ({imp.quantity}{imp.unit})</span>
                        <span className={willBreach ? 'font-semibold text-destructive-ink' : 'text-muted-foreground'}>
                          承诺 {imp.promisedDate || '未设'}{willBreach ? '（改期后将违约）' : ''}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
            <p className="text-xs text-muted-foreground">保存后将同步更新交期承诺表、履约日志及下游销售预计交期。</p>
          </div>
          <DialogFooter className="pt-2">
            <Button variant="outline" disabled={updateExpectedDateMutate.isPending} onClick={() => setExpectedDateDialogOpen(false)}>取消</Button>
            <Button
              disabled={updateExpectedDateMutate.isPending}
              onClick={() => updateExpectedDateMutate.mutate(
                { id: order.id, expectedDate: nextExpectedDate.trim() || null, reason: expectedDateReason.trim() || undefined },
                {
                  onSuccess: () => {
                    setExpectedDateDialogOpen(false)
                    setFulfillmentTick(t => t + 1)
                    void refetch()
                  },
                },
              )}
            >
              {updateExpectedDateMutate.isPending ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 409 在途销售绑定拦截引导弹窗 */}
      <Dialog open={!!bindingConflict} onOpenChange={(v) => { if (!v) setBindingConflict(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-md">
          <DialogHeader description="以下销售单正在占用本采购单的预计到货量，请先打开销售单释放或改绑在途采购后再继续操作。">
            <DialogTitle>存在在途绑定销售单，暂不可操作</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-2 text-sm">
            {bindingConflict?.bindings.map(b => (
              <div key={b.saleOrderId} className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                <div>
                  <span className="font-mono font-medium">{b.orderNo}</span>
                  <span className="ml-2 text-xs text-muted-foreground">绑定量 {b.boundQty}</span>
                </div>
                {can(PERMISSIONS.SALE_ORDER_VIEW) && (
                  <Button size="sm" variant="outline" onClick={() => {
                    const path = `/sale/${b.saleOrderId}?focus=fulfillment`
                    useWorkspaceStore.getState().addTab({ key: `/sale/${b.saleOrderId}`, path, title: b.orderNo })
                    setBindingConflict(null)
                    navigate(path)
                  }}>去解绑 / 改绑</Button>
                )}
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button onClick={() => setBindingConflict(null)}>知道了</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 审批驳回弹窗（审计 4.7） */}
      <Dialog open={rejectOpen} onOpenChange={(v) => { if (!v && !rejectMutate.isPending) setRejectOpen(false) }}>
        <DialogContent className="fc-form-dialog sm:max-w-md">
          <DialogHeader><DialogTitle>驳回采购单 {order.orderNo}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-2">
            <Label htmlFor={rejectReasonId}>驳回原因 *</Label>
            <Input
              id={rejectReasonId}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              maxLength={300}
              disabled={rejectMutate.isPending}
              placeholder="请填写驳回原因"
            />
          </div>
          <DialogFooter className="pt-2">
            <Button variant="outline" disabled={rejectMutate.isPending} onClick={() => setRejectOpen(false)}>取消</Button>
            <Button
              variant="destructive"
              disabled={rejectMutate.isPending || !rejectReason.trim()}
              onClick={() => rejectMutate.mutate(
                { id: order.id, reason: rejectReason.trim() },
                { onSettled: () => { setRejectOpen(false); setRejectReason('') } },
              )}
            >
              {rejectMutate.isPending ? '驳回中…' : '确认驳回'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </>}
      </div>
    </div>
  )
}
