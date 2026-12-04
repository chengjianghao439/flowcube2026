import { money } from '@/lib/format'
import { usePartyLedger } from '@/hooks/usePartyLedger'
import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { useState, useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/shared/PageHeader'
import DataTable from '@/components/shared/DataTable'
import ListSummary from '@/components/shared/ListSummary'
import { QueryErrorState } from '@/components/shared/QueryErrorState'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { activeTone, type StatusTone } from '@/lib/statusTone'
import { SETTLEMENT_TYPE, SETTLEMENT_TYPE_TONE } from '@/generated/status'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { downloadExport } from '@/lib/exportDownload'
import { payloadClient as client } from '@/api/client'
import { useCustomers, useDeleteCustomer } from '@/hooks/useCustomers'
import CustomerFormDialog from './components/CustomerFormDialog'
import { ConfirmDialog } from '@/components/shared/ConfirmDialog'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { bindCustomerApi } from '@/api/price-lists'
import type { Customer } from '@/types/customers'
import type { TableColumn } from '@/types'

const PRICE_LEVELS = ['A', 'B', 'C', 'D'] as const

export default function CustomersPage() {
  // 2026-09-17 验收修复（G-10）：写入口按权限渲染
  const { can } = usePermission()
  const canUpdate = can(PERMISSIONS.CUSTOMER_UPDATE)
  const canDelete = can(PERMISSIONS.CUSTOMER_DELETE)
  const canBindPrice = can(PERMISSIONS.PRICE_LIST_UPDATE)
  const ledger = usePartyLedger(2)
  const qc = useQueryClient()
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<Customer | null>(null)
  const [bindOpen, setBindOpen] = useState(false)
  const [bindCustomer, setBindCustomer] = useState<Customer | null>(null)
  const [selectedPriceLevel, setSelectedPriceLevel] = useState<'A' | 'B' | 'C' | 'D'>('A')
  const [importOpen, setImportOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<{ success: number; errors: string[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // 前六列保持旧模板顺序，末尾地址选填；旧六列模板仍可导入。
  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      const r = await client.post('/import/customers', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
      setImportResult(r as { success: number; errors: string[] })
      qc.invalidateQueries({ queryKey: ['customers'] })
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : '导入失败')
    } finally {
      setImporting(false)
      e.target.value = ''
    }
  }

  const { data, isLoading, isFetching, isError, error, refetch } = useCustomers({ page: 1, pageSize: 200, keyword }, true)
  const total = data?.pagination?.total ?? 0
  const del = useDeleteCustomer()
  const [confirmTarget, setConfirmTarget] = useState<Customer | null>(null)
  const bindMut = useMutation({
    mutationFn: () => bindCustomerApi(bindCustomer!.id, selectedPriceLevel, { skipGlobalError: true }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['customers'] }); setBindOpen(false); setBindCustomer(null); toast.success('价格等级已绑定') },
    onError: (e: unknown) => toast.error((e as { response?: { data?: { message?: string } } })?.response?.data?.message ?? '绑定失败'),
  })

  const openBind = (c: Customer) => {
    if (!canBindPrice) return
    setBindCustomer(c)
    setSelectedPriceLevel((c.priceLevel ?? 'A') as 'A' | 'B' | 'C' | 'D')
    setBindOpen(true)
  }

  const columns: TableColumn<Customer>[] = [
    { key: 'code', title: '编码', width: 120 },
    { key: 'name', title: '客户名称', width: 180 },
    { key: 'contact', title: '联系人', width: 100, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'phone', title: '电话', width: 130, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'email', title: '邮箱', width: 160, render: v => (v as string) || <span className="text-muted-foreground">—</span> },
    { key: 'priceLevelName' as keyof Customer, title: '价格等级', width: 120, render: (_, row) => <SoftStatusLabel label={`价格${row.priceLevel ?? 'A'}`} tone="info" /> },
    { key: 'settlementType', title: '结算方式', width: 110, render: (_, row) => (
      <SoftStatusLabel
        label={row.settlementType === SETTLEMENT_TYPE.MONTHLY ? `月结 ${row.paymentTermsDays} 天` : row.settlementTypeName}
        tone={(SETTLEMENT_TYPE_TONE[String(row.settlementType) as keyof typeof SETTLEMENT_TYPE_TONE] ?? 'info') as StatusTone}
      />
    ) },
    { key: 'creditLimit', title: '授信额度', width: 110, align: 'right', render: (_, row) => row.creditLimit == null
      ? <span className="text-xs text-muted-foreground">未启用</span>
      : <span className="tabular-nums">{money(Number(row.creditLimit))}</span> },
    { key: 'isActive', title: '状态', width: 96, minWidth:96, render:(v)=> <SoftStatusLabel label={v ? '启用' : '停用'} tone={activeTone(v as boolean)} /> },
    { key: 'id', title: '操作', width: 120, render:(_, row) => {
      const actions: TableActionItem[] = [
          ...(canUpdate ? [{ label: '编辑', onClick: () => { setEditing(row); setDialogOpen(true) } }] : []),
          ...(ledger.canView ? [{ label: '往来明细', onClick: () => ledger.open(row) }] : []),
          ...(canBindPrice ? [{ label: '绑定价格', onClick: () => openBind(row) }] : []),
          ...(canDelete ? [{ label: '删除', onClick: () => setConfirmTarget(row), destructive: true, separatorBefore: true }] : []),
      ]
      const [primary, ...items] = actions
      return primary ? <TableActionsMenu primaryLabel={primary.label} primaryVariant={primary.destructive ? 'destructive' : 'outline'} onPrimaryClick={primary.onClick} items={items} /> : <span className="text-muted-foreground">—</span>
    }}
  ]

  return (
    <div className="desktop-record-page space-y-4">
      <PageHeader title="客户管理"
        description="维护客户资料、结算与授信。"  actions={
        <>
          <Button variant="outline" onClick={() => downloadExport('/export/customers', {
            ...(keyword ? { keyword } : {}),
          }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
          {can(PERMISSIONS.CUSTOMER_CREATE) && <Button variant="outline" onClick={() => setImportOpen(v => !v)}>批量导入</Button>}
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
          {can(PERMISSIONS.CUSTOMER_CREATE) && <Button onClick={()=>{ setEditing(null); setDialogOpen(true) }}>新增客户</Button>}
        </>
      } />
      <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
      <KeywordQueryDialog open={queryOpen} dialogId="customers-query" title="查询客户"
        label="客户编码或名称" placeholder="搜索客户编码或名称" initial={keyword}
        onClose={() => setQueryOpen(false)} onApply={setKeyword} />

      {importOpen && (
        <div className="rounded-lg border border-border bg-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium">批量导入客户</h3>
            <Button type="button" variant="ghost" size="sm" onClick={() => setImportOpen(false)}>收起</Button>
          </div>
          <p className="max-w-4xl text-sm leading-6 text-muted-foreground">请先下载模板，按照格式填写后上传。列：客户编码（可空，留空自动生成）、客户名称*、联系人、电话、结算方式（现结或 1、月结或 2；留空默认月结）、授信额度（可空）、地址（选填，旧六列模板仍可用）。名称最多 100 字、联系人 50 字、电话 30 字、地址 200 字。电话支持数字、空格、+、(、)、-。格式无效、超限、名称或编码重复的行会跳过并显示行号和原因，不会截短资料。</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => downloadExport('/import/customers/template').catch(e => toast.error((e as Error).message))}>下载导入模板</Button>
            <div className="flex items-center gap-2">
              <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handleImportFile} />
              <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={importing}>
                {importing ? '导入中…' : '选择文件并上传'}
              </Button>
            </div>
          </div>
          {importResult && (
            <div className="rounded-lg border p-3 text-sm space-y-1">
              <p className="text-success-ink font-medium">导入成功：{importResult.success} 条</p>
              {importResult.errors.length > 0 && (
                <div className="max-h-40 space-y-0.5 overflow-y-auto text-xs text-muted-foreground">
                  {importResult.errors.map((err, i) => <p key={i}>{err}</p>)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <section aria-label="客户列表">
        {isError ? <QueryErrorState error={error} onRetry={() => void refetch()} /> : <DataTable columns={columns} data={data?.list || []} loading={isLoading} isFetching={isFetching}
          fluid virtualized scrollLabel="客户表格" columnStorageKey="customers:v1" />}
        {!isError && !isLoading && data && <ListSummary total={total} unit="位" loaded={data.list.length} truncated={Boolean((data as { truncated?: boolean }).truncated)} />}
      </section>
      <CustomerFormDialog open={dialogOpen && (editing ? canUpdate : can(PERMISSIONS.CUSTOMER_CREATE))} onClose={()=>setDialogOpen(false)} customer={editing} />
      <ConfirmDialog
        open={!!confirmTarget && canDelete}
        title="确认删除"
        description={`删除客户「${confirmTarget?.name}」？客户被销售、退货或任务引用后不能删除；如需停用，请编辑并取消启用。`}
        variant="destructive"
        confirmText="删除"
        loading={del.isPending}
        onConfirm={() => { if (canDelete && confirmTarget) del.mutate(confirmTarget.id, { onSuccess: () => setConfirmTarget(null) }) }}
        onCancel={() => { if (!del.isPending) setConfirmTarget(null) }}
      />

      {/* 绑定价格等级弹窗 */}
      <Dialog open={bindOpen && canBindPrice} onOpenChange={v => { if (!v && !bindMut.isPending) setBindOpen(false) }}>
        <DialogContent className="fc-form-dialog max-w-lg">
          <DialogHeader description="选择客户默认价格等级，下销售单时会自动带入对应的 A / B / C / D 价格。"><DialogTitle>绑定价格等级</DialogTitle></DialogHeader>
          <div className="fc-form-dialog-body space-y-4 py-2">
            <RecordIdentity title={bindCustomer?.name} code={bindCustomer?.code} />

            <div className="space-y-1.5">
              <Label htmlFor="customer-price-level">默认价格等级</Label>
              <Select disabled={bindMut.isPending} value={selectedPriceLevel} onValueChange={v => setSelectedPriceLevel(v as 'A' | 'B' | 'C' | 'D')}>
                <SelectTrigger id="customer-price-level" aria-label="客户默认价格等级" className="h-9 w-full">
                  <SelectValue placeholder="选择价格等级" />
                </SelectTrigger>
                <SelectContent>
                  {PRICE_LEVELS.map(level => (
                    <SelectItem key={level} value={level}>价格{level}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBindOpen(false)} disabled={bindMut.isPending}>取消</Button>
            <Button onClick={() => bindMut.mutate()} loading={bindMut.isPending}>{bindMut.isPending ? '保存中…' : '保存绑定'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
