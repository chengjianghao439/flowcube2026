import { usePermission } from '@/hooks/usePermission'
import { PERMISSIONS } from '@/lib/permission-codes'
import TableActionsMenu, { type TableActionItem } from '@/components/shared/TableActionsMenu'
import { usePartyLedger } from '@/hooks/usePartyLedger'
import { RecordIdentity } from '@/components/shared/RecordIdentity'
import { useState, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Input } from '@/components/ui/input'
import { FormField } from '@/components/shared/FormField'
import { SoftStatusLabel } from '@/components/shared/StatusBadge'
import { SettlementTypeField } from '@/components/shared/SettlementTypeField'
import { activeTone, type StatusTone } from '@/lib/statusTone'
import { SETTLEMENT_TYPE, SETTLEMENT_TYPE_TONE, type SettlementType } from '@/generated/status'
import { Label } from '@/components/ui/label'
import { LimitedInput } from '@/components/shared/LimitedInput'
import { getSuppliersApi, createSupplierApi, updateSupplierApi, deleteSupplierApi } from '@/api/suppliers'
import type { Supplier } from '@/types/suppliers'
import type { TableColumn } from '@/types'
import BaseCrudPage from '@/components/shared/BaseCrudPage'
import { EmptyState } from '@/components/shared/EmptyState'
import { Button } from '@/components/ui/button'
import { KeywordQueryChips, KeywordQueryDialog } from '@/components/shared/KeywordQueryDialog'
import { downloadExport } from '@/lib/exportDownload'
import { toast } from '@/lib/toast'
import { payloadClient as client } from '@/api/client'
import { normalizePartyProfile, PARTY_PROFILE_LIMITS } from '@/lib/partyProfile'
import { SupplierPerformanceDialog } from './SupplierPerformanceDialog'

const empty = {
  name:'', contact:'', phone:'', email:'', address:'', remark:'',
  settlementType: SETTLEMENT_TYPE.MONTHLY as SettlementType,
  paymentTermsDays: 30,
  leadTimeDays: 0,
  isActive: true,
}

export default function SuppliersPage() {
  const { can } = usePermission()
  const ledger = usePartyLedger(1)
  const [keyword, setKeyword] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [perfSupplier, setPerfSupplier] = useState<Supplier | null>(null)
  const page = 1
  const [form, setForm] = useState(empty)
  const set = (k:string, v:string|boolean) => setForm(f=>({...f,[k]:v}))
  const qc = useQueryClient()

  // ── 批量导入（参照客户/商品导入范式） ──
  const [importOpen, setImportOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState<{ success: number; errors: string[] } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // 供应商批量导入：模板列 = 编码/名称/联系人/电话/结算方式(现结或1/月结或2)/账期/提前期/地址
  // 后端逐行返回回执；编码、结算方式等与 suppliers.service.create 口径一致。
  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const fd = new FormData()
      fd.append('file', file)
      const r = await client.post<{ success: number; errors: string[] }>('/import/suppliers', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
      setImportResult({ success: r.success ?? 0, errors: r.errors ?? [] })
      qc.invalidateQueries({ queryKey: ['suppliers'] })
    } catch (err: unknown) {
      toast.error((err as { message?: string }).message || '导入失败')
    } finally {
      setImporting(false)
      e.target.value = ''
    }
  }

  // 打开弹窗时回填表单（新建=默认值，编辑=行数据）
  function handleOpen(editing: Supplier | null) {
    if (editing) {
      setForm({
        name:editing.name, contact:editing.contact??'', phone:editing.phone??'', email:editing.email??'',
        address:editing.address??'', remark:editing.remark??'',
        settlementType: editing.settlementType ?? SETTLEMENT_TYPE.MONTHLY,
        paymentTermsDays: editing.paymentTermsDays ?? 30,
        leadTimeDays: editing.leadTimeDays ?? 0,
        isActive: editing.isActive,
      })
    } else {
      setForm(empty)
    }
  }

  const cols:TableColumn<Supplier>[] = [
    { key:'name', title:'供应商 / 编码', width:260, render:(_,r)=><RecordIdentity title={r.name} code={r.code} /> },
    { key:'contact', title:'联系人', width:100, render:v=>(v as string)||<span className="text-muted-foreground">—</span> },
    { key:'phone', title:'电话', width:130, render:v=>(v as string)||<span className="text-muted-foreground">—</span> },
    { key:'email', title:'邮箱', render:v=>(v as string)||<span className="text-muted-foreground">—</span> },
    { key:'settlementType', title:'结算方式', width:110, render:(_,r)=>(
      <SoftStatusLabel
        label={r.settlementType === SETTLEMENT_TYPE.MONTHLY ? `月结 ${r.paymentTermsDays} 天` : r.settlementTypeName}
        tone={(SETTLEMENT_TYPE_TONE[String(r.settlementType) as keyof typeof SETTLEMENT_TYPE_TONE] ?? 'info') as StatusTone}
      />
    ) },
    { key:'isActive', title:'状态', width:80, render:(_,r)=><SoftStatusLabel label={r.isActive?'启用':'停用'} tone={activeTone(r.isActive)} /> },
  ]

  return (
    <>
    <BaseCrudPage<Supplier>
      title="供应商管理"
      description="维护供应商资料与结算信息。"
      canCreate={can(PERMISSIONS.SUPPLIER_CREATE)}
      canEdit={can(PERMISSIONS.SUPPLIER_UPDATE)}
      canDelete={can(PERMISSIONS.SUPPLIER_DELETE)}
      columns={cols}
      renderActions={(row, helpers) => {
        const actions: TableActionItem[] = [
          ...(can(PERMISSIONS.SUPPLIER_UPDATE) ? [{ label: '编辑', onClick: () => helpers.openEdit(row) }] : []),
          { label: '履约绩效', onClick: () => setPerfSupplier(row) },
          ...(ledger.canView ? [{ label: '往来明细', onClick: () => ledger.open(row) }] : []),
          ...(can(PERMISSIONS.SUPPLIER_DELETE) ? [{ label: '删除', destructive: true, separatorBefore: true, onClick: () => helpers.openDelete(row) }] : []),
        ]
        const [primary, ...items] = actions
        return primary ? <TableActionsMenu primaryLabel={primary.label} primaryVariant={primary.destructive ? 'destructive' : 'outline'} onPrimaryClick={primary.onClick} items={items} /> : null
      }}
      queryKey={['suppliers', { page, pageSize: 20, keyword }]}
      listQuery={() => getSuppliersApi({ page, pageSize: 20, keyword })}
      emptyState={keyword ? (
        <EmptyState variant="no-result" title="没有匹配的供应商" description="可清除搜索或换一个编码、名称。" />
      ) : <EmptyState variant="no-data" title="暂无供应商" description="当前可查看的范围内还没有供应商记录。" />}
      recordUnit="个"
      deleteApi={(id) => deleteSupplierApi(id, { skipGlobalError: true })}
      deleteMessage="供应商有应付账款或付款记录时，即使已结清也不能删除。商品、套件（含已停用）、采购单、采购计划、包装策略、退货单、退款单或库存流水仍在引用时也不能删除。如需停用，请编辑并取消启用。"
      createLabel="新增供应商"
      headerActions={
        <>
          <Button variant="outline" onClick={() => downloadExport('/export/suppliers', {
            ...(keyword ? { keyword } : {}),
          }).catch(e => toast.error((e as Error).message))}>导出 Excel</Button>
          {can(PERMISSIONS.SUPPLIER_CREATE) && <Button variant="outline" onClick={() => setImportOpen(v => !v)}>批量导入</Button>}
          <Button variant="outline" onClick={() => setQueryOpen(true)}>查询</Button>
        </>
      }
      saveSuccessMessage={(editing) => editing ? '供应商已保存' : '供应商已创建'}
      formWidthClass="sm:max-w-3xl"
      canSubmit={() => !!form.name}
      onOpen={handleOpen}
      renderToolbar={
        <>
          {importOpen && (
            <div className="space-y-3 rounded-lg border border-border bg-card p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">批量导入供应商</h3>
                <Button type="button" variant="ghost" size="sm" onClick={() => setImportOpen(false)}>收起</Button>
              </div>
              <p className="text-sm text-muted-foreground">
                请先下载模板，按格式填写后上传。列：供应商编码（可空，留空自动生成）、供应商名称*、联系人、电话、结算方式（现结或 1、月结或 2；留空默认月结）、账期（天，仅月结有效）、采购提前期（天）、地址。名称最多 100 字、联系人 50 字、电话 30 字、地址 200 字。电话支持数字、空格、+、(、)、-。格式无效、超限、名称或编码重复的行会跳过并显示行号和原因，不会截短资料。
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => downloadExport('/import/suppliers/template').catch(e => toast.error((e as Error).message))}>下载导入模板</Button>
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
          <KeywordQueryChips keyword={keyword} onClear={() => setKeyword('')} />
          <KeywordQueryDialog open={queryOpen} dialogId="suppliers-query" title="查询供应商"
            label="供应商编码或名称" placeholder="搜索编码或名称" initial={keyword}
            onClose={() => setQueryOpen(false)} onApply={value => setKeyword(value.trim())} />
        </>
      }
      renderForm={(editing, _open, locked) => {
        const isEdit = !!editing
        return (
          <div className="space-y-5">
            <h3 className="text-sm font-medium">供应商与联系方式</h3>
            <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
              {isEdit && (
                <FormField id="supplier-code" label="供应商编码">{field => <Input {...field} value={editing.code} disabled className="bg-muted/50 font-mono text-sm" />}</FormField>
              )}
              <FormField id="supplier-name" label="名称 *">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.name} lengthMode="unicode" {...field} value={form.name} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('name',e.target.value)} placeholder="供应商名称"/>}</FormField>
              <FormField id="supplier-contact" label="联系人">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.contact} lengthMode="unicode" {...field} value={form.contact} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('contact',e.target.value)}/>}</FormField>
              <FormField id="supplier-phone" label="电话">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.phone} lengthMode="unicode" {...field} value={form.phone} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('phone',e.target.value)} placeholder="手机、座机或国际电话" inputMode="tel"/>}</FormField>
              <FormField id="supplier-email" label="邮箱">{field => <Input type="email" {...field} value={form.email} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('email',e.target.value)} placeholder="选填"/>}</FormField>
            </div>
            <FormField id="supplier-address" label="地址">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.address} lengthMode="unicode" {...field} value={form.address} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('address',e.target.value)}/>}</FormField>
            <FormField id="supplier-remark" label="备注">{field => <LimitedInput maxLength={PARTY_PROFILE_LIMITS.remark} lengthMode="unicode" {...field} value={form.remark} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('remark',e.target.value)}/>}</FormField>
            <h3 className="border-t pt-4 text-sm font-medium">结算与供货</h3>
            <SettlementTypeField
              disabled={locked}
              side="payable"
              settlementType={form.settlementType}
              paymentTermsDays={form.paymentTermsDays}
              onChange={next => setForm(f => ({ ...f, ...next }))}
            />
            <FormField id="supplier-leadTimeDays" label="采购提前期（天）">{field => <Input {...field} type="number" min="0" max="365" value={String(form.leadTimeDays)}
                onChange={(e:React.ChangeEvent<HTMLInputElement>)=>setForm(f=>({...f, leadTimeDays: Number(e.target.value) || 0}))}
                placeholder="下单到到货天数，用于采购计划预测" />}</FormField>
            {isEdit && <div className="flex items-center gap-2"><input type="checkbox" id="sp-active" checked={form.isActive} onChange={(e:React.ChangeEvent<HTMLInputElement>)=>set('isActive',e.target.checked)} className="size-4 cursor-pointer accent-primary"/><Label htmlFor="sp-active" className="cursor-pointer">启用</Label></div>}
          </div>
        )
      }}
      submitForm={(editing) => {
        let profile
        try { profile = normalizePartyProfile(form, '供应商') }
        catch (error) { throw { response: { data: { message: (error as Error).message } } } }
        const p = { ...profile, email:form.email||undefined, settlementType:form.settlementType, paymentTermsDays:form.paymentTermsDays, leadTimeDays:form.leadTimeDays }
        return editing
          ? updateSupplierApi(editing.id, {...p, isActive: form.isActive})
          : createSupplierApi(p)
      }}
    />
    {perfSupplier && <SupplierPerformanceDialog supplier={perfSupplier} onClose={() => setPerfSupplier(null)} />}
    </>
  )
}
