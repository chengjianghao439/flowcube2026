/**
 * PDA 分拣格明细页
 * 路由：/pda/sort/bin/:binId
 *
 * 从「分拣作业」点击分拣格进入：
 * 展示该分拣格的未取货明细、已拿货未放入分拣格的明细（含拣货人）以及已放入分拣格的明细。
 */
import { useNetworkStatus } from '@/hooks/useNetworkStatus'
import { pdaWorkRead } from '@/hooks/usePdaWorkResume'
import { aggregateUnitTotals, formatUnitTotalsCompact, formatQtyWithUnit } from '@/lib/unitSummary'
import { useState } from 'react'
import { usePdaWriteAccess } from '@/hooks/usePdaWriteAccess'
import { PERMISSIONS } from '@/lib/permission-codes'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { CheckCircle2, ClipboardList, Clock, User } from 'lucide-react'
import { getSortingBinDetailApi } from '@/api/sorting-bins'
import { BIN_CODE_NOTICE, needsBinCodeReview } from '@/lib/sortingBinCode'
import PdaHeader, { PdaRefreshButton } from '@/components/pda/PdaHeader'
import PdaCard from '@/components/pda/PdaCard'
import PdaBottomBar from '@/components/pda/PdaBottomBar'
import PdaProductIdentity from '@/components/pda/PdaProductIdentity'
import PdaSegmentedControl from '@/components/pda/PdaSegmentedControl'
import { PdaEmptyCard, PdaLoading, PdaQueryError } from '@/components/pda/PdaEmptyState'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Button } from '@/components/ui/button'
import { WT_STATUS, WT_STATUS_TONE } from '@/constants/warehouseTaskStatus'
import { qty as formatQty } from '@/lib/format'

type SectionTab = 'all' | 'unpicked' | 'pending' | 'sorted'

function formatShortTime(value: string | null | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export default function PdaSortBinDetailPage() {
  const navigate = useNavigate()
  const canSort = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_SORT)
  const canCheck = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_CHECK)
  const canPack = usePdaWriteAccess(PERMISSIONS.WAREHOUSE_TASK_PACK)
  const { binId: rawBinId } = useParams<{ binId: string }>()
  const binId = Number(rawBinId) || 0
  const isOnline = useNetworkStatus() === 'online'

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pda-sorting-bin-detail', binId],
    queryFn: () => getSortingBinDetailApi(binId),
    enabled: binId > 0,
    refetchOnMount: 'always',
    ...pdaWorkRead,
    refetchInterval: isOnline && binId > 0 ? 15_000 : false,
  })

  const bin = data?.bin
  const reviewCode = bin && needsBinCodeReview(bin.code)
  // 读取失败时 TanStack Query 仍保留上次数据，旧任务不能继续提供跳转。
  const task = isError ? undefined : data?.task
  const summary = isError ? undefined : data?.summary
  const [selection, setSelection] = useState({
    binId, taskId: data?.task?.id, tab: 'all' as SectionTab, changed: false,
  })
  const currentId = data?.task?.id
  if (selection.binId !== binId || (data && !isError && selection.taskId !== currentId)) {
    setSelection({
      binId, taskId: currentId, tab: 'all',
      changed: selection.binId === binId && !!selection.taskId && !!currentId,
    })
  }
  const { tab, changed } = selection
  const items = data?.orderItems ?? []
  const unpickedItems = items.filter(i => Number(i.unpickedQty || 0) > 0)
  const sortedRecords = data?.sortedRecords ?? []
  const pendingSortRecords = data?.pendingSortRecords ?? []

  const units = new Set(items.map(item => item.unit?.trim()))
  function quantityByUnit(key: 'requiredQty' | 'unpickedQty' | 'pendingSortQty' | 'sortedQty', total: number) {
    if (units.size <= 1) return formatQtyWithUnit(total, items[0]?.unit)
    const totals = aggregateUnitTotals(items.map(item => ({ unit: item.unit, qty: item[key] })))
    return formatUnitTotalsCompact(totals, total) || formatQty(total)
  }

  const showUnpicked = tab === 'all' || tab === 'unpicked'
  const showPending = tab === 'all' || tab === 'pending'
  const showSorted = tab === 'all' || tab === 'sorted'

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <PdaHeader
        title={bin ? `分拣格 ${bin.code}` : '分拣格明细'}
        subtitle={isError ? '进度待核对' : task ? task.customerName : reviewCode ? '格号待核对' : bin ? '空闲' : undefined}
        backLabel="← 分拣复核"
        onBack={() => navigate('/pda/sort')}
        progress={task && summary && units.size <= 1 && summary.totalRequired > 0 ? {
          current: summary.totalSorted,
          total: summary.totalRequired,
          label: '入格进度',
        } : undefined}
        right={<PdaRefreshButton loading={isFetching} onRefresh={() => refetch()} />}
      />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-md px-4 py-3.5 space-y-3.5">
          {isLoading && <PdaLoading className="h-32" />}
          {isError && <PdaQueryError onRetry={() => { void refetch() }} />}

          {!isLoading && !isError && reviewCode && (
            <p role="status" className="text-sm text-warning-ink">{BIN_CODE_NOTICE}该格暂不参与新分配。</p>
          )}
          {!isLoading && !isError && data && !task && (
            <PdaEmptyCard
              icon={<ClipboardList className="h-12 w-12 text-muted-foreground" />}
              title={reviewCode ? '格号待核对' : `分拣格 ${bin?.code ?? ''} 当前空闲`}
              description={reviewCode ? '请联系主管核对格位与现场标签，避免与其他格号混用。' : '有待分拣订单分配到该格后，可在此查看未取货、待入格（含拣货人）与已入格货品'}
            />
          )}

          {!isLoading && !isError && data && task && summary && (
            <>
              {changed && (
                <p role="status" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
                  此分拣格已更换任务，请核对单号和实物。
                </p>
              )}
              {/* 订单与分拣格概况 */}
              <PdaCard className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-mono text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                        {task.saleOrderNo ? `销售单 ${task.saleOrderNo}` : task.taskNo}
                      </p>
                      {task.priority === 1 && <SoftStatusLabel label="加急" tone="danger" />}
                    </div>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {[task.saleOrderNo && task.taskNo, task.warehouseName].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <SoftStatusLabel
                    label={task.statusName}
                    tone={WT_STATUS_TONE[String(task.status) as keyof typeof WT_STATUS_TONE] ?? 'draft'}
                    className="shrink-0"
                  />
                </div>

                <div className={`grid ${units.size > 1 ? 'grid-cols-2' : 'grid-cols-4'} gap-1.5 rounded-xl bg-muted/40 px-1.5 py-2 text-center tabular-nums [overflow-wrap:anywhere]`}>
                  <div>
                    <p className="text-xs text-muted-foreground">未取货</p>
                    <p className={`mt-0.5 text-sm font-semibold ${summary.totalUnpicked > 0 ? 'text-foreground' : 'text-muted-foreground'}`}>
                      {quantityByUnit('unpickedQty', summary.totalUnpicked)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">待入格</p>
                    <p className={`mt-0.5 text-sm font-semibold ${summary.totalPendingSort > 0 ? 'text-warning-ink' : 'text-muted-foreground'}`}>
                      {quantityByUnit('pendingSortQty', summary.totalPendingSort)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">已入格</p>
                    <p className={`mt-0.5 text-sm font-semibold ${summary.totalSorted >= summary.totalRequired && summary.totalRequired > 0 ? 'text-success-ink' : 'text-primary'}`}>
                      {quantityByUnit('sortedQty', summary.totalSorted)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-muted-foreground">总需</p>
                    <p className="mt-0.5 text-sm font-semibold text-foreground">{quantityByUnit('requiredQty', summary.totalRequired)}</p>
                  </div>
                </div>
              </PdaCard>

              {/* 视图筛选 */}
              <PdaSegmentedControl
                value={tab}
                onChange={next => setSelection({ ...selection, tab: next, changed: false })}
                ariaLabel="分拣格明细分类"
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'unpicked', label: <>未取货 <span className="block text-xs tabular-nums">{unpickedItems.length} 种</span></> },
                  { value: 'pending', label: <>待入格 <span className="block text-xs tabular-nums">{pendingSortRecords.length} 笔</span></> },
                  { value: 'sorted', label: <>已入格 <span className="block text-xs tabular-nums">{sortedRecords.length} 笔</span></> },
                ]}
              />

              {/* ① 未取货明细 */}
              {showUnpicked && (
                <section className="space-y-1.5" aria-label="未取货明细">
                  <div className="flex items-center justify-between px-1">
                    <p className="text-xs font-semibold text-foreground">未取货明细</p>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {unpickedItems.length} 种 · 共 {quantityByUnit('unpickedQty', summary.totalUnpicked)}
                    </span>
                  </div>
                  {unpickedItems.length === 0 ? (
                    <div className="rounded-2xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
                      全部商品已取货
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border/60">
                      {unpickedItems.map((item) => (
                        <div key={item.itemId} className="p-3.5 space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <PdaProductIdentity code={item.productCode} name={item.productName} view="detail" />
                              {(item.articleNumber || item.spec || item.color) && (
                                <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                  {[item.articleNumber, item.spec, item.color].filter(Boolean).join(' / ')}
                                </p>
                              )}
                            </div>
                            <span className="shrink-0 rounded-label bg-destructive/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-destructive-ink">
                              未取货 {formatQty(item.unpickedQty)} {item.unit}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs tabular-nums text-muted-foreground">
                            <span>已拣 {formatQty(item.pickedQty)} {item.unit}</span>
                            <span>共需 {formatQty(item.requiredQty)} {item.unit}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* ② 已拿货未放入分拣格（含拣货人） */}
              {showPending && (
                <section className="space-y-1.5" aria-label="已拿货未放入分拣格">
                  <div className="flex items-center justify-between px-1">
                    <p className="text-xs font-semibold text-warning-ink">已拿货未放入分拣格</p>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {pendingSortRecords.length} 笔 · 共 {quantityByUnit('pendingSortQty', summary.totalPendingSort)}
                    </span>
                  </div>
                  {pendingSortRecords.length === 0 ? (
                    <div className="rounded-2xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
                      暂无已拿货未入格的货品
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-2xl border border-warning/35 bg-card divide-y divide-border/60">
                      {pendingSortRecords.map((rec, idx) => (
                        <div key={`${rec.itemId}-${rec.containerId ?? idx}`} className="p-3.5 space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <PdaProductIdentity code={rec.productCode} name={rec.productName} view="detail" />
                              {(rec.articleNumber || rec.spec || rec.color) && (
                                <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                  {[rec.articleNumber, rec.spec, rec.color].filter(Boolean).join(' / ')}
                                </p>
                              )}
                            </div>
                            <span className="shrink-0 rounded-label bg-warning/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-warning-ink">
                              待入格 {formatQty(rec.qty)} {rec.unit}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                            <span className="inline-flex items-center gap-1 font-medium text-foreground">
                              <User className="h-3.5 w-3.5 shrink-0 text-warning-ink" aria-hidden="true" />
                              拣货人：{rec.pickerName}
                            </span>
                            {rec.barcode && (
                              <span className="font-mono text-muted-foreground [overflow-wrap:anywhere]">
                                {rec.isPickLabel ? '取货码' : '整箱'} {rec.barcode}
                              </span>
                            )}
                            {rec.pickedAt && (
                              <span className="inline-flex items-center gap-1 tabular-nums text-muted-foreground">
                                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                                {formatShortTime(rec.pickedAt)}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* ② 已放入分拣格明细 */}
              {showSorted && (
                <section className="space-y-1.5" aria-label="已放入分拣格明细">
                  <div className="flex items-center justify-between px-1">
                    <p className="text-xs font-semibold text-success-ink">已放入分拣格</p>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {sortedRecords.length} 笔 · 共 {quantityByUnit('sortedQty', summary.totalSorted)}
                    </span>
                  </div>
                  {sortedRecords.length === 0 ? (
                    <div className="rounded-2xl border border-border bg-card px-3.5 py-3 text-xs text-muted-foreground">
                      暂未放入任何货品
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-2xl border border-border bg-card divide-y divide-border/60">
                      {sortedRecords.map((rec) => (
                        <div key={rec.id} className="p-3.5 space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <PdaProductIdentity code={rec.productCode} name={rec.productName} view="detail" />
                              {(rec.articleNumber || rec.spec || rec.color) && (
                                <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                  {[rec.articleNumber, rec.spec, rec.color].filter(Boolean).join(' / ')}
                                </p>
                              )}
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-label bg-success/10 px-2 py-0.5 text-xs font-semibold tabular-nums text-success-ink">
                              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                              {formatQty(rec.qty)} {rec.unit}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                            {rec.barcode ? (
                              <span className="font-mono [overflow-wrap:anywhere]">
                                {rec.isPickLabel ? '取货码' : '整箱'} {rec.barcode}
                              </span>
                            ) : rec.isLegacyProductSort ? (
                              <span>按商品条码入格</span>
                            ) : null}
                            {rec.pickerName && <span>拣货人：{rec.pickerName}</span>}
                            {rec.sorterName && <span>分拣人：{rec.sorterName}</span>}
                            {rec.sortedAt && <span className="tabular-nums">{formatShortTime(rec.sortedAt)}</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {task && (task.status === WT_STATUS.PICKING || task.status === WT_STATUS.SORTING || task.status === WT_STATUS.CHECKING || task.status === WT_STATUS.PACKING) && (
        <PdaBottomBar>
          {(task.status === WT_STATUS.PICKING || task.status === WT_STATUS.SORTING) ? (
            <Button size="pda" className="w-full" onClick={() => navigate('/pda/sort?mode=sort')}>
              {canSort ? '去分拣入格' : '查看分拣进度'} →
            </Button>
          ) : task.status === WT_STATUS.CHECKING ? (
            <Button size="pda" className="w-full" onClick={() => navigate(`/pda/sort?mode=check&taskId=${task.id}`)}>
              {canCheck ? '去复核确认' : '查看复核进度'} →
            </Button>
          ) : (
            <Button size="pda" className="w-full" onClick={() => navigate(`/pda/pack/${task.id}`)}>
              {canPack ? '去打包本单' : '查看装箱进度'} →
            </Button>
          )}
        </PdaBottomBar>
      )}
    </div>
  )
}
