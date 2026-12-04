import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { useWorkspaceSearchParams } from '@/hooks/useWorkspaceSearchParams'
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab'
import { useEffect, useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import DataTable from '@/components/shared/DataTable'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import ListSummary from '@/components/shared/ListSummary'
import { Button } from '@/components/ui/button'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import type { StatusTone } from '@/lib/statusTone'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { getAllOpLogsApi, clearLogsApi } from '@/api/oplogs'
import { usePermission } from '@/hooks/usePermission'
import { useAuthStore } from '@/store/authStore'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { formatDisplayDateTime, defaultRangeYmds } from '@/lib/dateTime'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import {
  OPERATION_LOG_MODULE_OPTIONS,
  formatApiPath,
  formatHttpMethod,
  formatModuleName,
  formatOperationResult,
  formatOperator,
  getStatusTone,
  isSensitivePath,
  type OperationLogStatusTone,
} from '@/utils/operationLogFormatters'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import OpLogQueryDialog, { type OpLogQueryValues } from './OpLogQueryDialog'
import type { OpLog } from '@/api/oplogs'
import type { TableColumn } from '@/types'
import { PERMISSIONS } from '@/lib/permission-codes'

/** 默认筛选的天数窗口（最近一周，含今天），口径与单据列表一致 */
const DEFAULT_RANGE_DAYS = 7

/** 日志结果 tone → 全站统一状态 tone（`@/lib/statusTone`） */
const RESULT_TONE: Record<OperationLogStatusTone, StatusTone> = {
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  neutral: 'draft',
}

function formatRequestBody(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return trimmed
    }
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function RawValue({ value }: { value: unknown }) {
  const text = value == null || value === '' ? '—' : String(value)
  return <span className="break-all font-mono text-xs text-foreground">{text}</span>
}

function DetailRow({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="fc-detail-row">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0"><RawValue value={value} /></dd>
    </div>
  )
}

export default function OpLogsPage() {
  const { can } = usePermission()
  const qc = useQueryClient()
  const active = useActiveWorkspaceTab()
  const [searchParams, setSearchParams] = useWorkspaceSearchParams()
  const [queryOpen, setQueryOpen] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const [detailId, setDetailId] = useState<number | null>(null)

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const keyword   = readStringParam(searchParams, 'keyword')
  const module    = readStringParam(searchParams, 'module')
  const startDate = readStringParam(searchParams, 'startDate')
  const endDate   = readStringParam(searchParams, 'endDate')

  // 默认窗口在「构造查询参数处」兜底：不依赖那个只跑一次的 effect，首次打开与切回已挂载页签范围一致。
  // 操作日志是全站增长最快的表（每次写操作一条），没有窗口时首屏要串行拉全表。
  const rangeAll = searchParams.get('range') === 'all'
  const defaultRange = useMemo(() => defaultRangeYmds(DEFAULT_RANGE_DAYS), [])
  const effectiveStartDate = startDate || (rangeAll ? '' : defaultRange.start)
  const effectiveEndDate = endDate || (rangeAll ? '' : defaultRange.end)

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['oplogs', { keyword, module, effectiveStartDate, effectiveEndDate }],
    queryFn: ({ signal }) => getAllOpLogsApi({ keyword, module, startDate: effectiveStartDate, endDate: effectiveEndDate }, signal),
    enabled: active,
    subscribed: active,
  })
  // 详情保留原日志ID上下文，但只展示当前成功列表里同一条日志。
  const detail = isError ? undefined : data?.list.find(row => row.id === detailId)
  const total = data?.pagination?.total ?? 0
  const clear = useMutation({ mutationFn: clearLogsApi, onSuccess: () => qc.invalidateQueries({ queryKey: ['oplogs'] }) })

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  // 首次打开：把默认窗口写进 URL（便于分享与回看）。真正的筛选兜底在构造查询处。
  useEffect(() => {
    if (!startDate && !endDate && searchParams.get('range') !== 'all') {
      setSearchParams(upsertSearchParams(searchParams, { startDate: defaultRange.start, endDate: defaultRange.end }), { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 查询弹窗初始值：日期用「当前实际生效」的范围（含默认窗口），用户打开就能看见
  const initialQuery: OpLogQueryValues = { keyword, module, startDate: effectiveStartDate, endDate: effectiveEndDate }

  function applyQuery(v: OpLogQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      module: v.module || null,
      startDate: v.startDate || null,
      endDate: v.endDate || null,
      // 弹窗里清空日期＝明确要看全部；设了日期则清掉 range 标记
      range: (!v.startDate && !v.endDate) ? 'all' : null,
    });
    setQueryOpen(false)
  }

  function clearAll() {
    updateParams({ keyword: null, module: null, startDate: null, endDate: null, range: 'all' });
  }

  // 导出参数（与列表当前筛选保持一致，含默认窗口）
  const exportParams = {
    hideDevelopment: '1',
    hidePrintPolling: '1',
    ...(keyword ? { keyword } : {}),
    ...(module ? { module } : {}),
    ...(effectiveStartDate ? { startDate: effectiveStartDate } : {}),
    ...(effectiveEndDate ? { endDate: effectiveEndDate } : {}),
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => updateParams({ keyword: null }) },
    module && { key: 'module', label: `模块：${OPERATION_LOG_MODULE_OPTIONS.find(o => o.value === module)?.label ?? module}`, onRemove: () => updateParams({ module: null }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<OpLog>[] = [
    { key: 'createdAt', title: '时间', width: 160, render: (v) => <span className="tabular-nums">{formatDisplayDateTime(v)}</span> },
    { key: 'userName', title: '操作人', width: 120, render: (v) => formatOperator(v) },
    {
      key: 'method',
      title: '操作类型',
      width: 100,
      render: (v) => <SoftStatusLabel label={formatHttpMethod(v)} tone="info" />,
    },
    { key: 'module', title: '业务模块', width: 110, render: (v) => formatModuleName(v) },
    {
      key: 'path',
      title: '操作内容',
      render: (v, row) => (
        <span className={isSensitivePath(v) ? 'font-medium text-warning-ink' : undefined}>
          {formatApiPath(v, row.method, row.statusCode)}
        </span>
      ),
    },
    {
      key: 'statusCode',
      title: '结果',
      width: 130,
      render: (v, row) => {
        const tone = getStatusTone(v)
        return <SoftStatusLabel label={formatOperationResult(row.path, v)} tone={RESULT_TONE[tone]} />
      },
    },
    { key: 'ip', title: '来源 IP', width: 130, render: v => <span className="tabular-nums">{v ? String(v) : '—'}</span> },
    {
      key: 'actions',
      title: '操作',
      width: 100,
      render: (_, row) => (
        <TableActionsMenu primaryLabel="详情" rowLabel={`日志 #${row.id}`} primaryVariant="outline" onPrimaryClick={() => setDetailId(row.id)} items={[]} />
      ),
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader title="操作日志"
        description={!isError && !isLoading && data?.truncated ? <span role="status">已加载 {data.list.length.toLocaleString()} 条，匹配 {total.toLocaleString()} 条，请缩小查询范围。</span> : '按操作人、时间与单据追踪变更。'}  actions={
        <>
          <Button variant="outline" onClick={() => downloadExport('/export/oplogs', exportParams).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {can(PERMISSIONS.AUDIT_LOG_CLEAR) && (useAuthStore.getState().user == null || Number(useAuthStore.getState().user?.roleId) === 1) ? <Button variant="outline" className="border-destructive/30 text-destructive-ink hover:bg-destructive/5 hover:text-destructive-ink" onClick={() => setClearConfirm(true)}>清理旧日志</Button> : undefined}
        </>
      } />
      <div className="flex flex-wrap items-center gap-2" aria-label="已应用筛选">
        <AppliedDateRange label="操作日期" startDate={effectiveStartDate} endDate={effectiveEndDate}
          onClear={() => updateParams({ startDate: null, endDate: null, range: 'all' })} />
        <QueryChips
          inline
          chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
          onClearAll={clearAll}
          showClearAll={chips.length > 0 || Boolean(effectiveStartDate || effectiveEndDate)}
        />
      </div>
      {isError ? <QueryErrorState error={error} onRetry={() => { void refetch() }} /> : <>
        <DataTable fluid virtualized scrollLabel="操作日志表格" columnStorageKey="oplogs:v1" preserveFocus retainFocusedRow={detailId !== null} columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching} />

        {!isLoading && data && !data.truncated && <ListSummary total={total} unit="条" />}
      </>}
      <ConfirmDialog
        open={clearConfirm}
        title="清理旧日志"
        description="确认清理创建时间超过 30 天的操作日志？该操作不可撤销。"
        variant="destructive"
        confirmText="清理"
        loading={clear.isPending}
        onConfirm={() => { clear.mutate(undefined, { onSettled: () => setClearConfirm(false) }) }}
        onCancel={() => { if (!clear.isPending) setClearConfirm(false) }}
      />
      <Dialog open={!!detail} onOpenChange={open => { if (!open) setDetailId(null) }}>
        <DialogContent className="fc-audit-detail max-w-4xl max-h-[90vh]">
          <DialogHeader className="fc-audit-detail-header">
            <DialogTitle>操作日志详情</DialogTitle>
          </DialogHeader>
          {detail && (
            <div className="fc-audit-detail-body min-h-0 space-y-4 overflow-y-auto">
              <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <SoftStatusLabel label={formatHttpMethod(detail.method)} tone="info" />
                  <SoftStatusLabel
                    label={formatOperationResult(detail.path, detail.statusCode)}
                    tone={RESULT_TONE[getStatusTone(detail.statusCode)]}
                  />
                  {isSensitivePath(detail.path) && (
                    <SoftStatusLabel label="敏感路径探测" tone="warning" />
                  )}
                </div>
                <p className="mt-2 text-sm text-muted-foreground">
                  {formatOperator(detail.userName)} · {formatModuleName(detail.module)} · {formatApiPath(detail.path, detail.method, detail.statusCode)}
                </p>
              </div>

              <dl className="fc-detail-list">
                <DetailRow label="请求方式" value={detail.method} />
                <DetailRow label="访问地址" value={detail.path} />
                <DetailRow label="状态码" value={detail.statusCode ?? '待确认'} />
                <DetailRow label="业务模块" value={detail.module} />
                <DetailRow label="操作人" value={detail.userName} />
                <DetailRow label="来源 IP" value={detail.ip} />
                <DetailRow label="用户 ID" value={detail.userId} />
                <DetailRow label="时间" value={formatDisplayDateTime(detail.createdAt)} />
                <DetailRow label="日志 ID" value={detail.id} />
                <div className="fc-detail-row">
                  <dt className="text-xs text-muted-foreground">请求内容</dt>
                  <dd className="min-w-0">
                    {(() => {
                      const formatted = formatRequestBody(detail.requestBody)
                      if (!formatted) return <span className="font-mono text-xs text-muted-foreground">—</span>
                      return (
                        <div className="space-y-1.5">
                          <div className="flex justify-end">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 px-2 text-xs text-muted-foreground"
                              onClick={() => {
                                void navigator.clipboard?.writeText(formatted).then(
                                  () => toast.success('已复制请求内容'),
                                  () => toast.error('复制失败'),
                                )
                              }}
                            >
                              复制
                            </Button>
                          </div>
                          <pre className="max-h-60 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-5 text-foreground whitespace-pre-wrap break-all">
                            {formatted}
                          </pre>
                        </div>
                      )
                    })()}
                  </dd>
                </div>
              </dl>
            </div>
          )}
          <DialogFooter className="fc-dialog-footer">
            <Button type="button" variant="outline" onClick={() => setDetailId(null)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <OpLogQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: defaultRange.start, endDate: defaultRange.end }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
