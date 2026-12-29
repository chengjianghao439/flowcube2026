import { ExistingSaleEditor } from '../commercial/ExistingSaleEditor'
import { getSaleListWorkspacePath } from '@/lib/saleListNavigation'
import { readHandlingSourceId, mayHandle } from '@/lib/disposalHandlingRecovery'
import { useDisposalHandlingSource } from '@/hooks/useDisposalHandlingSource'
import { useDisposalHandlingOperation } from '@/hooks/useDisposalHandlingOperation'
import { HandlingOperationPanel } from '@/pages/disposal/HandlingOperationPanel'
import { createSaleApi } from '@/api/sale'
import { createRequestKey } from '@/lib/requestKey'
import { ReturnSourceButton } from '@/pages/returns/ReturnSourceButton'
import { ReorderSourceButton } from '../ReorderSourceButton'
import { ReorderSourcePanel } from '../ReorderSourcePanel'
import { RepeatCreateRecoveryPanel } from '../RepeatCreateRecoveryPanel'
import { useSaleReorderSource } from '@/hooks/useSaleReorderSource'
import { useRepeatSaleCreate } from '@/hooks/useRepeatSaleCreate'
import { mayCreateReorder, mayReorder, readReorderSource } from '@/lib/saleReorder'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ordinaryReorderDrafts } from '../reorderDraft'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { toast } from '@/lib/toast'
import CommercialSalePage, { NewCommercialSale } from '../commercial/CommercialSalePage'
import { usePermission } from '@/hooks/usePermission'
import { useCommercialSaleRead } from '@/hooks/useCommercialSale'
import { assertKitReadOwner } from '@/hooks/useKits'
import { readSaleHandoff } from './handoff'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { collectOrderIssues } from '@/lib/orderEntry'
import { focusOrderEntryField, handleEntryKeyDown } from '@/lib/orderEntryNavigation'
import SaleCancelDialog from '../components/SaleCancelDialog'
import OrdinarySaleRecoveryNotice from '../components/OrdinarySaleRecoveryNotice'
import SaleCancelRecoveryNotice from '../components/SaleCancelRecoveryNotice'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { SaleOrderItemsSection } from './components/SaleOrderItemsSection'
import { OrderXiaomanGuard } from '@/components/shared/OrderXiaomanGuard'
/**
 * SaleFormPage — 销售单新建 / 查看页面（独立路由）
 *
 * 路由：
 *   /sale/new    → 新建模式（空表单）
 *   /sale/:id    → 查看模式（已有订单详情 + 操作按钮）
 *
 * 路径由 TabPathContext 提供，不依赖 useLocation，
 * 确保 keep-alive 多标签场景下路径隔离正确。
 */

import { useState, useContext, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { PrintPreviewOverlay } from '@/components/print/SaleOrderPrintTemplate'
import { PackingListOverlay } from '@/components/print/PackingListOverlay'
import { Button }  from '@/components/ui/button'
import { UnsavedBadge } from '@/components/shared/EditModeBadge'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { ActionBar }      from '@/components/shared/ActionBar'
import { ConfirmDialog }  from '@/components/shared/ConfirmDialog'
import { EmptyState }     from '@/components/shared/EmptyState'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import DeliveryInfoDialog from '@/pages/sale/components/DeliveryInfoDialog'
import { SaleAdjustmentRequestBanner } from '@/pages/sale/components/SaleAdjustmentRequestBanner'
import ShipSelectDialog from '@/pages/sale/components/ShipSelectDialog'
import StockShortageDialog, { type StockShortageItem } from '@/pages/sale/components/StockShortageDialog'
import SaleReservePanel from '@/pages/sale/components/SaleReservePanel'
import ReleaseAllocationDialog from '@/pages/sale/components/ReleaseAllocationDialog'
import { CustomerFinder, ProductFinder } from '@/components/finder'
import { useCreateSale, useSaleDetail, useShipSale, useCancelSale, useDeleteSale, useUpdateSaleDeliveryInfo, useUpdateSaleUrgent } from '@/hooks/useSale'
import { canStartSaleAdjustment, getSaleWorkflowStatus } from '@/lib/saleWorkflowStatus'
import type { SaleOrder } from '@/types/sale'
import { FulfillmentProgressCard } from './components/FulfillmentProgressCard'
import { SaleOrderHeaderFields } from './components/SaleOrderHeaderFields'
import { SaleOrderItemsTable } from './components/SaleOrderItemsTable'
import { SaleOrderSummaryCard } from './components/SaleOrderSummaryCard'
import { type SaleDetailTab } from './components/SaleOrderDetailTabs'
import { SaleOrderPickingProgress } from './components/SaleOrderWarehouseViews'
import { SaleOrderDetailShell } from './components/SaleOrderDetailShell'
import { serializeSaleItems } from './validate'
import { useSaleOrderForm } from './useSaleOrderForm'
import { useSaleEditEntry } from './useSaleEditEntry'

// ─── 主页面 ───────────────────────────────────────────────────────────────────

export default function SaleFormPage() {
  return <div className="desktop-page-sample sale-form-sample"><SaleFormContent /></div>
}

function SaleFormContent() {
  const tabPath  = useContext(TabPathContext)
  const navigate = useNavigate()
  const pathname = tabPath.split(/[?#]/)[0]
  const isNew    = pathname === '/sale/new' || tabPath === ''
  const reorder = readReorderSource(tabPath)
  const handlingId = readHandlingSourceId(tabPath)
  const rawSaleId = isNew ? null : tabPath.split('?')[0].split('/').pop() ?? null
  const saleId   = rawSaleId && /^\d+$/.test(rawSaleId) ? Number(rawSaleId) : null

  // ── 关闭当前 Tab 并返回 ──
  function closeTab() {
    const { removeTab } = useWorkspaceStore.getState()
    removeTab(buildWorkspaceTabRegistrationFromPath(tabPath || '/sale/new').key)
    navigate(getSaleListWorkspacePath())
  }

  // ─── ① 新建模式 ─────────────────────────────────────────────────────────────

  if (handlingId === 'invalid' || (handlingId !== null && !isNew)) return <p role="alert">处理来源参数无效，请从处理来源列表重新打开；原参数保留</p>
  if ((isNew || pathname === '/sale/new-kit') && reorder === 'invalid') return <p role="alert">来源参数无效，请从原销售单重新打开；未载入任何草稿。</p>
  if (pathname === '/sale/new-kit') return <NewCommercialSale tabPath={tabPath} onDone={closeTab} sourceId={typeof reorder === 'number' ? reorder : undefined} />

  if (isNew && typeof handlingId === 'number') return <HandlingCreateView sourceId={handlingId} tabPath={tabPath} closeTab={closeTab} />
  if (isNew) return <NewCommercialSale tabPath={tabPath} onDone={id => { closeTab(); if (id) navigate(`/sale/${id}`) }} sourceId={typeof reorder === 'number' ? reorder : undefined} sourceModel="ordinary" ordinaryOnlySave />

  // ─── ② 查看模式 ─────────────────────────────────────────────────────────────

  if (!saleId) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground">
        <p className="text-sm">销售单路由无效，请从列表重新打开</p>
      </div>
    )
  }

  return <DetailView saleId={saleId} tabPath={tabPath} closeTab={closeTab} />
}

function SaleModelGate({ saleId, tabPath, closeTab }: { saleId: number; tabPath: string; closeTab: () => void }) {
  const query = useCommercialSaleRead(saleId)
  const [initial, setInitial] = useState<SaleOrder | null>(null)
  const [sourceError, setSourceError] = useState('')
  // Same-owner cache is not an opening baseline; only this mounted read may initialize it once.
  useEffect(() => {
    if (!initial && query.isFetchedAfterMount && query.data && !query.isFetching && !query.isError) {
      try {
        assertKitReadOwner(query.readOwner)
        setInitial(query.data)
      } catch (error) {
        setSourceError(error instanceof Error ? error.message : '原单来源已变化')
      }
    }
  }, [initial, query.data, query.isFetchedAfterMount, query.isFetching, query.isError, query.readOwner])
  if (!initial) {
    if (query.isError || sourceError) return <div role="alert">
      <QueryErrorState
        compact
        title="原单读取失败"
        description="原单读取失败，请保留当前输入后重读。"
        retryLabel="重新读取原单"
        error={query.error || sourceError}
        onRetry={() => { setSourceError(''); void query.refetch() }}
      />
    </div>
    return <p role="status">读取原销售单…</p>
  }
  if (initial.commercialModel === 'kit-v1') return <CommercialSalePage initial={initial} owner={query.readOwner} tabPath={tabPath} onClose={closeTab} />
  return <p role="alert">原来源订单类型已变化，请保留输入并关闭后重新打开核对。</p>
}

// ════════════════════════════════════════════════════════════════════════════
// 新建视图
// ════════════════════════════════════════════════════════════════════════════

interface HandlingCreateProps { source: ReturnType<typeof useDisposalHandlingSource>; write: ReturnType<typeof useDisposalHandlingOperation>; operationUuid: string; requestKey: string }
function HandlingCreateView({ sourceId, tabPath, closeTab }: { sourceId: number; tabPath: string; closeTab: () => void }) {
  const source = useDisposalHandlingSource(sourceId, 1), [operationUuid] = useState(() => crypto.randomUUID()), [requestKey] = useState(() => createRequestKey('handling-sale'))
  const write = useDisposalHandlingOperation(buildWorkspaceTabRegistrationFromPath(tabPath).key, source.active, () => source.isCurrent() && mayHandle(PERMISSIONS.INVENTORY_DISPOSAL_VIEW, PERMISSIONS.SALE_ORDER_CREATE))
  return <CreateView tabPath={tabPath} closeTab={closeTab} handling={{ source, write, operationUuid, requestKey }} />
}
function CreateView({ closeTab, tabPath, reorder, handling }: { closeTab: () => void; tabPath: string; reorder?: { source: ReturnType<typeof useSaleReorderSource>; write: ReturnType<typeof useRepeatSaleCreate> }; handling?: HandlingCreateProps }) {
  const createMutate = useCreateSale()
  const [imported, setImported] = useState(false)
  const frozen = !!reorder && (reorder.write.blocked || !reorder.source.current || !reorder.source.active) || !!handling && (handling.write.blocked || !handling.source.current || !handling.source.active)
  const {
    customerId, customerName,
    warehouseId, setWarehouseId, warehouseName, setWarehouseName,
    remark, setRemark, carrierId, setCarrierId, shippingProduct, setShippingProduct, freightType, setFreightType,
    receiverName, setReceiverName, receiverPhone, setReceiverPhone, receiverAddress, setReceiverAddress,
    discountAmount, setDiscountAmount, isUrgent, setIsUrgent, shipDate, setShipDate, total, discount, discountedTotal,
    quantityRefs, carrierOptions, carrierLoading, carrierError, retryCarriers,
    items, priceLoading, priceErrors,
    finderOpen, setFinderOpen, setFinderItemKey,
    customerFinderOpen, setCustomerFinderOpen,
    setWarehouseError,
    isDirty, addItem, removeItem, updateItem,
    handleCustomerConfirm, handleFinderConfirm, initializeIdentities, initializeHandling,
  } = useSaleOrderForm(tabPath, undefined, reorder?.source.owner ?? handling?.source.owner, reorder ? () => reorder.source.isActiveCurrent() && !reorder.write.blocked && mayCreateReorder() : handling ? () => handling.source.isCurrent() && !handling.write.blocked && mayHandle(PERMISSIONS.INVENTORY_DISPOSAL_VIEW, PERMISSIONS.SALE_ORDER_CREATE) : undefined, !!handling)
  function importSource(include: boolean, skipInvalidItems = false) {
    const data = reorder?.source.data
    if (!data?.customer || data.customerError || frozen || imported) return
    if (!skipInvalidItems && data.items.some(i => i.error)) return
    const drafts = ordinaryReorderDrafts(data, include, skipInvalidItems)
    if (!drafts.length) { toast.warning('无可载入的有效商品'); return }
    if (initializeIdentities(data.customer, drafts)) setImported(true)
    else toast.warning('当前新单已有输入，未覆盖；请保留输入后重新打开独立来源草稿')
  }
  const confirmed = () => { if (reorder?.source.isActiveCurrent()) closeTab() }

  const entryRef = useRef<HTMLDivElement>(null)
  const [validationAttempted, setValidationAttempted] = useState(false)
  const [rejectedQuantity, setRejectedQuantity] = useState<string | null>(null)
  const source = handling?.source.data?.source
  const sourceItem = source ? items[0] : undefined
  const allIssues = collectOrderIssues({ kind: 'sale', partyId: customerId, partyName: customerName, warehouseId, warehouseName, items, receiverPhone, discountAmount, priceLoading, priceErrors })
  const sourceQuantityError = rejectedQuantity || (source && sourceItem && sourceItem.quantity > source.budget.availableQuantity
    ? `数量不能超过可关联的 ${source.budget.availableQuantity} ${source.unit}` : null)
  const sourceQuantityTarget = sourceItem ? `item-${sourceItem._key}-quantity` : undefined
  if (sourceItem && sourceQuantityTarget && sourceQuantityError) {
    const issue = { target: sourceQuantityTarget, itemKey: sourceItem._key, message: sourceQuantityError }
    const originalIndex = allIssues.findIndex(({ target }) => target === sourceQuantityTarget)
    if (originalIndex >= 0) allIssues[originalIndex] = issue
    else allIssues.push(issue)
  }
  const issues = validationAttempted ? allIssues : allIssues.filter(issue => rejectedQuantity && issue.target === sourceQuantityTarget)
  const fieldError = (target: string) => issues.find(issue => issue.target === target)?.message

  async function handleSubmit() {
    if ((reorder || handling) && (frozen || !imported)) return
    setValidationAttempted(true)
    const firstIssue = allIssues.find(({ target }) => ['party', 'warehouse', 'phone'].includes(target))
      ?? allIssues.find(({ target }) => target === sourceQuantityTarget)
      ?? allIssues[0]
    if (firstIssue) {
      focusOrderEntryField(entryRef.current, firstIssue.target)
      return
    }
    const filledItems = items.filter(item => item.productId > 0)
    try {
      const payload = {
        customerId: +customerId, customerName,
        warehouseId: +warehouseId, warehouseName,
        remark: remark || undefined,
        discountAmount: Number(discountAmount) || 0,
        ...(shipDate ? { shipDate } : {}),
        ...(isUrgent ? { isUrgent: true } : {}),
        shippingProduct: shippingProduct || null,
        carrierId: carrierId ? +carrierId : null,
        freightType: freightType ? +freightType : null,
        receiverName: receiverName || undefined,
        receiverPhone: receiverPhone || undefined,
        receiverAddress: receiverAddress || undefined,
        items: serializeSaleItems(filledItems),
        ...(handling?.source.data ? { disposalSource: { sourceId: handling.source.data.source.id, expectedRevision: handling.source.data.source.revision, operationUuid: handling.operationUuid } } : {}),
      }
      if (handling && source) {
        if (!handling.source.isCurrent() || filledItems.length !== 1 || filledItems[0].productId !== source.productId || filledItems[0].unit !== source.unit || filledItems[0].entryUnit !== source.unit || +warehouseId !== source.warehouseId) { toast.warning('请核对来源商品、原仓及可关联基本量'); return }
        const result = await handling.write.submit({ kind: 'sale', draftIdentity: buildWorkspaceTabRegistrationFromPath(tabPath).key, sourceId: source.id, intentUuid: source.intentUuid, operationUuid: handling.operationUuid, requestKey: handling.requestKey, action: 'disposal.handling.sale.create', path: '/sale', body: payload }, (body, key, config) => createSaleApi(body, key, config))
        if (result && handling.write.canApply(result)) { toast.success('销售草稿已关联，仍按原流程执行'); closeTab() }
        return
      }
      if (reorder) { const answer = await reorder.write.submit(payload); if (answer && reorder.write.canApply(answer)) confirmed() }
      else { await createMutate.mutateAsync(payload); closeTab() }
    } catch (_) {}
  }

  return (
    <div ref={entryRef} data-order-entry onKeyDown={handleEntryKeyDown} className="flex flex-col gap-2.5">
      <ActionBar
        title="新建销售单"
        description={handling ? `处理来源：${handling.source.data?.source.productName ?? '核对中'}；仅原商品、原仓、基本单位，客户由员工选择。可关联 ${handling.source.data?.source.budget.availableQuantity ?? '—'}。` : '填写客户、商品与发货信息。'}
        subtitle={<UnsavedBadge show={isDirty} />}
        rightActions={
          <>

            <Button onClick={handleSubmit} disabled={createMutate.isPending || frozen || (!!reorder && !imported) || (!!handling && !imported)} className="gap-1.5">
              {createMutate.isPending
                ? <><Loader2 className="h-4 w-4 motion-safe:animate-spin" />保存中…</>
                : '保存草稿'}
            </Button>
          </>
        }
      />

      {handling && <>{handling.source.error && <p role="alert">{handling.source.error}</p>}<Button disabled={frozen || imported || !handling.source.data} onClick={() => { if (handling.source.data && initializeHandling(handling.source.data.source, handling.source.data.product)) setImported(true); else toast.warning('已有输入，来源未覆盖草稿；请保留并核对') }}>载入来源商品</Button><HandlingOperationPanel write={handling.write} /></>}
      {reorder && <><ReorderSourcePanel data={reorder.source.data} error={reorder.source.error} loading={reorder.source.loading} imported={imported} disabled={frozen} onImport={importSource} onReload={reorder.source.reload} /><RepeatCreateRecoveryPanel write={reorder.write} active={reorder.source.active} onConfirmed={confirmed} /></>}
      <fieldset disabled={frozen} className="contents">

      <SaleOrderHeaderFields
        readOwner={reorder?.source.owner ?? handling?.source.owner}
        warehouseReadOnly={!!handling}
        warehouseName={warehouseName}
        headerReadOnly={frozen}
        interactionGuard={reorder ? { epoch: reorder.source.owner.epoch, isCurrent: () => reorder.source.isActiveCurrent() && !reorder.write.blocked && mayCreateReorder() && mayReorder(PERMISSIONS.CUSTOMER_VIEW) } : handling ? { epoch: handling.source.owner.epoch, isCurrent: () => handling.source.isCurrent() && !handling.write.blocked && mayHandle(PERMISSIONS.INVENTORY_DISPOSAL_VIEW, PERMISSIONS.SALE_ORDER_CREATE) } : undefined}
        customerId={customerId} customerName={customerName} customerError={!!fieldError('party')} setCustomerFinderOpen={setCustomerFinderOpen}
        warehouseId={warehouseId} setWarehouseId={handling ? () => {} : setWarehouseId} setWarehouseName={handling ? () => {} : setWarehouseName}
        warehouseError={!!fieldError('warehouse')} setWarehouseError={setWarehouseError}
        carrierId={carrierId} setCarrierId={setCarrierId} carrierOptions={carrierOptions}
        carrierLoading={carrierLoading} carrierError={carrierError} retryCarriers={retryCarriers}
        shippingProduct={shippingProduct} setShippingProduct={setShippingProduct}
        shippingProductDisabled={frozen}
        freightType={freightType} setFreightType={setFreightType}
        receiverName={receiverName} setReceiverName={setReceiverName}
        receiverPhone={receiverPhone} setReceiverPhone={setReceiverPhone} phoneError={fieldError('phone')}
        receiverAddress={receiverAddress} setReceiverAddress={setReceiverAddress}
        remark={remark} setRemark={setRemark}
        isUrgent={isUrgent} setIsUrgent={setIsUrgent}
        shipDate={shipDate} setShipDate={setShipDate}
      />

      <OrderXiaomanGuard
        orderType="sale"
        enabled={!frozen}
        partyId={customerId}
        warehouseId={warehouseId}
        carrier={carrierOptions.find(c => String(c.id) === String(carrierId))?.name}
        items={items.map(it => ({
          productId: it.productId,
          productName: it.productName,
          kind: 'ordinary',
          unit: it.unit,
          entryUnit: it.entryUnit || it.unit,
          conversionRate: it.conversionRate ?? (it.entryUnit && it.entryUnit !== it.unit ? 0 : 1),
          quantity: it.quantity,
          unitPrice: it.unitPrice,
        }))}
      />

      {/* 商品明细：跟采购单/调拨单/退货单一致，点击"添加商品"弹出选品对话框 */}
      <SaleOrderItemsSection allowAdd={!handling} hasItems={items.length > 0} addError={fieldError('add')} onAdd={addItem}>
          <SaleOrderItemsTable
            lockedIdentity={!!handling}
            customerId={!handling && customerId ? Number(customerId) : 0}
            quantityRead={handling ? { owner: handling.source.owner, isCurrent: () => handling.source.isCurrent() && !handling.write.blocked && mayHandle(PERMISSIONS.PRODUCT_VIEW) } : undefined}
            readEnabled={!handling || (handling.source.current && handling.source.active && !handling.write.blocked)}
            items={items} issues={issues} invalidItemKeys={new Set(issues.flatMap(i => i.itemKey === undefined ? [] : [i.itemKey]))} quantityRefs={quantityRefs} priceLoading={priceLoading} priceErrors={priceErrors}
            onQuantityError={handling ? setRejectedQuantity : undefined}
            setFinderItemKey={setFinderItemKey} setFinderOpen={setFinderOpen}
            updateItem={updateItem} removeItem={removeItem}
          />
      </SaleOrderItemsSection>

      <SaleOrderSummaryCard items={items} total={total} discount={discount} discountedTotal={discountedTotal}
        discountAmount={discountAmount} onDiscountChange={setDiscountAmount} discountError={fieldError('discount')}
        warningText="存在低于进价的销售行，提交后会记录到时间线" />

      {/* 商品选择中心 */}
      {!handling && <ProductFinder
        mode="sale"
        warehouseName={warehouseName}
        open={handling ? false : finderOpen}
        readGuard={reorder ? () => reorder.source.isActiveCurrent() && !reorder.write.blocked && mayCreateReorder() : undefined}
        readOwner={reorder?.source.owner}
        warehouseId={warehouseId ? +warehouseId : null}
        onConfirm={handleFinderConfirm}
        onClose={() => { setFinderOpen(false); setFinderItemKey(null) }}
      />}

      {/* 客户 / 仓库 Finder */}
      <CustomerFinder
        open={handling ? customerFinderOpen : customerFinderOpen && !frozen}
        readOwner={reorder?.source.owner ?? handling?.source.owner}
        readGuard={handling ? { epoch: handling.source.owner.epoch, isCurrent: () => handling.source.isCurrent() && !handling.write.blocked && mayHandle(PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.SALE_ORDER_CREATE, PERMISSIONS.INVENTORY_DISPOSAL_VIEW) } : undefined}
        onClose={() => setCustomerFinderOpen(false)}
        onConfirm={handleCustomerConfirm}
      />

      {/* 底部安全间距 */}
      <div className="h-4" />
      </fieldset>
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════════
// 编辑视图（草稿状态 status=1 可编辑）
// ════════════════════════════════════════════════════════════════════════════

// 查看视图（已有销售单详情 + 状态操作）
// ════════════════════════════════════════════════════════════════════════════

function DetailView({ saleId, closeTab, tabPath }: { saleId: number; tabPath: string; closeTab: () => void }) {
  const navigate = useNavigate()
  const active = useActiveWorkspaceTab()
  const { data: order, isLoading, isFetching, isPaused, isError, error, refetch } = useSaleDetail(saleId, active)
  const { can } = usePermission()
  // Once classified, this resource stays behind the owned read even if legacy bootstrap finishes later.
  const commercialResource = useRef({ saleId, identified: false })
  if (commercialResource.current.saleId !== saleId) commercialResource.current = { saleId, identified: false }
  if (order?.commercialModel === 'kit-v1') commercialResource.current.identified = true
  const needsCommercialRead = commercialResource.current.identified
  const handoff = readSaleHandoff(tabPath, saleId)
  const hasHandoff = handoff !== null && handoff !== 'invalid' && handoff.focus === 'progress'
  const [checkedPath, setCheckedPath] = useState('')
  useEffect(() => {
    setCheckedPath('')
    if (!active || !hasHandoff) return
    let current = true
    void refetch({ cancelRefetch: false }).then(result => { if (current && !result.isError) setCheckedPath(tabPath) })
    return () => { current = false }
  }, [active, hasHandoff, tabPath, refetch])
  const handoffReady = !hasHandoff || (active && checkedPath === tabPath && !isFetching && !isPaused && !isError)
  // 直接访问或刷新 /#/sale/3260 时，标签原本是路由兜底的「销售单 #3260」（数据库主键，
  // 用户认不出是哪张单）；数据到位后换成真实单号，与「从列表点进来」保持一致。
  useWorkspaceTabTitle(needsCommercialRead ? undefined : order?.orderNo)
  const shipMutate     = useShipSale(saleId)
  const deliveryMutate = useUpdateSaleDeliveryInfo(saleId)
  const urgentMutate   = useUpdateSaleUrgent(saleId)
  const deleteMutate   = useDeleteSale()
  const cancelMutate   = useCancelSale(`ordinary-sale-cancel:${saleId}`)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelReason, setCancelReason] = useState('')

  const [printOpen, setPrintOpen] = useState(false)
  const [packingListOpen, setPackingListOpen] = useState(false)
  const [detailTab, setDetailTab] = useState<SaleDetailTab>(() => (handoff && handoff !== 'invalid') ? handoff.focus : 'info')
  useEffect(() => {
    const context = readSaleHandoff(tabPath, saleId)
    if (context === 'invalid') setDetailTab('info')
    else if (context) setDetailTab(context.focus)
  }, [saleId, tabPath])
  function handleDetailTabChange(tab: SaleDetailTab) {
    setDetailTab(tab)
    if (tab !== 'fulfillment' && handoff && handoff !== 'invalid' && handoff.focus === 'fulfillment') {
      navigate(`/sale/${saleId}`, { replace: true })
    }
  }
  const [reservationProtected, setReservationProtected] = useState(false)
  const [adjustMode, setAdjustMode] = useState(false)
  const [editing, setEditing] = useState(false)
  const [shipDialogOpen, setShipDialogOpen] = useState(false)
  const [deliveryDialogOpen, setDeliveryDialogOpen] = useState(false)
  const [releaseDialogOpen, setReleaseDialogOpen] = useState(false)
  const [shortageDialog, setShortageDialog] = useState<{ orderId: number; shortages: StockShortageItem[] } | null>(null)

  const [confirmState, setConfirmState] = useState<{
    open: boolean; title: string; description: string; variant: 'default' | 'destructive'; confirmText: string; onConfirm: () => void
  }>({ open: false, title: '', description: '', variant: 'default', confirmText: '确认', onConfirm: () => {} })

  const otherOperationsPending = deleteMutate.isPending || cancelMutate.isPending || !!cancelMutate.recovery?.blocked
  const isPending = shipMutate.isPending || !!shipMutate.recovery?.blocked || otherOperationsPending
  const mutationBlocked = isPending || reservationProtected
  // 分仓、已部分发货或仓库执行阻断的订单不能进入改单。
  const canAdjust = !!order && canStartSaleAdjustment(order)
  useDirtyGuard(tabPath, shipMutate.isPending || !!shipMutate.recovery?.requiresLeaveProtection || otherOperationsPending || !!cancelReason.trim())
  useSaleEditEntry(tabPath, !needsCommercialRead && !!order && !isFetching && !isPaused && !isError, mode => {
    if (!can(PERMISSIONS.SALE_ORDER_UPDATE) || mutationBlocked || editing || adjustMode) return
    if (mode === 'edit' && order?.status === 1) setEditing(true)
    if (mode === 'adjust' && canAdjust) setAdjustMode(true)
  })

  if (editing) return <ExistingSaleEditor saleId={saleId} tabPath={tabPath} onDone={() => setEditing(false)} />
  if (adjustMode) return <ExistingSaleEditor saleId={saleId} tabPath={tabPath} adjust onDone={() => setAdjustMode(false)} />

  if (needsCommercialRead) return <SaleModelGate key={saleId} saleId={saleId} tabPath={tabPath} closeTab={closeTab} />

  if (isLoading) {
    return (
      <div role="status" className="flex h-40 items-center justify-center text-muted-body">
        <Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />加载中…
      </div>
    )
  }

  if (!order && isError) return (
    <div role="alert">
      <QueryErrorState
        compact
        title="原单读取失败"
        description="原单读取失败，请重新读取后查看任务。"
        retryLabel="重新读取原单"
        error={error}
        onRetry={() => void refetch()}
      />
    </div>
  )

  if (!order) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground">
        <p className="text-sm">销售单不存在或已删除</p>
      </div>
    )
  }

  const reservationPending = !!order.warehouseTaskCancelRequestedAt || !!order.warehouseTaskAdjustmentRequestedAt
    || !!order.tasks?.some(task => task.cancelRequestedAt || task.adjustmentRequestedAt)
  const mayReserve = order.status === 1 || order.status === 6 || (order.status === 3 && !!order.hasUnreservedItems)
  const showReserve = can(PERMISSIONS.SALE_ORDER_RESERVE) && mayReserve
  const showDispatch = can(PERMISSIONS.SALE_ORDER_SHIP) && (order.status === 2 || order.status === 6 || (order.status === 3 && order.hasUndispatchedItems))
  const showDelete = can(PERMISSIONS.SALE_ORDER_DELETE) && order.status === 5
  const showCancel = can(PERMISSIONS.SALE_ORDER_CANCEL) && [1, 2, 3, 6].includes(order.status)
  const canOpenPackingList = order.status === 4 || Boolean(order.tasks?.some(t => t.status === 6 || t.status === 7)) || (order.shippedTotalQty ?? 0) > 0

  const canReleaseInline = can(PERMISSIONS.SALE_ORDER_RELEASE) && (order.status === 2 || order.status === 6) && !reservationPending
  const showReturnAction = order.status === 4 || (order.shippedTotalQty ?? 0) > 0
  const showUrgentAction = can(PERMISSIONS.SALE_ORDER_UPDATE) && [1, 2, 3, 6].includes(order.status)
  // 未发送库房（草稿/占库期）可直接点「编辑/修改订单」修改发货与物流信息；
  // 仅已发送库房（执行期）单独提供「修改发货信息」，锁定时在弹窗查看运单或打印原因。
  const showDeliveryAction = can(PERMISSIONS.SALE_ORDER_UPDATE) && order.status === 3
  const showReleaseAction = can(PERMISSIONS.SALE_ORDER_RELEASE) && (order.status === 2 || order.status === 6)

  return (
    <SaleOrderDetailShell
      order={order}
      detailTab={detailTab}
      onDetailTabChange={handleDetailTabChange}
      onOpenPackingList={canOpenPackingList ? () => setPackingListOpen(true) : undefined}
      fulfillmentContent={
        <SaleReservePanel
          key={order.id}
          orderId={order.id}
          order={order}
          onProtectionChange={setReservationProtected}
          shipDate={order.shipDate}
          canReserve={showReserve && !reservationPending}
          canRelease={canReleaseInline}
          active={active && detailTab === 'fulfillment'}
          extraActions={showDispatch ? (
            <Button size="sm" disabled={mutationBlocked} onClick={() => setShipDialogOpen(true)}>
              {order.status === 3 ? '继续发货' : '发起出库'}
            </Button>
          ) : undefined}
          onShortage={(orderId, shortages) => setShortageDialog({ orderId, shortages })}
        />
      }
      topNotices={
        <>
          {reservationProtected && detailTab !== 'fulfillment' && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-warning-ink">
              占库修改尚未完成，请先核对本单占用。
              <Button variant="outline" size="sm" onClick={() => handleDetailTabChange('fulfillment')}>返回占库</Button>
            </div>
          )}
          {(detailTab !== 'fulfillment' || shipMutate.recovery?.pending?.kind === 'ship' || shipMutate.recovery?.storageBlocked) && (
            <OrdinarySaleRecoveryNotice recovery={shipMutate.recovery} onConfirmed={()=>{setShipDialogOpen(false);setReleaseDialogOpen(false)}} />
          )}
          {handoff === 'invalid' && <p role="alert" className="text-sm text-destructive-ink">交接参数无效，请从原事项重新打开；当前只显示本单信息。</p>}
        </>
      }
      rightActions={
        <>
          {(showDelete || showCancel) && <div className="flex items-center gap-2 border-r border-border pr-2" role="group" aria-label="订单撤销操作">
          {showDelete && (
            <Button variant="outline" className="text-destructive-ink border-destructive/30 hover:bg-destructive/5" disabled={mutationBlocked}
              onClick={() => setConfirmState({
                open: true, title: '确认删除订单', description: '删除后订单将无法恢复。', variant: 'destructive', confirmText: '确认删除',
                onConfirm: () => {
                  setConfirmState(s => ({ ...s, open: false }))
                  deleteMutate.mutate(order.id, { onSuccess: () => closeTab() })
                },
              })}>
              删除订单
            </Button>
          )}
          {showCancel && (
            <Button variant="outline" className="text-destructive-ink border-destructive/30 hover:bg-destructive/5" disabled={mutationBlocked}
              onClick={() => setCancelOpen(true)}>
              取消订单
            </Button>
          )}
          </div>}
          {showReturnAction && (
            <ReturnSourceButton
              kind="sale"
              sourceId={order.id}
              sourceNo={order.orderNo}
              disabled={order.status === 5}
            />
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={isPending}>
                更多
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setPrintOpen(true)}>
                打印订单
              </DropdownMenuItem>
              {canOpenPackingList && (
                <DropdownMenuItem onSelect={() => setPackingListOpen(true)}>
                  发货清单
                </DropdownMenuItem>
              )}
              {showDeliveryAction && (
                <DropdownMenuItem
                  disabled={deliveryMutate.isPending || reservationProtected}
                  onSelect={() => setDeliveryDialogOpen(true)}
                >
                  {order.deliveryInfoLocked ? '修改发货信息（已锁定）' : '修改发货信息'}
                </DropdownMenuItem>
              )}
              {showUrgentAction && (
                <DropdownMenuItem disabled={urgentMutate.isPending || reservationProtected} onSelect={() => urgentMutate.mutate(!order.isUrgent)}>
                  {order.isUrgent ? '取消加急' : '设为加急'}
                </DropdownMenuItem>
              )}
              <ReorderSourceButton sourceId={order.id} model="ordinary" disabled={isFetching || isError || isPaused} asMenuItem />
              {showReleaseAction && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={mutationBlocked} onSelect={() => setReleaseDialogOpen(true)}>
                    取消占库
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {can(PERMISSIONS.SALE_ORDER_UPDATE) && canAdjust && (
            <Button variant="default" disabled={mutationBlocked} onClick={() => setAdjustMode(true)}>
              {order.status === 3 ? '申请改单' : '修改订单'}
            </Button>
          )}
          {can(PERMISSIONS.SALE_ORDER_UPDATE) && order.status === 1 && (
            <Button variant="default" disabled={mutationBlocked} onClick={() => setEditing(true)}>
              {detailTab === 'fulfillment' ? '编辑订单' : '编辑'}
            </Button>
          )}
        </>
      }
      afterActionBar={
        <>
          <SaleAdjustmentRequestBanner
            saleOrderId={order.id}
            enabled={order.status === 3}
            canCancel={can(PERMISSIONS.SALE_ORDER_UPDATE)}
            hasTaskAdjustmentPending={Boolean(order.warehouseTaskAdjustmentRequestedAt)}
          />
          {cancelMutate.recovery?.storageBlocked && <SaleCancelRecoveryNotice recovery={cancelMutate.recovery} onConfirmed={()=>{setCancelOpen(false);setCancelReason('')}} />}
        </>
      }
      progressContent={
        <>
          {!handoffReady || isError ? <div className="space-y-2 text-sm" role={isError ? 'alert' : 'status'}><p>{isError ? '原单读取失败，无法核对最新任务；请重新读取后交接。' : isPaused ? '网络已暂停，等待恢复后重新读取原单任务。' : '正在重新读取原单任务…'}</p>{isError && <Button variant="outline" onClick={() => { setCheckedPath(''); void refetch().then(result => { if (!result.isError) setCheckedPath(tabPath) }) }}>重新读取原单</Button>}</div> : (
            <div className="space-y-4">
              <FulfillmentProgressCard order={order} targetTaskId={handoff && handoff !== 'invalid' ? handoff.taskId : undefined} />
              <SaleOrderPickingProgress order={order} />
            </div>
          )}
          {!order.taskNo && !hasHandoff && <EmptyState variant="no-data" compact title="尚未创建仓库任务" description={`订单状态为 ${getSaleWorkflowStatus(order).label}`} />}
        </>
      }
      dialogs={
        <>
          <ConfirmDialog
            open={confirmState.open}
            title={confirmState.title}
            description={confirmState.description}
            variant={confirmState.variant}
            confirmText={confirmState.confirmText}
            cancelText="返回订单"
            loading={isPending}
            onConfirm={confirmState.onConfirm}
            onCancel={() => setConfirmState(s => ({ ...s, open: false }))}
          />
          <SaleCancelDialog open={cancelOpen || !!cancelMutate.recovery?.pending} title={(order.shippedTotalQty ?? 0)>0 ? '关闭剩余未发' : '取消订单'}
            description={(order.shippedTotalQty ?? 0)>0
              ? '保留已出库事实并关闭剩余未发部分；已拣未发实物须在原任务扫码归还，待归还不代表预占已释放。'
              : '取消订单并按原流程处理预占；已拣实物须由仓库在原任务逐项扫码归还。'}
            reason={cancelReason} onReasonChange={setCancelReason} loading={cancelMutate.isPending || !!cancelMutate.recovery?.busy}
            frozen={!!cancelMutate.recovery?.pending && !cancelMutate.recovery.busy} error={cancelMutate.recovery?.error || cancelMutate.error?.message}
            confirmText="确认取消" onCancel={()=>{setCancelOpen(false);setCancelReason('')}}
            onConfirm={async()=>{
              try {
                await cancelMutate.mutateAsync({id:order.id,changeReason:cancelReason})
                setCancelOpen(false); setCancelReason('')
              } catch { /* 原原因与未知原请求继续保留。 */ }
            }}>
            <SaleCancelRecoveryNotice recovery={cancelMutate.recovery} onConfirmed={()=>{setCancelOpen(false);setCancelReason('')}} />
          </SaleCancelDialog>

          {/* 打印预览全屏遮罩 */}
          {printOpen && (
            <PrintPreviewOverlay order={order} onClose={() => setPrintOpen(false)} />
          )}

          {/* 发货清单（装箱单）预览遮罩 */}
          {packingListOpen && (
            <PackingListOverlay
              saleOrderId={order.id}
              orderNo={order.orderNo}
              onClose={() => setPackingListOpen(false)}
            />
          )}

          <DeliveryInfoDialog
            open={deliveryDialogOpen}
            order={order}
            loading={deliveryMutate.isPending}
            onClose={() => setDeliveryDialogOpen(false)}
            onConfirm={(payload) => {
              deliveryMutate.mutate(payload, { onSuccess: () => setDeliveryDialogOpen(false) })
            }}
          />

          {/* 发货选择弹窗（分批发货：可选本次发哪些行） */}
          <ShipSelectDialog
            open={shipDialogOpen}
            onClose={() => setShipDialogOpen(false)}
            order={order}
            loading={shipMutate.isPending}
            recovery={shipMutate.recovery}
            onConfirm={(items) => {
              shipMutate.mutate({ id: order.id, items }, { onSuccess: () => setShipDialogOpen(false) })
            }}
          />

          <ReleaseAllocationDialog
            open={releaseDialogOpen}
            orderId={order.id}
            orderNo={order.orderNo}
            customerName={order.customerName}
            items={order.items ?? []}
            onClose={() => setReleaseDialogOpen(false)}
          />
          <StockShortageDialog
            open={!!shortageDialog}
            onClose={() => setShortageDialog(null)}
            shortages={shortageDialog?.shortages ?? []}
          />
        </>
      }
    />
  )
}
