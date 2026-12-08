import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Ban, CircleCheck, Package as PackageIcon } from 'lucide-react'
import { qty as formatQty } from '@/lib/format'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import PdaOverviewText from '@/components/pda/PdaOverviewText'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaDialog from '@/components/pda/PdaDialog'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { WT_PRIORITY_TONE, WT_STATUS } from '@/constants/warehouseTaskStatus'
import { getTasksApi } from '@/api/warehouse-tasks'
import type { Package } from '@/api/packages'
import type { WarehouseTask } from '@/api/warehouse-tasks'
import type { PackQtyMode } from './packHelpers'

export function TaskSelectStep({ onSelect }: { onSelect: (t: WarehouseTask) => void }) {
  const navigate = useNavigate()
  const isOnline = useNetworkStatus() === 'online'
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-pack-tasks'],
    // 重进列表必须立刻取最新数据（2026-09-17 验收 ISSUE-017：新派发单据长时间看不到）
    refetchOnMount: 'always',
    refetchInterval: isOnline ? 20_000 : false,
    queryFn: () => getTasksApi({ status: WT_STATUS.PACKING, pageSize: 200 }),
  })
  const tasks = (data?.list ?? []).filter(t => !t.cancelRequestedAt && !t.adjustmentPending && !t.adjustmentRequestedAt)
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title="选择打包任务"
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-4 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
          {!isLoading && !isError && tasks.length > 0 && (
            <p className="text-xs text-muted-foreground tabular-nums">{tasks.length} 个待打包</p>
          )}
          {isLoading && <PdaListSkeleton />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}
          {!isLoading && !isError && tasks.length === 0 && (
            <PdaEmptyCard
              icon={<PackageIcon className="h-12 w-12 text-muted-foreground" />}
              title="暂无待打包任务"
              description="复核完成后自动出现在这里"
            />
          )}
          {!isError && tasks.map(task => (
            <PdaCard key={task.id} onClick={() => onSelect(task)} className="w-full text-left space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="font-mono text-sm font-semibold text-foreground">{task.taskNo}</p>
                <SoftStatusLabel label={task.priorityName} tone={WT_PRIORITY_TONE[task.priority] ?? 'draft'} />
              </div>
              <PdaOverviewText>{task.customerName || '未知客户'}</PdaOverviewText>
              <p className="text-xs text-muted-foreground">{task.warehouseName}</p>
            </PdaCard>
          ))}
        </div>
      </div>
    </div>
  )
}

export function PackageCard({ pkg, active, onActivate, onFinish, finishing, onPrintLabel, printingLabel, onRemoveItem, removingItemId, onVoid, voiding }: {
  pkg: Package; active: boolean
  onActivate: () => void; onFinish: () => void; finishing: boolean
  onPrintLabel: () => void; printingLabel: boolean
  onRemoveItem: (itemId: number) => void; removingItemId: number | null
  onVoid: () => void; voiding: boolean
}) {
  const [open, setOpen] = useState(active)
  useEffect(() => {
    if (active) setOpen(true)
  }, [active])
  const totalQty = pkg.items.reduce((s, i) => s + i.qty, 0)
  const editable = active && pkg.status === 1
  return (
    <div className={`rounded-2xl border transition-all motion-reduce:transition-none ${
      active ? 'border-primary bg-primary/5' : pkg.status === 2 ? 'border-success/30 bg-success/10' : pkg.status === 3 ? 'border-border bg-muted/20 opacity-60' : 'border-border bg-card'
    }`}>
      <button onClick={() => { setOpen(o => !o); if (!active && pkg.status !== 3) onActivate() }}
        className="w-full flex items-center justify-between px-4 py-3 text-left">
        <div className="flex items-center gap-2">
          <span className="shrink-0">
            {pkg.status === 2
              ? <CircleCheck className="h-4 w-4 text-success-ink" />
              : pkg.status === 3
                ? <Ban className="h-4 w-4 text-muted-foreground" />
                : <PackageIcon className={active ? 'h-4 w-4 text-primary' : 'h-4 w-4 text-muted-foreground'} />}
          </span>
          <div>
            <p className="font-mono font-bold text-foreground text-sm">{pkg.barcode}</p>
            <p className="text-xs text-muted-foreground">{new Set(pkg.items.map(i => i.productId)).size} 种，{formatQty(totalQty)} 件</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {active && pkg.status === 1 && <SoftStatusLabel label="装箱中" tone="active" />}
          {pkg.status === 2 && <SoftStatusLabel label="已完成" tone="success" />}
          {pkg.status === 3 && <SoftStatusLabel label="已作废" tone="draft" />}
          <span className="text-muted-foreground text-xs">{open ? '▲' : '▼'}</span>
        </div>
      </button>
      {open && (
        <div className="border-t border-border px-4 pb-4 pt-3 space-y-2">
          {pkg.items.length === 0 && <p className="text-sm text-muted-foreground text-center py-3">尚未添加商品</p>}
          {pkg.items.map(item => (
            <div key={item.id} className="flex items-center justify-between text-sm py-1.5 border-b border-border/50 last:border-0">
              <div className="min-w-0">
                <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                <p className="text-xs text-muted-foreground mt-0.5">
                  {item.labelBarcode ? `取货码 ${item.labelBarcode}` : '按商品码装箱'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0 ml-2">
                <p className="font-bold text-primary">{item.qty} <span className="text-xs font-normal text-muted-foreground">{item.unit}</span></p>
                {editable && (
                  <Button
                    size="lg"
                    variant="ghost"
                    className="px-3 text-xs text-destructive-ink hover:text-destructive-ink"
                    onClick={() => onRemoveItem(item.id)}
                    disabled={removingItemId === item.id}
                  >
                    {removingItemId === item.id ? '移出中…' : '移出'}
                  </Button>
                )}
              </div>
            </div>
          ))}
          {pkg.status === 2 && (
            <>
              <Button
                size="lg"
                variant="outline"
                className="px-3 w-full mt-2"
                onClick={onPrintLabel}
                disabled={printingLabel}
              >
                {printingLabel ? '打印中…' : '打印箱贴'}
              </Button>
              <p className={`mt-1 text-xs ${
                pkg.printStatus?.key === 'success' ? 'text-success-ink'
                  : pkg.printStatus?.key === 'failed' ? 'text-destructive-ink'
                    : 'text-warning-ink'
              }`}>
                箱贴：{pkg.printStatus?.label ?? '未生成箱贴'}
                {pkg.printStatus?.errorMessage ? `（${pkg.printStatus.errorMessage}）` : ''}
              </p>
            </>
          )}
          {editable && pkg.items.length > 0 && (
            <Button size="lg" className="px-3 w-full mt-1" onClick={onFinish} disabled={finishing}>
              {finishing ? '处理中…' : '完成此箱'}
            </Button>
          )}
          {editable && (
            <Button size="lg" variant="outline" className="px-3 w-full mt-3 text-destructive-ink hover:text-destructive-ink" onClick={onVoid} disabled={voiding}>
              {voiding ? '作废中…' : '作废本箱（装错重来）'}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

export function VoidPackageDialog({ pkg, disabled, onCancel, onConfirm }: {
  pkg: Package
  disabled: boolean
  onCancel: () => void
  onConfirm: (pkg: Package) => void
}) {
  return (
    <PdaDialog
      title="确认作废本箱"
      description="作废后箱内已装商品将退回待装箱状态，该箱条码不可再继续使用。"
      onDismiss={onCancel}
      footer={
        <div className="flex gap-2">
          <Button variant="outline" size="pda" className="flex-1 px-3" onClick={onCancel}>
            取消
          </Button>
          <Button
            variant="destructive"
            size="pda"
            className="flex-1 px-3"
            disabled={disabled}
            onClick={() => onConfirm(pkg)}
          >
            确认作废
          </Button>
        </div>
      }
    >
      <p className="text-sm text-foreground">
        待作废箱号：<span className="font-mono font-semibold">{pkg.barcode}</span>（已装 {formatQty(pkg.items.reduce((s, i) => s + i.qty, 0))} 件）
      </p>
    </PdaDialog>
  )
}

export function PackSkuProgressCard({
  taskItems,
  activeBoxes,
}: {
  taskItems?: WarehouseTask['items']
  activeBoxes: Package[]
}) {
  const skuProgressMap = new Map<number, { productId: number; productCode: string; productName: string; unit: string; targetQty: number; packedQty: number }>()
  for (const item of taskItems ?? []) {
    const target = Number(item.pickedQty ?? 0) > 0 ? Number(item.pickedQty) : Number(item.requiredQty ?? 0)
    const prev = skuProgressMap.get(item.productId)
    if (prev) {
      prev.targetQty = Math.round((prev.targetQty + target) * 100) / 100
    } else {
      skuProgressMap.set(item.productId, {
        productId: item.productId,
        productCode: item.productCode ?? '',
        productName: item.productName,
        unit: item.unit ?? '',
        targetQty: Math.round(target * 100) / 100,
        packedQty: 0,
      })
    }
  }
  for (const box of activeBoxes) {
    for (const bi of box.items ?? []) {
      const prev = skuProgressMap.get(bi.productId)
      if (prev) {
        prev.packedQty = Math.round((prev.packedQty + Number(bi.qty ?? 0)) * 100) / 100
      } else {
        skuProgressMap.set(bi.productId, {
          productId: bi.productId,
          productCode: bi.productCode ?? '',
          productName: bi.productName,
          unit: bi.unit ?? '',
          targetQty: 0,
          packedQty: Math.round(Number(bi.qty ?? 0) * 100) / 100,
        })
      }
    }
  }
  const skuProgress = [...skuProgressMap.values()]
  if (skuProgress.length === 0) return null
  const remainingTotalQty = Math.round(
    skuProgress.reduce((s, row) => s + Math.max(0, row.targetQty - row.packedQty), 0) * 100,
  ) / 100
  const doneCount = skuProgress.filter(r => r.packedQty >= r.targetQty && r.targetQty > 0).length

  return (
    <details
      open={remainingTotalQty > 0 && skuProgress.length <= 5}
      className="rounded-2xl border border-border bg-card px-4 py-3"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-foreground">
        <span>待装商品进度（{doneCount}/{skuProgress.length} 种已齐）</span>
        <span className={`shrink-0 tabular-nums ${remainingTotalQty > 0 ? 'text-warning-ink' : 'text-success-ink'}`}>
          {remainingTotalQty > 0 ? `还剩 ${formatQty(remainingTotalQty)} 件` : '已全部装箱'}
        </span>
      </summary>
      <div className="mt-2.5 divide-y divide-border/60 border-t border-border/60">
        {skuProgress.map(row => {
          const remain = Math.max(0, Math.round((row.targetQty - row.packedQty) * 100) / 100)
          const done = row.targetQty > 0 && remain === 0
          return (
            <div key={row.productId} className="flex items-start justify-between gap-2 py-2 last:pb-0 text-xs">
              <div className="min-w-0">
                <p className="font-medium text-foreground [overflow-wrap:anywhere]">{row.productName}</p>
                {row.productCode && (
                  <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.productCode}</p>
                )}
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <p className={done ? 'font-semibold text-success-ink' : 'font-semibold text-foreground'}>
                  {formatQty(row.packedQty)} / {formatQty(row.targetQty)} {row.unit}
                </p>
                <p className={`text-xs ${done ? 'text-success-ink' : 'text-warning-ink'}`}>
                  {done ? '已装齐' : `差 ${formatQty(remain)}`}
                </p>
              </div>
            </div>
          )
        })}
      </div>
    </details>
  )
}

export function UnprintedBoxesNotice({ boxes }: { boxes: Package[] }) {
  if (boxes.length === 0) return null
  return (
    <div role="status" className="rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning-ink space-y-1">
      <p className="font-semibold">箱贴尚未打印完成，暂时不能进入待出库</p>
      <p>
        待处理箱：{boxes.map(pkg => `${pkg.barcode}（${pkg.printStatus?.label ?? '未生成箱贴'}）`).join('、')}
      </p>
      <p className="text-warning-ink">
        处理办法：点该箱的「打印箱贴」重新入队，或在 ERP「系统 → 条码打印查询 → 出库条码」重新打印；
        若无出纸，请先启动绑定该打印机的极序 Flow 桌面端，客户端上线后会自动领取待派发任务。
      </p>
    </div>
  )
}

export function PackQtyModeBar({
  mode,
  customQty,
  onModeChange,
  onCustomQtyChange,
}: {
  mode: PackQtyMode
  customQty: string
  onModeChange: (m: PackQtyMode) => void
  onCustomQtyChange: (v: string) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="shrink-0 text-muted-foreground">商品码数量</span>
      {([['one', '+1'], ['remaining', '装入剩余'], ['custom', '自定义']] as const).map(([m, label]) => (
        <button
          key={m}
          type="button"
          onClick={() => onModeChange(m)}
          className={`min-h-11 rounded-xl border px-3 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            mode === m
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-card text-foreground'
          }`}
        >
          {label}
        </button>
      ))}
      {mode === 'custom' && (
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0.01"
          value={customQty}
          onChange={e => onCustomQtyChange(e.target.value)}
          placeholder="数量"
          aria-label="自定义装箱数量"
          className="h-11 w-24 rounded-xl border border-input bg-background px-3 text-sm tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      )}
    </div>
  )
}
