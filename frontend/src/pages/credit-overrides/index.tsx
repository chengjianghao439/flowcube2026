import { Textarea } from '@/components/ui/textarea'
import { AppliedDateRange } from '@/components/shared/AppliedDateRange'
import { OrderStatusFilter } from '@/components/shared/OrderStatusFilter'
import { ReportTable } from '@/components/shared/ReportTable'
import { useApprovalDetailHandoff } from '@/hooks/useApprovalDetailHandoff'
import { ApprovalHandoffNotice } from '@/components/shared/ApprovalHandoffNotice'
import { getCreditOverrideApi } from '@/api/credit-overrides'
import { OrderActivityDialog } from '@/components/shared/OrderActivityDialog'
import { EmptyState } from '@/components/shared/EmptyState'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import { UnsavedBadge } from '@/components/shared/EditModeBadge'
import { useDialogDraftGuard } from '@/hooks/useDialogDraftGuard'
import { creditAmount, money } from '@/lib/format'
import { saleOrderNetAmount } from '@/lib/saleCommercialDisplay'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { TabPathContext } from '@/components/layout/TabPathContext'
import { useSearchParams } from 'react-router-dom'
import { QueryChips } from '@/components/shared/QueryChips'
import PageHeader from '@/components/shared/PageHeader'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { getSaleListApi } from '@/api/sale'
import {
  useCreditOverrides, useCreateCreditOverride, useSubmitCreditOverride, useCancelCreditOverride,
  useApproveCreditOverride, useRejectCreditOverride,
} from '@/hooks/useCreditOverrides'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { toast } from '@/lib/toast'
import { confirmAction } from '@/lib/confirm'
import { downloadExport } from '@/lib/exportDownload'
import { formatDisplayDateTime } from '@/lib/dateTime'
import { readStringParam, upsertSearchParams } from '@/lib/urlSearchParams'
import CreditOverrideQueryDialog, { type CreditOverrideQueryValues } from './CreditOverrideQueryDialog'
import { CREDIT_OVERRIDE_STATUS_OPTIONS } from './constants'
import type { CreditOverride } from '@/types/credit-override'
import type { TableColumn } from '@/types'


/** 发起申请弹窗：按销售单号/客户搜索草稿销售单，选中后发起 */
function CreateDialog({ open, onClose, source, onCreated }: { open: boolean; onClose: () => void; source: CreditOverride | null; onCreated: (no: string) => void }) {
  const [kw, setKw] = useState('')
  const [sales, setSales] = useState<Array<{ id: number; orderNo: string; customerName: string; netAmount: number }>>([])
  const [picked, setPicked] = useState<number | null>(null)
  const [reason, setReason] = useState('')
  const searchSerial = useRef(0)

  const { mutate: create, isPending } = useCreateCreditOverride()
  const dirty = kw !== (source?.saleOrderNo || '') || picked !== (source?.saleOrderId || null) || reason !== ''
  const draft = useDialogDraftGuard({ open, identity: source?.id ?? 'new', dirty, pending: isPending, onClose })
  useEffect(() => {
    if (!open) return
    setKw(source?.saleOrderNo || '')
    setSales(source ? [{id:source.saleOrderId,orderNo:source.saleOrderNo,customerName:source.currentCustomerName || source.customerName,netAmount:source.currentOrderAmount ?? source.thisAmount}] : [])
    setPicked(source?.saleOrderId || null)
    setReason('')
  },[open,source])

  const search = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!draft.canEdit()) return
    const serial = ++searchSerial.current
    try {
      const r = await getSaleListApi({ page: 1, pageSize: 10, keyword: kw }, true)
      if (serial !== searchSerial.current || !draft.canEdit()) return
      setSales(r.list.filter(s => [1, 2, 3, 6].includes(s.status)).map(s => ({
        id: s.id, orderNo: s.orderNo, customerName: s.customerName, netAmount: saleOrderNetAmount(s),
      })))
      setPicked(null)
    } catch {
      // 接口拦截器已提示读取失败，保留表单和上次结果供用户重试。
    }
  }

  const pickedSale = sales.find(s => s.id === picked)

  function submit() {
    if (!picked || !reason.trim()) return
    const submission = draft.beginSubmit()
    if (!submission) return
    searchSerial.current++
    create({ saleOrderId: picked, reason: reason.trim() }, {
      onSuccess: (r) => {
        const active = submission.finish()
        onClose()
        if (active) onCreated(r.overrideNo)
        toast.success(`已创建申请单 ${r.overrideNo}，请提交审批`)
      },
      onError: (e: Error) => { submission.finish(); toast.error(e.message) },
    })
  }

  return (
    <>
    <Dialog open={open} onOpenChange={value => { if (!value) draft.requestClose() }}>
      <DialogContent ref={draft.contentRef} onFocusCapture={draft.rememberFocus} className="fc-form-dialog flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl flex-col">
        <DialogHeader description={pickedSale ? <>
          选中 <span className="font-medium">{pickedSale.orderNo}</span>（{pickedSale.customerName}，本单净额 {money(pickedSale.netAmount)}）。
          提交后系统会校验该客户授信是否超限，并保存当时的额度、已用额度与超出金额。
          {source ? ' 旧申请与审批记录保留。新申请按当前销售单重新核对，创建后仍须提交审批。' : ' 创建后在列表中提交审批。'}
        </> : source ? '旧申请与审批记录保留。新申请按当前销售单重新核对，创建后仍须提交审批。' : '选择销售单并说明超额原因，创建后在列表中提交审批。'}>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {source ? '重新申请超额放行' : '发起超额放行申请'}
            <UnsavedBadge show={dirty} />
          </DialogTitle>
        </DialogHeader>
        <div className="fc-form-dialog-body min-w-0 space-y-4">
          <form onSubmit={search} className="flex items-center gap-2">
            <Input aria-label="搜索销售单号或客户" placeholder="销售单号 / 客户名" value={kw} disabled={draft.locked} onChange={e => { searchSerial.current++; setKw(e.target.value) }} className="flex-1" />
            <Button type="submit" variant="outline" disabled={draft.locked}>搜索</Button>
          </form>
          {sales.length > 0 && (
            <div className="max-h-48 overflow-auto rounded-md border">
              <ReportTable className="w-full min-w-[460px] text-sm">
                <thead className="sticky top-0">
                  <tr className="text-left text-muted-foreground">
                    <th className="px-3 py-1.5 font-medium"><span className="sr-only">选择</span></th>
                    <th className="px-3 py-1.5 font-medium">单号</th>
                    <th className="px-3 py-1.5 font-medium">客户</th>
                    <th className="px-3 py-1.5 text-right font-medium">本单净额</th>
                  </tr>
                </thead>
                <tbody>
                  {sales.map(s => (
                    <tr key={s.id} className={`cursor-pointer border-t hover:bg-accent/50 ${picked === s.id ? 'bg-accent/60' : ''}`} onClick={() => { if (draft.canEdit()) setPicked(s.id) }}>
                      <td className="px-3 py-1.5">
                        <input type="radio" name="credit-override-sale" aria-label={`选择 ${s.orderNo}`} checked={picked === s.id} disabled={draft.locked} onChange={() => setPicked(s.id)} className="size-4 cursor-pointer accent-primary" />
                      </td>
                      <td className="px-3 py-1.5 text-doc-code">{s.orderNo}</td>
                      <td className="px-3 py-1.5">{s.customerName}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{money(s.netAmount)}</td>
                    </tr>
                  ))}
                </tbody>
              </ReportTable>
            </div>
          )}
          {sales.length === 0 && kw && (
            <EmptyState variant="no-result" title="未找到可申请的销售单" description="请输入完整销售单号再次查询" compact />
          )}
          <div className="space-y-2">
            <Label htmlFor="credit-reason">超额原因 <span className="text-destructive-ink">*</span></Label>
            <Textarea id="credit-reason" value={reason} disabled={draft.locked} onChange={e => setReason(e.target.value)} placeholder="说明业务背景、预计回款安排，供审批人参考" maxLength={500} rows={3} />
            <p className="text-right text-xs tabular-nums text-muted-foreground">{reason.length} / 500</p>
          </div>
        </div>
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="outline" onClick={draft.requestClose} disabled={draft.locked}>取消</Button>
          <Button disabled={!picked || !reason.trim() || draft.locked} onClick={submit}>{draft.locked ? '创建中…' : '创建申请'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDialog {...draft.discardProps} confirmText="放弃本次修改" />
    </>
  )
}

function detailFields(row: CreditOverride) {
  const fields: [string, string | null | undefined][] = [
    ['销售单', row.saleOrderNo], ['客户', row.customerName],
    ['本单净额', money(row.thisAmount)], ['授信额度', creditAmount(row.creditLimit)],
    ['申请时已用', creditAmount(row.usedCredit)], ['超额金额', creditAmount(row.overAmount)],
    ['状态', row.statusName], ['申请效力', row.requestInvalidReason || row.approvalInvalidReason || (row.approvalValidity === 'valid' ? '当前有效' : null)],
    ['申请人', row.applicantName], ['有效截止时间', row.expiresAt && formatDisplayDateTime(row.expiresAt)],
    ['申请原因', row.reason], ['驳回原因', row.rejectReason],
  ]
  return fields.filter(([, value]) => value != null && value !== '')
}

const QUICK_STATUSES = [
  { value: '', label: '全部申请' },
  ...CREDIT_OVERRIDE_STATUS_OPTIONS.map(([value, label]) => ({ value, label })),
]

export default function CreditOverridesPage() {
  const { can } = usePermission()
  const canApply = can(PERMISSIONS.SALE_CREDIT_OVERRIDE_APPLY)
  const canApprove = can(PERMISSIONS.SALE_CREDIT_OVERRIDE_APPROVE)
  const tabPath = useContext(TabPathContext)
  const [urlParams, setSearchParams] = useSearchParams()
  const searchParams = tabPath ? new URLSearchParams(tabPath.split('?')[1] || '') : urlParams
  const [queryOpen, setQueryOpen] = useState(false)
  const [rejectTarget, setRejectTarget] = useState<CreditOverride | null>(null)
  const [approveTarget, setApproveTarget] = useState<CreditOverride | null>(null)
  const [approveReason, setApproveReason] = useState('')
  const [rejectReason, setRejectReason] = useState('')

  // ── 当前生效的筛选（全部存于 URL 参数，刷新/分享可保留） ──
  const keyword   = readStringParam(searchParams, 'keyword')
  const status    = readStringParam(searchParams, 'status')
  const startDate = readStringParam(searchParams, 'startDate')
  const endDate   = readStringParam(searchParams, 'endDate')

  const [createOpen, setCreateOpen] = useState(false)
  const [reapplySource, setReapplySource] = useState<CreditOverride | null>(null)
  const [manualDetailId, setManualDetailId] = useState<number | null>(null)

  const { data, isLoading, isFetching, isError, error, refetch } = useCreditOverrides({
    page: 1,
    pageSize: 20,
    status: status || undefined,
    keyword: keyword || undefined,
    startDate: startDate || undefined,
    endDate: endDate || undefined,
  })
  const { mutate: submit } = useSubmitCreditOverride()
  const { mutate: cancel } = useCancelCreditOverride()
  const { mutate: approve, isPending: approving } = useApproveCreditOverride()
  const { mutate: reject, isPending: rejecting } = useRejectCreditOverride()

  const list = useMemo(() => data?.list ?? [], [data])
  const manualDetail = !isError && manualDetailId !== null ? list.find(row => row.id === manualDetailId) : undefined
  useEffect(() => {
    if (manualDetailId !== null && !manualDetail) setManualDetailId(null)
  }, [manualDetailId, manualDetail])
  const handoff = useApprovalDetailHandoff('/credit-overrides', PERMISSIONS.SALE_CREDIT_OVERRIDE_VIEW, getCreditOverrideApi, createOpen || queryOpen || !!rejectTarget || !!approveTarget || !!manualDetail)
  const total = data?.pagination.total ?? 0

  function updateParams(updates: Record<string, string | number | null | undefined>) {
    setSearchParams(upsertSearchParams(searchParams, updates))
  }

  // 查询弹窗初始值
  const initialQuery = useMemo<CreditOverrideQueryValues>(() => ({ keyword, status, startDate, endDate }), [keyword, status, startDate, endDate])

  function applyQuery(v: CreditOverrideQueryValues) {
    updateParams({
      keyword: v.keyword || null,
      status: v.status || null,
      startDate: v.startDate || null,
      endDate: v.endDate || null,
    });
    setQueryOpen(false)
  }

  function clearAll() {
    updateParams({ keyword: null, status: null, startDate: null, endDate: null });
  }

  // 当前生效筛选摘要（可逐项移除）
  const chips = [
    keyword && { key: 'keyword', label: `关键字：${keyword}`, onRemove: () => updateParams({ keyword: null }) },
    status && !QUICK_STATUSES.some(option => option.value === status) && { key: 'status', label: `状态：${status}`, onRemove: () => updateParams({ status: null }) },
  ].filter(Boolean) as { key: string; label: string; onRemove: () => void }[]

  const columns: TableColumn<CreditOverride>[] = [
    { key: 'overrideNo', title: '申请单号', width: 140 },
    { key: 'saleOrderNo', title: '销售单', width: 126, render: v => <span className="text-doc-code">{String(v)}</span> },
    { key: 'customerName', title: '客户', width: 118 },
    { key: 'thisAmount', title: '本单净额', width: 98, align: 'right', render: v => <span className="tabular-nums whitespace-normal [overflow-wrap:anywhere]">{money(v as number)}</span> },
    { key: 'creditLimit', title: '授信额度', width: 118, align: 'right', render: v => <span className="tabular-nums whitespace-normal [overflow-wrap:anywhere]">{creditAmount(v as number)}</span> },
    {
      key: 'overAmount',
      title: '超额金额',
      width: 108,
      align: 'right',
      render: v => <span className="tabular-nums whitespace-normal text-destructive-ink [overflow-wrap:anywhere]">{creditAmount(v as number)}</span>,
    },
    {
      key: 'status',
      title: '状态',
      width: 94,
      render: (_, row) => <div className="space-y-1"><SoftStatusLabel label={row.statusName} tone={row.approvalValidity==='invalid' ? 'warning' : (row.statusTone as 'draft' | 'warning' | 'success' | 'danger')} />{(row.requestInvalidReason || row.approvalInvalidReason) && <p className="whitespace-normal text-xs text-muted-foreground">{row.requestInvalidReason || row.approvalInvalidReason}</p>}</div>,
    },
    { key: 'reason', title: '申请原因', width: 135, render: (v, row) => <div className="space-y-1 py-1"><p className="whitespace-normal break-words">{String(v || '—')}</p>{row.rejectReason && <p className="whitespace-normal break-words text-xs text-destructive-ink">驳回：{row.rejectReason}</p>}</div> },
    { key: 'createdAt', title: '申请人 / 创建时间', width: 148, minWidth: 148, render: (v, row) => (
      <div className="leading-5">
        <div>{row.applicantName || '—'}</div>
        <div className="text-xs tabular-nums text-muted-foreground">{formatDisplayDateTime(String(v ?? ''))}</div>
      </div>
    ) },
    {
      key: 'id',
      title: '操作',
      width: 132,
      render: (_, row) => {
        const items: TableActionItem[] = []
        if (canApply && row.canReapply) items.push({
          label: '重新申请', afterMenuClose: true,
          onClick: () => { setReapplySource(row); setCreateOpen(true) },
        })
        if (row.status === 1 && row.canManage) items.push({
          label: '提交',
          onClick: () => submit(row.id, { onSuccess: () => toast.success('已提交审批'), onError: (e: Error) => toast.error(e.message) }),
        })
        if (row.status === 2 && row.canApprove && row.currentTaskId && canApprove) {
          items.push(
            { label: '批准', afterMenuClose: true, onClick: () => { setApproveTarget(row); setApproveReason('') } },
            { label: '驳回', destructive: true, afterMenuClose: true, onClick: () => { setRejectTarget(row); setRejectReason('') } },
          )
        }
        if (row.canManage && [1, 2, 3, 4].includes(row.status)) items.push({
          label: '取消', destructive: true, afterMenuClose: true,
          onClick: () => confirmAction({
            title: '取消申请', description: '确定取消这张放行申请吗？',
            onConfirm: () => cancel(row.id, { onSuccess: () => toast.success('已取消'), onError: (e: Error) => toast.error(e.message) }),
          }),
        })
        return <TableActionsMenu primaryLabel="详情 / 记录" rowLabel={row.overrideNo} primaryVariant="outline"
          onPrimaryClick={() => setManualDetailId(row.id)} items={items} />
      },
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeader
        title="超额放行申请"
        description="金额为申请时的授信额度。"
        actions={
          <>
            <Button variant="outline" onClick={() => downloadExport('/export/credit-overrides', {
              ...(keyword ? { keyword } : {}),
              ...(status ? { status } : {}),
              ...(startDate ? { startDate } : {}),
              ...(endDate ? { endDate } : {}),
            }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canApply ? <Button onClick={() => {setReapplySource(null);setCreateOpen(true)}}>发起申请</Button> : undefined}
          </>
        }
      />

      <div className="fc-filter-bar">
        <div className="sample-status-strip">
          <OrderStatusFilter label="超额放行状态分类" value={status} options={QUICK_STATUSES}
            onChange={status => updateParams({ status: status || null })} />
        </div>
        <div className="fc-filter-bar-filters" aria-label="已应用筛选">
          <AppliedDateRange label="创建日期" startDate={startDate} endDate={endDate}
            onClear={() => updateParams({ startDate: null, endDate: null })} />
          <QueryChips
            inline
            chips={chips.map(c => ({ key: c.key, text: c.label, onClear: c.onRemove }))}
            onClearAll={clearAll}
            showClearAll={chips.length > 0 || Boolean(status || startDate || endDate)}
          />
        </div>
      </div>

      {isError ? (
        <QueryErrorState error={error} onRetry={() => void refetch()} title="超额放行申请读取失败" />
      ) : (
        <DataTable fluid virtualized scrollLabel="超额放行申请表格" columnStorageKey="credit-overrides:v2" columns={columns} data={list} loading={isLoading} isFetching={isFetching} rowKey="id" emptyText="暂无超额放行申请" />
      )}
      {!isError && !isLoading && data && <ListSummary total={total} />}

      <Dialog open={!!approveTarget} onOpenChange={open => {if (!open && !approving) setApproveTarget(null)}}>
        <DialogContent className="fc-form-dialog max-w-lg"><DialogHeader description="核对当前申请后审批；自行审批必须填写原因。"><DialogTitle>{approveTarget?.isSelfApproval ? '自行审批' : '批准当前节点'}</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-2">
            <Label htmlFor="credit-approve-reason">审批原因{approveTarget?.isSelfApproval && <> <span aria-hidden="true" className="text-destructive-ink">*</span></>}</Label>
            <Textarea id="credit-approve-reason" aria-label="审批原因" value={approveReason} disabled={approving} onChange={e=>setApproveReason(e.target.value)} maxLength={500} className="min-h-24" />
            <p className="text-right text-xs tabular-nums text-muted-foreground">{approveReason.length} / 500</p>
          </div>
          <DialogFooter><Button variant="outline" disabled={approving} onClick={()=>setApproveTarget(null)}>取消</Button><Button loading={approving} disabled={approving || (approveTarget?.isSelfApproval && !approveReason.trim())} onClick={()=>{
            if (!approveTarget?.currentTaskId) return
            approve({id:approveTarget.id,expectedTaskId:approveTarget.currentTaskId,reason:approveReason},{onSuccess:()=>{setApproveTarget(null);toast.success('当前节点已批准')},onError:(e:Error)=>toast.error(e.message)})
          }}>{approving ? '提交中…' : '确认批准'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      {manualDetail && <OrderActivityDialog type="credit" id={manualDetail.id} title={manualDetail.overrideNo} open hideTrigger
        onOpenChange={open => { if (!open) setManualDetailId(null) }} fields={detailFields(manualDetail)} />}
      <ApprovalHandoffNotice {...handoff} />
      {handoff.data && <OrderActivityDialog type="credit" id={handoff.data.id} title={handoff.data.overrideNo} open={handoff.open} hideTrigger
        onOpenChange={open => { if (!open) handoff.close() }} fields={detailFields(handoff.data)} />}
      <Dialog open={!!rejectTarget} onOpenChange={open => { if (!open && !rejecting) setRejectTarget(null) }}>
        <DialogContent className="fc-form-dialog max-w-lg">
          <DialogHeader description="说明驳回原因，便于申请人调整销售安排。"><DialogTitle>驳回超额放行申请</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4">
          <RecordIdentity title={rejectTarget?.overrideNo} detail={rejectTarget?.customerName} />
          <div className="space-y-2">
            <Label htmlFor="credit-reject-reason">驳回原因 <span aria-hidden="true" className="text-destructive-ink">*</span></Label>
            <Textarea id="credit-reject-reason" autoFocus rows={4} maxLength={300} value={rejectReason} onChange={e => setRejectReason(e.target.value)} disabled={rejecting} placeholder="填写具体原因，最多 300 字" />
            <p className="text-right text-xs tabular-nums text-muted-foreground">{rejectReason.length} / 300</p>
          </div>
          </div>
          <DialogFooter><Button variant="outline" disabled={rejecting} onClick={() => setRejectTarget(null)}>取消</Button><Button variant="destructive" loading={rejecting} disabled={rejecting || !rejectReason.trim()} onClick={() => {
            if (!rejectTarget) return
            reject({ id: rejectTarget.id, expectedTaskId: rejectTarget.currentTaskId!, reason: rejectReason.trim() }, { onSuccess: () => { toast.success('已驳回'); setRejectTarget(null) }, onError: (e: Error) => toast.error(e.message) })
          }}>{rejecting ? '提交中…' : '确认驳回'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <CreateDialog open={createOpen} source={reapplySource} onClose={() => setCreateOpen(false)} onCreated={no=>updateParams({status:'1',keyword:no,startDate:null,endDate:null})} />

      <CreditOverrideQueryDialog
        open={queryOpen}
        initial={initialQuery}
        resetValues={{ startDate: '', endDate: '' }}
        onClose={() => setQueryOpen(false)}
        onApply={applyQuery}
      />
    </div>
  )
}
