import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { getWorkspaceListPath } from '@/lib/workspaceListNavigation'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ProductIdentityCells } from '@/components/shared/ProductIdentityCells'
import { productIdentityColumns } from '@/components/shared/productIdentityColumns'
/**
 * TransferFormPage — 调拨单新建 / 编辑 / 查看页面（独立路由）
 *
 * 路由：
 *   /transfer/new  → 新建模式（空表单）
 *   /transfer/:id  → 查看模式（详情 + 操作按钮），草稿可切换到编辑
 *
 * 结构参照采购单 pages/purchase/form/index.tsx：FormView + DetailView。
 */

import { useContext, useId, useRef, useState, useMemo } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Plus, Save, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EditModeBadge, UnsavedBadge } from '@/components/shared/EditModeBadge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { toast } from '@/lib/toast'
import { createRequestKey } from '@/lib/requestKey'
import { useWorkspaceStore } from '@/store/workspaceStore'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { ActionBar } from '@/components/shared/ActionBar'
import { StatusBadge } from '@/components/shared/StatusBadge'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { SectionCard } from '@/components/shared/SectionCard'
import { OrderFact, OrderFacts } from '@/components/shared/OrderFacts'
import { ProductFinder } from '@/components/finder'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { cn } from '@/lib/utils'
import DataTable from '@/components/shared/DataTable'
import type { TableColumn } from '@/types'
import {
  getTransferDetailApi,
  createTransferApi,
  updateTransferApi,
  confirmTransferApi,
  cancelTransferApi,
} from '@/api/transfer'
import type { TransferOrder, TransferItem } from '@/api/transfer'
import type { ProductFinderResult } from '@/types/products'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { quantityInputError, qtyStep } from '@/lib/qtyStep'

interface DraftItem extends Omit<TransferItem, 'id'> {
  _key: number
}

export default function TransferFormPage() {
  const tabPath = useContext(TabPathContext)
  const navigate = useNavigate()
  const isNew = tabPath.split('?')[0] === '/transfer/new' || tabPath === ''
  const transferId = isNew ? null : Number(tabPath.split('?')[0].split('/').pop())

  function closeTab(targetPath = '/transfer') {
    const { removeTab } = useWorkspaceStore.getState()
    removeTab(tabPath || '/transfer/new')
    navigate(getWorkspaceListPath(targetPath))
  }

  if (isNew) return <FormView closeTab={closeTab} tabPath={tabPath} />
  return <DetailView transferId={transferId!} closeTab={closeTab} tabPath={tabPath} />
}

function FormView({ closeTab, tabPath, editOrder, onSaved }: {
  closeTab: (targetPath?: string) => void
  tabPath: string
  editOrder?: TransferOrder
  onSaved?: () => void
}) {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canEdit = can(PERMISSIONS.TRANSFER_ORDER_CREATE)
  const isEdit = !!editOrder
  const [procurementDraft] = useState<Partial<TransferOrder> | undefined>(() => {
    if (editOrder) return undefined
    const key = new URLSearchParams(tabPath.split('?')[1] || '').get('procurement')
    if (!key?.startsWith('procurement-transfer-')) return undefined
    try {
      const value = JSON.parse(sessionStorage.getItem(key) || 'null') as Partial<TransferOrder> | null
      return value && Number(value.fromWarehouseId) > 0 && Number(value.toWarehouseId) > 0 && Array.isArray(value.items) ? value : undefined
    } catch { return undefined }
  })
  const location = useLocation()
  const active = useActiveWorkspaceTab()
  const [appliedProcurementKey, setAppliedProcurementKey] = useState(new URLSearchParams(tabPath.split('?')[1] || '').get('procurement'))
  const incomingKey = active && !isEdit && location.pathname === '/transfer/new' ? new URLSearchParams(location.search).get('procurement') : null
  const incomingDraft = useMemo(() => {
    if (!incomingKey?.startsWith('procurement-transfer-') || incomingKey === appliedProcurementKey) return null
    try { return JSON.parse(sessionStorage.getItem(incomingKey) || 'null') as Partial<TransferOrder> | null } catch { return null }
  }, [incomingKey, appliedProcurementKey])
  const initialOrder = editOrder || procurementDraft

  const [fromWarehouseId, setFromWarehouseId] = useState(initialOrder ? String(initialOrder.fromWarehouseId) : '')
  const [fromWarehouseName, setFromWarehouseName] = useState(initialOrder?.fromWarehouseName ?? '')
  const [toWarehouseId, setToWarehouseId] = useState(initialOrder ? String(initialOrder.toWarehouseId) : '')
  const [toWarehouseName, setToWarehouseName] = useState(initialOrder?.toWarehouseName ?? '')
  const [remark, setRemark] = useState(initialOrder?.remark ?? '')
  const [items, setItems] = useState<DraftItem[]>(
    (initialOrder?.items ?? []).map((it, idx) => ({
      _key: idx, productId: it.productId, productCode: it.productCode, productName: it.productName,
      unit: it.unit, articleNumber: it.articleNumber ?? null, spec: it.spec ?? null, color: it.color ?? null,
      quantity: it.quantity, remark: it.remark ?? '',
    })),
  )
  const [counter, setCounter] = useState(initialOrder?.items?.length ?? 0)
  // 「只能整数」的商品把调拨数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies(items.map(i => i.productId))
  const [finderOpen, setFinderOpen] = useState(false)
  const [finderItemKey, setFinderItemKey] = useState<number | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [submitLocked, setSubmitLocked] = useState(false)
  const entryRef = useRef<HTMLDivElement>(null)
  const fieldPrefix = useId()
  const [validationAttempted, setValidationAttempted] = useState(false)
  const [rejectedQuantities, setRejectedQuantities] = useState<Record<number, string | undefined>>({})

  const sameWarehouse = !!fromWarehouseId && fromWarehouseId === toWarehouseId
  const fromIssue = !fromWarehouseId || !fromWarehouseName ? '请选择调出仓库' : null
  const toIssue = !toWarehouseId || !toWarehouseName ? '请选择调入仓库' : sameWarehouse ? '与调出仓库不能相同' : null
  const addIssue = !items.length ? '请添加至少一条明细' : null
  const rowIssues = items.map(item => ({
    product: !item.productId ? '请选择商品' : null,
    quantity: rejectedQuantities[item._key] ?? (!(item.quantity > 0) ? '调拨数量必须大于 0' : quantityInputError(String(item.quantity), allowDecimalOf(item.productId) === false)),
  }))
  const fromError = validationAttempted ? fromIssue : null
  const toError = validationAttempted || sameWarehouse ? toIssue : null
  const addError = validationAttempted ? addIssue : null
  const errorId = (field: string) => `${fieldPrefix}-${field}-error`
  // 编辑态：初始值本就非空，"是否非空"不能代表"是否改过"；改成与进入编辑时的快照比较
  const editSnapshotRef = useRef(isEdit ? JSON.stringify({ fromWarehouseId, toWarehouseId, remark, items }) : null)
  const isDirty = isEdit
    ? JSON.stringify({ fromWarehouseId, toWarehouseId, remark, items }) !== editSnapshotRef.current
    : !!(fromWarehouseId || toWarehouseId || remark || items.length)
  useDirtyGuard(tabPath, canEdit && isDirty)

  const createRequestKeyRef = useRef<string>(createRequestKey('transfer.create'))
  const createMutate = useMutation({ mutationFn: (d: Parameters<typeof createTransferApi>[0]) => createTransferApi(d, createRequestKeyRef.current) })
  const updateMutate = useMutation({ mutationFn: (v: { id: number; data: Parameters<typeof updateTransferApi>[1] }) => updateTransferApi(v.id, v.data) })
  const saving = submitLocked || createMutate.isPending || updateMutate.isPending

  const addItem = () => {
    if (saving) return
    setFinderItemKey(null)
    setFinderOpen(true)
  }

  function reportQuantityError(key: number, error: string | null) {
    setRejectedQuantities(previous => previous[key] === (error ?? undefined)
      ? previous
      : { ...previous, [key]: error ?? undefined })
  }

  const removeItem = (k: number) => {
    setItems(p => p.filter(i => i._key !== k))
    reportQuantityError(k, null)
  }
  const updateItem = (k: number, field: string, val: string | number) =>
    setItems(p => p.map(i => (i._key === k ? { ...i, [field]: val } : i)))

  const parsePositive = (value: string) => {
    if (!value.trim()) return 0
    const num = Number(value)
    return Number.isFinite(num) && num > 0 ? num : 0
  }

  function handleFinderConfirm(product: ProductFinderResult) {
    if (!finderOpen || saving || !Number.isSafeInteger(product.id) || product.id <= 0) return
    const k = finderItemKey ?? counter
    const fields = {
      productId: product.id, productCode: product.code, productName: product.name, unit: product.unit,
      articleNumber: product.articleNumber ?? null, spec: product.spec ?? null, color: product.color ?? null,
    }
    if (finderItemKey === null) {
      setCounter(c => c + 1)
      setItems(prev => [...prev, { _key: k, quantity: 1, remark: '', ...fields }])
    } else {
      setItems(prev => prev.map(item => item._key === k ? { ...item, ...fields } : item))
    }
    reportQuantityError(k, null)
  }

  async function handleSubmit() {
    if (!active || !canEdit || saving) return
    setValidationAttempted(true)
    const headerField = fromIssue ? 'from' : toIssue ? 'to' : addIssue ? 'add' : null
    if (headerField) {
      focusOrderEntryField(entryRef.current, headerField)
      return
    }
    const invalidIndex = rowIssues.findIndex(issue => issue.product || issue.quantity)
    if (invalidIndex >= 0) {
      const field = rowIssues[invalidIndex].product ? 'product' : 'quantity'
      focusOrderEntryField(entryRef.current, `item-${items[invalidIndex]._key}-${field}`)
      return
    }

    const payload = {
      fromWarehouseId: +fromWarehouseId,
      fromWarehouseName,
      toWarehouseId: +toWarehouseId,
      toWarehouseName,
      remark: remark || undefined,
      items: items.map(({ _key, ...rest }) => rest),
    }
    try {
      setSubmitLocked(true)
      if (isEdit && editOrder) {
        await updateMutate.mutateAsync({ id: editOrder.id, data: payload })
        qc.invalidateQueries({ queryKey: ['transfer'] })
        toast.success('已保存')
        onSaved?.()
      } else {
        const res = await createMutate.mutateAsync(payload)
        createRequestKeyRef.current = createRequestKey('transfer.create')
        qc.invalidateQueries({ queryKey: ['transfer'] })
        toast.success('调拨单已创建')
        closeTab(res?.id ? `/transfer/${res.id}` : '/transfer')
      }
    } catch (_) {
    } finally {
      setSubmitLocked(false)
    }
  }

  function applyProcurementDraft() {
    if (!incomingDraft || !incomingKey || !Array.isArray(incomingDraft.items)) return
    setFromWarehouseId(String(incomingDraft.fromWarehouseId || ''))
    setFromWarehouseName(incomingDraft.fromWarehouseName || '')
    setToWarehouseId(String(incomingDraft.toWarehouseId || ''))
    setToWarehouseName(incomingDraft.toWarehouseName || '')
    setRemark(incomingDraft.remark || '')
    setItems(incomingDraft.items.map((item, index) => ({ ...item, _key: index })))
    setCounter(incomingDraft.items.length)
    setRejectedQuantities({})
    setValidationAttempted(false)
    setAppliedProcurementKey(incomingKey)
  }

  const totalQuantity = items.reduce((s, i) => s + i.quantity, 0)

  if (!canEdit) return <div role="status" className="rounded-lg border border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground">当前账号没有编辑调拨单的权限</div>
  return (
    <div ref={entryRef} className="desktop-document-form desktop-entry-controls flex flex-col gap-3">
      {incomingDraft && <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/30 px-4 py-3 text-sm"><p>收到采购调拨建议：{incomingDraft.fromWarehouseName} → {incomingDraft.toWarehouseName}。{isDirty ? '当前有未保存内容，带入将替换当前表单。' : '核对后带入表单。'}</p><div className="flex gap-2"><Button size="sm" variant="outline" disabled={saving} onClick={() => setAppliedProcurementKey(incomingKey)}>保留当前表单</Button><Button size="sm" disabled={saving} onClick={applyProcurementDraft}>带入采购建议</Button></div></div>}
      <ActionBar
        title={isEdit ? '编辑调拨单' : '新建调拨单'}
        description="核对调出仓、调入仓与商品明细。"
        subtitle={isEdit || isDirty ? <>{isEdit && <EditModeBadge />}<UnsavedBadge show={isDirty} /></> : undefined}
        rightActions={
          <>
            {isEdit && (
              <Button variant="outline" disabled={saving} onClick={() => {
                if (isDirty) setDiscardOpen(true)
                else onSaved?.()
              }}>
                取消编辑
              </Button>
            )}
            <Button onClick={handleSubmit} disabled={saving} className="gap-1.5">
              {saving ? (
                <><Loader2 className="h-4 w-4 motion-safe:animate-spin" />保存中…</>
              ) : (
                <><Save className="h-4 w-4" />{isEdit ? '保存修改' : '保存草稿'}</>
              )}
            </Button>
          </>
        }
      />

      <SectionCard title="调拨信息" compact>
        <div className="desktop-form-fields desktop-transfer-fields grid grid-cols-1 gap-4 md:grid-cols-[14rem_14rem_minmax(0,1fr)]">
          <div data-entry-field="from" className="min-w-0 space-y-1.5">
            <Label htmlFor={`${fieldPrefix}-from`}>调出仓库 *</Label>
            <WarehouseSelect
              id={`${fieldPrefix}-from`}
              disabled={saving}
              value={fromWarehouseId ? +fromWarehouseId : null}
              onChange={(id, name) => { setFromWarehouseId(id ? String(id) : ''); setFromWarehouseName(name) }}
              placeholder="选择调出仓库"
              aria-invalid={!!fromError}
              aria-describedby={fromError ? errorId('from') : undefined}
              className={cn(fromError && 'border-destructive/60 bg-destructive/5')}
            />
            <OrderFieldError id={errorId('from')}>{fromError}</OrderFieldError>
          </div>

          <div data-entry-field="to" className="min-w-0 space-y-1.5">
            <Label htmlFor={`${fieldPrefix}-to`}>调入仓库 *</Label>
            <WarehouseSelect
              id={`${fieldPrefix}-to`}
              disabled={saving}
              value={toWarehouseId ? +toWarehouseId : null}
              onChange={(id, name) => { setToWarehouseId(id ? String(id) : ''); setToWarehouseName(name) }}
              placeholder="选择调入仓库"
              aria-invalid={!!toError}
              aria-describedby={toError ? errorId('to') : undefined}
              className={cn(toError && 'border-destructive/60 bg-destructive/5')}
            />
            <OrderFieldError id={errorId('to')}>{toError}</OrderFieldError>
          </div>

          <div className="desktop-field-wide min-w-0 space-y-1.5">
            <Label htmlFor={`${fieldPrefix}-remark`}>备注</Label>
            <Input
              id={`${fieldPrefix}-remark`}
              disabled={saving}
              maxLength={200}
              value={remark}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)}
              placeholder="选填"
            />
          </div>
        </div>
      </SectionCard>

      <SectionCard
        title="调拨明细"
        compact
        noPadding
        actions={
          <div data-entry-field="add" className="flex flex-wrap items-center gap-2">
            <OrderFieldError id={errorId('add')}>{addError}</OrderFieldError>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={addItem} className="gap-1.5"
              aria-describedby={addError ? errorId('add') : undefined}>
              <Plus className="h-4 w-4" />添加商品
            </Button>
          </div>
        }
      >
        {items.length === 0 ? (
          <div className="flex min-h-32 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
            <p className="text-sm text-muted-foreground">暂无调拨明细</p>
          </div>
        ) : (
          <>
          <div role="region" tabIndex={0} aria-label="调拨商品明细" className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <ResizableTable columns={[...productIdentityColumns({ compact: true }), { key: 'unit', title: '单位', width: 64, align: 'center' }, { key: 'quantity', title: '调拨数量', width: 96, align: 'right' }, { key: 'actions', title: '操作', width: 80 }]} columnStorageKey="transfer-entry-items" minWidth={760}>
              <tbody>
                {items.map((item, index) => {
                  const productField = `item-${item._key}-product`
                  const quantityField = `item-${item._key}-quantity`
                  const productError = validationAttempted ? rowIssues[index].product : null
                  const quantityError = rejectedQuantities[item._key] ?? (validationAttempted ? rowIssues[index].quantity : null)
                  return <tr key={item._key} className="border-b border-border/40">
                    <ProductIdentityCells compact product={item} nameContent={<><button
                        type="button"
                        disabled={saving}
                        data-entry-field={productField}
                        aria-invalid={!!productError}
                        aria-describedby={productError ? errorId(productField) : undefined}
                        onClick={() => { setFinderItemKey(item._key); setFinderOpen(true) }}
                        className={cn(
                          'block w-full overflow-hidden rounded-md border border-border bg-background px-3 py-2 text-left text-sm transition-colors hover:border-primary hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          productError && 'border-destructive/60 bg-destructive/5',
                        )}
                      >
                        {item.productName
                          ? <span className="break-words font-medium">{item.productName}</span>
                          : <span className="text-muted-foreground">点击选择商品…</span>}
                      </button><OrderFieldError id={errorId(productField)} className="mt-1">{productError}</OrderFieldError></>} />

                    <td className="py-2.5 text-center text-muted-body">{item.unit || '—'}</td>

                    <td data-entry-field={quantityField} className="py-2.5">
                      <Input quantity
                        type="number"
                        disabled={saving}
                        min="0"
                        step={qtyStep(allowDecimalOf(item.productId))}
                        placeholder="数量"
                        value={item.quantity}
                        aria-invalid={!!quantityError}
                        aria-describedby={quantityError ? errorId(quantityField) : undefined}
                        aria-label={`${item.productName}调拨数量`}
                        onQuantityError={error => reportQuantityError(item._key, error)}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateItem(item._key, 'quantity', parsePositive(e.target.value))}
                        className="text-right text-sm tabular-nums"
                      />
                      <OrderFieldError id={errorId(quantityField)} className="mt-1">{quantityError}</OrderFieldError>
                    </td>

                    <td className="py-2.5 text-center">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label="删除该行商品"
                        disabled={saving}
                        className="h-8 w-9 p-0 text-muted-foreground hover:text-destructive-ink"
                        onClick={() => removeItem(item._key)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </Button>
                    </td>
                  </tr>
                })}
              </tbody>
            </ResizableTable>
          </div>

          <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
            <span className="mr-auto tabular-nums">商品种数：{items.length} 种</span>
            <strong className="tabular-nums"><span className="mr-2 font-normal">合计数量</span>{totalQuantity}</strong>
          </div>
          </>
        )}
      </SectionCard>

      <ProductFinder
        warehouseName={fromWarehouseName}
        open={finderOpen}
        warehouseId={fromWarehouseId ? +fromWarehouseId : null}
        onConfirm={handleFinderConfirm}
        onClose={() => { setFinderOpen(false); setFinderItemKey(null) }}
      />
      <ConfirmDialog
        open={discardOpen && active}
        title="放弃未保存的修改？"
        description="当前调拨单尚未保存。放弃后将返回调拨单详情。"
        cancelText="继续编辑"
        confirmText="放弃本次修改"
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => { setDiscardOpen(false); onSaved?.() }}
      />

      <div className="h-4" />
    </div>
  )
}

function DetailView({ transferId, closeTab, tabPath }: { transferId: number; closeTab: (targetPath?: string) => void; tabPath: string }) {
  const { can } = usePermission()
  const permission = useRef(can)
  permission.current = can
  const canEdit = can(PERMISSIONS.TRANSFER_ORDER_CREATE)
  const qc = useQueryClient()
  const { data: order, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['transfer', transferId],
    queryFn: () => getTransferDetailApi(transferId),
    enabled: !!transferId,
  })
  useWorkspaceTabTitle(order?.orderNo)
  const [editing, setEditing] = useState(false)

  const confirmMutate = useMutation({ mutationFn: () => confirmTransferApi(transferId), onSuccess: () => qc.invalidateQueries({ queryKey: ['transfer'] }) })
  const cancelMutate  = useMutation({ mutationFn: () => cancelTransferApi(transferId), onSuccess: () => qc.invalidateQueries({ queryKey: ['transfer'] }) })
  const isPending = confirmMutate.isPending || cancelMutate.isPending

  const [confirmState, setConfirmState] = useState<{
    open: boolean; title: string; description: string; variant: 'default' | 'destructive'; confirmText?: string; onConfirm: () => void
  }>({ open: false, title: '', description: '', variant: 'default', onConfirm: () => {} })

  function ask(title: string, description: string, variant: 'default' | 'destructive', onConfirm: () => void, confirmText?: string) {
    setConfirmState({ open: true, title, description, variant, onConfirm, confirmText })
  }

  if (isLoading) {
    return (
      <div className="flex h-40 items-center justify-center text-muted-body">
        <Loader2 className="mr-2 h-4 w-4 motion-safe:animate-spin" />加载中…
      </div>
    )
  }
  if (isError && !order) {
    return <QueryErrorState title="调拨单加载失败" error={error} onRetry={() => void refetch()} />
  }
  if (!order) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-3 text-muted-foreground">
        <p className="text-sm">调拨单不存在或已删除</p>
      </div>
    )
  }
  if (editing && canEdit && order.status === 1) {
    return <FormView editOrder={order} closeTab={closeTab} tabPath={tabPath} onSaved={() => setEditing(false)} />
  }

  const canConfirm = can(PERMISSIONS.TRANSFER_ORDER_CONFIRM) && order.status === 1
  const canCancel = can(PERMISSIONS.TRANSFER_ORDER_CANCEL) && (order.status === 1 || order.status === 2)
  const showProgress = order.status >= 3 // 在途/已完成：展示 PDA 扫码进度

  return (
    <div className="desktop-document-detail flex flex-col gap-3">
      <ActionBar
        title={order.orderNo}
        description="查看调拨明细与两端执行进度。"
        subtitle={<StatusBadge type="transfer" status={order.status} />}
        rightActions={
          <>
            {canCancel && (
              <div role="group" aria-label="调拨撤销操作" className="flex items-center gap-2 border-r border-border pr-2">
                <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5" disabled={isPending}
                  onClick={() => ask('取消调拨单', '取消后此调拨单将无法恢复，请确认操作。', 'destructive', () => {
                    setConfirmState(s => ({ ...s, open: false })); if (permission.current(PERMISSIONS.TRANSFER_ORDER_CANCEL)) cancelMutate.mutate()
                  })}>
                  取消
                </Button>
              </div>
            )}
            {canEdit && order.status === 1 && (
              <Button variant="outline" disabled={isPending} onClick={() => setEditing(true)}>编辑</Button>
            )}
            {canConfirm && (
              <Button disabled={isPending}
                onClick={() => ask('确认并派发', '派发到 PDA 后由仓库扫码完成调拨。', 'default', () => {
                  setConfirmState(s => ({ ...s, open: false })); if (permission.current(PERMISSIONS.TRANSFER_ORDER_CONFIRM)) confirmMutate.mutate()
                }, '确认派发')}>
                确认派发
              </Button>
            )}
          </>
        }
      />

      <OrderDetailSections type="transfer" id={order.id}>
      <SectionCard title="基础信息" compact contentClassName="p-3">
        <OrderFacts>
          <OrderFact label="调出仓库">{order.fromWarehouseName}</OrderFact>
          <OrderFact label="调入仓库">{order.toWarehouseName}</OrderFact>
          <OrderFact label="经办人">{order.operatorName}</OrderFact>
          <OrderFact label="创建时间">{formatDisplayDateTime(order.createdAt)}</OrderFact>
          {order.remark && <OrderFact label="备注" className="sm:col-span-2">{order.remark}</OrderFact>}
        </OrderFacts>
      </SectionCard>

      <SectionCard title="调拨明细" compact noPadding
        contentClassName="[&>.desktop-table]:!rounded-none [&>.desktop-table]:!border-0 [&>.desktop-table]:!shadow-none">
        <DataTable
          columns={[
            ...productIdentityColumns({ compact: true }),
            { key: 'unit', title: '单位', width: 70, render: v => <span className="text-muted-foreground">{(v as string) || '—'}</span> },
            { key: 'quantity', title: '计划', width: 90, align: 'right', render: v => <span className="tabular-nums">{(v as number) ?? 0}</span> },
            ...(showProgress ? [
              { key: 'deductedQty', title: '已出库', width: 90, align: 'right', render: v => <span className="tabular-nums text-warning-ink">{(v as number) ?? 0}</span> },
              { key: 'receivedQty', title: '已入库', width: 90, align: 'right', render: v => <span className="tabular-nums text-success-ink">{(v as number) ?? 0}</span> },
            ] as TableColumn<TransferItem>[] : []),
          ] satisfies TableColumn<TransferItem>[]}
          data={order.items ?? []}
          rowKey="id"
          scrollLabel="调拨商品明细"
          emptyText="暂无调拨明细"
        />

        <div className="desktop-order-total flex flex-wrap items-center justify-end gap-x-6 gap-y-2 border-t px-4 py-3 text-sm">
          <span className="mr-auto tabular-nums">共 {order.items?.length ?? 0} 种商品</span>
        </div>
      </SectionCard>

      </OrderDetailSections>

      <div className="h-4" />

      <ConfirmDialog
        open={confirmState.open && (confirmState.variant === 'destructive' ? canCancel : canConfirm)}
        title={confirmState.title}
        description={confirmState.description}
        variant={confirmState.variant}
        confirmText={confirmState.confirmText ?? (confirmState.variant === 'destructive' ? '确认取消' : '确认')}
        loading={isPending}
        onConfirm={confirmState.onConfirm}
        onCancel={() => setConfirmState(s => ({ ...s, open: false }))}
      />
    </div>
  )
}
