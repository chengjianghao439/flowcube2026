import { ReportTable } from '@/components/shared/ReportTable'
import { useDisposalHandlingSource } from '@/hooks/useDisposalHandlingSource'
import { useDisposalHandlingOperation } from '@/hooks/useDisposalHandlingOperation'
import { HandlingOperationPanel } from '../HandlingOperationPanel'
import { handlingQty, mayHandle } from '@/lib/disposalHandlingRecovery'
import { createDisposalApi } from '@/api/disposal'
import { money, qty } from '@/lib/format'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
import { useId, useRef, useState } from 'react'
import { OrderFieldError } from '@/components/shared/OrderFieldError'
import { focusOrderEntryField } from '@/lib/orderEntryNavigation'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { useDisposalSuggestions, useDisposalMutation } from '@/hooks/useDisposal'
import { useWarehousesActive } from '@/hooks/useWarehouses'
import type { DisposalSuggestion } from '@/types/disposal'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { captureDisposalOwner, disposalOwnerCurrent } from '@/lib/disposalRecovery'
import { useNavigate } from 'react-router-dom'
import { MAX_WORKSPACE_TABS, useWorkspaceStore } from '@/store/workspaceStore'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { resolveRouteTitle } from '@/router/routeDefinitions'
import { qtyStep } from '@/lib/qtyStep'

interface HandlingScrapProps { source: ReturnType<typeof useDisposalHandlingSource>; write: ReturnType<typeof useDisposalHandlingOperation>; operationUuid: string; requestKey: string; identity: string }
interface Props { open: boolean; onClose: () => void; mode?: 'create' | 'suggestions'; handling?: HandlingScrapProps }

/** 待选行：建议 + 用户调整的数量与处置方式 */
interface PendingRow {
  suggestion: Pick<DisposalSuggestion, 'productId' | 'productCode' | 'productName' | 'articleNumber' | 'spec' | 'color' | 'unit' | 'valuationBasis'>
    & { unitValue: number | null; totalQty: number | null }
  quantity: string
  quantityInputError?: string
  disposeType: 3
  remark?: string
}

export default function CreateDisposalDialog({ open, onClose, mode = 'create', handling }: Props) {
  const [owner] = useState(captureDisposalOwner), active = useSectionActive(), { can } = usePermission(), navigate = useNavigate()
  const readable = open && active && disposalOwnerCurrent(owner) && can(PERMISSIONS.INVENTORY_DISPOSAL_VIEW)
  const canCreate = mode === 'create' && can(PERMISSIONS.INVENTORY_DISPOSAL_CREATE)
  const latest = useRef({ open, active }); latest.current = { open, active }
  function current() { return latest.current.open && latest.current.active && disposalOwnerCurrent(owner) && (!handling || (handling.source.isCurrent() && !handling.write.blocked && mayHandle(PERMISSIONS.INVENTORY_DISPOSAL_CREATE, PERMISSIONS.INVENTORY_DISPOSAL_VIEW))) }
  const [whId, setWhId] = useState('')
  const [remark, setRemark] = useState('')
  const [keyword, setKeyword] = useState('')
  const [rows, setRows] = useState<PendingRow[]>([])
  const [validationAttempted, setValidationAttempted] = useState(false)
  const fieldId = useId()
  const formRef = useRef<HTMLDivElement>(null)
  // 「只能整数」的商品把处置数量框的 step 切成 1（迁移 254）
  const allowDecimalOf = useProductQtyPolicies(canCreate && readable ? rows.map(r => r.suggestion.productId) : [], handling ? { owner: handling.source.owner, isCurrent: () => current() && mayHandle(PERMISSIONS.PRODUCT_VIEW) } : undefined)
  const [submitting, setSubmitting] = useState(false)
  const { data: warehouses } = useWarehousesActive(handling?.source.owner, handling ? () => false : undefined)
  const { data: suggestions } = useDisposalSuggestions({ warehouseId: whId ? Number(whId) : null, keyword: keyword || undefined }, readable && !handling)
  const mutation = useDisposalMutation()

  const warehouse = handling?.source.data ? { id: handling.source.data.source.warehouseId, name: handling.source.data.source.warehouseName } : warehouses?.find(w => String(w.id) === whId)

  function reset() {
    setWhId(''); setRemark(''); setKeyword(''); setRows([]); setValidationAttempted(false)
  }

  function toggleSuggestion(s: DisposalSuggestion) {
    if (handling || !current()) return
    if (!Number.isFinite(s.totalQty) || s.totalQty <= 0) { toast.warning('当前参考可用量为零或异常，不能自动圈选；请核对当前库存与预占'); return }
    setRows(prev => {
      const exists = prev.find(r => Number(r.suggestion.productId) === Number(s.productId))
      if (exists) return prev.filter(r => r !== exists)
      return [...prev, { suggestion: s, quantity: String(s.totalQty), disposeType: 3 }]
    })
  }

  function updateRow(productId: number, patch: Partial<PendingRow>) {
    if (!current()) return
    setRows(prev => prev.map(r => (Number(r.suggestion.productId) === Number(productId) ? { ...r, ...patch } : r)))
  }

  function removeRow(productId: number) {
    if (handling || !current()) return
    setRows(prev => prev.filter(r => Number(r.suggestion.productId) !== Number(productId)))
  }

  const hasValuation = !handling || rows.every(r => r.suggestion.unitValue != null && r.suggestion.valuationBasis !== 'none')
  const hasQuantity = !handling || rows.every(r => handlingQty(Number(r.quantity)))
  const totalValue = rows.reduce((sum, r) => sum + (Number(r.quantity) || 0) * (r.suggestion.unitValue ?? 0), 0)

  function rowQuantityError(row: PendingRow) {
    if (row.quantityInputError) return row.quantityInputError
    const value = Number(row.quantity)
    if (!handlingQty(value)) return '请输入大于 0 的有效处置数量，最多两位小数'
    if (handling && value > (handling.source.data?.source.budget.availableQuantity ?? 0)) return '处置数量不能超过来源可关联数量'
    return ''
  }
  const warehouseError = validationAttempted && !warehouse ? '请选择仓库' : ''
  const itemsError = validationAttempted && !!warehouse && !rows.length ? (handling ? '请先载入来源商品' : '请至少圈选一件滞销商品') : ''

  async function handleCreate() {
    if (!current() || !canCreate || submitting || mutation.create.isPending) return
    setValidationAttempted(true)
    const invalid = rows.find(row => rowQuantityError(row))
    if (!warehouse || !rows.length || invalid) {
      const target = !warehouse ? 'warehouse' : !rows.length ? 'items' : `quantity-${invalid!.suggestion.productId}`
      focusOrderEntryField(formRef.current, target)
      return
    }
    try {
      setSubmitting(true)
      const payload = {
        warehouseId: warehouse.id,
        warehouseName: warehouse.name,
        remark: remark || undefined,
        items: rows.map(r => ({
          productId: r.suggestion.productId,
          quantity: Number(r.quantity),
          disposeType: r.disposeType,
          remark: r.remark || undefined,
        })),
        ...(handling?.source.data ? { disposalSource: { sourceId: handling.source.data.source.id, expectedRevision: handling.source.data.source.revision, operationUuid: handling.operationUuid } } : {}),
      }
      const result = handling?.source.data ? await handling.write.submit({ kind: 'scrap', draftIdentity: handling.identity, sourceId: handling.source.data.source.id, intentUuid: handling.source.data.source.intentUuid, operationUuid: handling.operationUuid, requestKey: handling.requestKey, path: '/disposals', action: 'disposal.handling.scrap.create', body: payload }, (body, key, config) => createDisposalApi(body, { ...config, headers: { ...config.headers, 'X-Request-Key': key } })) : await mutation.create.mutateAsync(payload)
      if (handling && (!result || !handling.write.canApply(result))) return
      if (handling && result ? handling.write.canApply(result) : current()) { toast.success('报废单已创建为草稿，可在列表中提交审批'); if (!handling) reset(); onClose() }
    } finally {
      setSubmitting(false)
    }
  }

  function openNormal(path: string) {
    if (!current()) return
    const tab = buildWorkspaceTabRegistrationFromPath(path), workspace = useWorkspaceStore.getState()
    const existing = workspace.tabs.find(t => t.key === tab.key)
    if (!existing && workspace.tabs.length >= MAX_WORKSPACE_TABS) { toast.warning('工作区标签已满，请先关闭不需要的页面；圈选保留'); return }
    if (workspace.addTab(existing ?? { ...tab, title: resolveRouteTitle(tab.path) ?? tab.path })) { onClose(); navigate(existing?.path ?? path) }
  }
  const basis = { avg_cost: '平均成本', cost_price: '成本参考价', sale_price: '销售参考价', none: '暂无参考价' }
  const selectedIds = new Set(rows.map(r => Number(r.suggestion.productId)))
  const isBusy = submitting || mutation.create.isPending || !!handling?.write.busy

  return (
    <Dialog open={open && (!handling || (handling.source.current && handling.source.active))} onOpenChange={(next) => { if (!next && !isBusy) onClose() }}>
      <DialogContent ref={formRef} className="fc-form-dialog grid-cols-1 max-w-6xl max-h-[90vh]">
        <DialogHeader description={!disposalOwnerCurrent(owner) ? <span role="alert">账号、权限或服务器已变化。原圈选保留，不转入当前上下文；请关闭本页后重新查看最新建议。</span> : handling ? '按本来源的商品基本单位填写数量。草稿使用当前参考价估值，实际执行按当时的实物、预占和权限核定。' : '选择仓库和商品，再核对本次处理数量。'}><DialogTitle>{mode === 'create' ? '新建报废单' : '滞销建议'}</DialogTitle></DialogHeader>
        {!disposalOwnerCurrent(owner) ? null : <div className="fc-form-dialog-body space-y-4 py-2">
          {!handling && <><div className="flex gap-2 flex-wrap">
            {can(PERMISSIONS.SALE_ORDER_CREATE) && <Button variant="outline" onClick={() => openNormal('/sale/new')}>正常销售</Button>}
            {can(PERMISSIONS.PRODUCT_VIEW) && can(PERMISSIONS.PRODUCT_UPDATE) && <Button variant="outline" onClick={() => openNormal('/price-change')}>全局改价</Button>}
            {can(PERMISSIONS.RETURN_ORDER_CREATE) && <Button variant="outline" onClick={() => openNormal('/returns/purchase/new')}>采购退货</Button>}
          </div>
          <p className="text-xs text-muted-foreground">这些入口只打开原正常业务并保留圈选，不携带参考价、供应商或采购行，不表示已关联或处理完成。</p>
          {/* 仓库 + 滞销建议列表 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div className="space-y-1" data-entry-field="warehouse">
              <Label htmlFor={`${fieldId}-warehouse`}>选择仓库 *</Label>
              <WarehouseSelect
                id={`${fieldId}-warehouse`}
                value={whId ? Number(whId) : null}
                onChange={id => {
                  if (!current()) return
                  if (rows.length) { toast.warning('已有圈选，先主动移除或清空圈选后再换仓；原数量保留'); return }
                  setWhId(id == null ? '' : String(id))
                }}
                allowClear
                clearLabel="请选择"
                placeholder="请选择"
                className="h-9 w-full"
                aria-invalid={!!warehouseError}
                aria-describedby={warehouseError ? `${fieldId}-warehouse-error` : undefined}
              />
              <OrderFieldError id={`${fieldId}-warehouse-error`}>{warehouseError}</OrderFieldError>
              <p className="text-xs text-muted-foreground">建议包含本仓从未出库的商品，以及最近一次出库距今超过 90 天的商品</p>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${fieldId}-keyword`}>筛选建议</Label>
              <Input
                id={`${fieldId}-keyword`}
                placeholder="按商品编码/名称过滤滞销商品…" value={keyword}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeyword(e.target.value)}
                disabled={!whId}
              />
            </div>
          </div>

          <details className="text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer rounded font-medium text-foreground focus-visible:outline focus-visible:outline-ring">参考量与估值说明</summary>
            <div className="mt-2 space-y-1">
              <p>有效在库为本仓有效库存条码的剩余数量。参考量为有效在库减去账面预占，可能为零或负数。可出库数量须在实际办理时核对。</p>
              <p>参考价依次取平均成本、成本参考价、销售参考价。全部在库和已选数量分别估值，供处理时参考。</p>
            </div>
          </details>

          {/* 建议列表 */}
          <div data-entry-field="items" tabIndex={-1}>
            <OrderFieldError className="mb-2">{itemsError}</OrderFieldError>
            <div className="border rounded-lg max-h-56 overflow-auto">
            <ReportTable className="w-full min-w-[780px] text-sm"><thead className="sticky top-0 z-10"><tr>
              <th className="w-14 text-center">选择</th>
              <th className="min-w-48 px-3 py-2 text-left">商品</th>
              <th className="w-40">有效在库／参考量</th>
              <th className="w-40">全部在库参考估值</th>
              <th className="w-44">最后出库</th>
              <th className="w-24">操作</th>
            </tr></thead><tbody>
            {(suggestions?.list || []).map(s => {
              const selected = selectedIds.has(Number(s.productId))
              return (
                <tr key={`${s.productId}`} className={`border-b last:border-0 text-sm ${selected ? 'bg-primary/5' : ''}`}>
                  <td className="text-center">
                    <input type="checkbox" aria-label={`选择 ${s.productName}`} checked={selected} disabled={s.totalQty <= 0 && !selected} onChange={() => toggleSuggestion(s)} className="accent-primary" />
                  </td>
                  <td className="px-3 py-3 align-top"><ProductIdentitySummary product={s} /></td>
                  <td className="tabular-nums">{qty(s.onHandQty)}{s.unit}／{qty(s.totalQty)}{s.unit}<p className="text-xs text-muted-foreground">预占 {qty(s.reservedQty)}；{basis[s.valuationBasis]} {money(s.unitValue)}</p>{s.totalQty <= 0 && <p className="text-xs text-destructive-ink">参考量为零或异常，请核对</p>}</td>
                  <td className="tabular-nums">{money(s.totalValue)}</td>
                  <td className="text-xs text-muted-foreground">
                    {s.lastOutboundAt ? formatDisplayDateTime(s.lastOutboundAt) : '从未出库'}
                  </td>
                  <td>
                    <Button type="button" size="sm" variant={selected ? 'outline' : 'secondary'} className="h-7 text-xs" disabled={!selected && s.totalQty <= 0} onClick={() => toggleSuggestion(s)}>
                      {selected ? '移除' : '加入'}
                    </Button>
                  </td>
                </tr>
              )
            })}
            {!suggestions?.list?.length && (
              <tr><td colSpan={6} className="text-center py-6 text-sm text-muted-foreground">
                {whId ? '没有符合筛选的滞销商品' : '请先选择仓库'}
              </td></tr>
            )}
            </tbody></ReportTable></div>
          </div>

          </>}
          {handling && <><p>来源商品与原仓固定，可关联基本量 {handling.source.data?.source.budget.availableQuantity ?? '—'}；不会继承旧批准。</p><div className="flex flex-wrap items-center gap-2" data-entry-field="items"><Button disabled={!current() || !handling.source.data || rows.length > 0} onClick={() => {
            const data = handling.source.data
            if (!data || !current() || rows.length || whId || remark || keyword) { toast.warning('已有输入，来源未覆盖草稿'); return }
            const { source, product } = data
            setWhId(String(source.warehouseId))
            setRows([{
              suggestion: {
                productId: product.id, productCode: product.code, productName: product.name, unit: source.unit,
                articleNumber: product.articleNumber, spec: product.spec, color: product.color,
                totalQty: null, unitValue: source.scrapValuation?.unitValue ?? null,
                valuationBasis: source.scrapValuation?.basis ?? 'none',
              },
              quantity: '', disposeType: 3,
            }])
          }}>载入来源商品</Button><OrderFieldError>{itemsError}</OrderFieldError></div><HandlingOperationPanel write={handling.write} /></>}
          {/* 已选明细：数量 + 处置方式 */}
          {rows.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium">处置明细（{rows.length} 项）</p>
              <div className="border rounded-lg overflow-x-auto">
                <ReportTable className="w-full min-w-[740px] text-sm"><thead><tr>
                  <th className="min-w-48 px-3 py-2 text-left">商品</th>
                  <th className="w-36">处置数量</th>
                  <th className="w-40">处置方式</th>
                  <th className="w-60">备注</th>
                  <th className="w-24">操作</th>
                </tr></thead><tbody>
                {rows.map(r => {
                  const error = r.quantityInputError || (validationAttempted ? rowQuantityError(r) : '')
                  const errorId = `${fieldId}-quantity-${r.suggestion.productId}-error`
                  return <tr key={r.suggestion.productId} className="border-b last:border-0 text-sm">
                    <td className="px-3 py-3 align-top"><ProductIdentitySummary product={r.suggestion} /></td>
                    <td data-entry-field={`quantity-${r.suggestion.productId}`}>
                      <div className="flex items-center gap-1">
                        <Input quantity aria-label={`${r.suggestion.productName}处置数量`}
                          aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
                          onQuantityError={message => updateRow(r.suggestion.productId, { quantityInputError: message ?? undefined })}
                          type="number" min="0" step={qtyStep(allowDecimalOf(r.suggestion.productId))} className="h-8 text-sm"
                          title={`${r.suggestion.totalQty == null ? '' : `原参考量 ${r.suggestion.totalQty} ${r.suggestion.unit}，`}${basis[r.suggestion.valuationBasis]}${r.suggestion.valuationBasis === 'none' ? '' : ` ¥${r.suggestion.unitValue}`}`}
                          value={r.quantity}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateRow(r.suggestion.productId, { quantity: e.target.value })}
                        />
                        <span className="text-xs text-muted-foreground">{r.suggestion.unit}</span>
                      </div>
                      <OrderFieldError className="mt-1" id={errorId}>{error}</OrderFieldError>
                    </td>
                    <td>
                      <span>报废（新独立单）</span>
                    </td>
                    <td>
                      <Input aria-label={`${r.suggestion.productName}备注`} className="h-8 text-sm" placeholder="备注" value={r.remark || ''}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => updateRow(r.suggestion.productId, { remark: e.target.value })} />
                    </td>
                    <td>
                      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive-ink" onClick={() => removeRow(r.suggestion.productId)}>移除</Button>
                    </td>
                  </tr>
                })}
              </tbody></ReportTable></div>
              <p className="text-sm text-muted-foreground">
                选中数量参考估值：<span className="text-doc-code-strong tabular-nums">{!hasValuation ? '暂无参考价' : hasQuantity ? money(totalValue) : '待填写数量'}</span>
                <span className="text-xs ml-2">（历史单保留当时的参考价；实际报废以执行时核对的库存为准，不采用旧建议量上限）</span>
              </p>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-remark`}>备注</Label>
            <Input id={`${fieldId}-remark`} value={remark} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRemark(e.target.value)} />
          </div>
        </div>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isBusy}>关闭并保留圈选</Button>
          {canCreate && <Button onClick={handleCreate} loading={isBusy} disabled={!readable || isBusy}>
            {isBusy ? '创建中…' : '创建报废草稿'}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
