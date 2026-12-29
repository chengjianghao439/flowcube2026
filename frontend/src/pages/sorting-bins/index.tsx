import { FormField } from '@/components/shared/FormField'
import { SecondaryActions } from '@/components/shared/CompactDisclosure'
/**
 * 分拣格管理页
 * 路由：/sorting-bins
 */
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import PageHeader from '@/components/shared/PageHeader'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { toast } from '@/lib/toast'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { Label } from '@/components/ui/label'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import {
  getSortingBinsApi, createSortingBinApi, batchCreateSortingBinsApi,
  deleteSortingBinApi, updateSortingBinApi,
  printSortingBinLabelApi, printSortingBinLabelsApi,
} from '@/api/sorting-bins'
import type { SortingBin } from '@/api/sorting-bins'
import { printQueueFeedback, triggerPrintPoll } from '@/lib/printQueue'
import type { TableColumn } from '@/types'
import TableActionsMenu from '@/components/shared/TableActionsMenu'
import SortingBinQueryDialog, { type SortingBinQueryValues } from './SortingBinQueryDialog'
import { SORTING_BIN_STATUS_TONE, SORTING_BIN_STATUS_LABEL } from './constants'
import BaseCrudPage from '@/components/shared/BaseCrudPage'
import { downloadExport } from '@/lib/exportDownload'
import { QueryChips } from '@/components/shared/QueryChips'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import AssignSortingBinDialog from './AssignSortingBinDialog'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { readSortingBinHandoff } from './handoff'
import { createRelease, releaseAndCheck, ReleaseUnconfirmed, type ReleaseTarget } from './release'
import { canAssignSortingBin, needsBinCodeReview } from '@/lib/sortingBinCode'

// ─── 批量创建弹窗 ─────────────────────────────────────────────────────────────
function BatchDialog({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const [warehouseId, setWarehouseId] = useState('')
  const [prefix, setPrefix]           = useState('A')
  const [from, setFrom]               = useState('1')
  const [to, setTo]                   = useState('10')

  const mut = useMutation({
    mutationFn: () => batchCreateSortingBinsApi({ warehouseId: +warehouseId, prefix, from: +from, to: +to }),
    onSuccess: (res) => {
      toast.success(`已创建 ${res?.length ?? 0} 个分拣格`)
      onSuccess(); onClose()
    },
  })

  const preview = prefix && from && to
    ? `${prefix}${String(+from).padStart(2,'0')} ~ ${prefix}${String(+to).padStart(2,'0')}`
    : ''

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !mut.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-2xl">
        <DialogHeader><DialogTitle>批量创建分拣格</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-4">
          <div>
            <Label htmlFor="sorting-batch-warehouse">仓库</Label>
            <WarehouseSelect
              id="sorting-batch-warehouse"
              className="mt-1"
              value={warehouseId ? Number(warehouseId) : null}
              onChange={id => setWarehouseId(id ? String(id) : '')}
              placeholder="选择仓库"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><Label htmlFor="sorting-batch-prefix">前缀</Label><Input id="sorting-batch-prefix" className="mt-1" placeholder="A" value={prefix} onChange={e => setPrefix(e.target.value.toUpperCase())} maxLength={5} /></div>
            <div><Label htmlFor="sorting-batch-from">起始序号</Label><Input id="sorting-batch-from" className="mt-1" type="number" min={1} value={from} onChange={e => setFrom(e.target.value)} /></div>
            <div><Label htmlFor="sorting-batch-to">结束序号</Label><Input id="sorting-batch-to" className="mt-1" type="number" min={1} value={to} onChange={e => setTo(e.target.value)} /></div>
          </div>
          {preview && <p className="text-sm text-muted-foreground">将创建：<span className="font-mono tabular-nums">{preview}</span></p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>取消</Button>
          <Button loading={mut.isPending} disabled={!warehouseId || !prefix || !from || !to || mut.isPending} onClick={() => mut.mutate()}>{mut.isPending ? '创建中…' : '批量创建'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 批量打印分拣格条码弹窗 ───────────────────────────────────────────────────
function currentPrintList(
  latest: {status: string; fetchStatus: string; isInvalidated: boolean; data?: SortingBin[]} | undefined,
  shown: SortingBin[] | undefined,
) {
  return !!shown && latest?.status === 'success' && !latest.isInvalidated
    && latest.fetchStatus === 'idle' && latest.data === shown
}

function retainPrintSelection(selected: SortingBin[], bins: SortingBin[]) {
  const live = new Map(bins.slice(0, 100).map(b => [b.id, b]))
  return selected.filter(b => {
    const row = live.get(b.id)
    return row != null && row.warehouseId === b.warehouseId && row.code === b.code
  })
}

function confirmedPrintIds(selected: SortingBin[], bins: SortingBin[], isCurrent: boolean) {
  const remaining = retainPrintSelection(selected, bins)
  if (!isCurrent || !remaining.length || remaining.length !== selected.length) {
    throw new Error('分拣格列表已变化，请刷新列表并核对勾选后重新确认')
  }
  return remaining.map(b => b.id)
}

function BatchPrintDialog({
  bins,
  ready,
  failed,
  isCurrent,
  onClose,
}: {
  bins: SortingBin[]
  ready: boolean
  failed: boolean
  isCurrent: () => boolean
  onClose: () => void
}) {
  const capped = bins.slice(0, 100)
  const [selection, setSelection] = useState(() => capped)
  // 保留仍在当前列表中的原选择。不重选取消过的格，新格或变化后的编号须重新勾选。
  const retained = retainPrintSelection(selection, capped)
  if (ready && retained.length < selection.length) setSelection(retained)
  const selectedIds = retained.map(b => b.id)
  const mut = useMutation({
    mutationFn: (chosen: SortingBin[]) =>
      printSortingBinLabelsApi(confirmedPrintIds(chosen, bins, ready && isCurrent())),
    onSuccess: (res) => {
      if (!res) return
      if (res.queuedCount === 0) {
        toast.warning(res.replayed
          ? '原批次未入队，本次没有送印。请核对打印机绑定，确认后重新提交'
          : '未绑定可用标签打印机，请先在「设置 → 打印机管理」绑定')
        return
      }
      if (res.replayed) {
        toast.warning('已查到原批次，本次没有重新送印。已入队 ' + res.queuedCount + ' 格，跳过 ' + res.unprintableCount + ' 格，请核对出纸情况')
        onClose()
        return
      }
      triggerPrintPoll()
      const fb = printQueueFeedback(res.dispatchHint)
      if (res.unprintableCount > 0) {
        toast.warning(`已提交 ${res.queuedCount} 个分拣格条码，${res.unprintableCount} 个因仓库未绑定打印机跳过`)
      } else if (fb.level === 'warning') {
        toast.warning(`已提交 ${res.queuedCount} 个分拣格条码（${fb.message}）`)
      } else {
        toast.success(`已提交 ${res.queuedCount} 个分拣格条码打印`)
      }
      onClose()
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '批量打印失败'),
  })

  const allSelected = capped.length > 0 && selectedIds.length === capped.length

  function toggleOne(bin: SortingBin) {
    setSelection(prev => prev.some(b => b.id === bin.id) ? prev.filter(b => b.id !== bin.id) : [...prev, bin])
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !mut.isPending) onClose() }}>
      <DialogContent className="fc-form-dialog max-w-2xl">
        <DialogHeader description="按当前列表勾选需要贴格的分拣格，将生成 75×50mm Code128 条码供 PDA 分拣与复核扫码。">
          <DialogTitle>批量打印分拣格条码</DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body space-y-3">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              已选 <span aria-live="polite" className="font-medium text-foreground tabular-nums">{selectedIds.length}</span> / {capped.length} 个
              {bins.length > 100 ? '（单次最多 100 个，可先按仓库筛选）' : ''}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!ready || mut.isPending || capped.length === 0}
              onClick={() => setSelection(allSelected ? [] : capped)}
            >
              {allSelected ? '全部取消' : '全选'}
            </Button>
          </div>
          {!ready && (
            <p role="status" className="text-sm text-muted-foreground">
              {failed ? '分拣格列表读取失败，请关闭后重新查询' : '正在核对最新格位，请稍候'}
            </p>
          )}
          {capped.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">当前筛选下暂无可打印的分拣格</p>
          ) : (
            <div className="grid min-w-0 max-h-72 grid-cols-1 gap-2 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2">
              {capped.map((b) => {
                const active = selectedIds.includes(b.id)
                return (
                  <Button
                    key={b.id}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    aria-pressed={active}
                    disabled={!ready || mut.isPending}
                    className="h-auto min-h-11 w-full min-w-0 flex-col items-start gap-1 whitespace-normal px-3 py-2 text-left"
                    onClick={() => toggleOne(b)}
                  >
                    <span className="min-w-0 w-full break-all font-mono">{b.code}</span>
                    {b.warehouseName && <span className="min-w-0 w-full text-xs [overflow-wrap:anywhere]">{b.warehouseName}</span>}
                  </Button>
                )
              })}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>取消</Button>
          <Button loading={mut.isPending} disabled={!ready || selectedIds.length === 0 || mut.isPending} onClick={() => mut.mutate(retained)}>
            {mut.isPending ? '提交中…' : `确认打印（${selectedIds.length}）`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ─── 主页面 ───────────────────────────────────────────────────────────────────
export default function SortingBinsPage() {
  const { can } = usePermission()
  const path = useContext(TabPathContext)
  const active = useSectionActive()
  const context = readSortingBinHandoff(path)
  const [handoffOpen, setHandoffOpen] = useState(false)
  const [normalOpen, setNormalOpen] = useState(false)
  const canAssign = can(PERMISSIONS.WAREHOUSE_TASK_ASSIGN)
  const canView = can(PERMISSIONS.SORTING_BIN_VIEW)
  const handoffNotice = context === 'invalid' || (context && !canAssign) ? <>
    {context === 'invalid' && <span role="alert">交接信息无效，请返回订单重新进入分拣格分配。 </span>}
    {context && !canAssign && <span role="alert">没有分配仓库任务的权限，请联系主管处理。</span>}
  </> : undefined
  useEffect(() => {
    const latest = readSortingBinHandoff(path)
    setHandoffOpen(active && latest !== null && latest !== 'invalid')
  }, [path, active])
  return <>
    {canView ? <SortingBinsManagementPage notice={handoffNotice} /> : <div className="space-y-4">
      <PageHeader title="分拣格管理" description={handoffNotice ?? '查看任务交接并补分配分拣格。'}
        actions={canAssign && <Button variant="outline" onClick={() => setNormalOpen(true)}>补分配分拣格</Button>} />
      {canAssign && <AssignSortingBinDialog open={normalOpen} onClose={() => setNormalOpen(false)} />}
    </div>}
    {context && context !== 'invalid' && canAssign && <AssignSortingBinDialog
      open={handoffOpen} onClose={() => setHandoffOpen(false)} taskId={context.taskId} warehouseId={context.warehouseId}
    />}
  </>
}

function SortingBinsManagementPage({ notice }: { notice?: ReactNode }) {
  const [keyword, setKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState<string>('')
  const [warehouseFilter, setWarehouseFilter] = useState<number | null>(null)
  const [warehouseName, setWarehouseName] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchPrintOpen, setBatchPrintOpen] = useState(false)
  const queryKey = ['sorting-bins', keyword, statusFilter, warehouseFilter] as const
  const listQuery = () => getSortingBinsApi({
    keyword,
    status: statusFilter ? +statusFilter : undefined,
    warehouseId: warehouseFilter ?? undefined,
  }).then((rows) => rows ?? [])
  // BaseCrudPage 负责加载，这里只观察当前筛选的同一份缓存。
  const current = useQuery({ queryKey, queryFn: listQuery, enabled: false })
  const listReady = current.isSuccess && !current.isPlaceholderData && current.fetchStatus === 'idle'
  const codeReviews = (current.data ?? []).filter(bin => needsBinCodeReview(bin.code)).length
  const canPrintList = listReady && (current.data?.length ?? 0) > 0
  const [releaseTarget, setReleaseTarget] = useState<ReleaseTarget | null>(null)
  const uncertainReleases = useRef(new Map<string, ReleaseTarget>())
  const [assignOpen, setAssignOpen] = useState(false)
  const [form, setForm] = useState({ code: '', warehouseId: '', remark: '', capacity: '' })

  const qc = useQueryClient()
  const { can } = usePermission()

  // 打开弹窗时回填表单（新建=默认值，编辑=备注/容量阈值）
  function handleOpen(editing: SortingBin | null) {
    if (editing) {
      setForm({
        code: editing.code,
        warehouseId: String(editing.warehouseId),
        remark: editing.remark ?? '',
        capacity: editing.capacity != null ? String(editing.capacity) : '',
      })
    } else {
      setForm({ code: '', warehouseId: '', remark: '', capacity: '' })
    }
  }

  // ── 查询弹窗筛选值 ──
  const initialQuery: SortingBinQueryValues = {
    keyword, status: statusFilter, warehouseId: warehouseFilter, warehouseName,
  }
  function applyQuery(v: SortingBinQueryValues) {
    setKeyword(v.keyword)
    setStatusFilter(v.status)
    setWarehouseFilter(v.warehouseId)
    setWarehouseName(v.warehouseName)
    setQueryOpen(false)
  }
  function clearAll() { setKeyword(''); setStatusFilter(''); setWarehouseFilter(null); setWarehouseName('') }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => setKeyword('') },
    statusFilter && { key: 'status', label: `状态：${SORTING_BIN_STATUS_LABEL[+statusFilter] ?? statusFilter}`, onRemove: () => setStatusFilter('') },
    warehouseFilter && { key: 'warehouse', label: `仓库：${warehouseName || warehouseFilter}`, onRemove: () => { setWarehouseFilter(null); setWarehouseName('') } },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  function invalidate() {
    qc.invalidateQueries({ queryKey: ['sorting-bins'] })
  }

  function confirmRelease(row: SortingBin) {
    try {
      const target = createRelease(row)
      setReleaseTarget(uncertainReleases.current.get(target.slot) ?? target)
    } catch (error) {
      toast.error((error as Error).message)
      invalidate()
    }
  }
  const releaseMut = useMutation({
    mutationFn: releaseAndCheck,
    retry: false,
    onSuccess: (data, target) => {
      uncertainReleases.current.delete(target.slot)
      if (target.isCurrent()) toast.success(data.replayed ? '已核对原释放结果，未重复释放' : '分拣格已释放')
    },
    onError: (error, target) => {
      if (!target.isCurrent()) return
      if (error instanceof ReleaseUnconfirmed) uncertainReleases.current.set(target.slot, target)
      toast.error(error.message || '释放失败，请刷新核对')
    },
    onSettled: (_data, _error, target) => {
      setReleaseTarget(current => current?.key === target.key ? null : current)
      if (!target.isCurrent()) return
      invalidate()
      void qc.invalidateQueries({ queryKey: ['sorting-bin-pending'] })
      void qc.invalidateQueries({ queryKey: ['sale'] })
    },
  })

  const printLabelMut = useMutation({
    mutationFn: (id: number) => printSortingBinLabelApi(id),
    onSuccess: (d) => {
      if (!d) return
      if (!d.queued) {
        toast.warning(d.replayed
          ? '原请求未入队，本次没有送印。请核对打印机绑定，确认后重新提交'
          : '未绑定可用标签打印机')
        return
      }
      if (d.replayed) {
        toast.warning('已查到原分拣格任务，本次没有重新送印，请核对队列和出纸情况')
        return
      }
      triggerPrintPoll()
      const fb = printQueueFeedback(d.dispatchHint)
      if (fb.level === 'warning') toast.warning(fb.message)
      else toast.success(fb.message)
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : '打印失败'),
  })

  const columns: TableColumn<SortingBin>[] = [
    { key: 'code',          title: '分拣格编号', width: 200,
      render: (v) => <span className="text-doc-code-strong">
        {v as string}
        {needsBinCodeReview(v as string) && <span className="ml-2 text-xs text-warning-ink">编号待核对</span>}
      </span> },
    { key: 'warehouseName', title: '仓库', width: 140 },
    { key: 'status',        title: '状态', width: 80,
      render: (v) => <SoftStatusLabel label={SORTING_BIN_STATUS_LABEL[v as number]} tone={SORTING_BIN_STATUS_TONE[v as number] ?? 'draft'} /> },
    { key: 'currentTaskNo', title: '当前任务',
      render: (v) => v ? <span className="text-doc-code">{v as string}</span> : <span className="text-muted-foreground">—</span> },
    { key: 'customerName',  title: '客户', width: 140,
      render: (v) => (v as string | null) ?? <span className="text-muted-foreground">—</span> },
    { key: 'capacity',      title: '容量阈值', width: 90, align: 'right',
      render: (v) => (v != null ? <span className="tabular-nums">{`${v} 件`}</span> : <span className="text-muted-foreground">不限</span>) },
    { key: 'remark',        title: '备注', expandableText: true,
      render: (v) => (v as string | null) ?? <span className="text-muted-foreground">—</span> },
  ]

  return (
    <>
      <BaseCrudPage<SortingBin>
        title="分拣格管理"
        description="核对分拣格位置、占用与关联任务。"
        notice={codeReviews > 0 ? <>
          {notice}
          <p className="text-sm text-warning-ink" role="status">
            当前列表可分配 {(current.data ?? []).filter(canAssignSortingBin).length} 格。{codeReviews} 个格号为空或首尾有空白，不可分配，请核对原编号和标签。
          </p>
        </> : notice}
        canCreate={can(PERMISSIONS.SORTING_BIN_MANAGE)}
      canEdit={can(PERMISSIONS.SORTING_BIN_MANAGE)}
      canDelete={can(PERMISSIONS.SORTING_BIN_MANAGE)}
      columns={columns}
        queryKey={queryKey}
        listQuery={listQuery}
        deleteApi={(id) => deleteSortingBinApi(id)}
        deleteMessage="确认删除该分拣格？"
        createLabel="新增分拣格"
        saveSuccessMessage={(editing) => editing ? '已更新' : '分拣格已创建'}
        formWidthClass="max-w-2xl"
        onOpen={handleOpen}
        canSubmit={(editing) => editing ? true : !!form.code && !!form.warehouseId}
        headerActions={
          <>
            <Button variant="outline" onClick={() => downloadExport('/export/sorting-bins', {
              ...(keyword ? { keyword } : {}),
              ...(statusFilter ? { status: statusFilter } : {}),
              ...(warehouseFilter ? { warehouseId: String(warehouseFilter) } : {}),
            }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {(can(PERMISSIONS.SORTING_BIN_MANAGE) || can(PERMISSIONS.WAREHOUSE_TASK_ASSIGN)) && <SecondaryActions label="批量操作">
              {can(PERMISSIONS.WAREHOUSE_TASK_ASSIGN) && <Button variant="outline" onClick={() => setAssignOpen(true)}>补分配分拣格</Button>}
              {can(PERMISSIONS.SORTING_BIN_MANAGE) && (
                <Button variant="outline" disabled={!canPrintList} onClick={() => {
                  if (canPrintList) setBatchPrintOpen(true)
                }}>批量打印条码</Button>
              )}
              {can(PERMISSIONS.SORTING_BIN_MANAGE) && <Button variant="outline" onClick={() => setBatchOpen(true)}>批量创建</Button>}
            </SecondaryActions>}
          </>
        }
        renderToolbar={<QueryChips chips={chips.map(({ key, label, onRemove }) => ({ key, text: label, onClear: onRemove }))} onClearAll={clearAll} />}
        renderActions={(row, helpers) => (
          !can(PERMISSIONS.SORTING_BIN_MANAGE) ? null : row.status === 2 ? (
            <TableActionsMenu
              primaryLabel="释放"
              rowLabel={row.code}
              primaryVariant="outline"
              primaryDisabled={releaseMut.isPending}
              onPrimaryClick={() => confirmRelease(row)}
              items={[
                { label: '打印条码', disabled: printLabelMut.isPending, onClick: () => printLabelMut.mutate(row.id) },
                { label: '编辑', afterMenuClose: true, onClick: () => helpers.openEdit(row) },
                { label: '删除', destructive: true, afterMenuClose: true, onClick: () => helpers.openDelete(row) },
              ]}
            />
          ) : (
            <TableActionsMenu
              primaryLabel="打印条码"
              rowLabel={row.code}
              primaryVariant="outline"
              primaryDisabled={printLabelMut.isPending}
              onPrimaryClick={() => printLabelMut.mutate(row.id)}
              items={[
                { label: '编辑', afterMenuClose: true, onClick: () => helpers.openEdit(row) },
                { label: '删除', destructive: true, afterMenuClose: true, onClick: () => helpers.openDelete(row) },
              ]}
            />
          )
        )}
        renderForm={(editing, _open, locked) => editing ? (
          <div className="space-y-4 py-2">
            <div>
              <Label htmlFor="sorting-bin-capacity">容量阈值（件）</Label>
              <Input id="sorting-bin-capacity" className="mt-1" type="number" min={1} placeholder="不限容量" value={form.capacity} onChange={e => setForm(f => ({ ...f, capacity: e.target.value }))} />
              <p className="mt-1 text-xs text-muted-foreground">分拣件数超过阈值时，PDA 端会提醒但不阻断作业；留空表示不限容量。</p>
            </div>
            <div><Label htmlFor="sorting-bin-remark">备注</Label><Input id="sorting-bin-remark" className="mt-1" placeholder="可选" value={form.remark} onChange={e => setForm(f => ({ ...f, remark: e.target.value }))} /></div>
          </div>
        ) : (
          <div className="space-y-4 py-2">
            <FormField id="sorting-bin-code" label="编号" required>
              {field => <Input {...field} placeholder="如 A01" value={form.code} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} />}
            </FormField>
            <FormField id="sorting-bin-warehouse" label="仓库" required>
              {field => <WarehouseSelect {...field} disabled={locked}
                value={form.warehouseId ? Number(form.warehouseId) : null}
                onChange={id => !locked && setForm(f => ({ ...f, warehouseId: id ? String(id) : '' }))}
                placeholder="选择仓库" />}
            </FormField>
            {!locked && (!form.code || !form.warehouseId) && <p role="status" className="text-helper">
              还需{[!form.code && '填写编号', !form.warehouseId && '选择仓库'].filter(Boolean).join('并')}。
            </p>}
            <div><Label htmlFor="sorting-bin-remark">备注</Label><Input id="sorting-bin-remark" className="mt-1" placeholder="可选" value={form.remark} onChange={e => setForm(f => ({ ...f, remark: e.target.value }))} /></div>
          </div>
        )}
        submitForm={(editing) => {
          if (editing) {
            return updateSortingBinApi(editing.id, {
              remark: form.remark,
              capacity: form.capacity.trim() === '' ? null : +form.capacity,
            })
          }
          return createSortingBinApi({ code: form.code, warehouseId: +form.warehouseId, remark: form.remark })
        }}
      />

      <BatchDialog open={batchOpen} onClose={() => setBatchOpen(false)} onSuccess={invalidate} />

      {can(PERMISSIONS.SORTING_BIN_MANAGE) && batchPrintOpen && (
        <BatchPrintDialog
          bins={current.data ?? []}
          ready={listReady}
          failed={current.isError}
          isCurrent={() => {
            const latest = qc.getQueryState<SortingBin[]>(queryKey)
            return currentPrintList(latest, current.data)
          }}
          onClose={() => setBatchPrintOpen(false)}
        />
      )}

      {can(PERMISSIONS.WAREHOUSE_TASK_ASSIGN) && <AssignSortingBinDialog
        open={assignOpen}
        warehouseId={warehouseFilter}
        onClose={() => setAssignOpen(false)}
        onAssigned={invalidate}
      />}

      <SortingBinQueryDialog
        open={queryOpen}
        initial={initialQuery}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />

      <ConfirmDialog
        open={!!releaseTarget}
        title="强制释放分拣格"
        description={releaseTarget
          ? `确认释放分拣格 ${releaseTarget.code}？仅解除任务 ${releaseTarget.taskNo} 的占用。已有分拣进度时不能手工释放。`
          : ''}
        confirmText="确认释放"
        loading={releaseMut.isPending}
        onConfirm={() => { if (releaseTarget && !releaseMut.isPending) releaseMut.mutate(releaseTarget) }}
        onCancel={() => { if (!releaseMut.isPending) setReleaseTarget(null) }}
      />
    </>
  )
}
