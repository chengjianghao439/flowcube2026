import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { ArrowLeft, CircleCheck, Package as PackageIcon, Printer, Trash2 } from 'lucide-react'
import { qty as formatQty } from '@/lib/format'
import { formatPrintIssue } from '@/utils/displayFormatters'
import { roundQuantity } from '@/lib/qtyStep'
import { formatUnitTotalsSummary } from '@/lib/unitSummary'
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaTaskListCard from '@/components/pda/PdaTaskListCard'
import PdaDialog from '@/components/pda/PdaDialog'
import PdaManualPrintButton from '@/components/pda/PdaManualPrintButton'
import { PdaEmptyCard, PdaListSkeleton, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { WT_PRIORITY_TONE, WT_STATUS } from '@/constants/warehouseTaskStatus'
import { getTasksApi } from '@/api/warehouse-tasks'
import type { Package, PackageItem } from '@/api/packages'
import type { WarehouseTask } from '@/api/warehouse-tasks'
import type { SkuPackProgressRow } from './packHelpers'

export function TaskSelectStep({ onSelect }: { onSelect: (t: WarehouseTask) => void }) {
  const navigate = useNavigate()
  const canPack = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PACK)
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
        title={canPack ? '打包作业' : '装箱进度'}
        onBack={() => navigate('/pda')}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-md mx-auto px-4 py-3 pb-[max(1.5rem,var(--pda-padding-bottom,0px))] space-y-3">
          {!isLoading && !isError && tasks.length > 0 && (
            <div className="flex items-center justify-between px-0.5">
              <p className="text-xs font-semibold text-muted-foreground">待打包订单</p>
              <span className="text-xs tabular-nums text-muted-foreground">{tasks.length} 单</span>
            </div>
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
          {!isError && tasks.length > 0 && (
            <div className="space-y-2.5">
              {tasks.map(task => {
                const totalReq = roundQuantity(task.totalRequired ?? 0)
                const itemCount = task.itemCount ?? 0
                const qtySummary = formatUnitTotalsSummary(task.unitTotals, totalReq)
                const footerText = itemCount > 0 && qtySummary
                  ? `${itemCount} 种商品 · ${qtySummary}`
                  : itemCount > 0
                    ? `${itemCount} 种商品`
                    : qtySummary || undefined
                return (
                  <PdaTaskListCard
                    key={task.id}
                    prefixBadge={task.sortingBinCode ? (
                      <span className="rounded-md bg-success/15 px-2 py-0.5 font-mono text-xs font-bold text-success-ink">
                        {task.sortingBinCode}
                      </span>
                    ) : undefined}
                    code={task.taskNo}
                    badges={
                      <>
                        <SoftStatusLabel label="待打包" tone="active" className="shrink-0" />
                        {task.priority === 1 && (
                          <SoftStatusLabel label="加急" tone={WT_PRIORITY_TONE[task.priority] ?? 'danger'} className="shrink-0" />
                        )}
                      </>
                    }
                    actionLabel={canPack ? '去打包 →' : '查看进度 →'}
                    title={task.customerName || '未知客户'}
                    meta={[task.warehouseName, task.saleOrderNo ? `销售单 ${task.saleOrderNo}` : null].filter(Boolean).join(' · ')}
                    remark={task.remark}
                    footerLeft={footerText}
                    time={task.createdAt}
                    onClick={() => onSelect(task)}
                  />
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function printTone(key?: string): 'success' | 'danger' | 'warning' {
  if (key === 'success') return 'success'
  if (key === 'failed') return 'danger'
  return 'warning'
}

export function BoxItemRows({
  items,
  emptyText,
  canEdit,
  removingItemId,
  onRemoveItem,
}: {
  items: PackageItem[]
  emptyText: string
  canEdit: boolean
  removingItemId: number | null
  onRemoveItem: (item: PackageItem) => void
}) {
  if (items.length === 0) {
    return (
      <p className="rounded-xl bg-muted/40 px-3 py-5 text-center text-xs text-muted-foreground">
        {emptyText}
      </p>
    )
  }
  return (
    <div className="divide-y divide-border/60">
      {items.map(item => (
        <div key={item.id} className="flex items-start justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
          <div className="min-w-0 flex-1">
            <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
            <p className="mt-0.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {item.labelBarcode ? `条码 ${item.labelBarcode}` : '按商品码装箱'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-bold tabular-nums text-primary">
              {formatQty(item.qty)} {item.unit}
            </span>
            {canEdit && (
              <Button
                size="sm"
                variant="ghost"
                className="h-9 px-2 text-xs text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink"
                onClick={() => onRemoveItem(item)}
                disabled={removingItemId === item.id}
              >
                {removingItemId === item.id ? '删除中…' : '删除'}
              </Button>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

export function PackedInBoxCard({
  pkg,
  boxIndex,
  canEdit,
  removingItemId,
  onRemoveItem,
  onVoid,
  voiding,
}: {
  pkg: Package
  boxIndex: number
  canEdit: boolean
  removingItemId: number | null
  onRemoveItem: (item: PackageItem) => void
  onVoid: () => void
  voiding: boolean
}) {
  const totalQty = pkg.items.reduce((s, i) => s + i.qty, 0)
  return (
    <section className="overflow-hidden rounded-2xl border border-primary/40 bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-primary/5 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <PackageIcon className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">已装明细</span>
              <span className="font-mono text-xs font-bold text-primary [overflow-wrap:anywhere]">
                第 {boxIndex} 箱 · {pkg.barcode}
              </span>
            </div>
            <p className="text-xs tabular-nums text-muted-foreground">
              已装 {pkg.items.length} 条 · 共 {formatQty(totalQty)}
            </p>
          </div>
        </div>
        {canEdit && (
          <Button
            size="sm"
            variant="ghost"
            className="min-h-11 shrink-0 gap-1 px-2 text-xs text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink"
            onClick={onVoid}
            disabled={voiding}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            {voiding ? '作废中…' : '作废'}
          </Button>
        )}
      </div>
      <div className="px-3.5 py-3">
        <BoxItemRows
          items={pkg.items}
          emptyText={canEdit ? '扫描下方条码装入本箱' : '本箱暂无商品'}
          canEdit={canEdit}
          removingItemId={removingItemId}
          onRemoveItem={onRemoveItem}
        />
      </div>
    </section>
  )
}

export function PackSkuProgressCard({
  unpackedRows,
  hasTaskItems,
}: {
  unpackedRows: SkuPackProgressRow[]
  hasTaskItems: boolean
}) {
  if (!hasTaskItems) return null
  return (
    <section aria-label="待装商品进度" className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <span className="text-xs font-semibold text-foreground">未装明细（待装商品进度）</span>
        <span className={`rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums ${
          unpackedRows.length > 0 ? 'bg-warning/10 text-warning-ink' : 'bg-success/10 text-success-ink'
        }`}>
          {unpackedRows.length > 0 ? `还剩 ${unpackedRows.length} 种` : '已全部装入'}
        </span>
      </div>
      <div className="px-3.5 py-3">
        {unpackedRows.length === 0 ? (
          <p className="rounded-xl bg-success/10 px-3 py-3 text-center text-xs font-medium text-success-ink">
            订单商品已全部装入，可点下方「装完」封箱
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {unpackedRows.map(row => (
              <div key={row.productId} className="flex items-start justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <PdaProductIdentity code={row.productCode} name={row.productName} view="detail" />
                  <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                    已装 {formatQty(row.packedQty)} / 共需 {formatQty(row.targetQty)} {row.unit}
                  </p>
                </div>
                <span className="shrink-0 rounded-md bg-warning/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                  待装 {formatQty(row.remainingQty)} {row.unit}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

export const UnpackedItemsCard = PackSkuProgressCard

export function DoneBoxList({
  boxes,
  onSelect,
}: {
  boxes: Package[]
  onSelect: (pkg: Package) => void
}) {
  if (boxes.length === 0) {
    return (
      <PdaEmptyCard
        icon={<PackageIcon className="h-12 w-12 text-muted-foreground" />}
        title="暂无已装完的箱子"
        description="在「装箱」页扫入商品并点「装完」后，箱子会归入这里"
      />
    )
  }
  return (
    <div className="space-y-2.5">
      {boxes.map((pkg, idx) => {
        const totalQty = pkg.items.reduce((s, i) => s + i.qty, 0)
        const skuCount = new Set(pkg.items.map(i => i.productId)).size
        const isEmpty = pkg.items.length === 0
        return (
          <button
            key={pkg.id}
            type="button"
            onClick={() => onSelect(pkg)}
            className={`block w-full rounded-2xl border bg-card p-3.5 text-left transition-all motion-reduce:transition-none hover:border-primary/40 motion-safe:active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              isEmpty ? 'border-warning/40' : 'border-border'
            }`}
          >
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                  isEmpty ? 'bg-warning/15 text-warning-ink' : 'bg-success/15 text-success-ink'
                }`}>
                  <CircleCheck className="h-4.5 w-4.5" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold text-foreground">第 {idx + 1} 箱</span>
                    <span className="font-mono text-xs font-semibold text-muted-foreground [overflow-wrap:anywhere]">
                      {pkg.barcode}
                    </span>
                    {isEmpty ? (
                      <SoftStatusLabel label="空箱" tone="warning" />
                    ) : (
                      <SoftStatusLabel
                        label={pkg.printStatus?.label ?? '未生成箱贴'}
                        tone={printTone(pkg.printStatus?.key)}
                      />
                    )}
                  </div>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {skuCount} 种 · {pkg.items.length} 条 · 共 {formatQty(totalQty)}
                  </p>
                </div>
              </div>
              <span className="shrink-0 text-xs font-semibold text-primary">
                查看明细 →
              </span>
            </div>
          </button>
        )
      })}
    </div>
  )
}

export function DoneBoxDetail({
  pkg,
  boxIndex,
  canEdit,
  removingItemId,
  onBack,
  onRemoveItem,
  onPrintLabel,
  onRelease,
  printingLabel,
  onVoid,
  voiding,
}: {
  pkg: Package
  boxIndex: number
  canEdit: boolean
  removingItemId: number | null
  onBack: () => void
  onRemoveItem: (item: PackageItem) => void
  onPrintLabel?: () => void
  onRelease?: () => void
  printingLabel: boolean
  onVoid: () => void
  voiding: boolean
}) {
  const totalQty = pkg.items.reduce((s, i) => s + i.qty, 0)
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-9 items-center gap-1 rounded-xl px-2 text-xs font-semibold text-primary transition-colors motion-reduce:transition-none hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          返回箱列表
        </button>
        <SoftStatusLabel
          label={pkg.printStatus?.label ?? '未生成箱贴'}
          tone={printTone(pkg.printStatus?.key)}
        />
      </div>

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-success/5 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-success/15 text-success-ink">
              <CircleCheck className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                第 {boxIndex} 箱 · <span className="font-mono">{pkg.barcode}</span>
              </p>
              <p className="text-xs tabular-nums text-muted-foreground">
                {pkg.items.length} 条明细 · 共 {formatQty(totalQty)}
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-3 px-3.5 py-3">
          <BoxItemRows
            items={pkg.items}
            emptyText={canEdit ? '箱内已无商品，可扫描下方条码补装，或作废本箱' : '本箱暂无商品'}
            canEdit={canEdit}
            removingItemId={removingItemId}
            onRemoveItem={onRemoveItem}
          />

          <div className="space-y-2 border-t border-border/60 pt-3">
            {pkg.printStatus?.errorMessage && (
              <p className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive-ink [overflow-wrap:anywhere]">
                箱贴异常：{formatPrintIssue(pkg.printStatus.errorMessage, pkg.printStatus.key)}
              </p>
            )}
            {pkg.printStatus?.key === 'awaiting_print' ? (
              canEdit && onRelease && pkg.printStatus.jobId && !printingLabel ? (
                <PdaManualPrintButton label="打印箱贴" jobIds={[pkg.printStatus.jobId]} onPrinted={onRelease} />
              ) : null
            ) : onPrintLabel && !['pending', 'queued', 'printing'].includes(pkg.printStatus?.key ?? '') && (
              <Button
                size="pda"
                variant="outline"
                className="w-full"
                onClick={onPrintLabel}
                disabled={printingLabel}
              >
                <Printer className="h-4 w-4" aria-hidden="true" />
                {printingLabel ? '打印中…' : '补打箱贴'}
              </Button>
            )}
            {canEdit && (
              <div className="flex justify-center">
                <Button
                  size="sm"
                  variant="ghost"
                  className="min-h-10 gap-1.5 px-3 text-xs font-medium text-destructive-ink hover:bg-destructive/10 hover:text-destructive-ink"
                  onClick={onVoid}
                  disabled={voiding}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {voiding ? '作废中…' : '作废本箱'}
                </Button>
              </div>
            )}
          </div>
        </div>
      </section>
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
      description="作废后箱内已装商品将退回「装箱」页的未装明细，该箱条码不可再继续使用。"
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
        待作废箱号：<span className="font-mono font-semibold">{pkg.barcode}</span>（已装 {formatQty(pkg.items.reduce((s, i) => s + i.qty, 0))}）
      </p>
    </PdaDialog>
  )
}

export function LastFinishedPrintCard({
  packageId,
  printJobId,
  onDismiss,
  onPrinted,
}: {
  packageId: number
  printJobId: number
  onDismiss: () => void
  onPrinted: () => void
}) {
  return (
    <div className="rounded-2xl border border-primary/30 bg-primary/5 p-3.5 space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-foreground">
          箱子 #{packageId} 已封箱，待手动打印箱贴
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="text-muted-foreground hover:text-foreground"
        >
          收起
        </button>
      </div>
      <PdaManualPrintButton compact jobIds={[printJobId]} label="打印箱贴" onPrinted={onPrinted} />
    </div>
  )
}

export function UnprintedBoxesNotice({
  boxes,
  awaitingJobIds = [],
  onPrinted,
}: {
  boxes: Package[]
  awaitingJobIds?: number[]
  onPrinted?: () => void
}) {
  if (boxes.length === 0) return null
  return (
    <div role="status" className="rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning-ink space-y-2">
      <div className="space-y-1">
        <p className="font-semibold">箱贴尚未打印完成，暂时不能进入待出库</p>
        <p>
          待处理箱：{boxes.map(pkg => `${pkg.barcode}（${pkg.printStatus?.label ?? '未生成箱贴'}）`).join('、')}
        </p>
      </div>
      {onPrinted && awaitingJobIds.length > 0 && (
        <PdaManualPrintButton
          compact
          jobIds={awaitingJobIds}
          label="一键打印全部待打箱贴"
          onPrinted={onPrinted}
        />
      )}
      {onPrinted && (
        <p className="text-warning-ink">
          若未出纸，请确认绑定打印机的桌面端已启动。
        </p>
      )}
    </div>
  )
}
