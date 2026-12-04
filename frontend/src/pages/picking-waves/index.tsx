import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { buildWorkspaceTabRegistrationFromPath } from '@/router/workspaceRouteMeta'
import { ResizableTable } from '@/components/shared/ResizableTable'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { OrderDetailSections } from '@/components/shared/OrderDetailSections'
import { ProductIdentitySummary } from '@/components/shared/ProductIdentitySummary'
/**
 * 批次拣货管理页
 * 路由：/picking-waves
 */
import { useCallback, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { QueryChips } from '@/components/shared/QueryChips'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import PageHeader from '@/components/shared/PageHeader'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  getWavesApi, getWaveByIdApi, startWaveApi, finishPickingApi, finishWaveApi, cancelWaveApi,
  WAVE_STATUS_LABEL, WAVE_PRIORITY_LABEL,
  type PickingWave,
} from '@/api/picking-waves'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { confirmAction } from '@/lib/confirm'
import { formatDisplayDateTime } from '@/lib/dateTime'
import type { TableColumn } from '@/types'
import { useWorkspaceStore } from '@/store/workspaceStore'
import WaveQueryDialog, { type WaveQueryValues } from './WaveQueryDialog'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { EmptyState } from '@/components/shared/EmptyState'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { ApiClientError } from '@/api/client'

function getWaveClosureCopy(wave: PickingWave | null) {
  if (!wave) {
    return {
      stageLabel: '待选择批次',
      description: '从列表打开批次详情后，可继续查看拣货、分拣进度和箱贴打印情况。',
      nextAction: '先打开具体批次',
    }
  }

  const printSummary = wave.printSummary
  if (wave.status === 5) {
    return { stageLabel: '已取消', description: '该批次已取消，不再进行出库打印。', nextAction: '如需恢复，请重新创建批次' }
  }
  if ((printSummary?.failedCount ?? 0) > 0 || (printSummary?.timeoutCount ?? 0) > 0) {
    return {
      stageLabel: '待补打',
      description: '出库箱贴存在失败或超时任务，建议先补打，再继续拣货 / 分拣 / 出库。',
      nextAction: '优先处理出库打印异常',
    }
  }
  if (wave.status === 1) {
    return { stageLabel: '待拣货', description: '批次已创建，等待仓库开始拣货。', nextAction: '安排仓库开始拣货' }
  }
  if (wave.status === 2) {
    return { stageLabel: '拣货中', description: '批次正在按路线推进，优先确认进度和卡点。', nextAction: '跟进拣货推进与异常情况' }
  }
  if (wave.status === 3) {
    return { stageLabel: '待分拣', description: '批次拣货已完成，等待后续分拣 / 复核 / 出库。', nextAction: '继续推进分拣与出库' }
  }
  if (wave.status === 4) {
    return { stageLabel: '已完成', description: '该批次已完成，仍可回看打印和任务执行情况。', nextAction: '可回看打印与执行记录' }
  }
  return { stageLabel: wave.statusName, description: '当前批次可继续查看执行与打印信息。', nextAction: '检查处理进度' }
}

const QUICK_STATUSES = [
  { value: '', label: '全部批次' },
  ...Object.entries(WAVE_STATUS_LABEL).map(([value, label]) => ({ value, label })),
]

export default function PickingWavesPage() {
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.PICKING_WAVE_MANAGE)
  const canPrint = can(PERMISSIONS.PRINT_JOB_VIEW)
  const managePermission = useRef(canManage)
  managePermission.current = canManage
  const qc = useQueryClient()
  const navigate = useNavigate()
  const addTab = useWorkspaceStore(s => s.addTab)
  const [searchParams, setSearchParams] = useWorkspaceSearchParams()
  const keyword = readStringParam(searchParams, 'keyword')
  const statusFilter = readStringParam(searchParams, 'status')
  const warehouseFilter = Number(searchParams.get('warehouseId') || '') || null
  const warehouseName = readStringParam(searchParams, 'warehouseName')
  const startDate = readStringParam(searchParams, 'startDate')
  const endDate = readStringParam(searchParams, 'endDate')
  const [queryOpen, setQueryOpen] = useState(false)
  const selectedWaveId = Number(searchParams.get('waveId') || 0) || null
  const focus = searchParams.get('focus') || ''
  const hasFilters = Boolean(keyword || statusFilter || warehouseFilter || startDate || endDate)
  const exportParams = {
    ...(keyword && { keyword }),
    ...(statusFilter && { status: statusFilter }),
    ...(warehouseFilter && { warehouseId: String(warehouseFilter) }),
    ...(startDate && { startDate }),
    ...(endDate && { endDate }),
  }

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['picking-waves', keyword, statusFilter, warehouseFilter, startDate, endDate],
    queryFn: () => getWavesApi({ keyword, page: 1, pageSize: 20, ...(statusFilter ? { status: statusFilter } : {}), ...(warehouseFilter ? { warehouseId: warehouseFilter } : {}), ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) }),
  })
  const total = data?.pagination?.total ?? 0

  const { data: detail, isLoading: detailLoading, isError: detailError, error: detailFailure, refetch: retryDetail } = useQuery({
    queryKey: ['picking-wave-detail', selectedWaveId],
    queryFn: () => getWaveByIdApi(selectedWaveId!),
    enabled: !!selectedWaveId,
  })

  function invalidate() {
    qc.invalidateQueries({ queryKey: ['picking-waves'] })
    qc.invalidateQueries({ queryKey: ['picking-wave-detail'] })
  }

  const startMut = useMutation({
    mutationFn: startWaveApi,
    onSuccess: () => { toast.success('已开始拣货'); invalidate() },
  })
  const finishPickMut = useMutation({
    mutationFn: finishPickingApi,
    onSuccess: () => { toast.success('拣货完成'); invalidate() },
  })
  const finishMut = useMutation({
    mutationFn: finishWaveApi,
    onSuccess: () => { toast.success('批次已完成'); invalidate(); closeDetail() },
  })
  const cancelMut = useMutation({
    mutationFn: cancelWaveApi,
    onSuccess: () => { toast.success('已取消'); invalidate(); closeDetail() },
  })

  // 下面 columns 依赖这两个函数，不包 useCallback 的话 columns 每次渲染都要重建
  const openWaveDetail = useCallback((wave: PickingWave, nextFocus?: string) => {
    const params = new URLSearchParams(searchParams)
    params.set('waveId', String(wave.id))
    if (nextFocus) params.set('focus', nextFocus)
    else params.delete('focus')
    setSearchParams(params)
  }, [searchParams, setSearchParams])

  function closeDetail() {
    const params = new URLSearchParams(searchParams)
    params.delete('waveId')
    params.delete('focus')
    setSearchParams(params)
  }

  const openPath = useCallback((path: string, title: string) => {
    if (canPrint && addTab({ ...buildWorkspaceTabRegistrationFromPath(path), title })) navigate(path)
  }, [canPrint, addTab, navigate])

  // ── 查询弹窗筛选值 ──
  const initialQuery = useMemo<WaveQueryValues>(() => ({
    keyword, status: statusFilter, warehouseId: warehouseFilter, warehouseName, startDate, endDate,
  }), [keyword, statusFilter, warehouseFilter, warehouseName, startDate, endDate])
  function applyQuery(v: WaveQueryValues) {
    updateParams({ keyword: v.keyword || null, status: v.status || null,
      warehouseId: v.warehouseId || null, warehouseName: v.warehouseName || null,
      startDate: v.startDate || null, endDate: v.endDate || null })
    setQueryOpen(false)
  }
  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }
  function clearAll() { updateParams({ keyword: null, status: null, warehouseId: null, warehouseName: null, startDate: null, endDate: null }) }

  const chips = [
    warehouseFilter && { key: 'warehouse', label: `仓库：${warehouseName || warehouseFilter}`, onRemove: () => updateParams({ warehouseId: null, warehouseName: null }) },
    keyword && { key: 'keyword', label: `批次号：${keyword}`, onRemove: () => updateParams({ keyword: null }) },
    statusFilter && !QUICK_STATUSES.some(option => option.value === statusFilter) && { key: 'status', label: `状态：${statusFilter}`, onRemove: () => updateParams({ status: null }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns = useMemo<TableColumn<PickingWave>[]>(() => [
    {
      key: 'waveNo',
      title: '批次号',
      width: 160,
      render: (_, row) => (
        <button type="button" className="rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1" onClick={() => openWaveDetail(row)}>
          <span className="text-doc-code">{row.waveNo}</span>
        </button>
      ),
    },
    {
      key: 'warehouseName',
      title: '仓库',
      width: 140,
      render: v => (v as string | null) ?? <span className="text-muted-foreground">—</span>,
    },
    {
      key: 'status',
      title: '状态 / 下一步',
      width: 220,
      render: (_, row) => {
        const tone = row.status === 4 ? 'success' : row.status === 5 ? 'danger' : row.status === 1 ? 'draft' : 'active'
        const copy = getWaveClosureCopy(row)
        return (
          <div className="space-y-1">
            <SoftStatusLabel label={WAVE_STATUS_LABEL[row.status]} tone={tone} />
            <p className="text-xs text-muted-foreground">{copy.nextAction}</p>
          </div>
        )
      },
    },
    {
      key: 'priority',
      title: '优先级',
      width: 80,
      render: v => WAVE_PRIORITY_LABEL[v as 1 | 2 | 3],
    },
    { key: 'taskCount', title: '任务数', width: 80, align: 'right', render: v => <span className="tabular-nums">{String(v ?? 0)}</span> },
    {
      key: 'operatorName',
      title: '拣货人',
      render: v => (v as string | null) ?? <span className="text-muted-foreground">—</span>,
    },
    {
      key: 'createdAt',
      title: '创建时间',
      width: 160,
      render: v => <span className="tabular-nums">{formatDisplayDateTime(v)}</span>,
    },
    {
      key: 'id',
      title: '操作',
      width: 180,
      render: (_, row) => (
        <TableActionsMenu
          primaryLabel="详情"
          rowLabel={row.waveNo}
          onPrimaryClick={() => openWaveDetail(row)}
          primaryVariant="outline"
          items={[
            { label: '查看打印进度', afterMenuClose: true, onClick: () => openWaveDetail(row, 'print-closure') },
            ...(canPrint ? [{ label: '打开出库补打', onClick: () => openPath(`/settings/barcode-print-query?category=outbound&keyword=${encodeURIComponent(row.waveNo)}`, '条码打印查询') }] : []),
          ]}
        />
      ),
    },
  ], [canPrint, openPath, openWaveDetail])

  const detailCopy = getWaveClosureCopy(detail ?? null)
  const detailMutating = startMut.isPending || finishPickMut.isPending || finishMut.isPending || cancelMut.isPending

  return (
    <div className="desktop-wave-page space-y-4">
      <PageHeader
        title="批次拣货"
        description="核对批次拣货、分拣与打印进度。"
        actions={
          <>
            <Button variant="outline" onClick={() => downloadExport('/export/picking-waves', exportParams).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          </>
        }
      />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label="拣货批次状态分类" value={statusFilter} options={QUICK_STATUSES}
            onChange={status => updateParams({ status: status || null })} />
        </div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={startDate} endDate={endDate}
            onClear={() => updateParams({ startDate: null, endDate: null })} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
            showClearAll={hasFilters}
          />
        </div>
      </div>

      {error instanceof ApiClientError && error.status === 403 ? (
        <EmptyState variant="no-permission" description="当前账号无权查看拣货批次。" />
      ) : isError ? <QueryErrorState error={error} onRetry={() => { void refetch() }} title="批次列表加载失败" /> : <>
        <DataTable fluid virtualized scrollLabel="拣货批次表格" columnStorageKey="picking-waves:v1" columns={columns} data={data?.list ?? []} loading={isLoading} isFetching={isFetching} rowKey="id"
          emptyState={hasFilters ? (
            <EmptyState variant="no-result" title="没有符合条件的拣货批次"
              action={<Button variant="outline" size="sm" onClick={clearAll}>清空</Button>} />
          ) : <EmptyState variant="no-data" title="暂无拣货批次" description="当前可查看的仓库还没有拣货批次。" />} />
        {!isLoading && data && <ListSummary total={total} unit="个" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}
      </>}

      <Dialog open={!!selectedWaveId} onOpenChange={v => { if (!v && !detailMutating) closeDetail() }}>
        <DialogContent className="fc-form-dialog desktop-wave-dialog max-w-6xl">
          <DialogHeader description={detailError ? '核对批次任务、执行进度与异常。'
            : detailLoading ? <span role="status">正在加载批次详情…</span>
            : detail ? <>{detailCopy.description} 下一步动作：{detailCopy.nextAction}。</>
            : '核对批次任务、执行进度与异常。'}>
            <DialogTitle>
              批次详情 — <span className="text-doc-code-strong">{detail?.waveNo ?? `#${selectedWaveId}`}</span>
            </DialogTitle>
          </DialogHeader>

          <div className="fc-form-dialog-body space-y-5 py-2">
            {detailError ? <QueryErrorState error={detailFailure} onRetry={() => { void retryDetail() }} title="批次详情加载失败" /> : detailLoading ? null : detail ? <OrderDetailSections type="wave" id={selectedWaveId || 0} initialView={focus === 'print-closure' ? 'print' : focus ? 'progress' : 'info'} printProgress={canPrint && <div className="flex justify-end"><Button size="sm" variant="outline" onClick={() => openPath(`/settings/barcode-print-query?category=outbound&keyword=${encodeURIComponent(detail?.waveNo ?? '')}`, '条码打印查询')}>打开出库补打</Button></div>}>
            <section className="desktop-wave-progress rounded-lg border border-primary/20 bg-primary/5 px-4 py-4">
              <p className="text-sm font-semibold text-foreground">当前进度：{detailCopy.stageLabel}</p>
            </section>

            {detail?.items?.length ? (
              <section className="desktop-wave-items space-y-3 rounded-lg border border-border bg-card p-4">
                <div>
                  <h3 className="text-card-title">批次商品汇总</h3>
                  <p className="text-muted-body">按商品查看应拣与已拣，快速定位缺口。</p>
                </div>
                <div className="overflow-x-auto"><ResizableTable columns={[{ key: 'product', title: '商品', width: 280 }, { key: 'totalQty', title: '应拣', width: 80, align: 'right' }, { key: 'pickedQty', title: '已拣', width: 80, align: 'right' }]} columnStorageKey="picking-wave-items-summary" minWidth={440}>
                  <tbody className="divide-y divide-border">
                    {detail.items.map(item => (
                      <tr key={item.id}>
                        <td className="px-3 py-2"><ProductIdentitySummary product={item} /></td>
                        <td className="px-3 py-2 text-right tabular-nums">{item.totalQty}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{item.pickedQty}</td>
                      </tr>
                    ))}
                  </tbody>
                </ResizableTable></div>
              </section>
            ) : null}
            </OrderDetailSections> : null}
          </div>

          <DialogFooter className="gap-2">
            {canManage && !detailError && detail && [1, 2, 3].includes(detail.status) ? (
              <Button
                variant="destructive"
                className="mr-auto"
                loading={cancelMut.isPending}
                onClick={() => confirmAction({
                  title: '取消批次',
                  description: `确定取消批次「${detail.waveNo}」吗？此操作不可随意撤销。`,
                  variant: 'destructive',
                  confirmText: '取消批次',
                  onConfirm: () => { if (managePermission.current) cancelMut.mutate(detail.id) },
                })}
                disabled={detailMutating}
              >
                {cancelMut.isPending ? '取消中…' : '取消'}
              </Button>
            ) : null}
            <Button variant="outline" onClick={closeDetail} disabled={detailMutating}>关闭</Button>
            {canManage && !detailError && detail?.status === 1 ? <Button loading={startMut.isPending} onClick={() => startMut.mutate(detail.id)} disabled={detailMutating}>{startMut.isPending ? '提交中…' : '开始拣货'}</Button> : null}
            {canManage && !detailError && detail?.status === 2 ? <Button loading={finishPickMut.isPending} onClick={() => finishPickMut.mutate(detail.id)} disabled={detailMutating}>{finishPickMut.isPending ? '提交中…' : '完成拣货'}</Button> : null}
            {canManage && !detailError && detail?.status === 3 ? <Button loading={finishMut.isPending} onClick={() => finishMut.mutate(detail.id)} disabled={detailMutating}>{finishMut.isPending ? '提交中…' : '完成批次'}</Button> : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <WaveQueryDialog
        open={queryOpen}
        initial={initialQuery}
        // 本页默认与重置均不限制日期（见 AGENTS.md 第 9 节），显式声明以免 EMPTY 变化时行为漂移
        resetValues={{ startDate: '', endDate: '' }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
