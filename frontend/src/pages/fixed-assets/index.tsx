import TableActionsMenu from '@/components/shared/TableActionsMenu'
import { useCompanyQueryKey } from '@/hooks/useCompanyQueryKey'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { DatePicker } from '@/components/shared/DatePicker'
import { money } from '@/lib/format'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { useEffect, useId, useRef, useState } from 'react'
import { useCompanyStore } from '@/store/companyStore'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { KeywordQueryDialog, KeywordQueryChips } from '@/components/shared/KeywordQueryDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { toast } from '@/lib/toast'
import {
  listFixedAssetsApi, getFixedAssetDetailApi, createFixedAssetApi, updateFixedAssetApi, deleteFixedAssetApi,
  runDepreciationApi, reverseDepreciationApi, disposeFixedAssetApi,
} from '@/api/fixedAssets'
import { getActiveAccountsApi } from '@/api/finance'
import type { DisposeFixedAssetParams, FixedAsset } from '@/api/fixedAssets'
import type { TableColumn } from '@/types'
import type { StatusTone } from '@/lib/statusTone'
import { downloadExport } from '@/lib/exportDownload'
import { beijingPeriod, todayYmd } from '@/lib/dateTime'

const ASSET_STATUS: Record<number, { label: string; tone: StatusTone }> = {
  1: { label: '使用中', tone: 'active' },
  2: { label: '已提足', tone: 'success' },
  3: { label: '已处置', tone: 'danger' },
}

function CreateDialog({ open, editAsset, onClose, onSaved }: { open: boolean; editAsset?: FixedAsset | null; onClose: () => void; onSaved: () => void }) {
  const qc = useQueryClient()
  const fieldId = useId()
  const accountsQ = useQuery({ queryKey: ['finance-accounts-active'], queryFn: () => getActiveAccountsApi(), enabled: open })
  const accounts = accountsQ.data ?? []
  const [form, setForm] = useState({
    assetName: '', category: '', departmentName: '', acquireDate: todayYmd(),
    originalCost: '', residualRate: '0.05', usefulMonths: '36',
    acquirePaymentMode: 'opening' as 'bank' | 'payable' | 'opening', acquireAccountId: '',
  })
  useEffect(() => {
    if (!open) return
    if (editAsset) {
      setForm({
        assetName: editAsset.assetName, category: editAsset.category || '', departmentName: editAsset.departmentName || '',
        acquireDate: String(editAsset.acquireDate).slice(0, 10), originalCost: String(editAsset.originalCost),
        residualRate: String(editAsset.residualRate), usefulMonths: String(editAsset.usefulMonths),
        acquirePaymentMode: (editAsset.acquirePaymentMode as 'bank' | 'payable' | 'opening') || 'opening',
        acquireAccountId: editAsset.acquireAccountId ? String(editAsset.acquireAccountId) : '',
      })
    } else {
      setForm({
        assetName: '', category: '', departmentName: '', acquireDate: todayYmd(),
        originalCost: '', residualRate: '0.05', usefulMonths: '36',
        acquirePaymentMode: 'opening', acquireAccountId: '',
      })
    }
  }, [open, editAsset])
  const [rateBadInput, setRateBadInput] = useState(false)
  const { mutate: create, isPending: creating } = useMutation({
    mutationFn: createFixedAssetApi,
    onSuccess: (r) => { toast.success(`已创建固定资产 ${r.assetNo}`); onClose(); onSaved(); qc.invalidateQueries({ queryKey: ['fixed-assets'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const { mutate: update, isPending: updating } = useMutation({
    mutationFn: (d: Parameters<typeof updateFixedAssetApi>[1]) => updateFixedAssetApi(editAsset!.id, d),
    onSuccess: () => { toast.success('固定资产卡片已更新'); onClose(); onSaved(); qc.invalidateQueries({ queryKey: ['fixed-assets'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const isPending = creating || updating
  const set = (k: keyof typeof form) => (v: string) => setForm(prev => ({ ...prev, [k]: v }))
  const originalCost = Number(form.originalCost)
  const residualRate = Number(form.residualRate)
  const usefulMonths = Number(form.usefulMonths)
  const costError = !Number.isFinite(originalCost) || originalCost <= 0
  const showCostError = form.originalCost !== '' && costError
  const rateError = rateBadInput || !Number.isFinite(residualRate) || residualRate < 0 || residualRate > 0.9999
  const monthsError = !Number.isInteger(usefulMonths) || usefulMonths < 1 || usefulMonths > 600
  const bankMissing = !editAsset && form.acquirePaymentMode === 'bank' && !form.acquireAccountId
  const canCreate = !!form.assetName.trim() && !costError && !rateError && !monthsError && !bankMissing && !isPending

  function submit() {
    if (!canCreate) return
    const payload = {
      assetName: form.assetName.trim(), category: form.category.trim() || null,
      departmentName: form.departmentName.trim() || null,
      acquireDate: form.acquireDate, originalCost, residualRate, usefulMonths,
      ...(!editAsset ? {
        acquirePaymentMode: form.acquirePaymentMode,
        acquireAccountId: form.acquirePaymentMode === 'bank' ? Number(form.acquireAccountId) : null,
      } : {}),
    }
    if (editAsset) update(payload)
    else create(payload)
  }

  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !isPending) onClose() }}>
      <DialogContent className="fc-form-dialog sm:max-w-3xl">
        <DialogHeader description="直线法月折旧 = 原值 × (1 − 残值率) ÷ 使用月数；遵循准则「当月增加次月起提、当月减少当月照提」。"><DialogTitle>{editAsset ? `编辑固定资产 · ${editAsset.assetNo}` : '新增固定资产'}</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-3 py-2">
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-name`}>资产名称 <span aria-hidden="true">*</span></Label>
            <Input id={`${fieldId}-name`} aria-label="资产名称" value={form.assetName} onChange={e => set('assetName')(e.target.value)} placeholder="如：联想台式机" />
          </div>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-category`}>类别</Label>
              <Input id={`${fieldId}-category`} aria-label="类别" value={form.category} onChange={e => set('category')(e.target.value)} placeholder="电子设备" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-dept`}>使用部门</Label>
              <Input id={`${fieldId}-dept`} aria-label="使用部门" value={form.departmentName} onChange={e => set('departmentName')(e.target.value)} placeholder="财务部" />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-acquireDate`}>购置日期 <span aria-hidden="true">*</span></Label>
              <DatePicker id={`${fieldId}-acquireDate`} aria-label="购置日期" value={form.acquireDate} onChange={v => set('acquireDate')(v)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-cost`}>原值（元）<span aria-hidden="true">*</span></Label>
              <Input id={`${fieldId}-cost`} type="number" step="any" aria-required="true"
                aria-invalid={showCostError || undefined}
                aria-describedby={showCostError ? `${fieldId}-cost-error` : undefined}
                value={form.originalCost} onChange={e => set('originalCost')(e.target.value)} placeholder="12000" className="text-right tabular-nums" />
              {showCostError && <p id={`${fieldId}-cost-error`} className="text-xs text-destructive-ink" role="alert">原值必须大于 0</p>}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-rate`}>残值率</Label>
              <Input id={`${fieldId}-rate`} type="number" min="0" max="0.9999" step="0.0001"
                aria-invalid={rateError || undefined} aria-describedby={`${fieldId}-rate-hint`}
                onInput={event => setRateBadInput(event.currentTarget.validity.badInput)}
                value={form.residualRate} onChange={e => set('residualRate')(e.target.value)} className="text-right tabular-nums" />
              <p id={`${fieldId}-rate-hint`} role={rateError ? 'alert' : undefined}
                className={rateError ? 'text-xs text-destructive-ink' : 'text-xs text-muted-foreground'}>
                {rateError ? '残值率必须在 0 至 0.9999 之间' : '输入 0 至 0.9999 的数值。默认 0.05 表示 5%。'}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-months`}>使用年限（月）<span aria-hidden="true">*</span></Label>
              <Input id={`${fieldId}-months`} type="number" min="1" max="600" step="1" aria-required="true"
                aria-invalid={monthsError || undefined} aria-describedby={monthsError ? `${fieldId}-months-error` : undefined}
                value={form.usefulMonths} onChange={e => set('usefulMonths')(e.target.value)} className="text-right tabular-nums" />
              {monthsError && <p id={`${fieldId}-months-error`} className="text-xs text-destructive-ink" role="alert">使用年限必须为 1 至 600 的整数月</p>}
            </div>
          </div>
          {!editAsset && (
            <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${fieldId}-payMode`}>购置入账方式</Label>
                <Select value={form.acquirePaymentMode} onValueChange={v => setForm(prev => ({ ...prev, acquirePaymentMode: v as 'bank' | 'payable' | 'opening' }))}>
                  <SelectTrigger id={`${fieldId}-payMode`} className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="opening">期初建账（不扣资金账户）</SelectItem>
                    <SelectItem value="bank">资金账户直付（同步生成出账流水与凭证）</SelectItem>
                    <SelectItem value="payable">赊购挂应付（借 1601 / 贷 2202）</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {form.acquirePaymentMode === 'bank' && (
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-acqAcct`}>付款资金账户 <span aria-hidden="true">*</span></Label>
                  <Select value={form.acquireAccountId} onValueChange={set('acquireAccountId')}>
                    <SelectTrigger id={`${fieldId}-acqAcct`} className="h-9"><SelectValue placeholder="请选择资金账户" /></SelectTrigger>
                    <SelectContent>
                      {accounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isPending}>取消</Button>
          <Button disabled={!canCreate} onClick={submit}>{isPending ? '保存中…' : (editAsset ? '保存修改' : '创建')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface DisposalTarget {
  companyId: number
  asset: FixedAsset
  opening: number
}

function DisposeDialog({ target, isCurrent, onClose }: {
  target: DisposalTarget
  isCurrent: () => boolean
  onClose: () => void
}) {
  const { asset, companyId } = target
  const qc = useQueryClient()
  const fieldId = useId()
  const submitting = useRef(false)
  const [form, setForm] = useState(() => ({ disposeType: '1', disposeDate: todayYmd(), income: '', expense: '', disposeAccountId: '' }))
  const needAccount = (Number(form.income) || 0) > 0 || (Number(form.expense) || 0) > 0
  const accountsQ = useQuery({ queryKey: ['finance-accounts-active'], queryFn: () => getActiveAccountsApi(), enabled: needAccount })
  const accounts = accountsQ.data ?? []
  const { mutate: dispose, isPending } = useMutation({
    mutationFn: (data: DisposeFixedAssetParams) => disposeFixedAssetApi(asset.id, data, companyId),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['fixed-assets', companyId] }) },
  })

  const requestClose = () => {
    if (!submitting.current && isCurrent()) onClose()
  }
  const submit = () => {
    if (submitting.current || !isCurrent()) return
    const effectiveAccountId = form.disposeAccountId || (accounts.length === 1 ? String(accounts[0].id) : '')
    if (needAccount && accounts.length > 0 && !effectiveAccountId) return toast.error('有处置收入或清理费用时必须选择收付资金账户')
    submitting.current = true
    dispose({
      disposeType: Number(form.disposeType), disposeDate: form.disposeDate,
      income: Number(form.income) || 0, expense: Number(form.expense) || 0,
      ...(needAccount && effectiveAccountId ? { disposeAccountId: Number(effectiveAccountId) } : {}),
    }, {
      onSuccess: (r) => {
        if (!isCurrent()) return
        toast.success(`处置完成 ${r.disposeNo}，净损益 ${money(r.gain)}`)
        onClose()
      },
      onError: (error) => { if (isCurrent()) toast.error(error.message) },
      onSettled: () => { submitting.current = false },
    })
  }
  return (
    <Dialog open onOpenChange={v => { if (!v) requestClose() }}>
      <DialogContent aria-busy={isPending} className="fc-form-dialog sm:max-w-2xl">
        <DialogHeader><DialogTitle>处置资产 · {asset.assetName}</DialogTitle></DialogHeader>
        <div className="fc-form-dialog-body space-y-3 py-2">
          <div className="rounded-md bg-muted/60 px-3 py-2 text-sm tabular-nums">
            账面净值 <span className="font-semibold">{money(asset.netBookValue)}</span>（累计折旧 {money(asset.accumDepr)}）
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-type`}>处置方式</Label>
            <Select disabled={isPending} value={form.disposeType} onValueChange={disposeType => setForm(p => ({ ...p, disposeType }))}>
              <SelectTrigger id={`${fieldId}-type`} className="h-9 min-h-9 py-1.5"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="1">出售</SelectItem>
                <SelectItem value="2">报废</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-date`}>处置日期</Label>
            <DatePicker id={`${fieldId}-date`} disabled={isPending} value={form.disposeDate} onChange={v => setForm(p => ({ ...p, disposeDate: v }))} className="h-9" />
          </div>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-income`}>处置收入</Label>
              <Input id={`${fieldId}-income`} disabled={isPending} type="number" value={form.income} onChange={e => setForm(p => ({ ...p, income: e.target.value }))} className="h-9 text-right" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-expense`}>清理费用</Label>
              <Input id={`${fieldId}-expense`} disabled={isPending} type="number" value={form.expense} onChange={e => setForm(p => ({ ...p, expense: e.target.value }))} className="h-9 text-right" />
            </div>
          </div>
          {needAccount && (
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-disposeAcct`}>收付资金账户 <span aria-hidden="true">*</span></Label>
              <Select disabled={isPending} value={form.disposeAccountId} onValueChange={disposeAccountId => setForm(p => ({ ...p, disposeAccountId }))}>
                <SelectTrigger id={`${fieldId}-disposeAcct`} className="h-9"><SelectValue placeholder="请选择资金账户" /></SelectTrigger>
                <SelectContent>
                  {accounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}（余额 {money(a.currentBalance)}）</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={requestClose} disabled={isPending}>取消</Button>
          <Button variant="destructive" disabled={isPending} onClick={submit}>
            {isPending ? '处置中…' : '确认处置'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default function FixedAssetsPage() {
  const qc = useQueryClient()
  const { can } = usePermission()
  const canManage = can(PERMISSIONS.ACCOUNTING_VOUCHER_MANAGE)
  const managePermission = useRef(canManage)
  managePermission.current = canManage
  const [queryOpen, setQueryOpen] = useState(false)
  const [applied, setApplied] = useState<{ keyword: string }>({ keyword: '' })
  const [page, setPage] = useState(1)
  const pageSize = 20
  const [createOpen, setCreateOpen] = useState(false)
  const [editAsset, setEditAsset] = useState<FixedAsset | null>(null)
  const [historyAssetId, setHistoryAssetId] = useState<number | null>(null)
  const [confirmDeprPeriod, setConfirmDeprPeriod] = useState<string | null>(null)
  const [reverseDeprPeriod, setReverseDeprPeriod] = useState<string | null>(null)
  const historyQ = useQuery({
    queryKey: useCompanyQueryKey(['fixed-asset-detail', historyAssetId]),
    queryFn: () => getFixedAssetDetailApi(historyAssetId!),
    enabled: !!historyAssetId,
  })
  const { mutate: deleteAsset } = useMutation({
    mutationFn: (id: number) => deleteFixedAssetApi(id),
    onSuccess: () => { toast.success('卡片已删除'); qc.invalidateQueries({ queryKey: ['fixed-assets'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const { mutate: reverseDepr, isPending: reversingDepr } = useMutation({
    mutationFn: (period: string) => reverseDepreciationApi(period),
    onSuccess: (r) => { toast.success(`已反计提 ${r.period} 期间折旧（${r.reversed} 条）`); setReverseDeprPeriod(null); qc.invalidateQueries({ queryKey: ['fixed-assets'] }) },
    onError: (e: Error) => toast.error(e.message),
  })
  const companyId = useCompanyStore(state => state.companyId)
  const [disposeTarget, setDisposeTarget] = useState<DisposalTarget | null>(null)
  const currentTarget = useRef<DisposalTarget | null>(null)
  const nextOpening = useRef(0)

  useEffect(() => useCompanyStore.subscribe((current, previous) => {
    if (current.companyId === previous.companyId) return
    currentTarget.current = null
    setDisposeTarget(null)
    setConfirmDeprPeriod(null)
    setPage(1)
  }), [])

  useEffect(() => {
    if (canManage) return
    setCreateOpen(false)
    setConfirmDeprPeriod(null)
    currentTarget.current = null
    setDisposeTarget(null)
  }, [canManage])

  const openDisposal = (asset: FixedAsset) => {
    if (!managePermission.current || currentTarget.current || useCompanyStore.getState().companyId !== companyId) return
    const target = { asset, companyId, opening: ++nextOpening.current }
    currentTarget.current = target
    setDisposeTarget(target)
  }
  const isCurrent = (target: DisposalTarget) =>
    managePermission.current && currentTarget.current === target && useCompanyStore.getState().companyId === target.companyId
  const closeDisposal = (target: DisposalTarget) => {
    if (!isCurrent(target)) return
    currentTarget.current = null
    setDisposeTarget(null)
  }

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: useCompanyQueryKey(['fixed-assets', applied, page, pageSize]),
    queryFn: () => listFixedAssetsApi({ page, pageSize, keyword: applied.keyword || undefined }),
  })
  const { mutate: runDepr, isPending: deprPending } = useMutation({
    mutationFn: runDepreciationApi,
    onSuccess: (r) => {
      // 金额取 vouchers 合计：后端只在未跳过的资产上 push，与 ran 一一对应
      const total = r.vouchers.reduce((sum, v) => sum + v.monthly, 0)
      toast.success(r.ran === 0
        ? '本期没有需要计提折旧的卡片'
        : `计提完成：${r.ran} 张卡片，本期共计提折旧 ${money(total)}`)
      qc.invalidateQueries({ queryKey: ['fixed-assets'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const list = data?.list ?? []
  const total = data?.pagination.total ?? 0

  const columns: TableColumn<FixedAsset>[] = [
    { key: 'assetNo', title: '固定资产 / 编号', width: 280, render: (_, r) => <RecordIdentity title={r.assetName || '—'} code={r.assetNo} /> },
    { key: 'category', title: '类别', width: 110, render: v => String(v || '—') },
    { key: 'departmentName', title: '使用部门', width: 110, render: v => String(v || '—') },
    { key: 'acquireDate', title: '购置日期', width: 110, render: v => <span className="whitespace-nowrap tabular-nums">{String(v)}</span> },
    { key: 'originalCost', title: '原值', width: 110, align: 'right', render: v => <span className="tabular-nums">{money(v as number)}</span> },
    { key: 'monthlyDepr', title: '月折旧', width: 100, align: 'right', render: v => <span className="tabular-nums">{money(v as number)}</span> },
    { key: 'accumDepr', title: '累计折旧', width: 110, align: 'right', render: v => <span className="tabular-nums text-muted-foreground">{money(v as number)}</span> },
    { key: 'netBookValue', title: '账面净值', width: 110, align: 'right', render: v => <span className="tabular-nums font-medium">{money(v as number)}</span> },
    { key: 'status', title: '状态', width: 90, render: (_, r) => <SoftStatusLabel label={ASSET_STATUS[r.status]?.label ?? '未知'} tone={ASSET_STATUS[r.status]?.tone ?? 'draft'} /> },
  ]
  if (canManage) {
    columns.push({
      key: 'id',
      title: '操作',
      width: 140,
      render: (_, r) => {
        const items = [
          { label: '折旧台账', onClick: () => setHistoryAssetId(r.id) },
          ...(r.status === 1 && r.periodsDepreciated === 0 ? [
            { label: '编辑卡片', onClick: () => { setEditAsset(r); setCreateOpen(true) } },
            { label: '删除卡片', destructive: true, onClick: () => deleteAsset(r.id) },
          ] : []),
        ]
        if (r.status === 1 || r.status === 2) {
          return <TableActionsMenu primaryVariant="outline" primaryLabel="处置" onPrimaryClick={() => openDisposal(r)} items={items} />
        }
        return <TableActionsMenu primaryVariant="outline" primaryLabel="台账" onPrimaryClick={() => setHistoryAssetId(r.id)} items={[]} />
      },
    })
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="固定资产"
        description={canManage ? '管理固定资产卡片、月度折旧与处置。' : '查看固定资产、折旧及账面净值。'}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => downloadExport('/export/fixed-assets', applied.keyword ? { keyword: applied.keyword } : undefined).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
            <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
            {canManage && <>
              <Button type="button" variant="outline" disabled={reversingDepr} onClick={() => setReverseDeprPeriod(beijingPeriod())}>反折旧</Button>
              <Button type="button" variant="outline" disabled={deprPending} onClick={() => setConfirmDeprPeriod(beijingPeriod())}>{deprPending ? '计提中…' : '计提本月折旧'}</Button>
              <Button type="button" onClick={() => { setEditAsset(null); setCreateOpen(true) }}>新增资产</Button>
            </>}
          </div>
        }
      />


      <KeywordQueryDialog open={queryOpen} dialogId="fixed-assets-query" title="查询固定资产" initial={applied.keyword} label="搜索固定资产" placeholder="编号 / 名称 / 类别"
        onClose={() => setQueryOpen(false)} onApply={keyword => { setPage(1); setApplied({ keyword }) }} />
      <KeywordQueryChips keyword={applied.keyword} onClear={() => { setPage(1); setApplied({ keyword: '' }) }} />

      {isError && !data ? (
        <QueryErrorState error={error} onRetry={() => void refetch()} title="加载失败" />
      ) : (
        <DataTable fluid columnStorageKey="fixed-assets" scrollLabel="固定资产表格" virtualized columns={columns} data={list} loading={isLoading} isFetching={isFetching} rowKey="id" emptyText="暂无固定资产卡片" />
      )}
      {data && !isError && !isLoading && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ListSummary total={total} />
          {total > pageSize && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>第 {page} / {Math.max(1, Math.ceil(total / pageSize))} 页</span>
              <Button size="sm" variant="outline" className="h-7 px-2" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>上一页</Button>
              <Button size="sm" variant="outline" className="h-7 px-2" disabled={page >= Math.ceil(total / pageSize)} onClick={() => setPage(p => p + 1)}>下一页</Button>
            </div>
          )}
        </div>
      )}

      {canManage && <CreateDialog open={createOpen} editAsset={editAsset} onClose={() => { setCreateOpen(false); setEditAsset(null) }} onSaved={() => refetch()} />}
      <Dialog open={!!historyAssetId} onOpenChange={o => { if (!o) setHistoryAssetId(null) }}>
        <DialogContent className="fc-form-dialog sm:max-w-2xl">
          <DialogHeader description="查看该固定资产逐期计提折旧明细。">
            <DialogTitle>折旧台账 · {historyQ.data?.assetName ?? ''}</DialogTitle>
          </DialogHeader>
          <div className="fc-form-dialog-body space-y-2 py-2">
            {historyQ.isLoading ? <div className="py-6 text-center text-sm text-muted-foreground">加载中…</div> : !(historyQ.data?.deprHistory?.length) ? (
              <div className="py-6 text-center text-sm text-muted-foreground">暂无折旧记录</div>
            ) : (
              <div className="max-h-72 overflow-y-auto rounded-lg border border-border/60">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-xs text-muted-foreground">
                    <tr><th className="px-3 py-2 text-left">期间</th><th className="px-3 py-2 text-left">折旧日期</th><th className="px-3 py-2 text-right">本期折旧</th><th className="px-3 py-2 text-right">累计折旧</th></tr>
                  </thead>
                  <tbody>
                    {historyQ.data.deprHistory.map(h => (
                      <tr key={h.id} className="border-t border-border/40">
                        <td className="px-3 py-1.5 font-mono">{h.period}</td>
                        <td className="px-3 py-1.5 tabular-nums">{String(h.deprDate).slice(0, 10)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{money(h.monthlyAmount)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{money(h.accumAmount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setHistoryAssetId(null)}>关闭</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      {canManage && (
        <Dialog open={reverseDeprPeriod != null} onOpenChange={(open) => { if (!open && !reversingDepr) setReverseDeprPeriod(null) }}>
          <DialogContent className="fc-form-dialog sm:max-w-md">
            <DialogHeader description="仅限未结账期间：撤回该期间已计提的折旧记录与凭证。"><DialogTitle>反计提折旧</DialogTitle></DialogHeader>
            <div className="fc-form-dialog-body py-2">
              <Label htmlFor="fixed-asset-rev-period">反计提期间（YYYYMM）</Label>
              <Input id="fixed-asset-rev-period" className="mt-1 h-9" value={reverseDeprPeriod ?? ''}
                onChange={e => setReverseDeprPeriod(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="如 202611" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setReverseDeprPeriod(null)} disabled={reversingDepr}>取消</Button>
              <Button variant="destructive" disabled={reversingDepr || !/^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(reverseDeprPeriod ?? '')}
                onClick={() => reverseDeprPeriod && reverseDepr(reverseDeprPeriod)}>{reversingDepr ? '处理中…' : '确认反折旧'}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {canManage && (
        <Dialog open={confirmDeprPeriod != null} onOpenChange={(open) => { if (!open && !deprPending) setConfirmDeprPeriod(null) }}>
          <DialogContent className="fc-form-dialog sm:max-w-md">
            <DialogHeader description="系统将为所选期间未计提的在用资产生成折旧凭证并扣减账面净值。">
              <DialogTitle>确认计提固定资产折旧</DialogTitle>
            </DialogHeader>
            <div className="fc-form-dialog-body space-y-3 py-2">
              <div className="space-y-1">
                <Label htmlFor="fixed-asset-depr-period">计提期间（YYYYMM）</Label>
                <Input
                  id="fixed-asset-depr-period"
                  value={confirmDeprPeriod ?? ''}
                  onChange={e => setConfirmDeprPeriod(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="例如 202611"
                  className="h-9"
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmDeprPeriod(null)} disabled={deprPending}>取消</Button>
              <Button
                disabled={deprPending || !/^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(confirmDeprPeriod ?? '')}
                onClick={() => {
                  const targetPeriod = confirmDeprPeriod
                  setConfirmDeprPeriod(null)
                  if (targetPeriod) runDepr(targetPeriod)
                }}
              >
                {deprPending ? '计提中…' : '确认计提'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {canManage && disposeTarget?.companyId === companyId && (
        <DisposeDialog
          key={disposeTarget.opening}
          target={disposeTarget}
          isCurrent={() => isCurrent(disposeTarget)}
          onClose={() => closeDisposal(disposeTarget)}
        />
      )}
    </div>
  )
}
