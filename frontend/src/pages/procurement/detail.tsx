import { TableTextPreview } from '@/components/shared/TableTextPreview'
import { TableScrollArea } from '@/components/shared/TableScrollArea'
import { ReportTable } from '@/components/shared/ReportTable'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useProcurementIntentRecovery, type PlanConverted } from '@/hooks/useProcurementIntentRecovery'
import ProcurementIntentRecoveryNotice from '@/components/shared/ProcurementIntentRecoveryNotice'
import { qty as num } from '@/lib/format'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qtyStep } from '@/lib/qtyStep'
import { ProcurementArrivalStatus } from '@/components/shared/ProcurementSupplyExplanation'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { useWorkspaceTabTitle } from '@/hooks/useWorkspaceTabTitle'
import { useWorkspaceStore } from '@/store/workspaceStore'
import ProcurementSupplyDetails from '@/components/shared/ProcurementSupplyDetails'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ProductIdentityCells } from '@/components/shared/ProductIdentityCells'
import { useState, useContext, useId, useMemo } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useIsMutating, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { ActionBar } from '@/components/shared/ActionBar'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { toast } from '@/lib/toast'
import { confirmAction } from '@/lib/confirm'
import { useSuppliersActive } from '@/hooks/useSuppliers'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { getPlanApi, updatePlanItemApi, cancelPlanApi } from '@/api/procurement'
import type { ProcurementPlanItem } from '@/types/procurement'
import type { StatusTone } from '@/lib/statusTone'

const PLAN_TONE: Record<number, StatusTone> = { 1: 'draft', 2: 'active', 3: 'success', 4: 'danger' }
const ITEM_TONE: Record<number, StatusTone> = { 1: 'draft', 2: 'success', 3: 'warning' }

function isAbnormalPlanItem(it: ProcurementPlanItem): boolean {
  if (it.status === 1 && !it.supplierId) return true
  if (!it.currentSupply) return true
  const s = it.currentSupply
  if ((s.lateSupplyQty ?? 0) > 0 || (s.arrivalUnconfirmedQty ?? 0) > 0) return true
  if (s.inTransit > 0 && (s.arrivalUnconfirmedQty == null || s.lateSupplyQty == null)) return true
  if (it.status === 1 && it.adjustedQty !== s.suggestedQty) return true
  return false
}

function PlanCreationFigures({ item }: { item: ProcurementPlanItem }) {
  const figures: [string, number | undefined][] = [
    ['日均', item.adu],
    ['预测需求', item.forecastDemand],
    ['未发销售', item.supplySnapshot?.confirmedDemand],
    ['安全库存', item.safetyStock],
    ['可用', item.available],
    ['在途', item.inTransit],
    ['生成时建议量', item.suggestedQty],
  ]
  return <section className="space-y-2 border-t pt-3">
    <h3 className="text-sm font-medium">生成计划时的数量{item.unit && `（${item.unit}）`}</h3>
    <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
      {figures.map(([label, value]) => <div key={label}>
        <dt className="text-xs text-muted-foreground">{label}</dt>
        <dd className="text-sm tabular-nums">{num(value)}</dd>
      </div>)}
    </dl>
  </section>
}

export default function ProcurementPlanDetailPage() {
  // keep-alive catch-all：路径取自 TabPathContext（useParams 取不到 id）
  const tabPath = useContext(TabPathContext)
  const params = useParams<{ id?: string }>()
  const planId = Number((tabPath || params.id || '').split('/').filter(Boolean).pop() ?? '')
  const navigate = useNavigate()
  const qc = useQueryClient()
  const active=useActiveWorkspaceTab(),conversion=useProcurementIntentRecovery('plan-convert',planId,active)
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PROCUREMENT_PLAN_MANAGE)
  const canConvert = can(PERMISSIONS.PURCHASE_ORDER_CREATE)
  const { data: suppliers } = useSuppliersActive()
  const supplierFieldId = useId()

  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [onlyAbnormal, setOnlyAbnormal] = useState(false)
  const { data: plan, isLoading, isError, error, refetch, isFetching, dataUpdatedAt } = useQuery({ queryKey: ['procurement-plan', planId], queryFn: () => getPlanApi(planId), enabled: planId > 0 })
  useWorkspaceTabTitle(plan?.code)

  const invalidate = () => qc.invalidateQueries({ queryKey: ['procurement-plan', planId] })
  const [qtyResetCounter, setQtyResetCounter] = useState(0)
  const updateItemKey = ['procurement-plan-item', planId]
  const savingItems = useIsMutating({ mutationKey: updateItemKey }) > 0
  const updateItem = useMutation({
    mutationKey: updateItemKey,
    mutationFn: ({ itemId, patch }: { itemId: number; patch: { adjustedQty?: number; supplierId?: number | null; ignore?: boolean } }) => updatePlanItemApi(planId, itemId, patch, { skipGlobalError: true }),
    onSuccess: () => invalidate(),
    onError: (e: unknown) => {
      setQtyResetCounter(c => c + 1)
      toast.error((e as { message?: string })?.message || '保存失败')
    },
  })
  const convert = useMutation({
    mutationFn: async(ids:number[])=>{const answer=await conversion.submit({itemIds:ids});if(!answer)throw Error('原转单结果待确认');return answer.data as PlanConverted},
    onSuccess: (r) => { toast.success(`已生成 ${r!.createdOrders.length} 张采购单草稿`); setSelected(new Set()); invalidate(); qc.invalidateQueries({ queryKey: ['procurement-plans'] }) },
    onError: (e: unknown) => toast.error((e as { message?: string })?.message || '生成采购草稿失败'),
  })
  const cancelPlan = useMutation({
    mutationFn: () => cancelPlanApi(planId, { skipGlobalError: true }),
    onSuccess: () => { toast.success('计划已作废'); invalidate(); qc.invalidateQueries({ queryKey: ['procurement-plans'] }) },
    onError: (e: unknown) => toast.error((e as { message?: string })?.message || '作废失败'),
  })

  const items = useMemo(() => plan?.items ?? [], [plan])
  const abnormalCount = useMemo(() => items.filter(isAbnormalPlanItem).length, [items])
  const visibleItems = useMemo(() => (onlyAbnormal ? items.filter(isAbnormalPlanItem) : items), [items, onlyAbnormal])
  const allowDecimalOf = useProductQtyPolicies(items.map(item => item.productId))
  const pendingItems = useMemo(() => items.filter(item => item.status === 1), [items])
  const selectedItems = pendingItems.filter(item => selected.has(item.id))
  const missingSupplierCount = selectedItems.filter(item => !item.supplierId).length
  const allSelected = pendingItems.length > 0 && selectedItems.length === pendingItems.length
  const conversionDisabled = !selectedItems.length || missingSupplierCount > 0 || savingItems || convert.isPending || conversion.blocked
  const isOpenPlan = Boolean(plan && (plan.status === 1 || plan.status === 2))
  const editable = canManage && isOpenPlan
  const canConvertPlan = canConvert && isOpenPlan
  const showSelection = Boolean(canConvertPlan && pendingItems.length > 0)

  const toggle = (id: number) => {if(conversion.blocked)return;setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })}
  const toggleAll = () => {
    if (conversion.blocked) return
    setSelected(prev => pendingItems.every(item => prev.has(item.id)) ? new Set() : new Set(pendingItems.map(item => item.id)))
  }

  if (isLoading) return <div role="status" className="p-8 text-center text-muted-foreground">加载中…</div>
  if (isError && !plan) return <QueryErrorState error={error} onRetry={() => void refetch()} title="采购计划加载失败" />
  if (!plan) return <EmptyState variant="no-data" title="采购计划不存在" description="" />

  return (
    <div className="desktop-document-detail flex flex-col gap-3">
      <ActionBar
        title={`采购计划 ${plan.code}`}
        description={`预测窗口 ${plan.forecastWindow ?? ''} 天 · 覆盖周期 ${plan.horizonDays ?? ''} 天 · 默认提前期 ${plan.defaultLeadTime ?? ''} 天 · 共 ${plan.itemCount ?? ''} 行。需求与覆盖读取于 ${dataUpdatedAt ? formatDisplayDateTime(new Date(dataUpdatedAt).toISOString()) : '—'}；转换时仍会重新核对。`}
        subtitle={<SoftStatusLabel label={plan.statusName} tone={PLAN_TONE[plan.status] ?? 'draft'} />}
        rightActions={<>
          {editable && (
            <div role="group" aria-label="采购计划作废操作" className="flex items-center gap-2 border-r border-border pr-2">
              <Button variant="outline" loading={cancelPlan.isPending} className="text-destructive-ink border-destructive/30 hover:bg-destructive/5"
                disabled={cancelPlan.isPending || conversion.blocked}
                onClick={() => confirmAction({ title: '作废该采购计划？', description: '已转出的采购单不受影响，仅把计划头置为作废。', variant: 'destructive', onConfirm: () => cancelPlan.mutate() })}>
                {cancelPlan.isPending ? '作废中…' : '作废'}
              </Button>
            </div>
          )}
          <Button variant="outline" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? '刷新中…' : '刷新需求'}</Button>
          {canConvertPlan && (
            <Button disabled={conversionDisabled} onClick={() => {
              if (!conversionDisabled) convert.mutate(selectedItems.map(item => item.id))
            }}>
              {convert.isPending ? '正在生成采购草稿…' : `生成采购草稿（${selectedItems.length} 行）`}
            </Button>
          )}
        </>}
      />

      <ProcurementIntentRecoveryNotice recovery={conversion} onConfirmed={answer=>{if(!answer.queryOnly)setSelected(new Set());void invalidate();void qc.invalidateQueries({queryKey:['procurement-plans']});toast.success('原计划转采购已确认')}} />
      {isError && <QueryErrorState error={error} onRetry={() => void refetch()} title="刷新失败，当前显示上次读取的数据" compact />}
      <OrderDetailSections type="plan" id={plan.id}>
      {items.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={onlyAbnormal ? 'secondary' : 'outline'}
              className="h-8 text-xs"
              aria-pressed={onlyAbnormal}
              onClick={() => setOnlyAbnormal(prev => !prev)}
            >
              仅看异常行（{abnormalCount}）
            </Button>
            {onlyAbnormal && (
              <span className="text-xs text-muted-foreground">
                筛选范围：缺供应商、需求不可用、到货延迟/待确认或数量与建议量不一致的行
              </span>
            )}
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">
            显示 {visibleItems.length} / {items.length} 行
          </span>
        </div>
      )}
      <TableScrollArea className="overflow-x-auto rounded-lg border border-border"
        aria-label="采购计划明细，可横向滚动" tabIndex={0} data-table-scroll>
        <ReportTable>
          <thead className="text-muted-foreground [&_th]:whitespace-nowrap">
            <tr>
              {showSelection && <th className="w-12 px-2 py-2 text-center font-medium">
                <input type="checkbox" aria-label="选择全部待处理计划明细" disabled={conversion.blocked} checked={allSelected} onChange={toggleAll} className="h-5 w-5 align-middle accent-primary" />
              </th>}
              <th className="w-44 px-3 py-2 text-left font-medium">商品</th>
              <th className="w-24 px-3 py-2 text-left font-medium">仓库</th>
              <th className="w-36 px-3 py-2 text-right font-medium">最新净需求 / 建议量</th>
              <th className="w-28 px-3 py-2 text-right font-medium">采购量</th>
              <th className="w-28 px-3 py-2 text-left font-medium">状态 / 关联采购单</th>
              <th className="w-[148px] px-3 py-2 text-left font-medium">供应商</th>
              <th className="w-[136px] px-3 py-2 text-left font-medium">建议到货</th>
              <th className="w-36 px-3 py-2 text-left font-medium">交期核对</th>
              <th className="px-3 py-2 text-center font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.length === 0 && (
              <tr>
                <td colSpan={showSelection ? 10 : 9} className="px-3 py-8 text-center text-sm text-muted-foreground">
                  {onlyAbnormal ? '当前没有异常行' : '暂无计划明细'}
                </td>
              </tr>
            )}
            {visibleItems.map((it: ProcurementPlanItem) => {
              const pending = it.status === 1
              const supplierValueId = `${supplierFieldId}-${it.id}`
              const supplierErrorId = `${supplierValueId}-error`
              const supplierMissing = showSelection && pending && selected.has(it.id) && !it.supplierId
              const activeSupplier = suppliers?.find(supplier => supplier.id === it.supplierId)
              const supplierSnapshot = it.supplierName || `供应商 #${it.supplierId}`
              const supplierLabel = !it.supplierId ? '待选供应商' : activeSupplier?.name ?? `${supplierSnapshot}${suppliers ? '（已停用）' : ''}`
              const separateSupplierName = supplierLabel.length > 8
              const ignored = it.status === 3
              const dimText = ignored ? 'text-muted-foreground' : ''
              return (
                <tr key={it.id} className={`border-t border-border ${ignored ? 'bg-muted/20' : ''}`}>
                  {showSelection && <td className="px-3 py-2 text-center">
                    {pending && <input type="checkbox" aria-label={`选择 ${it.productName} ${it.warehouseName}`} disabled={conversion.blocked} checked={selected.has(it.id)} onChange={() => toggle(it.id)} className="h-5 w-5 align-middle accent-primary" />}
                  </td>}
                  <ProductIdentityCells product={it} compact />
                  <td className={`px-3 py-2 ${dimText}`}>
                    <TableTextPreview title="仓库" value={it.warehouseName}>{it.warehouseName}</TableTextPreview>
                  </td>
                  <td className={`px-3 py-2 text-right tabular-nums ${dimText}`}>{it.currentSupply ? `${num(it.currentSupply.netRequirement)} / ${num(it.currentSupply.suggestedQty)}` : '当前需求暂不可用'}</td>
                  <td className={`px-3 py-2 text-right ${dimText}`}>
                    {editable && pending
                      ? <div className="flex items-center justify-end gap-1">
                          <Input disabled={conversion.blocked} quantity aria-label={`${it.productName} ${it.warehouseName}采购量`}
                            type="number" step={qtyStep(allowDecimalOf(it.productId))} defaultValue={it.adjustedQty} key={`${it.id}-${it.adjustedQty}-${qtyResetCounter}`}
                            className="ml-auto h-9 w-full min-w-0 max-w-24 text-right tabular-nums"
                            onBlur={event => {
                              if (conversion.blocked) return
                              const value = Number(event.target.value)
                              if (Number.isFinite(value) && value >= 0 && value !== it.adjustedQty) {
                                updateItem.mutate({ itemId: it.id, patch: { adjustedQty: value } })
                              }
                            }}
                          />
                          <span className="text-xs text-muted-foreground">{it.unit}</span>
                        </div>
                      : <span className="whitespace-nowrap tabular-nums">{num(it.adjustedQty)} {it.unit}</span>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="space-y-1">
                      <SoftStatusLabel label={it.statusName} tone={ITEM_TONE[it.status] ?? 'draft'} />
                      {it.purchaseOrderId && (
                        can(PERMISSIONS.PURCHASE_ORDER_VIEW) ? (
                          <button type="button" className="block max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-mono text-xs text-primary underline focus-visible:outline focus-visible:outline-ring"
                            onClick={() => {
                              const path = `/purchase/${it.purchaseOrderId}`
                              useWorkspaceStore.getState().addTab({ key: path, path, title: it.purchaseOrderNo || `采购单 #${it.purchaseOrderId}` })
                              navigate(path)
                            }}>{it.purchaseOrderNo || `采购单 #${it.purchaseOrderId}`}</button>
                        ) : (
                          <span className="block font-mono text-xs text-muted-foreground">{it.purchaseOrderNo || `采购单 #${it.purchaseOrderId}`}</span>
                        )
                      )}
                      {!!it.demandSales?.length && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {it.demandSales.slice(0, 3).map(ds => (
                            can(PERMISSIONS.SALE_ORDER_VIEW) ? (
                              <button key={ds.saleOrderId} type="button" className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-primary hover:underline"
                                onClick={() => {
                                  const path = `/sale/${ds.saleOrderId}`
                                  useWorkspaceStore.getState().addTab({ key: path, path, title: ds.orderNo })
                                  navigate(path)
                                }}>{ds.orderNo}</button>
                            ) : (
                              <span key={ds.saleOrderId} className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{ds.orderNo}</span>
                            )
                          ))}
                        </div>
                      )}
                    </div>
                  </td>
                  <td className={`px-3 py-2 ${dimText}`}>
                    {editable && pending
                      ? <div className="w-full min-w-0 space-y-1">
                          {separateSupplierName && (
                            <TableTextPreview title="供应商" value={supplierLabel}>{supplierLabel}</TableTextPreview>
                          )}
                          <Select disabled={conversion.blocked} value={String(it.supplierId || 0)} onValueChange={v => {
                            if (!conversion.blocked) updateItem.mutate({ itemId: it.id, patch: { supplierId: v === '0' ? null : Number(v) } })
                          }}>
                            <SelectTrigger
                              aria-label={`${it.productName} ${it.warehouseName}供应商`}
                              aria-describedby={supplierMissing ? `${supplierValueId} ${supplierErrorId}` : supplierValueId}
                              aria-invalid={supplierMissing || undefined}
                              title={supplierLabel}
                              className="h-auto min-h-9 px-1 text-xs [&>svg]:size-3.5 [&>span]:text-balance [&>span]:text-left [&>span]:leading-4"
                            >
                              <SelectValue id={supplierValueId}>
                                {separateSupplierName ? <><span className="sr-only">{supplierLabel}</span>更换供应商</> : supplierLabel}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent className="min-w-72" align="start">
                              <SelectItem value="0">待选供应商</SelectItem>
                              {it.supplierId && !activeSupplier ? <SelectItem value={String(it.supplierId)}>{supplierLabel}</SelectItem> : null}
                              {suppliers?.map(s => <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>)}
                            </SelectContent>
                          </Select>
                          {supplierMissing && <p id={supplierErrorId} className="text-xs text-destructive-ink">请先选择供应商</p>}
                        </div>
                      : (it.supplierName
                        ? <TableTextPreview title="供应商" value={it.supplierName}>{it.supplierName}</TableTextPreview>
                        : <span className="text-muted-foreground">—</span>)}
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{it.expectedArrival ? String(it.expectedArrival).slice(0, 10) : '—'}</td>
                  <td className="w-36 px-3 py-2">{it.currentSupply ? <ProcurementArrivalStatus supply={it.currentSupply} /> : <span className="text-xs text-muted-foreground">当前需求暂不可用</span>}</td>
                  <td className="px-3 py-2 text-center">
                    <ProcurementSupplyDetails supply={it.currentSupply} snapshot={it.supplySnapshot}
                      fallbackTitle={`${it.productName} · ${it.warehouseName}`} supplierId={it.supplierId}>
                      <PlanCreationFigures item={it} />
                    </ProcurementSupplyDetails>
                    {editable && pending && (
                      <button type="button" className="rounded-sm text-xs text-muted-foreground hover:text-destructive-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1" disabled={conversion.blocked} onClick={() => {if(!conversion.blocked)updateItem.mutate({ itemId: it.id, patch: { ignore: true } })}}>忽略</button>
                    )}
                    {editable && it.status === 3 && (
                      <button type="button" className="rounded-sm text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1" disabled={conversion.blocked} onClick={() => {if(!conversion.blocked)updateItem.mutate({ itemId: it.id, patch: { ignore: false } })}}>恢复</button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </ReportTable>
      </TableScrollArea>

      {canConvertPlan && (
        <div className="text-xs text-muted-foreground">
          <p>按供应商与仓库分组生成采购单草稿。转换时重新核对最新供给和包装规则；数量过期时先调整或忽略，切换供应商时按其包装规则重新调整数量。</p>
          <div role="status">
            {savingItems ? '正在保存明细…' : missingSupplierCount > 0 && <p className="mt-1 text-destructive-ink">已选明细中有 {missingSupplierCount} 行缺少供应商。请选择供应商或取消勾选该行。</p>}
          </div>
        </div>
      )}
      </OrderDetailSections>
    </div>
  )
}
