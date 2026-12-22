import TableActionsMenu, { type TableActionItem } from './TableActionsMenu'
import { AppDialog } from './AppDialog'
import { FormField } from './FormField'
import { SectionCard } from './SectionCard'
import { useProductQtyPolicies } from '@/hooks/useProductQtyPolicies'
import { qty } from '@/lib/format'
import { qtyStep } from '@/lib/qtyStep'
import { ProcurementSupplyExplanation } from './ProcurementSupplyExplanation'
import { useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { getPurchasePolicyApi, savePurchasePolicyApi, prepareProcurementTransfer, type ProcurementSupply, type PurchasePolicy } from '@/api/procurement-supply'

export default function ProcurementSupplyDetails({
  supply,
  fallbackTitle,
  supplierId,
  snapshot,
  mode = 'plan',
  children,
  menuItems,
}: {
  supply: ProcurementSupply | null
  fallbackTitle?: string
  snapshot?: ProcurementSupply | null
  supplierId?: number | null
  mode?: 'plan' | 'replenishment'
  children?: ReactNode
  menuItems?: TableActionItem[]
}) {
  const [open, setOpen] = useState(false)
  return <>
    <TableActionsMenu primaryVariant="outline" primaryLabel="需求与覆盖" rowLabel={supply?.productName ?? fallbackTitle} items={menuItems ?? []} onPrimaryClick={() => setOpen(true)} />
    <AppDialog
      open={open}
      onOpenChange={setOpen}
      dialogId="procurement-supply-details"
      formDialog
      descriptionInHeader
      defaultWidth={820}
      defaultHeight={640}
      minWidth={600}
      minHeight={420}
      title={
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span>{supply ? supply.productName : fallbackTitle ?? '需求与覆盖'}</span>
          {supply && (
            <span className="text-xs font-normal text-muted-foreground">
              {supply.productCode} · {supply.warehouseName}
            </span>
          )}
        </span>
      }
      description={supply ? '核对当前需求、在途供给、双口径测算、跨仓调拨与包装规则。' : '当前需求暂不可用，以下为生成计划时保存的数量。'}
      footer={
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={() => setOpen(false)}>关闭</Button>
        </div>
      }
    >
      <div className="space-y-4">
        {open && (supply ? (
          <SupplyBody
            snapshot={snapshot}
            supply={supply}
            supplierId={supplierId ?? supply.supplierId}
            mode={mode}
            onNavigate={() => setOpen(false)}
          >
            {children}
          </SupplyBody>
        ) : children)}
      </div>
    </AppDialog>
  </>
}

function SupplyBody({
  supply: r,
  supplierId,
  snapshot,
  mode,
  onNavigate,
  children,
}: {
  supply: ProcurementSupply
  snapshot?: ProcurementSupply | null
  supplierId: number | null
  mode: 'plan' | 'replenishment'
  onNavigate: () => void
  children?: ReactNode
}) {
  const navigate = useNavigate()
  const { can } = usePermission()

  const transferSection = (
    <section aria-label="可调拨候选" className="space-y-2">
      <h3 className="text-xs font-semibold text-foreground">可调拨候选</h3>
      {r.transferCandidates?.length ? (
        <div className="space-y-2">
          {r.transferCandidates.map(c => (
            <div key={c.warehouseId} className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-2.5 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground tabular-nums">
                  {c.warehouseName}：最多 {qty(c.quantity)} {r.unit}
                </p>
                <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{c.arrivalCondition}</p>
              </div>
              {can(PERMISSIONS.TRANSFER_ORDER_CREATE) && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={() => { onNavigate(); navigate(prepareProcurementTransfer(r, c)) }}
                >
                  核对调拨单
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">授权仓库内暂无可推荐余量。</p>
      )}
      <p className="text-[11px] leading-4 text-muted-foreground">来源仓先保留自身未发需求、预测、预占与安全库存；未确认调拨不抵扣采购量。</p>
    </section>
  )

  return <div className="space-y-4 text-sm">
    <ProcurementSupplyExplanation
      supply={r}
      snapshot={snapshot}
      mode={mode}
      referenceCard={children}
      transferSection={transferSection}
    />
    {supplierId && can(PERMISSIONS.PROCUREMENT_PLAN_MANAGE) ? (
      <PolicyEditor productId={r.productId} supplierId={supplierId} />
    ) : (
      <p className="text-xs text-muted-foreground">选择供应商后，可由采购管理员维护该供应商与商品的包装、起订规则。</p>
    )}
  </div>
}

function PolicyEditor({ productId, supplierId }: { productId: number; supplierId: number }) {
  const query = useQuery({ queryKey: ['purchase-policy', productId, supplierId], queryFn: () => getPurchasePolicyApi(productId, supplierId) })
  if (query.isError) return <QueryErrorState error={query.error} onRetry={() => void query.refetch()} compact />
  return query.data ? <PolicyForm key={`${query.dataUpdatedAt}`} policy={query.data} /> : <p className="text-xs text-muted-foreground">读取包装规则…</p>
}

function PolicyForm({ policy }: { policy: PurchasePolicy }) {
  const allowDecimalOf = useProductQtyPolicies([policy.productId])
  const qc = useQueryClient()
  const [unit, setUnit] = useState(policy.entryUnit)
  const [pack, setPack] = useState(String(policy.packMultiple))
  const [minimum, setMinimum] = useState(String(policy.minimumOrderQty))
  const rate = policy.units.find(u => u.unitName === unit)?.conversionRate || 1
  const mutation = useMutation({
    mutationFn: () => savePurchasePolicyApi({
      productId: policy.productId,
      supplierId: policy.supplierId,
      entryUnit: unit,
      packMultiple: Number(pack),
      minimumOrderQty: Number(minimum),
    }),
    onSuccess: () => {
      toast.success('包装与起订规则已保存；已有计划数量请按最新建议核对')
      for (const key of ['purchase-policy', 'procurement-plan', 'replenishment']) void qc.invalidateQueries({ queryKey: [key] })
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const invalid = [pack, minimum].some(v => v.trim() === '' || !Number.isFinite(Number(v)) || Number(v) < 0)
  return (
    <SectionCard
      compact
      title="采购包装与起订规则"
      actions={
        <Button size="sm" disabled={invalid || mutation.isPending} onClick={() => mutation.mutate()}>
          {mutation.isPending ? '保存中…' : '保存规则'}
        </Button>
      }
      contentClassName="space-y-3"
    >
      <p className="text-xs text-muted-foreground">1 {unit} = {rate} {policy.baseUnit}；0 表示不限，数量按商品现有单位换算。</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <FormField id="purchase-policy-unit" label="采购单位">
          {field => (
            <Select value={unit} onValueChange={setUnit}>
              <SelectTrigger {...field} className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>{policy.units.map(u => <SelectItem key={u.unitName} value={u.unitName}>{u.unitName}</SelectItem>)}</SelectContent>
            </Select>
          )}
        </FormField>
        <FormField id="purchase-policy-pack" label="整包装倍数">
          {field => (
            <Input quantity {...field} type="number" min="0" step={qtyStep(allowDecimalOf(policy.productId))} value={pack} onChange={e => setPack(e.target.value)} className="h-9 text-right tabular-nums" />
          )}
        </FormField>
        <FormField id="purchase-policy-min" label="最低起订量">
          {field => (
            <Input quantity {...field} type="number" min="0" step={qtyStep(allowDecimalOf(policy.productId))} value={minimum} onChange={e => setMinimum(e.target.value)} className="h-9 text-right tabular-nums" />
          )}
        </FormField>
      </div>
    </SectionCard>
  )
}
